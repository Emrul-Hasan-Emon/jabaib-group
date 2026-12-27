/**
 * QA fixtures for the order-lifecycle e2e specs (`test/qa-orders*.e2e-spec.ts`).
 *
 * Seeds one catalog (two products, three SKUs), shipping zones, a location
 * tree, COD + manual bKash + automated bKash gateways, a coupon, one admin per
 * role and two customers, then boots the compiled app. Every spec gets its own
 * server process so the global 120 req/min throttle is per spec file.
 */
import bcrypt from 'bcrypt';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import {
  ensureTestDatabase,
  syncTestDatabase,
  openTestDataSource,
  seedCodGateway,
  getFreePort,
  bootServer,
  type TestServer,
} from './e2e-harness';
import {
  AdminUser,
  Attribute,
  AttributeValue,
  Category,
  Country,
  Coupon,
  District,
  Division,
  PaymentGateway,
  Product,
  ProductSKU,
  ProductSKUVariant,
  ShippingZone,
  User,
} from '../../src/database/entities';
import { AdminUserRoleEnum } from '../../src/database/enums/user-type.enum';
import {
  CouponType,
  DeliveryType,
  PaymentGatewayType,
  PaymentMethod,
} from '../../src/database/enums/enums';

export const QA_PASSWORD = 'Qa@123456';

export interface QaWorld {
  server: TestServer;
  base: string;
  tokens: {
    superAdmin: string;
    admin: string;
    editor: string;
    alice: string;
    bob: string;
  };
  ids: {
    alice: number;
    bob: number;
    superAdmin: number;
    productA: number;
    productB: number;
    /** product A, size M — price 1000, stock 20 */
    skuA1: number;
    /** product A, size L — price 1000 on sale for 800, stock 5 */
    skuA2: number;
    /** product B — price 500, stock 10 */
    skuB1: number;
    cod: number;
    manualBkash: number;
    autoBkash: number;
    division: number;
    district: number;
    otherDivision: number;
    otherDistrict: number;
  };
  /** Raw DB access for assertions the API does not expose. */
  db: () => Promise<DataSource>;
}

export interface Res {
  status: number;
  body: any;
}

/**
 * HTTP helper with a throttle safety net: a 429 waits for Retry-After and
 * retries, so a spec never fails just because it is chatty.
 */
export async function call(
  base: string,
  method: 'get' | 'post' | 'patch' | 'put' | 'delete',
  path: string,
  token: string | null,
  payload?: unknown,
  headers: Record<string, string> = {},
): Promise<Res> {
  for (let attempt = 0; attempt < 4; attempt++) {
    const req = (request(base) as any)[method](path) as request.Test;
    if (token) req.set('Authorization', `Bearer ${token}`);
    for (const [k, v] of Object.entries(headers)) req.set(k, v);
    if (payload !== undefined) req.send(payload as object);
    const res = await req;
    if (res.status === 429) {
      const wait = Number(res.headers['retry-after'] ?? 10);
      await new Promise((r) => setTimeout(r, (wait + 1) * 1000));
      continue;
    }
    return { status: res.status, body: res.body };
  }
  throw new Error(`Still throttled: ${method.toUpperCase()} ${path}`);
}

