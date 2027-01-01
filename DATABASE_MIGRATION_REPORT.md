# DATABASE_MIGRATION_REPORT.md — Krishna Dental Clinic

**Last Updated:** 2026-12-31 (Phase 0 Verification)  
**Primary Database Engine (Production Target):** PostgreSQL 18.4 / Supabase Pro (`ap-south-1`, Mumbai)  
**Local / Interim Engine:** SQLite WAL (`node:sqlite`)

---

## 1. Source Database Safety Record

- **Protected Live SQLite Path:** `c:\Users\sivas\Documents\Workspace-AntiGravity-IDE\data\clinic-bookings.sqlite`
- **SHA-256 Checksum (Verified Pre & Post Phase 0):** `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`
- **Size:** `163,840` bytes (`-wal`: `57,712` bytes, `-shm`: `32,768` bytes)
- **Local PostgreSQL `:5432`:** Untouched and strictly out of scope.
- **Test Isolation Guard:** Verified active (`KDC_FORBID_DEFAULT_SQLITE_PATH='true'` + `NODE_TEST_CONTEXT` refuse opening workspace `data/clinic-bookings.sqlite`).

---

## 2. Schema & Migration Inventory (`Export-20261229/supabase/migrations/`)

| File | Scope | Live PG Status |
| --- | --- | --- |
| `0001_initial_schema.sql` | Core `appointments`, `booking_ip_daily_quotas`, `desk_sessions`, `clinic_desk_config`, `idx_appointments_active_slot` | **VERIFIED** on isolated PG18 (`127.0.0.1:55433`) |
| `0002_rls_and_role.sql` | Least-privilege `kdc_app` (`NOBYPASSRLS`) + default-deny RLS policies | **VERIFIED** on isolated PG18 (`127.0.0.1:55433`) |
| `0003_portals_and_payments.sql` | `portal_accounts`, `portal_sessions`, `clinical_records`, `payments`, `payment_audit_log` | **VERIFIED** on isolated PG18 (`127.0.0.1:55433`) |
| `0004_phase0_clinical_retention_fk.sql` | `ON DELETE RESTRICT` on `clinical_records.appointment_id` | **VERIFIED** on isolated PG18 (`127.0.0.1:55433`) |
| `0005_optional_patient_email.sql` | Additive `appointments.patient_email TEXT` | **VERIFIED** on isolated PG18 (`127.0.0.1:55433`) |
| `0006_audit_retention_and_staff_refund_policy.sql` | Adds `'admin'` role, 3 audit tables, `clinic_schema_migrations`, one-time staff `canRefundPayments: false` *(fixed missing-`anon`/`authenticated` role check)* | **VERIFIED** fresh + idempotent + `0001–0005 -> 0006` upgrade on PG18 (`55433`) |
| `0007_totp_mfa.sql` | Adds `totp_enabled`, `totp_secret_enc`, `totp_last_step`, `mfa_recovery_hashes_json`, `mfa_pending_secret_enc` on `portal_accounts` + MFA audit actions | **VERIFIED** fresh + idempotent + upgrade on PG18 (`55433`) |

---

## 3. ETL & Reconciliation Status

- `server/migration/migrateSqliteToPostgres.ts` & `reconcileDatabases.ts` already support all **12 tables** (including the 3 Phase 3 audit log tables) and canonical SHA-256 verification.
- **Next Required Gate (Phase 6/7):** Apply `0001`–`0006` to an isolated staging PostgreSQL instance, run all 10 skipped live-PG tests (`0` skips allowed before launch), rehearse SQLite→PG migration on a **verified backup copy** of the DB, and verify `pg_dump` restore.
