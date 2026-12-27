/**
 * QA — returns (customer request → admin workflow) and reviews after delivery.
 */
import {
  adminOrder,
  advance,
  bootQaWorld,
  call,
  sql,
  type QaWorld,
} from './helpers/qa-orders-fixtures';
import { dhakaDate } from '../src/common/dhaka-time';

describe('QA orders — returns & reviews', () => {
  let w: QaWorld;

  beforeAll(async () => {
    w = await bootQaWorld();
  }, 180_000);

  afterAll(async () => {
    await w?.server.stop();
  });

  /** A delivered order for `userId`: 3 × skuA1 and 1 × skuB1. */
  async function deliveredOrder(userId: number) {
    const res = await adminOrder(w, userId, [
      { productId: w.ids.productA, productSKUId: w.ids.skuA1, quantity: 3 },
      { productId: w.ids.productB, productSKUId: w.ids.skuB1, quantity: 1 },
    ]);
    expect(res.status).toBe(201);
    await advance(w, res.body.id, 'delivered');
    const items = res.body.items as { id: number; productSKUId: number }[];
    return {
      id: res.body.id as number,
      total: Number(res.body.total),
      itemA: items.find((i) => i.productSKUId === w.ids.skuA1)!.id,
      itemB: items.find((i) => i.productSKUId === w.ids.skuB1)!.id,
    };
  }

  const requestReturn = (
    orderId: number,
    body: unknown,
    token = w.tokens.alice,
  ) => call(w.base, 'post', `/v1/user/order/${orderId}/return`, token, body);
  const moveReturn = (
    id: number,
    body: Record<string, unknown>,
    token = w.tokens.admin,
  ) =>
    call(w.base, 'patch', `/v1/admin/order-return/${id}/status`, token, body);

  describe('customer return requests', () => {
    it('only delivered orders can be returned', async () => {
      const placed = await adminOrder(w, w.ids.alice);
      await advance(w, placed.body.id, 'shipped');
      const res = await requestReturn(placed.body.id, {
        reason: 'Too small',
        items: [{ orderItemId: placed.body.items[0].id, quantity: 1 }],
      });
      expect(res.status).toBe(400);
      const detail = await call(
        w.base,
        'get',
        `/v1/user/order/${placed.body.id}`,
        w.tokens.alice,
      );
      expect(detail.body.canReturn).toBe(false);
    });

    it('validates items, quantities, ownership and reason', async () => {
      const o = await deliveredOrder(w.ids.alice);
      const other = await deliveredOrder(w.ids.bob);
      const cases: [unknown, number][] = [
        [{ reason: 'x', items: [] }, 400],
        [{ reason: 'x', items: [{ orderItemId: o.itemA, quantity: 4 }] }, 400],
        [{ reason: 'x', items: [{ orderItemId: o.itemA, quantity: 0 }] }, 400],
        [
          { reason: 'x', items: [{ orderItemId: other.itemA, quantity: 1 }] },
          400,
        ],
        [{ items: [{ orderItemId: o.itemA, quantity: 1 }] }, 400],
        [
          { reason: '   ', items: [{ orderItemId: o.itemA, quantity: 1 }] },
          400,
        ],
      ];
      for (const [body, status] of cases) {
        const res = await requestReturn(o.id, body);
        expect({ body, status: res.status }).toEqual({ body, status });
      }
      // someone else's order: 404, not a leak
      const res = await requestReturn(other.id, {
        reason: 'not mine',
        items: [{ orderItemId: other.itemA, quantity: 1 }],
      });
      expect(res.status).toBe(404);
      expect(await sql(w, 'SELECT id FROM order_return')).toHaveLength(0);
    });

    it('the return window closes 7 days after delivery', async () => {
      const o = await deliveredOrder(w.ids.alice);
      await sql(
        w,
        `UPDATE order_status_history SET "createdAt" = now() - interval '8 days' WHERE "orderId" = $1 AND status = 'delivered'`,
        [o.id],
      );
      const detail = await call(
        w.base,
        'get',
        `/v1/user/order/${o.id}`,
        w.tokens.alice,
      );
      expect(detail.body.canReturn).toBe(false);
      const res = await requestReturn(o.id, {
        reason: 'late',
        items: [{ orderItemId: o.itemA, quantity: 1 }],
      });
      expect(res.status).toBe(400);
    });

    it('concurrent duplicate requests open only one return', async () => {
      const o = await deliveredOrder(w.ids.alice);
      const body = {
        reason: 'Double tap',
        items: [{ orderItemId: o.itemA, quantity: 1 }],
      };
      const results = await Promise.all([
        requestReturn(o.id, body),
        requestReturn(o.id, body),
        requestReturn(o.id, body),
      ]);
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      const rows = await sql(
        w,
        'SELECT id FROM order_return WHERE "orderId" = $1',
        [o.id],
      );
      expect(rows).toHaveLength(1);
    });
  });

  describe('full return workflow', () => {
    let o: Awaited<ReturnType<typeof deliveredOrder>>;
    let returnId = 0;

    beforeAll(async () => {
      o = await deliveredOrder(w.ids.alice);
    });

    it('creates a return with a computed refund and a customer history row', async () => {
      const res = await requestReturn(o.id, {
        reason: 'Wrong size',
        items: [{ orderItemId: o.itemA, quantity: 2, reason: 'too tight' }],
        media: ['jabaib/order-return/a.png'],
      });
      expect(res.status).toBe(201);
      returnId = res.body.id;
      expect(res.body.returnNumber).toMatch(/^RET-/);

      const detail = await call(
        w.base,
        'get',
        `/v1/admin/order-return/${returnId}`,
        w.tokens.editor,
      );
      expect(detail.body).toEqual(
        expect.objectContaining({
          status: 'requested',
          refundAmount: 2000,
          reason: 'Wrong size',
          media: ['jabaib/order-return/a.png'],
        }),
      );
      expect(detail.body.items).toHaveLength(1);
      expect(detail.body.statusHistory).toEqual([
        expect.objectContaining({ status: 'requested', creatorType: 'user' }),
      ]);
      expect(JSON.stringify(detail.body)).not.toMatch(/passwordHash/);
    });

    it('a second open return on the same order is refused', async () => {
      const res = await requestReturn(o.id, {
        reason: 'and this one',
        items: [{ orderItemId: o.itemB, quantity: 1 }],
      });
      expect(res.status).toBe(400);
    });

    it('rejects illegal return transitions', async () => {
      for (const status of [
        'picked_up',
        'refunded',
        'completed',
        'requested',
        'bogus',
      ]) {
        expect((await moveReturn(returnId, { status })).status).toBe(400);
      }
    });

    it('rejects a negative refund or one above the order total', async () => {
      expect(
        (await moveReturn(returnId, { status: 'approved', refundAmount: -1 }))
          .status,
      ).toBe(400);
      expect(
        (
          await moveReturn(returnId, {
            status: 'approved',
            refundAmount: o.total + 1,
          })
        ).status,
      ).toBe(400);
      const detail = await call(
        w.base,
        'get',
        `/v1/admin/order-return/${returnId}`,
        w.tokens.admin,
      );
      expect(detail.body.status).toBe('requested');
      expect(detail.body.statusHistory).toHaveLength(1);
    });

    it('walks approved → picked_up → refunded → completed with one history row each', async () => {
      const steps: Record<string, unknown>[] = [
        {
          status: 'approved',
          note: 'ok',
          refundAmount: 1800,
          refundMethod: 'bkash',
        },
        { status: 'picked_up' },
        { status: 'refunded', note: 'sent' },
        { status: 'completed' },
      ];
      for (const [i, step] of steps.entries()) {
        const res = await moveReturn(returnId, step);
        expect(res.status).toBe(200);
        expect(res.body.status).toBe(step.status);
        expect(res.body.statusHistory).toHaveLength(i + 2);
        expect(res.body.statusHistory.at(-1)).toEqual(
          expect.objectContaining({
            status: step.status,
            creatorType: 'admin',
            creatorName: 'QA Admin',
          }),
        );
      }
      const final = await call(
        w.base,
        'get',
        `/v1/admin/order-return/${returnId}`,
        w.tokens.admin,
      );
      expect(final.body.refundAmount).toBe(1800);
      expect(final.body.refundMethod).toBe('bkash');
      // completed is terminal
      expect((await moveReturn(returnId, { status: 'refunded' })).status).toBe(
        400,
      );
    });

    it('after completion only the remaining quantity can be returned', async () => {
      let res = await requestReturn(o.id, {
        reason: 'more',
        items: [{ orderItemId: o.itemA, quantity: 2 }],
      });
      expect(res.status).toBe(400);
      res = await requestReturn(o.id, {
        reason: 'last one',
        items: [{ orderItemId: o.itemA, quantity: 1 }],
      });
      expect(res.status).toBe(201);
    });

    it('a rejected return frees the items for a new request', async () => {
      const o2 = await deliveredOrder(w.ids.bob);
      const first = await requestReturn(
        o2.id,
        { reason: 'meh', items: [{ orderItemId: o2.itemB, quantity: 1 }] },
        w.tokens.bob,
      );
      expect(first.status).toBe(201);
      expect(
        (await moveReturn(first.body.id, { status: 'rejected', note: 'worn' }))
          .status,
      ).toBe(200);
      expect(
        (await moveReturn(first.body.id, { status: 'approved' })).status,
      ).toBe(400);
      const again = await requestReturn(
        o2.id,
        {
          reason: 'meh again',
          items: [{ orderItemId: o2.itemB, quantity: 1 }],
        },
        w.tokens.bob,
      );
      expect(again.status).toBe(201);
    });

    it('the customer sees their returns on the order; list filters work', async () => {
      const detail = await call(
        w.base,
        'get',
        `/v1/user/order/${o.id}`,
        w.tokens.alice,
      );
      expect(detail.body.returns.length).toBe(2);
      let list = await call(
        w.base,
        'get',
        '/v1/admin/order-return?status=completed',
        w.tokens.editor,
      );
      expect(list.body.data.map((r: any) => r.id)).toEqual([returnId]);
      list = await call(
        w.base,
        'get',
        '/v1/admin/order-return?customerName=bob',
        w.tokens.editor,
      );
      expect(
        list.body.data.every((r: any) => r.user.name === 'Bob Karim'),
      ).toBe(true);
      const today = dhakaDate();
      list = await call(
        w.base,
        'get',
        `/v1/admin/order-return?endDate=${today}`,
        w.tokens.editor,
      );
      expect(list.body.data.length).toBeGreaterThan(2);
      list = await call(
        w.base,
        'get',
        '/v1/admin/order-return?startDate=nope',
        w.tokens.editor,
      );
      expect(list.status).toBe(400);
    });

    it('customers cannot reach the admin return API', async () => {
      expect(
        (await moveReturn(returnId, { status: 'approved' }, w.tokens.alice))
          .status,
      ).toBe(403);
      expect(
        (await call(w.base, 'get', '/v1/admin/order-return', null)).status,
      ).toBe(401);
    });
  });

  describe('reviews', () => {
    const review = (body: unknown, token = w.tokens.alice) =>
      call(w.base, 'post', '/v1/user/review', token, body);
    const productReviews = (productId: number) =>
      call(w.base, 'get', `/v1/user/review/product/${productId}`, null);

    it('a review after delivery is linked to the order (verified) and hidden until approved', async () => {
      // Alice has delivered orders containing product A from the tests above.
      const res = await review({
        productId: w.ids.productA,
        rating: 5,
        comment: 'Lovely',
      });
      expect(res.status).toBe(201);
      expect(res.body.isApproved).toBe(false);
      const [row] = await sql(w, 'SELECT "orderId" FROM review WHERE id = $1', [
        res.body.id,
      ]);
      expect(row.orderId).not.toBeNull();
      expect((await productReviews(w.ids.productA)).body.data).toHaveLength(0);

      const approve = await call(
        w.base,
        'patch',
        `/v1/admin/review/${res.body.id}`,
        w.tokens.editor,
        {
          isApproved: true,
        },
      );
      expect(approve.status).toBe(200);
      expect(JSON.stringify(approve.body)).not.toMatch(/passwordHash/);
      const pub = await productReviews(w.ids.productA);
      expect(pub.body.data).toEqual([
        expect.objectContaining({
          rating: 5,
          verified: true,
          user: { name: 'Alice Rahman' },
        }),
      ]);
      expect(pub.body.summary).toEqual(
        expect.objectContaining({ count: 1, average: 5 }),
      );

      const hide = await call(
        w.base,
        'patch',
        `/v1/admin/review/${res.body.id}`,
        w.tokens.editor,
        {
          isApproved: false,
        },
      );
      expect(hide.status).toBe(200);
      expect((await productReviews(w.ids.productA)).body.data).toHaveLength(0);
    });

    it('one review per product per customer; invalid ratings are refused', async () => {
      expect(
        (await review({ productId: w.ids.productA, rating: 4 })).status,
      ).toBe(409);
      expect(
        (await review({ productId: w.ids.productB, rating: 0 })).status,
      ).toBe(400);
      expect(
        (await review({ productId: w.ids.productB, rating: 6 })).status,
      ).toBe(400);
      expect((await review({ productId: 999999, rating: 3 })).status).toBe(404);
      expect(
        (
          await call(w.base, 'post', '/v1/user/review', null, {
            productId: w.ids.productB,
            rating: 3,
          })
        ).status,
      ).toBe(401);
    });

    it("customers cannot delete or moderate others' reviews", async () => {
      const [mine] = await sql(w, 'SELECT id FROM review WHERE "userId" = $1', [
        w.ids.alice,
      ]);
      expect(
        (
          await call(
            w.base,
            'delete',
            `/v1/user/review/${mine.id}`,
            w.tokens.bob,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            w.base,
            'patch',
            `/v1/admin/review/${mine.id}`,
            w.tokens.bob,
            { isApproved: true },
          )
        ).status,
      ).toBe(403);
    });
  });
});
