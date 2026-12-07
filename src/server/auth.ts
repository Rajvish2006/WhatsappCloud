/**
 * Server-side authentication for /api/whatsapp/* routes.
 *
 * The browser signs in with Supabase Auth and sends its access token as
 * `Authorization: Bearer <jwt>`. We verify that token with Supabase's own
 * /auth/v1/user endpoint (no JWT secret needed, revoked sessions are rejected),
 * then cache the positive result briefly to avoid one network hop per request.
 *
 * Fail-closed rules:
 *   - production + Supabase not configured  -> 503 (never silently open)
 *   - production + no/invalid token          -> 401
 *   - development + Supabase not configured  -> allowed, with a loud warning
 *   - AUTH_DISABLED=true                     -> allowed (explicit opt-out, logged)
 */
import type { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';

export interface AuthedUser {
  id: string;
  email: string;
  role?: string;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;
const cache = new Map<string, { user: AuthedUser; expires: number }>();

const isProduction = () => process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);

function supabaseAuthConfig(): { url: string; anonKey: string } | null {
  const url = (process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '').replace(/\/+$/, '');
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || '';
  if (!url || !anonKey || url.includes('mock-instance')) return null;
  return { url, anonKey };
}

/** Hash the token so raw bearer tokens are never held as map keys. */
const cacheKey = (token: string) => crypto.createHash('sha256').update(token).digest('hex');

export async function verifySupabaseToken(token: string): Promise<AuthedUser | null> {
  const cfg = supabaseAuthConfig();
  if (!cfg || !token) return null;

  const key = cacheKey(token);
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) return hit.user;
  if (hit) cache.delete(key);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8_000);
  try {
    const res = await fetch(`${cfg.url}/auth/v1/user`, {
      headers: { apikey: cfg.anonKey, Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body: any = await res.json().catch(() => null);
    if (!body?.id) return null;

    const user: AuthedUser = {
      id: String(body.id),
      email: String(body.email || ''),
      role: body.app_metadata?.role,
    };
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, { user, expires: Date.now() + CACHE_TTL_MS });
    return user;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function clearAuthCache() {
  cache.clear();
}

let warnedOpen = false;

/** Express middleware: require a valid Supabase session. Attaches `req.user`. */
export async function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (process.env.AUTH_DISABLED === 'true') {
    if (!warnedOpen) {
      warnedOpen = true;
      console.warn('[Auth] AUTH_DISABLED=true - API routes are UNAUTHENTICATED.');
    }
    return next();
  }

  const cfg = supabaseAuthConfig();
  if (!cfg) {
    if (isProduction()) {
      return res.status(503).json({ error: 'Authentication is not configured on the server (set SUPABASE_URL and SUPABASE_ANON_KEY).' });
    }
    if (!warnedOpen) {
      warnedOpen = true;
      console.warn('[Auth] Supabase is not configured - API routes are open in development. Configure Supabase to enforce login.');
    }
    return next();
  }

  const header = req.headers.authorization || '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return res.status(401).json({ error: 'Authentication required.' });

  const user = await verifySupabaseToken(match[1].trim());
  if (!user) return res.status(401).json({ error: 'Invalid or expired session. Please sign in again.' });

  (req as any).user = user;
  next();
}
