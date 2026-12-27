import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DatabaseService } from '../../../database/database.service';
import { ProductSKU } from '../../../database/entities/product-sku.entity';
import { ProductSKUVariant } from '../../../database/entities/product-sku-variant.entity';
import { JwtPayload } from '../../../auth/jwt/jwt-payload';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { CreateSkuDto, UpdateSkuDto, SkuVariantPairDto } from '../dtos/sku.dto';
import { creatorFields, updaterFields } from '../../utils/catalog.utils';
import { FileHandleService } from '../../../file/services/file-handle.service';
import { UPLOAD_FOLDERS } from '../../../file/upload-folders';

@Injectable()
export class AdminSkuService {
  constructor(
    private readonly database: DatabaseService,
    @InjectDataSource() private readonly dataSource: DataSource,
    private readonly fileHandle: FileHandleService,
  ) {}

  listByProduct(productId: number) {
    return this.database.productSKU.find({
      where: { productId },
      relations: { skuVariants: { attribute: true, attributeValue: true } },
      order: { isDefault: 'DESC', id: 'ASC' },
    });
  }

  async findOne(id: number) {
    const sku = await this.database.productSKU.findOne({
      where: { id },
      relations: {
        product: true,
        skuVariants: { attribute: true, attributeValue: true },
      },
    });
    if (!sku) throw new NotFoundException('SKU not found');
    return sku;
  }

  async create(productId: number, dto: CreateSkuDto, user?: JwtPayload) {
    const product = await this.database.product.findOne({
      where: { id: productId },
    });
    if (!product) throw new BadRequestException('Product not found');

    await this.validateVariants(dto.variants);
    await this.ensureUniqueCombination(productId, dto.variants);
    this.validateDiscount(dto);

    const sku = await this.dataSource.transaction(async (manager) => {
      if (dto.isDefault) {
        await manager.update(ProductSKU, { productId }, { isDefault: false });
      }
      const {
        variants: variantPairs,
        discountedPriceStartDate,
        discountedPriceEndDate,
        ...skuData
      } = dto;
      const saved = await manager.save(
        manager.create(ProductSKU, {
          ...skuData,
          productId,
          discountedPrice: dto.discountedPrice ?? dto.price,
          discountedPriceStartDate: discountedPriceStartDate
            ? new Date(discountedPriceStartDate)
            : (null as unknown as Date),
          discountedPriceEndDate: discountedPriceEndDate
            ? new Date(discountedPriceEndDate)
            : (null as unknown as Date),
          ...creatorFields(user),
        }),
      );
      for (const pair of variantPairs) {
        await manager.save(
          manager.create(ProductSKUVariant, {
            productSKUId: saved.id,
            attributeId: pair.attributeId,
            attributeValueId: pair.attributeValueId,
            ...creatorFields(user),
          }),
        );
      }
      return saved;
    });
    return this.findOne(sku.id);
  }

  async update(id: number, dto: UpdateSkuDto, user?: JwtPayload) {
    const existing = await this.findOne(id);

    const price = dto.price ?? existing.price;
    const discounted =
      dto.discountedPrice !== undefined
        ? dto.discountedPrice
        : existing.discountedPrice;
    // The window as it will be after this update (a field left out keeps
    // its saved value; null clears it), checked as a whole.
    const isoOrUndefined = (d: Date | string | null | undefined) =>
      d ? new Date(d).toISOString() : undefined;
    this.validateDiscount({
      price,
      discountedPrice: discounted,
      discountedPriceStartDate: isoOrUndefined(
        dto.discountedPriceStartDate !== undefined
          ? dto.discountedPriceStartDate
          : existing.discountedPriceStartDate,
      ),
      discountedPriceEndDate: isoOrUndefined(
        dto.discountedPriceEndDate !== undefined
          ? dto.discountedPriceEndDate
          : existing.discountedPriceEndDate,
      ),
    });

    const previousImagePath = existing.imagePath;
    const nextImagePath = dto.imagePath ?? existing.imagePath;

    await this.dataSource.transaction(async (manager) => {
      if (dto.isDefault) {
        await manager.update(
          ProductSKU,
          { productId: existing.productId },
          { isDefault: false },
        );
      }
      // Only the editable fields — variants and code are immutable after
      // creation; stock moves only through stockAdjustment below.
      // Using manager.update (not save of the loaded entity) so the relation is
      // never re-derived into the FK column.
      const patch: Partial<ProductSKU> = {};
      if (dto.price !== undefined) patch.price = dto.price;
      if (dto.discountedPrice !== undefined)
        patch.discountedPrice = dto.discountedPrice;
      if (dto.isActive !== undefined) patch.isActive = dto.isActive;
      if (dto.isDefault !== undefined) patch.isDefault = dto.isDefault;
      if (dto.imageUrl !== undefined) patch.imageUrl = dto.imageUrl;
      if (dto.imagePath !== undefined) patch.imagePath = dto.imagePath;
      if (dto.discountedPriceStartDate !== undefined)
        patch.discountedPriceStartDate = (
          dto.discountedPriceStartDate
            ? new Date(dto.discountedPriceStartDate)
            : null
        ) as Date;
      if (dto.discountedPriceEndDate !== undefined)
        patch.discountedPriceEndDate = (
          dto.discountedPriceEndDate
            ? new Date(dto.discountedPriceEndDate)
            : null
        ) as Date;
      await manager.update(
        ProductSKU,
        { id },
        { ...patch, ...updaterFields(user) },
      );

      // Restock / write-off as one relative UPDATE, so an order taking stock
      // at the same moment is never overwritten; it can't go below zero.
      if (dto.stockAdjustment) {
        const res = await manager
          .createQueryBuilder()
          .update(ProductSKU)
          .set({ quantity: () => `"quantity" + :delta` })
          .where('id = :id AND "quantity" + :delta >= 0', {
            id,
            delta: dto.stockAdjustment,
          })
          .execute();
        if (!res.affected) {
          const now = await manager.findOneByOrFail(ProductSKU, { id });
          throw new BadRequestException(
            `Only ${now.quantity} in stock — can't remove ${-dto.stockAdjustment}`,
          );
        }
      }
    });

    // Replace/clear: drop the superseded SKU image file after the update.
    if (
      previousImagePath &&
      nextImagePath !== previousImagePath &&
      this.fileHandle.belongsTo(UPLOAD_FOLDERS.productSku, previousImagePath)
    ) {
      this.fileHandle.removeIfExists(previousImagePath);
    }
    return this.findOne(id);
  }

