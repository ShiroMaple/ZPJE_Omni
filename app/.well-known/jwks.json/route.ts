import { NextResponse } from 'next/server';
import { getJwks, JwtConfigError } from '@/lib/jwt';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const jwks = await getJwks();
    return NextResponse.json(jwks, {
      status: 200,
      headers: {
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (err) {
    console.error('Failed to serve JWKS:', err);
    const status = err instanceof JwtConfigError ? 500 : 500;
    return NextResponse.json(
      { error: 'JWKS public key is not configured properly.' },
      { status }
    );
  }
}
