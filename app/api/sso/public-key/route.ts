import { NextResponse } from 'next/server';
import { JwtConfigError, normalizePem } from '@/lib/jwt';

export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const pem = normalizePem(process.env.JWT_PUBLIC_KEY ?? '', 'PUBLIC KEY');
    return new NextResponse(`${pem}\n`, {
      status: 200,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'public, max-age=3600',
        'Access-Control-Allow-Origin': '*',
      },
    });
  } catch (err) {
    console.error('Failed to serve PEM public key:', err);
    const message =
      err instanceof JwtConfigError
        ? 'JWT_PUBLIC_KEY is not configured properly.'
        : 'Internal Server Error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
