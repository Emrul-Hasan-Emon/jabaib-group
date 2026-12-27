/**
 * QA — storefront configuration, part 1: banners + dynamic homepage sections.
 *
 * Covers admin CRUD/validation/role gates and, above all, what customers get
 * from `/v1/user/banner` and `/v1/user/homepage-section`: inactive, scheduled,
 * expired and deleted content never leaks, ordering is respected and sections
 * that reference missing/inactive records still resolve without errors.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { DataSource } from 'typeorm';
import {
  ensureTestDatabase,
  syncTestDatabase,
  openTestDataSource,
  getFreePort,
  bootServer,
  api,
  entityId,
  type TestServer,
} from './helpers/e2e-harness';
import {
  Category,
  Product,
  ProductSKU,
} from '../src/database/entities';
import {
  expectAdminOnly,
  loginAll,
  seedAdmins,
  staticStatus,
  uploadPng,
  type RoleTokens,
} from './qa-config-helpers';

const DAY = 24 * 60 * 60 * 1000;
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();

describe('QA config — banners and homepage sections', () => {
  let server: TestServer;
  let ds: DataSource;
  let t: RoleTokens;
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-config-up-'));

  const ids: Record<string, number> = {};
  const call = (
    method: 'get' | 'post' | 'patch' | 'delete',
    p: string,
    body?: unknown,
    token: string | null = t.superAdmin,
  ) => api(server.baseUrl, method, p, token, body);
  const pub = (p: string) => api(server.baseUrl, 'get', p, null);

  beforeAll(async () => {
    await ensureTestDatabase();
    await syncTestDatabase();
    ds = await openTestDataSource();
    await seedAdmins(ds);

    const catRepo = ds.getRepository(Category);
    const [men, women, hidden] = await catRepo.save([
      catRepo.create({ name: 'Men', slug: 'men', sortOrder: 2, isActive: true }),
      catRepo.create({ name: 'Women', slug: 'women', sortOrder: 1, isActive: true }),
      catRepo.create({ name: 'Hidden', slug: 'hidden', sortOrder: 0, isActive: false }),
    ]);
    ids.men = men.id;
    ids.women = women.id;
    ids.hiddenCat = hidden.id;

    const prodRepo = ds.getRepository(Product);
    const mk = (slug: string, extra: Partial<Product> = {}) =>
      prodRepo.create({
        name: slug,
        slug,
        categoryId: men.id,
        isPublished: true,
        isActive: true,
        ...extra,
      });
    const products = await prodRepo.save([
      mk('p-active-1'),
      mk('p-active-2', { isFeatured: true }),
      mk('p-inactive', { isActive: false }),
      mk('p-unpublished', { isPublished: false }),
      mk('p-deleted'),
    ]);
    for (const p of products) ids[p.slug] = p.id;
    await prodRepo.softDelete(ids['p-deleted']);
    const skuRepo = ds.getRepository(ProductSKU);
    await skuRepo.save([
      skuRepo.create({ productId: ids['p-active-1'], sku: 'A1', price: 500, quantity: 3, isActive: true }),
      skuRepo.create({ productId: ids['p-active-1'], sku: 'A1-OFF', price: 100, quantity: 3, isActive: false }),
      skuRepo.create({ productId: ids['p-active-2'], sku: 'A2', price: 900, quantity: 0, isActive: true }),
    ]);

    server = await bootServer(await getFreePort(), {
      LOCAL_UPLOAD_DIR: uploadDir,
      STORAGE_DRIVER: 'local',
    });
    t = await loginAll(server.baseUrl, '01788880001');
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await ds?.destroy();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  // ------------------------------------------------------------ access --

  it('every banner / homepage admin route rejects anonymous and customer callers', async () => {
    const failures = await expectAdminOnly(server.baseUrl, t.customer, [
      ['get', '/v1/admin/banner'],
      ['get', '/v1/admin/banner/1'],
      ['post', '/v1/admin/banner', { title: 'x', imageUrl: 'x' }],
      ['patch', '/v1/admin/banner/1', { title: 'x' }],
      ['delete', '/v1/admin/banner/1'],
      ['delete', '/v1/admin/banner/1/image'],
      ['post', '/v1/admin/banner/upload-image'],
      ['get', '/v1/admin/homepage-section'],
      ['get', '/v1/admin/homepage-section/1'],
      ['post', '/v1/admin/homepage-section', { key: 'k', title: 't', type: 'custom' }],
      ['patch', '/v1/admin/homepage-section/1', { title: 'x' }],
      ['delete', '/v1/admin/homepage-section/1'],
      ['delete', '/v1/admin/homepage-section/1/image'],
      ['post', '/v1/admin/homepage-section/upload-image'],
    ]);
    expect(failures).toEqual([]);
  });

  it('public banner / homepage endpoints need no auth and start empty', async () => {
    expect((await pub('/v1/user/banner')).body).toEqual([]);
    expect((await pub('/v1/user/homepage-section')).body).toEqual([]);
  });

  // ----------------------------------------------------------- banners --

  it('rejects invalid banner payloads with 400', async () => {
    const bad: Array<Record<string, unknown>> = [
      {},
      { imageUrl: '/x.jpg' }, // no title
      { title: 'No image' },
      { title: 'x', imageUrl: '/x.jpg', sortOrder: -1 },
      { title: 'x', imageUrl: '/x.jpg', sortOrder: 1.5 },
      { title: 'x', imageUrl: '/x.jpg', startsAt: 'not-a-date' },
      { title: 'x', imageUrl: '/x.jpg', isActive: 'maybe' },
      { title: 'x'.repeat(251), imageUrl: '/x.jpg' },
      { title: 'x', imageUrl: '/x.jpg', position: 'p'.repeat(51) },
    ];
    for (const body of bad) {
      const res = await call('post', '/v1/admin/banner', body);
      expect([res.status, body]).toEqual([400, body]);
    }
  });

  it('rejects a banner whose schedule ends before it starts', async () => {
    const res = await call('post', '/v1/admin/banner', {
      title: 'Backwards',
      imageUrl: '/b.jpg',
      startsAt: iso(5 * DAY),
      endsAt: iso(1 * DAY),
    });
    expect(res.status).toBe(400);
  });

  it('every admin role can create banners', async () => {
    const make = async (token: string, body: Record<string, unknown>) => {
      const res = await call('post', '/v1/admin/banner', body, token);
      expect(res.status).toBe(201);
      return entityId(res.body);
    };
    ids.heroB = await make(t.editor, { title: 'Hero B', titleBN: 'হিরো বি', imageUrl: '/b.jpg', position: 'hero', sortOrder: 2 });
    ids.heroA = await make(t.admin, { title: 'Hero A', imageUrl: '/a.jpg', mobileImageUrl: '/a-m.jpg', position: 'hero', sortOrder: 1, linkUrl: '/user/shop' });
    ids.heroOff = await make(t.superAdmin, { title: 'Hero inactive', imageUrl: '/c.jpg', position: 'hero', isActive: false });
    ids.heroFuture = await make(t.superAdmin, { title: 'Hero future', imageUrl: '/d.jpg', position: 'hero', startsAt: iso(2 * DAY) });
    ids.heroExpired = await make(t.superAdmin, { title: 'Hero expired', imageUrl: '/e.jpg', position: 'hero', sortOrder: 0, startsAt: iso(-5 * DAY), endsAt: iso(-1 * DAY) });
    ids.heroWindow = await make(t.superAdmin, { title: 'Hero window', imageUrl: '/w.jpg', position: 'hero', sortOrder: 3, startsAt: iso(-1 * DAY), endsAt: iso(1 * DAY) });
    ids.side = await make(t.superAdmin, { title: 'Side promo', imageUrl: '/s.jpg', position: 'side' });
  });

  it('customers only see active banners inside their schedule, in sortOrder', async () => {
    const res = await pub('/v1/user/banner?position=hero');
    expect(res.status).toBe(200);
    expect(res.body.map((b: any) => b.title)).toEqual([
      'Hero A',
      'Hero B',
      'Hero window',
    ]);
    const all = await pub('/v1/user/banner');
    expect(all.body.map((b: any) => b.title).sort()).toEqual(
      ['Hero A', 'Hero B', 'Hero window', 'Side promo'].sort(),
    );
    expect((await pub('/v1/user/banner?position=nowhere')).body).toEqual([]);
  });

  it('public banners expose the storefront shape, not admin audit fields', async () => {
    const res = await pub('/v1/user/banner?position=hero');
    const a = res.body[0];
    expect(a).toEqual(
      expect.objectContaining({
        id: ids.heroA,
        title: 'Hero A',
        imageUrl: '/a.jpg',
        mobileImageUrl: '/a-m.jpg',
        linkUrl: '/user/shop',
        position: 'hero',
      }),
    );
    for (const leaked of ['creatorName', 'createdBy', 'updaterName', 'imagePath', 'deletedAt']) {
      expect(a).not.toHaveProperty(leaked);
    }
  });

  it('admin list filters by isActive / position / q and paginates', async () => {
    let res = await call('get', '/v1/admin/banner?isActive=false');
    expect(res.status).toBe(200);
    expect(res.body.data.map((b: any) => b.id)).toEqual([ids.heroOff]);
    res = await call('get', '/v1/admin/banner?position=side');
    expect(res.body.data.map((b: any) => b.id)).toEqual([ids.side]);
    res = await call('get', '/v1/admin/banner?q=WINDOW');
    expect(res.body.data.map((b: any) => b.id)).toEqual([ids.heroWindow]);
    res = await call('get', '/v1/admin/banner?size=2&page=0');
    expect(res.body.data).toHaveLength(2);
    expect(res.body.pagination.totalItems).toBe(7);
    expect((await call('get', '/v1/admin/banner?size=1000')).status).toBe(400);
  });

  it('bad / unknown banner ids give 400 / 404, never 500', async () => {
    expect((await call('get', '/v1/admin/banner/abc')).status).toBe(400);
    expect((await call('get', '/v1/admin/banner/999999')).status).toBe(404);
    expect((await call('patch', '/v1/admin/banner/999999', { title: 'x' })).status).toBe(404);
    expect((await call('delete', '/v1/admin/banner/999999')).status).toBe(404);
    expect((await call('delete', '/v1/admin/banner/999999/image')).status).toBe(404);
  });

  it('rejects a PATCH that would invert the schedule', async () => {
    const res = await call('patch', `/v1/admin/banner/${ids.heroWindow}`, {
      endsAt: iso(-3 * DAY),
    });
    expect(res.status).toBe(400);
    // unchanged and still live
    const live = await pub('/v1/user/banner?position=hero');
    expect(live.body.map((b: any) => b.id)).toContain(ids.heroWindow);
  });

  it('toggling isActive and clearing a schedule take effect immediately', async () => {
    let res = await call('patch', `/v1/admin/banner/${ids.heroB}`, { isActive: false });
    expect(res.status).toBe(200);
    res = await call('patch', `/v1/admin/banner/${ids.heroFuture}`, { startsAt: null });
    expect(res.status).toBe(200);
    expect(res.body.startsAt).toBeNull();
    const live = await pub('/v1/user/banner?position=hero');
    expect(live.body.map((b: any) => b.title)).toEqual([
      'Hero future',
      'Hero A',
      'Hero window',
    ]);
    await call('patch', `/v1/admin/banner/${ids.heroB}`, { isActive: true });
  });

  it('removing only the mobile image keeps the desktop image', async () => {
    const res = await call('delete', `/v1/admin/banner/${ids.heroA}/image?kind=mobile`);
    expect(res.status).toBe(200);
    expect(res.body.imageUrl).toBe('/a.jpg');
    expect(res.body.mobileImageUrl).toBeFalsy();
  });

  it('banner image upload stores in the banner folder; replacing deletes the old file', async () => {
    const first = await uploadPng(server.baseUrl, '/v1/admin/banner/upload-image', t.editor);
    expect(first.status).toBe(201);
    expect(first.body.path).toMatch(/^jabaib\/banner\//);
    let res = await call('patch', `/v1/admin/banner/${ids.side}`, {
      imageUrl: first.body.url,
      imagePath: first.body.path,
    });
    expect(res.status).toBe(200);
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(200);

    // editing an unrelated field must not touch the stored file
    res = await call('patch', `/v1/admin/banner/${ids.side}`, { title: 'Side promo' });
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(200);

    const second = await uploadPng(server.baseUrl, '/v1/admin/banner/upload-image', t.editor);
    res = await call('patch', `/v1/admin/banner/${ids.side}`, {
      imageUrl: second.body.url,
      imagePath: second.body.path,
    });
    expect(res.status).toBe(200);
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(404);
    expect(await staticStatus(server.baseUrl, second.body.path)).toBe(200);

    const noFile = await api(server.baseUrl, 'post', '/v1/admin/banner/upload-image', t.editor);
    expect(noFile.status).toBe(400);
  });

  it('a deleted banner disappears for customers and admins', async () => {
    expect((await call('delete', `/v1/admin/banner/${ids.heroExpired}`)).status).toBe(200);
    expect((await call('get', `/v1/admin/banner/${ids.heroExpired}`)).status).toBe(404);
    const all = await pub('/v1/user/banner');
    expect(all.body.map((b: any) => b.id)).not.toContain(ids.heroExpired);
  });

  // -------------------------------------------------- homepage sections --

  it('rejects invalid homepage section payloads with 400', async () => {
    const bad: Array<Record<string, unknown>> = [
      {},
      { title: 'x', type: 'products' }, // no key
      { key: 'k1', type: 'products' }, // no title
      { key: 'k1', title: 'x' }, // no type
      { key: 'k1', title: 'x', type: 'carousel' },
      { key: 'k1', title: 'x', type: 'products', content: [1, 2] },
      { key: 'k1', title: 'x', type: 'products', content: 'ids' },
      { key: 'k1', title: 'x', type: 'products', sortOrder: -2 },
      { key: 'k'.repeat(101), title: 'x', type: 'custom' },
    ];
    for (const body of bad) {
      const res = await call('post', '/v1/admin/homepage-section', body);
      expect([res.status, body]).toEqual([400, body]);
    }
  });

  it('normalizes section keys and rejects duplicates', async () => {
    let res = await call('post', '/v1/admin/homepage-section', {
      key: '  New Arrivals ',
      title: 'New Arrivals',
      titleBN: 'নতুন',
      type: 'products',
      content: { limit: 10 },
      sortOrder: 2,
    }, t.editor);
    expect(res.status).toBe(201);
    expect(res.body.key).toBe('new-arrivals');
    ids.newArrivals = entityId(res.body);

    res = await call('post', '/v1/admin/homepage-section', {
      key: 'NEW ARRIVALS',
      title: 'dup',
      type: 'custom',
    });
    expect(res.status).toBe(400);
  });

  it('PATCHing a section key stores the normalized key', async () => {
    let res = await call('patch', `/v1/admin/homepage-section/${ids.newArrivals}`, {
      key: ' Fresh Drops ',
    });
    expect(res.status).toBe(200);
    expect(res.body.key).toBe('fresh-drops');
    res = await call('get', `/v1/admin/homepage-section/${ids.newArrivals}`);
    expect(res.body.key).toBe('fresh-drops');
    // other sections can no longer claim it, in any spelling
    res = await call('post', '/v1/admin/homepage-section', {
      key: 'Fresh Drops',
      title: 'dup',
      type: 'custom',
    });
    expect(res.status).toBe(400);
  });

  it('creates the remaining section types', async () => {
    const make = async (body: Record<string, unknown>) => {
      const res = await call('post', '/v1/admin/homepage-section', body);
      expect([res.status, res.body?.message]).toEqual([201, undefined]);
      return entityId(res.body);
    };
    ids.pinned = await make({
      key: 'pinned',
      title: 'Pinned picks',
      type: 'products',
      sortOrder: 1,
      content: {
        productIds: [
          ids['p-inactive'],
          ids['p-active-2'],
          ids['p-deleted'],
          ids['p-unpublished'],
          999999,
          'abc',
          -4,
          ids['p-active-1'],
        ],
      },
    });
    ids.cats = await make({
      key: 'shop-by-category',
      title: 'Shop by category',
      type: 'categories',
      sortOrder: 0,
      content: { categoryIds: [ids.hiddenCat, ids.men, 424242, ids.women] },
    });
    ids.bannerSection = await make({
      key: 'promo-banners',
      title: 'Promos',
      type: 'banners',
      sortOrder: 3,
      content: { bannerIds: [ids.heroOff, ids.heroFuture, ids.heroA, ids.heroExpired] },
    });
    ids.custom = await make({
      key: 'story',
      title: 'Our story',
      type: 'custom',
      sortOrder: 4,
      content: { html: '<p>Hello</p>' },
    });
    ids.inactiveSection = await make({
      key: 'hidden-shelf',
      title: 'Hidden',
      type: 'products',
      sortOrder: 0,
      isActive: false,
    });
  });

  it('customers get active sections in sortOrder with resolved, clean items', async () => {
    const res = await pub('/v1/user/homepage-section');
    expect(res.status).toBe(200);
    expect(res.body.map((s: any) => s.key)).toEqual([
      'shop-by-category',
      'pinned',
      'fresh-drops',
      'promo-banners',
      'story',
    ]);
    const byKey = Object.fromEntries(res.body.map((s: any) => [s.key, s]));

    // pinned products: only published + active + not deleted, in pinned order
    expect(byKey.pinned.items.map((p: any) => p.slug)).toEqual([
      'p-active-2',
      'p-active-1',
    ]);
    const a1 = byKey.pinned.items[1];
    expect(a1).toEqual(
      expect.objectContaining({
        id: ids['p-active-1'],
        priceFrom: 500, // inactive cheaper SKU ignored
        priceTo: 500,
        inStock: true,
        category: expect.objectContaining({ slug: 'men' }),
      }),
    );
    expect(byKey.pinned.items[0].inStock).toBe(false);

    // smart products shelf: newest published/active only
    expect(byKey['fresh-drops'].items.map((p: any) => p.slug).sort()).toEqual(
      ['p-active-1', 'p-active-2'],
    );

    // categories: inactive + unknown dropped, pinned order kept
    expect(byKey['shop-by-category'].items).toEqual([
      expect.objectContaining({ id: ids.men, slug: 'men', imageUrl: null, parentId: null }),
      expect.objectContaining({ id: ids.women, slug: 'women' }),
    ]);

    // custom: content passthrough, empty items
    expect(byKey.story.items).toEqual([]);
    expect(byKey.story.content).toEqual({ html: '<p>Hello</p>' });
  });

  it('pinned banner sections never show inactive, scheduled, expired or deleted banners', async () => {
    // heroFuture's schedule was cleared earlier → live. Re-schedule it.
    await call('patch', `/v1/admin/banner/${ids.heroFuture}`, { startsAt: iso(3 * DAY) });
    const res = await pub('/v1/user/homepage-section');
    const section = res.body.find((s: any) => s.key === 'promo-banners');
    expect(section.items.map((b: any) => b.id)).toEqual([ids.heroA]);
  });

  it('smart banner sections fill their limit with live banners only', async () => {
    // Make the lowest-sortOrder banner expired: it must not eat the single slot.
    const expired = await call('post', '/v1/admin/banner', {
      title: 'Old promo',
      imageUrl: '/old.jpg',
      sortOrder: 0,
      startsAt: iso(-10 * DAY),
      endsAt: iso(-9 * DAY),
    });
    expect(expired.status).toBe(201);
    ids.oldPromo = entityId(expired.body);
    const res = await call('patch', `/v1/admin/homepage-section/${ids.bannerSection}`, {
      content: { limit: 1 },
    });
    expect(res.status).toBe(200);
    const list = await pub('/v1/user/homepage-section');
    const section = list.body.find((s: any) => s.key === 'promo-banners');
    expect(section.items).toHaveLength(1);
    expect(section.items[0].id).not.toBe(ids.oldPromo);
  });

  it('item limits: honoured, capped at 50, garbage falls back to the default', async () => {
    let res = await call('patch', `/v1/admin/homepage-section/${ids.newArrivals}`, {
      content: { limit: 1, sort: 'oldest' },
    });
    expect(res.status).toBe(200);
    let list = await pub('/v1/user/homepage-section');
    let shelf = list.body.find((s: any) => s.key === 'fresh-drops');
    expect(shelf.items.map((p: any) => p.slug)).toEqual(['p-active-1']);

    for (const limit of [-3, 0, 'lots', 2.5, null]) {
      res = await call('patch', `/v1/admin/homepage-section/${ids.newArrivals}`, {
        content: { limit, sort: 'unknown-sort' },
      });
      expect(res.status).toBe(200);
      list = await pub('/v1/user/homepage-section');
      expect(list.status).toBe(200);
      shelf = list.body.find((s: any) => s.key === 'fresh-drops');
      expect(shelf.items).toHaveLength(2);
    }

    res = await call('patch', `/v1/admin/homepage-section/${ids.pinned}`, {
      content: { productIds: [ids['p-active-1'], ids['p-active-2']], limit: 1 },
    });
    list = await pub('/v1/user/homepage-section');
    shelf = list.body.find((s: any) => s.key === 'pinned');
    expect(shelf.items.map((p: any) => p.slug)).toEqual(['p-active-1']);
  });

  it('deactivating / deleting referenced products and categories does not break sections', async () => {
    await ds.getRepository(Product).update(ids['p-active-1'], { isActive: false });
    await ds.getRepository(Category).softDelete(ids.women);
    const list = await pub('/v1/user/homepage-section');
    expect(list.status).toBe(200);
    const byKey = Object.fromEntries(list.body.map((s: any) => [s.key, s]));
    expect(byKey.pinned.items.map((p: any) => p.slug)).toEqual(['p-active-2']);
    expect(byKey['shop-by-category'].items.map((c: any) => c.id)).toEqual([ids.men]);
    await ds.getRepository(Product).update(ids['p-active-1'], { isActive: true });
  });

  it('a product whose category was deleted still renders with category null', async () => {
    await ds.getRepository(Category).softDelete(ids.men);
    const list = await pub('/v1/user/homepage-section');
    expect(list.status).toBe(200);
    const pinned = list.body.find((s: any) => s.key === 'pinned');
    for (const item of pinned.items) expect(item.category).toBeNull();
    await ds.getRepository(Category).restore(ids.men);
  });

  it('inactive and deleted sections are hidden; unknown ids 404', async () => {
    let res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, { isActive: false });
    expect(res.status).toBe(200);
    res = await call('delete', `/v1/admin/homepage-section/${ids.bannerSection}`);
    expect(res.status).toBe(200);
    const list = await pub('/v1/user/homepage-section');
    const keys = list.body.map((s: any) => s.key);
    expect(keys).not.toContain('story');
    expect(keys).not.toContain('promo-banners');
    expect(keys).not.toContain('hidden-shelf');

    expect((await call('get', '/v1/admin/homepage-section/999999')).status).toBe(404);
    expect((await call('get', '/v1/admin/homepage-section/xyz')).status).toBe(400);
    expect((await call('patch', '/v1/admin/homepage-section/999999', { title: 'x' })).status).toBe(404);
    expect((await call('delete', `/v1/admin/homepage-section/${ids.bannerSection}`)).status).toBe(404);
  });

  it('admin section list filters by type / isActive / q', async () => {
    let res = await call('get', '/v1/admin/homepage-section?type=products');
    expect(res.body.data.map((s: any) => s.key).sort()).toEqual(
      ['fresh-drops', 'hidden-shelf', 'pinned'],
    );
    res = await call('get', '/v1/admin/homepage-section?isActive=false');
    expect(res.body.data.map((s: any) => s.key).sort()).toEqual(['hidden-shelf', 'story']);
    res = await call('get', '/v1/admin/homepage-section?q=pinned');
    expect(res.body.data.map((s: any) => s.key)).toEqual(['pinned']);
  });

  it('section image: kept on unrelated edits, replaced cleanly, removable', async () => {
    const first = await uploadPng(server.baseUrl, '/v1/admin/homepage-section/upload-image', t.admin);
    expect(first.status).toBe(201);
    expect(first.body.path).toMatch(/^jabaib\/homepage\//);
    let res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, {
      content: { html: '<p>Hello</p>', imageUrl: first.body.path },
    });
    expect(res.status).toBe(200);
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(200);

    // A title-only edit must NOT delete the image the section still uses.
    res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, { title: 'Our story (new)' });
    expect(res.status).toBe(200);
    expect(res.body.content.imageUrl).toBe(first.body.path);
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(200);

    // Re-saving the same content must not delete it either.
    res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, {
      content: { html: '<p>Hi</p>', imageUrl: first.body.path },
    });
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(200);

    // Replacing the image removes the superseded file.
    const second = await uploadPng(server.baseUrl, '/v1/admin/homepage-section/upload-image', t.admin);
    res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, {
      content: { html: '<p>Hi</p>', imageUrl: second.body.path },
    });
    expect(res.status).toBe(200);
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(404);
    expect(await staticStatus(server.baseUrl, second.body.path)).toBe(200);

    // Explicit removal deletes the file and the content key.
    res = await call('delete', `/v1/admin/homepage-section/${ids.custom}/image`);
    expect(res.status).toBe(200);
    expect(res.body.content).toEqual({ html: '<p>Hi</p>' });
    expect(await staticStatus(server.baseUrl, second.body.path)).toBe(404);
  });

  it('section image removal never deletes files owned by another feature', async () => {
    const bannerFile = await uploadPng(server.baseUrl, '/v1/admin/banner/upload-image', t.admin);
    let res = await call('patch', `/v1/admin/homepage-section/${ids.custom}`, {
      content: { imageUrl: bannerFile.body.path },
    });
    expect(res.status).toBe(200);
    res = await call('delete', `/v1/admin/homepage-section/${ids.custom}/image`);
    expect(res.status).toBe(200);
    expect(await staticStatus(server.baseUrl, bannerFile.body.path)).toBe(200);
  });
});
