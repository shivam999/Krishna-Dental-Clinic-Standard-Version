# Krishna Dental Clinic — Stage 6 Controlled Cutover & Rollback Plan
## Phase 6 Execution Runbook (Rehearsal & Production Cutover Procedure)

> [!CAUTION]
> **CUTOVER RUNBOOK — LOCAL ISOLATED PG18 REHEARSAL COMPLETE; STAGING & PRODUCTION CUTOVER NOT EXECUTED.**  
> Isolated PG18 (`127.0.0.1:55433`) rehearsal and final closure audit have passed. Managed Supavisor `:6543`, `rediss://` TLS Redis, and production cutover remain pending explicit staging dry-run and production authorization.
>
> **Phase 3 addendum:** Migration `0006_audit_retention_and_staff_refund_policy.sql` was added after the recorded rehearsal. The old `0001`–`0005` rehearsal does not validate the current schema; apply and validate `0006` in a fresh isolated scratch cluster before relying on this runbook for staging.

---

## 1. Preconditions & Non-Destructive Safety Guarantees

1. **SQLite Source Preservation:** The original SQLite database file (`BOOKINGS_DB_PATH` / `data/clinic-bookings.sqlite`) is NEVER altered in place, truncated, or deleted during rehearsal or cutover. It remains frozen as the authoritative rollback fallback snapshot throughout the cutover verification window.
2. **Legacy Windows PostgreSQL Untouched:** The Windows system PostgreSQL service on port `5432` is never modified, restarted, or targeted.
3. **Migration vs. Runtime Privilege Isolation:** Data load runs offline under `MIGRATION_DATABASE_URL` (schema owner/migrator), whereas the live Express server boots exclusively under least-privilege `kdc_app` (`DATABASE_URL`).
4. **Signing Secret Continuity:** Production cutover keeps existing `DESK_SESSION_SECRET`, `PORTAL_SESSION_SECRET`, `PDF_SIGNING_SECRET`, and `CLINIC_DESK_PASSCODE` values unchanged.

---

## 2. Rehearsal Procedure (Approved Local Scratch PG18 `:55433` + Staging Supavisor `:6543`)

Before touching any production system, execute the complete end-to-end rehearsal:
1. Boot clean scratch PostgreSQL 18 on `127.0.0.1:55433` with strict TLS CA certificates (never touching `:5432` or production SQLite directly — use a point-in-time read-only copy of `data/clinic-bookings.sqlite` plus an anonymized synthetic stress fixture covering the current 12 tables: active/cancelled/completed appointments, IP quotas, desk config, active + expired sessions, staff/doctor/admin portal accounts, clinical records and their audit log, appointment audit log, portal account audit log, partial/refunded/paid payments, and payment audit logs).
2. Apply `supabase/migrations/0001_initial_schema.sql` through `0006_audit_retention_and_staff_refund_policy.sql` sequentially using out-of-band `MIGRATION_DATABASE_URL` (schema owner/DBA) before runtime app boot (`DATABASE_URL` / `kdc_app`).
3. Run migration CLI with `--dry-run` -> inspect pre-flight report (`0` anomalies, `0` rejects).
4. Run migration CLI with `--execute` -> capture timing, batch checkpoints, and zero error counts.
5. Re-run migration CLI with `--execute` against the already-populated target -> verify idempotency (`0` duplicates, `0` errors, identical target state).
6. Run migration CLI interruption/resume test (`--resume`) -> verify mid-batch resume accuracy.
7. Run independent reconciler (`reconcileDatabases`) -> assert all 12 verification checks pass (including exact integer paise sums and deterministic per-table SHA-256 digests).
8. Boot Express `server.ts` against the migrated PostgreSQL database as `kdc_app` (`NODE_ENV=production`) and verify:
   - `/healthz` (`200 OK`)
   - `/api/appointments/availability` reflects migrated confirmed slots
   - Migrated Clinic Desk passcode login (`desk_config`) succeeds
   - Existing signed `/slip/:code/pdf` link downloads and verifies cleanly
   - Migrated Staff/Doctor `portal_accounts` (`scrypt:` hashes) authenticate cleanly, clinical records render, and payment ledger receipts/refunds/audit trail remain consistent
   - Active portal/desk session tokens validate cleanly; expired sessions are excluded
   - Multi-replica / Supavisor `:6543` pool drain & `rediss://` TLS checks pass cleanly when staging endpoints are provided.
9. Document full observed numbers in `docs/STAGE_6_DATA_RECONCILIATION_REPORT.md` (with zero fabricated figures).

---

## 3. Controlled Production Cutover Sequence (12 Steps)

