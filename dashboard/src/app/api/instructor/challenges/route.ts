import { NextResponse } from 'next/server';
import { isInstructorAuthenticated } from '@/lib/sessionAuth';
import { getSupabaseAdmin } from '@/lib/supabaseAdmin';
import { getServerStrictness } from '@/lib/socraticSettings';

export async function GET(req: Request) {
  try {
    if (!(await isInstructorAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { searchParams } = new URL(req.url);
    const concept = searchParams.get('concept');

    if (concept) {
      const { data, error } = await supabaseAdmin
        .from('challenges')
        .select('*')
        .eq('concept', concept)
        .not('mastery_score', 'is', null)
        .order('created_at', { ascending: false });

      if (error) {
        console.error('[instructor/challenges] Detail query failed:', error);
        return NextResponse.json({ error: 'Database error' }, { status: 500 });
      }

      return NextResponse.json({ interactions: data || [] });
    }

    const [{ data, error }, strictness] = await Promise.all([
      supabaseAdmin
        .from('challenges')
        .select('concept, mastery_score')
        .not('mastery_score', 'is', null),
      getServerStrictness(),
    ]);

    if (error) {
      console.error('[instructor/challenges] Stats query failed:', error);
      return NextResponse.json({ error: 'Database error' }, { status: 500 });
    }

    const grouped = (data || []).reduce<Record<string, { total: number; count: number }>>(
      (acc, curr) => {
        if (!acc[curr.concept]) acc[curr.concept] = { total: 0, count: 0 };
        acc[curr.concept].total += curr.mastery_score;
        acc[curr.concept].count += 1;
        return acc;
      },
      {}
    );

    const stats = Object.keys(grouped).map((k) => ({
      concept: k,
      avg: Math.round(grouped[k].total / grouped[k].count),
      attempts: grouped[k].count,
    }));

    return NextResponse.json({ stats, strictness });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Internal server error';
    console.error('[instructor/challenges] Error:', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
