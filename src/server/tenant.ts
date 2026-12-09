/**
 * Tenant resolution + per-company Meta credentials.
 *
 * A Supabase login proves WHO someone is. This module decides WHICH company they belong to and
 * what they may do, using the `users` table (service role), never anything the user can edit
 * themselves (e.g. user_metadata).
 *
 * Credentials: each company's Meta access token lives in `company_secrets` (RLS on, no policies,
 * so only this server can read it). The platform's own env credentials are only used for the
 * deployment's default company or for super admins - a tenant with no credentials gets a clear
 * error, never somebody else's WhatsApp number.
 */
import type { Request, Response, NextFunction } from 'express';
import { getServerSupabase, hasServiceRole } from './db';
import type { AuthedUser } from './auth';
import { getMetaConfig, type MetaConfig } from './metaCloudApi';

export type TenantRole = 'super_admin' | 'company_admin' | 'agent';

export interface Tenant {
  userId: string;
  /** id of the row in the workspace `users` table */
  rowId?: string;
  name?: string;
  mobile?: string;
  email: string;
  companyId: string | null;
  role: TenantRole;
  isSuperAdmin: boolean;
  /** company_admin or super_admin */
  isAdmin: boolean;
  /** true only for the open local-development fallback */
  isDevFallback?: boolean;
}

const isProduction = () => process.env.NODE_ENV === 'production' || Boolean(process.env.VERCEL);
export const defaultCompanyId = () => process.env.DEFAULT_COMPANY_ID || 'cmp_webcraft';

export function normalizeRole(raw: unknown): TenantRole {
  const r = String(raw ?? '').trim().toLowerCase();
  if (r === 'super_admin' || r === 'superadmin') return 'super_admin';
  if (r === 'company_admin' || r === 'company_owner' || r === 'owner' || r === 'admin') return 'company_admin';
  return 'agent';
}

const TENANT_TTL_MS = 30_000;
const tenantCache = new Map<string, { tenant: Tenant | null; expires: number }>();

export function clearTenantCache() {
  tenantCache.clear();
  configCache.clear();
}

export async function resolveTenant(user: AuthedUser): Promise<Tenant | null> {
  const supabase = getServerSupabase();
  if (!supabase || !user.email) return null;

  const key = user.email.toLowerCase();
  const hit = tenantCache.get(key);
  if (hit && hit.expires > Date.now()) return hit.tenant;

  const { data, error } = await supabase
    .from('users')
    .select('id, company_id, email, name, mobile, role, status, is_active')
    .ilike('email', key) // case-insensitive exact match (no wildcards in a normal email)
    .limit(2);

  let tenant: Tenant | null = null;
  if (!error && data && data.length === 1) {
    const row: any = data[0];
    const blocked = row.is_active === false || String(row.status || '').toLowerCase() === 'blocked';
    if (!blocked) {
      const role = normalizeRole(row.role);
      tenant = {
        userId: user.id,
        rowId: row.id,
        name: row.name || undefined,
        mobile: row.mobile || undefined,
        email: key,
        companyId: row.company_id || null,
        role,
        isSuperAdmin: role === 'super_admin',
        isAdmin: role === 'super_admin' || role === 'company_admin',
      };
    }
  } else if (data && data.length > 1) {
    console.error(`[Tenant] Refusing ambiguous login: ${data.length} workspace users share the email ${key}.`);
  }

  tenantCache.set(key, { tenant, expires: Date.now() + TENANT_TTL_MS });
  return tenant;
}

/** Express middleware (run AFTER requireAuth): attaches `req.tenant` or rejects. */
export async function requireTenant(req: Request, res: Response, next: NextFunction) {
  const user: AuthedUser | undefined = (req as any).user;

  if (!user) {
    // requireAuth let the request through without a user: only possible in open dev / AUTH_DISABLED.
    if (isProduction() && process.env.AUTH_DISABLED !== 'true') {
      return res.status(401).json({ error: 'Authentication required.' });
    }
    (req as any).tenant = {
      userId: 'dev',
      email: 'dev@localhost',
      companyId: defaultCompanyId(),
      role: 'super_admin',
      isSuperAdmin: true,
      isAdmin: true,
      isDevFallback: true,
    } satisfies Tenant;
    return next();
  }

  if (!hasServiceRole()) {
    return res.status(503).json({ error: 'Tenant lookup needs SUPABASE_SERVICE_ROLE_KEY on the server.' });
  }

  const tenant = await resolveTenant(user);
  if (!tenant) {
    return res.status(403).json({ error: 'Your account is not linked to an active workspace user. Contact your administrator.' });
  }
  if (!tenant.isSuperAdmin && !tenant.companyId) {
    return res.status(403).json({ error: 'Your user is not assigned to a company.' });
  }
  (req as any).tenant = tenant;
  next();
}

export const getTenant = (req: Request): Tenant => (req as any).tenant as Tenant;

