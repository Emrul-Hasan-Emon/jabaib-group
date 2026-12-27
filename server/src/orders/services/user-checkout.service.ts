import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { In } from 'typeorm';
import { DatabaseService } from '../../database/database.service';
import { skuLabel } from '../../catalog/utils/sku-label';
import { CartItem } from '../../database/entities/cart-item.entity';
import { Coupon } from '../../database/entities/coupon.entity';
import { CouponHistoryLog } from '../../database/entities/coupon-history-log.entity';
import { Order } from '../../database/entities/order.entity';
import { OrderAddress } from '../../database/entities/order-address.entity';
import { OrderItem } from '../../database/entities/order-item.entity';
import { OrderStatusHistory } from '../../database/entities/order-status-history.entity';
import { PaymentStatusHistory } from '../../database/entities/payment-status-history.entity';
import { Payment } from '../../database/entities/payment.entity';
import { ProductSKU } from '../../database/entities/product-sku.entity';
import { Product } from '../../database/entities/product.entity';
import { JwtPayload } from '../../auth/jwt/jwt-payload';
import {
  DeliveryType,
  OrderStatus,
  PaymentMethod,
  PaymentStatus,
} from '../../database/enums/enums';
import { effectiveSkuPrice } from '../../catalog/product/utils/product-summary';
import { UserCouponService } from '../../marketing/coupon/services/user-coupon.service';
import { UserPaymentGatewayService } from './user-payment-gateway.service';
import { manualPaymentReference } from '../utils/payment-gateway.util';
import { nextOrderNumber } from '../utils/order-number.util';
import {
  CheckoutDto,
  GuestCartItemDto,
  GuestCheckoutDto,
} from '../dtos/user-order.dto';
import { resolveAddressLocation } from '../../customers/utils/address-location';

interface PricedLine {
  /** The account-cart row this line came from; null for a guest's browser cart. */
  cartItemId: number | null;
  product: Product;
  sku: ProductSKU;
  productId: number;
  productSKUId: number;
  name: string;
  skuData: string;
  quantity: number;
  unitPrice: number;
  unitDiscountedPrice: number;
  totalPrice: number;
  totalDiscountedPrice: number;
  stock: number;
}

/** A line to price: a SKU (with product + variants loaded) and a quantity. */
interface RawLine {
  cartItemId: number | null;
  sku: ProductSKU | null | undefined;
  product: Product | null | undefined;
  quantity: number;
}

/**
 * Checkout maths and order placement.
 *
 * Signed-in customers check out their account cart. Guests keep their cart in
 * the browser and send its SKU ids and quantities with the request; nothing is
 * stored for them until the order itself is written (with no userId — the
 * customer is the address snapshot).
 *
 * Everything is recomputed from the database on the way in: the cart only holds
 * a price snapshot, so stock, sale prices, shipping and coupon rules are all
 * re-checked before an order exists. Placing an order writes the order, its
 * items, the address snapshot, the payment row, the coupon usage (+ usage count)
 * and the first status-history row in a single transaction, and only then
 * decrements stock and empties the cart.
 */
@Injectable()
export class UserCheckoutService {
  constructor(
    private readonly database: DatabaseService,
    private readonly coupons: UserCouponService,
    private readonly gateways: UserPaymentGatewayService,
  ) {}

  // ---------------------------------------------------------------- preview --

  async preview(user: JwtPayload, dto: CheckoutDto) {
    return this.previewLines(await this.cartLines(user.id), dto, user.id);
  }

  async previewGuest(dto: GuestCheckoutDto) {
    this.assertGuestPayload(dto);
    return this.previewLines(await this.guestLines(dto.items), dto, null);
  }

