-- ============================================================================
-- Tenant isolation hardening
--  1. Meta access tokens move to company_secrets (RLS on, NO policies => only the
--     server's service-role key can read them). Removed from companies / app_settings.
--  2. Tenant helper functions stop trusting user_metadata (user-editable) and resolve
--     company / role from the `users` table, with app_metadata as the only JWT fallback.
--  3. Anonymous read of `companies` (which exposed tokens) is removed.
--  4. Users can no longer promote themselves to super_admin.
-- Safe to re-run.
-- ============================================================================

-- 1. Secrets table ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.company_secrets (
    company_id   TEXT PRIMARY KEY REFERENCES public.companies(id) ON DELETE CASCADE,
    access_token TEXT,
    updated_at   TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE public.company_secrets ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.company_secrets FROM anon, authenticated;
GRANT ALL ON public.company_secrets TO service_role;

-- Copy existing tokens, then drop the readable columns.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema='public' AND table_name='companies' AND column_name='access_token') THEN
    INSERT INTO public.company_secrets (company_id, access_token)
    SELECT id, access_token FROM public.companies
    WHERE access_token IS NOT NULL AND access_token <> ''
    ON CONFLICT (company_id) DO NOTHING;
    ALTER TABLE public.companies DROP COLUMN access_token;
  END IF;
END $$;
ALTER TABLE IF EXISTS public.app_settings DROP COLUMN IF EXISTS meta_app_secret;
ALTER TABLE IF EXISTS public.app_settings DROP COLUMN IF EXISTS meta_app_id;

-- 2. Tenant helpers -----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_auth_company_id()
RETURNS TEXT
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT u.company_id FROM public.users u
       WHERE lower(u.email) = lower(auth.jwt() ->> 'email')
         AND COALESCE(u.is_active, true) AND lower(COALESCE(u.status,'active')) <> 'blocked'
       LIMIT 1),
    auth.jwt() -> 'app_metadata' ->> 'company_id'
  );
$$;

CREATE OR REPLACE FUNCTION public.is_super_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(
    (SELECT lower(u.role) IN ('super_admin','superadmin') FROM public.users u
       WHERE lower(u.email) = lower(auth.jwt() ->> 'email')
         AND COALESCE(u.is_active, true) AND lower(COALESCE(u.status,'active')) <> 'blocked'
       LIMIT 1),
    (auth.jwt() -> 'app_metadata' ->> 'role') = 'super_admin',
    false
  );
$$;

-- 3. No anonymous reads of companies ------------------------------------------
DROP POLICY IF EXISTS companies_public_read ON public.companies;
REVOKE ALL ON public.companies FROM anon;

-- 4. No self-promotion ----------------------------------------------------------
CREATE OR REPLACE FUNCTION public.guard_user_privileges()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF auth.role() = 'service_role' OR public.is_super_admin() THEN
    RETURN NEW;
  END IF;
  IF lower(COALESCE(NEW.role,'')) IN ('super_admin','superadmin') THEN
    RAISE EXCEPTION 'Only a super admin can grant the super_admin role';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.company_id IS DISTINCT FROM OLD.company_id THEN
    RAISE EXCEPTION 'Only a super admin can move a user to another company';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_guard_user_privileges ON public.users;
CREATE TRIGGER trg_guard_user_privileges
  BEFORE INSERT OR UPDATE ON public.users
  FOR EACH ROW EXECUTE FUNCTION public.guard_user_privileges();
