import crypto from 'crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getServerEnv } from './serverEnv';

export const STUDENT_COOKIE_NAME = 'cc_student_session';
export const INSTRUCTOR_COOKIE_NAME = 'cc_instructor_session';

const STUDENT_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const INSTRUCTOR_TTL_SECONDS = 60 * 60 * 12; // 12 hours

interface StudentSessionPayload {
  sid: string;
  exp: number;
}

interface InstructorSessionPayload {
  role: 'instructor';
  exp: number;
}

function getSigningSecret(): Buffer {
  const explicit = getServerEnv('SESSION_SECRET');
  if (explicit) {
    return crypto.createHash('sha256').update(explicit).digest();
  }
  const serviceKey =
    getServerEnv('SUPABASE_SERVICE_ROLE_KEY') || getServerEnv('SUPABASE_KEY');
  if (serviceKey) {
    return crypto.createHash('sha256').update(`cc-session:${serviceKey}`).digest();
  }
  throw new Error('Server misconfiguration: SESSION_SECRET or SUPABASE_KEY is required for session signing.');
}

function signPayload(payload: object): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken<T>(token: string | undefined): T | null {
  if (!token || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, providedSig] = parts;

  try {
    const expectedSig = crypto
      .createHmac('sha256', getSigningSecret())
      .update(encoded)
      .digest('base64url');

    const bufA = Buffer.from(providedSig, 'utf-8');
    const bufB = Buffer.from(expectedSig, 'utf-8');
    if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
      return null;
    }

    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as T & {
      exp?: number;
    };
    if (!parsed.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function cookieOptions(maxAge: number) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge,
  };
}

/**
 * Reads the signed student session cookie, or returns null if absent/invalid.
 */
export async function readStudentSessionId(): Promise<string | null> {
  const cookieStore = await cookies();
  const token = cookieStore.get(STUDENT_COOKIE_NAME)?.value;
  const payload = verifyToken<StudentSessionPayload>(token);
  return payload?.sid ?? null;
}

/**
 * Creates a fresh signed student session ID and attaches it as an HttpOnly cookie.
 */
export function createStudentSessionCookie(res: NextResponse): string {
  const sid = `student_${crypto.randomBytes(6).toString('hex')}`;
  const exp = Math.floor(Date.now() / 1000) + STUDENT_TTL_SECONDS;
  const token = signPayload({ sid, exp } satisfies StudentSessionPayload);
  res.cookies.set(STUDENT_COOKIE_NAME, token, cookieOptions(STUDENT_TTL_SECONDS));
  return sid;
}

/**
 * Attaches an HttpOnly signed student cookie for an already-generated sid.
 */
export function attachStudentSessionCookie(res: NextResponse, sid: string): void {
  const exp = Math.floor(Date.now() / 1000) + STUDENT_TTL_SECONDS;
  const token = signPayload({ sid, exp } satisfies StudentSessionPayload);
  res.cookies.set(STUDENT_COOKIE_NAME, token, cookieOptions(STUDENT_TTL_SECONDS));
}

export function generateStudentId(): string {
  return `student_${crypto.randomBytes(6).toString('hex')}`;
}

export function isInstructorPasscodeConfigured(): boolean {
  return Boolean(getServerEnv('INSTRUCTOR_PASSCODE'));
}

/**
 * Constant-time passcode verification against INSTRUCTOR_PASSCODE.
 */
export function verifyInstructorPasscode(candidate: string): boolean {
  const configured = getServerEnv('INSTRUCTOR_PASSCODE');
  if (!configured || !candidate) return false;
  const digestA = crypto.createHash('sha256').update(candidate).digest();
  const digestB = crypto.createHash('sha256').update(configured).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

/**
 * Checks if the incoming request carries a valid signed instructor session cookie.
 */
export async function isInstructorAuthenticated(): Promise<boolean> {
  const cookieStore = await cookies();
  const token = cookieStore.get(INSTRUCTOR_COOKIE_NAME)?.value;
  const payload = verifyToken<InstructorSessionPayload>(token);
  return payload?.role === 'instructor';
}

export function attachInstructorSessionCookie(res: NextResponse): void {
  const exp = Math.floor(Date.now() / 1000) + INSTRUCTOR_TTL_SECONDS;
  const token = signPayload({ role: 'instructor', exp } satisfies InstructorSessionPayload);
  res.cookies.set(INSTRUCTOR_COOKIE_NAME, token, cookieOptions(INSTRUCTOR_TTL_SECONDS));
}

export function clearInstructorSessionCookie(res: NextResponse): void {
  res.cookies.set(INSTRUCTOR_COOKIE_NAME, '', cookieOptions(0));
}
