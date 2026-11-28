import { NextResponse } from 'next/server';
import {
  createStudentSessionCookie,
  readStudentSessionId,
} from '@/lib/sessionAuth';
import { checkRateLimit, getClientIp } from '@/lib/rateLimit';

/**
 * GET: Returns the current signed student session ID, creating one if absent.
 */
export async function GET() {
  try {
    const existing = await readStudentSessionId();
    if (existing) {
      return NextResponse.json({ studentId: existing });
    }
    const res = NextResponse.json({ studentId: '' });
    const created = createStudentSessionCookie(res);
    return NextResponse.json({ studentId: created }, { headers: res.headers });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Session error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

/**
 * POST: Rotates to a fresh signed student session cookie (useful for switching demo students).
 */
export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = checkRateLimit(`socratic:session:${ip}`, 10, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many session requests. Wait ${rate.retryAfterSeconds}s.` },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
      );
    }

    const res = NextResponse.json({ studentId: '' });
    const created = createStudentSessionCookie(res);
    return NextResponse.json({ studentId: created }, { headers: res.headers });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Session error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
