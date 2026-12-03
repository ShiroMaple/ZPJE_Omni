import { prisma } from './prisma';
import {
  resolveCookieDomain,
  signOaTicketToken,
  signSsoToken,
  verifySsoToken,
  type KeyOptions,
  type SsoClaimsInput,
} from './jwt';

export const SSO_TOKEN_COOKIE = 'token';
export const SESSION_ACTIVE_COOKIE = 'session_active';
export const OA_TICKET_COOKIE = 'omni_oa_ticket';
export const SSO_MAX_AGE_SECONDS = 8 * 60 * 60;

export interface AccessControlContext {
  loginName: string;
  isAdmin: boolean;
  roleKeys: string[];
  deptId: string | null;
}

export interface AccessControlledApp {
  key: string;
  visibleToAll: boolean;
  ssoEnabled?: boolean;
  rolePermissions: Array<{ role: { key: string } }>;
  deptPermissions: Array<{ departmentId: string }>;
}

export interface CookieOptionsInput {
  domain?: string;
  path?: string;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
  maxAge?: number;
  expires?: Date;
}

export interface CookieStoreAdapter {
  set(name: string, value: string, options?: CookieOptionsInput): unknown;
}

/**
 * 判断用户是否拥有指定应用的访问权限，规则与门户首页 RBAC 保持一致。
 */
export function canAccessApp(
  app: AccessControlledApp,
  context: AccessControlContext
): boolean {
  if (context.isAdmin || app.visibleToAll) {
    return true;
  }

  const hasAllowedRole = app.rolePermissions.some((rp) =>
    context.roleKeys.includes(rp.role.key)
  );
  if (hasAllowedRole) {
    return true;
  }

  if (context.deptId) {
    return app.deptPermissions.some((dp) => dp.departmentId === context.deptId);
  }

  return false;
}

/**
 * 过滤出已开启 SSO 且当前用户有权访问的应用 Key 列表（用于 JWT aud 白名单）。
 */
export function filterAuthorizedSsoAppKeys(
  apps: AccessControlledApp[],
  context: AccessControlContext
): string[] {
  const keys = apps
    .filter((app) => Boolean(app.ssoEnabled) && canAccessApp(app, context))
    .map((app) => app.key)
    .filter((key): key is string => Boolean(key));

  return Array.from(new Set(keys));
}

export async function resolveLoginNameFromToken(
  token: string | undefined,
  verifyFn: typeof verifySsoToken = verifySsoToken
): Promise<string> {
  if (!token || !token.trim()) {
    return 'guest';
  }
  try {
    const payload = await verifyFn(token, { audience: 'omni' });
    return payload.loginName;
  } catch (err) {
    console.debug('Failed to verify SSO token cookie, falling back to guest.', err);
    return 'guest';
  }
}

export function isPrivilegeAdmin(loginName: string, adminType?: string | null): boolean {
  if (loginName === 'admin' || loginName === 'OmniRest') {
    return true;
  }
  if (process.env.NODE_ENV !== 'production' && loginName === 'zadmin') {
    return true;
  }
  return (
    adminType === 'SYS_ADMIN' ||
    adminType === 'OPS_ADMIN' ||
    adminType === 'DEPT_ADMIN'
  );
}

/**
 * 从数据库读取用户信息及角色，聚合用于签发 RS256 SSO JWT 的完整声明。
 */
export async function buildUserAccessContext(loginName: string): Promise<{
  context: AccessControlContext;
  name: string;
  deptName: string | null;
}> {
  if (!loginName || loginName === 'guest') {
    return {
      context: { loginName: 'guest', isAdmin: false, roleKeys: [], deptId: null },
      name: 'guest',
      deptName: null,
    };
  }

  const member = await prisma.member.findUnique({
    where: { loginName },
    include: {
      department: { select: { id: true, name: true } },
      roles: { include: { role: { select: { key: true } } } },
    },
  });

  const isAdmin = isPrivilegeAdmin(loginName, member?.adminType);
  const roleKeys = member ? member.roles.map((r) => r.role.key) : [];
  const uniqueRoles = Array.from(new Set(isAdmin ? [...roleKeys, 'admin'] : roleKeys));

  return {
    context: {
      loginName,
      isAdmin,
      roleKeys: uniqueRoles,
      deptId: member?.department?.id ?? null,
    },
    name: member?.name ?? loginName,
    deptName: member?.department?.name ?? null,
  };
}

