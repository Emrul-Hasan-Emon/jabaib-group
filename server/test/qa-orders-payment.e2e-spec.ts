/**
 * QA — payments after an order is placed: admin "payment received" for COD and
 * manual gateways (settles the existing due row, never duplicates it), payment
 * status history, and the signed gateway callback.
 */
import * as crypto from 'node:crypto';
import {
  adminOrder,
  advance,
  bootQaWorld,
  call,
  placeOrder,
  sql,
  type QaWorld,
} from './helpers/qa-orders-fixtures';

const SECRET = 'qa-callback-secret';

describe('QA orders — payments', () => {
  let w: QaWorld;

  beforeAll(async () => {
    w = await bootQaWorld({ PAYMENT_CALLBACK_SECRET: SECRET });
  }, 180_000);

  afterAll(async () => {
    await w?.server.stop();
  });

  const record = (
    id: number,
    body: Record<string, unknown> = {},
    token = w.tokens.superAdmin,
  ) => call(w.base, 'post', `/v1/admin/order/${id}/payment`, token, body);
  const detail = (id: number) =>
    call(w.base, 'get', `/v1/admin/order/${id}`, w.tokens.superAdmin);
  const sign = (payload: unknown) =>
    crypto
      .createHmac('sha256', SECRET)
      .update(JSON.stringify(payload))
      .digest('hex');
  const callback = (
    provider: string,
    body: Record<string, unknown>,
    signature?: string | null,
  ) =>
    call(
      w.base,
      'post',
      `/v1/payment/callback/${provider}`,
      null,
      body,
      signature === null
        ? {}
        : { 'x-callback-signature': signature ?? sign(body) },
    );

  describe('admin records COD payment', () => {
    let id = 0;

    it('settles the due payment row created at checkout (no second row)', async () => {
      const placed = await placeOrder(w, w.tokens.alice);
      id = placed.body.id;
      await advance(w, id, 'delivered');
      // exactly what the admin order page sends
      const res = await record(id, {});
      expect(res.status).toBe(201);
      const d = await detail(id);
      expect(d.body.paymentStatus).toBe('paid');
      expect(d.body.payments).toHaveLength(1);
      expect(d.body.payments[0]).toEqual(
        expect.objectContaining({
          status: 'paid',
          amount: d.body.total,
          creatorType: 'user',
        }),
      );
      expect(d.body.payments[0].paidAt).toBeTruthy();
      expect(d.body.paymentStatusHistory.map((h: any) => h.status)).toEqual([
        'due',
        'paid',
      ]);
      expect(d.body.paymentStatusHistory[1]).toEqual(
        expect.objectContaining({
          creatorType: 'admin',
          creatorName: 'QA Super',
        }),
      );
    });

    it('refuses to record a second payment on a paid order', async () => {
      const res = await record(id, {});
      expect(res.status).toBe(400);
      const d = await detail(id);
      expect(d.body.payments).toHaveLength(1);
      expect(d.body.paymentStatusHistory).toHaveLength(2);
    });

    it('the customer sees paid status and a single payment', async () => {
      const res = await call(
        w.base,
        'get',
        `/v1/user/order/${id}`,
        w.tokens.alice,
      );
      expect(res.body.paymentStatus).toBe('paid');
      expect(res.body.payments).toHaveLength(1);
      expect(res.body.paymentStatusHistory.map((h: any) => h.status)).toEqual([
        'due',
        'paid',
      ]);
    });

    it('stores an optional reference on the settled row', async () => {
      const placed = await adminOrder(w, w.ids.bob);
      const res = await record(placed.body.id, { transactionId: 'COD-RCPT-1' });
      expect(res.status).toBe(201);
      const d = await detail(placed.body.id);
      expect(d.body.payments).toHaveLength(1);
      expect(d.body.payments[0]).toEqual(
        expect.objectContaining({
          status: 'paid',
          transactionId: 'COD-RCPT-1',
        }),
      );
    });

    it('rejects a negative or zero amount', async () => {
      const placed = await adminOrder(w, w.ids.bob);
      expect((await record(placed.body.id, { amount: -50 })).status).toBe(400);
      expect((await record(placed.body.id, { amount: 0 })).status).toBe(400);
      expect((await record(placed.body.id, { amount: 'abc' })).status).toBe(
        400,
      );
      const d = await detail(placed.body.id);
      expect(d.body.paymentStatus).toBe('due');
    });

    it('404 for an unknown order; customers and anonymous callers are refused', async () => {
      expect((await record(999999)).status).toBe(404);
      expect((await record(1, {}, w.tokens.alice)).status).toBe(403);
      expect(
        (await call(w.base, 'post', '/v1/admin/order/1/payment', null, {}))
          .status,
      ).toBe(401);
    });
  });

  describe('admin confirms a manual gateway payment', () => {
    it('settles the customer-submitted payment whether or not the reference is re-typed', async () => {
      for (const body of [{}, { transactionId: 'MAN-TX-2' }]) {
        const txn = body.transactionId ?? 'MAN-TX-1';
        const placed = await placeOrder(w, w.tokens.bob, {
          gatewayId: w.ids.manualBkash,
          paymentMetaData: { txnId: txn },
        });
        expect(placed.status).toBe(201);
        const before = await detail(placed.body.id);
        expect(before.body.paymentMethod).toBe('bkash-send-money');
        expect(before.body.payments).toEqual([
          expect.objectContaining({
            status: 'due',
            transactionId: txn,
            metaData: { txnId: txn },
          }),
        ]);
        const res = await record(placed.body.id, body);
        expect(res.status).toBe(201);
        const after = await detail(placed.body.id);
        expect(after.body.paymentStatus).toBe('paid');
        expect(after.body.payments).toEqual([
          expect.objectContaining({
            status: 'paid',
            transactionId: txn,
            metaData: { txnId: txn },
          }),
        ]);
      }
    });

    it('a manual order is not settled by an online gateway callback', async () => {
      const placed = await placeOrder(w, w.tokens.bob, {
        gatewayId: w.ids.manualBkash,
        paymentMetaData: { txnId: 'MAN-TX-9' },
      });
      const body = {
        orderId: placed.body.id,
        transactionId: 'MAN-TX-9',
        status: 'success',
      };
      const res = await callback('bkash', body);
      expect(res.status).toBe(400);
    });
  });

  describe('gateway callback', () => {
    let orderId = 0;
    let total = 0;

    beforeAll(async () => {
      const placed = await placeOrder(w, w.tokens.alice, {
        gatewayId: w.ids.autoBkash,
        transactionId: 'AUTO-TX-1',
      });
      expect(placed.status).toBe(201);
      orderId = placed.body.id;
      total = (await detail(orderId)).body.total;
    });

    it('requires a signature when the secret is configured', async () => {
      const body = {
        orderId,
        transactionId: 'AUTO-TX-1',
        status: 'success',
        amount: total,
      };
      expect((await callback('bkash', body, null)).status).toBe(401);
      expect((await callback('bkash', body, 'zz-not-hex')).status).toBe(401);
      expect(
        (await callback('bkash', body, sign({ ...body, amount: 1 }))).status,
      ).toBe(401);
    });

    it('rejects an unknown provider and a provider that does not match the order', async () => {
      const body = {
        orderId,
        transactionId: 'AUTO-TX-1',
        status: 'success',
        amount: total,
      };
      expect((await callback('paypal', body)).status).toBe(400);
      expect((await callback('nagad', body)).status).toBe(400);
      expect((await callback('cod', body)).status).toBe(400);
    });

    it('rejects a wrong amount, a malformed body and an unknown order', async () => {
      let body: Record<string, unknown> = {
        orderId,
        transactionId: 'AUTO-TX-1',
        status: 'success',
        amount: total - 1,
      };
      expect((await callback('bkash', body)).status).toBe(400);
      body = {
        orderId: String(orderId),
        transactionId: 'AUTO-TX-1',
        status: 'success',
      };
      expect((await callback('bkash', body)).status).toBe(400);
      body = { orderId, transactionId: 'AUTO-TX-1', status: 'maybe' };
      expect((await callback('bkash', body)).status).toBe(400);
      body = { orderId: 999999, transactionId: 'AUTO-TX-1', status: 'success' };
      expect((await callback('bkash', body)).status).toBe(404);
      const d = await detail(orderId);
      expect(d.body.paymentStatus).toBe('due');
      expect(d.body.paymentStatusHistory).toHaveLength(1);
    });

    it('settles the checkout payment row, and a replay is a no-op', async () => {
      const body = {
        orderId,
        transactionId: 'AUTO-TX-1',
        status: 'success',
        amount: total,
      };
      const first = await callback('bkash', body);
      expect(first.status).toBe(201);
      const replay = await callback('bkash', body);
      expect(replay.status).toBe(201);
      const d = await detail(orderId);
      expect(d.body.paymentStatus).toBe('paid');
      expect(d.body.payments).toEqual([
        expect.objectContaining({ status: 'paid', transactionId: 'AUTO-TX-1' }),
      ]);
      expect(d.body.paymentStatusHistory.map((h: any) => h.status)).toEqual([
        'due',
        'paid',
      ]);
    });

    it('a different reference for a paid order is refused; admin cannot double-record', async () => {
      const body = {
        orderId,
        transactionId: 'AUTO-TX-OTHER',
        status: 'success',
        amount: total,
      };
      expect((await callback('bkash', body)).status).toBe(400);
      expect((await record(orderId, {})).status).toBe(400);
      const d = await detail(orderId);
      expect(d.body.payments).toHaveLength(1);
    });

    it('a late "failed" callback does not un-pay a paid order', async () => {
      const body = { orderId, transactionId: 'AUTO-TX-1', status: 'failed' };
      const res = await callback('bkash', body);
      expect(res.status).toBeLessThan(500);
      const d = await detail(orderId);
      expect(d.body.paymentStatus).toBe('paid');
    });

    it('failed then success settles once; admin-recorded orders replay cleanly', async () => {
      const placed = await placeOrder(w, w.tokens.bob, {
        gatewayId: w.ids.autoBkash,
        transactionId: 'AUTO-TX-2',
      });
      const id = placed.body.id;
      const fail = {
        orderId: id,
        transactionId: 'AUTO-TX-2',
        status: 'failed',
      };
      expect((await callback('bkash', fail)).status).toBe(201);
      expect((await detail(id)).body.paymentStatus).toBe('failed');
      const ok = { orderId: id, transactionId: 'AUTO-TX-2', status: 'success' };
      expect((await callback('bkash', ok)).status).toBe(201);
      const d = await detail(id);
      expect(d.body.paymentStatus).toBe('paid');
      expect(d.body.payments).toHaveLength(1);
      expect(d.body.paymentStatusHistory.map((h: any) => h.status)).toEqual([
        'due',
        'failed',
        'paid',
      ]);
    });

    it('admin recording first, then the gateway replaying the same reference, keeps one row', async () => {
      const placed = await placeOrder(w, w.tokens.bob, {
        gatewayId: w.ids.autoBkash,
        transactionId: 'AUTO-TX-3',
      });
      const id = placed.body.id;
      expect((await record(id, {})).status).toBe(201);
      const body = {
        orderId: id,
        transactionId: 'AUTO-TX-3',
        status: 'success',
      };
      expect((await callback('bkash', body)).status).toBe(201);
      const rows = await sql(
        w,
        'SELECT status FROM payment WHERE "orderId" = $1',
        [id],
      );
      expect(rows).toEqual([{ status: 'paid' }]);
    });
  });
});
