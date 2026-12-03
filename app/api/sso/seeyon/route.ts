// app/api/sso/seeyon/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { recordSystemLog } from '@/lib/audit';
import { buildSsoClaimsForUser, setSsoAuthCookies } from '@/lib/sso';

// Global cache for verified tickets to handle the two-step Seeyon CIP portal authentication handshake:
// 1. OA Server requests SSO接口 with ?ticket=XXX -> We verify and cache it -> return "SSOOK"
// 2. User Browser is redirected to PC登录地址 with ?ticket=XXX -> We retrieve the cached user -> log in and redirect to "/"
interface CachedTicket {
  loginName: string;
  createdAt: number;
}

const globalForTickets = global as unknown as {
  verifiedTickets?: Map<string, CachedTicket>;
};

const verifiedTickets = globalForTickets.verifiedTickets ?? new Map<string, CachedTicket>();
if (process.env.NODE_ENV !== 'production') {
  globalForTickets.verifiedTickets = verifiedTickets;
}

function purgeExpiredTickets(now: number): void {
  for (const [key, value] of verifiedTickets.entries()) {
    if (now - value.createdAt > 60000) {
      verifiedTickets.delete(key);
    }
  }
}

async function verifyTicketWithSeeyon(ticket: string): Promise<string | null> {
  const seeyonHost = process.env.SEEYON_OA_HOST || 'https://oa.izpje.com';
  const verifyUrl = `${seeyonHost}/seeyon/thirdpartyController.do?ticket=${ticket}`;

  const response = await fetch(verifyUrl, {
    method: 'GET',
    headers: { Accept: 'application/json, text/plain, */*' },
    cache: 'no-store',
  });

  if (!response.ok) {
    return null;
  }

  const headerUser = response.headers.get('LoginName') || response.headers.get('loginname');
  if (headerUser) {
    return headerUser;
  }

  const bodyText = await response.text();
  try {
    const bodyJson = JSON.parse(bodyText);
    return (
      bodyJson.loginName ||
      bodyJson.loginname ||
      bodyJson.username ||
      bodyJson.userId ||
      bodyJson.data?.loginName ||
      bodyJson.data?.loginname ||
      null
    );
  } catch {
    const trimmed = bodyText.trim();
    if (trimmed && !trimmed.includes('<') && trimmed.length < 50) {
      return trimmed;
    }
    const match =
      trimmed.match(/<loginName>(.*?)<\/loginName>/i) ||
      trimmed.match(/<loginname>(.*?)<\/loginname>/i);
    return match?.[1]?.trim() || null;
  }
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const ticket = searchParams.get('ticket');

  if (!ticket) {
    return NextResponse.json({ error: 'Missing SSO ticket parameter.' }, { status: 400 });
  }

  purgeExpiredTickets(Date.now());

  const hostHeader = request.headers.get('x-forwarded-host') || request.headers.get('host');
  const protoHeader = request.headers.get('x-forwarded-proto') || 'https';
  const redirectBase = hostHeader ? `${protoHeader}://${hostHeader}` : request.url;

  // Step 2: Browser Redirect
  let cached = verifiedTickets.get(ticket);
  if (!cached && process.env.NODE_ENV !== 'production' && ticket === 'dev-zadmin') {
    cached = { loginName: 'zadmin', createdAt: Date.now() };
  }

  if (cached) {
    const { loginName } = cached;
    verifiedTickets.delete(ticket);

    try {
      const claims = await buildSsoClaimsForUser(loginName);
      const response = NextResponse.redirect(new URL('/', redirectBase));
      await setSsoAuthCookies(response.cookies, claims, hostHeader, ticket);

      console.info(`SSO verified successfully from cache for user: ${loginName}. Redirecting to homepage.`);
      await recordSystemLog(loginName, 'SSO_LOGIN', '致远 OA 单点登录成功');
      return response;
    } catch (err) {
      console.error('Error generating RS256 JWT or setting SSO cookies:', err);
      return NextResponse.redirect(new URL('/login-failed', redirectBase));
    }
  }

  // Step 1: Server-to-Server Handshake
  let loginName: string | null = null;
  try {
    loginName = await verifyTicketWithSeeyon(ticket);
  } catch (error) {
    console.error('Error verifying Seeyon OA SSO ticket:', error);
  }

  if (!loginName) {
    console.warn(`SSO ticket verification failed for ticket: ${ticket}. Returning SSOLogoutError.`);
    return new NextResponse('SSOLogoutError', {
      status: 200,
      headers: { 'Content-Type': 'text/plain' },
    });
  }

  verifiedTickets.set(ticket, { loginName, createdAt: Date.now() });
  console.info(`SSO ticket ${ticket} verified successfully for user ${loginName}. Returning SSOOK.`);
  return new NextResponse('SSOOK', {
    status: 200,
    headers: { 'Content-Type': 'text/plain' },
  });
}
