-- Phase 3 — append-only appointment and clinical audit history, least-privilege refunds.
-- Run after 0001–0005 as the migration owner. This file does not run against production by itself.

BEGIN;

ALTER TABLE public.portal_accounts
  DROP CONSTRAINT IF EXISTS portal_accounts_role_check;
ALTER TABLE public.portal_accounts
  ADD CONSTRAINT portal_accounts_role_check CHECK (role IN ('staff', 'doctor', 'admin'));

ALTER TABLE public.portal_sessions
  DROP CONSTRAINT IF EXISTS portal_sessions_role_check;
ALTER TABLE public.portal_sessions
  ADD CONSTRAINT portal_sessions_role_check CHECK (role IN ('staff', 'doctor', 'admin'));

CREATE TABLE IF NOT EXISTS public.appointment_audit_log (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('status_changed', 'cancelled')),
  previous_status TEXT NOT NULL CHECK (previous_status IN ('confirmed', 'completed', 'cancelled')),
  next_status TEXT NOT NULL CHECK (next_status IN ('confirmed', 'completed', 'cancelled')),
  actor_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'doctor', 'legacy_desk', 'patient')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_appointment_audit_appointment
  ON public.appointment_audit_log (appointment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.clinical_record_audit_log (
  id TEXT PRIMARY KEY,
  clinical_record_id TEXT NOT NULL,
  appointment_id TEXT NOT NULL,
  previous_snapshot_json TEXT,
  new_snapshot_json TEXT NOT NULL,
  actor_account_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clinical_record_audit_appointment
  ON public.clinical_record_audit_log (appointment_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.portal_account_audit_log (
  id TEXT PRIMARY KEY,
  actor_account_id TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  target_account_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('created', 'permissions_updated', 'deactivated')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_account_audit_created
  ON public.portal_account_audit_log (created_at DESC);

ALTER TABLE public.appointment_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clinical_record_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_account_audit_log ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.appointment_audit_log FROM PUBLIC;
REVOKE ALL ON public.clinical_record_audit_log FROM PUBLIC;
REVOKE ALL ON public.portal_account_audit_log FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON public.appointment_audit_log FROM anon;
    REVOKE ALL ON public.clinical_record_audit_log FROM anon;
    REVOKE ALL ON public.portal_account_audit_log FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON public.appointment_audit_log FROM authenticated;
    REVOKE ALL ON public.clinical_record_audit_log FROM authenticated;
    REVOKE ALL ON public.portal_account_audit_log FROM authenticated;
  END IF;
END
$$;
GRANT SELECT, INSERT ON public.appointment_audit_log TO kdc_app;
GRANT SELECT, INSERT ON public.clinical_record_audit_log TO kdc_app;
GRANT SELECT, INSERT ON public.portal_account_audit_log TO kdc_app;

-- RLS is default-deny. Add policies for the exact runtime operations granted above.
DROP POLICY IF EXISTS kdc_app_appointment_audit_select ON public.appointment_audit_log;
CREATE POLICY kdc_app_appointment_audit_select ON public.appointment_audit_log
  FOR SELECT TO kdc_app USING (true);
DROP POLICY IF EXISTS kdc_app_appointment_audit_insert ON public.appointment_audit_log;
CREATE POLICY kdc_app_appointment_audit_insert ON public.appointment_audit_log
  FOR INSERT TO kdc_app WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_clinical_record_audit_select ON public.clinical_record_audit_log;
CREATE POLICY kdc_app_clinical_record_audit_select ON public.clinical_record_audit_log
  FOR SELECT TO kdc_app USING (true);
DROP POLICY IF EXISTS kdc_app_clinical_record_audit_insert ON public.clinical_record_audit_log;
CREATE POLICY kdc_app_clinical_record_audit_insert ON public.clinical_record_audit_log
  FOR INSERT TO kdc_app WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_portal_account_audit_select ON public.portal_account_audit_log;
CREATE POLICY kdc_app_portal_account_audit_select ON public.portal_account_audit_log
  FOR SELECT TO kdc_app USING (true);
DROP POLICY IF EXISTS kdc_app_portal_account_audit_insert ON public.portal_account_audit_log;
CREATE POLICY kdc_app_portal_account_audit_insert ON public.portal_account_audit_log
  FOR INSERT TO kdc_app WITH CHECK (true);

-- Apply the permission change once. Rerunning this migration does not undo a later,
-- intentional account-level grant.
CREATE TABLE IF NOT EXISTS public.clinic_schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

DO $migration$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.clinic_schema_migrations
    WHERE version = '2026-12-30-staff-refunds-opt-in'
  ) THEN
    UPDATE public.portal_accounts
       SET permissions_json = jsonb_set(
             CASE
               WHEN jsonb_typeof(permissions_json::jsonb) = 'object' THEN permissions_json::jsonb
               ELSE '{}'::jsonb
             END,
             '{canRefundPayments}', 'false'::jsonb, TRUE
           )::text,
           updated_at = NOW()
     WHERE role = 'staff';

    INSERT INTO public.clinic_schema_migrations (version)
    VALUES ('2026-12-30-staff-refunds-opt-in');
  END IF;
END
$migration$;

COMMIT;