  private async previewLines(
    lines: PricedLine[],
    dto: CheckoutDto,
    userId: number | null,
  ) {
    if (!lines.length) throw new BadRequestException('Your cart is empty');

    const address = await this.resolveAddress(userId, dto);
    const shipping = await this.shippingFor(dto.deliveryType);

    const subtotal = round2(
      lines.reduce((sum, l) => sum + l.totalDiscountedPrice, 0),
    );
    const listTotal = round2(lines.reduce((sum, l) => sum + l.totalPrice, 0));

    const coupon =
      dto.couponCode && userId !== null
        ? await this.coupons.preview(userId, dto.couponCode, subtotal)
        : null;
    const discountAmount = coupon?.valid ? coupon.discountAmount : 0;
    const deliveryCharge = Number(shipping?.charge ?? 0);

    // Same resolution the place-order path uses, so the summary a customer sees
    // is the one the order will actually be written with.
    const payment = await this.resolvePayment(dto);

    return {
      items: lines.map((l) => this.lineView(l)),
      payment,
      address,
      delivery: {
        type: dto.deliveryType,
        label: shipping?.name ?? dto.deliveryType,
        charge: deliveryCharge,
        estimatedDays: shipping?.estimatedDays ?? null,
      },
      coupon,
      totals: {
        itemCount: lines.reduce((n, l) => n + l.quantity, 0),
        listTotal,
        subtotal,
        deliveryCharge,
        discountAmount,
        total: round2(subtotal + deliveryCharge - discountAmount),
      },
    };
  }

  /**
   * Turn the checkout payload into the payment we will actually record.
   * `paymentGatewayId` is the only source of truth for the method — there is
   * no built-in cod/bkash/nagad/card fallback. A manual gateway is stored
   * under its own slug with the customer's submitted proof in `metaData`; an
   * automated one (COD included) reuses its provider and requires a
   * transaction reference, settled later by the gateway-callback flow.
   */
  private async resolvePayment(dto: CheckoutDto): Promise<{
    method: string;
    gatewayId: number;
    metaData: Record<string, string> | null;
    transactionId?: string;
  }> {
    const resolved = await this.gateways.resolve(
      dto.paymentGatewayId,
      dto.paymentMetaData,
    );
    const metaData = resolved.paymentMetaData;
    if (resolved.gateway.isManual) {
      return {
        method: resolved.paymentMethod,
        gatewayId: resolved.gateway.id,
        metaData,
        transactionId: manualPaymentReference(
          resolved.gateway.type,
          metaData ?? {},
        ),
      };
    }
    // Cash on Delivery needs no reference — the customer pays on delivery,
    // not now. Every other automated gateway still needs one until the
    // provider callback confirms it.
    if (resolved.paymentMethod === PaymentMethod.COD) {
      return {
        method: resolved.paymentMethod,
        gatewayId: resolved.gateway.id,
        metaData: null,
        transactionId: undefined,
      };
    }
    if (!dto.transactionId?.trim()) {
      throw new BadRequestException(
        'Enter the transaction reference for this payment method',
      );
    }
    return {
      method: resolved.paymentMethod,
      gatewayId: resolved.gateway.id,
      metaData: null,
      transactionId: dto.transactionId.trim(),
    };
  }

  // ----------------------------------------------------------- place order --

  async place(user: JwtPayload, dto: CheckoutDto) {
    const cart = await this.database.cart.findOne({
      where: { userId: user.id },
    });
    const placed = await this.placeLines(
      await this.cartLines(user.id),
      dto,
      user.id,
    );

    // The ordered lines were removed inside the transaction; drop whatever is
    // left (nothing, normally) and the cart row itself.
    if (cart) {
      await this.database.cartItem.delete({ cartId: cart.id });
      await this.database.cart.remove(cart);
    }

    return { id: placed.id };
  }

  /**
   * Place an order from a guest's browser cart. The response carries the
   * order summary because a guest has no account to look the order up from.
   */
  async placeGuest(dto: GuestCheckoutDto) {
    this.assertGuestPayload(dto);
    const lines = await this.guestLines(dto.items);
    const placed = await this.placeLines(lines, dto, null);
    return {
      id: placed.id,
      orderNumber: placed.orderNumber,
      items: lines.map((l) => this.lineView(l)),
      address: placed.address,
      paymentMethod: placed.paymentMethod,
      totals: placed.totals,
    };
  }

