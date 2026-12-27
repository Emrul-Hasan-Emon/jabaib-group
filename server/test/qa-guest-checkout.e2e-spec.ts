/**
 * Guest checkout against a spawned app (real HTTP + DB).
 *
 * The guest's cart lives in the browser: each request carries the SKU ids and
 * quantities, the server prices them from the database, and nothing is stored
 * until the order is placed (with no userId — the customer is the address).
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
  adminLogin,
  type TestServer,
} from './helpers/e2e-harness';
import {
  AdminUser,
  Attribute,
  AttributeValue,
  Cart,
  Category,
  Country,
  Coupon,
  District,
  Division,
  Order,
  OrderAddress,
  OrderItem,
  Payment,
  Product,
  ProductSKU,
  ProductSKUVariant,
  ShippingZone,
} from '../src/database/entities';
import { AdminUserRoleEnum } from '../src/database/enums/user-type.enum';
import { CouponType, DeliveryType } from '../src/database/enums/enums';

describe('QA — guest checkout', () => {
  let server: TestServer;
  let ds: DataSource;
  let admin = '';

  const ids = {
    m: 0, // 1500 → 1200, stock 5
    l: 0, // 1600, stock 3
    hiddenSku: 0, // product inactive
    offSku: 0, // SKU inactive
  };
  const loc = { dhakaDiv: 0, dhakaDist: 0, ctgDiv: 0 };
  let cod = 0;

  const call = (
    method: 'get' | 'post' | 'patch' | 'delete',
    path: string,
    token: string | null,
    payload?: unknown,
  ) => api(server.baseUrl, method, path, token, payload);

  const body = (extra: Record<string, unknown> = {}) => ({
    recipientName: 'Guest Buyer',
    phone: '01811000000',
    address: 'House 9, Road 1, Mirpur',
    divisionId: loc.dhakaDiv,
    districtId: loc.dhakaDist,
    deliveryType: DeliveryType.INSIDE_DHAKA,
    paymentGatewayId: cod,
    items: [
      { productSKUId: ids.m, quantity: 2 },
      { productSKUId: ids.l, quantity: 1 },
    ],
    ...extra,
  });
  const preview = (b: unknown) =>
    call('post', '/v1/user/guest-checkout/preview', null, b);
  const place = (b: unknown) =>
    call('post', '/v1/user/guest-checkout/order', null, b);
  const stock = async (id: number) =>
    (await ds.getRepository(ProductSKU).findOneByOrFail({ id })).quantity;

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
    const value = async (name: string) =>
      (
        await ds.getRepository(AttributeValue).save(
          ds.getRepository(AttributeValue).create({
            attributeId: size.id,
            name,
            sortOrder: 0,
            isActive: true,
          }),
        )
      ).id;
    const vM = await value('M');
    const vL = await value('L');

    const product = async (slug: string, isActive = true) =>
      (
        await ds.getRepository(Product).save(
          ds.getRepository(Product).create({
            name: slug,
            slug,
            description: 'QA',
            categoryId: category.id,
            isPublished: true,
            isActive,
          }),
        )
      ).id;
    const sku = async (
      productId: number,
      code: string,
      valueId: number,
      extra: Partial<ProductSKU>,
    ) => {
      const row = await ds.getRepository(ProductSKU).save(
        ds.getRepository(ProductSKU).create({
          productId,
          sku: code,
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
          attributeValueId: valueId,
        }),
      );
      return row.id;
    };
    const panjabi = await product('guest-panjabi');
    ids.m = await sku(panjabi, 'G-M', vM, {
      price: 1500,
      discountedPrice: 1200,
      quantity: 5,
    });
    ids.l = await sku(panjabi, 'G-L', vL, { price: 1600, quantity: 3 });
    ids.offSku = await sku(panjabi, 'G-OFF', vL, { isActive: false });
    ids.hiddenSku = await sku(
      await product('guest-hidden', false),
      'G-H',
      vM,
      {},
    );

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
    const division = async (name: string) =>
      (
        await ds.getRepository(Division).save(
          ds.getRepository(Division).create({
            name,
            slug: name.toLowerCase(),
            countryId: bd.id,
            isActive: true,
          }),
        )
      ).id;
    loc.dhakaDiv = await division('Dhaka');
    loc.ctgDiv = await division('Chattogram');
    loc.dhakaDist = (
      await ds.getRepository(District).save(
        ds.getRepository(District).create({
          name: 'Dhaka',
          slug: 'dhaka',
          countryId: bd.id,
          divisionId: loc.dhakaDiv,
          isActive: true,
        }),
      )
    ).id;
    cod = await seedCodGateway(ds);
    await ds.getRepository(Coupon).save(
      ds.getRepository(Coupon).create({
        code: 'GUEST100',
        type: CouponType.FLAT,
        amount: 100,
        minOrderAmount: 0,
        usageLimit: 0,
        usedCount: 0,
        perUserLimit: 0,
        isActive: true,
      }),
    );

    server = await bootServer(await getFreePort());
    admin = await adminLogin(server.baseUrl, 'root@jabaib.test', 'Admin@12345');
  }, 180_000);

  afterAll(async () => {
    await server?.stop();
    await ds?.destroy();
  });

  describe('preview', () => {
    it('prices the browser cart from the database, without login', async () => {
      const res = await preview(
        // A client-sent price is ignored: only SKU ids and quantities count.
        body({
          items: [
            { productSKUId: ids.m, quantity: 2, unitPrice: 1 },
            { productSKUId: ids.l, quantity: 1 },
          ],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.body.totals).toEqual({
        itemCount: 3,
        listTotal: 4600,
        subtotal: 4000,
        deliveryCharge: 60,
        discountAmount: 0,
        total: 4060,
      });
      expect(res.body.items.map((i: any) => i.skuLabel)).toEqual(['M', 'L']);
    });

    it('merges the same SKU sent twice into one line', async () => {
      const res = await preview(
        body({
          items: [
            { productSKUId: ids.m, quantity: 1 },
            { productSKUId: ids.m, quantity: 2 },
          ],
        }),
      );
      expect(res.status).toBe(200);
      expect(res.body.items).toHaveLength(1);
      expect(res.body.items[0].quantity).toBe(3);
    });

    it('stores nothing: no cart and no order rows', async () => {
      expect(await ds.getRepository(Cart).count()).toBe(0);
      expect(await ds.getRepository(Order).count()).toBe(0);
    });

    it.each([
      ['empty cart', { items: [] }],
      ['zero quantity', { items: [{ productSKUId: 1, quantity: 0 }] }],
      ['too many units', { items: [{ productSKUId: 1, quantity: 101 }] }],
      ['missing items', { items: undefined }],
    ])('rejects %s', async (_label, extra) => {
      const res = await preview(body(extra));
      expect(res.status).toBe(400);
    });

    it('rejects unknown, inactive and hidden-product SKUs', async () => {
      for (const productSKUId of [999999, ids.offSku, ids.hiddenSku]) {
        const res = await preview(
          body({ items: [{ productSKUId, quantity: 1 }] }),
        );
        expect(res.status).toBe(400);
        expect(res.body.message).toMatch(/no longer available/);
      }
    });

    it('rejects more units than in stock', async () => {
      const res = await preview(
        body({ items: [{ productSKUId: ids.l, quantity: 4 }] }),
      );
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/Only 3 left/);
    });

    it('needs an inline address — guests have no address book', async () => {
      expect((await preview(body({ address: '' }))).status).toBe(400);
      const saved = await preview(body({ addressId: 1 }));
      expect(saved.status).toBe(400);
      expect(saved.body.message).toMatch(/delivery address/);
    });

    it('needs a Bangladeshi mobile number to reach the customer', async () => {
      for (const phone of ['12345', '01212345678', '0171234567']) {
        const res = await preview(body({ phone }));
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.body.message)).toMatch(
          /valid Bangladeshi mobile/,
        );
      }
      for (const phone of ['+8801712345678', '01712-345678']) {
        expect((await preview(body({ phone }))).status).toBe(200);
      }
    });

    it('rejects a district from another division', async () => {
      const res = await preview(body({ divisionId: loc.ctgDiv }));
      expect(res.status).toBe(400);
    });

    it('asks guests to sign in for a coupon', async () => {
      const res = await preview(body({ couponCode: 'GUEST100' }));
      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Sign in to use a coupon');
    });
  });

  describe('place order', () => {
    let orderId = 0;

    it('writes the order with no account and returns a receipt', async () => {
      const res = await place(body({ note: 'Call first' }));
      expect(res.status).toBe(201);
      orderId = res.body.id;
      expect(res.body.orderNumber).toMatch(/^JAB-/);
      expect(res.body.totals.total).toBe(4060);
      expect(res.body.paymentMethod).toBe('cod');
      expect(res.body.address).toMatchObject({
        recipientName: 'Guest Buyer',
        phone: '01811000000',
      });
      expect(res.body.items).toHaveLength(2);

      const order = await ds
        .getRepository(Order)
        .findOneByOrFail({ id: orderId });
      expect(order.userId).toBeNull();
      expect(order.creatorType).toBe('guest');
      expect(order.status).toBe('pending');
      expect(order.paymentStatus).toBe('due');
      expect(Number(order.total)).toBe(4060);
      expect(order.note).toBe('Call first');
      expect(await ds.getRepository(OrderItem).countBy({ orderId })).toBe(2);
      expect(await ds.getRepository(OrderAddress).countBy({ orderId })).toBe(1);
      expect(await ds.getRepository(Payment).countBy({ orderId })).toBe(1);
      expect(await ds.getRepository(Cart).count()).toBe(0);
    });

    it('takes the ordered units out of stock', async () => {
      expect(await stock(ids.m)).toBe(3);
      expect(await stock(ids.l)).toBe(2);
    });

    it('cannot oversell when two guests race for the last units', async () => {
      const race = body({ items: [{ productSKUId: ids.l, quantity: 2 }] });
      const results = await Promise.all([place(race), place(race)]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(await stock(ids.l)).toBe(0);
    });

    it('shows up for the admin, labelled by the delivery recipient', async () => {
      const list = await call(
        'get',
        '/v1/admin/order?page=0&size=10&customerName=Guest%20Buyer',
        admin,
      );
      expect(list.status).toBe(200);
      const rows = list.body.data ?? list.body;
      expect(rows.some((o: any) => o.id === orderId && o.user === null)).toBe(
        true,
      );
      const byPhone = await call(
        'get',
        '/v1/admin/order?page=0&size=10&mobile=01811000000',
        admin,
      );
      expect((byPhone.body.data ?? byPhone.body).length).toBeGreaterThan(0);

      const detail = await call('get', `/v1/admin/order/${orderId}`, admin);
      expect(detail.status).toBe(200);
      expect(detail.body.user).toBeNull();
    });

    it('goes through the admin status pipeline and cancel restores stock', async () => {
      const before = await stock(ids.m);
      for (const status of ['confirmed', 'cancelled']) {
        const res = await call(
          'patch',
          `/v1/admin/order/${orderId}/status`,
          admin,
          { status },
        );
        expect(res.status).toBe(200);
      }
      expect(await stock(ids.m)).toBe(before + 2);
    });

    it('is not readable through the customer order API', async () => {
      const res = await call('get', `/v1/user/order/${orderId}`, null);
      expect(res.status).toBe(401);
    });
  });
});
