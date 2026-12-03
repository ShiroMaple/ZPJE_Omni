import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { signSsoToken, verifyOaTicketToken, verifySsoToken } from '../lib/jwt';

process.env.DATABASE_URL ??= 'mysql://test:test@127.0.0.1:3306/omni_test';

import {
  OA_TICKET_COOKIE,
  SESSION_ACTIVE_COOKIE,
  SSO_TOKEN_COOKIE,
  clearSsoAuthCookies,
  filterAuthorizedSsoAppKeys,
  resolveLoginNameFromToken,
  setSsoAuthCookies,
  type AccessControlledApp,
  type CookieOptionsInput,
  type CookieStoreAdapter,
} from '../lib/sso';

const { publicKey: TEST_PUBLIC_PEM, privateKey: TEST_PRIVATE_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

class MockCookieStore implements CookieStoreAdapter {
  public records = new Map<string, { value: string; options?: CookieOptionsInput }>();

  set(name: string, value: string, options?: CookieOptionsInput): void {
    this.records.set(name, { value, options });
  }
}

const SAMPLE_APPS: AccessControlledApp[] = [
  {
    key: 'PublicSsoApp',
    visibleToAll: true,
    ssoEnabled: true,
    rolePermissions: [],
    deptPermissions: [],
  },
  {
    key: 'SsoDisabledApp',
    visibleToAll: true,
    ssoEnabled: false,
    rolePermissions: [],
    deptPermissions: [],
  },
  {
    key: 'RoleSsoApp',
    visibleToAll: false,
    ssoEnabled: true,
    rolePermissions: [{ role: { key: 'operator' } }],
    deptPermissions: [],
  },
  {
    key: 'DeptSsoApp',
    visibleToAll: false,
    ssoEnabled: true,
    rolePermissions: [],
    deptPermissions: [{ departmentId: 'dept-eng' }],
  },
  {
    key: 'SecretSsoApp',
    visibleToAll: false,
    ssoEnabled: true,
    rolePermissions: [{ role: { key: 'leader' } }],
    deptPermissions: [{ departmentId: 'dept-fin' }],
  },
];

test('filterAuthorizedSsoAppKeys enforces ssoEnabled and RBAC boundaries', () => {
  const operatorKeys = filterAuthorizedSsoAppKeys(SAMPLE_APPS, {
    loginName: 'op1',
    isAdmin: false,
    roleKeys: ['operator'],
    deptId: 'dept-eng',
  });
  assert.deepEqual(operatorKeys, ['PublicSsoApp', 'RoleSsoApp', 'DeptSsoApp']);

  const adminKeys = filterAuthorizedSsoAppKeys(SAMPLE_APPS, {
    loginName: 'admin',
    isAdmin: true,
    roleKeys: ['admin'],
    deptId: null,
  });
  assert.deepEqual(adminKeys, ['PublicSsoApp', 'RoleSsoApp', 'DeptSsoApp', 'SecretSsoApp']);
});

test('setSsoAuthCookies isolates OA ticket to Host-Only cookie and clears all cookies', async () => {
  const store = new MockCookieStore();
  await setSsoAuthCookies(
    store,
    {
      loginName: 'zhangsan',
      name: '张三',
      deptId: 'dept-eng',
      deptName: '工程部',
      roles: ['operator'],
      allowedAppKeys: ['PublicSsoApp', 'RoleSsoApp'],
    },
    'omni.izpje.com',
    'SEEYON-TICKET-999',
    { privateKeyPem: TEST_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );

  const tokenCookie = store.records.get(SSO_TOKEN_COOKIE);
  const activeCookie = store.records.get(SESSION_ACTIVE_COOKIE);
  const oaTicketCookie = store.records.get(OA_TICKET_COOKIE);

  assert.ok(tokenCookie);
  assert.equal(tokenCookie.options?.domain, '.izpje.com');
  assert.equal(tokenCookie.options?.httpOnly, true);

  assert.ok(activeCookie);
  assert.equal(activeCookie.options?.domain, '.izpje.com');
  assert.equal(activeCookie.options?.httpOnly, false);

  assert.ok(oaTicketCookie);
  // Host-Only Cookie 绝对不能指定 domain
  assert.equal(oaTicketCookie.options?.domain, undefined);
  assert.equal(oaTicketCookie.options?.httpOnly, true);

  const verifiedSso = await verifySsoToken(tokenCookie.value, {
    publicKeyPem: TEST_PUBLIC_PEM,
    audience: 'RoleSsoApp',
  });
  assert.equal(verifiedSso.loginName, 'zhangsan');

  const verifiedOa = await verifyOaTicketToken(oaTicketCookie.value, {
    publicKeyPem: TEST_PUBLIC_PEM,
  });
  assert.equal(verifiedOa.ticket, 'SEEYON-TICKET-999');

  clearSsoAuthCookies(store, 'omni.izpje.com');
  assert.equal(store.records.get(SSO_TOKEN_COOKIE)?.options?.maxAge, 0);
  assert.equal(store.records.get(SESSION_ACTIVE_COOKIE)?.options?.maxAge, 0);
  assert.equal(store.records.get(OA_TICKET_COOKIE)?.options?.maxAge, 0);
  assert.equal(store.records.get(OA_TICKET_COOKIE)?.options?.domain, undefined);
});

test('resolveLoginNameFromToken returns loginName for valid token and guest for missing or invalid token', async () => {
  const validToken = await signSsoToken(
    {
      loginName: 'gaoft',
      name: '高飞腾',
      deptId: 'dept-it',
      deptName: '信息化部',
      roles: ['admin'],
      allowedAppKeys: ['attendance'],
    },
    { privateKeyPem: TEST_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );

  const verifyWithTestKey = (token: string, opts?: { audience?: string }) =>
    verifySsoToken(token, { publicKeyPem: TEST_PUBLIC_PEM, audience: opts?.audience });

  assert.equal(await resolveLoginNameFromToken(validToken, verifyWithTestKey), 'gaoft');
  assert.equal(await resolveLoginNameFromToken(undefined, verifyWithTestKey), 'guest');
  assert.equal(await resolveLoginNameFromToken('  ', verifyWithTestKey), 'guest');
  assert.equal(await resolveLoginNameFromToken(`${validToken}tampered`, verifyWithTestKey), 'guest');
});