  /** Feature-owned upload for the SKU image (product/sku folder). */
  uploadImage(file: Express.Multer.File) {
    return this.fileHandle.uploadFile(file, UPLOAD_FOLDERS.productSku);
  }

  /** Feature-owned removal: deletes the physical file and clears image fields. */
  async removeImage(id: number, user?: JwtPayload) {
    const sku = await this.findOne(id);
    const previousImagePath = sku.imagePath;
    await this.dataSource.transaction(async (manager) => {
      await manager.update(
        ProductSKU,
        { id },
        { imageUrl: '', imagePath: '', ...updaterFields(user) },
      );
    });
    if (previousImagePath) this.fileHandle.removeIfExists(previousImagePath);
    return this.findOne(id);
  }

  private async validateVariants(variants: SkuVariantPairDto[]) {
    const attributeIds = new Set(variants.map((v) => v.attributeId));
    if (attributeIds.size !== variants.length) {
      throw new BadRequestException(
        'Each attribute can appear only once per SKU',
      );
    }
    for (const pair of variants) {
      const [attribute, value] = await Promise.all([
        this.database.attribute.findOne({ where: { id: pair.attributeId } }),
        this.database.attributeValue.findOne({
          where: { id: pair.attributeValueId },
        }),
      ]);
      if (!attribute) {
        throw new BadRequestException(
          `Attribute ${pair.attributeId} not found`,
        );
      }
      if (!value || value.attributeId !== pair.attributeId) {
        throw new BadRequestException(
          `AttributeValue ${pair.attributeValueId} does not belong to attribute ${pair.attributeId}`,
        );
      }
      if (!attribute.isActive) {
        throw new BadRequestException(
          `Attribute "${attribute.name}" is inactive`,
        );
      }
      if (!value.isActive) {
        throw new BadRequestException(
          `Attribute value "${value.name}" is inactive`,
        );
      }
    }
  }

  /**
   * Two SKUs of one product must not describe the same variant (e.g. two
   * "Size=M / Color=Red" rows): the storefront could never tell them apart.
   */
  private async ensureUniqueCombination(
    productId: number,
    variants: SkuVariantPairDto[],
  ) {
    const key = (pairs: { attributeId: number; attributeValueId: number }[]) =>
      pairs
        .map((p) => `${p.attributeId}:${p.attributeValueId}`)
        .sort()
        .join('|');
    const wanted = key(variants);
    const existing = await this.database.productSKU.find({
      where: { productId },
      relations: { skuVariants: true },
    });
    const clash = existing.find((sku) => key(sku.skuVariants ?? []) === wanted);
    if (clash) {
      throw new BadRequestException(
        `SKU ${clash.sku} already has this attribute combination`,
      );
    }
  }

  private validateDiscount(dto: {
    price: number;
    discountedPrice?: number | null;
    discountedPriceStartDate?: string;
    discountedPriceEndDate?: string;
  }) {
    if (
      dto.discountedPrice !== undefined &&
      dto.discountedPrice !== null &&
      dto.discountedPrice > dto.price
    ) {
      throw new BadRequestException('discountedPrice cannot exceed price');
    }
    if (dto.discountedPriceStartDate && dto.discountedPriceEndDate) {
      if (
        new Date(dto.discountedPriceEndDate) <=
        new Date(dto.discountedPriceStartDate)
      ) {
        throw new BadRequestException(
          'discountedPriceEndDate must be after discountedPriceStartDate',
        );
      }
    }
  }
}
