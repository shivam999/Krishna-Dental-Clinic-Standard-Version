-- Phase 2A — Krishna Dental Clinic Initial PostgreSQL Schema
-- Execution order: Run FIRST (before 0002_rls_and_role.sql) as database migration/admin role (e.g., postgres).
-- Do NOT execute as runtime role kdc_app (which holds NOBYPASSRLS and zero DDL rights).
-- Atomic migration boundary: all DDL statements succeed together or roll back cleanly on failure.

BEGIN;

CREATE TABLE IF NOT EXISTS public.appointments (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'completed', 'cancelled')),
  patient_name TEXT NOT NULL,
  patient_age TEXT,
  patient_gender TEXT,
  patient_phone TEXT NOT NULL,
  patient_city TEXT,
  patient_state TEXT,
  visit_reason TEXT NOT NULL,
  visit_date TEXT NOT NULL CHECK (visit_date ~ '^\d{4}-\d{2}-\d{2}$'),
  time_slot TEXT NOT NULL,
  slot_start_minutes INTEGER NOT NULL CHECK (slot_start_minutes BETWEEN 0 AND 1439),
  notes TEXT NOT NULL DEFAULT '',
  slip_code TEXT NOT NULL,
  slip_expires_at BIGINT NOT NULL,
  clinic_notified BOOLEAN NOT NULL DEFAULT FALSE,
  clinic_notify_channels TEXT NOT NULL DEFAULT '',
  patient_notified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT appointments_slip_code_key UNIQUE (slip_code)
);

-- Single confirmed appointment per 30-minute IST slot; cancelled/completed slots remain bookable
CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_active_slot
  ON public.appointments (visit_date, slot_start_minutes)
  WHERE status = 'confirmed';

CREATE INDEX IF NOT EXISTS idx_appointments_visit_date
  ON public.appointments (visit_date, slot_start_minutes);

CREATE INDEX IF NOT EXISTS idx_appointments_phone_status_date
  ON public.appointments (patient_phone, status, visit_date);

CREATE TABLE IF NOT EXISTS public.ip_daily_bookings (
  ip_hash TEXT NOT NULL,
  booking_date TEXT NOT NULL CHECK (booking_date ~ '^\d{4}-\d{2}-\d{2}$'),
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ip_hash, booking_date)
);

CREATE TABLE IF NOT EXISTS public.desk_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.desk_sessions (
  session_id_hash TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_desk_sessions_expires_at
  ON public.desk_sessions (expires_at);

COMMIT;
