import {
  SignJWT,
  calculateJwkThumbprint,
  exportJWK,
  importPKCS8,
  importSPKI,
  jwtVerify,
  type JWK,
} from 'jose';

export class JwtConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JwtConfigError';
  }
}

export interface SsoClaimsInput {
  loginName: string;
  name: string;
  deptId: string | null;
  deptName: string | null;
  roles: string[];
  allowedAppKeys: string[];
}

export interface SsoTokenPayload {
  sub: string;
  loginName: string;
  name: string;
  deptId: string | null;
  deptName: string | null;
  roles: string[];
  aud: string[];
  iss?: string;
  iat?: number;
  exp?: number;
}

export interface OaTicketPayload {
  sub: string;
  loginName: string;
  ticket: string;
}

export interface KeyOptions {
  privateKeyPem?: string;
  publicKeyPem?: string;
}

export interface VerifyOptions {
  publicKeyPem?: string;
  audience?: string;
}

const ISSUER = 'omni';
const OA_TICKET_AUDIENCE = 'omni-slo';
const TOKEN_EXPIRATION = '8h';
const jwkCache = new Map<string, JWK>();

function decodeBase64Utf8(input: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(input, 'base64').toString('utf8');
  }
  return atob(input);
}

/**
 * 规范化 PEM 字符串：支持多行 PEM、含字面 \n 的单行 PEM 以及 Base64 编码的 PEM。
 */
export function normalizePem(raw: string, expectedLabel: 'PRIVATE KEY' | 'PUBLIC KEY'): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new JwtConfigError(`Missing ${expectedLabel} PEM configuration.`);
  }

  let candidate = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\r\\n|\\n/g, '\n');
  if (!candidate.includes(`-----BEGIN ${expectedLabel}-----`)) {
    try {
      const decoded = decodeBase64Utf8(candidate.replace(/\s+/g, ''));
      if (decoded.includes(`-----BEGIN ${expectedLabel}-----`)) {
        candidate = decoded.trim();
      }
    } catch {
      throw new JwtConfigError(`Invalid ${expectedLabel} PEM format.`);
    }
  }

  const beginMarker = `-----BEGIN ${expectedLabel}-----`;
  const endMarker = `-----END ${expectedLabel}-----`;
  if (!candidate.includes(beginMarker) || !candidate.includes(endMarker)) {
    throw new JwtConfigError(`Invalid ${expectedLabel} PEM: missing expected header or footer.`);
  }
  return candidate.replace(/\r\n/g, '\n').trim();
}

function getRequiredPublicKeyPem(publicKeyPem?: string): string {
  const raw = publicKeyPem ?? process.env.JWT_PUBLIC_KEY ?? '';
  return normalizePem(raw, 'PUBLIC KEY');
}

function getRequiredPrivateKeyPem(privateKeyPem?: string): string {
  const raw = privateKeyPem ?? process.env.JWT_PRIVATE_KEY ?? '';
  return normalizePem(raw, 'PRIVATE KEY');
}

/**
 * 基于 SPKI 公钥导出标准 JWK，并附带 RFC 7638 SHA-256 thumbprint 作为 kid。
 */
export async function getPublicJwk(publicKeyPem?: string): Promise<JWK> {
  const normalizedPem = getRequiredPublicKeyPem(publicKeyPem);
  const cached = jwkCache.get(normalizedPem);
  if (cached) {
    return cached;
  }

  const cryptoKey = await importSPKI(normalizedPem, 'RS256');
  const rawJwk = await exportJWK(cryptoKey);
  const kid = await calculateJwkThumbprint(rawJwk, 'sha256');
  const jwk: JWK = { ...rawJwk, kid, use: 'sig', alg: 'RS256' };
  jwkCache.set(normalizedPem, jwk);
  return jwk;
}

/**
 * 返回符合 RFC 7517 的 JWKS 公钥集合对象。
 */
export async function getJwks(publicKeyPem?: string): Promise<{ keys: JWK[] }> {
  const jwk = await getPublicJwk(publicKeyPem);
  return { keys: [jwk] };
}

/**
 * 使用 RS256 私钥签发同域共享 SSO JWT。
 */
export async function signSsoToken(claims: SsoClaimsInput, options?: KeyOptions): Promise<string> {
  if (!claims.loginName || !claims.loginName.trim()) {
    throw new JwtConfigError('loginName is required to sign SSO token.');
  }

  const privateKey = await importPKCS8(getRequiredPrivateKeyPem(options?.privateKeyPem), 'RS256');
  const publicJwk = await getPublicJwk(options?.publicKeyPem);
  const uniqueAudience = Array.from(new Set(['omni', ...claims.allowedAppKeys.filter(Boolean)]));

  return new SignJWT({
    loginName: claims.loginName,
    name: claims.name,
    deptId: claims.deptId,
    deptName: claims.deptName,
    roles: claims.roles,
  })
    .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid })
    .setSubject(claims.loginName)
    .setIssuer(ISSUER)
    .setAudience(uniqueAudience)
    .setIssuedAt()
    .setExpirationTime(TOKEN_EXPIRATION)
    .sign(privateKey);
}

