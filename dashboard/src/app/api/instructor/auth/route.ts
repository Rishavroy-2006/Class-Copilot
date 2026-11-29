import { NextResponse } from 'next/server';
import {
  attachInstructorSessionCookie,
  clearInstructorSessionCookie,
  isInstructorAuthenticated,
  isInstructorPasscodeConfigured,
  verifyInstructorPasscode,
} from '@/lib/sessionAuth';
import { checkRateLimit, getClientIp } from '@/lib/rateLimit';

export async function GET() {
  try {
    const authenticated = await isInstructorAuthenticated();
    return NextResponse.json({
      authenticated,
      configured: isInstructorPasscodeConfigured(),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Auth check error';
    return NextResponse.json({ authenticated: false, configured: false, error: message }, { status: 500 });
  }
}

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = checkRateLimit(`instructor:auth:${ip}`, 5, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many login attempts. Try again in ${rate.retryAfterSeconds}s.` },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
      );
    }

    if (!isInstructorPasscodeConfigured()) {
      return NextResponse.json(
        { error: 'INSTRUCTOR_PASSCODE is not configured on the server.' },
        { status: 503 }
      );
    }

    const body = await req.json();
    const passcode = typeof body.passcode === 'string' ? body.passcode : '';

    if (!verifyInstructorPasscode(passcode)) {
      return NextResponse.json({ error: 'Invalid instructor passcode.' }, { status: 401 });
    }

    const res = NextResponse.json({ authenticated: true });
    attachInstructorSessionCookie(res);
    return res;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Authentication error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE() {
  const res = NextResponse.json({ authenticated: false });
  clearInstructorSessionCookie(res);
  return res;
}
