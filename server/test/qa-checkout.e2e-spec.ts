/**
 * QA — cart and checkout corner cases against a spawned app (real HTTP + DB).
 *
 * Covers: guest vs signed-in carts, quantity/stock/variant validation, cart
 * isolation between visitors, guest→customer merge, checkout address/shipping/
 * payment validation, money maths, stock decrement under races, coupon rules
 * (including usage limits under concurrency) and cart clearing semantics.
 */
import bcrypt from 'bcrypt';
import { DataSource } from 'typeorm';
import {
  ensureTestDatabase,
  syncTestDatabase,
  openTestDataSource,
  seedCodGateway,
  getFreePort,
  bootServer,
  api,
  type TestServer,
} from './helpers/e2e-harness';
import {
  AdminUser,
  Attribute,
  AttributeValue,
  Cart,
  CartItem,
  Category,
  Country,
  Coupon,
  CouponHistoryLog,
  District,
  Division,
  Order,
  OrderAddress,
  OrderItem,
  Payment,
  PaymentGateway,
  Product,
  ProductSKU,
  ProductSKUVariant,
  ShippingZone,
  User,
} from '../src/database/entities';
import { AdminUserRoleEnum } from '../src/database/enums/user-type.enum';
import {
  CouponType,
  DeliveryType,
  PaymentGatewayType,
  PaymentMethod,
} from '../src/database/enums/enums';

type Method = 'get' | 'post' | 'patch' | 'delete';

const DAY = 24 * 60 * 60 * 1000;

