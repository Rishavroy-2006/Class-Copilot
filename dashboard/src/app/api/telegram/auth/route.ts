import { NextResponse } from 'next/server';
import {
  attachTelegramSessionCookie,
  clearTelegramSessionCookie,
  readVerifiedTelegramSession,
  verifyTelegramGroupMembership,
  verifyTelegramInitData,
} from '@/lib/telegramAuth';
import { checkRateLimit, getClientIp } from '@/lib/rateLimit';

export async function GET(req: Request) {
  const session = await readVerifiedTelegramSession(req);
  if (!session) {
    return NextResponse.json({ authenticated: false }, { status: 401 });
  }
  return NextResponse.json({
    authenticated: true,
    chatId: session.cid,
    userId: session.uid,
    username: session.uname || null,
    expiresAt: session.exp,
  });
}

export async function POST(req: Request) {
  try {
    const ip = getClientIp(req);
    const rate = checkRateLimit(`tg:auth:${ip}`, 20, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: `Too many verification requests. Try again in ${rate.retryAfterSeconds}s.` },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } }
      );
    }

    const body = await req.json();
    const initData = typeof body.initData === 'string' ? body.initData : '';
    const chatIdParam = typeof body.chatId === 'string' ? body.chatId.trim() : null;

    const verified = verifyTelegramInitData(initData, { explicitChatId: chatIdParam });
    if (!verified.ok) {
      return NextResponse.json({ authenticated: false, error: verified.error }, { status: 401 });
    }

    const targetChatId = verified.data.chatId;
    if (!targetChatId) {
      return NextResponse.json(
        { authenticated: false, error: 'No Telegram group chat_id provided. Launch from /dashboard inside your Telegram group.' },
        { status: 400 }
      );
    }

    const membership = await verifyTelegramGroupMembership(targetChatId, verified.data.userId);
    if (!membership.isMember) {
      return NextResponse.json(
        {
          authenticated: false,
          error: membership.error || 'You are not an active member of this Telegram group.',
        },
        { status: 403 }
      );
    }

    const resBody = {
      authenticated: true,
      chatId: targetChatId,
      userId: verified.data.userId,
      username: verified.data.username || verified.data.firstName || null,
      memberStatus: membership.status || 'member',
      sessionToken: '',
    };

    const tempRes = NextResponse.json(resBody);
    const token = attachTelegramSessionCookie(tempRes, {
      uid: verified.data.userId,
      cid: targetChatId,
      uname: verified.data.username || verified.data.firstName,
    });

    const finalRes = NextResponse.json({ ...resBody, sessionToken: token });
    finalRes.headers.set('set-cookie', tempRes.headers.get('set-cookie') || '');
    return finalRes;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Telegram verification error';
    return NextResponse.json({ authenticated: false, error: message }, { status: 500 });
  }
}

export async function DELETE() {
  const res = NextResponse.json({ authenticated: false });
  clearTelegramSessionCookie(res);
  return res;
}
