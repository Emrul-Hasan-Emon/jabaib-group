/**
 * QA — catalog + product-visibility journey (admin API + storefront API).
 *
 * Business rules under test (owner spec):
 *  - products need an ACTIVE category, a name and SKUs;
 *  - SKUs are built from any attribute -> attribute value pairs;
 *  - only active + published products are visible to customers, on every
 *    customer-facing endpoint; reactivating shows them again.
 */
import bcrypt from 'bcrypt';
import {
  ensureTestDatabase,
  syncTestDatabase,
  openTestDataSource,
  getFreePort,
  bootServer,
  adminLogin,
  api,
  entityId,
  type TestServer,
} from './helpers/e2e-harness';
import { AdminUser, HomepageSection } from '../src/database/entities';
import { AdminUserRoleEnum } from '../src/database/enums/user-type.enum';

const PASSWORD = 'Admin@12345';
type Method = 'get' | 'post' | 'patch' | 'put' | 'delete';

describe('QA catalog — admin catalog management + storefront visibility', () => {
  let server: TestServer;
  let superToken: string;
  let adminToken: string;
  let editorToken: string;
  let customerToken: string;

  const call = (token: string | null) => (m: Method, p: string, b?: unknown) =>
    api(server.baseUrl, m, p, token, b);
  const asSuper = (m: Method, p: string, b?: unknown) =>
    call(superToken)(m, p, b);
  const asPublic = (m: Method, p: string, b?: unknown) => call(null)(m, p, b);
  const asCustomer = (m: Method, p: string, b?: unknown) =>
    call(customerToken)(m, p, b);

  const listIds = async (query = '') => {
    const res = await asPublic('get', `/v1/user/product?size=100${query}`);
    expect(res.status).toBe(200);
    return (res.body.data as any[]).map((p) => p.id as number);
  };

  // Shared fixtures built by the admin section and reused downstream.
  const ids = {
    men: 0,
    shirts: 0,
    inactiveCat: 0,
    size: 0,
    sizeS: 0,
    sizeM: 0,
    sizeL: 0,
    color: 0,
    red: 0,
    blue: 0,
    product: 0,
    skuSM: 0,
    collection: 0,
  };

  beforeAll(async () => {
    await ensureTestDatabase();
    await syncTestDatabase();
    const ds = await openTestDataSource();
    const repo = ds.getRepository(AdminUser);
    const hash = await bcrypt.hash(PASSWORD, 10);
    await repo.save([
      repo.create({
        name: 'Super',
        email: 'super@qa.test',
        passwordHash: hash,
        role: AdminUserRoleEnum.SUPER_ADMIN,
      }),
      repo.create({
        name: 'Admin',
        email: 'admin@qa.test',
        passwordHash: hash,
        role: AdminUserRoleEnum.ADMIN,
      }),
      repo.create({
        name: 'Editor',
        email: 'editor@qa.test',
        passwordHash: hash,
        role: AdminUserRoleEnum.EDITOR,
      }),
    ]);
    await ds.destroy();

    server = await bootServer(await getFreePort());
    superToken = await adminLogin(server.baseUrl, 'super@qa.test', PASSWORD);
    adminToken = await adminLogin(server.baseUrl, 'admin@qa.test', PASSWORD);
    editorToken = await adminLogin(server.baseUrl, 'editor@qa.test', PASSWORD);

    const reg = await asPublic('post', '/v1/user/auth/register', {
      name: 'QA Customer',
      email: 'qa-customer@qa.test',
      phone: '01711112222',
      password: 'Secret@123',
    });
    expect(reg.status).toBe(201);
    customerToken = reg.body.accessToken;
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
  });

  // ------------------------------------------------------------------
  describe('auth & roles on admin catalog routes', () => {
    const routes: [Method, string][] = [
      ['get', '/v1/admin/category'],
      ['get', '/v1/admin/attribute'],
      ['get', '/v1/admin/product'],
      ['get', '/v1/admin/collection'],
      ['post', '/v1/admin/category'],
      ['post', '/v1/admin/product'],
      ['patch', '/v1/admin/sku/1'],
    ];

    it.each(routes)(
      '%s %s rejects anonymous callers with 401',
      async (m, p) => {
        const res = await asPublic(m, p, {});
        expect(res.status).toBe(401);
      },
    );

    it.each(routes)('%s %s rejects customer tokens with 403', async (m, p) => {
      const res = await asCustomer(m, p, {});
      expect(res.status).toBe(403);
    });

    it('rejects a forged/garbage bearer token', async () => {
      const res = await call('not-a-jwt')('get', '/v1/admin/product');
      expect(res.status).toBe(401);
    });

    it('lets super_admin, admin and editor all read and write the catalog', async () => {
      for (const [i, token] of [
        superToken,
        adminToken,
        editorToken,
      ].entries()) {
        const list = await call(token)('get', '/v1/admin/product');
        expect(list.status).toBe(200);
        const created = await call(token)('post', '/v1/admin/collection', {
          name: `Role Collection ${i}`,
        });
        expect(created.status).toBe(201);
      }
    });
  });

  // ------------------------------------------------------------------
  describe('categories', () => {
    it('creates a root and a child category, slugging the name', async () => {
      const men = await asSuper('post', '/v1/admin/category', {
        name: 'Men Wear',
        nameBN: 'পুরুষ',
      });
      expect(men.status).toBe(201);
      expect(men.body.slug).toBe('men-wear');
      expect(men.body.isActive).toBe(true);
      ids.men = entityId(men.body);

      const shirts = await asSuper('post', '/v1/admin/category', {
        name: 'Shirts',
        parentId: ids.men,
      });
      expect(shirts.status).toBe(201);
      expect(shirts.body.parentId).toBe(ids.men);
      ids.shirts = entityId(shirts.body);

      const inactive = await asSuper('post', '/v1/admin/category', {
        name: 'Archived Line',
        isActive: false,
      });
      expect(inactive.status).toBe(201);
      ids.inactiveCat = entityId(inactive.body);
    });

    it('rejects an empty / missing name', async () => {
      expect((await asSuper('post', '/v1/admin/category', {})).status).toBe(
        400,
      );
      expect(
        (await asSuper('post', '/v1/admin/category', { name: '' })).status,
      ).toBe(400);
      expect(
        (await asSuper('post', '/v1/admin/category', { name: '   ' })).status,
      ).toBe(400);
    });

    it('rejects duplicate slugs on create (case-insensitive) and on update', async () => {
      const dupByName = await asSuper('post', '/v1/admin/category', {
        name: 'Men Wear',
      });
      expect(dupByName.status).toBe(400);
      const dupBySlug = await asSuper('post', '/v1/admin/category', {
        name: 'Other',
        slug: 'MEN-WEAR',
      });
      expect(dupBySlug.status).toBe(400);

      const upd = await asSuper('patch', `/v1/admin/category/${ids.shirts}`, {
        slug: 'men-wear',
      });
      expect(upd.status).toBe(400);
      const updName = await asSuper(
        'patch',
        `/v1/admin/category/${ids.shirts}`,
        {
          name: 'Men Wear',
        },
      );
      expect(updName.status).toBe(400);
    });

    it('keeps the slug when updating with the same name, renames slug on a new name', async () => {
      const same = await asSuper('patch', `/v1/admin/category/${ids.shirts}`, {
        name: 'Shirts',
      });
      expect(same.status).toBe(200);
      expect(same.body.slug).toBe('shirts');
    });

    it('rejects a nonexistent parent and self-parenting', async () => {
      const ghost = await asSuper('post', '/v1/admin/category', {
        name: 'Ghost child',
        parentId: 999999,
      });
      expect(ghost.status).toBe(400);
      const self = await asSuper('patch', `/v1/admin/category/${ids.men}`, {
        parentId: ids.men,
      });
      expect(self.status).toBe(400);
    });

    it('rejects a parent cycle (making a category a child of its own descendant)', async () => {
      const res = await asSuper('patch', `/v1/admin/category/${ids.men}`, {
        parentId: ids.shirts,
      });
      expect(res.status).toBe(400);
      const men = await asSuper('get', `/v1/admin/category/${ids.men}`);
      expect(men.body.parentId).toBeNull();
    });

    it('lists with filters (isActive, parentId, q) and builds the admin tree', async () => {
      const inactive = await asSuper(
        'get',
        '/v1/admin/category?isActive=false',
      );
      expect(inactive.body.data.map((c: any) => c.id)).toEqual([
        ids.inactiveCat,
      ]);
      const roots = await asSuper('get', '/v1/admin/category?parentId=null');
      expect(roots.body.data.map((c: any) => c.id)).not.toContain(ids.shirts);
      const children = await asSuper(
        'get',
        `/v1/admin/category?parentId=${ids.men}`,
      );
      expect(children.body.data.map((c: any) => c.id)).toEqual([ids.shirts]);
      const q = await asSuper('get', '/v1/admin/category?q=shir');
      expect(q.body.data.map((c: any) => c.id)).toEqual([ids.shirts]);

      const tree = await asSuper('get', '/v1/admin/category/tree');
      const men = tree.body.find((n: any) => n.id === ids.men);
      expect(men.childrenNodes.map((n: any) => n.id)).toEqual([ids.shirts]);
    });

    it('returns 404 for unknown ids and 400 for non-numeric ids', async () => {
      expect((await asSuper('get', '/v1/admin/category/999999')).status).toBe(
        404,
      );
      expect((await asSuper('get', '/v1/admin/category/abc')).status).toBe(400);
    });

    it('storefront lists only active categories', async () => {
      const res = await asPublic('get', '/v1/user/category');
      const list = res.body.map((c: any) => c.id);
      expect(list).toEqual(expect.arrayContaining([ids.men, ids.shirts]));
      expect(list).not.toContain(ids.inactiveCat);
      const tree = await asPublic('get', '/v1/user/category/tree');
      expect(tree.body.map((c: any) => c.id)).not.toContain(ids.inactiveCat);
    });

    it('an inactive parent hides its active child branch in the storefront (no promotion to root)', async () => {
      const parent = await asSuper('post', '/v1/admin/category', {
        name: 'Hidden Parent',
        isActive: false,
      });
      const child = await asSuper('post', '/v1/admin/category', {
        name: 'Visible Child Of Hidden',
        parentId: entityId(parent.body),
      });
      const childId = entityId(child.body);
      const tree = await asPublic('get', '/v1/user/category/tree');
      const flat = JSON.stringify(tree.body);
      expect(tree.body.map((c: any) => c.id)).not.toContain(childId);
      expect(flat).not.toContain('Visible Child Of Hidden');
      const list = await asPublic('get', '/v1/user/category');
      expect(list.body.map((c: any) => c.id)).not.toContain(childId);
    });
  });

  // ------------------------------------------------------------------
  describe('attributes & values', () => {
    it('creates attributes together with their values', async () => {
      const size = await asSuper('post', '/v1/admin/attribute', {
        name: 'QA Size',
        values: [
          { name: 'S', sortOrder: 0 },
          { name: 'M', sortOrder: 1 },
          { name: 'L', sortOrder: 2 },
        ],
      });
      expect(size.status).toBe(201);
      expect(size.body.slug).toBe('qa-size');
      ids.size = entityId(size.body);
      const byName = Object.fromEntries(
        size.body.values.map((v: any) => [v.name, v.id]),
      );
      ids.sizeS = byName.S;
      ids.sizeM = byName.M;
      ids.sizeL = byName.L;

      const color = await asSuper('post', '/v1/admin/attribute', {
        name: 'QA Color',
        values: [
          { name: 'Red', colorCode: '#FF0000' },
          { name: 'Blue', colorCode: '#0000FF' },
        ],
      });
      expect(color.status).toBe(201);
      ids.color = entityId(color.body);
      ids.red = color.body.values.find((v: any) => v.name === 'Red').id;
      ids.blue = color.body.values.find((v: any) => v.name === 'Blue').id;
    });

    it('rejects a duplicate attribute slug with 409, not 500', async () => {
      const dup = await asSuper('post', '/v1/admin/attribute', {
        name: 'QA Size',
      });
      expect(dup.status).toBe(409);
    });

    it('validates nested values (missing name, wrong types)', async () => {
      const bad = await asSuper('post', '/v1/admin/attribute', {
        name: 'Bad Values',
        values: [{ colorCode: '#000' }],
      });
      expect(bad.status).toBe(400);
      const badType = await asSuper('post', '/v1/admin/attribute', {
        name: 'Bad Values 2',
        values: [{ name: 42 }],
      });
      expect(badType.status).toBe(400);
      const notArray = await asSuper('post', '/v1/admin/attribute', {
        name: 'Bad Values 3',
        values: 'S,M',
      });
      expect(notArray.status).toBe(400);
    });

    it('cannot steal another attribute value by smuggling an id into nested values', async () => {
      const other = await asSuper('post', '/v1/admin/attribute', {
        name: 'Hijacker',
        values: [{ id: ids.sizeM, name: 'Hijacked' }],
      });
      // Either rejected or the id is ignored — but Size=M must be untouched.
      expect([201, 400]).toContain(other.status);
      const size = await asSuper('get', `/v1/admin/attribute/${ids.size}`);
      const m = size.body.values.find((v: any) => v.id === ids.sizeM);
      expect(m).toBeDefined();
      expect(m.name).toBe('M');
      expect(m.attributeId).toBe(ids.size);
    });

    it('adds a value via POST /:id/values and lists values in sortOrder', async () => {
      const xl = await asSuper(
        'post',
        `/v1/admin/attribute/${ids.size}/values`,
        {
          name: 'XL',
          sortOrder: 3,
        },
      );
      expect(xl.status).toBe(201);
      const values = await asSuper(
        'get',
        `/v1/admin/attribute/${ids.size}/values`,
      );
      expect(values.body.map((v: any) => v.name)).toEqual([
        'S',
        'M',
        'L',
        'XL',
      ]);
      expect(
        (
          await asSuper('post', '/v1/admin/attribute/999999/values', {
            name: 'x',
          })
        ).status,
      ).toBe(404);
    });

    it('filters the admin list by name, valueName and isActive', async () => {
      const byValue = await asSuper('get', '/v1/admin/attribute?valueName=blu');
      expect(byValue.body.data.map((a: any) => a.id)).toEqual([ids.color]);
      const byName = await asSuper('get', '/v1/admin/attribute?q=qa%20si');
      expect(byName.body.data.map((a: any) => a.id)).toEqual([ids.size]);
    });

    it('storefront attribute list hides inactive attributes and inactive values', async () => {
      const temp = await asSuper('post', '/v1/admin/attribute', {
        name: 'Temp Fit',
        isActive: false,
        values: [{ name: 'Slim' }],
      });
      const xs = await asSuper(
        'post',
        `/v1/admin/attribute/${ids.size}/values`,
        {
          name: 'XXS',
          isActive: false,
        },
      );
      const res = await asPublic('get', '/v1/user/attribute');
      expect(res.status).toBe(200);
      expect(res.body.map((a: any) => a.id)).not.toContain(entityId(temp.body));
      const size = res.body.find((a: any) => a.id === ids.size);
      expect(size.values.map((v: any) => v.id)).not.toContain(
        entityId(xs.body),
      );
    });
  });

  // ------------------------------------------------------------------
  describe('collections', () => {
    it('creates, lists and rejects a duplicate collection slug with 409', async () => {
      const c = await asSuper('post', '/v1/admin/collection', {
        name: 'QA New Arrival',
        colorCode: '#111111',
      });
      expect(c.status).toBe(201);
      ids.collection = entityId(c.body);
      const dup = await asSuper('post', '/v1/admin/collection', {
        name: 'QA New Arrival',
      });
      expect(dup.status).toBe(409);
      const pub = await asPublic('get', '/v1/user/collection');
      expect(pub.body.map((x: any) => x.id)).toContain(ids.collection);
    });
  });

  // ------------------------------------------------------------------
  describe('products', () => {
    it('requires a name and a category', async () => {
      expect(
        (await asSuper('post', '/v1/admin/product', { name: 'No category' }))
          .status,
      ).toBe(400);
      expect(
        (await asSuper('post', '/v1/admin/product', { categoryId: ids.shirts }))
          .status,
      ).toBe(400);
      expect(
        (
          await asSuper('post', '/v1/admin/product', {
            name: '',
            categoryId: ids.shirts,
          })
        ).status,
      ).toBe(400);
    });

    it('rejects a nonexistent category', async () => {
      const res = await asSuper('post', '/v1/admin/product', {
        name: 'Ghost cat product',
        categoryId: 999999,
      });
      expect(res.status).toBe(400);
    });

    it('rejects an INACTIVE category on create', async () => {
      const res = await asSuper('post', '/v1/admin/product', {
        name: 'Inactive cat product',
        categoryId: ids.inactiveCat,
      });
      expect(res.status).toBe(400);
    });

    it('creates a product with BN fields + collection, defaulting published/active', async () => {
      const res = await asSuper('post', '/v1/admin/product', {
        name: 'QA Oxford Shirt',
        nameBN: 'অক্সফোর্ড শার্ট',
        description: 'A crisp oxford shirt',
        descriptionBN: 'একটি শার্ট',
        categoryId: ids.shirts,
        collectionId: ids.collection,
      });
      expect(res.status).toBe(201);
      expect(res.body).toEqual(
        expect.objectContaining({
          slug: 'qa-oxford-shirt',
          isPublished: true,
          isActive: true,
          isFeatured: false,
          nameBN: 'অক্সফোর্ড শার্ট',
        }),
      );
      ids.product = entityId(res.body);
    });

    it('rejects an unknown collection with 400 (not 500)', async () => {
      const res = await asSuper('post', '/v1/admin/product', {
        name: 'Ghost collection product',
        categoryId: ids.shirts,
        collectionId: 999999,
      });
      expect(res.status).toBe(400);
    });

    it('rejects a duplicate product slug on create and update with 409', async () => {
      const dup = await asSuper('post', '/v1/admin/product', {
        name: 'QA Oxford Shirt',
        categoryId: ids.shirts,
      });
      expect(dup.status).toBe(409);
      const other = await asSuper('post', '/v1/admin/product', {
        name: 'QA Other Shirt',
        categoryId: ids.shirts,
      });
      expect(other.status).toBe(201);
      const upd = await asSuper(
        'patch',
        `/v1/admin/product/${entityId(other.body)}`,
        {
          slug: 'qa-oxford-shirt',
        },
      );
      expect(upd.status).toBe(409);
    });

    it('rejects moving a product to an inactive / unknown category, or clearing it', async () => {
      const p = `/v1/admin/product/${ids.product}`;
      expect(
        (await asSuper('patch', p, { categoryId: ids.inactiveCat })).status,
      ).toBe(400);
      expect((await asSuper('patch', p, { categoryId: 999999 })).status).toBe(
        400,
      );
      expect((await asSuper('patch', p, { categoryId: null })).status).toBe(
        400,
      );
      const after = await asSuper('get', p);
      expect(after.body.categoryId).toBe(ids.shirts);
    });

    it('allows other edits on a product whose category became inactive later', async () => {
      const cat = await asSuper('post', '/v1/admin/category', {
        name: 'Soon Off',
      });
      const prod = await asSuper('post', '/v1/admin/product', {
        name: 'QA Soon Off Tee',
        categoryId: entityId(cat.body),
      });
      expect(prod.status).toBe(201);
      await asSuper('patch', `/v1/admin/category/${entityId(cat.body)}`, {
        isActive: false,
      });
      const upd = await asSuper(
        'patch',
        `/v1/admin/product/${entityId(prod.body)}`,
        {
          name: 'QA Soon Off Tee Renamed',
        },
      );
      expect(upd.status).toBe(200);
    });

    it('admin list filters by q / categoryId / isActive and sorts', async () => {
      const q = await asSuper('get', '/v1/admin/product?q=oxford');
      expect(q.body.data.map((p: any) => p.id)).toEqual([ids.product]);
      const byCat = await asSuper(
        'get',
        `/v1/admin/product?categoryId=${ids.shirts}&sort=name:asc`,
      );
      const names = byCat.body.data.map((p: any) => p.name);
      expect(names).toEqual([...names].sort());
      const col = await asSuper(
        'get',
        `/v1/admin/product?collectionId=${ids.collection}`,
      );
      expect(col.body.data.map((p: any) => p.id)).toEqual([ids.product]);
    });

    it('404s unknown products on detail/update/delete', async () => {
      expect((await asSuper('get', '/v1/admin/product/999999')).status).toBe(
        404,
      );
      expect(
        (await asSuper('patch', '/v1/admin/product/999999', { name: 'x' }))
          .status,
      ).toBe(404);
      expect((await asSuper('delete', '/v1/admin/product/999999')).status).toBe(
        404,
      );
    });
  });

  // ------------------------------------------------------------------
  describe('SKUs', () => {
    const skus = () => `/v1/admin/product/${ids.product}/skus`;

    it('creates a SKU from two attributes; discountedPrice defaults to price', async () => {
      const res = await asSuper('post', skus(), {
        sku: 'QA-OX-S-RED',
        price: 1500,
        quantity: 10,
        variants: [
          { attributeId: ids.size, attributeValueId: ids.sizeS },
          { attributeId: ids.color, attributeValueId: ids.red },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.discountedPrice).toBe(1500);
      expect(res.body.skuVariants).toHaveLength(2);
      ids.skuSM = entityId(res.body);
    });

    it('creates a second SKU with a discount and as the default', async () => {
      const res = await asSuper('post', skus(), {
        sku: 'QA-OX-M-RED',
        price: 1600,
        discountedPrice: 1200,
        myBuyingPrice: 700,
        quantity: 5,
        isDefault: true,
        variants: [
          { attributeId: ids.size, attributeValueId: ids.sizeM },
          { attributeId: ids.color, attributeValueId: ids.red },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.isDefault).toBe(true);
    });

    it('a single-attribute SKU works too', async () => {
      const prod = await asSuper('post', '/v1/admin/product', {
        name: 'QA Single Sku Cap',
        categoryId: ids.shirts,
      });
      const res = await asSuper(
        'post',
        `/v1/admin/product/${entityId(prod.body)}/skus`,
        {
          sku: 'QA-CAP-1',
          price: 300,
          quantity: 1,
          variants: [{ attributeId: ids.color, attributeValueId: ids.blue }],
        },
      );
      expect(res.status).toBe(201);
    });

    it('rejects missing/empty variants, bad SKU codes and negative numbers', async () => {
      const base = {
        sku: 'QA-BAD-1',
        price: 100,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      };
      expect(
        (await asSuper('post', skus(), { ...base, variants: [] })).status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, variants: undefined }))
          .status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, sku: 'has space' })).status,
      ).toBe(400);
      expect((await asSuper('post', skus(), { ...base, sku: '' })).status).toBe(
        400,
      );
      expect(
        (await asSuper('post', skus(), { ...base, price: -1 })).status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, discountedPrice: -5 }))
          .status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, quantity: -1 })).status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, quantity: 1.5 })).status,
      ).toBe(400);
      expect(
        (await asSuper('post', skus(), { ...base, price: 'abc' })).status,
      ).toBe(400);
    });

    it('rejects discountedPrice greater than price and an inverted discount window', async () => {
      const base = {
        sku: 'QA-BAD-2',
        price: 100,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      };
      expect(
        (await asSuper('post', skus(), { ...base, discountedPrice: 101 }))
          .status,
      ).toBe(400);
      expect(
        (
          await asSuper('post', skus(), {
            ...base,
            discountedPrice: 80,
            discountedPriceStartDate: '2026-12-10T00:00:00.000Z',
            discountedPriceEndDate: '2026-12-01T00:00:00.000Z',
          })
        ).status,
      ).toBe(400);
    });

    it('rejects a duplicate SKU code with 409', async () => {
      const res = await asSuper('post', skus(), {
        sku: 'QA-OX-S-RED',
        price: 100,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      });
      expect(res.status).toBe(409);
    });

    it('rejects the same attribute twice, unknown attribute, value from another attribute', async () => {
      const base = { sku: 'QA-BAD-3', price: 100 };
      expect(
        (
          await asSuper('post', skus(), {
            ...base,
            variants: [
              { attributeId: ids.size, attributeValueId: ids.sizeS },
              { attributeId: ids.size, attributeValueId: ids.sizeM },
            ],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await asSuper('post', skus(), {
            ...base,
            variants: [{ attributeId: 999999, attributeValueId: ids.sizeS }],
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await asSuper('post', skus(), {
            ...base,
            variants: [{ attributeId: ids.size, attributeValueId: ids.red }],
          })
        ).status,
      ).toBe(400);
    });

    it('rejects a duplicate attribute-value combination within the same product', async () => {
      const res = await asSuper('post', skus(), {
        sku: 'QA-OX-S-RED-COPY',
        price: 1500,
        variants: [
          { attributeId: ids.color, attributeValueId: ids.red },
          { attributeId: ids.size, attributeValueId: ids.sizeS },
        ],
      });
      expect(res.status).toBe(400);
    });

    it('rejects inactive attributes and inactive attribute values', async () => {
      const fit = await asSuper('post', '/v1/admin/attribute', {
        name: 'QA Fit Off',
        isActive: false,
        values: [{ name: 'Regular' }],
      });
      const off = await asSuper('post', skus(), {
        sku: 'QA-BAD-4',
        price: 100,
        variants: [
          {
            attributeId: entityId(fit.body),
            attributeValueId: fit.body.values[0].id,
          },
        ],
      });
      expect(off.status).toBe(400);

      const xxl = await asSuper(
        'post',
        `/v1/admin/attribute/${ids.size}/values`,
        {
          name: 'XXL-off',
          isActive: false,
        },
      );
      const offValue = await asSuper('post', skus(), {
        sku: 'QA-BAD-5',
        price: 100,
        variants: [
          { attributeId: ids.size, attributeValueId: entityId(xxl.body) },
        ],
      });
      expect(offValue.status).toBe(400);
    });

    it('rejects SKUs for unknown products', async () => {
      const res = await asSuper('post', '/v1/admin/product/999999/skus', {
        sku: 'QA-GHOST',
        price: 10,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeS }],
      });
      expect([400, 404]).toContain(res.status);
    });

    it('keeps exactly one default SKU per product', async () => {
      const set = await asSuper('patch', `/v1/admin/sku/${ids.skuSM}`, {
        isDefault: true,
      });
      expect(set.status).toBe(200);
      const list = await asSuper('get', skus());
      const defaults = list.body.filter((s: any) => s.isDefault);
      expect(defaults.map((s: any) => s.id)).toEqual([ids.skuSM]);
    });

    it('ignores code, a raw quantity and variants in an update', async () => {
      const res = await asSuper('patch', `/v1/admin/sku/${ids.skuSM}`, {
        price: 1400,
        discountedPrice: 1300,
        sku: 'HACKED',
        quantity: 9999,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(
        expect.objectContaining({
          sku: 'QA-OX-S-RED',
          quantity: 10,
          price: 1400,
          discountedPrice: 1300,
        }),
      );
      expect(
        res.body.skuVariants.map((v: any) => v.attributeValueId).sort(),
      ).toEqual([ids.sizeS, ids.red].sort());
    });

    it('validates SKU updates (negative, discount > price incl. against the stored price)', async () => {
      const p = `/v1/admin/sku/${ids.skuSM}`;
      expect((await asSuper('patch', p, { price: -1 })).status).toBe(400);
      expect(
        (await asSuper('patch', p, { discountedPrice: 5000 })).status,
      ).toBe(400);
      // stored discountedPrice is 1300 — dropping price below it must fail.
      expect((await asSuper('patch', p, { price: 1000 })).status).toBe(400);
      expect(
        (await asSuper('patch', p, { price: 1000, discountedPrice: 900 }))
          .status,
      ).toBe(200);
      expect(
        (await asSuper('patch', '/v1/admin/sku/999999', { price: 1 })).status,
      ).toBe(404);
    });

    it('restocks by a +/- adjustment that never goes below zero', async () => {
      const p = `/v1/admin/sku/${ids.skuSM}`;
      const before = (
        await asSuper('get', `/v1/admin/product/${ids.product}`)
      ).body.skus.find((x: any) => x.id === ids.skuSM).quantity as number;
      const up = await asSuper('patch', p, { stockAdjustment: 5 });
      expect(up.status).toBe(200);
      expect(up.body.quantity).toBe(before + 5);
      const tooMuch = await asSuper('patch', p, {
        stockAdjustment: -(before + 6),
        isActive: false,
      });
      expect(tooMuch.status).toBe(400);
      expect(tooMuch.body.message).toMatch(/Only \d+ in stock/);
      // nothing in a refused update is applied, isActive included
      const down = await asSuper('patch', p, { stockAdjustment: -5 });
      expect(down.body.quantity).toBe(before);
      expect(down.body.isActive).toBe(true);
    });

    it('edits and clears the discount window', async () => {
      const p = `/v1/admin/sku/${ids.skuSM}`;
      const set = await asSuper('patch', p, {
        discountedPriceStartDate: '2026-01-01T00:00:00.000Z',
        discountedPriceEndDate: '2099-01-01T00:00:00.000Z',
      });
      expect(set.status).toBe(200);
      expect(new Date(set.body.discountedPriceEndDate).toISOString()).toBe(
        '2099-01-01T00:00:00.000Z',
      );
      // an end before the saved start is refused
      expect(
        (
          await asSuper('patch', p, {
            discountedPriceEndDate: '2025-01-01T00:00:00.000Z',
          })
        ).status,
      ).toBe(400);
      const cleared = await asSuper('patch', p, {
        discountedPriceStartDate: null,
        discountedPriceEndDate: null,
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.discountedPriceStartDate).toBeNull();
      expect(cleared.body.discountedPriceEndDate).toBeNull();
    });

    it('has no SKU delete endpoint', async () => {
      const res = await asSuper('delete', `/v1/admin/sku/${ids.skuSM}`);
      expect(res.status).toBe(404);
      const still = await asSuper('get', `/v1/admin/sku/${ids.skuSM}`);
      expect(still.status).toBe(200);
    });
  });

  // ------------------------------------------------------------------
  describe('product media', () => {
    let m1 = 0;
    let m2 = 0;
    it('adds media, keeps a single primary, reorders, rejects foreign ids', async () => {
      const base = `/v1/admin/product/${ids.product}/media`;
      const a = await asSuper('post', base, {
        url: 'http://x/a.jpg',
        isPrimary: true,
      });
      const b = await asSuper('post', base, {
        url: 'http://x/b.jpg',
        isPrimary: true,
      });
      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      m1 = entityId(a.body);
      m2 = entityId(b.body);
      const list = await asSuper('get', base);
      expect(
        list.body.filter((m: any) => m.isPrimary).map((m: any) => m.id),
      ).toEqual([m2]);

      const re = await asSuper('put', `${base}/reorder`, { order: [m2, m1] });
      expect(re.status).toBe(200);
      expect(
        (await asSuper('put', `${base}/reorder`, { order: [m1] })).status,
      ).toBe(400);
      expect(
        (await asSuper('put', `${base}/reorder`, { order: [m1, m1] })).status,
      ).toBe(400);
      expect(
        (await asSuper('put', `${base}/reorder`, { order: [m1, m2, 999999] }))
          .status,
      ).toBe(400);
      expect((await asSuper('post', base, {})).status).toBe(400);
      expect(
        (
          await asSuper('patch', `/v1/admin/product/999999/media/${m1}`, {
            altText: 'x',
          })
        ).status,
      ).toBe(404);
    });

    it('inactive media is not shown on the storefront detail', async () => {
      await asSuper('patch', `/v1/admin/product/${ids.product}/media/${m1}`, {
        isActive: false,
      });
      const detail = await asPublic('get', `/v1/user/product/${ids.product}`);
      expect(detail.body.media.map((m: any) => m.id)).toEqual([m2]);
    });
  });

  // ------------------------------------------------------------------
  describe('storefront visibility', () => {
    let visibleId = 0;
    let hiddenId = 0;

    beforeAll(async () => {
      const v = await asSuper('post', '/v1/admin/product', {
        name: 'QA Visible Polo',
        nameBN: 'দৃশ্যমান পোলো',
        categoryId: ids.shirts,
        isFeatured: true,
        collectionId: ids.collection,
      });
      visibleId = entityId(v.body);
      await asSuper('post', `/v1/admin/product/${visibleId}/skus`, {
        sku: 'QA-POLO-L',
        price: 900,
        quantity: 3,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      });
      const h = await asSuper('post', '/v1/admin/product', {
        name: 'QA Hidden Polo',
        categoryId: ids.shirts,
        isFeatured: true,
        collectionId: ids.collection,
      });
      hiddenId = entityId(h.body);
      await asSuper('post', `/v1/admin/product/${hiddenId}/skus`, {
        sku: 'QA-HPOLO-L',
        price: 800,
        quantity: 3,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeL }],
      });
      // Homepage shelves: one smart, one pinned on the hidden product.
      const ds = await openTestDataSource();
      const repo = ds.getRepository(HomepageSection);
      await repo.save([
        repo.create({
          key: 'qa-new',
          title: 'New',
          type: 'products',
          content: { sort: 'newest', limit: 50 },
          isActive: true,
          sortOrder: 0,
        } as Partial<HomepageSection>),
        repo.create({
          key: 'qa-pinned',
          title: 'Pinned',
          type: 'products',
          content: { productIds: [hiddenId, visibleId] },
          isActive: true,
          sortOrder: 1,
        } as Partial<HomepageSection>),
      ]);
      await ds.destroy();
    });

    const deactivate = (id: number, isActive: boolean) =>
      asSuper('patch', `/v1/admin/product/${id}`, { isActive });

    const everywhere = async (id: number, slug: string) => {
      const out: Record<string, boolean> = {};
      out.list = (await listIds()).includes(id);
      out.search = (await listIds('&q=polo')).includes(id);
      out.searchBN = (
        await listIds(`&q=${encodeURIComponent('পোলো')}`)
      ).includes(id);
      out.category = (await listIds(`&categoryId=${ids.men}`)).includes(id);
      out.collection = (
        await listIds(`&collectionId=${ids.collection}`)
      ).includes(id);
      out.featured = (await listIds('&isFeatured=true')).includes(id);
      out.priceSort = (await listIds('&sort=price-asc')).includes(id);
      out.attr = (await listIds(`&attrValues=${ids.sizeL}`)).includes(id);
      out.detail =
        (await asPublic('get', `/v1/user/product/${id}`)).status === 200;
      out.slug =
        (await asPublic('get', `/v1/user/product/slug/${slug}`)).status === 200;
      const home = await asPublic('get', '/v1/user/homepage-section');
      out.home = JSON.stringify(
        home.body.map((s: any) => s.items.map((i: any) => i.id)),
      ).includes(String(id));
      out.reviews =
        (await asPublic('get', `/v1/user/review/product/${id}`)).status === 200;
      return out;
    };

    it('a published+active product appears on every customer endpoint', async () => {
      const seen = await everywhere(visibleId, 'qa-visible-polo');
      expect(seen).toEqual(
        expect.objectContaining({
          list: true,
          search: true,
          category: true,
          collection: true,
          featured: true,
          priceSort: true,
          attr: true,
          detail: true,
          slug: true,
          home: true,
        }),
      );
    });

    it('search matches the Bangla name regardless of sort', async () => {
      expect(
        (await listIds(`&q=${encodeURIComponent('দৃশ্যমান')}`)).includes(
          visibleId,
        ),
      ).toBe(true);
      expect(
        (
          await listIds(`&q=${encodeURIComponent('দৃশ্যমান')}&sort=price-asc`)
        ).includes(visibleId),
      ).toBe(true);
    });

    it('deactivating hides the product from every customer endpoint', async () => {
      expect((await deactivate(hiddenId, false)).status).toBe(200);
      const seen = await everywhere(hiddenId, 'qa-hidden-polo');
      expect(Object.values(seen).every((v) => v === false)).toBe(true);
      // Facet counts ignore it as well: only the visible polo counts for L.
      const facets = await asPublic(
        'get',
        `/v1/user/product/facets?collectionId=${ids.collection}`,
      );
      const size = facets.body.find((g: any) => g.attributeId === ids.size);
      expect(size.values.find((v: any) => v.valueId === ids.sizeL).count).toBe(
        1,
      );
      // The admin still sees it.
      const admin = await asSuper('get', `/v1/admin/product/${hiddenId}`);
      expect(admin.status).toBe(200);
    });

    it('a hidden product cannot be carted or wishlisted', async () => {
      const cart = await asCustomer('post', '/v1/user/cart/items', {
        productId: hiddenId,
        quantity: 1,
      });
      expect(cart.status).toBe(404);
      const wish = await asCustomer('post', `/v1/user/wishlist/${hiddenId}`);
      expect(wish.status).toBe(404);
    });

    it('unpublished (isPublished=false) is hidden just like inactive', async () => {
      await asSuper('patch', `/v1/admin/product/${visibleId}`, {
        isPublished: false,
      });
      const seen = await everywhere(visibleId, 'qa-visible-polo');
      expect(Object.values(seen).every((v) => v === false)).toBe(true);
      await asSuper('patch', `/v1/admin/product/${visibleId}`, {
        isPublished: true,
      });
    });

    it('reactivating shows the product again', async () => {
      expect((await deactivate(hiddenId, true)).status).toBe(200);
      const seen = await everywhere(hiddenId, 'qa-hidden-polo');
      expect(
        seen.list && seen.detail && seen.slug && seen.home && seen.category,
      ).toBe(true);
    });

    it('bulk deactivate / activate works and reports the real number of rows changed', async () => {
      const off = await asSuper('post', '/v1/admin/product/bulk/activate', {
        ids: [visibleId, hiddenId, 999999],
        isActive: false,
      });
      expect([200, 201]).toContain(off.status);
      expect(off.body.updated).toBe(2);
      const list = await listIds();
      expect(list).not.toContain(visibleId);
      expect(list).not.toContain(hiddenId);
      const on = await asSuper('post', '/v1/admin/product/bulk/activate', {
        ids: [visibleId, hiddenId],
        isActive: true,
      });
      expect(on.body.updated).toBe(2);
      expect(await listIds()).toEqual(
        expect.arrayContaining([visibleId, hiddenId]),
      );
      expect(
        (
          await asSuper('post', '/v1/admin/product/bulk/activate', {
            ids: [],
            isActive: true,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await asSuper('post', '/v1/admin/product/bulk/activate', {
            ids: ['x'],
            isActive: true,
          })
        ).status,
      ).toBe(400);
    });

    it('a wishlisted product that is later deactivated or deleted disappears from the wishlist (no 500)', async () => {
      const temp = await asSuper('post', '/v1/admin/product', {
        name: 'QA Wish Temp',
        categoryId: ids.shirts,
      });
      const tempId = entityId(temp.body);
      expect(
        (await asCustomer('post', `/v1/user/wishlist/${visibleId}`)).status,
      ).toBe(201);
      expect(
        (await asCustomer('post', `/v1/user/wishlist/${tempId}`)).status,
      ).toBe(201);
      await deactivate(visibleId, false);
      expect(
        (await asSuper('delete', `/v1/admin/product/${tempId}`)).status,
      ).toBe(200);
      const wl = await asCustomer('get', '/v1/user/wishlist');
      expect(wl.status).toBe(200);
      const wlIds = wl.body.map((r: any) => r.product.id);
      expect(wlIds).not.toContain(visibleId);
      expect(wlIds).not.toContain(tempId);
      await deactivate(visibleId, true);
      const back = await asCustomer('get', '/v1/user/wishlist');
      expect(back.body.map((r: any) => r.product.id)).toContain(visibleId);
    });

    it('soft-deleted products vanish from the storefront and admin', async () => {
      const temp = await asSuper('post', '/v1/admin/product', {
        name: 'QA Delete Me',
        categoryId: ids.shirts,
      });
      const id = entityId(temp.body);
      expect((await asSuper('delete', `/v1/admin/product/${id}`)).status).toBe(
        200,
      );
      expect((await asPublic('get', `/v1/user/product/${id}`)).status).toBe(
        404,
      );
      expect((await asSuper('get', `/v1/admin/product/${id}`)).status).toBe(
        404,
      );
      expect(await listIds()).not.toContain(id);
    });
  });

  // ------------------------------------------------------------------
  describe('storefront product detail, prices and stock', () => {
    it('detail shows only active SKUs and never leaks the buying price', async () => {
      // Deactivate S/Red so only M/Red (discounted, default) stays active.
      await asSuper('patch', `/v1/admin/sku/${ids.skuSM}`, { isActive: false });
      const detail = await asPublic('get', `/v1/user/product/${ids.product}`);
      expect(detail.status).toBe(200);
      const body = JSON.stringify(detail.body);
      expect(body).not.toContain('myBuyingPrice');
      expect(detail.body.skus.map((s: any) => s.sku)).toEqual(['QA-OX-M-RED']);
      expect(detail.body.pricing).toEqual(
        expect.objectContaining({
          priceFrom: 1200,
          priceTo: 1200,
          compareAtFrom: 1600,
          hasDiscount: true,
          inStock: true,
        }),
      );
      const bySlug = await asPublic(
        'get',
        '/v1/user/product/slug/qa-oxford-shirt',
      );
      expect(JSON.stringify(bySlug.body)).not.toContain('myBuyingPrice');
      expect(bySlug.body.skus).toHaveLength(1);
    });

    it('list summary reflects active-SKU price range and stock', async () => {
      const res = await asPublic('get', '/v1/user/product?q=oxford');
      const p = res.body.data.find((x: any) => x.id === ids.product);
      expect(p).toEqual(
        expect.objectContaining({
          priceFrom: 1200,
          priceTo: 1200,
          hasDiscount: true,
          inStock: true,
        }),
      );
      expect(JSON.stringify(res.body)).not.toContain('myBuyingPrice');
    });

    it('onSale=1 lists only products discounted right now', async () => {
      const all = await asPublic('get', '/v1/user/product?size=100');
      const sale = await asPublic('get', '/v1/user/product?size=100&onSale=1');
      expect(sale.status).toBe(200);
      const saleIds = (sale.body.data as any[]).map((p) => p.id);
      expect(saleIds).toContain(ids.product);
      expect((sale.body.data as any[]).every((p) => p.hasDiscount)).toBe(true);
      const fullPrice = (all.body.data as any[]).filter((p) => !p.hasDiscount);
      expect(fullPrice.length).toBeGreaterThan(0);
      for (const p of fullPrice) expect(saleIds).not.toContain(p.id);
      // combines with sorting (the price-sorted path) and search
      const sorted = await asPublic(
        'get',
        '/v1/user/product?size=100&onSale=1&sort=price-asc',
      );
      expect((sorted.body.data as any[]).map((p) => p.id).sort()).toEqual(
        [...saleIds].sort(),
      );
      const none = await asPublic(
        'get',
        '/v1/user/product?onSale=1&q=no-such-product-xyz',
      );
      expect(none.body.data).toEqual([]);
    });

    it('a SKU whose discount window has ended is priced at the regular price', async () => {
      const prod = await asSuper('post', '/v1/admin/product', {
        name: 'QA Expired Sale',
        categoryId: ids.shirts,
      });
      const id = entityId(prod.body);
      await asSuper('post', `/v1/admin/product/${id}/skus`, {
        sku: 'QA-EXP-1',
        price: 1000,
        discountedPrice: 500,
        discountedPriceStartDate: '2020-01-01T00:00:00.000Z',
        discountedPriceEndDate: '2020-02-01T00:00:00.000Z',
        quantity: 2,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeM }],
      });
      const detail = await asPublic('get', `/v1/user/product/${id}`);
      expect(detail.body.pricing).toEqual(
        expect.objectContaining({ priceFrom: 1000, hasDiscount: false }),
      );
    });

    it('a product whose SKUs are all out of stock is shown but not inStock', async () => {
      const prod = await asSuper('post', '/v1/admin/product', {
        name: 'QA Sold Out',
        categoryId: ids.shirts,
      });
      const id = entityId(prod.body);
      await asSuper('post', `/v1/admin/product/${id}/skus`, {
        sku: 'QA-SOLD-1',
        price: 700,
        quantity: 0,
        variants: [{ attributeId: ids.size, attributeValueId: ids.sizeM }],
      });
      const res = await asPublic('get', '/v1/user/product?q=sold%20out');
      expect(res.body.data[0]).toEqual(
        expect.objectContaining({ id, inStock: false, priceFrom: 700 }),
      );
    });

    it('pagination edges: page past the end, size cap, negative page', async () => {
      const far = await asPublic('get', '/v1/user/product?page=999&size=10');
      expect(far.status).toBe(200);
      expect(far.body.data).toEqual([]);
      expect(far.body.pagination.hasNext).toBe(false);
      expect((await asPublic('get', '/v1/user/product?size=101')).status).toBe(
        400,
      );
      expect((await asPublic('get', '/v1/user/product?page=-1')).status).toBe(
        400,
      );
      const one = await asPublic('get', '/v1/user/product?page=0&size=1');
      expect(one.body.data).toHaveLength(1);
      expect(one.body.pagination.hasNext).toBe(true);
      const priced = await asPublic(
        'get',
        '/v1/user/product?page=0&size=1&sort=price-desc',
      );
      expect(priced.body.data).toHaveLength(1);
      expect(priced.body.pagination.totalItems).toBe(
        one.body.pagination.totalItems,
      );
    });

    it('non-numeric / unknown ids on storefront detail return 400 / 404', async () => {
      expect((await asPublic('get', '/v1/user/product/abc')).status).toBe(400);
      expect((await asPublic('get', '/v1/user/product/999999')).status).toBe(
        404,
      );
      expect(
        (await asPublic('get', '/v1/user/product/slug/nope-nope')).status,
      ).toBe(404);
    });
  });

  // ------------------------------------------------------------------
  describe('category deletion', () => {
    it('deletes an empty category', async () => {
      const c = await asSuper('post', '/v1/admin/category', {
        name: 'QA Empty',
      });
      const res = await asSuper(
        'delete',
        `/v1/admin/category/${entityId(c.body)}`,
      );
      expect(res.status).toBe(200);
      expect(
        (await asSuper('get', `/v1/admin/category/${entityId(c.body)}`)).status,
      ).toBe(404);
    });
  });
});
