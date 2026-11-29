import crypto from 'crypto';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';
import { getServerEnv } from './serverEnv';

export const TELEGRAM_SESSION_COOKIE = 'cc_tg_session';
const TELEGRAM_SESSION_TTL_SECONDS = 60 * 15; // 15 min short TTL for prompt revocation
const INIT_DATA_MAX_AGE_SECONDS = 60 * 60 * 24; // 24 hours replay window

export interface VerifiedTelegramInitData {
  userId: string;
  username?: string;
  firstName?: string;
  chatId: string | null;
  authDate: number;
}

export interface TelegramSessionPayload {
  uid: string;
  cid: string;
  uname?: string;
  exp: number;
}

function getSigningSecret(): Buffer {
  const explicit = getServerEnv('SESSION_SECRET');
  if (explicit) {
    return crypto.createHash('sha256').update(explicit).digest();
  }
  const botToken = getServerEnv('TELEGRAM_BOT_TOKEN');
  const serviceKey =
    getServerEnv('SUPABASE_SERVICE_ROLE_KEY') || getServerEnv('SUPABASE_KEY');
  const material = botToken || serviceKey;
  if (material) {
    return crypto.createHash('sha256').update(`cc-tg-session:${material}`).digest();
  }
  throw new Error('Server misconfiguration: SESSION_SECRET or TELEGRAM_BOT_TOKEN is required.');
}

