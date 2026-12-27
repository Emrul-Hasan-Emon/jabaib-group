/**
 * QA — storefront configuration, part 2: languages, page settings, system
 * settings, shipping zones (and their effect on checkout) and locations
 * (admin CRUD + the public address-picker endpoints).
 */
import type { DataSource } from 'typeorm';
import {
  ensureTestDatabase,
  syncTestDatabase,
  openTestDataSource,
  getFreePort,
  bootServer,
  api,
  entityId,
  seedCodGateway,
  type TestServer,
} from './helpers/e2e-harness';
import { Category, Product, ProductSKU } from '../src/database/entities';
import {
  expectAdminOnly,
  loginAll,
  seedAdmins,
  type RoleTokens,
} from './qa-config-helpers';

describe('QA config — settings, shipping zones and locations', () => {
  let server: TestServer;
  let ds: DataSource;
  let t: RoleTokens;
  let codGatewayId = 0;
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
    codGatewayId = await seedCodGateway(ds);
    const cat = await ds
      .getRepository(Category)
      .save(ds.getRepository(Category).create({ name: 'Tops', slug: 'tops', isActive: true }));
    const product = await ds.getRepository(Product).save(
      ds.getRepository(Product).create({
        name: 'Zone Tee',
        slug: 'zone-tee',
        categoryId: cat.id,
        isPublished: true,
        isActive: true,
      }),
    );
    const sku = await ds.getRepository(ProductSKU).save(
      ds.getRepository(ProductSKU).create({
        productId: product.id,
        sku: 'ZONE-TEE',
        price: 1000,
        quantity: 10,
        isActive: true,
      }),
    );
    ids.product = product.id;
    ids.sku = sku.id;
    server = await bootServer(await getFreePort());
    t = await loginAll(server.baseUrl, '01788880002');
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await ds?.destroy();
  });

  it('every settings / location admin route rejects anonymous and customer callers', async () => {
    const routes: Array<['get' | 'post' | 'patch' | 'delete', string, Record<string, unknown>?]> = [];
    for (const base of [
      'language',
      'page-settings',
      'system-setting',
      'shipping-zone',
      'country',
      'division',
      'district',
    ]) {
      routes.push(
        ['get', `/v1/admin/${base}`],
        ['get', `/v1/admin/${base}/1`],
        ['post', `/v1/admin/${base}`, { name: 'x' }],
        ['patch', `/v1/admin/${base}/1`, { name: 'x' }],
        ['delete', `/v1/admin/${base}/1`],
      );
    }
    routes.push(['get', '/v1/admin/system-setting/grouped'], ['get', '/v1/admin/country/tree']);
    expect(await expectAdminOnly(server.baseUrl, t.customer, routes)).toEqual([]);
  });

  // ---------------------------------------------------------- languages --

  describe('languages', () => {
    it('validates payloads', async () => {
      for (const body of [{}, { name: 'English' }, { code: 'en' }, { name: 'E', code: 'x'.repeat(11) }, { name: 'E', code: 'en', isDefault: 'yes' }]) {
        expect([(await call('post', '/v1/admin/language', body)).status, body]).toEqual([400, body]);
      }
    });

    it('normalizes codes, rejects duplicates, keeps a single default', async () => {
      let res = await call('post', '/v1/admin/language', { name: 'English', code: ' EN ', isDefault: true }, t.editor);
      expect(res.status).toBe(201);
      expect(res.body.code).toBe('en');
      ids.en = entityId(res.body);
      expect((await call('post', '/v1/admin/language', { name: 'Eng', code: 'En' })).status).toBe(400);

      res = await call('post', '/v1/admin/language', { name: 'Bangla', code: 'bn', isDefault: true });
      expect(res.status).toBe(201);
      ids.bn = entityId(res.body);
      res = await call('get', '/v1/admin/language');
      const defaults = res.body.data.filter((l: any) => l.isDefault).map((l: any) => l.code);
      expect(defaults).toEqual(['bn']);
    });

    it('PATCH stores the normalized code and still blocks duplicates', async () => {
      let res = await call('post', '/v1/admin/language', { name: 'Hindi', code: 'hi' });
      ids.hi = entityId(res.body);
      res = await call('patch', `/v1/admin/language/${ids.hi}`, { code: ' HN ' });
      expect(res.status).toBe(200);
      expect(res.body.code).toBe('hn');
      expect((await call('patch', `/v1/admin/language/${ids.hi}`, { code: 'BN' })).status).toBe(400);
    });

    it('cannot delete the default language; others delete; unknown ids 404', async () => {
      expect((await call('delete', `/v1/admin/language/${ids.bn}`)).status).toBe(400);
      expect((await call('delete', `/v1/admin/language/${ids.hi}`)).status).toBe(200);
      expect((await call('get', `/v1/admin/language/${ids.hi}`)).status).toBe(404);
      expect((await call('patch', '/v1/admin/language/999999', { name: 'x' })).status).toBe(404);
      expect((await call('get', '/v1/admin/language/abc')).status).toBe(400);
    });

    it('switching the default via PATCH moves it', async () => {
      const res = await call('patch', `/v1/admin/language/${ids.en}`, { isDefault: true });
      expect(res.status).toBe(200);
      const list = await call('get', '/v1/admin/language');
      expect(list.body.data.filter((l: any) => l.isDefault).map((l: any) => l.code)).toEqual(['en']);
    });
  });

  // ------------------------------------------------------ page settings --

  describe('page settings', () => {
    it('validates payloads', async () => {
      for (const body of [{}, { key: 'about', title: 'About' }, { key: 'about', content: 'x' }, { title: 'About', content: 'x' }]) {
        expect([(await call('post', '/v1/admin/page-settings', body)).status, body]).toEqual([400, body]);
      }
    });

    it('normalizes keys on create and update and rejects duplicates', async () => {
      let res = await call('post', '/v1/admin/page-settings', { key: 'About Us', title: 'About', content: '<p>Hi</p>' }, t.editor);
      expect(res.status).toBe(201);
      expect(res.body.key).toBe('about_us');
      ids.about = entityId(res.body);
      expect((await call('post', '/v1/admin/page-settings', { key: 'ABOUT_US', title: 'x', content: 'x' })).status).toBe(400);

      res = await call('post', '/v1/admin/page-settings', { key: 'terms', title: 'Terms', content: 'x' });
      ids.terms = entityId(res.body);
      res = await call('patch', `/v1/admin/page-settings/${ids.terms}`, { key: ' Return Policy ' });
      expect(res.status).toBe(200);
      expect(res.body.key).toBe('return_policy');
      expect((await call('patch', `/v1/admin/page-settings/${ids.terms}`, { key: 'about us' })).status).toBe(400);
    });

    it('lists, filters and 404s', async () => {
      const res = await call('get', '/v1/admin/page-settings?key=return');
      expect(res.body.data.map((p: any) => p.key)).toEqual(['return_policy']);
      expect((await call('get', '/v1/admin/page-settings/999999')).status).toBe(404);
      expect((await call('delete', `/v1/admin/page-settings/${ids.terms}`)).status).toBe(200);
      expect((await call('delete', `/v1/admin/page-settings/${ids.terms}`)).status).toBe(404);
    });
  });

  // ---------------------------------------------------- system settings --

  describe('system settings', () => {
    it('validates payloads', async () => {
      for (const body of [{}, { value: 'x' }, { key: 'k'.repeat(101) }, { key: 'k', value: 5 }]) {
        expect([(await call('post', '/v1/admin/system-setting', body)).status, body]).toEqual([400, body]);
      }
    });

    it('normalizes keys on create and update, groups, rejects duplicates', async () => {
      let res = await call('post', '/v1/admin/system-setting', { key: 'Site Name', value: 'Jabaib', group: 'general' });
      expect(res.status).toBe(201);
      expect(res.body.key).toBe('site_name');
      ids.siteName = entityId(res.body);
      res = await call('post', '/v1/admin/system-setting', { key: 'support phone', group: 'contact' }, t.editor);
      expect(res.status).toBe(201);
      expect(res.body.value).toBe('');
      ids.phone = entityId(res.body);
      res = await call('post', '/v1/admin/system-setting', { key: 'orphan' });
      ids.orphan = entityId(res.body);
      expect((await call('post', '/v1/admin/system-setting', { key: 'SITE NAME' })).status).toBe(400);

      res = await call('patch', `/v1/admin/system-setting/${ids.phone}`, { key: ' Support Hotline ', value: '09600' });
      expect(res.status).toBe(200);
      expect(res.body.key).toBe('support_hotline');
      expect((await call('patch', `/v1/admin/system-setting/${ids.phone}`, { key: 'site name' })).status).toBe(400);

      res = await call('get', '/v1/admin/system-setting/grouped');
      expect(res.status).toBe(200);
      const groups = Object.fromEntries(res.body.map((g: any) => [g.group, g.settings.map((s: any) => s.key)]));
      expect(groups).toEqual({
        contact: ['support_hotline'],
        general: expect.arrayContaining(['site_name', 'orphan']),
      });
      expect((await call('get', '/v1/admin/system-setting/999999')).status).toBe(404);
    });

    it('exposes only the storefront keys publicly, skipping blank values', async () => {
      await call('post', '/v1/admin/system-setting', { key: 'support_phone', value: '+880 1711-000000', group: 'contact' });
      await call('post', '/v1/admin/system-setting', { key: 'support_email', value: '   ', group: 'contact' });
      await call('post', '/v1/admin/system-setting', { key: 'facebook_url', value: 'https://facebook.com/jabaib', group: 'social' });
      await call('post', '/v1/admin/system-setting', { key: 'payment_secret', value: 'do-not-leak', group: 'payment' });

      const res = await pub('/v1/user/site-settings');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        site_name: 'Jabaib',
        support_phone: '+880 1711-000000',
        facebook_url: 'https://facebook.com/jabaib',
      });
    });
  });

  // ----------------------------------------------------- shipping zones --

  describe('shipping zones', () => {
    it('validates payloads (codes, negative / fractional / non-numeric charges)', async () => {
      const bad = [
        {},
        { name: 'Inside', code: 'inside_dhaka' }, // no charge
        { name: 'Inside', code: 'mars', charge: 60 },
        { name: 'Inside', code: 'inside_dhaka', charge: -1 },
        { name: 'Inside', code: 'inside_dhaka', charge: 'sixty' },
        { name: 'Inside', code: 'inside_dhaka', charge: 60, estimatedDays: -2 },
        { code: 'inside_dhaka', charge: 60 },
      ];
      for (const body of bad) {
        expect([(await call('post', '/v1/admin/shipping-zone', body)).status, body]).toEqual([400, body]);
      }
    });

    it('creates one zone per code', async () => {
      let res = await call('post', '/v1/admin/shipping-zone', { name: 'Inside Dhaka', nameBN: 'ঢাকার ভিতরে', code: 'inside_dhaka', charge: 60, estimatedDays: 2 }, t.editor);
      expect(res.status).toBe(201);
      expect(res.body.charge).toBe(60);
      ids.inside = entityId(res.body);
      res = await call('post', '/v1/admin/shipping-zone', { name: 'Outside Dhaka', code: 'outside_dhaka', charge: '120' });
      expect(res.status).toBe(201);
      ids.outside = entityId(res.body);
      expect((await call('post', '/v1/admin/shipping-zone', { name: 'Dup', code: 'inside_dhaka', charge: 10 })).status).toBe(400);
      expect((await call('patch', `/v1/admin/shipping-zone/${ids.outside}`, { code: 'inside_dhaka' })).status).toBe(400);
      expect((await call('patch', `/v1/admin/shipping-zone/${ids.outside}`, { charge: -5 })).status).toBe(400);
      expect((await call('patch', '/v1/admin/shipping-zone/999999', { charge: 5 })).status).toBe(404);
    });

    it('checkout preview charges the configured zone and blocks inactive zones', async () => {
      const add = await api(server.baseUrl, 'post', '/v1/user/cart/items', t.customer, {
        productId: ids.product,
        productSKUId: ids.sku,
        quantity: 1,
      });
      expect(add.status).toBe(201);
      const preview = (deliveryType: string) =>
        api(server.baseUrl, 'post', '/v1/user/checkout/preview', t.customer, {
          recipientName: 'Zone Tester',
          phone: '01788880002',
          address: 'House 1, Road 1',
          deliveryType,
          paymentGatewayId: codGatewayId,
        });

      let res = await preview('inside_dhaka');
      expect(res.status).toBe(200);
      expect(res.body.delivery).toEqual(expect.objectContaining({ charge: 60, estimatedDays: 2, label: 'Inside Dhaka' }));
      expect(res.body.totals.total).toBe(1060);

      await call('patch', `/v1/admin/shipping-zone/${ids.outside}`, { charge: 150 });
      res = await preview('outside_dhaka');
      expect(res.body.totals.deliveryCharge).toBe(150);

      await call('patch', `/v1/admin/shipping-zone/${ids.outside}`, { isActive: false });
      res = await preview('outside_dhaka');
      expect(res.status).toBe(400);
      await call('patch', `/v1/admin/shipping-zone/${ids.outside}`, { isActive: true });
    });
  });

  // ---------------------------------------------------------- locations --

  describe('locations', () => {
    it('validates payloads and parent references', async () => {
      expect((await call('post', '/v1/admin/country', {})).status).toBe(400);
      expect((await call('post', '/v1/admin/division', { name: 'Dhaka' })).status).toBe(400);
      expect((await call('post', '/v1/admin/division', { name: 'Dhaka', countryId: 999999 })).status).toBe(400);
      expect((await call('post', '/v1/admin/division', { name: 'Dhaka', countryId: 0 })).status).toBe(400);
      expect((await call('post', '/v1/admin/district', { name: 'Gulshan', countryId: 1 })).status).toBe(400);
    });

    it('builds a country → division → district hierarchy with slugs', async () => {
      let res = await call('post', '/v1/admin/country', { name: 'Bangladesh', nameBN: 'বাংলাদেশ', code: 'BD', currency: 'BDT' }, t.editor);
      expect(res.status).toBe(201);
      expect(res.body.slug).toBe('bangladesh');
      ids.bd = entityId(res.body);
      res = await call('post', '/v1/admin/country', { name: 'Atlantis' });
      ids.atl = entityId(res.body);
      // duplicate country slug → clean client error, not a 500
      res = await call('post', '/v1/admin/country', { name: 'BANGLADESH' });
      expect([400, 409]).toContain(res.status);

      res = await call('post', '/v1/admin/division', { name: 'Dhaka', countryId: ids.bd });
      expect(res.status).toBe(201);
      expect(res.body.slug).toBe('dhaka');
      ids.dhaka = entityId(res.body);
      res = await call('post', '/v1/admin/division', { name: 'Chattogram', countryId: ids.bd });
      ids.ctg = entityId(res.body);
      expect((await call('post', '/v1/admin/division', { name: 'DHAKA', countryId: ids.bd })).status).toBe(400);
      // same slug is fine in another country
      res = await call('post', '/v1/admin/division', { name: 'Dhaka', countryId: ids.atl });
      expect(res.status).toBe(201);
      ids.atlDhaka = entityId(res.body);

      res = await call('post', '/v1/admin/district', { name: 'Gulshan', countryId: ids.bd, divisionId: ids.dhaka });
      expect(res.status).toBe(201);
      ids.gulshan = entityId(res.body);
      res = await call('post', '/v1/admin/district', { name: 'Mirpur', countryId: ids.bd, divisionId: ids.dhaka });
      ids.mirpur = entityId(res.body);
      res = await call('post', '/v1/admin/district', { name: 'Agrabad', countryId: ids.bd, divisionId: ids.ctg });
      ids.agrabad = entityId(res.body);
      res = await call('post', '/v1/admin/district', { name: 'Deep', countryId: ids.atl, divisionId: ids.atlDhaka });
      ids.deep = entityId(res.body);
      expect((await call('post', '/v1/admin/district', { name: 'gulshan', countryId: ids.bd, divisionId: ids.dhaka })).status).toBe(400);
      // division from another country
      expect((await call('post', '/v1/admin/district', { name: 'X', countryId: ids.bd, divisionId: ids.atlDhaka })).status).toBe(400);
      expect((await call('post', '/v1/admin/district', { name: 'X', countryId: ids.bd, divisionId: 999999 })).status).toBe(400);
    });

    it('PATCH slugs are stored slugified and stay unique per parent', async () => {
      let res = await call('patch', `/v1/admin/division/${ids.ctg}`, { slug: 'Chatto Gram!' });
      expect(res.status).toBe(200);
      expect(res.body.slug).toBe('chatto-gram');
      expect((await call('patch', `/v1/admin/division/${ids.ctg}`, { slug: 'Dhaka' })).status).toBe(400);

      res = await call('patch', `/v1/admin/district/${ids.mirpur}`, { slug: 'Mirpur 10' });
      expect(res.status).toBe(200);
      expect(res.body.slug).toBe('mirpur-10');
      expect((await call('patch', `/v1/admin/district/${ids.mirpur}`, { name: 'Gulshan' })).status).toBe(400);

      res = await call('patch', `/v1/admin/country/${ids.atl}`, { slug: 'Lost City' });
      expect(res.body.slug).toBe('lost-city');
    });

    it('bad ids and filters give 4xx, never 500', async () => {
      for (const p of ['country', 'division', 'district']) {
        expect((await call('get', `/v1/admin/${p}/999999`)).status).toBe(404);
        expect((await call('get', `/v1/admin/${p}/abc`)).status).toBe(400);
        expect((await call('delete', `/v1/admin/${p}/999999`)).status).toBe(404);
      }
      expect((await call('get', '/v1/admin/district?countryId=abc')).status).toBeLessThan(500);
      expect((await call('get', '/v1/admin/division?countryId=abc')).status).toBeLessThan(500);
      expect((await pub('/v1/user/location/division?countryId=abc')).status).toBe(200);
      expect((await pub('/v1/user/location/district?divisionId=abc')).status).toBe(200);
    });

    it('admin lists carry child counts and filter by parent', async () => {
      let res = await call('get', '/v1/admin/country');
      const bd = res.body.data.find((c: any) => c.id === ids.bd);
      expect(bd.divisionCount).toBe(2);
      res = await call('get', `/v1/admin/division?countryId=${ids.bd}`);
      expect(res.body.data.find((d: any) => d.id === ids.dhaka).districtCount).toBe(2);
      res = await call('get', `/v1/admin/district?divisionId=${ids.dhaka}`);
      expect(res.body.data.map((d: any) => d.id).sort()).toEqual([ids.gulshan, ids.mirpur].sort());
      res = await call('get', '/v1/admin/country/tree');
      expect(res.status).toBe(200);
    });

    it('customers only see active locations whose parents are active too', async () => {
      await call('patch', `/v1/admin/district/${ids.mirpur}`, { isActive: false });
      await call('patch', `/v1/admin/division/${ids.ctg}`, { isActive: false });
      await call('patch', `/v1/admin/country/${ids.atl}`, { isActive: false });

      const tree = await pub('/v1/user/location/tree');
      expect(tree.status).toBe(200);
      expect(tree.body.map((c: any) => c.id)).toEqual([ids.bd]);
      expect(tree.body[0].divisions.map((d: any) => d.id)).toEqual([ids.dhaka]);
      expect(tree.body[0].divisions[0].districts.map((d: any) => d.id)).toEqual([ids.gulshan]);

      // flat pickers: no row whose own flag or parent's flag is off
      let res = await pub('/v1/user/location/division');
      expect(res.body.map((d: any) => d.id)).toEqual([ids.dhaka]);
      res = await pub(`/v1/user/location/division?countryId=${ids.atl}`);
      expect(res.body).toEqual([]);
      res = await pub(`/v1/user/location/district?divisionId=${ids.ctg}`);
      expect(res.body).toEqual([]);
      res = await pub(`/v1/user/location/district?divisionId=${ids.atlDhaka}`);
      expect(res.body).toEqual([]);
      res = await pub('/v1/user/location/district');
      expect(res.body.map((d: any) => d.id)).toEqual([ids.gulshan]);
      res = await pub(`/v1/user/location/district?divisionId=${ids.dhaka}`);
      expect(res.body).toEqual([
        expect.objectContaining({ id: ids.gulshan, name: 'Gulshan', divisionId: ids.dhaka }),
      ]);
    });

    it('soft-deleted locations disappear from public pickers', async () => {
      expect((await call('delete', `/v1/admin/district/${ids.gulshan}`)).status).toBe(200);
      const tree = await pub('/v1/user/location/tree');
      expect(tree.body[0].divisions[0].districts).toEqual([]);
      expect((await pub(`/v1/user/location/district?divisionId=${ids.dhaka}`)).body).toEqual([]);
    });
  });
});