| Step | Action | Verification Gate |
| :--- | :--- | :--- |
| **1. Pre-Cutover Backup** | Export read-only SQLite snapshot (`VACUUM INTO` or maintenance-stopped cold copy of DB + `-wal`/`-shm` or verified backup) and verify SHA-256 checksum of backup artifact. | Backup SHA-256 recorded & readable via `{ readOnly: true }`. |
| **2. Target Schema Verification** | Verify PostgreSQL/Supabase has DDL `0001`–`0006` applied (`appointments.patient_email` present, clinical FK `ON DELETE RESTRICT`, three audit tables and their `kdc_app` SELECT/INSERT RLS policies present), RLS enabled on all 12 tables, `anon`/`authenticated` zero privileges, and `kdc_app` role has least-privilege grants (`MIGRATION_DATABASE_URL` excluded from runtime). | Zero schema/RLS verification failures. |
| **3. Preflight Dry-Run** | Run `migrate --dry-run` against frozen read-only SQLite copy and target PG endpoint. | `0` validation errors, `0` confirmed slot conflicts, `0` username/email collisions. |
| **4. Enable Maintenance Window** | Announce/enable short write-freeze maintenance mode on existing SQLite app (preventing new bookings, cancellations, payments, or clinical writes during copy). | Zero active write requests (`in-flight` drained). |
| **5. Final SQLite WAL Checkpoint & Freeze** | Gracefully stop the running Node.js SQLite server (`SIGTERM`) so `PRAGMA wal_checkpoint(TRUNCATE)` flushes all WAL frames cleanly into the main SQLite file, then take the authoritative final snapshot. | Shutdown log shows `walCheckpointed=true, dbClosed=true` and `walBytes = 0`. |
| **6. Execute Historical Data Migration** | Run `migrate --execute` (WITHOUT `--allow-non-empty-wal`; `--force-overwrite-config` omitted unless explicitly intended) using `MIGRATION_DATABASE_URL` against the frozen SQLite snapshot into production PostgreSQL. | `0` failed batches, `0` rejected rows, `walBytes = 0`. |
| **7. Run Full 12-Point Reconciliation** | Execute independent reconciler comparing the frozen SQLite file against PostgreSQL across counts, PK sets, canonical SHA-256 digests, paise totals, and FK parity. | **100% pass across all 12 checks**; generate cutover reconciliation report. |
| **8. Switch Runtime Config to PostgreSQL** | Update runtime env (`DATABASE_PROVIDER=postgres`, `DATABASE_URL` via Supavisor `:6543` as `kdc_app`, `PG_SSL_CA_CERT_PATH`/`PG_SSL_CA_CERT`, `REDIS_URL=rediss://...`, preserved signing secrets). | Env pre-check passes; `MIGRATION_DATABASE_URL` NOT present in app runtime env. |
| **9. Boot Production Server & Check `/healthz`** | Start Node.js replicas (`NODE_ENV=production`); inspect startup logs (confirming sanitized output, `kdc_app`, `:6543`, and Redis distributed coordination). | `/healthz` returns HTTP `200 { ok: true }` on all replicas. |
| **10. Execute Live Production Smoke Tests** | Run read/login/availability/booking-readiness smoke verification (slot availability, Clinic Desk login, Staff/Doctor portal login, historical payment/audit view, signed PDF slip download, and one controlled reversible smoke booking/cancel if approved). | All smoke checks pass with `0` HTTP `5xx` or DB pool errors. |
| **11. Reopen Public Traffic** | Exit maintenance mode / restore ingress routing to PostgreSQL-backed replicas. | Error rate `0%`, latency normal. |
| **12. Hypercare Monitoring Window** | Monitor `/healthz`, PG pool idle errors, `5xx` logs, Redis connectivity, and retention lock logs closely for 24–48 hours while preserving the frozen SQLite archive untouched. | Stable metrics across full retention & daily booking cycle. |

---

## 4. Immediate Rollback Plan (Triggered on Any Cutover Gate Failure)

### 4.1 Rollback Triggers
- Any reconciliation check fails at Step 7 (stop **before** Step 8; SQLite restarts unchanged with **zero data loss**).
- Boot failure, `PgSchemaVerificationError`, TLS CA failure, or `kdc_app` permission failure at Step 9.
- Smoke test failure, elevated HTTP `5xx` / latency, or functional discrepancy during Steps 10–11.

### 4.2 Rollback Procedure
1. **If traffic has NOT been reopened (Steps 1–10):**
   - Stop PostgreSQL-configured app instances.
   - Restore environment variable `DATABASE_PROVIDER=sqlite` (with original `BOOKINGS_DB_PATH` pointing to the preserved SQLite file).
   - Boot the Node.js server against the untouched SQLite database.
   - Verify `/healthz` (`200 OK`) and login/availability smoke checks -> **zero lost bookings**.
2. **If production traffic HAS already written new records to PostgreSQL (Step 11–12 rollback — worst-case contingency):**
   - Put app briefly into maintenance mode to stop new PostgreSQL writes.
   - Export delta records created/modified after cutover timestamp `T_cutover` from PostgreSQL (`appointments`, `clinical_records`, `clinical_record_audit_log`, `appointment_audit_log`, `portal_account_audit_log`, `payments`, `payment_audit_log`, `ip_daily_bookings`, active sessions) to an audit recovery bundle before reverting to SQLite so post-cutover clinical/payment records are manually or script-reconciled rather than orphaned.
   - Note: Keep PostgreSQL target intact offline for forensic diagnosis; never overwrite SQLite backup archives.
