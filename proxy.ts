// proxy.ts
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { verifySsoToken } from '@/lib/jwt';

export async function proxy(request: NextRequest) {
  const tokenCookie = request.cookies.get('token');
  let loginName = 'guest';

  // Attempt to verify the RS256 SSO JWT if present
  if (tokenCookie?.value) {
    try {
      const payload = await verifySsoToken(tokenCookie.value, { audience: 'omni' });
      loginName = payload.loginName;
    } catch (err) {
      // In case of expired/invalid tokens or missing key config, user remains a guest.
      console.debug('RS256 token verification failed, defaulting user to guest.', err);
    }
  }

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-user-id', loginName);

  return NextResponse.next({
    request: {
      headers: requestHeaders,
    },
  });
}

// Ensure proxy runs on all paths except static assets, SSO endpoints, and well-known JWKS
export const config = {
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|public|api/sso/seeyon|api/sso/public-key|\\.well-known|.*\\..*$).*)',
  ],
};