function signSessionPayload(payload: TelegramSessionPayload): string {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', getSigningSecret()).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

export function verifySessionToken(token: string | undefined | null): TelegramSessionPayload | null {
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

    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as TelegramSessionPayload;
    if (!parsed?.uid || !parsed?.cid || !parsed?.exp || parsed.exp < Math.floor(Date.now() / 1000)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Cryptographically verifies Telegram WebApp initData using HMAC-SHA256
 * per https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app
 */
export function verifyTelegramInitData(
  initDataRaw: string,
  {
    botToken = getServerEnv('TELEGRAM_BOT_TOKEN'),
    explicitChatId = null,
    maxAgeSeconds = INIT_DATA_MAX_AGE_SECONDS,
    nowSeconds = Math.floor(Date.now() / 1000),
  }: {
    botToken?: string;
    explicitChatId?: string | null;
    maxAgeSeconds?: number;
    nowSeconds?: number;
  } = {}
): { ok: true; data: VerifiedTelegramInitData } | { ok: false; error: string } {
  if (!botToken) {
    return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
  }
  if (!initDataRaw || typeof initDataRaw !== 'string') {
    return { ok: false, error: 'Missing Telegram initData.' };
  }

  const params = new URLSearchParams(initDataRaw);
  const providedHash = params.get('hash');
  if (!providedHash || !/^[a-f0-9]{64}$/i.test(providedHash)) {
    return { ok: false, error: 'Missing or invalid initData hash.' };
  }

  const authDate = Number(params.get('auth_date') || '0');
  if (!Number.isFinite(authDate) || authDate <= 0) {
    return { ok: false, error: 'Missing auth_date in initData.' };
  }
  if (nowSeconds - authDate > maxAgeSeconds || authDate > nowSeconds + 300) {
    return { ok: false, error: 'Telegram initData has expired. Please reopen from Telegram.' };
  }

  const entries: string[] = [];
  params.forEach((value, key) => {
    if (key !== 'hash') entries.push(`${key}=${value}`);
  });
  entries.sort();
  const dataCheckString = entries.join('\n');

  const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
  const computedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');

  const bufProvided = Buffer.from(providedHash.toLowerCase(), 'hex');
  const bufComputed = Buffer.from(computedHash.toLowerCase(), 'hex');
  if (bufProvided.length !== bufComputed.length || !crypto.timingSafeEqual(bufProvided, bufComputed)) {
    return { ok: false, error: 'Telegram initData signature verification failed.' };
  }

  let parsedUser: { id?: number | string; username?: string; first_name?: string } | null = null;
  try {
    const rawUser = params.get('user');
    if (rawUser) parsedUser = JSON.parse(rawUser);
  } catch {
    return { ok: false, error: 'Malformed user payload in initData.' };
  }

  if (!parsedUser?.id) {
    return { ok: false, error: 'Missing Telegram user id in initData.' };
  }

  let parsedChatId: string | null = null;
  try {
    const rawChat = params.get('chat');
    if (rawChat) {
      const c = JSON.parse(rawChat);
      if (c?.id) parsedChatId = String(c.id);
    }
  } catch {
    // Ignore optional chat field error
  }

  const startParam = params.get('start_param') || '';
  const startMatch = startParam.match(/^(?:dash_)?(-?\d+)$/);
  const explicitMatch = explicitChatId && /^-?\d+$/.test(explicitChatId) ? explicitChatId : null;
  const resolvedChatId = parsedChatId || (startMatch ? startMatch[1] : null) || explicitMatch;

  return {
    ok: true,
    data: {
      userId: String(parsedUser.id),
      username: parsedUser.username,
      firstName: parsedUser.first_name,
      chatId: resolvedChatId,
      authDate,
    },
  };
}

/**
 * Live Telegram Bot API check verifying the authenticated user currently belongs
 * to the target group chat. Revokes access immediately if user leaves or is kicked.
 */
export async function verifyTelegramGroupMembership(
  chatId: string,
  userId: string,
  botToken = getServerEnv('TELEGRAM_BOT_TOKEN')
): Promise<{ isMember: boolean; status?: string; error?: string }> {
  if (!botToken) {
    return { isMember: false, error: 'TELEGRAM_BOT_TOKEN missing' };
  }
  if (!chatId || !/^-?\d+$/.test(chatId)) {
    return { isMember: false, error: 'Invalid Telegram chat_id' };
  }

  const url = `https://api.telegram.org/bot${botToken}/getChatMember?chat_id=${encodeURIComponent(chatId)}&user_id=${encodeURIComponent(userId)}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    const json = await res.json();
    if (!json?.ok || !json?.result) {
      return { isMember: false, error: json?.description || 'getChatMember rejected' };
    }
    const status = String(json.result.status || '');
    const allowed = ['creator', 'administrator', 'member', 'restricted'].includes(status);
    const isMember = allowed && json.result.is_member !== false;
    return { isMember, status };
  } catch (err: unknown) {
    return { isMember: false, error: err instanceof Error ? err.message : 'Telegram network check failed' };
  }
}

function tgCookieOptions(maxAge: number) {
  const isProd = process.env.NODE_ENV === 'production';
  return {
    httpOnly: true,
    sameSite: (isProd ? 'none' : 'lax') as 'none' | 'lax',
    secure: isProd,
    path: '/',
    maxAge,
  };
}

export function createTelegramSessionToken(payload: Omit<TelegramSessionPayload, 'exp'>): {
  token: string;
  exp: number;
} {
  const exp = Math.floor(Date.now() / 1000) + TELEGRAM_SESSION_TTL_SECONDS;
  const fullPayload: TelegramSessionPayload = { ...payload, exp };
  return { token: signSessionPayload(fullPayload), exp };
}

export function attachTelegramSessionCookie(
  res: NextResponse,
  payload: Omit<TelegramSessionPayload, 'exp'>
): string {
  const { token } = createTelegramSessionToken(payload);
  res.cookies.set(TELEGRAM_SESSION_COOKIE, token, tgCookieOptions(TELEGRAM_SESSION_TTL_SECONDS));
  return token;
}

export function clearTelegramSessionCookie(res: NextResponse): void {
  res.cookies.set(TELEGRAM_SESSION_COOKIE, '', tgCookieOptions(0));
}

/**
 * Reads and verifies the Telegram group session from either HttpOnly cookie
 * OR Authorization: Bearer <token> header (for Telegram WebView environments).
 */
export async function readVerifiedTelegramSession(req?: Request): Promise<TelegramSessionPayload | null> {
  if (req) {
    const authHeader = req.headers.get('authorization') || '';
    if (authHeader.startsWith('Bearer ')) {
      const bearerToken = authHeader.slice(7).trim();
      const verified = verifySessionToken(bearerToken);
      if (verified) return verified;
    }
  }
  const cookieStore = await cookies();
  const cookieToken = cookieStore.get(TELEGRAM_SESSION_COOKIE)?.value;
  return verifySessionToken(cookieToken);
}
