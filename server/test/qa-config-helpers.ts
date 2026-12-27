/**
 * Shared fixtures for the qa-config*.e2e-spec.ts suites (storefront
 * configuration QA): one admin per role plus a registered customer, and a
 * tiny multipart upload helper the harness `api()` wrapper does not cover.
 */
import bcrypt from 'bcrypt';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { AdminUser } from '../src/database/entities';
import { AdminUserRoleEnum } from '../src/database/enums/user-type.enum';
import { adminLogin, api } from './helpers/e2e-harness';

export const QA_PASSWORD = 'Admin@12345';

export interface RoleTokens {
  superAdmin: string;
  admin: string;
  editor: string;
  customer: string;
}

/** One AdminUser per role, all sharing QA_PASSWORD. */
export async function seedAdmins(ds: DataSource) {
  const passwordHash = await bcrypt.hash(QA_PASSWORD, 10);
  const repo = ds.getRepository(AdminUser);
  const rows: Array<[string, AdminUserRoleEnum]> = [
    ['super@qa.test', AdminUserRoleEnum.SUPER_ADMIN],
    ['admin@qa.test', AdminUserRoleEnum.ADMIN],
    ['editor@qa.test', AdminUserRoleEnum.EDITOR],
  ];
  for (const [email, role] of rows) {
    await repo.save(
      repo.create({ name: `QA ${role}`, email, passwordHash, role }),
    );
  }
}

/** Log every seeded admin in and register a fresh customer. */
export async function loginAll(
  baseUrl: string,
  phone: string,
): Promise<RoleTokens> {
  const superAdmin = await adminLogin(baseUrl, 'super@qa.test', QA_PASSWORD);
  const admin = await adminLogin(baseUrl, 'admin@qa.test', QA_PASSWORD);
  const editor = await adminLogin(baseUrl, 'editor@qa.test', QA_PASSWORD);
  const reg = await api(baseUrl, 'post', '/v1/user/auth/register', null, {
    name: 'QA Customer',
    email: `${phone}@qa.test`,
    phone,
    password: 'Secret@123',
  });
  if (reg.status !== 201) {
    throw new Error(`register failed ${reg.status} ${JSON.stringify(reg.body)}`);
  }
  return { superAdmin, admin, editor, customer: reg.body.accessToken };
}

/** Multipart upload of a tiny PNG to a feature upload endpoint. */
export async function uploadPng(
  baseUrl: string,
  path: string,
  token: string,
  name = 'qa.png',
) {
  // 1x1 transparent PNG.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
  );
  const res = await request(baseUrl)
    .post(path)
    .set('Authorization', `Bearer ${token}`)
    .attach('file', png, { filename: name, contentType: 'image/png' });
  return { status: res.status, body: res.body };
}

/** Status of a GET against the static upload root (local driver). */
export async function staticStatus(baseUrl: string, filePath: string) {
  const res = await request(baseUrl).get(`/${filePath.replace(/^\/+/, '')}`);
  return res.status;
}

/**
 * Assert every admin route rejects anonymous (401) and customer (403) calls.
 * `routes` are [method, path, body?].
 */
export async function expectAdminOnly(
  baseUrl: string,
  customerToken: string,
  routes: Array<[
    'get' | 'post' | 'patch' | 'delete',
    string,
    Record<string, unknown>?,
  ]>,
) {
  const failures: string[] = [];
  for (const [method, path, body] of routes) {
    const anon = await api(baseUrl, method, path, null, body);
    if (anon.status !== 401) failures.push(`anon ${method} ${path} -> ${anon.status}`);
    const cust = await api(baseUrl, method, path, customerToken, body);
    if (cust.status !== 403) failures.push(`customer ${method} ${path} -> ${cust.status}`);
  }
  return failures;
}
