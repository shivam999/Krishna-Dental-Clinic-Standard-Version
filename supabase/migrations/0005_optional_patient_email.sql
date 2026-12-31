-- Optional Patient Email Column on Appointments
-- Execution order: Run AFTER 0004_phase0_clinical_retention_fk.sql as migration admin (e.g., postgres).
-- Safe additive migration: preserves existing rows with patient_email = NULL, preserves RLS policies,
-- and inherits existing kdc_app table-level SELECT/INSERT/UPDATE/DELETE grants cleanly.

BEGIN;

ALTER TABLE public.appointments
  ADD COLUMN IF NOT EXISTS patient_email TEXT;

COMMIT;
