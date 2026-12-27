/**
 * QA — storefront configuration, part 3: payment gateways (MFS / Bank / COD,
 * manual vs automated) as configured by admins and listed at checkout,
 * including server-side sanitization of the rich-text description that the
 * checkout page renders with dangerouslySetInnerHTML.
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
  seedCodGateway,
  type TestServer,
} from './helpers/e2e-harness';
import {
  expectAdminOnly,
  loginAll,
  seedAdmins,
  staticStatus,
  uploadPng,
  type RoleTokens,
} from './qa-config-helpers';

/** Anything that would execute script when assigned to innerHTML. */
function expectInert(html: string) {
  expect(html).not.toMatch(/<\s*(script|img|svg|iframe|object|embed|style|math|form|input|video|audio|body|meta|link|base)\b/i);
  expect(html).not.toMatch(/<[^>]*\son[a-z]+\s*=/i);
  expect(html).not.toMatch(/javascript:/i);
}

describe('QA config — payment gateways', () => {
  let server: TestServer;
  let ds: DataSource;
  let t: RoleTokens;
  const ids: Record<string, number> = {};
  const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-config-gw-'));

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
    ids.cod = await seedCodGateway(ds);
    server = await bootServer(await getFreePort(), {
      LOCAL_UPLOAD_DIR: uploadDir,
      STORAGE_DRIVER: 'local',
    });
    t = await loginAll(server.baseUrl, '01788880003');
  }, 120_000);

  afterAll(async () => {
    await server?.stop();
    await ds?.destroy();
    fs.rmSync(uploadDir, { recursive: true, force: true });
  });

  it('admin gateway routes reject anonymous and customer callers', async () => {
    expect(
      await expectAdminOnly(server.baseUrl, t.customer, [
        ['get', '/v1/admin/payment-gateway'],
        ['get', `/v1/admin/payment-gateway/${ids.cod}`],
        ['post', '/v1/admin/payment-gateway', { name: 'x' }],
        ['patch', `/v1/admin/payment-gateway/${ids.cod}`, { isActive: false }],
        ['delete', `/v1/admin/payment-gateway/${ids.cod}`],
        ['post', '/v1/admin/payment-gateway/upload-icon'],
        ['delete', `/v1/admin/payment-gateway/${ids.cod}/icon`],
      ]),
    ).toEqual([]);
    // still active after the rejected attempts
    const list = await pub('/v1/user/payment-gateway');
    expect(list.body.map((g: any) => g.id)).toEqual([ids.cod]);
  });

  it('validates gateway payloads', async () => {
    const bad: Array<Record<string, unknown>> = [
      {},
      { nameBN: 'বিকাশ', type: 'mfs', isManual: true, accountName: 'A', accountNumber: '1' }, // no name
      { name: 'bKash', type: 'mfs', isManual: true, accountName: 'A', accountNumber: '1' }, // no nameBN
      { name: 'bKash', nameBN: 'বিকাশ', type: 'crypto', isManual: true, accountName: 'A', accountNumber: '1' },
      { name: 'bKash', nameBN: 'বিকাশ', type: 'mfs', isManual: true, accountName: 'A' }, // no number
      { name: 'bKash', nameBN: 'বিকাশ', type: 'mfs', isManual: true, accountName: ' ', accountNumber: '1' },
      { name: 'DBBL', nameBN: 'ডিবিবিএল', type: 'bank', isManual: true, accountName: 'A', accountNumber: '1', bankName: 'DBBL' }, // no branch
      { name: 'bKash', nameBN: 'বিকাশ', type: 'mfs', isManual: false }, // automated, no provider
      { name: 'bKash', nameBN: 'বিকাশ', type: 'mfs', isManual: false, provider: 'paypal' },
      { name: 'bKash', nameBN: 'বিকাশ', type: 'mfs', isManual: true, accountName: 'A', accountNumber: '1', description: 'x'.repeat(5001) },
      { name: '', nameBN: 'বিকাশ', type: 'mfs', isManual: false, provider: 'bkash' },
    ];
    for (const body of bad) {
      const res = await call('post', '/v1/admin/payment-gateway', body);
      expect([res.status, body]).toEqual([400, body]);
    }
  });

  it('creates manual MFS / manual Bank / automated gateways with backend slugs', async () => {
    let res = await call('post', '/v1/admin/payment-gateway', {
      name: 'bKash Personal',
      nameBN: 'বিকাশ',
      type: 'mfs',
      isManual: true,
      accountName: 'Jabaib',
      accountNumber: '01700000000',
      slug: 'hacked-slug',
      description: '<p>Send money to <strong>01700000000</strong></p>',
    }, t.editor);
    expect(res.status).toBe(201);
    expect(res.body.slug).toBe('bkash-personal');
    ids.bkash = entityId(res.body);

    res = await call('post', '/v1/admin/payment-gateway', {
      name: 'bKash Personal',
      nameBN: 'বিকাশ ২',
      type: 'mfs',
      isManual: true,
      accountName: 'Jabaib',
      accountNumber: '01800000000',
    });
    expect(res.body.slug).toBe('bkash-personal-2');
    ids.bkash2 = entityId(res.body);

    res = await call('post', '/v1/admin/payment-gateway', {
      name: 'ব্যাংক', // non-latin name → fallback slug
      nameBN: 'ব্যাংক',
      type: 'bank',
      isManual: true,
      accountName: 'Jabaib Ltd',
      accountNumber: '123',
      bankName: 'DBBL',
      branchName: 'Dhanmondi',
    });
    expect(res.status).toBe(201);
    expect(res.body.slug).toBe('gateway');
    ids.bank = entityId(res.body);

    res = await call('post', '/v1/admin/payment-gateway', {
      name: 'Nagad Online',
      nameBN: 'নগদ',
      type: 'mfs',
      isManual: false,
      provider: 'nagad',
      accountName: 'should be dropped',
      accountNumber: '999',
    });
    expect(res.status).toBe(201);
    expect(res.body.accountNumber).toBe('');
    ids.nagad = entityId(res.body);

    res = await call('post', '/v1/admin/payment-gateway', {
      name: 'Old Card',
      nameBN: 'কার্ড',
      type: 'mfs',
      isManual: false,
      provider: 'card',
      isActive: false,
    });
    ids.card = entityId(res.body);
  });

  it('checkout lists only active gateways with the per-type fields to collect', async () => {
    const res = await pub('/v1/user/payment-gateway');
    expect(res.status).toBe(200);
    expect(res.body.map((g: any) => g.id)).toEqual([ids.cod, ids.bkash, ids.bkash2, ids.bank, ids.nagad]);
    const byId = Object.fromEntries(res.body.map((g: any) => [g.id, g]));
    expect(byId[ids.bkash]).toEqual({
      id: ids.bkash,
      name: 'bKash Personal',
      nameBN: 'বিকাশ',
      slug: 'bkash-personal',
      type: 'mfs',
      isManual: true,
      description: '<p>Send money to <strong>01700000000</strong></p>',
      iconUrl: null,
      accountName: 'Jabaib',
      accountNumber: '01700000000',
      bankName: '',
      branchName: '',
      fields: [expect.objectContaining({ key: 'txnId' })],
    });
    expect(byId[ids.bank].fields.map((f: any) => f.key)).toEqual([
      'accountName',
      'accountNumber',
      'bankName',
      'branchName',
    ]);
    expect(byId[ids.nagad]).toEqual(
      expect.objectContaining({ isManual: false, accountName: '', accountNumber: '', fields: [] }),
    );
    expect(byId[ids.cod].description).toBe('');
    // the automated provider binding is internal
    expect(byId[ids.nagad]).not.toHaveProperty('provider');
  });

  it('sanitizes hostile rich-text descriptions server-side', async () => {
    const payloads = [
      '<script>alert(1)</script><p>ok</p>',
      '<img src=x onerror=alert(1)>',
      '<img src=x onerror=alert(1) a\'b>',
      '<img src=x onerror=alert(1) a"b>',
      '<p title=\'x\' onmouseover=alert(1)>hover</p>',
      '<svg/onload=alert(1)>',
      '<a href="javascript:alert(1)">x</a>',
      '<a href="  JaVaScRiPt:alert(1)">x</a>',
      '<a href="java&#x09;script:alert(1)">x</a>',
      '<iframe src="javascript:alert(1)"></iframe>',
      '<scr<script>ipt>alert(1)</script>',
      '<<img src=x onerror=alert(1)>>',
      '<!--><img src=x onerror=alert(1)>-->',
      '<style>@import "x"</style><p>t</p>',
      '<p>unterminated <img src=x onerror=alert(1) ',
      '<math><mtext><img src=x onerror=alert(1)></mtext></math>',
      '<a href="https://ok.example" onclick="alert(1)">link</a>',
    ];
    for (const description of payloads) {
      const res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash}`, { description });
      expect([res.status, description]).toEqual([200, description]);
      expectInert(res.body.description);
      const list = await pub('/v1/user/payment-gateway');
      const g = list.body.find((x: any) => x.id === ids.bkash);
      expectInert(g.description);
    }
    // safe formatting survives, links are hardened
    const res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash}`, {
      description: '<h2>Pay</h2><ul><li><em>Step</em> 1 &amp; 2</li></ul><a href="https://bkash.com">bKash</a>',
    });
    expect(res.body.description).toBe(
      '<h2>Pay</h2><ul><li><em>Step</em> 1 &amp; 2</li></ul><a href="https://bkash.com" target="_blank" rel="noopener noreferrer">bKash</a>',
    );
    // non-string descriptions are ignored rather than stored
    const keep = await call('patch', `/v1/admin/payment-gateway/${ids.bkash}`, { description: 42 });
    expect(keep.status).toBe(200);
    const stored = await call('get', `/v1/admin/payment-gateway/${ids.bkash}`);
    expect(stored.body.description).toBe(res.body.description);
  });

  it('PATCH re-checks the merged gateway', async () => {
    // mfs → bank without bank details
    let res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash2}`, { type: 'bank' });
    expect(res.status).toBe(400);
    res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash2}`, { accountNumber: '' });
    expect(res.status).toBe(400);
    // automated → manual without account details
    res = await call('patch', `/v1/admin/payment-gateway/${ids.nagad}`, { isManual: true });
    expect(res.status).toBe(400);
    // manual → automated clears the account fields
    res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash2}`, { isManual: false, provider: 'bkash' });
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ isManual: false, accountName: '', accountNumber: '' }));
    // rename regenerates a unique slug
    res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash2}`, { name: 'bKash Personal' });
    expect(res.body.slug).toBe('bkash-personal-2');
    res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash2}`, { name: 'bKash Merchant' });
    expect(res.body.slug).toBe('bkash-merchant');
  });

  it('deactivated / deleted gateways vanish from checkout; unknown ids 404', async () => {
    expect((await call('patch', `/v1/admin/payment-gateway/${ids.nagad}`, { isActive: false })).status).toBe(200);
    expect((await call('delete', `/v1/admin/payment-gateway/${ids.bank}`)).status).toBe(200);
    const list = await pub('/v1/user/payment-gateway');
    const listed = list.body.map((g: any) => g.id);
    expect(listed).not.toContain(ids.nagad);
    expect(listed).not.toContain(ids.bank);
    expect(listed).not.toContain(ids.card);

    expect((await call('get', `/v1/admin/payment-gateway/${ids.bank}`)).status).toBe(404);
    expect((await call('get', '/v1/admin/payment-gateway/999999')).status).toBe(404);
    expect((await call('get', '/v1/admin/payment-gateway/abc')).status).toBe(400);
    expect((await call('patch', '/v1/admin/payment-gateway/999999', { isActive: true })).status).toBe(404);
    expect((await call('delete', '/v1/admin/payment-gateway/999999')).status).toBe(404);
  });

  it('admin list filters by type / isManual / isActive / q', async () => {
    let res = await call('get', '/v1/admin/payment-gateway?isActive=false');
    expect(res.body.data.map((g: any) => g.id).sort()).toEqual([ids.card, ids.nagad].sort());
    res = await call('get', '/v1/admin/payment-gateway?isManual=true');
    expect(res.body.data.map((g: any) => g.id)).toEqual([ids.bkash]);
    res = await call('get', '/v1/admin/payment-gateway?q=merchant');
    expect(res.body.data.map((g: any) => g.id)).toEqual([ids.bkash2]);
    res = await call('get', '/v1/admin/payment-gateway?type=bank');
    expect(res.body.data).toEqual([]);
  });

  it('icon upload / replace / remove manage the stored file', async () => {
    const first = await uploadPng(server.baseUrl, '/v1/admin/payment-gateway/upload-icon', t.admin);
    expect(first.status).toBe(201);
    expect(first.body.path).toMatch(/^jabaib\/payment-gateway\//);
    let res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash}`, { iconUrl: first.body.url, iconPath: first.body.path });
    expect(res.status).toBe(200);
    const list = await pub('/v1/user/payment-gateway');
    expect(list.body.find((g: any) => g.id === ids.bkash).iconUrl).toBe(first.body.url);

    const second = await uploadPng(server.baseUrl, '/v1/admin/payment-gateway/upload-icon', t.admin);
    res = await call('patch', `/v1/admin/payment-gateway/${ids.bkash}`, { iconUrl: second.body.url, iconPath: second.body.path });
    expect(await staticStatus(server.baseUrl, first.body.path)).toBe(404);
    expect(await staticStatus(server.baseUrl, second.body.path)).toBe(200);
    // The storefront and admin load it from another origin (api.… vs the
    // site): a same-origin resource policy would make browsers block it.
    const served = await fetch(`${server.baseUrl}/${second.body.path}`);
    expect(served.headers.get('cross-origin-resource-policy')).toBe(
      'cross-origin',
    );

    res = await call('delete', `/v1/admin/payment-gateway/${ids.bkash}/icon`);
    expect(res.status).toBe(200);
    expect(res.body.iconUrl).toBe('');
    expect(await staticStatus(server.baseUrl, second.body.path)).toBe(404);
    expect((await call('delete', '/v1/admin/payment-gateway/999999/icon')).status).toBe(404);
  });
});
