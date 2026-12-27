/**
 * QA — access control around orders: customers only ever see/act on their own
 * orders, customer tokens cannot reach the admin order API, admin tokens cannot
 * impersonate a customer on the customer API, and anonymous callers get 401.
 *
 * Note: Alice (customer id 1) and the super admin (admin id 1) share a numeric
 * id on purpose — that is exactly the collision an admin token would exploit.
 */
import {
  adminOrder,
  bootQaWorld,
  call,
  placeOrder,
  type QaWorld,
} from './helpers/qa-orders-fixtures';

describe('QA orders — access control', () => {
  let w: QaWorld;
  let aliceOrder = 0;
  let bobOrder = 0;

  beforeAll(async () => {
    w = await bootQaWorld();
    expect(w.ids.alice).toBe(w.ids.superAdmin);
    aliceOrder = (await placeOrder(w, w.tokens.alice)).body.id;
    bobOrder = (await placeOrder(w, w.tokens.bob)).body.id;
  }, 180_000);

  afterAll(async () => {
    await w?.server.stop();
  });

  describe('customer ↔ customer', () => {
    it('lists only own orders', async () => {
      const res = await call(w.base, 'get', '/v1/user/order', w.tokens.alice);
      expect(res.status).toBe(200);
      expect(res.body.data.map((o: any) => o.id)).toEqual([aliceOrder]);
    });

    it("cannot read, cancel or return another customer's order", async () => {
      expect(
        (
          await call(
            w.base,
            'get',
            `/v1/user/order/${bobOrder}`,
            w.tokens.alice,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            w.base,
            'post',
            `/v1/user/order/${bobOrder}/cancel`,
            w.tokens.alice,
            {},
          )
        ).status,
      ).toBe(404);
      const ret = await call(
        w.base,
        'post',
        `/v1/user/order/${bobOrder}/return`,
        w.tokens.alice,
        {
          reason: 'x',
          items: [{ orderItemId: 1, quantity: 1 }],
        },
      );
      expect(ret.status).toBe(404);
      const bob = await call(
        w.base,
        'get',
        `/v1/user/order/${bobOrder}`,
        w.tokens.bob,
      );
      expect(bob.body.status).toBe('pending');
    });

    it('cannot see orders an admin placed for someone else', async () => {
      const placed = await adminOrder(w, w.ids.bob);
      expect(
        (
          await call(
            w.base,
            'get',
            `/v1/user/order/${placed.body.id}`,
            w.tokens.alice,
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await call(
            w.base,
            'get',
            `/v1/user/order/${placed.body.id}`,
            w.tokens.bob,
          )
        ).status,
      ).toBe(200);
    });
  });

  describe('anonymous', () => {
    it.each([
      ['get', '/v1/user/order'],
      ['get', '/v1/user/order/1'],
      ['post', '/v1/user/order'],
      ['post', '/v1/user/order/1/cancel'],
      ['post', '/v1/user/order/1/return'],
      ['get', '/v1/admin/order'],
      ['get', '/v1/admin/order/1'],
      ['patch', '/v1/admin/order/1/status'],
      ['post', '/v1/admin/order/1/payment'],
      ['post', '/v1/admin/order'],
    ] as const)('%s %s → 401', async (method, path) => {
      expect((await call(w.base, method, path, null, {})).status).toBe(401);
    });

    it('a forged token is rejected', async () => {
      const [h, p] = w.tokens.alice.split('.');
      const forged = `${h}.${p}.c2lnbmF0dXJl`;
      expect((await call(w.base, 'get', '/v1/user/order', forged)).status).toBe(
        401,
      );
    });

    it('there are no guest orders: checkout requires a customer account', async () => {
      const res = await call(
        w.base,
        'post',
        '/v1/user/order',
        null,
        { deliveryType: 'inside_dhaka', paymentGatewayId: w.ids.cod },
        { 'x-cart-session': 'qa-guest-session-1' },
      );
      expect(res.status).toBe(401);
    });
  });

  describe('customer → admin API', () => {
    it.each([
      ['get', '/v1/admin/order'],
      ['get', '/v1/admin/order/1'],
      ['patch', '/v1/admin/order/1/status'],
      ['post', '/v1/admin/order/1/payment'],
      ['patch', '/v1/admin/order/1/note'],
      ['post', '/v1/admin/order'],
      ['get', '/v1/admin/order-return'],
      ['get', '/v1/admin/review'],
    ] as const)('%s %s → 403', async (method, path) => {
      const res = await call(w.base, method, path, w.tokens.alice, {
        status: 'confirmed',
        note: 'x',
      });
      expect(res.status).toBe(403);
    });
  });

  describe('admin token on the customer API (id collision)', () => {
    it('cannot list or read the customer who shares its id', async () => {
      expect(
        (await call(w.base, 'get', '/v1/user/order', w.tokens.superAdmin))
          .status,
      ).toBe(403);
      expect(
        (
          await call(
            w.base,
            'get',
            `/v1/user/order/${aliceOrder}`,
            w.tokens.superAdmin,
          )
        ).status,
      ).toBe(403);
    });

    it('cannot cancel as that customer', async () => {
      const res = await call(
        w.base,
        'post',
        `/v1/user/order/${aliceOrder}/cancel`,
        w.tokens.superAdmin,
        {},
      );
      expect(res.status).toBe(403);
      const alice = await call(
        w.base,
        'get',
        `/v1/user/order/${aliceOrder}`,
        w.tokens.alice,
      );
      expect(alice.body.status).toBe('pending');
    });

    it("cannot edit that customer's profile", async () => {
      const res = await call(
        w.base,
        'patch',
        '/v1/user/auth/profile',
        w.tokens.superAdmin,
        { name: 'Hijacked' },
      );
      expect(res.status).toBe(403);
      const me = await call(w.base, 'get', '/v1/user/auth/me', w.tokens.alice);
      expect(me.body.name).toBe('Alice Rahman');
    });

    it("is only a guest on public customer routes (cannot see that customer's cart)", async () => {
      await call(w.base, 'post', '/v1/user/cart/items', w.tokens.alice, {
        productId: w.ids.productB,
        productSKUId: w.ids.skuB1,
        quantity: 1,
      });
      const asAdmin = await call(
        w.base,
        'get',
        '/v1/user/cart',
        w.tokens.superAdmin,
      );
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.body.totals.itemCount).toBe(0);
      const asAlice = await call(
        w.base,
        'get',
        '/v1/user/cart',
        w.tokens.alice,
      );
      expect(asAlice.body.totals.itemCount).toBe(1);
    });

    it('public storefront reads still work with an admin token', async () => {
      const res = await call(
        w.base,
        'get',
        '/v1/user/payment-gateway',
        w.tokens.superAdmin,
      );
      expect(res.status).toBe(200);
    });
  });

  describe('admin roles', () => {
    it.each(['superAdmin', 'admin', 'editor'] as const)(
      '%s can list, read and move orders',
      async (role) => {
        const token = w.tokens[role];
        const placed = await adminOrder(w, w.ids.bob);
        expect(
          (await call(w.base, 'get', '/v1/admin/order', token)).status,
        ).toBe(200);
        expect(
          (
            await call(
              w.base,
              'get',
              `/v1/admin/order/${placed.body.id}`,
              token,
            )
          ).status,
        ).toBe(200);
        const res = await call(
          w.base,
          'patch',
          `/v1/admin/order/${placed.body.id}/status`,
          token,
          {
            status: 'confirmed',
          },
        );
        expect(res.status).toBe(200);
      },
    );
  });
});
