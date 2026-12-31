-- Phase 2A.2 — Least-Privilege Runtime Role (Option A) & Default-Deny RLS Migration
-- Execution order: MUST execute AFTER 0001_initial_schema.sql (depends on the 4 clinic tables created by 0001).
-- Ownership: Execute as database migration/admin role (e.g., postgres).
-- Atomic migration boundary: all revokes, grants, role updates, and policy swaps commit together or roll back cleanly.
--
-- SECURITY & AUTHENTICATION NOTES (Option A):
--   1. `kdc_app` is the intended direct PostgreSQL login and runtime identity for Express.
--   2. Zero passwords or secrets are embedded here. After provisioning Postgres/Supabase, the DBA
--      enables login and assigns a generated credential out-of-band:
--        ALTER ROLE kdc_app WITH LOGIN PASSWORD '<dba-provisioned-secret>';
--   3. Re-running this script alters least-privilege flags ONLY (`NOSUPERUSER`, `NOBYPASSRLS`, etc.) and
--      intentionally omits `LOGIN`/`NOLOGIN`/`PASSWORD`, so an already-activated DBA login is preserved.
--   4. Supavisor connection identity format (staging/production):
--        `kdc_app.<project_ref>` (e.g., Transaction Mode port 6543 or Session Mode port 5432).
--   5. `anon` and `authenticated` roles (Supabase PostgREST public API) have zero grants and zero policies.

BEGIN;

-- Enforce strict schema creation lock-down even on older PostgreSQL defaults (SIG-05)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- Lock down all four clinic tables against PUBLIC and Supabase public JWT roles
REVOKE ALL ON TABLE
  public.appointments,
  public.ip_daily_bookings,
  public.desk_config,
  public.desk_sessions
FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE
      public.appointments,
      public.ip_daily_bookings,
      public.desk_config,
      public.desk_sessions
    FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE
      public.appointments,
      public.ip_daily_bookings,
      public.desk_config,
      public.desk_sessions
    FROM authenticated;
  END IF;
END
$$;

-- Prevent future migration tables from inheriting unintended grants (SIG-05)
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  REVOKE ALL ON TABLES FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      REVOKE ALL ON TABLES FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    ALTER DEFAULT PRIVILEGES IN SCHEMA public
      REVOKE ALL ON TABLES FROM authenticated;
  END IF;
END
$$;

-- Enable Row Level Security (zero permissive policies for anon / authenticated = default-deny)
ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ip_daily_bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_sessions ENABLE ROW LEVEL SECURITY;

-- Provision non-owner, NOBYPASSRLS runtime identity (NOLOGIN until DBA sets real credential)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'kdc_app') THEN
    CREATE ROLE kdc_app
      NOLOGIN
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS
      NOREPLICATION
      NOINHERIT;
  ELSE
    ALTER ROLE kdc_app
      NOSUPERUSER
      NOCREATEDB
      NOCREATEROLE
      NOBYPASSRLS
      NOREPLICATION
      NOINHERIT;
  END IF;
END
$$;

-- Enforce safe statement/lock timeouts at role level for Supavisor Transaction Mode compatibility (SIG-04)
ALTER ROLE kdc_app SET statement_timeout = '5000ms';
ALTER ROLE kdc_app SET lock_timeout = '3000ms';
ALTER ROLE kdc_app SET idle_in_transaction_session_timeout = '10000ms';

-- Grant minimal schema usage + explicit table DML only (zero CREATE / DDL)
REVOKE CREATE ON SCHEMA public FROM kdc_app;
GRANT USAGE ON SCHEMA public TO kdc_app;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.appointments,
  public.ip_daily_bookings,
  public.desk_sessions
TO kdc_app;

-- desk_config only needs SELECT + INSERT (claimDeskPasscodeHash in non-production; no UPDATE/DELETE needed)
GRANT SELECT, INSERT ON public.desk_config TO kdc_app;

-- Idempotent RLS policies scoped exclusively to kdc_app (enforced because kdc_app is non-owner + NOBYPASSRLS)
DROP POLICY IF EXISTS kdc_app_appointments_rw ON public.appointments;
CREATE POLICY kdc_app_appointments_rw ON public.appointments
  FOR ALL
  TO kdc_app
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_ip_daily_rw ON public.ip_daily_bookings;
CREATE POLICY kdc_app_ip_daily_rw ON public.ip_daily_bookings
  FOR ALL
  TO kdc_app
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_desk_sessions_rw ON public.desk_sessions;
CREATE POLICY kdc_app_desk_sessions_rw ON public.desk_sessions
  FOR ALL
  TO kdc_app
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_desk_config_rw ON public.desk_config;
CREATE POLICY kdc_app_desk_config_rw ON public.desk_config
  FOR ALL
  TO kdc_app
  USING (true)
  WITH CHECK (true);

COMMIT;
