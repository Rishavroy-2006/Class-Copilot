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
      .from('deadlines')
      .select('id, due_date, description, original_text, reminder_sent, created_at')
      .eq('chat_id', session.cid)
      .order('due_date', { ascending: true });

    if (error) throw error;
    return NextResponse.json({ chatId: session.cid, deadlines: data || [] });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Failed to load deadlines';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
