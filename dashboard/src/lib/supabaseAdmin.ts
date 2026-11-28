import { createClient, SupabaseClient } from '@supabase/supabase-js';
import { getServerEnv } from './serverEnv';

let cachedAdmin: SupabaseClient | null = null;

/**
 * Returns a server-only Supabase client authenticated with the service_role key
 * to enforce strict RLS on sensitive tables like `challenges` and `socratic_settings`.
 */
export function getSupabaseAdmin(): SupabaseClient {
  if (cachedAdmin) return cachedAdmin;

  const supabaseUrl =
    getServerEnv('SUPABASE_URL') || getServerEnv('NEXT_PUBLIC_SUPABASE_URL');
  const serviceKey =
    getServerEnv('SUPABASE_SERVICE_ROLE_KEY') || getServerEnv('SUPABASE_KEY');

  if (!supabaseUrl || !serviceKey) {
    throw new Error(
      'Server misconfiguration: SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_KEY) are required.'
    );
  }

  cachedAdmin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  return cachedAdmin;
}
