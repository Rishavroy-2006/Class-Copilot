import { NextResponse } from 'next/server';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { readVerifiedTelegramSession } from '@/lib/telegramAuth';

export async function GET(req: Request) {
  const session = await readVerifiedTelegramSession(req);
  if (!session) {
    return NextResponse.json(
      { error: 'Telegram group verification required. Open via /dashboard inside your group or try /demo.' },
      { status: 401 }
    );
  }

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data, error } = await supabaseAdmin
      .from('predictions')
      .select('id, subject, predicted_topics, papers_analyzed, created_at')
      .eq('chat_id', session.cid)
      .order('created_at', { ascending: false });

    if (error) throw error;
    return NextResponse.json({ chatId: session.cid, predictions: data || [] });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to load predictions';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