  private async placeLines(
    lines: PricedLine[],
    dto: CheckoutDto,
    userId: number | null,
  ) {
    // Validate before opening the transaction: address, shipping, coupon and
    // cart contents all need reads that should not happen mid-write.
    if (!lines.length) throw new BadRequestException('Your cart is empty');
    const address = await this.resolveAddress(userId, dto);
    const shipping = await this.shippingFor(dto.deliveryType);

    const listTotal = round2(lines.reduce((sum, l) => sum + l.totalPrice, 0));
    const subtotal = round2(
      lines.reduce((sum, l) => sum + l.totalDiscountedPrice, 0),
    );
    const couponCheck =
      dto.couponCode && userId !== null
        ? await this.coupons.require(userId, dto.couponCode, subtotal)
        : null;
    const couponRow = couponCheck
      ? await this.database.coupon.findOne({
          where: { code: couponCheck.code },
        })
      : null;

    const deliveryCharge = Number(shipping?.charge ?? 0);
    const discountAmount = couponCheck?.discountAmount ?? 0;
    const total = round2(subtotal + deliveryCharge - discountAmount);

    const payment = await this.resolvePayment(dto);
    // Guests have no actor id; creatorType tells the two apart.
    const createdBy = userId ?? undefined;
    const creatorType = userId === null ? 'guest' : 'user';

    const order = await this.database.transaction(async (manager) => {
      // Claim the account-cart lines first. A second submit of the same cart
      // (double click, two tabs) blocks on these rows and then finds nothing
      // left to claim, so one cart can never become two orders. A guest cart
      // is in the browser, so there is nothing to claim.
      const cartItemIds = lines
        .map((l) => l.cartItemId)
        .filter((id): id is number => id !== null);
      if (cartItemIds.length) {
        const claimed = await manager
          .createQueryBuilder()
          .delete()
          .from(CartItem)
          .whereInIds(cartItemIds)
          .execute();
        if ((claimed.affected ?? 0) !== cartItemIds.length) {
          throw new ConflictException(
            'Your cart changed while placing the order — please review it and try again',
          );
        }
      }

      // Consume the coupon under its row lock so concurrent orders cannot
      // exceed the global or per-customer limit checked above.
      if (couponRow && couponCheck) {
        const used = await manager
          .createQueryBuilder()
          .update(Coupon)
          .set({ usedCount: () => '"usedCount" + 1' })
          .where('id = :id', { id: couponRow.id })
          .andWhere('("usageLimit" = 0 OR "usedCount" < "usageLimit")')
          .execute();
        if (!used.affected) {
          throw new BadRequestException(
            'This coupon has reached its usage limit',
          );
        }
        if (couponRow.perUserLimit > 0 && userId !== null) {
          const mine = await manager.count(CouponHistoryLog, {
            where: { couponId: couponRow.id, userId },
          });
          if (mine >= couponRow.perUserLimit) {
            throw new BadRequestException(
              'You have already used this coupon the maximum number of times',
            );
          }
        }
      }

      const orderNumber = await nextOrderNumber(manager);
      const order = await manager.save(
        manager.create(Order, {
          orderNumber,
          userId,
          status: OrderStatus.PENDING,
          deliveryType: dto.deliveryType,
          couponId: couponRow?.id,
          couponCode: couponRow?.code,
          listTotal,
          subtotal,
          deliveryCharge,
          discountAmount,
          total,
          paymentMethod: payment.method,
          paymentGatewayId: payment.gatewayId,
          paymentStatus: PaymentStatus.DUE,
          note: dto.note?.trim() || undefined,
          createdBy,
          creatorType,
        }),
      );

      for (const line of lines) {
        await manager.save(
          manager.create(OrderItem, {
            orderId: order.id,
            productId: line.productId,
            productSKUId: line.productSKUId,
            productName: line.name,
            skuData: line.skuData,
            quantity: line.quantity,
            unitPrice: line.unitPrice,
            unitDiscountedPricePrice: line.unitDiscountedPrice,
            totalPrice: line.totalPrice,
            totalDiscountedPrice: line.totalDiscountedPrice,
            createdBy,
            creatorType,
          }),
        );
      }

      // Guarded stock decrement: only succeeds while stock remains. SKUs are
      // locked in id order so two orders sharing SKUs cannot deadlock.
      for (const line of [...lines].sort(
        (a, b) => a.productSKUId - b.productSKUId,
      )) {
        const result = await manager
          .createQueryBuilder()
          .update(ProductSKU)
          .set({ quantity: () => `"quantity" - ${line.quantity}` })
          .where('id = :id', { id: line.productSKUId })
          .andWhere('"quantity" >= :qty', { qty: line.quantity })
          .execute();
        if (!result.affected) {
          throw new BadRequestException(
            `"${line.name}" just went out of stock — please review your cart`,
          );
        }
      }

      await manager.save(
        manager.create(OrderAddress, {
          orderId: order.id,
          recipientName: address.recipientName,
          phone: address.phone,
          address: address.address,
          divisionId: address.divisionId,
          districtId: address.districtId,
          zipCode: address.zipCode,
          createdBy,
          creatorType,
        }),
      );

      await manager.save(
        manager.create(Payment, {
          orderId: order.id,
          method: payment.method,
          status: PaymentStatus.DUE,
          amount: total,
          transactionId: payment.transactionId,
          // Manual proof (txnId / account details) submitted by the customer.
          metaData: payment.metaData ?? undefined,
          createdBy,
          creatorType,
        }),
      );

      await manager.save(
        manager.create(OrderStatusHistory, {
          orderId: order.id,
          status: OrderStatus.PENDING,
          note: 'Order placed',
          createdBy,
          creatorType,
        }),
      );

      await manager.save(
        manager.create(PaymentStatusHistory, {
          orderId: order.id,
          status: PaymentStatus.DUE,
          note: 'Order placed',
          createdBy,
          creatorType,
        }),
      );

      if (couponRow && couponCheck) {
        await manager.save(
          manager.create(CouponHistoryLog, {
            couponId: couponRow.id,
            userId: userId as number,
            orderId: order.id,
            couponCode: couponRow.code,
            discountAmount: couponCheck.discountAmount,
            orderTotal: total,
            createdBy,
            creatorType,
          }),
        );
      }

      return order;
    });

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      address,
      paymentMethod: payment.method,
      totals: {
        itemCount: lines.reduce((n, l) => n + l.quantity, 0),
        listTotal,
        subtotal,
        deliveryCharge,
        discountAmount,
        total,
      },
    };
  }

  // ----------------------------------------------------------------- helpers --

  /** Coupons and the address book belong to accounts. */
  private assertGuestPayload(dto: GuestCheckoutDto) {
    if (dto.couponCode?.trim()) {
      throw new BadRequestException('Sign in to use a coupon');
    }
    if (dto.addressId) {
      throw new BadRequestException('Enter the delivery address');
    }
  }

  /** The signed-in customer's account cart. */
  private async cartLines(userId: number): Promise<PricedLine[]> {
    const cart = await this.database.cart.findOne({ where: { userId } });
    if (!cart) return [];

    const items = await this.database.cartItem.find({
      where: { cartId: cart.id },
      relations: {
        product: true,
        sku: { skuVariants: { attribute: true, attributeValue: true } },
      },
      order: { id: 'ASC' },
    });
    return this.priceLines(
      items.map((item) => ({
        cartItemId: item.id,
        sku: item.sku,
        product: item.product,
        quantity: item.quantity,
      })),
    );
  }

  /**
   * A guest's browser cart: only SKU ids and quantities are trusted from the
   * client. The same SKU twice is one line.
   */
  private async guestLines(items: GuestCartItemDto[]): Promise<PricedLine[]> {
    const quantities = new Map<number, number>();
    for (const item of items) {
      quantities.set(
        item.productSKUId,
        (quantities.get(item.productSKUId) ?? 0) + item.quantity,
      );
    }
    const skus = await this.database.productSKU.find({
      where: { id: In([...quantities.keys()]) },
      relations: {
        product: true,
        skuVariants: { attribute: true, attributeValue: true },
      },
    });
    const byId = new Map(skus.map((sku) => [sku.id, sku]));
    return this.priceLines(
      [...quantities].map(([skuId, quantity]) => ({
        cartItemId: null,
        sku: byId.get(skuId),
        product: byId.get(skuId)?.product,
        quantity,
      })),
    );
  }

  /**
   * Lines re-priced from the live SKUs: sale windows may have opened or
   * closed since the item was added, and stock may have moved.
   */
  private priceLines(raw: RawLine[]): PricedLine[] {
    const lines: PricedLine[] = [];
    for (const item of raw) {
      const sku = item.sku;
      const product = item.product;
      if (
        !sku ||
        !sku.isActive ||
        !product ||
        !product.isPublished ||
        !product.isActive
      ) {
        throw new BadRequestException(
          `"${product?.name ?? 'An item'}" is no longer available — please remove it from your cart`,
        );
      }
      if (sku.quantity < item.quantity) {
        throw new BadRequestException(
          sku.quantity > 0
            ? `Only ${sku.quantity} left of "${product.name}" — please adjust the quantity`
            : `"${product.name}" just went out of stock — please remove it from your cart`,
        );
      }

      const unitPrice = Number(sku.price);
      const unitDiscountedPrice = effectiveSkuPrice(sku);
      lines.push({
        cartItemId: item.cartItemId,
        product,
        sku,
        productId: product.id,
        productSKUId: sku.id,
        name: product.name,
        skuData: JSON.stringify(
          (sku.skuVariants ?? []).map(
            (v: {
              attribute?: { name?: string } | null;
              attributeValue?: { name?: string } | null;
            }) => ({
              attribute: v.attribute?.name,
              value: v.attributeValue?.name,
            }),
          ),
        ),
        quantity: item.quantity,
        unitPrice,
        unitDiscountedPrice,
        totalPrice: round2(unitPrice * item.quantity),
        totalDiscountedPrice: round2(unitDiscountedPrice * item.quantity),
        stock: sku.quantity,
      });
    }
    return lines;
  }

  private lineView(line: PricedLine) {
    return {
      productId: line.productId,
      productSKUId: line.productSKUId,
      name: line.name,
      slug: line.product.slug,
      image: line.product.thumbnailUrl ?? null,
      skuLabel: skuLabel(line.sku),
      quantity: line.quantity,
      unitPrice: line.unitPrice,
      unitDiscountedPrice: line.unitDiscountedPrice,
      totalPrice: line.totalPrice,
      totalDiscountedPrice: line.totalDiscountedPrice,
    };
  }

  /** Saved address (must belong to the caller) or the inline snapshot. */
  private async resolveAddress(userId: number | null, dto: CheckoutDto) {
    if (dto.addressId && userId !== null) {
      const saved = await this.database.address.findOne({
        where: { id: dto.addressId, userId },
      });
      if (!saved) throw new NotFoundException('Address not found');
      return {
        recipientName: saved.recipientName,
        phone: saved.phone,
        address: saved.address,
        divisionId: saved.divisionId,
        districtId: saved.districtId,
        zipCode: saved.zipCode,
      };
    }

    const recipientName = dto.recipientName?.trim();
    const phone = dto.phone?.trim();
    const address = dto.address?.trim();
    if (!recipientName || !phone || !address) {
      throw new BadRequestException(
        'Choose a saved address or provide recipient name, phone and address',
      );
    }
    const location = await resolveAddressLocation(
      this.database,
      dto.divisionId,
      dto.districtId,
    );
    return {
      recipientName,
      phone,
      address,
      divisionId: location.divisionId,
      districtId: location.districtId,
      zipCode: dto.zipCode?.trim(),
    };
  }

  private async shippingFor(deliveryType: DeliveryType) {
    const zone = await this.database.shippingZone.findOne({
      where: { code: deliveryType },
    });
    if (zone && !zone.isActive) {
      throw new BadRequestException(
        'Shipping to this delivery type is unavailable right now',
      );
    }
    return zone;
  }
}

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