/** Guard: only company admins / super admins. */
export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!getTenant(req)?.isAdmin) return res.status(403).json({ error: 'Administrator access required.' });
  next();
}

// ----------------------------------------------------------------------------
// Per-company Meta credentials
// ----------------------------------------------------------------------------

export interface CompanyMetaConfig {
  config: MetaConfig;
  source: 'company' | 'platform';
}

const configCache = new Map<string, { value: CompanyMetaConfig | null; expires: number }>();
const CONFIG_TTL_MS = 30_000;

export function invalidateCompanyConfig(companyId: string) {
  configCache.delete(`${companyId}:sa`);
  configCache.delete(`${companyId}:u`);
}

const platformFallbackAllowed = (companyId: string, isSuperAdmin = false) =>
  isSuperAdmin || companyId === defaultCompanyId();

/**
 * Credentials for one company, or null when none are configured.
 * Platform (env) credentials are returned ONLY for the default company / super admins.
 */
export async function loadCompanyMetaConfig(companyId: string, opts: { isSuperAdmin?: boolean } = {}): Promise<CompanyMetaConfig | null> {
  const cacheKey = `${companyId}:${opts.isSuperAdmin ? 'sa' : 'u'}`;
  const hit = configCache.get(cacheKey);
  if (hit && hit.expires > Date.now()) return hit.value;

  const supabase = getServerSupabase();
  let value: CompanyMetaConfig | null = null;

  if (supabase) {
    const [{ data: company }, { data: secret }] = await Promise.all([
      supabase.from('companies').select('waba_id, phone_number_id, graph_api_version, webhook_verify_token').eq('id', companyId).limit(1),
      supabase.from('company_secrets').select('access_token').eq('company_id', companyId).limit(1),
    ]);
    const c: any = company?.[0];
    const token: string | undefined = (secret?.[0] as any)?.access_token;
    if (c?.phone_number_id && token) {
      const graphApiVersion = c.graph_api_version || process.env.META_GRAPH_API_VERSION || 'v22.0';
      value = {
        source: 'company',
        config: {
          graphApiVersion,
          baseUrl: `https://graph.facebook.com/${graphApiVersion}`,
          accessToken: token,
          wabaId: c.waba_id || '',
          phoneNumberId: c.phone_number_id,
          appId: process.env.META_APP_ID || '',
          appSecret: process.env.META_APP_SECRET || '',
          webhookVerifyToken: c.webhook_verify_token || '',
        },
      };
    }
  }

  if (!value && platformFallbackAllowed(companyId, opts.isSuperAdmin)) {
    const env = getMetaConfig();
    if (env.accessToken && env.phoneNumberId) value = { source: 'platform', config: env };
  }

  configCache.set(cacheKey, { value, expires: Date.now() + CONFIG_TTL_MS });
  return value;
}

export async function getTenantMetaConfig(tenant: Tenant): Promise<CompanyMetaConfig | null> {
  if (!tenant.companyId) {
    // A platform super admin who belongs to no company works with the platform's own credentials.
    if (tenant.isSuperAdmin) {
      const env = getMetaConfig();
      return env.accessToken && env.phoneNumberId ? { source: 'platform', config: env } : null;
    }
    return null;
  }
  return loadCompanyMetaConfig(tenant.companyId, { isSuperAdmin: tenant.isSuperAdmin });
}

/** Persist a company's credentials server-side. The token goes to company_secrets only. */
export async function saveCompanyCredentials(
  companyId: string,
  creds: { accessToken?: string; phoneNumberId?: string; wabaId?: string; graphApiVersion?: string; webhookVerifyToken?: string }
): Promise<{ success: boolean; error?: string }> {
  const supabase = getServerSupabase();
  if (!supabase || !hasServiceRole()) {
    return { success: false, error: 'Credential storage needs Supabase with SUPABASE_SERVICE_ROLE_KEY.' };
  }

  const now = new Date().toISOString();
  const companyPatch: Record<string, any> = { updated_at: now };
  if (creds.phoneNumberId !== undefined) companyPatch.phone_number_id = creds.phoneNumberId;
  if (creds.wabaId !== undefined) companyPatch.waba_id = creds.wabaId;
  if (creds.graphApiVersion !== undefined) companyPatch.graph_api_version = creds.graphApiVersion;
  if (creds.webhookVerifyToken !== undefined) companyPatch.webhook_verify_token = creds.webhookVerifyToken;

  const { data: updated, error: cErr } = await supabase.from('companies').update(companyPatch).eq('id', companyId).select('id');
  if (cErr) return { success: false, error: cErr.message };
  if (!updated || updated.length === 0) return { success: false, error: 'Company not found.' };

  if (creds.accessToken) {
    const { error: sErr } = await supabase
      .from('company_secrets')
      .upsert({ company_id: companyId, access_token: creds.accessToken, updated_at: now }, { onConflict: 'company_id' });
    if (sErr) return { success: false, error: sErr.message };
  }

  invalidateCompanyConfig(companyId);
  return { success: true };
}
