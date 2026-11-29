import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { readVerifiedTelegramSession } from '@/lib/telegramAuth';

export async function GET(req: Request) {
  const session = await readVerifiedTelegramSession(req);
  if (!session) {
    return NextResponse.json({ concepts: [], authenticated: false }, { status: 401 });
  }

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data, error } = await supabaseAdmin
      .from('notes')
      .select('id, subject')
      .eq('chat_id', session.cid)
      .order('id', { ascending: false });

    if (error) throw error;
    const unique = Array.from(new Map((data || []).map((item) => [item.subject, item])).values());
    return NextResponse.json({ concepts: unique, authenticated: true });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to load concepts';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
