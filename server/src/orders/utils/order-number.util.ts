import { BadRequestException } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { EntityManager } from 'typeorm';
import { Order } from '../../database/entities/order.entity';
import { dhakaDate } from '../../common/dhaka-time';

/** `JAB-<yymmdd>-<4 hex>`, retried until unused. */
export async function nextOrderNumber(manager: EntityManager): Promise<string> {
  // The Dhaka date, not the server's: on a UTC server an order placed at
  // 2am in Dhaka would otherwise carry yesterday's date.
  const stamp = dhakaDate().slice(2).replace(/-/g, '');
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = `JAB-${stamp}-${randomBytes(2).toString('hex').toUpperCase()}`;
    const clash = await manager.findOne(Order, {
      where: { orderNumber: candidate },
    });
    if (!clash) return candidate;
  }
  throw new BadRequestException('Could not allocate an order number');
}
