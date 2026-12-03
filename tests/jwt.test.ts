import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { SignJWT, decodeProtectedHeader } from 'jose';
import {
  JwtConfigError,
  getJwks,
  normalizePem,
  resolveCookieDomain,
  signOaTicketToken,
  signSsoToken,
  validateLaunchUrl,
  verifyOaTicketToken,
  verifySsoToken,
} from '../lib/jwt';

const { publicKey: TEST_PUBLIC_PEM, privateKey: TEST_PRIVATE_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

const { privateKey: OTHER_PRIVATE_PEM } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

test('normalizePem supports multiline, escaped newline, base64, and rejects invalid input', () => {
  const escaped = `"${TEST_PUBLIC_PEM.replace(/\r?\n/g, '\\n')}"`;
  const base64 = Buffer.from(TEST_PUBLIC_PEM, 'utf8').toString('base64');

  assert.equal(normalizePem(TEST_PUBLIC_PEM, 'PUBLIC KEY'), TEST_PUBLIC_PEM.trim());
  assert.equal(normalizePem(escaped, 'PUBLIC KEY'), TEST_PUBLIC_PEM.trim());
  assert.equal(normalizePem(base64, 'PUBLIC KEY'), TEST_PUBLIC_PEM.trim());

  assert.throws(() => normalizePem('', 'PUBLIC KEY'), JwtConfigError);
  assert.throws(() => normalizePem('not-a-pem', 'PRIVATE KEY'), JwtConfigError);
  assert.throws(() => normalizePem(TEST_PUBLIC_PEM, 'PRIVATE KEY'), JwtConfigError);
});

test('signSsoToken and verifySsoToken enforce RS256, claims, kid, and aud whitelist', async () => {
  const token = await signSsoToken(
    {
      loginName: 'zhangsan',
      name: '张三',
      deptId: 'dept-01',
      deptName: '数字化建设部',
      roles: ['operator', 'leader'],
      allowedAppKeys: ['CarbonPlatform', 'DocEx', 'CarbonPlatform'],
    },
    { privateKeyPem: TEST_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );

  const jwks = await getJwks(TEST_PUBLIC_PEM);
  assert.equal(jwks.keys.length, 1);
  assert.equal(jwks.keys[0].alg, 'RS256');
  assert.equal(jwks.keys[0].use, 'sig');

  const header = decodeProtectedHeader(token);
  assert.equal(header.alg, 'RS256');
  assert.equal(header.kid, jwks.keys[0].kid);

  const verifiedForApp = await verifySsoToken(token, {
    publicKeyPem: TEST_PUBLIC_PEM,
    audience: 'CarbonPlatform',
  });
  assert.equal(verifiedForApp.loginName, 'zhangsan');
  assert.equal(verifiedForApp.name, '张三');
  assert.equal(verifiedForApp.deptId, 'dept-01');
  assert.equal(verifiedForApp.deptName, '数字化建设部');
  assert.deepEqual(verifiedForApp.roles, ['operator', 'leader']);
  assert.deepEqual(verifiedForApp.aud, ['omni', 'CarbonPlatform', 'DocEx']);

  await assert.rejects(
    verifySsoToken(token, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'UnauthorizedApp' })
  );
});

test('verifySsoToken rejects tampered signatures, expired tokens, and HS256 downgrade', async () => {
  const validToken = await signSsoToken(
    {
      loginName: 'lisi',
      name: '李四',
      deptId: null,
      deptName: null,
      roles: [],
      allowedAppKeys: [],
    },
    { privateKeyPem: TEST_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );

  const parts = validToken.split('.');
  const tamperedToken = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -2)}AA`;
  await assert.rejects(
    verifySsoToken(tamperedToken, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'omni' })
  );

  const wrongKeyToken = await signSsoToken(
    {
      loginName: 'lisi',
      name: '李四',
      deptId: null,
      deptName: null,
      roles: [],
      allowedAppKeys: [],
    },
    { privateKeyPem: OTHER_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );
  await assert.rejects(
    verifySsoToken(wrongKeyToken, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'omni' })
  );

  const { importPKCS8 } = await import('jose');
  const pk = await importPKCS8(TEST_PRIVATE_PEM, 'RS256');
  const expiredToken = await new SignJWT({ loginName: 'lisi' })
    .setProtectedHeader({ alg: 'RS256' })
    .setIssuer('omni')
    .setAudience('omni')
    .setIssuedAt(Math.floor(Date.now() / 1000) - 7200)
    .setExpirationTime(Math.floor(Date.now() / 1000) - 3600)
    .sign(pk);
  await assert.rejects(
    verifySsoToken(expiredToken, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'omni' })
  );

  const hs256Token = await new SignJWT({ loginName: 'lisi' })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer('omni')
    .setAudience('omni')
    .setExpirationTime('1h')
    .sign(new TextEncoder().encode(TEST_PUBLIC_PEM));
  await assert.rejects(
    verifySsoToken(hs256Token, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'omni' })
  );
});

test('OA ticket JWT and business SSO JWT are strictly isolated by audience', async () => {
  const oaToken = await signOaTicketToken('wangwu', 'OA-TICKET-123456', {
    privateKeyPem: TEST_PRIVATE_PEM,
    publicKeyPem: TEST_PUBLIC_PEM,
  });

  const verifiedOa = await verifyOaTicketToken(oaToken, { publicKeyPem: TEST_PUBLIC_PEM });
  assert.equal(verifiedOa.loginName, 'wangwu');
  assert.equal(verifiedOa.ticket, 'OA-TICKET-123456');

  // OA ticket token cannot be used as business SSO token
  await assert.rejects(
    verifySsoToken(oaToken, { publicKeyPem: TEST_PUBLIC_PEM, audience: 'omni' })
  );

  // Business SSO token cannot be used as OA ticket token
  const ssoToken = await signSsoToken(
    {
      loginName: 'wangwu',
      name: '王五',
      deptId: null,
      deptName: null,
      roles: [],
      allowedAppKeys: ['CarbonPlatform'],
    },
    { privateKeyPem: TEST_PRIVATE_PEM, publicKeyPem: TEST_PUBLIC_PEM }
  );
  await assert.rejects(verifyOaTicketToken(ssoToken, { publicKeyPem: TEST_PUBLIC_PEM }));
});

test('resolveCookieDomain and validateLaunchUrl enforce host and protocol safety', () => {
  assert.equal(resolveCookieDomain('omni.izpje.com', '.izpje.com'), '.izpje.com');
  assert.equal(resolveCookieDomain('localhost:3000', '.izpje.com'), undefined);
  assert.equal(resolveCookieDomain('127.0.0.1:3000', '.izpje.com'), undefined);
  assert.equal(resolveCookieDomain('192.168.103.191:3000', '.izpje.com'), undefined);
  assert.equal(resolveCookieDomain('', '.izpje.com'), undefined);

  assert.equal(validateLaunchUrl('https://carbon.izpje.com/home'), 'https://carbon.izpje.com/home');
  assert.equal(validateLaunchUrl('http://localhost:4000'), 'http://localhost:4000/');
  assert.throws(() => validateLaunchUrl('javascript:alert(1)'));
  assert.throws(() => validateLaunchUrl(''));
});
