import { NextRequest, NextResponse } from 'next/server';
import { cookies } from 'next/headers';
import { recordSystemLog } from '@/lib/audit';
import { verifyOaTicketToken, verifySsoToken } from '@/lib/jwt';
import {
  clearSsoAuthCookies,
  OA_TICKET_COOKIE,
  SSO_TOKEN_COOKIE,
} from '@/lib/sso';

export async function POST(request: NextRequest) {
  const cookieStore = await cookies();
  const oaTicketToken = cookieStore.get(OA_TICKET_COOKIE)?.value;
  const ssoToken = cookieStore.get(SSO_TOKEN_COOKIE)?.value;

  let ticket: string | null = null;
  let loginName: string | null = null;

  if (oaTicketToken) {
    try {
      const payload = await verifyOaTicketToken(oaTicketToken);
      ticket = payload.ticket;
      loginName = payload.loginName;
    } catch (err) {
      console.error('Error verifying Host-Only OA ticket cookie during logout:', err);
    }
  }

  if (!loginName && ssoToken) {
    try {
      const payload = await verifySsoToken(ssoToken, { audience: 'omni' });
      loginName = payload.loginName;
    } catch (err) {
      console.error('Error verifying RS256 SSO token during logout:', err);
    }
  }

  if (loginName) {
    console.info(`Logout triggered for user: ${loginName}, hasTicket: ${Boolean(ticket)}`);
    await recordSystemLog(loginName, 'LOGOUT', '用户退出登录并清理会话');
  }

  const host = request.headers.get('x-forwarded-host') || request.headers.get('host');
  const response = NextResponse.json({ success: true });
  clearSsoAuthCookies(response.cookies, host);

  if (ticket) {
    const seeyonHost = process.env.SEEYON_OA_HOST || 'https://oa.izpje.com';
    const logoutNotifyUrl = `${seeyonHost}/seeyon/thirdparty.do?method=logoutNotify&ticket=${ticket}`;

    try {
      console.info('Notifying Seeyon OA logout...');
      fetch(logoutNotifyUrl, {
        method: 'GET',
        cache: 'no-store',
      }).catch((err) => {
        console.error('Asynchronous error notifying Seeyon OA logout:', err);
      });
    } catch (err) {
      console.error('Error initiating Seeyon OA logout notify:', err);
    }
  }

  return response;
}
