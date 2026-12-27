import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Not } from 'typeorm';
import { DatabaseService } from '../../database/database.service';
import { parseDateRange } from '../utils/date-range.util';
import { JwtPayload } from '../../auth/jwt/jwt-payload';
import {
  Pagination,
  getPaginateData,
} from '../../common/decorators/pagination-params';
import { OrderReturnStatus } from '../../database/enums/enums';
import {
  creatorFields,
  updaterFields,
} from '../../catalog/utils/catalog.utils';
import { UpdateOrderReturnStatusDto } from '../dtos/order-return.dto';

const RETURN_TRANSITIONS: Record<string, OrderReturnStatus[]> = {
  [OrderReturnStatus.REQUESTED]: [
    OrderReturnStatus.APPROVED,
    OrderReturnStatus.REJECTED,
  ],
  [OrderReturnStatus.APPROVED]: [OrderReturnStatus.PICKED_UP],
  [OrderReturnStatus.PICKED_UP]: [
    OrderReturnStatus.REFUNDED,
    OrderReturnStatus.COMPLETED,
  ],
  [OrderReturnStatus.REFUNDED]: [OrderReturnStatus.COMPLETED],
  [OrderReturnStatus.REJECTED]: [],
  [OrderReturnStatus.COMPLETED]: [],
};

@Injectable()
export class AdminOrderReturnService {
  constructor(private readonly database: DatabaseService) {}

  async list(pagination: Pagination, query: Record<string, string>) {
    const qb = this.database.orderReturn
      .createQueryBuilder('ret')
      .leftJoinAndSelect('ret.user', 'user')
      .leftJoinAndSelect('ret.order', 'order')
      .orderBy('ret.id', 'DESC')
      .skip(pagination.offset)
      .take(pagination.size);

    if (query.status)
      qb.andWhere('ret.status = :status', { status: query.status });
    if (query.orderId)
      qb.andWhere('ret.orderId = :orderId', { orderId: Number(query.orderId) });
    if (query.q)
      qb.andWhere('ret.returnNumber ILIKE :returnNumber', {
        returnNumber: `%${query.q}%`,
      });
    if (query.orderNumber)
      qb.andWhere('order.orderNumber ILIKE :orderNumber', {
        orderNumber: `%${query.orderNumber}%`,
      });
    if (query.customerName)
      qb.andWhere('user.name ILIKE :customerName', {
        customerName: `%${query.customerName}%`,
      });
    if (query.refundMethod)
      qb.andWhere('ret.refundMethod = :refundMethod', {
        refundMethod: query.refundMethod,
      });
    const { start, end } = parseDateRange(query);
    if (start) qb.andWhere('ret.createdAt >= :start', { start });
    if (end) qb.andWhere('ret.createdAt <= :end', { end });

    const [data, count] = await qb.getManyAndCount();
    return getPaginateData(data, count, pagination);
  }

  async findOne(id: number) {
    const ret = await this.database.orderReturn.findOne({
      where: { id },
      relations: {
        user: true,
        order: true,
        items: { orderItem: true },
        statusHistory: true,
      },
    });
    if (!ret) throw new NotFoundException('Return not found');
    return ret;
  }

  async updateStatus(
    id: number,
    dto: UpdateOrderReturnStatusDto,
    user?: JwtPayload,
  ) {
    const ret = await this.database.orderReturn.findOne({ where: { id } });
    if (!ret) throw new NotFoundException('Return not found');
    const allowed = RETURN_TRANSITIONS[ret.status] ?? [];
    if (!allowed.includes(dto.status as OrderReturnStatus)) {
      throw new BadRequestException(
        `Cannot move return from "${ret.status}" to "${dto.status}"`,
      );
    }
    if (dto.refundAmount !== undefined) {
      // Never refund more than the customer paid for the whole order, counting
      // what the order's other (not rejected) returns already refund — each
      // return checked alone could otherwise refund the full total again.
      const order = await this.database.order.findOne({
        where: { id: ret.orderId },
      });
      if (order) {
        const others = await this.database.orderReturn.find({
          where: { orderId: ret.orderId, id: Not(ret.id) },
        });
        const committed = others
          .filter((r) => r.status !== (OrderReturnStatus.REJECTED as string))
          .reduce((sum, r) => sum + Number(r.refundAmount ?? 0), 0);
        const max = Math.round((Number(order.total) - committed) * 100) / 100;
        if (dto.refundAmount > max) {
          throw new BadRequestException(
            committed > 0
              ? `Refund cannot exceed ${max} — the order total (${Number(order.total)}) less ${committed} already refunded by its other returns`
              : `Refund cannot exceed the order total (${Number(order.total)})`,
          );
        }
      }
    }
    ret.status = dto.status;
    if (dto.refundAmount !== undefined) ret.refundAmount = dto.refundAmount;
    if (dto.refundMethod !== undefined) ret.refundMethod = dto.refundMethod;
    Object.assign(ret, updaterFields(user));
    await this.database.orderReturn.save(ret);
    await this.database.orderReturnStatusHistory.save(
      this.database.orderReturnStatusHistory.create({
        orderReturnId: id,
        status: dto.status as OrderReturnStatus,
        note: dto.note,
        ...creatorFields(user),
      }),
    );
    return this.findOne(id);
  }
}