export async function buildSsoClaimsForUser(loginName: string): Promise<SsoClaimsInput> {
  const [{ context, name, deptName }, ssoApps] = await Promise.all([
    buildUserAccessContext(loginName),
    prisma.app.findMany({
      where: { ssoEnabled: true },
      select: {
        key: true,
        visibleToAll: true,
        ssoEnabled: true,
        rolePermissions: { select: { role: { select: { key: true } } } },
        deptPermissions: { select: { departmentId: true } },
      },
    }),
  ]);

  return {
    loginName: context.loginName,
    name,
    deptId: context.deptId,
    deptName,
    roles: context.roleKeys,
    allowedAppKeys: filterAuthorizedSsoAppKeys(ssoApps, context),
  };
}

/**
 * 写入根域共享 SSO Cookie（token / session_active），并在登录握手时隔离写入 Host-Only OA Ticket Cookie。
 */
export async function setSsoAuthCookies(
  cookieStore: CookieStoreAdapter,
  claims: SsoClaimsInput,
  host: string | null | undefined,
  oaTicket?: string,
  keyOptions?: KeyOptions
): Promise<void> {
  const cookieDomain = resolveCookieDomain(host);
  const isProd = process.env.NODE_ENV === 'production';
  const token = await signSsoToken(claims, keyOptions);

  cookieStore.set(SSO_TOKEN_COOKIE, token, {
    domain: cookieDomain,
    path: '/',
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
    maxAge: SSO_MAX_AGE_SECONDS,
  });

  cookieStore.set(SESSION_ACTIVE_COOKIE, 'true', {
    domain: cookieDomain,
    path: '/',
    httpOnly: false,
    secure: isProd,
    sameSite: 'lax',
    maxAge: SSO_MAX_AGE_SECONDS,
  });

  if (oaTicket && oaTicket.trim()) {
    const ticketToken = await signOaTicketToken(claims.loginName, oaTicket, keyOptions);
    // 不传 domain，确保浏览器按 Host-Only Cookie 存储，仅发送回门户自身域名
    cookieStore.set(OA_TICKET_COOKIE, ticketToken, {
      path: '/',
      httpOnly: true,
      secure: isProd,
      sameSite: 'lax',
      maxAge: SSO_MAX_AGE_SECONDS,
    });
  }
}

/**
 * 清理根域共享 SSO Cookie 及门户 Host-Only OA Ticket Cookie。
 */
export function clearSsoAuthCookies(
  cookieStore: CookieStoreAdapter,
  host: string | null | undefined
): void {
  const cookieDomain = resolveCookieDomain(host);
  const isProd = process.env.NODE_ENV === 'production';
  const expiredAt = new Date(0);

  cookieStore.set(SSO_TOKEN_COOKIE, '', {
    domain: cookieDomain,
    path: '/',
    maxAge: 0,
    expires: expiredAt,
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
  });

  cookieStore.set(SESSION_ACTIVE_COOKIE, '', {
    domain: cookieDomain,
    path: '/',
    maxAge: 0,
    expires: expiredAt,
    httpOnly: false,
    secure: isProd,
    sameSite: 'lax',
  });

  cookieStore.set(OA_TICKET_COOKIE, '', {
    path: '/',
    maxAge: 0,
    expires: expiredAt,
    httpOnly: true,
    secure: isProd,
    sameSite: 'lax',
  });
}
