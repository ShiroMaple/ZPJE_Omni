// docs/child-app-middleware-template.ts
/**
 * OMNI RS256 SSO Integration Template for Child Applications
 * Compatible with Next.js 12-15 (Middleware convention) and Next.js 16+ (Proxy convention)
 *
 * 使用步骤：
 * 1. 根据 Next.js 版本放置文件：
 *    - Next.js 12 - 15: 保存为项目根目录 `middleware.ts`
 *    - Next.js 16+: 保存为项目根目录 `proxy.ts`
 * 2. 安装依赖：`pnpm add jose` 或 `npm install jose`
 * 3. 配置环境变量：
 *    - `OMNI_APP_KEY`: 本应用在 Omni 管理后台注册的唯一标识（Key），用于校验 JWT `aud` 白名单
 *    - `OMNI_PORTAL_URL`: Omni 门户地址（默认 https://omni.izpje.com）
 *    - `OMNI_JWT_PUBLIC_KEY`（可选）: 若内网无法访问 JWKS，可直接配置静态 SPKI PEM 公钥离线验签
 */

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { createRemoteJWKSet, importSPKI, jwtVerify, type JWTPayload } from 'jose';

let cachedRemoteJwks: ReturnType<typeof createRemoteJWKSet> | null = null;
let cachedStaticKey: Awaited<ReturnType<typeof importSPKI>> | null = null;
let cachedStaticPem = '';

function normalizePublicPem(raw: string): string {
  return raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\r\\n|\\n/g, '\n');
}

async function verifyTokenWithOmniPublicKey(
  token: string,
  portalUrl: string,
  appKey: string
): Promise<JWTPayload> {
  const staticPemRaw = process.env.OMNI_JWT_PUBLIC_KEY;
  if (staticPemRaw && staticPemRaw.trim()) {
    const normalized = normalizePublicPem(staticPemRaw);
    if (!cachedStaticKey || cachedStaticPem !== normalized) {
      cachedStaticKey = await importSPKI(normalized, 'RS256');
      cachedStaticPem = normalized;
    }
    const { payload } = await jwtVerify(token, cachedStaticKey, {
      algorithms: ['RS256'],
      issuer: 'omni',
      audience: appKey,
    });
    return payload;
  }

  if (!cachedRemoteJwks) {
    cachedRemoteJwks = createRemoteJWKSet(new URL('/.well-known/jwks.json', portalUrl));
  }

  const { payload } = await jwtVerify(token, cachedRemoteJwks, {
    algorithms: ['RS256'],
    issuer: 'omni',
    audience: appKey,
  });
  return payload;
}

async function verifyAndHandleRequest(request: NextRequest) {
  const tokenCookie = request.cookies.get('token');
  const portalUrl = process.env.OMNI_PORTAL_URL || 'https://omni.izpje.com';
  const appKey = process.env.OMNI_APP_KEY;

  if (!appKey) {
    console.error('OMNI_APP_KEY is required to verify SSO audience.');
    return NextResponse.json({ error: 'Child app SSO misconfigured.' }, { status: 500 });
  }

  if (!tokenCookie?.value) {
    console.warn('SSO token cookie not found. Redirecting to Omni portal for login.');
    return NextResponse.redirect(new URL(portalUrl, request.url));
  }

  try {
    const payload = await verifyTokenWithOmniPublicKey(tokenCookie.value, portalUrl, appKey);

    if (typeof payload.loginName !== 'string' || !payload.loginName.trim()) {
      throw new Error('Invalid JWT payload: missing loginName.');
    }

    const userName = typeof payload.name === 'string' ? payload.name : payload.loginName;
    const deptId = typeof payload.deptId === 'string' ? payload.deptId : '';
    const deptName = typeof payload.deptName === 'string' ? payload.deptName : '';
    const roles = Array.isArray(payload.roles) ? payload.roles.join(',') : '';

    // 注入上游请求头供服务端组件/Route Handler 读取（中文属性需 encodeURIComponent）
    const requestHeaders = new Headers(request.headers);
    requestHeaders.set('x-user-id', payload.loginName);
    requestHeaders.set('x-user-name', encodeURIComponent(userName));
    requestHeaders.set('x-user-dept-id', deptId);
    requestHeaders.set('x-user-dept-name', encodeURIComponent(deptName));
    requestHeaders.set('x-user-roles', roles);

    return NextResponse.next({
      request: {
        headers: requestHeaders,
      },
    });
  } catch (err) {
    console.warn('RS256 SSO JWT verification failed in child app:', err);
    return NextResponse.redirect(new URL(portalUrl, request.url));
  }
}

// Next.js 16+ Proxy convention
export async function proxy(request: NextRequest) {
  return verifyAndHandleRequest(request);
}

// Next.js 12-15 Middleware convention
export async function middleware(request: NextRequest) {
  return verifyAndHandleRequest(request);
}

export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|public|.*\\..*$).*)',
  ],
};
