import { NextResponse } from 'next/server';
import { isInstructorAuthenticated } from '@/lib/sessionAuth';
import { isValidStrictness, setServerStrictness } from '@/lib/socraticSettings';

export async function POST(req: Request) {
  try {
    if (!(await isInstructorAuthenticated())) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await req.json();
    if (!isValidStrictness(body.strictness)) {
      return NextResponse.json(
        { error: 'Invalid strictness level. Must be lenient, medium, or strict.' },
        { status: 400 }
      );
    }

    await setServerStrictness(body.strictness);
    return NextResponse.json({ strictness: body.strictness });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Internal server error';
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
