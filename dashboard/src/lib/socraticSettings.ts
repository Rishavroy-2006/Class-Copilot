import { getSupabaseAdmin } from './supabaseAdmin';

export type StrictnessLevel = 'lenient' | 'medium' | 'strict';

const VALID_LEVELS: readonly StrictnessLevel[] = ['lenient', 'medium', 'strict'];

// Server-side fallback in case the socratic_settings table hasn't been migrated yet
let memoryStrictness: StrictnessLevel = 'medium';

export function isValidStrictness(value: unknown): value is StrictnessLevel {
  return typeof value === 'string' && VALID_LEVELS.includes(value as StrictnessLevel);
}

/**
 * Reads instructor-controlled strictness from the server (never from student requests).
 */
export async function getServerStrictness(): Promise<StrictnessLevel> {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data, error } = await supabaseAdmin
      .from('socratic_settings')
      .select('strictness')
      .eq('id', 1)
      .maybeSingle();

    if (!error && data && isValidStrictness(data.strictness)) {
      memoryStrictness = data.strictness;
      return data.strictness;
    }
  } catch (err) {
    console.warn('[socraticSettings] Falling back to in-memory strictness:', err);
  }
  return memoryStrictness;
}

/**
 * Persists instructor-controlled strictness on the server.
 */
export async function setServerStrictness(level: StrictnessLevel): Promise<void> {
  memoryStrictness = level;
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { error } = await supabaseAdmin
      .from('socratic_settings')
      .upsert(
        { id: 1, strictness: level, updated_at: new Date().toISOString() },
        { onConflict: 'id' }
      );
    if (error) {
      console.warn('[socraticSettings] Could not persist strictness to DB (using in-memory):', error.message);
    }
  } catch (err) {
    console.warn('[socraticSettings] DB unavailable while saving strictness:', err);
  }
}
