import { NextRequest, NextResponse } from 'next/server';
import { headers } from 'next/headers';
import { prisma } from '@/lib/prisma';
import { recordSystemLog } from '@/lib/audit';
import { validateLaunchUrl } from '@/lib/jwt';
import {
  SSO_TOKEN_COOKIE,
  buildSsoClaimsForUser,
  buildUserAccessContext,
  canAccessApp,
  resolveLoginNameFromToken,
  setSsoAuthCookies,
} from '@/lib/sso';

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const appId = searchParams.get('appId')?.trim();

  if (!appId) {
    return NextResponse.json({ error: 'Missing required appId parameter.' }, { status: 400 });
  }

  const app = await prisma.app.findUnique({
    where: { id: appId },
    include: {
      rolePermissions: { select: { role: { select: { key: true } } } },
      deptPermissions: { select: { departmentId: true } },
    },
  });

  if (!app) {
    return NextResponse.json({ error: 'Application not found.' }, { status: 404 });
  }

  let safeUrl: string;
  try {
    safeUrl = validateLaunchUrl(app.url);
  } catch (err) {
    console.error(`Invalid launch URL for app ${app.key}:`, err);
    return NextResponse.json({ error: 'Invalid application target URL.' }, { status: 400 });
  }

  const headersList = await headers();
  const tokenCookie = request.cookies.get(SSO_TOKEN_COOKIE)?.value;
  const loginName = await resolveLoginNameFromToken(tokenCookie);
  const { context } = await buildUserAccessContext(loginName);

  if (!canAccessApp(app, context)) {
    return NextResponse.json({ error: 'Forbidden: no access to this application.' }, { status: 403 });
  }

  const ipHeader = headersList.get('x-forwarded-for') || headersList.get('x-real-ip') || '127.0.0.1';
  const clientIp = ipHeader.split(',')[0].trim();
  const userAgent = headersList.get('user-agent') || 'Unknown';

  await prisma.accessLog.create({
    data: { loginName, appId: app.id, ip: clientIp, userAgent },
  });

  if (loginName !== 'guest') {
    await recordSystemLog(loginName, 'APP_ACCESS', `访问子系统: ${app.name} (${app.key})`);
  }

  const response = NextResponse.redirect(safeUrl, 302);
  if (loginName !== 'guest') {
    const claims = await buildSsoClaimsForUser(loginName);
    const hostHeader = headersList.get('x-forwarded-host') || headersList.get('host');
    await setSsoAuthCookies(response.cookies, claims, hostHeader);
  }

  return response;
}