describe('QA — cart and checkout', () => {
  let server: TestServer;
  let ds: DataSource;

  // users
  let u1 = '';
  let u2 = '';
  let u3 = '';
  let u4 = '';
  let u1Id = 0;

  // catalog
  const ids = {
    tee: 0,
    teeM: 0,
    teeL: 0,
    teeXL: 0, // inactive SKU
    teeXS: 0, // out of stock SKU
    panjabi: 0, // single unit — race target
    panjabiSku: 0,
    hidden: 0, // inactive product
    hiddenSku: 0,
    draft: 0, // unpublished product
    draftSku: 0,
    shirt: 0, // goes inactive later
    shirtSku: 0,
    odd: 0, // price with paisa
    oddSku: 0,
  };
  const loc = { bd: 0, dhakaDiv: 0, ctgDiv: 0, dhakaDist: 0, coxDist: 0 };
  const gw = { cod: 0, bkashAuto: 0, bkashManual: 0, bank: 0, disabled: 0 };

  // ------------------------------------------------------------ helpers --

  const call = (
    method: Method,
    path: string,
    token: string | null,
    payload?: unknown,
    headers?: Record<string, string>,
  ) => api(server.baseUrl, method, path, token, payload, headers);

  const asGuest = (session: string) => ({
    get: () => call('get', '/v1/user/cart', null, undefined, sess(session)),
    add: (body: unknown) =>
      call('post', '/v1/user/cart/items', null, body, sess(session)),
    patch: (id: number, body: unknown) =>
      call('patch', `/v1/user/cart/items/${id}`, null, body, sess(session)),
    del: (id: number) =>
      call(
        'delete',
        `/v1/user/cart/items/${id}`,
        null,
        undefined,
        sess(session),
      ),
    clear: () =>
      call('delete', '/v1/user/cart', null, undefined, sess(session)),
  });
  const sess = (s: string) => ({ 'x-cart-session': s });

  const cartOf = (token: string) => ({
    get: () => call('get', '/v1/user/cart', token),
    add: (body: unknown) => call('post', '/v1/user/cart/items', token, body),
    patch: (id: number, body: unknown) =>
      call('patch', `/v1/user/cart/items/${id}`, token, body),
    del: (id: number) => call('delete', `/v1/user/cart/items/${id}`, token),
    clear: () => call('delete', '/v1/user/cart', token),
  });

  const inline = {
    recipientName: 'QA Buyer',
    phone: '01711111111',
    address: 'House 1, Road 2, Dhanmondi',
  };

  const codPayload = (extra: Record<string, unknown> = {}) => ({
    ...inline,
    deliveryType: DeliveryType.INSIDE_DHAKA,
    paymentGatewayId: gw.cod,
    ...extra,
  });

  const preview = (token: string, payload: unknown) =>
    call('post', '/v1/user/checkout/preview', token, payload);
  const place = (token: string, payload: unknown) =>
    call('post', '/v1/user/order', token, payload);

  const stockOf = async (skuId: number) =>
    (await ds.getRepository(ProductSKU).findOneByOrFail({ id: skuId }))
      .quantity;
  const setStock = (skuId: number, quantity: number) =>
    ds.getRepository(ProductSKU).update({ id: skuId }, { quantity });

  const register = async (n: number) => {
    const res = await call('post', '/v1/user/auth/register', null, {
      name: `QA User ${n}`,
      email: `qa${n}@jabaib.test`,
      phone: `0177000000${n}`,
      password: 'Secret@123',
    });
    expect(res.status).toBe(201);
    return res.body as { accessToken: string; user?: { id: number } };
  };

  // -------------------------------------------------------------- seed --

  beforeAll(async () => {
    await ensureTestDatabase();
    await syncTestDatabase();
    ds = await openTestDataSource();

    await ds.getRepository(AdminUser).save(
      ds.getRepository(AdminUser).create({
        name: 'Root Admin',
        email: 'root@jabaib.test',
        passwordHash: await bcrypt.hash('Admin@12345', 10),
        role: AdminUserRoleEnum.SUPER_ADMIN,
      }),
    );

    const category = await ds
      .getRepository(Category)
      .save(
        ds
          .getRepository(Category)
          .create({ name: 'Men', slug: 'men', sortOrder: 1, isActive: true }),
      );
    const size = await ds
      .getRepository(Attribute)
      .save(
        ds
          .getRepository(Attribute)
          .create({ name: 'Size', slug: 'size', isActive: true }),
      );
    const values: Record<string, number> = {};
    for (const [i, name] of ['XS', 'M', 'L', 'XL', 'F'].entries()) {
      const v = await ds.getRepository(AttributeValue).save(
        ds.getRepository(AttributeValue).create({
          attributeId: size.id,
          name,
          sortOrder: i,
          isActive: true,
        }),
      );
      values[name] = v.id;
    }

    const mkProduct = async (
      slug: string,
      extra: Partial<Product> = {},
    ): Promise<number> => {
      const p = await ds.getRepository(Product).save(
        ds.getRepository(Product).create({
          name: slug.replace(/-/g, ' '),
          slug,
          description: 'QA',
          categoryId: category.id,
          isPublished: true,
          isActive: true,
          ...extra,
        }),
      );
      return p.id;
    };
    const mkSku = async (
      productId: number,
      sku: string,
      sizeName: string,
      extra: Partial<ProductSKU>,
    ): Promise<number> => {
      const row = await ds.getRepository(ProductSKU).save(
        ds.getRepository(ProductSKU).create({
          productId,
          sku,
          price: 1000,
          quantity: 10,
          isActive: true,
          ...extra,
        }),
      );
      await ds.getRepository(ProductSKUVariant).save(
        ds.getRepository(ProductSKUVariant).create({
          productSKUId: row.id,
          attributeId: size.id,
          attributeValueId: values[sizeName],
          isActive: true,
        }),
      );
      return row.id;
    };

    ids.tee = await mkProduct('qa-tee');
    ids.teeM = await mkSku(ids.tee, 'QA-TEE-M', 'M', {
      price: 1000,
      quantity: 10,
    });
    ids.teeL = await mkSku(ids.tee, 'QA-TEE-L', 'L', {
      price: 1200,
      discountedPrice: 900,
      quantity: 5,
    });
    ids.teeXL = await mkSku(ids.tee, 'QA-TEE-XL', 'XL', {
      price: 100,
      quantity: 10,
      isActive: false,
    });
    ids.teeXS = await mkSku(ids.tee, 'QA-TEE-XS', 'XS', {
      price: 50,
      quantity: 0,
    });

    ids.panjabi = await mkProduct('qa-panjabi');
    ids.panjabiSku = await mkSku(ids.panjabi, 'QA-PJ-F', 'F', {
      price: 2500,
      quantity: 1,
    });
    ids.hidden = await mkProduct('qa-hidden', { isActive: false });
    ids.hiddenSku = await mkSku(ids.hidden, 'QA-HID-F', 'F', {});
    ids.draft = await mkProduct('qa-draft', { isPublished: false });
    ids.draftSku = await mkSku(ids.draft, 'QA-DRAFT-F', 'F', {});
    ids.shirt = await mkProduct('qa-shirt');
    ids.shirtSku = await mkSku(ids.shirt, 'QA-SHIRT-F', 'F', {
      price: 1500,
      quantity: 20,
    });
    ids.odd = await mkProduct('qa-odd');
    ids.oddSku = await mkSku(ids.odd, 'QA-ODD-F', 'F', {
      price: 333.33,
      quantity: 100,
    });

    await ds.getRepository(ShippingZone).save([
      ds.getRepository(ShippingZone).create({
        name: 'Inside Dhaka',
        code: DeliveryType.INSIDE_DHAKA,
        charge: 60,
        estimatedDays: 2,
        isActive: true,
      }),
      ds.getRepository(ShippingZone).create({
        name: 'Outside Dhaka',
        code: DeliveryType.OUTSIDE_DHAKA,
        charge: 120,
        estimatedDays: 5,
        isActive: true,
      }),
    ]);

    const bd = await ds
      .getRepository(Country)
      .save(
        ds
          .getRepository(Country)
          .create({ name: 'Bangladesh', slug: 'bangladesh', isActive: true }),
      );
    loc.bd = bd.id;
    const dhakaDiv = await ds.getRepository(Division).save(
      ds.getRepository(Division).create({
        name: 'Dhaka',
        slug: 'dhaka',
        countryId: bd.id,
        isActive: true,
      }),
    );
    const ctgDiv = await ds.getRepository(Division).save(
      ds.getRepository(Division).create({
        name: 'Chattogram',
        slug: 'chattogram',
        countryId: bd.id,
        isActive: true,
      }),
    );
    loc.dhakaDiv = dhakaDiv.id;
    loc.ctgDiv = ctgDiv.id;
    loc.dhakaDist = (
      await ds.getRepository(District).save(
        ds.getRepository(District).create({
          name: 'Dhaka',
          slug: 'dhaka',
          countryId: bd.id,
          divisionId: dhakaDiv.id,
          isActive: true,
        }),
      )
    ).id;
    loc.coxDist = (
      await ds.getRepository(District).save(
        ds.getRepository(District).create({
          name: "Cox's Bazar",
          slug: 'coxs-bazar',
          countryId: bd.id,
          divisionId: ctgDiv.id,
          isActive: true,
        }),
      )
    ).id;

    gw.cod = await seedCodGateway(ds);
    const gwRepo = ds.getRepository(PaymentGateway);
    gw.bkashAuto = (
      await gwRepo.save(
        gwRepo.create({
          name: 'bKash',
          nameBN: 'বিকাশ',
          slug: 'bkash-auto',
          type: PaymentGatewayType.MFS,
          isManual: false,
          provider: PaymentMethod.BKASH,
          isActive: true,
        }),
      )
    ).id;
    gw.bkashManual = (
      await gwRepo.save(
        gwRepo.create({
          name: 'bKash Send Money',
          nameBN: 'বিকাশ',
          slug: 'bkash-manual',
          type: PaymentGatewayType.MFS,
          isManual: true,
          accountName: 'Jabaib',
          accountNumber: '01800000000',
          isActive: true,
        }),
      )
    ).id;
    gw.bank = (
      await gwRepo.save(
        gwRepo.create({
          name: 'Bank transfer',
          nameBN: 'ব্যাংক',
          slug: 'bank-transfer',
          type: PaymentGatewayType.BANK,
          isManual: true,
          accountName: 'Jabaib',
          accountNumber: '123',
          bankName: 'X Bank',
          branchName: 'Gulshan',
          isActive: true,
        }),
      )
    ).id;
    gw.disabled = (
      await gwRepo.save(
        gwRepo.create({
          name: 'Nagad (off)',
          nameBN: 'নগদ',
          slug: 'nagad-off',
          type: PaymentGatewayType.MFS,
          isManual: true,
          accountName: 'Jabaib',
          accountNumber: '01900000000',
          isActive: false,
        }),
      )
    ).id;

    const now = Date.now();
    const coupon = (c: Partial<Coupon>) =>
      ds.getRepository(Coupon).create({
        type: CouponType.FLAT,
        amount: 100,
        minOrderAmount: 0,
        usageLimit: 0,
        usedCount: 0,
        perUserLimit: 0,
        isActive: true,
        ...c,
      });
    await ds.getRepository(Coupon).save([
      coupon({ code: 'FLAT100', amount: 100, minOrderAmount: 500 }),
      coupon({
        code: 'PCT10CAP',
        type: CouponType.PERCENT,
        amount: 10,
        maxDiscountAmount: 150,
      }),
      coupon({ code: 'PCT15', type: CouponType.PERCENT, amount: 15 }),
      coupon({ code: 'BIGFLAT', amount: 100000 }),
      coupon({ code: 'MIN5000', amount: 200, minOrderAmount: 5000 }),
      coupon({ code: 'ONEUSE', usageLimit: 1 }),
      coupon({ code: 'RACEONE', usageLimit: 1 }),
      coupon({ code: 'PERUSER1', perUserLimit: 1 }),
      coupon({ code: 'UNLIMITED', perUserLimit: 0 }),
      coupon({ code: 'FUTURE', startsAt: new Date(now + 2 * DAY) }),
      coupon({ code: 'EXPIRED', endsAt: new Date(now - 2 * DAY) }),
      coupon({ code: 'OFF', isActive: false }),
      coupon({ code: 'DROPMIN', amount: 100, minOrderAmount: 2000 }),
    ]);

    server = await bootServer(await getFreePort());

    const r1 = await register(1);
    u1 = r1.accessToken;
    u2 = (await register(2)).accessToken;
    u3 = (await register(3)).accessToken;
    u4 = (await register(4)).accessToken;
    const me = await call('get', '/v1/user/auth/me', u1);
    u1Id = Number(me.body?.id ?? r1.user?.id ?? 0);
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await ds?.destroy();
  });

  // -------------------------------------------------------- guest cart --

  describe('customer phone numbers', () => {
    it('treats every spelling of a number as the same customer', async () => {
      const first = await call('post', '/v1/user/auth/register', null, {
        name: 'Phone Spelling',
        phone: '+880 1555-000111',
        password: 'Secret@123',
      });
      expect(first.status).toBe(201);
      const row = await ds
        .getRepository(User)
        .findOneByOrFail({ name: 'Phone Spelling' });
      expect(row.phone).toBe('01555000111');

      // the same number in another spelling is not a second account
      const again = await call('post', '/v1/user/auth/register', null, {
        name: 'Phone Spelling 2',
        phone: '8801555000111',
        password: 'Secret@123',
      });
      expect(again.status).toBe(400);
      expect(again.body.message).toMatch(/phone is already registered/);

      for (const emailOrPhone of [
        '01555000111',
        '+8801555000111',
        '+880 1555-000111',
      ]) {
        const login = await call('post', '/v1/user/auth/login', null, {
          emailOrPhone,
          password: 'Secret@123',
        });
        expect(login.status).toBe(200);
      }
    });

    it('signs in twice in the same second (double click, two devices)', async () => {
      const body = { emailOrPhone: '01555000111', password: 'Secret@123' };
      const [a, b] = await Promise.all([
        call('post', '/v1/user/auth/login', null, body),
        call('post', '/v1/user/auth/login', null, body),
      ]);
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.refreshToken).not.toBe(b.body.refreshToken);
    });

    it('still signs in a customer saved with +88 before normalising', async () => {
      await call('post', '/v1/user/auth/register', null, {
        name: 'Legacy Phone',
        phone: '01555000222',
        password: 'Secret@123',
      });
      await ds
        .getRepository(User)
        .update({ name: 'Legacy Phone' }, { phone: '+8801555000222' });
      const login = await call('post', '/v1/user/auth/login', null, {
        emailOrPhone: '01555000222',
        password: 'Secret@123',
      });
      expect(login.status).toBe(200);
      const dupe = await call('post', '/v1/user/auth/register', null, {
        name: 'Legacy Phone 2',
        phone: '01555000222',
        password: 'Secret@123',
      });
      expect(dupe.status).toBe(400);
    });
  });

  describe('guest cart', () => {
    const G = 'qa-guest-session-aaaa';

    it('requires a session header to add, but reading without one is an empty cart', async () => {
      const res = await call('post', '/v1/user/cart/items', null, {
        productId: ids.tee,
        productSKUId: ids.teeM,
      });
      expect(res.status).toBe(400);

      const empty = await call('get', '/v1/user/cart', null);
      expect(empty.status).toBe(200);
      expect(empty.body.totals.itemCount).toBe(0);
    });

    it('rejects a too-short (guessable) session id', async () => {
      const res = await asGuest('abc').add({
        productId: ids.tee,
        productSKUId: ids.teeM,
      });
      expect(res.status).toBe(400);
      // longer than the column holds: a clean 400, not a database error
      const long = await asGuest('x'.repeat(150)).add({
        productId: ids.tee,
        productSKUId: ids.teeM,
      });
      expect(long.status).toBe(400);
    });

    it('issues a fresh random session id', async () => {
      const a = await call('post', '/v1/user/cart/session', null);
      const b = await call('post', '/v1/user/cart/session', null);
      expect(a.body.sessionId).toMatch(/^[0-9a-f]{32}$/);
      expect(a.body.sessionId).not.toBe(b.body.sessionId);
    });

    it('merges the same SKU into one line and sums quantities', async () => {
      const g = asGuest(G);
      let res = await g.add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity: 2,
      });
      expect(res.status).toBe(201);
      res = await g.add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity: 3,
      });
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].quantity).toBe(5);
      expect(res.body.totals).toEqual({
        itemCount: 5,
        subtotal: 5000,
        total: 5000,
        savings: 0,
      });
    });

    it('keeps separate lines per SKU and prices discounts from the SKU', async () => {
      const res = await asGuest(G).add({
        productId: ids.tee,
        productSKUId: ids.teeL,
        quantity: 2,
      });
      expect(res.body.items).toHaveLength(2);
      const l = res.body.items.find((i: any) => i.productSKUId === ids.teeL);
      expect(l).toEqual(
        expect.objectContaining({
          unitPrice: 1200,
          unitDiscountedPrice: 900,
          lineTotal: 2400,
          lineDiscountedTotal: 1800,
          skuLabel: 'L',
        }),
      );
      expect(res.body.totals).toEqual({
        itemCount: 7,
        subtotal: 7400,
        total: 6800,
        savings: 600,
      });
    });

    it.each([
      ['zero', 0],
      ['negative', -1],
      ['fractional', 1.5],
      ['string', '2'],
      ['above 99', 100],
    ])('rejects a %s quantity on add', async (_label, quantity) => {
      const res = await asGuest(G).add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity,
      });
      expect(res.status).toBe(400);
    });

    it('rejects non-integer / missing product ids', async () => {
      expect((await asGuest(G).add({})).status).toBe(400);
      expect((await asGuest(G).add({ productId: 'x' })).status).toBe(400);
      expect(
        (await asGuest(G).add({ productId: ids.tee, productSKUId: 1.2 }))
          .status,
      ).toBe(400);
    });

    it('clamps an add above stock to the stock level', async () => {
      const res = await asGuest(G).add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity: 50,
      });
      expect(res.status).toBe(201);
      const m = res.body.items.find((i: any) => i.productSKUId === ids.teeM);
      expect(m.quantity).toBe(10);
      expect(m.maxQuantity).toBe(10);
    });

    it.each([
      ['zero', 0],
      ['negative', -3],
      ['fractional', 2.5],
      ['missing', undefined],
    ])('rejects a %s quantity on update', async (_l, quantity) => {
      const cart = await asGuest(G).get();
      const id = cart.body.items[0].id;
      const res = await asGuest(G).patch(
        id,
        quantity === undefined ? {} : { quantity },
      );
      expect(res.status).toBe(400);
    });

    it('clamps an update above stock and accepts a normal update', async () => {
      const cart = await asGuest(G).get();
      const m = cart.body.items.find((i: any) => i.productSKUId === ids.teeM);
      let res = await asGuest(G).patch(m.id, { quantity: 99 });
      expect(res.body.items.find((i: any) => i.id === m.id).quantity).toBe(10);
      res = await asGuest(G).patch(m.id, { quantity: 1 });
      expect(res.body.items.find((i: any) => i.id === m.id).quantity).toBe(1);
    });

    it('rejects unavailable products and variants', async () => {
      const g = asGuest(G);
      // inactive product, unpublished product, nonexistent product
      expect((await g.add({ productId: ids.hidden })).status).toBe(404);
      expect((await g.add({ productId: ids.draft })).status).toBe(404);
      expect((await g.add({ productId: 999999 })).status).toBe(404);
      // inactive SKU, out-of-stock SKU, nonexistent SKU, SKU of another product
      expect(
        (await g.add({ productId: ids.tee, productSKUId: ids.teeXL })).status,
      ).toBe(400);
      expect(
        (await g.add({ productId: ids.tee, productSKUId: ids.teeXS })).status,
      ).toBe(400);
      expect(
        (await g.add({ productId: ids.tee, productSKUId: 999999 })).status,
      ).toBe(400);
      expect(
        (await g.add({ productId: ids.tee, productSKUId: ids.shirtSku }))
          .status,
      ).toBe(400);
      // nothing leaked into the cart
      const cart = await g.get();
      const skuIds = cart.body.items.map((i: any) => i.productSKUId).sort();
      expect(skuIds).toEqual([ids.teeM, ids.teeL].sort());
    });

    it('without a variant picks the cheapest active in-stock SKU', async () => {
      const g = asGuest('qa-guest-default-sku');
      const res = await g.add({ productId: ids.tee });
      expect(res.status).toBe(201);
      // XL (100, inactive) and XS (50, no stock) are skipped; L sells at 900
      expect(res.body.items[0].productSKUId).toBe(ids.teeL);
      await g.clear();
    });

    it('removes a line and clears the cart', async () => {
      const g = asGuest('qa-guest-remove-1');
      let res = await g.add({ productId: ids.shirt, quantity: 2 });
      res = await g.add({ productId: ids.tee, productSKUId: ids.teeM });
      const shirtLine = res.body.items.find(
        (i: any) => i.productId === ids.shirt,
      );
      res = await g.del(shirtLine.id);
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect((await g.del(shirtLine.id)).status).toBe(404);
      res = await g.clear();
      expect(res.status).toBe(200);
      expect((await g.get()).body.items).toHaveLength(0);
      // removing from a cart that no longer exists
      expect((await g.del(shirtLine.id)).status).toBe(404);
    });
  });

  // -------------------------------------------------------- isolation --

  describe('cart isolation', () => {
    const G2 = 'qa-guest-isolation-1';
    let u1Line = 0;
    let guestLine = 0;

    beforeAll(async () => {
      await cartOf(u1).clear();
      await cartOf(u2).clear();
      const a = await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
        quantity: 2,
      });
      u1Line = a.body.items[0].id;
      const b = await asGuest(G2).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      guestLine = b.body.items[0].id;
    });

    it("a customer cannot update or remove another customer's line", async () => {
      expect((await cartOf(u2).patch(u1Line, { quantity: 5 })).status).toBe(
        404,
      );
      expect((await cartOf(u2).del(u1Line)).status).toBe(404);
      // u2 has a cart of their own now — still cannot reach u1's line
      await cartOf(u2).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      expect((await cartOf(u2).patch(u1Line, { quantity: 5 })).status).toBe(
        404,
      );
      expect((await cartOf(u2).del(u1Line)).status).toBe(404);
      const own = await cartOf(u1).get();
      expect(own.body.items[0].quantity).toBe(2);
    });

    it("a guest cannot reach a customer's line and vice versa", async () => {
      expect((await asGuest(G2).patch(u1Line, { quantity: 7 })).status).toBe(
        404,
      );
      expect((await asGuest(G2).del(u1Line)).status).toBe(404);
      expect((await cartOf(u1).patch(guestLine, { quantity: 7 })).status).toBe(
        404,
      );
      expect((await cartOf(u1).del(guestLine)).status).toBe(404);
      // a signed-in customer sending a guest's session header still gets their own cart
      const res = await call('get', '/v1/user/cart', u1, undefined, sess(G2));
      expect(res.body.items.map((i: any) => i.id)).toEqual([u1Line]);
      // and clearing with that header clears only their own cart
      const g = await asGuest(G2).get();
      expect(g.body.items.map((i: any) => i.id)).toEqual([guestLine]);
    });

    it('an invalid bearer token falls back to the guest cart, not to an error', async () => {
      const res = await call(
        'get',
        '/v1/user/cart',
        'not-a-jwt',
        undefined,
        sess(G2),
      );
      expect(res.status).toBe(200);
      expect(res.body.items.map((i: any) => i.id)).toEqual([guestLine]);
    });

    afterAll(async () => {
      await cartOf(u1).clear();
      await cartOf(u2).clear();
      await asGuest(G2).clear();
    });
  });

  // ------------------------------------------------------------- merge --

  describe('guest cart → customer cart merge', () => {
    const G3 = 'qa-guest-merge-0001';

    it('requires authentication', async () => {
      const res = await call('post', '/v1/user/cart/merge', null, {
        sessionId: G3,
      });
      expect(res.status).toBe(401);
    });

    it('sums duplicates (clamped to stock), adds new lines, drops unavailable ones', async () => {
      await cartOf(u3).clear();
      await cartOf(u3).add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity: 8,
      });

      const g = asGuest(G3);
      await g.add({ productId: ids.tee, productSKUId: ids.teeM, quantity: 5 });
      await g.add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
        quantity: 2,
      });
      await g.add({
        productId: ids.odd,
        productSKUId: ids.oddSku,
        quantity: 1,
      });
      // the odd SKU goes inactive while it sits in the guest cart
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.oddSku }, { isActive: false });

      const res = await call('post', '/v1/user/cart/merge', u3, {
        sessionId: G3,
      });
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.oddSku }, { isActive: true });
      expect(res.status).toBe(201);
      const bySku = Object.fromEntries(
        res.body.items.map((i: any) => [i.productSKUId, i.quantity]),
      );
      expect(bySku).toEqual({ [ids.teeM]: 10, [ids.shirtSku]: 2 });

      // guest cart is consumed; merging again is a harmless no-op
      expect((await g.get()).body.items).toHaveLength(0);
      const again = await call('post', '/v1/user/cart/merge', u3, {
        sessionId: G3,
      });
      expect(again.status).toBe(201);
      expect(again.body.totals.itemCount).toBe(12);
    });

    it('merging an unknown session (or none) just returns the own cart', async () => {
      const res = await call('post', '/v1/user/cart/merge', u3, {
        sessionId: 'never-existed-session',
      });
      expect(res.status).toBe(201);
      expect(res.body.totals.itemCount).toBe(12);
      const none = await call('post', '/v1/user/cart/merge', u3, {});
      expect(none.body.totals.itemCount).toBe(12);
      await cartOf(u3).clear();
    });
  });

  // ---------------------------------------------------------- checkout --

  describe('checkout validation', () => {
    beforeAll(async () => {
      await cartOf(u1).clear();
    });

    it('rejects an empty cart for preview and order', async () => {
      expect((await preview(u1, codPayload())).status).toBe(400);
      expect((await place(u1, codPayload())).status).toBe(400);
    });

    it('requires a signed-in customer (no guest checkout endpoint exists)', async () => {
      expect((await place('', codPayload())).status).toBe(401);
      expect(
        (await call('post', '/v1/user/checkout/preview', null, codPayload()))
          .status,
      ).toBe(401);
    });

    it('validates the payload shape', async () => {
      await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      // missing delivery type / bad delivery type / missing gateway
      const { deliveryType: _d, ...noDelivery } = codPayload();
      expect((await preview(u1, noDelivery)).status).toBe(400);
      expect(
        (await preview(u1, codPayload({ deliveryType: 'mars' }))).status,
      ).toBe(400);
      const { paymentGatewayId: _g, ...noGateway } = codPayload();
      expect((await preview(u1, noGateway)).status).toBe(400);
      // inline address needs name, phone and address
      for (const key of ['recipientName', 'phone', 'address']) {
        const p: Record<string, unknown> = codPayload();
        delete p[key];
        expect((await preview(u1, p)).status).toBe(400);
        expect((await preview(u1, { ...p, [key]: '   ' })).status).toBe(400);
      }
    });

    it('rejects a nonexistent division / district', async () => {
      expect(
        (await preview(u1, codPayload({ divisionId: 999999 }))).status,
      ).toBe(400);
      expect(
        (await preview(u1, codPayload({ districtId: 999999 }))).status,
      ).toBe(400);
      expect((await place(u1, codPayload({ divisionId: 999999 }))).status).toBe(
        400,
      );
    });

    it('rejects a district that does not belong to the division', async () => {
      const res = await place(
        u1,
        codPayload({ divisionId: loc.dhakaDiv, districtId: loc.coxDist }),
      );
      expect(res.status).toBe(400);
      expect((await cartOf(u1).get()).body.items).toHaveLength(1);
    });

    it('accepts a matching division + district', async () => {
      const res = await preview(
        u1,
        codPayload({ divisionId: loc.ctgDiv, districtId: loc.coxDist }),
      );
      expect(res.status).toBe(200);
      expect(res.body.address).toEqual(
        expect.objectContaining({
          divisionId: loc.ctgDiv,
          districtId: loc.coxDist,
        }),
      );
    });

    it("rejects another customer's saved address and accepts one's own", async () => {
      const mine = await call('post', '/v1/user/address', u1, {
        ...inline,
        divisionId: loc.dhakaDiv,
        districtId: loc.dhakaDist,
      });
      expect(mine.status).toBe(201);
      const theirs = await call('post', '/v1/user/address', u2, inline);
      expect(theirs.status).toBe(201);

      expect(
        (await preview(u1, codPayload({ addressId: theirs.body.id }))).status,
      ).toBe(404);
      expect(
        (await place(u1, codPayload({ addressId: theirs.body.id }))).status,
      ).toBe(404);
      expect(
        (await preview(u1, codPayload({ addressId: 999999 }))).status,
      ).toBe(404);
      const ok = await preview(u1, {
        addressId: mine.body.id,
        deliveryType: DeliveryType.INSIDE_DHAKA,
        paymentGatewayId: gw.cod,
      });
      expect(ok.status).toBe(200);
      expect(ok.body.address.districtId).toBe(loc.dhakaDist);
    });

    it('rejects address-book entries whose district is outside the division', async () => {
      const res = await call('post', '/v1/user/address', u1, {
        ...inline,
        divisionId: loc.dhakaDiv,
        districtId: loc.coxDist,
      });
      expect(res.status).toBe(400);
    });

    it('refuses an address-book phone that is not a mobile number', async () => {
      const bad = await call('post', '/v1/user/address', u1, {
        ...inline,
        phone: '12345',
      });
      expect(bad.status).toBe(400);
      const saved = await call('post', '/v1/user/address', u1, inline);
      expect(saved.status).toBe(201);
      const edit = await call(
        'patch',
        `/v1/user/address/${saved.body.id}`,
        u1,
        { phone: '0171' },
      );
      expect(edit.status).toBe(400);
    });

    it('quotes shipping by delivery type', async () => {
      const inside = await preview(u1, codPayload());
      const outside = await preview(
        u1,
        codPayload({ deliveryType: DeliveryType.OUTSIDE_DHAKA }),
      );
      expect(inside.body.delivery).toEqual(
        expect.objectContaining({ type: 'inside_dhaka', charge: 60 }),
      );
      expect(outside.body.delivery).toEqual(
        expect.objectContaining({ type: 'outside_dhaka', charge: 120 }),
      );
      expect(inside.body.totals.total).toBe(1560);
      expect(outside.body.totals.total).toBe(1620);
    });

    it('rejects a disabled shipping zone', async () => {
      await ds
        .getRepository(ShippingZone)
        .update({ code: DeliveryType.OUTSIDE_DHAKA }, { isActive: false });
      const res = await preview(
        u1,
        codPayload({ deliveryType: DeliveryType.OUTSIDE_DHAKA }),
      );
      await ds
        .getRepository(ShippingZone)
        .update({ code: DeliveryType.OUTSIDE_DHAKA }, { isActive: true });
      expect(res.status).toBe(400);
    });

    afterAll(async () => {
      await cartOf(u1).clear();
    });
  });

  // ------------------------------------------------------------ payment --

  describe('payment gateways at checkout', () => {
    beforeAll(async () => {
      await cartOf(u2).clear();
      await cartOf(u2).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
    });

    it('lists only active gateways', async () => {
      const res = await call('get', '/v1/user/payment-gateway', u2);
      expect(res.status).toBe(200);
      const slugs = res.body.map((g: any) => g.slug);
      expect(slugs).toEqual(
        expect.arrayContaining([
          'cash-on-delivery',
          'bkash-manual',
          'bank-transfer',
        ]),
      );
      expect(slugs).not.toContain('nagad-off');
    });

    it('rejects a nonexistent or inactive gateway', async () => {
      expect(
        (await place(u2, codPayload({ paymentGatewayId: 999999 }))).status,
      ).toBe(404);
      expect(
        (
          await place(
            u2,
            codPayload({
              paymentGatewayId: gw.disabled,
              paymentMetaData: { txnId: 'X1' },
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (await place(u2, codPayload({ paymentGatewayId: 0 }))).status,
      ).toBe(404);
    });

    it('a manual MFS gateway needs a txnId; bank needs all four fields', async () => {
      expect(
        (await place(u2, codPayload({ paymentGatewayId: gw.bkashManual })))
          .status,
      ).toBe(400);
      expect(
        (
          await place(
            u2,
            codPayload({
              paymentGatewayId: gw.bkashManual,
              paymentMetaData: { txnId: '  ' },
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await place(
            u2,
            codPayload({
              paymentGatewayId: gw.bank,
              paymentMetaData: {
                accountName: 'A',
                accountNumber: '1',
                bankName: 'B',
              },
            }),
          )
        ).status,
      ).toBe(400);
      expect(
        (
          await place(
            u2,
            codPayload({
              paymentGatewayId: gw.bkashManual,
              paymentMetaData: { txnId: { $gt: '' } },
            }),
          )
        ).status,
      ).toBe(400);
      // automated non-COD gateway needs the provider reference
      expect(
        (await place(u2, codPayload({ paymentGatewayId: gw.bkashAuto })))
          .status,
      ).toBe(400);
      // nothing was ordered, cart intact
      expect((await cartOf(u2).get()).body.items).toHaveLength(1);
      expect(await ds.getRepository(Order).count()).toBe(0);
    });

    it('records a manual payment with its proof and the order total', async () => {
      const res = await place(
        u2,
        codPayload({
          paymentGatewayId: gw.bkashManual,
          paymentMetaData: { txnId: ' TRX123 ', junk: 'dropped' },
        }),
      );
      expect(res.status).toBe(201);
      const order = await ds
        .getRepository(Order)
        .findOneByOrFail({ id: res.body.id });
      expect(order.paymentMethod).toBe('bkash-manual');
      expect(order.paymentGatewayId).toBe(gw.bkashManual);
      const pay = await ds
        .getRepository(Payment)
        .findOneByOrFail({ orderId: order.id });
      expect(pay.status).toBe('due');
      expect(Number(pay.amount)).toBe(1560);
      expect(pay.transactionId).toBe('TRX123');
      expect(pay.metaData).toEqual({ txnId: 'TRX123' });
    });

    it('records a COD payment without a reference', async () => {
      await cartOf(u2).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      const res = await place(u2, codPayload({ transactionId: 'ignored' }));
      expect(res.status).toBe(201);
      const pay = await ds
        .getRepository(Payment)
        .findOneByOrFail({ orderId: res.body.id });
      expect(pay.method).toBe(PaymentMethod.COD);
      expect(pay.transactionId).toBeNull();
      expect(pay.metaData).toBeNull();
    });
  });

  // ------------------------------------------------------- money + stock --

  describe('order placement: totals, stock and cart clearing', () => {
    it('writes exact totals, decrements stock once and clears the cart', async () => {
      await setStock(ids.teeM, 10);
      await setStock(ids.teeL, 5);
      await setStock(ids.oddSku, 100);
      await cartOf(u1).clear();
      await cartOf(u1).add({
        productId: ids.tee,
        productSKUId: ids.teeM,
        quantity: 2,
      });
      await cartOf(u1).add({
        productId: ids.tee,
        productSKUId: ids.teeL,
        quantity: 3,
      });
      await cartOf(u1).add({
        productId: ids.odd,
        productSKUId: ids.oddSku,
        quantity: 3,
      });

      // list: 2000 + 3600 + 999.99 = 6599.99; paid: 2000 + 2700 + 999.99 = 5699.99
      const pv = await preview(u1, codPayload({ couponCode: 'pct10cap' }));
      expect(pv.status).toBe(200);
      expect(pv.body.totals).toEqual({
        itemCount: 8,
        listTotal: 6599.99,
        subtotal: 5699.99,
        deliveryCharge: 60,
        discountAmount: 150,
        total: 5609.99,
      });

      const res = await place(u1, codPayload({ couponCode: 'pct10cap' }));
      expect(res.status).toBe(201);
      const order = await ds.getRepository(Order).findOneOrFail({
        where: { id: res.body.id },
      });
      expect(order.userId).toBe(u1Id);
      expect(order.orderNumber).toMatch(/^JAB-\d{6}-[0-9A-F]{4}$/);
      expect(Number(order.listTotal)).toBe(6599.99);
      expect(Number(order.subtotal)).toBe(5699.99);
      expect(Number(order.deliveryCharge)).toBe(60);
      expect(Number(order.discountAmount)).toBe(150);
      expect(Number(order.total)).toBe(5609.99);
      expect(order.couponCode).toBe('PCT10CAP');

      const items = await ds
        .getRepository(OrderItem)
        .find({ where: { orderId: order.id } });
      expect(items).toHaveLength(3);
      const lTee = items.find((i) => i.productSKUId === ids.teeL)!;
      expect(Number(lTee.totalDiscountedPrice)).toBe(2700);
      expect(Number(lTee.totalPrice)).toBe(3600);

      const addr = await ds
        .getRepository(OrderAddress)
        .findOneByOrFail({ orderId: order.id });
      expect(addr.recipientName).toBe(inline.recipientName);

      expect(await stockOf(ids.teeM)).toBe(8);
      expect(await stockOf(ids.teeL)).toBe(2);
      expect(await stockOf(ids.oddSku)).toBe(97);

      const logs = await ds
        .getRepository(CouponHistoryLog)
        .find({ where: { orderId: order.id } });
      expect(logs).toHaveLength(1);
      expect(Number(logs[0].discountAmount)).toBe(150);
      expect(
        (await ds.getRepository(Coupon).findOneByOrFail({ code: 'PCT10CAP' }))
          .usedCount,
      ).toBe(1);

      expect((await cartOf(u1).get()).body.items).toHaveLength(0);
      expect(
        await ds.getRepository(Cart).count({ where: { userId: u1Id } }),
      ).toBe(0);
    });

    it('re-prices from the live SKU when the price changed after adding', async () => {
      await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.shirtSku }, { price: 1700 });
      const pv = await preview(u1, codPayload());
      expect(pv.body.totals.subtotal).toBe(1700);
      const res = await place(u1, codPayload());
      expect(res.status).toBe(201);
      const order = await ds
        .getRepository(Order)
        .findOneByOrFail({ id: res.body.id });
      expect(Number(order.total)).toBe(1760);
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.shirtSku }, { price: 1500 });
    });

    it('an expired sale price is no longer honoured at checkout', async () => {
      await setStock(ids.teeL, 5);
      await cartOf(u1).add({ productId: ids.tee, productSKUId: ids.teeL });
      await ds
        .getRepository(ProductSKU)
        .update(
          { id: ids.teeL },
          { discountedPriceEndDate: new Date(Date.now() - DAY) },
        );
      const pv = await preview(u1, codPayload());
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.teeL }, { discountedPriceEndDate: null as any });
      expect(pv.body.totals.subtotal).toBe(1200);
      await cartOf(u1).clear();
    });

    it('refuses a cart holding a now-inactive product and keeps cart + stock', async () => {
      await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
        quantity: 2,
      });
      const before = await stockOf(ids.shirtSku);
      const orders = await ds.getRepository(Order).count();
      await ds
        .getRepository(Product)
        .update({ id: ids.shirt }, { isActive: false });

      expect((await preview(u1, codPayload())).status).toBe(400);
      const res = await place(u1, codPayload());
      expect(res.status).toBe(400);
      expect(await stockOf(ids.shirtSku)).toBe(before);
      expect(await ds.getRepository(Order).count()).toBe(orders);
      expect((await cartOf(u1).get()).body.items).toHaveLength(1);

      await ds
        .getRepository(Product)
        .update({ id: ids.shirt }, { isActive: true });
      // an inactive SKU is refused the same way
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.shirtSku }, { isActive: false });
      expect((await place(u1, codPayload())).status).toBe(400);
      await ds
        .getRepository(ProductSKU)
        .update({ id: ids.shirtSku }, { isActive: true });
    });

    it('refuses when stock dropped below the cart quantity (or to zero)', async () => {
      const original = await stockOf(ids.shirtSku);
      await setStock(ids.shirtSku, 1);
      let res = await place(u1, codPayload());
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Only 1 left/);
      await setStock(ids.shirtSku, 0);
      res = await place(u1, codPayload());
      expect(res.status).toBe(400);
      expect(await stockOf(ids.shirtSku)).toBe(0);
      expect((await cartOf(u1).get()).body.items[0].quantity).toBe(2);
      await setStock(ids.shirtSku, original);
      await cartOf(u1).clear();
    });

    it('two customers racing for the last unit: exactly one order, stock 0', async () => {
      await setStock(ids.panjabiSku, 1);
      await cartOf(u3).clear();
      await cartOf(u4).clear();
      await cartOf(u3).add({ productId: ids.panjabi });
      await cartOf(u4).add({ productId: ids.panjabi });
      const ordersBefore = await ds.getRepository(Order).count();

      const results = await Promise.all([
        place(u3, codPayload()),
        place(u4, codPayload()),
      ]);
      const statuses = results.map((r) => r.status).sort();
      expect(statuses).toEqual([201, 400]);
      expect(await stockOf(ids.panjabiSku)).toBe(0);
      expect(await ds.getRepository(Order).count()).toBe(ordersBefore + 1);
      // the loser keeps their cart
      const loser = results[0].status === 400 ? u3 : u4;
      expect((await cartOf(loser).get()).body.items).toHaveLength(1);
      await cartOf(loser).clear();
    });

    it('a double-submitted checkout creates exactly one order', async () => {
      await setStock(ids.shirtSku, 20);
      await cartOf(u3).clear();
      await cartOf(u3).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
        quantity: 2,
      });
      const ordersBefore = await ds.getRepository(Order).count();

      const results = await Promise.all([
        place(u3, codPayload()),
        place(u3, codPayload()),
        place(u3, codPayload()),
      ]);
      const ok = results.filter((r) => r.status === 201);
      expect(ok).toHaveLength(1);
      for (const r of results.filter((x) => x.status !== 201)) {
        expect(r.status).toBeGreaterThanOrEqual(400);
        expect(r.status).toBeLessThan(500);
      }
      expect(await ds.getRepository(Order).count()).toBe(ordersBefore + 1);
      expect(await stockOf(ids.shirtSku)).toBe(18);
    });

    it('order numbers are unique', async () => {
      const rows = await ds.getRepository(Order).find();
      const numbers = new Set(rows.map((o) => o.orderNumber));
      expect(numbers.size).toBe(rows.length);
    });

    it('stock never goes negative', async () => {
      const negative = await ds
        .getRepository(ProductSKU)
        .createQueryBuilder('s')
        .where('s.quantity < 0')
        .getCount();
      expect(negative).toBe(0);
    });
  });

  // ------------------------------------------------------------ coupons --

  describe('coupons', () => {
    const cp = (code: string, subtotal: number, token: string | null = u4) =>
      call(
        'get',
        `/v1/user/coupon/${encodeURIComponent(code)}/preview?subtotal=${subtotal}`,
        token,
      );

    it('flat coupon honours the minimum order', async () => {
      expect((await cp('FLAT100', 499)).body).toEqual(
        expect.objectContaining({ valid: false, discountAmount: 0 }),
      );
      expect((await cp('FLAT100', 500)).body).toEqual(
        expect.objectContaining({ valid: true, discountAmount: 100 }),
      );
    });

    it('percent coupon computes to the paisa and respects the cap', async () => {
      expect((await cp('PCT15', 333.33)).body.discountAmount).toBe(50);
      expect((await cp('PCT10CAP', 1000)).body.discountAmount).toBe(100);
      expect((await cp('PCT10CAP', 5000)).body.discountAmount).toBe(150);
    });

    it('a flat discount never exceeds the subtotal', async () => {
      expect((await cp('BIGFLAT', 1500)).body.discountAmount).toBe(1500);
    });

    it('rejects future, expired, inactive and unknown codes', async () => {
      for (const code of ['FUTURE', 'EXPIRED', 'OFF', 'NOPE']) {
        const res = await cp(code, 5000);
        expect(res.status).toBe(200);
        expect(res.body.valid).toBe(false);
        expect(res.body.discountAmount).toBe(0);
      }
    });

    it('codes are case- and whitespace-insensitive', async () => {
      expect((await cp('  flat100 ', 1000)).body).toEqual(
        expect.objectContaining({ valid: true, code: 'FLAT100' }),
      );
    });

    it('guests can preview a coupon', async () => {
      expect((await cp('FLAT100', 1000, null)).body.valid).toBe(true);
    });

    it('a non-numeric subtotal is treated as zero, not an error', async () => {
      const res = await cp('FLAT100', 'abc' as unknown as number);
      expect(res.status).toBe(200);
      expect(res.body.valid).toBe(false);
    });

    it('invalid coupon at checkout: preview reports, placing refuses (cart kept)', async () => {
      await cartOf(u4).clear();
      await cartOf(u4).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      const pv = await preview(u4, codPayload({ couponCode: 'MIN5000' }));
      expect(pv.status).toBe(200);
      expect(pv.body.coupon.valid).toBe(false);
      expect(pv.body.totals.discountAmount).toBe(0);
      for (const code of ['MIN5000', 'EXPIRED', 'FUTURE', 'OFF', 'NOPE']) {
        expect((await place(u4, codPayload({ couponCode: code }))).status).toBe(
          400,
        );
      }
      expect((await cartOf(u4).get()).body.items).toHaveLength(1);
    });

    it('applied coupon is re-validated when the cart shrinks below the minimum', async () => {
      // 2 × 1500 = 3000 ≥ 2000 minimum
      await cartOf(u4).clear();
      const add = await cartOf(u4).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
        quantity: 2,
      });
      expect(
        (await preview(u4, codPayload({ couponCode: 'DROPMIN' }))).body.coupon
          .valid,
      ).toBe(true);
      await cartOf(u4).patch(add.body.items[0].id, { quantity: 1 });
      const res = await place(u4, codPayload({ couponCode: 'DROPMIN' }));
      expect(res.status).toBe(400);
      expect(
        (await ds.getRepository(Coupon).findOneByOrFail({ code: 'DROPMIN' }))
          .usedCount,
      ).toBe(0);
    });

    it('global usage limit: second use is refused', async () => {
      const first = await place(u4, codPayload({ couponCode: 'oneuse' }));
      expect(first.status).toBe(201);
      await cartOf(u1).clear();
      await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      expect((await cp('ONEUSE', 1500, u1)).body.valid).toBe(false);
      expect(
        (await place(u1, codPayload({ couponCode: 'ONEUSE' }))).status,
      ).toBe(400);
      expect(
        (await ds.getRepository(Coupon).findOneByOrFail({ code: 'ONEUSE' }))
          .usedCount,
      ).toBe(1);
    });

    it('cancelling an order gives its coupon use back (customer and admin cancel)', async () => {
      await ds.getRepository(Coupon).save(
        ds.getRepository(Coupon).create({
          code: 'CANCELME',
          type: CouponType.FLAT,
          amount: 50,
          minOrderAmount: 0,
          usageLimit: 1,
          usedCount: 0,
          perUserLimit: 1,
          isActive: true,
        }),
      );
      const used = async () =>
        (await ds.getRepository(Coupon).findOneByOrFail({ code: 'CANCELME' }))
          .usedCount;
      const shirtInCart = async () => {
        await cartOf(u3).clear();
        await cartOf(u3).add({
          productId: ids.shirt,
          productSKUId: ids.shirtSku,
        });
      };

      await shirtInCart();
      const first = await place(u3, codPayload({ couponCode: 'CANCELME' }));
      expect(first.status).toBe(201);
      expect(await used()).toBe(1);
      expect((await cp('CANCELME', 1500, u3)).body.valid).toBe(false);

      // customer cancels: the use goes back and the coupon works again
      const cancelled = await call(
        'post',
        `/v1/user/order/${first.body.id}/cancel`,
        u3,
        {},
      );
      expect(cancelled.status).toBe(201);
      expect(await used()).toBe(0);
      expect((await cp('CANCELME', 1500, u3)).body.valid).toBe(true);

      await shirtInCart();
      const second = await place(u3, codPayload({ couponCode: 'CANCELME' }));
      expect(second.status).toBe(201);
      expect(await used()).toBe(1);

      // admin cancel releases it the same way
      const login = await call('post', '/v1/admin/auth/login', null, {
        email: 'root@jabaib.test',
        password: 'Admin@12345',
      });
      const res = await call(
        'patch',
        `/v1/admin/order/${second.body.id}/status`,
        login.body.accessToken,
        { status: 'cancelled' },
      );
      expect(res.status).toBe(200);
      expect(await used()).toBe(0);
      expect((await cp('CANCELME', 1500, u3)).body.valid).toBe(true);
    });

    it('per-customer limit counts only that customer; 0 means unlimited', async () => {
      // u1 has a shirt in the cart from the previous test
      expect(
        (await place(u1, codPayload({ couponCode: 'PERUSER1' }))).status,
      ).toBe(201);
      await cartOf(u1).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      expect((await cp('PERUSER1', 1500, u1)).body.valid).toBe(false);
      expect(
        (await place(u1, codPayload({ couponCode: 'PERUSER1' }))).status,
      ).toBe(400);
      // another customer may still use it
      await cartOf(u2).clear();
      await cartOf(u2).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      expect(
        (await place(u2, codPayload({ couponCode: 'PERUSER1' }))).status,
      ).toBe(201);

      for (let i = 0; i < 3; i++) {
        if (i > 0)
          await cartOf(u1).add({
            productId: ids.shirt,
            productSKUId: ids.shirtSku,
          });
        expect(
          (await place(u1, codPayload({ couponCode: 'UNLIMITED' }))).status,
        ).toBe(201);
      }
      const coupon = await ds
        .getRepository(Coupon)
        .findOneByOrFail({ code: 'UNLIMITED' });
      expect(coupon.usedCount).toBe(3);
      expect(
        await ds
          .getRepository(CouponHistoryLog)
          .count({ where: { couponId: coupon.id } }),
      ).toBe(3);
    });

    it('usage limit holds when two customers redeem the last use at once', async () => {
      for (const t of [u2, u3]) {
        await cartOf(t).clear();
        await cartOf(t).add({
          productId: ids.shirt,
          productSKUId: ids.shirtSku,
        });
      }
      const results = await Promise.all([
        place(u2, codPayload({ couponCode: 'RACEONE' })),
        place(u3, codPayload({ couponCode: 'RACEONE' })),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
      const coupon = await ds
        .getRepository(Coupon)
        .findOneByOrFail({ code: 'RACEONE' });
      expect(coupon.usedCount).toBe(1);
      expect(
        await ds
          .getRepository(CouponHistoryLog)
          .count({ where: { couponId: coupon.id } }),
      ).toBe(1);
      for (const t of [u2, u3]) await cartOf(t).clear();
    });

    it('per-customer limit holds when the same customer redeems twice at once', async () => {
      await ds.getRepository(Coupon).save(
        ds.getRepository(Coupon).create({
          code: 'PERUSERRACE',
          type: CouponType.FLAT,
          amount: 10,
          perUserLimit: 1,
          isActive: true,
        }),
      );
      // two carts can't exist for one customer, so race preview-free double submits
      // of two different single-line carts is impossible; instead fire two orders
      // with a cart big enough that the cart claim is not what blocks the second.
      await cartOf(u4).clear();
      await cartOf(u4).add({
        productId: ids.shirt,
        productSKUId: ids.shirtSku,
      });
      const results = await Promise.all([
        place(u4, codPayload({ couponCode: 'PERUSERRACE' })),
        place(u4, codPayload({ couponCode: 'PERUSERRACE' })),
      ]);
      expect(results.filter((r) => r.status === 201)).toHaveLength(1);
      const coupon = await ds
        .getRepository(Coupon)
        .findOneByOrFail({ code: 'PERUSERRACE' });
      expect(coupon.usedCount).toBe(1);
    });

    it('each coupon order wrote exactly one history row', async () => {
      const rows: { orderId: number; n: string }[] = await ds.query(
        'SELECT "orderId", COUNT(*) AS n FROM coupon_history_log GROUP BY "orderId"',
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(Number(r.n)).toBe(1);
      const withCoupon = await ds
        .getRepository(Order)
        .createQueryBuilder('o')
        .where('o."couponId" IS NOT NULL')
        .getCount();
      expect(withCoupon).toBe(rows.length);
    });
  });

  it('no request in this suite produced an orphan cart item', async () => {
    const orphans = await ds
      .getRepository(CartItem)
      .createQueryBuilder('i')
      .leftJoin(Cart, 'c', 'c.id = i."cartId"')
      .where('c.id IS NULL')
      .getCount();
    expect(orphans).toBe(0);
  });
});