export async function bootQaWorld(env: Record<string, string> = {}) {
  await ensureTestDatabase();
  await syncTestDatabase();

  const ds = await openTestDataSource();
  const hash = await bcrypt.hash(QA_PASSWORD, 10);

  const admins = await ds.getRepository(AdminUser).save([
    ds.getRepository(AdminUser).create({
      name: 'QA Super',
      email: 'super@qa.test',
      passwordHash: hash,
      role: AdminUserRoleEnum.SUPER_ADMIN,
    }),
    ds.getRepository(AdminUser).create({
      name: 'QA Admin',
      email: 'admin@qa.test',
      passwordHash: hash,
      role: AdminUserRoleEnum.ADMIN,
    }),
    ds.getRepository(AdminUser).create({
      name: 'QA Editor',
      email: 'editor@qa.test',
      passwordHash: hash,
      role: AdminUserRoleEnum.EDITOR,
    }),
  ]);

  // Customer ids deliberately start after the admin ids are taken, and Alice
  // shares id 1 with the super admin (both tables start at 1).
  const [alice, bob] = await ds.getRepository(User).save([
    ds.getRepository(User).create({
      name: 'Alice Rahman',
      email: 'alice@qa.test',
      phone: '01711110001',
      passwordHash: hash,
      isActive: true,
    }),
    ds.getRepository(User).create({
      name: 'Bob Karim',
      email: 'bob@qa.test',
      phone: '01811110002',
      passwordHash: hash,
      isActive: true,
    }),
  ]);

  const country = await ds
    .getRepository(Country)
    .save(ds.getRepository(Country).create({ name: 'Bangladesh', slug: 'bd' }));
  const [dhaka, ctg] = await ds.getRepository(Division).save([
    ds.getRepository(Division).create({
      name: 'Dhaka',
      slug: 'dhaka',
      countryId: country.id,
    }),
    ds.getRepository(Division).create({
      name: 'Chattogram',
      slug: 'chattogram',
      countryId: country.id,
    }),
  ]);
  const [dhakaDist, ctgDist] = await ds.getRepository(District).save([
    ds.getRepository(District).create({
      name: 'Dhaka',
      slug: 'dhaka',
      countryId: country.id,
      divisionId: dhaka.id,
    }),
    ds.getRepository(District).create({
      name: 'Chattogram',
      slug: 'chattogram',
      countryId: country.id,
      divisionId: ctg.id,
    }),
  ]);

  const category = await ds.getRepository(Category).save(
    ds.getRepository(Category).create({
      name: 'Men',
      slug: 'men',
      sortOrder: 1,
      isActive: true,
    }),
  );
  const size = await ds.getRepository(Attribute).save(
    ds.getRepository(Attribute).create({
      name: 'Size',
      slug: 'size',
      isActive: true,
    }),
  );
  const [m, l] = await ds.getRepository(AttributeValue).save([
    ds.getRepository(AttributeValue).create({
      attributeId: size.id,
      name: 'M',
      sortOrder: 1,
      isActive: true,
    }),
    ds.getRepository(AttributeValue).create({
      attributeId: size.id,
      name: 'L',
      sortOrder: 2,
      isActive: true,
    }),
  ]);
  const [productA, productB] = await ds.getRepository(Product).save([
    ds.getRepository(Product).create({
      name: 'QA Panjabi',
      slug: 'qa-panjabi',
      categoryId: category.id,
      isPublished: true,
      isActive: true,
    }),
    ds.getRepository(Product).create({
      name: 'QA Tupi',
      slug: 'qa-tupi',
      categoryId: category.id,
      isPublished: true,
      isActive: true,
    }),
  ]);
  const [skuA1, skuA2, skuB1] = await ds.getRepository(ProductSKU).save([
    ds.getRepository(ProductSKU).create({
      productId: productA.id,
      sku: 'QA-PANJ-M',
      price: 1000,
      quantity: 20,
      isActive: true,
      isDefault: true,
    }),
    ds.getRepository(ProductSKU).create({
      productId: productA.id,
      sku: 'QA-PANJ-L',
      price: 1000,
      discountedPrice: 800,
      quantity: 5,
      isActive: true,
    }),
    ds.getRepository(ProductSKU).create({
      productId: productB.id,
      sku: 'QA-TUPI',
      price: 500,
      quantity: 10,
      isActive: true,
      isDefault: true,
    }),
  ]);
  await ds.getRepository(ProductSKUVariant).save([
    ds.getRepository(ProductSKUVariant).create({
      productSKUId: skuA1.id,
      attributeId: size.id,
      attributeValueId: m.id,
      isActive: true,
    }),
    ds.getRepository(ProductSKUVariant).create({
      productSKUId: skuA2.id,
      attributeId: size.id,
      attributeValueId: l.id,
      isActive: true,
    }),
  ]);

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

  const cod = await seedCodGateway(ds);
  const [manualBkash, autoBkash] = await ds.getRepository(PaymentGateway).save([
    ds.getRepository(PaymentGateway).create({
      name: 'bKash Send Money',
      nameBN: 'বিকাশ',
      slug: 'bkash-send-money',
      type: PaymentGatewayType.MFS,
      isManual: true,
      accountName: 'Jabaib',
      accountNumber: '01999999999',
      isActive: true,
    }),
    ds.getRepository(PaymentGateway).create({
      name: 'bKash',
      nameBN: 'বিকাশ',
      slug: 'bkash-auto',
      type: PaymentGatewayType.MFS,
      isManual: false,
      provider: PaymentMethod.BKASH,
      isActive: true,
    }),
  ]);

  await ds.getRepository(Coupon).save(
    ds.getRepository(Coupon).create({
      code: 'QA10',
      type: CouponType.FLAT,
      amount: 100,
      minOrderAmount: 0,
      usageLimit: 0,
      usedCount: 0,
      perUserLimit: 1,
      isActive: true,
    }),
  );
  await ds.destroy();

  const server = await bootServer(await getFreePort(), env);
  const base = server.baseUrl;

  const adminToken = async (email: string) => {
    const res = await call(base, 'post', '/v1/admin/auth/login', null, {
      email,
      password: QA_PASSWORD,
    });
    if (!res.body?.accessToken)
      throw new Error(`admin login ${email}: ${JSON.stringify(res.body)}`);
    return res.body.accessToken as string;
  };
  const userToken = async (emailOrPhone: string) => {
    const res = await call(base, 'post', '/v1/user/auth/login', null, {
      emailOrPhone,
      password: QA_PASSWORD,
    });
    if (!res.body?.accessToken)
      throw new Error(
        `user login ${emailOrPhone}: ${JSON.stringify(res.body)}`,
      );
    return res.body.accessToken as string;
  };

  const world: QaWorld = {
    server,
    base,
    tokens: {
      superAdmin: await adminToken('super@qa.test'),
      admin: await adminToken('admin@qa.test'),
      editor: await adminToken('editor@qa.test'),
      alice: await userToken('alice@qa.test'),
      bob: await userToken('bob@qa.test'),
    },
    ids: {
      alice: alice.id,
      bob: bob.id,
      superAdmin: admins[0].id,
      productA: productA.id,
      productB: productB.id,
      skuA1: skuA1.id,
      skuA2: skuA2.id,
      skuB1: skuB1.id,
      cod,
      manualBkash: manualBkash.id,
      autoBkash: autoBkash.id,
      division: dhaka.id,
      district: dhakaDist.id,
      otherDivision: ctg.id,
      otherDistrict: ctgDist.id,
    },
    db: openTestDataSource,
  };
  return world;
}

