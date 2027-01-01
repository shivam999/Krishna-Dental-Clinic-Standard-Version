-- Phase 4 — TOTP MFA encrypted secret storage, replay protection, recovery hashes, and MFA audit events.
-- Run after 0001–0006 as the migration owner. This file does not run against production by itself.

BEGIN;

ALTER TABLE public.portal_accounts
  ADD COLUMN IF NOT EXISTS totp_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS totp_secret_enc TEXT,
  ADD COLUMN IF NOT EXISTS totp_last_step BIGINT NOT NULL DEFAULT -1,
  ADD COLUMN IF NOT EXISTS mfa_recovery_hashes_json TEXT NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS mfa_pending_secret_enc TEXT;

ALTER TABLE public.portal_account_audit_log
  DROP CONSTRAINT IF EXISTS portal_account_audit_log_action_check;
ALTER TABLE public.portal_account_audit_log
  ADD CONSTRAINT portal_account_audit_log_action_check CHECK (
    action IN (
      'created',
      'permissions_updated',
      'deactivated',
      'mfa_setup_started',
      'mfa_enabled',
      'mfa_disabled',
      'mfa_recovery_used',
      'mfa_reset',
      'mfa_failed'
    )
  );

COMMIT;
