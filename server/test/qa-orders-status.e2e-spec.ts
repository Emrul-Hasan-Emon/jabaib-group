/**
 * QA — admin order status journey, history rows, list filters/pagination and
 * admin-created orders.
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
import { dhakaDate } from '../src/common/dhaka-time';

describe('QA orders — status journey', () => {
  let w: QaWorld;

  beforeAll(async () => {
    w = await bootQaWorld();
  }, 180_000);

  afterAll(async () => {
    await w?.server.stop();
  });

  const setStatus = (
    id: number,
    status: string,
    token = w.tokens.superAdmin,
    note?: string,
  ) =>
    call(w.base, 'patch', `/v1/admin/order/${id}/status`, token, {
      status,
      note,
    });

  const historyRows = (id: number) =>
    sql(
      w,
      'SELECT status, "creatorType", "creatorName", "createdBy", note FROM order_status_history WHERE "orderId" = $1 ORDER BY id',
      [id],
    );

  describe('happy path pending → delivered', () => {
    let orderId = 0;

    it('a storefront order starts pending with one history row by the customer', async () => {
      const res = await placeOrder(w, w.tokens.alice);
      expect(res.status).toBe(201);
      orderId = res.body.id;
      const rows = await historyRows(orderId);
      expect(rows).toEqual([
        expect.objectContaining({
          status: 'pending',
          creatorType: 'user',
          createdBy: w.ids.alice,
        }),
      ]);
    });

    it('each forward step writes exactly one history row stamped with the admin', async () => {
      const steps = ['confirmed', 'processing', 'shipped', 'delivered'];
      for (const [i, status] of steps.entries()) {
        const res = await setStatus(
          orderId,
          status,
          w.tokens.admin,
          `step ${i}`,
        );
        expect(res.status).toBe(200);
        expect(res.body.status).toBe(status);
        const rows = await historyRows(orderId);
        expect(rows).toHaveLength(i + 2);
        expect(rows[i + 1]).toEqual(
          expect.objectContaining({
            status,
            creatorType: 'admin',
            creatorName: 'QA Admin',
            note: `step ${i}`,
          }),
        );
      }
    });

    it('a delivered order cannot go back, be cancelled or be re-delivered', async () => {
      for (const status of [
        'pending',
        'confirmed',
        'processing',
        'shipped',
        'delivered',
        'cancelled',
      ]) {
        const res = await setStatus(orderId, status);
        expect(res.status).toBe(400);
      }
      expect(await historyRows(orderId)).toHaveLength(5);
    });

    it('the customer sees the same timeline', async () => {
      const res = await call(
        w.base,
        'get',
        `/v1/user/order/${orderId}`,
        w.tokens.alice,
      );
      expect(res.status).toBe(200);
      expect(res.body.statusHistory.map((h: any) => h.status)).toEqual([
        'pending',
        'confirmed',
        'processing',
        'shipped',
        'delivered',
      ]);
      expect(res.body.canCancel).toBe(false);
      expect(res.body.canReturn).toBe(true);
    });
  });

  describe('illegal transitions', () => {
    let orderId = 0;

    beforeAll(async () => {
      const res = await adminOrder(w, w.ids.bob);
      expect(res.status).toBe(201);
      orderId = res.body.id;
    });

    it.each(['processing', 'shipped', 'delivered', 'returned', 'pending'])(
      'pending → %s is rejected',
      async (status) => {
        const res = await setStatus(orderId, status);
        expect(res.status).toBe(400);
      },
    );

    it('an unknown status is a validation error', async () => {
      const res = await setStatus(orderId, 'teleported');
      expect(res.status).toBe(400);
    });

    it('missing status is a validation error', async () => {
      const res = await call(
        w.base,
        'patch',
        `/v1/admin/order/${orderId}/status`,
        w.tokens.superAdmin,
        {},
      );
      expect(res.status).toBe(400);
    });

    it('going backwards and skipping steps is rejected mid-journey', async () => {
      expect((await setStatus(orderId, 'confirmed')).status).toBe(200);
      expect((await setStatus(orderId, 'pending')).status).toBe(400);
      expect((await setStatus(orderId, 'confirmed')).status).toBe(400);
      expect((await setStatus(orderId, 'shipped')).status).toBe(400);
      expect((await setStatus(orderId, 'processing')).status).toBe(200);
      expect((await setStatus(orderId, 'confirmed')).status).toBe(400);
      expect((await setStatus(orderId, 'delivered')).status).toBe(400);
      // pending (admin-created) + confirmed + processing — nothing else
      const rows = await historyRows(orderId);
      expect(rows.map((r: any) => r.status)).toEqual([
        'pending',
        'confirmed',
        'processing',
      ]);
    });

    it('a 404 for an unknown order and a 400 for a non-numeric id', async () => {
      expect((await setStatus(999999, 'confirmed')).status).toBe(404);
      const res = await call(
        w.base,
        'patch',
        '/v1/admin/order/abc/status',
        w.tokens.superAdmin,
        {
          status: 'confirmed',
        },
      );
      expect(res.status).toBe(400);
    });

    it('concurrent identical transitions write a single history row', async () => {
      const fresh = await adminOrder(w, w.ids.bob);
      const id = fresh.body.id;
      const results = await Promise.all([
        setStatus(id, 'confirmed'),
        setStatus(id, 'confirmed'),
        setStatus(id, 'confirmed'),
      ]);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      const rows = await historyRows(id);
      expect(rows.filter((r: any) => r.status === 'confirmed')).toHaveLength(1);
    });
  });

  describe('admin-created orders', () => {
    it('creates a priced COD order, decrements stock and records history', async () => {
      const before = await skuStock(w, w.ids.skuA2);
      const res = await adminOrder(w, w.ids.alice, [
        { productId: w.ids.productA, productSKUId: w.ids.skuA2, quantity: 2 },
      ]);
      expect(res.status).toBe(201);
      expect(res.body).toEqual(
        expect.objectContaining({
          status: 'pending',
          paymentMethod: 'cod',
          paymentStatus: 'due',
          subtotal: 1600,
          deliveryCharge: 60,
          total: 1660,
          creatorType: 'admin',
        }),
      );
      expect(res.body.payments).toHaveLength(1);
      expect(res.body.statusHistory).toHaveLength(1);
      expect(res.body.paymentStatusHistory).toHaveLength(1);
      expect(await skuStock(w, w.ids.skuA2)).toBe(before - 2);
    });

    it('rejects a quantity above stock without touching stock', async () => {
      const before = await skuStock(w, w.ids.skuA2);
      const res = await adminOrder(w, w.ids.alice, [
        { productId: w.ids.productA, productSKUId: w.ids.skuA2, quantity: 99 },
      ]);
      expect(res.status).toBe(400);
      expect(await skuStock(w, w.ids.skuA2)).toBe(before);
    });

    it('rejects an SKU that belongs to another product', async () => {
      const res = await adminOrder(w, w.ids.alice, [
        { productId: w.ids.productB, productSKUId: w.ids.skuA1, quantity: 1 },
      ]);
      expect(res.status).toBe(400);
    });

    it('rejects an unknown customer, empty items, zero quantity and missing address', async () => {
      expect((await adminOrder(w, 999999)).status).toBe(404);
      expect((await adminOrder(w, w.ids.alice, [])).status).toBe(400);
      expect(
        (
          await adminOrder(w, w.ids.alice, [
            {
              productId: w.ids.productA,
              productSKUId: w.ids.skuA1,
              quantity: 0,
            },
          ])
        ).status,
      ).toBe(400);
      const res = await adminOrder(w, w.ids.alice, undefined, {
        recipientName: undefined,
        phone: undefined,
        address: undefined,
      });
      expect(res.status).toBe(400);
    });

    it("rejects another customer's saved address", async () => {
      const addr = await call(
        w.base,
        'post',
        '/v1/user/address',
        w.tokens.bob,
        {
          recipientName: 'Bob',
          phone: '01811110002',
          address: 'Bob street',
          divisionId: w.ids.division,
          districtId: w.ids.district,
        },
      );
      expect([200, 201]).toContain(addr.status);
      const res = await adminOrder(w, w.ids.alice, undefined, {
        addressId: addr.body.id,
      });
      expect(res.status).toBe(404);
    });
  });

  describe('list filters and pagination', () => {
    beforeAll(async () => {
      // Bob ships outside Dhaka to Chattogram via the manual bKash gateway.
      const res = await placeOrder(w, w.tokens.bob, {
        gatewayId: w.ids.manualBkash,
        paymentMetaData: { txnId: 'QA-FILTER-TX' },
        divisionId: w.ids.otherDivision,
        districtId: w.ids.otherDistrict,
      });
      expect(res.status).toBe(201);
    });

    const list = (qs: string) =>
      call(w.base, 'get', `/v1/admin/order?${qs}`, w.tokens.editor);

    it('filters by status', async () => {
      const res = await list('status=delivered');
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThan(0);
      expect(res.body.data.every((o: any) => o.status === 'delivered')).toBe(
        true,
      );
    });

    it('filters by payment method and payment status', async () => {
      let res = await list('paymentMethod=bkash-send-money');
      expect(res.body.data).toHaveLength(1);
      res = await list('paymentStatus=due');
      expect(res.body.data.every((o: any) => o.paymentStatus === 'due')).toBe(
        true,
      );
      res = await list('paymentStatus=paid');
      expect(res.body.data).toHaveLength(0);
    });

    it('filters by customer name, mobile and order number', async () => {
      let res = await list('customerName=bob');
      expect(res.body.data.length).toBeGreaterThan(0);
      expect(res.body.data.every((o: any) => o.user.name === 'Bob Karim')).toBe(
        true,
      );
      res = await list('mobile=0171111');
      expect(
        res.body.data.every((o: any) => o.user.phone === '01711110001'),
      ).toBe(true);
      const byLocal = res.body.data.map((o: any) => o.id).sort();
      // the same number typed as +880 with spaces finds the same orders
      res = await list(`mobile=${encodeURIComponent('+880 1711-110001')}`);
      expect(res.body.data.length).toBeGreaterThan(0);
      expect(
        res.body.data.every((o: any) => o.user.phone === '01711110001'),
      ).toBe(true);
      expect(byLocal).toEqual(
        expect.arrayContaining(res.body.data.map((o: any) => o.id)),
      );
      res = await list('mobile=0171111');
      const one = res.body.data[0];
      res = await list(`q=${encodeURIComponent(one.orderNumber)}`);
      expect(res.body.data.map((o: any) => o.id)).toEqual([one.id]);
    });

    it('filters by division and district', async () => {
      let res = await list(`divisionId=${w.ids.otherDivision}`);
      expect(res.body.data).toHaveLength(1);
      res = await list(`districtId=${w.ids.otherDistrict}`);
      expect(res.body.data).toHaveLength(1);
      res = await list(
        `divisionId=${w.ids.division}&districtId=${w.ids.otherDistrict}`,
      );
      expect(res.body.data).toHaveLength(0);
    });

    it('filters by date range, including a bare end date covering that whole day', async () => {
      const today = dhakaDate();
      const all = await list('size=100');
      let res = await list(`startDate=${today}&endDate=${today}&size=100`);
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBe(all.body.data.length);
      res = await list('endDate=2000-01-01');
      expect(res.body.data).toHaveLength(0);
      res = await list('startDate=2999-01-01');
      expect(res.body.data).toHaveLength(0);
    });

    it('a day in the date filter is a Dhaka day (orders just after midnight)', async () => {
      const all = await list('size=100');
      const id = all.body.data[0].id as number;
      const [{ createdAt }] = await sql(
        w,
        'SELECT "createdAt" FROM "order" WHERE id = $1',
        [id],
      );
      try {
        // 00:30 on 11 March in Dhaka is still 10 March in UTC
        // a Date, so the driver writes it the way the app does (the column is
        // a timestamp without time zone, in the server's local time)
        await sql(w, 'UPDATE "order" SET "createdAt" = $1 WHERE id = $2', [
          new Date('2026-03-10T18:30:00Z'),
          id,
        ]);
        const ids = async (day: string) =>
          (
            await list(`startDate=${day}&endDate=${day}&size=100`)
          ).body.data.map((o: { id: number }) => o.id);
        expect(await ids('2026-03-11')).toContain(id);
        expect(await ids('2026-03-10')).not.toContain(id);
      } finally {
        await sql(w, 'UPDATE "order" SET "createdAt" = $1 WHERE id = $2', [
          createdAt,
          id,
        ]);
      }
    });

    it('an invalid date filter is a 400, not a 500', async () => {
      const res = await list('startDate=not-a-date');
      expect(res.status).toBe(400);
    });

    it('paginates', async () => {
      const all = await list('size=100');
      const total = all.body.data.length;
      expect(total).toBeGreaterThan(3);
      const p0 = await list('page=0&size=2');
      const p1 = await list('page=1&size=2');
      expect(p0.body.data).toHaveLength(2);
      expect(p1.body.data).toHaveLength(2);
      expect(p0.body.data[0].id).not.toBe(p1.body.data[0].id);
      expect(JSON.stringify(p0.body)).toContain(String(total));
    });
  });

  it('never exposes the customer password hash in order detail or list', async () => {
    const detail = await call(
      w.base,
      'get',
      '/v1/admin/order/1',
      w.tokens.editor,
    );
    expect(detail.status).toBe(200);
    expect(detail.body.user.email).toBe('alice@qa.test');
    expect(JSON.stringify(detail.body)).not.toMatch(/passwordHash|\$2b\$/);
    const list = await call(w.base, 'get', '/v1/admin/order', w.tokens.editor);
    expect(list.body.data.length).toBeGreaterThan(0);
    expect(JSON.stringify(list.body)).not.toMatch(/passwordHash|\$2b\$/);
  });

  describe('order note', () => {
    it('saves an admin note', async () => {
      const fresh = await adminOrder(w, w.ids.alice);
      const res = await call(
        w.base,
        'patch',
        `/v1/admin/order/${fresh.body.id}/note`,
        w.tokens.editor,
        {
          note: 'call before delivery',
        },
      );
      expect(res.status).toBe(200);
      expect(res.body.note).toBe('call before delivery');
    });
  });

  it('advance helper keeps working end to end (sanity)', async () => {
    const fresh = await adminOrder(w, w.ids.alice);
    await advance(w, fresh.body.id, 'delivered', w.tokens.editor);
    const res = await call(
      w.base,
      'get',
      `/v1/admin/order/${fresh.body.id}`,
      w.tokens.editor,
    );
    expect(res.body.status).toBe('delivered');
  });
});
