-- Phase 3 — Staff/Doctor Portal Authentication, Clinical Records & Payment Ledger Schema (PostgreSQL Parity)
-- Execution order: MUST execute AFTER 0001_initial_schema.sql and 0002_rls_and_role.sql as migration owner (`postgres`).
-- Preserves all existing `appointments`, `ip_daily_bookings`, `desk_config`, and `desk_sessions` rows.

BEGIN;

CREATE TABLE IF NOT EXISTS public.portal_accounts (
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('staff', 'doctor')),
  username TEXT NOT NULL,
  email TEXT,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  permissions_json TEXT NOT NULL DEFAULT '{}',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_username_lower
  ON public.portal_accounts (LOWER(username));

CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_email_lower
  ON public.portal_accounts (LOWER(email))
  WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS public.portal_sessions (
  session_id_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES public.portal_accounts(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('staff', 'doctor')),
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_portal_sessions_expires_at
  ON public.portal_sessions (expires_at);

CREATE INDEX IF NOT EXISTS idx_portal_sessions_account_id
  ON public.portal_sessions (account_id);

CREATE TABLE IF NOT EXISTS public.clinical_records (
  id TEXT PRIMARY KEY,
  appointment_id TEXT NOT NULL REFERENCES public.appointments(id) ON DELETE CASCADE,
  patient_name TEXT NOT NULL,
  patient_phone TEXT NOT NULL,
  chief_complaint TEXT NOT NULL DEFAULT '',
  clinical_notes TEXT NOT NULL DEFAULT '',
  treatment_plan TEXT NOT NULL DEFAULT '',
  follow_up_date TEXT CHECK (follow_up_date IS NULL OR follow_up_date = '' OR follow_up_date ~ '^\d{4}-\d{2}-\d{2}$'),
  updated_by_account_id TEXT NOT NULL,
  updated_by_name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT clinical_records_appointment_unique UNIQUE (appointment_id)
);

CREATE TABLE IF NOT EXISTS public.payments (
  id TEXT PRIMARY KEY,
  receipt_number TEXT NOT NULL,
  appointment_id TEXT NOT NULL REFERENCES public.appointments(id) ON DELETE RESTRICT,
  patient_name TEXT NOT NULL,
  appointment_date TEXT NOT NULL CHECK (appointment_date ~ '^\d{4}-\d{2}-\d{2}$'),
  treatment_description TEXT NOT NULL,
  total_bill_paise INTEGER NOT NULL CHECK (total_bill_paise > 0),
  amount_paid_paise INTEGER NOT NULL CHECK (amount_paid_paise >= 0),
  outstanding_balance_paise INTEGER NOT NULL CHECK (outstanding_balance_paise >= 0),
  payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Card')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('Paid', 'Partially Paid', 'Pending', 'Refunded')),
  transaction_ref TEXT NOT NULL DEFAULT '',
  confirmed_received BOOLEAN NOT NULL DEFAULT FALSE,
  payment_at TIMESTAMPTZ NOT NULL,
  recorded_by_account_id TEXT NOT NULL,
  recorded_by_name TEXT NOT NULL,
  recorded_by_role TEXT NOT NULL CHECK (recorded_by_role IN ('staff', 'doctor')),
  refunded_paise INTEGER NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0),
  idempotency_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT payments_receipt_number_key UNIQUE (receipt_number),
  CONSTRAINT payments_idempotency_key_unique UNIQUE (idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_payments_appointment_id
  ON public.payments (appointment_id, created_at);

CREATE INDEX IF NOT EXISTS idx_payments_payment_at
  ON public.payments (payment_at DESC);

CREATE INDEX IF NOT EXISTS idx_payments_mode_status
  ON public.payments (payment_mode, payment_status);

CREATE INDEX IF NOT EXISTS idx_payments_patient_name_lower
  ON public.payments (LOWER(patient_name));

CREATE TABLE IF NOT EXISTS public.payment_audit_log (
  id TEXT PRIMARY KEY,
  payment_id TEXT NOT NULL REFERENCES public.payments(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('created', 'corrected', 'refunded')),
  actor_account_id TEXT NOT NULL,
  actor_username TEXT NOT NULL,
  actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'doctor')),
  details_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payment_audit_payment_id
  ON public.payment_audit_log (payment_id, created_at DESC);

-- Default-deny RLS & least-privilege grants matching 0002_rls_and_role.sql
REVOKE ALL ON TABLE
  public.portal_accounts,
  public.portal_sessions,
  public.clinical_records,
  public.payments,
  public.payment_audit_log
FROM PUBLIC;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE
      public.portal_accounts,
      public.portal_sessions,
      public.clinical_records,
      public.payments,
      public.payment_audit_log
    FROM anon;
  END IF;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON TABLE
      public.portal_accounts,
      public.portal_sessions,
      public.clinical_records,
      public.payments,
      public.payment_audit_log
    FROM authenticated;
  END IF;
END
$$;

ALTER TABLE public.portal_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.portal_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.clinical_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.payment_audit_log ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE ON public.portal_accounts TO kdc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.portal_sessions TO kdc_app;
GRANT SELECT, INSERT, UPDATE ON public.clinical_records TO kdc_app;
-- Financial ledger protection: kdc_app cannot DELETE payments and audit log is strictly append-only (SELECT, INSERT)
GRANT SELECT, INSERT, UPDATE ON public.payments TO kdc_app;
GRANT SELECT, INSERT ON public.payment_audit_log TO kdc_app;

DROP POLICY IF EXISTS kdc_app_portal_accounts_rw ON public.portal_accounts;
CREATE POLICY kdc_app_portal_accounts_rw ON public.portal_accounts
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_portal_sessions_rw ON public.portal_sessions;
CREATE POLICY kdc_app_portal_sessions_rw ON public.portal_sessions
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_clinical_records_rw ON public.clinical_records;
CREATE POLICY kdc_app_clinical_records_rw ON public.clinical_records
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_payments_rw ON public.payments;
CREATE POLICY kdc_app_payments_rw ON public.payments
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS kdc_app_payment_audit_rw ON public.payment_audit_log;
CREATE POLICY kdc_app_payment_audit_rw ON public.payment_audit_log
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);

COMMIT;
