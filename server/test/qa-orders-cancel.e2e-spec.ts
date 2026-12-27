/**
 * QA — cancellation and rejection: who may cancel when, stock restoration
 * (exactly once), coupon usage and payment status after a cancel.
 */
import {
  adminOrder,
  advance,
  bootQaWorld,
  call,
  placeOrder,
  skuStock,
  sql,
  type QaWorld,
} from './helpers/qa-orders-fixtures';

describe('QA orders — cancellation & rejection', () => {
  let w: QaWorld;

  beforeAll(async () => {
    w = await bootQaWorld();
  }, 180_000);

  afterAll(async () => {
    await w?.server.stop();
  });

  const customerCancel = (id: number, token: string, reason?: string) =>
    call(
      w.base,
      'post',
      `/v1/user/order/${id}/cancel`,
      token,
      reason === undefined ? {} : { reason },
    );
  const adminStatus = (
    id: number,
    status: string,
    note?: string,
    token = w.tokens.superAdmin,
  ) =>
    call(w.base, 'patch', `/v1/admin/order/${id}/status`, token, {
      status,
      note,
    });
  const cancelRows = async (id: number) =>
    (
      await sql(
        w,
        `SELECT * FROM order_status_history WHERE "orderId" = $1 AND status = 'cancelled'`,
        [id],
      )
    ).length;

  describe('customer cancel', () => {
    it('cancels own pending order, restores stock once and logs the reason', async () => {
      const before = await skuStock(w, w.ids.skuA1);
      const placed = await placeOrder(w, w.tokens.alice, {
        lines: [
          { productId: w.ids.productA, productSKUId: w.ids.skuA1, quantity: 3 },
        ],
      });
      expect(placed.status).toBe(201);
      const id = placed.body.id;
      expect(await skuStock(w, w.ids.skuA1)).toBe(before - 3);

      const res = await customerCancel(
        id,
        w.tokens.alice,
        'Ordered by mistake',
      );
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('cancelled');
      expect(res.body.canCancel).toBe(false);
      expect(res.body.statusHistory.at(-1)).toEqual(
        expect.objectContaining({
          status: 'cancelled',
          note: 'Ordered by mistake',
        }),
      );
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);

      // second cancel: refused, stock untouched, no extra history
      const again = await customerCancel(id, w.tokens.alice);
      expect(again.status).toBe(400);
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);
      expect(await cancelRows(id)).toBe(1);

      // admin cannot cancel it again either
      const adminAgain = await adminStatus(id, 'cancelled');
      expect(adminAgain.status).toBe(400);
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);
    });

    it('a reason is optional (default note)', async () => {
      const placed = await placeOrder(w, w.tokens.alice);
      const res = await customerCancel(placed.body.id, w.tokens.alice);
      expect(res.status).toBe(201);
      expect(res.body.statusHistory.at(-1).note).toBe('Cancelled by customer');
    });

    it('cannot cancel once confirmed', async () => {
      const placed = await placeOrder(w, w.tokens.alice);
      await advance(w, placed.body.id, 'confirmed');
      const before = await skuStock(w, w.ids.skuA1);
      const res = await customerCancel(placed.body.id, w.tokens.alice);
      expect(res.status).toBe(400);
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);
    });

    it("cannot cancel someone else's order (404, nothing changes)", async () => {
      const placed = await placeOrder(w, w.tokens.bob);
      const before = await skuStock(w, w.ids.skuA1);
      const res = await customerCancel(placed.body.id, w.tokens.alice);
      expect(res.status).toBe(404);
      const detail = await call(
        w.base,
        'get',
        `/v1/admin/order/${placed.body.id}`,
        w.tokens.superAdmin,
      );
      expect(detail.body.status).toBe('pending');
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);
    });

    it('unauthenticated cancel is a 401', async () => {
      const res = await call(
        w.base,
        'post',
        '/v1/user/order/1/cancel',
        null,
        {},
      );
      expect(res.status).toBe(401);
    });

    it('concurrent double cancel restores stock only once', async () => {
      const placed = await placeOrder(w, w.tokens.alice, {
        lines: [
          { productId: w.ids.productB, productSKUId: w.ids.skuB1, quantity: 2 },
        ],
      });
      const id = placed.body.id;
      const before = await skuStock(w, w.ids.skuB1);
      const results = await Promise.all([
        customerCancel(id, w.tokens.alice),
        customerCancel(id, w.tokens.alice),
        adminStatus(id, 'cancelled'),
        customerCancel(id, w.tokens.alice),
      ]);
      expect(results.filter((r) => r.status < 300)).toHaveLength(1);
      expect(await skuStock(w, w.ids.skuB1)).toBe(before + 2);
      expect(await cancelRows(id)).toBe(1);
    });
  });

  describe('admin cancel / reject', () => {
    it.each(['pending', 'confirmed', 'processing', 'shipped'] as const)(
      'cancelling from %s restores stock exactly once',
      async (stage) => {
        const placed = await adminOrder(w, w.ids.bob, [
          { productId: w.ids.productB, productSKUId: w.ids.skuB1, quantity: 1 },
        ]);
        expect(placed.status).toBe(201);
        const id = placed.body.id;
        if (stage !== 'pending') await advance(w, id, stage);
        const before = await skuStock(w, w.ids.skuB1);

        const res = await adminStatus(
          id,
          'cancelled',
          'Customer unreachable',
          w.tokens.editor,
        );
        expect(res.status).toBe(200);
        expect(res.body.status).toBe('cancelled');
        expect(res.body.statusHistory.at(-1)).toEqual(
          expect.objectContaining({
            status: 'cancelled',
            note: 'Customer unreachable',
            creatorType: 'admin',
            creatorName: 'QA Editor',
          }),
        );
        expect(await skuStock(w, w.ids.skuB1)).toBe(before + 1);

        // cancelled is terminal
        for (const next of ['pending', 'confirmed', 'cancelled', 'delivered']) {
          expect((await adminStatus(id, next)).status).toBe(400);
        }
        expect(await skuStock(w, w.ids.skuB1)).toBe(before + 1);
        expect(await cancelRows(id)).toBe(1);
      },
    );

    it('a delivered order cannot be cancelled and keeps its stock', async () => {
      const placed = await adminOrder(w, w.ids.bob);
      await advance(w, placed.body.id, 'delivered');
      const before = await skuStock(w, w.ids.skuA1);
      expect((await adminStatus(placed.body.id, 'cancelled')).status).toBe(400);
      expect(await skuStock(w, w.ids.skuA1)).toBe(before);
    });

    it('restocked units are sellable again', async () => {
      // drain skuA2 (stock 5) with one order, cancel it, then buy again
      const stock = await skuStock(w, w.ids.skuA2);
      const placed = await adminOrder(w, w.ids.alice, [
        {
          productId: w.ids.productA,
          productSKUId: w.ids.skuA2,
          quantity: stock,
        },
      ]);
      expect(placed.status).toBe(201);
      expect(await skuStock(w, w.ids.skuA2)).toBe(0);
      const blocked = await adminOrder(w, w.ids.alice, [
        { productId: w.ids.productA, productSKUId: w.ids.skuA2, quantity: 1 },
      ]);
      expect(blocked.status).toBe(400);
      expect((await adminStatus(placed.body.id, 'cancelled')).status).toBe(200);
      expect(await skuStock(w, w.ids.skuA2)).toBe(stock);
      const again = await adminOrder(w, w.ids.alice, [
        { productId: w.ids.productA, productSKUId: w.ids.skuA2, quantity: 1 },
      ]);
      expect(again.status).toBe(201);
    });
  });

  describe('side effects', () => {
    it('cancelling gives the coupon use back', async () => {
      const placed = await placeOrder(w, w.tokens.bob, { couponCode: 'QA10' });
      expect(placed.status).toBe(201);
      const [coupon] = await sql(
        w,
        `SELECT "usedCount" FROM coupon WHERE code = 'QA10'`,
      );
      expect(coupon.usedCount).toBe(1);
      expect((await customerCancel(placed.body.id, w.tokens.bob)).status).toBe(
        201,
      );
      const [after] = await sql(
        w,
        `SELECT "usedCount" FROM coupon WHERE code = 'QA10'`,
      );
      const logs = await sql(
        w,
        `SELECT "deletedAt" FROM coupon_history_log WHERE "orderId" = $1`,
        [placed.body.id],
      );
      // The order never went ahead: the coupon's total and per-customer
      // counts no longer include it; the history row is kept, soft-deleted.
      expect(after.usedCount).toBe(0);
      expect(logs).toHaveLength(1);
      expect(logs[0].deletedAt).not.toBeNull();
    });

    it('a paid order keeps paymentStatus "paid" after an admin cancel', async () => {
      const placed = await adminOrder(w, w.ids.alice);
      const id = placed.body.id;
      expect(
        (
          await call(
            w.base,
            'post',
            `/v1/admin/order/${id}/payment`,
            w.tokens.superAdmin,
            {},
          )
        ).status,
      ).toBe(201);
      const res = await adminStatus(id, 'cancelled');
      expect(res.status).toBe(200);
      expect(res.body.paymentStatus).toBe('paid');
    });
  });
});