export interface PlaceOptions {
  lines?: { productId: number; productSKUId: number; quantity: number }[];
  gatewayId?: number;
  paymentMetaData?: Record<string, unknown>;
  transactionId?: string;
  couponCode?: string;
  divisionId?: number;
  districtId?: number;
  deliveryType?: DeliveryType;
}

/** Storefront checkout: fill the customer's cart, then place the order. */
export async function placeOrder(
  w: QaWorld,
  token: string,
  opts: PlaceOptions = {},
): Promise<Res> {
  const lines = opts.lines ?? [
    { productId: w.ids.productA, productSKUId: w.ids.skuA1, quantity: 1 },
  ];
  for (const line of lines) {
    const add = await call(w.base, 'post', '/v1/user/cart/items', token, line);
    if (add.status !== 201)
      throw new Error(`add to cart: ${add.status} ${JSON.stringify(add.body)}`);
  }
  return call(w.base, 'post', '/v1/user/order', token, {
    recipientName: 'QA Recipient',
    phone: '01700000000',
    address: 'House 1, Road 1, Dhanmondi',
    divisionId: opts.divisionId ?? w.ids.division,
    districtId: opts.districtId ?? w.ids.district,
    deliveryType: opts.deliveryType ?? DeliveryType.INSIDE_DHAKA,
    paymentGatewayId: opts.gatewayId ?? w.ids.cod,
    paymentMetaData: opts.paymentMetaData,
    transactionId: opts.transactionId,
    couponCode: opts.couponCode,
  });
}

/** Admin-created order (one request) for the given customer. */
export async function adminOrder(
  w: QaWorld,
  userId: number,
  items = [{ productId: 0, productSKUId: 0, quantity: 1 }],
  extra: Record<string, unknown> = {},
): Promise<Res> {
  const resolved = items.map((i) =>
    i.productId
      ? i
      : {
          productId: w.ids.productA,
          productSKUId: w.ids.skuA1,
          quantity: i.quantity,
        },
  );
  return call(w.base, 'post', '/v1/admin/order', w.tokens.superAdmin, {
    userId,
    items: resolved,
    recipientName: 'Admin Placed',
    phone: '01700000009',
    address: 'Counter sale',
    divisionId: w.ids.division,
    districtId: w.ids.district,
    deliveryType: DeliveryType.INSIDE_DHAKA,
    ...extra,
  });
}

export async function skuStock(w: QaWorld, skuId: number): Promise<number> {
  const ds = await w.db();
  try {
    const rows = await ds.query(
      'SELECT quantity FROM product_sku WHERE id = $1',
      [skuId],
    );
    return Number(rows[0].quantity);
  } finally {
    await ds.destroy();
  }
}

export async function sql(w: QaWorld, query: string, params: unknown[] = []) {
  const ds = await w.db();
  try {
    return await ds.query(query, params);
  } finally {
    await ds.destroy();
  }
}

/** Walk an order through the admin flow up to (and including) `target`. */
export async function advance(
  w: QaWorld,
  orderId: number,
  target: 'confirmed' | 'processing' | 'shipped' | 'delivered',
  token = w.tokens.superAdmin,
) {
  const path = ['confirmed', 'processing', 'shipped', 'delivered'];
  for (const status of path.slice(0, path.indexOf(target) + 1)) {
    const res = await call(
      w.base,
      'patch',
      `/v1/admin/order/${orderId}/status`,
      token,
      { status },
    );
    if (res.status !== 200)
      throw new Error(
        `advance ${status}: ${res.status} ${JSON.stringify(res.body)}`,
      );
  }
}
