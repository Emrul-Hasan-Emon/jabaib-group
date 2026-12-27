import { ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { Order } from '../../database/entities/order.entity';
import { OrderItem } from '../../database/entities/order-item.entity';
import { ProductSKU } from '../../database/entities/product-sku.entity';

/**
 * Move an order from `from` to `to` only if it is still in `from` — a
 * compare-and-set, so two concurrent requests (customer cancel + admin cancel,
 * a double click) cannot both apply the change and both write side effects.
 */
export async function transitionOrder(
  manager: EntityManager,
  orderId: number,
  from: string,
  to: string,
  extra: Partial<Order> = {},
): Promise<void> {
  const result = await manager
    .createQueryBuilder()
    .update(Order)
    .set({ ...extra, status: to })
    .where('id = :orderId AND status = :from', { orderId, from })
    .execute();
  if (!result.affected) {
    throw new ConflictException(
      'This order was just updated by someone else — reload and try again',
    );
  }
}

/**
 * Put an order's units back on the shelf. Checkout and admin order creation
 * decrement SKU stock; a cancelled order never ships, so its units must be
 * sellable again. Call only inside the transaction that cancels the order.
 */
export async function restoreOrderStock(
  manager: EntityManager,
  orderId: number,
): Promise<void> {
  const items = await manager.find(OrderItem, { where: { orderId } });
  for (const item of items) {
    if (!item.productSKUId) continue;
    await manager.increment(
      ProductSKU,
      { id: item.productSKUId },
      'quantity',
      item.quantity,
    );
  }
}