/**
 * 使用 RS256 公钥验证同域共享 SSO JWT。
 */
export async function verifySsoToken(token: string, options?: VerifyOptions): Promise<SsoTokenPayload> {
  if (!token || !token.trim()) {
    throw new JwtConfigError('SSO token is empty.');
  }

  const publicKey = await importSPKI(getRequiredPublicKeyPem(options?.publicKeyPem), 'RS256');
  const { payload } = await jwtVerify(token, publicKey, {
    algorithms: ['RS256'],
    issuer: ISSUER,
    audience: options?.audience,
  });

  if (typeof payload.loginName !== 'string' || !payload.loginName.trim()) {
    throw new Error('Invalid SSO token payload: missing loginName.');
  }

  const audList = Array.isArray(payload.aud)
    ? payload.aud.filter((item): item is string => typeof item === 'string')
    : typeof payload.aud === 'string'
      ? [payload.aud]
      : [];

  return {
    sub: typeof payload.sub === 'string' ? payload.sub : payload.loginName,
    loginName: payload.loginName,
    name: typeof payload.name === 'string' ? payload.name : payload.loginName,
    deptId: typeof payload.deptId === 'string' ? payload.deptId : null,
    deptName: typeof payload.deptName === 'string' ? payload.deptName : null,
    roles: Array.isArray(payload.roles)
      ? payload.roles.filter((role): role is string => typeof role === 'string')
      : [],
    aud: audList,
    iss: payload.iss,
    iat: payload.iat,
    exp: payload.exp,
  };
}

/**
 * 使用 RS256 私钥签发仅限门户 Host-Only Cookie 使用的致远 OA Ticket 凭据。
 */
export async function signOaTicketToken(
  loginName: string,
  ticket: string,
  options?: KeyOptions
): Promise<string> {
  if (!loginName.trim() || !ticket.trim()) {
    throw new JwtConfigError('loginName and ticket are required to sign OA ticket token.');
  }

  const privateKey = await importPKCS8(getRequiredPrivateKeyPem(options?.privateKeyPem), 'RS256');
  const publicJwk = await getPublicJwk(options?.publicKeyPem);

  return new SignJWT({ loginName, ticket })
    .setProtectedHeader({ alg: 'RS256', kid: publicJwk.kid })
    .setSubject(loginName)
    .setIssuer(ISSUER)
    .setAudience(OA_TICKET_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(TOKEN_EXPIRATION)
    .sign(privateKey);
}

/**
 * 验证 Host-Only OA Ticket Cookie，并校验其与业务 SSO Token 严格隔离。
 */
export async function verifyOaTicketToken(token: string, options?: KeyOptions): Promise<OaTicketPayload> {
  if (!token || !token.trim()) {
    throw new JwtConfigError('OA ticket token is empty.');
  }

  const publicKey = await importSPKI(getRequiredPublicKeyPem(options?.publicKeyPem), 'RS256');
  const { payload } = await jwtVerify(token, publicKey, {
    algorithms: ['RS256'],
    issuer: ISSUER,
    audience: OA_TICKET_AUDIENCE,
  });

  if (typeof payload.loginName !== 'string' || typeof payload.ticket !== 'string') {
    throw new Error('Invalid OA ticket token payload.');
  }

  return {
    sub: typeof payload.sub === 'string' ? payload.sub : payload.loginName,
    loginName: payload.loginName,
    ticket: payload.ticket,
  };
}

/**
 * 根据请求 Host 解析 Cookie Domain；localhost 或纯 IPv4 访问时不设置 Domain。
 */
export function resolveCookieDomain(
  host: string | null | undefined,
  configuredDomain?: string
): string | undefined {
  if (!host || !host.trim()) {
    return undefined;
  }

  const normalizedHost = host.trim().toLowerCase();
  const hostname = normalizedHost.split(':')[0];
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname)
  ) {
    return undefined;
  }

  return configuredDomain || process.env.COOKIE_DOMAIN || '.izpje.com';
}

/**
 * 校验跳转目标 URL 协议安全性，防止 javascript:/data: 等开放重定向注入。
 */
export function validateLaunchUrl(rawUrl: string): string {
  if (!rawUrl || !rawUrl.trim()) {
    throw new Error('Target URL is empty.');
  }
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported redirect protocol: ${parsed.protocol}`);
  }
  return parsed.toString();
}
