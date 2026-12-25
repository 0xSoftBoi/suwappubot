import { NextRequest, NextResponse } from 'next/server';
import { API_BASE_URL } from '@/lib/links';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const SIGNAL_LAB_URL = process.env.SIGNAL_LAB_URL || 'https://signal-lab-dev.up.railway.app';

type Session = 'signed-in' | 'signed-out' | 'unknown';

/**
 * Is this browser signed in? Signed in is enough to read signals.
 *
 * `/auth/me` returns 200 with `authenticated: false` when there is no session,
 * so the body is the answer, not the status. A failed or slow request says
 * nothing about the session and is reported as unknown, never as signed in.
 */
async function readSession(request: NextRequest): Promise<Session> {
  const cookie = request.headers.get('cookie') || '';
  const authorization = request.headers.get('authorization') || '';
  if (!cookie && !authorization) return 'signed-out';

  try {
    const response = await fetch(`${API_BASE_URL}/auth/me`, {
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(authorization ? { authorization } : {}),
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) return 'unknown';
    const body = (await response.json()) as { authenticated?: unknown } | null;
    if (body?.authenticated === true) return 'signed-in';
    return body?.authenticated === false ? 'signed-out' : 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const session = await readSession(request);
  if (session === 'signed-out') {
    return NextResponse.json({ detail: 'Authentication required' }, { status: 401 });
  }
  if (session === 'unknown') {
    return NextResponse.json(
      { detail: 'Could not check your session. Please try again shortly.' },
      { status: 503, headers: { 'cache-control': 'private, no-store' } },
    );
  }

  const { path } = await context.params;
  const clean = (path || []).map((part) => encodeURIComponent(decodeURIComponent(part))).join('/');
  const upstream = new URL(`${SIGNAL_LAB_URL.replace(/\/$/, '')}/api/${clean}`);
  request.nextUrl.searchParams.forEach((value, key) => upstream.searchParams.append(key, value));

  try {
    const response = await fetch(upstream, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(10000),
    });
    const body = await response.text();
    return new NextResponse(body, {
      status: response.status,
      headers: {
        'content-type': response.headers.get('content-type') || 'application/json',
        'cache-control': 'private, no-store',
        'x-suwappu-data-source': 'onchain-signal-lab',
      },
    });
  } catch {
    return NextResponse.json(
      { detail: 'Signal data service is temporarily unavailable' },
      { status: 503, headers: { 'cache-control': 'private, no-store' } },
    );
  }
}
