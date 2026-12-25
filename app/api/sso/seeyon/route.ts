// app/api/sso/seeyon/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { recordSystemLog } from '@/lib/audit';
import {
  SeeyonTicketCoordinator,
  buildLoginTrampolineHtml,
  isValidSeeyonTicket,
  parseSeeyonTicket,
  resolveSafeAppOrigin,
  resolveSsoStage,
} from '@/lib/seeyon-sso';
import { buildSsoClaimsForUser, setSsoAuthCookies } from '@/lib/sso';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store, no-cache, must-revalidate',
  'Referrer-Policy': 'no-referrer',
};

const globalForSeeyon = globalThis as typeof globalThis & {
  __omniSeeyonCoordinator?: SeeyonTicketCoordinator;
};

function logSsoEvent(event: string, ref: string, httpStatus?: number): void {
  console.info('[seeyon]', { event, ref, httpStatus });
}

function getCoordinator(): SeeyonTicketCoordinator {
  if (!globalForSeeyon.__omniSeeyonCoordinator) {
    globalForSeeyon.__omniSeeyonCoordinator = new SeeyonTicketCoordinator({
      oaOrigin: process.env.SEEYON_OA_HOST || 'https://oa.izpje.com',
      onLog: logSsoEvent,
    });
  }
  return globalForSeeyon.__omniSeeyonCoordinator;
}

function handshakeResponse(ok: boolean): NextResponse {
  return new NextResponse(ok ? 'SSOOK' : 'SSOLogoutError', {
    status: 200,
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'text/plain; charset=utf-8',
    },
  });
}

function redirectResponse(path: '/' | '/login-failed', appOrigin: string, status: 302 | 303): NextResponse {
  return NextResponse.redirect(new URL(path, appOrigin), {
    status,
    headers: NO_STORE_HEADERS,
  });
}

async function readTicketFromPost(request: NextRequest): Promise<string | null> {
  const contentType = request.headers.get('content-type') || '';
  try {
    if (contentType.includes('application/json')) {
      const body = (await request.json()) as Record<string, unknown>;
      return typeof body.ticket === 'string' ? body.ticket : null;
    }
    const formData = await request.formData();
    const raw = formData.get('ticket');
    return typeof raw === 'string' ? raw : null;
  } catch (err) {
    console.warn('[seeyon] Failed to parse POST body for ticket:', err);
    return null;
  }
}

export async function GET(request: NextRequest) {
  const query = new URL(request.url).searchParams;
  const explicitStages = query.getAll('stage');
  const stage = resolveSsoStage(query, request.headers);
  const appOrigin = resolveSafeAppOrigin(request.headers);

  if (stage === 'invalid') {
    logSsoEvent('INVALID_STAGE', '-');
    return new NextResponse('Invalid SSO stage parameter.', {
      status: 400,
      headers: { ...NO_STORE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const ticket = parseSeeyonTicket(query);
  if (!ticket) {
    logSsoEvent('INVALID_TICKET', '-');
    if (explicitStages.length === 0) {
      return NextResponse.json(
        { error: 'Missing SSO ticket parameter.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    return stage === 'handshake'
      ? handshakeResponse(false)
      : redirectResponse('/login-failed', appOrigin, 302);
  }

  const coordinator = getCoordinator();
  if (stage === 'handshake') {
    const ok = await coordinator.handshake(ticket);
    return handshakeResponse(ok);
  }

  // GET 仅返回轻量自动提交跳板页，避免云安全扫描器预检提前消耗 OA 一次性票据
  logSsoEvent('LOGIN_TRAMPOLINE', coordinator.ticketRef(ticket));
  return new NextResponse(buildLoginTrampolineHtml(ticket), {
    status: 200,
    headers: {
      ...NO_STORE_HEADERS,
      'Content-Type': 'text/html; charset=utf-8',
      'X-Frame-Options': 'DENY',
    },
  });
}

export async function POST(request: NextRequest) {
  const appOrigin = resolveSafeAppOrigin(request.headers);
  const rawTicket = await readTicketFromPost(request);
  if (!isValidSeeyonTicket(rawTicket)) {
    logSsoEvent('LOGIN_INVALID_TICKET', '-');
    return redirectResponse('/login-failed', appOrigin, 303);
  }

  const coordinator = getCoordinator();
  const ref = coordinator.ticketRef(rawTicket);
  const loginName = await coordinator.consumeForLogin(rawTicket);
  if (!loginName) {
    logSsoEvent('LOGIN_VERIFY_FAILED', ref);
    return redirectResponse('/login-failed', appOrigin, 303);
  }

  try {
    const claims = await buildSsoClaimsForUser(loginName);
    const response = redirectResponse('/', appOrigin, 303);
    await setSsoAuthCookies(response.cookies, claims, new URL(appOrigin).host, rawTicket);
    await recordSystemLog(loginName, 'SSO_LOGIN', '致远 OA 单点登录成功');
    logSsoEvent('LOGIN_OK', ref);
    return response;
  } catch (err) {
    logSsoEvent('LOGIN_FINALIZE_FAILED', ref);
    console.error('[seeyon] Error finalizing RS256 SSO login:', err);
    return redirectResponse('/login-failed', appOrigin, 303);
  }
}
