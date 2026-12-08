/**
 * Server-side Supabase client (service role). Never imported by browser code.
 * The service role bypasses RLS, so every query made with it MUST be scoped to a company explicitly.
 */
import { createClient, type SupabaseClient } from '@supabase/supabase-js';

let cached: SupabaseClient | null | undefined;

export function getServerSupabase(): SupabaseClient | null {
  if (cached !== undefined) return cached;

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const anonKey =
    process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY;
  const key = serviceKey || anonKey;

  if (url && key && !url.includes('mock-instance')) {
    if (!serviceKey) {
      console.warn('[Supabase] SUPABASE_SERVICE_ROLE_KEY not set - server writes and tenant lookups will be blocked by RLS.');
    }
    cached = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  } else {
    cached = null;
  }
  return cached;
}

/** True only when the server holds the service-role key (needed for tenant lookups and credential storage). */
export const hasServiceRole = () => Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY) && getServerSupabase() !== null;

/** Test hook. */
export function __setServerSupabaseForTests(client: SupabaseClient | null | undefined) {
  cached = client;
}
