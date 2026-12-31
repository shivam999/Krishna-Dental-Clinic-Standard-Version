# Krishna Dental Clinic — Stage 6 Data Migration & Reconciliation Report
## Isolated PostgreSQL 18 (`127.0.0.1:55433`) Rehearsal Execution Summary

**Status:** Isolated Rehearsal & Final Closure Audit Completed (Stop-Before-Cutover Gate Active)  
**Source Database Preserved:** `data/clinic-bookings.sqlite` (`147,456` bytes, SHA-256 `31a5bde42d875d9f809e93cbbb6740dbee7544997b4f112aebeb5eae8286f7a9`, unmodified; `-wal` `0` bytes)  
**Rehearsal Target:** Isolated scratch PostgreSQL `18.4` on `127.0.0.1:55433` (disposable databases `kdc_stage6_rehearsal` and `kdc_stage6_suite_pg`)  
**Legacy Windows PostgreSQL (`:5432`) & Production / Staging:** Untouched (zero connections, zero modifications)

---

## 1. Delivered Stage 6 Migration Artifacts

| Artifact | Purpose |
| :--- | :--- |
| [`server/migration/types.ts`](../server/migration/types.ts) | 9-table topological DAG (`MIGRATION_TABLE_ORDER`), normalized row contracts, snapshot/target identities (`sha256` + `walSha256`), reject log entries, checkpoint v1, and 12-point reconciliation report types (`netCollectedPaise`, `dedupAppointment*`, `invariantViolations`). |
| [`server/migration/validateSqliteSource.ts`](../server/migration/validateSqliteSource.ts) | Strictly read-only (`DatabaseSync(..., { readOnly: true })`) snapshot inspector (SHA-256 + `walSha256` + active WAL detector), strict schema/date/enum/JSON/`scrypt:`/paise/payment-invariant/FK/slot-conflict/CI-account validator, and PII/secret-redacted JSONL reject logger (`writeRedactedRejectLog`). |
| [`server/migration/migrateSqliteToPostgres.ts`](../server/migration/migrateSqliteToPostgres.ts) | Topological loader supporting `--dry-run`, `--validate-only`, `--execute`, `--resume`, `--allow-non-empty-wal`, `--force-overwrite-config`, pre-flight conflict guards, `ON CONFLICT ... DO UPDATE ... WHERE (...) IS DISTINCT FROM (...)` on 8 mutable tables, append-only `ON CONFLICT (id) DO NOTHING` on `payment_audit_log`, atomic checkpoints, `MIGRATION_DATABASE_URL` schema/RLS verification, and `onBeforeBatchCommit`/`onAfterBatchCommit` hooks. |
| [`server/migration/reconcileDatabases.ts`](../server/migration/reconcileDatabases.ts) | Independent 12-point `BEGIN READ ONLY` verifier comparing SQLite and PostgreSQL across row counts, primary-key sets, deterministic canonical row SHA-256 digests, status/notification totals, exact integer paise sums (gross/refunded/net/dedup outstanding), payment audit/clinical FK integrity, auth hash parity, expired session exclusion, and confirmed slot uniqueness. |
| [`server/migration/cli.ts`](../server/migration/cli.ts) | Sanitized CLI runner supporting `--sqlite`, `--dry-run`, `--validate-only`, `--execute`, `--resume`, `--batch-size`, `--checkpoint`, `--rejects`, `--include-expired-sessions`, `--allow-non-empty-wal`, `--force-overwrite-config`, `--reconcile`, and `--json`. |
| [`tests/sqliteToPostgresMigration.test.ts`](../tests/sqliteToPostgresMigration.test.ts) | Automated coverage for workspace read-only inspection, negative validation & PII/secret redaction, financial gross/net/dedup regression, WAL guard, `desk_config` overwrite protection, and full 9-table PG18 rehearsal (pre/post-commit crash recovery, `xmin`/`ctid` idempotency, 12-point reconciliation, `kdc_app` production HTTP verification). |

---

## 2. Pre-Migration Snapshot, Target & Schema Verification

### 2.1 Workspace SQLite Copy Rehearsal (`Part A` — CLI Dry-Run & Execute)
- **Source Snapshot Identity:**
  - Read-only disposable copy of `data/clinic-bookings.sqlite`: `147,456` bytes
  - SHA-256 digest: `31a5bde42d875d9f809e93cbbb6740dbee7544997b4f112aebeb5eae8286f7a9`
  - Active non-empty WAL bytes: `0`
- **Target Identity:**
  - Sanitized target: `127.0.0.1:55433/kdc_stage6_rehearsal`
  - Engine version: PostgreSQL `18.4`
  - Migration role (`MIGRATION_DATABASE_URL`): `postgres` (with `verifyPgSchemaAndPrivileges(..., { enforceLeastPrivilege: false, verifyPortalTables: true })` verifying all 9 RLS tables and `NOBYPASSRLS` on runtime `kdc_app`)
  - Runtime role (`DATABASE_URL`): least-privilege `kdc_app`
- **Target Schema Verification:**
  - `schemaVerification.ok = true`
  - Verified tables (`9/9`): `appointments`, `clinical_records`, `desk_config`, `desk_sessions`, `ip_daily_bookings`, `payment_audit_log`, `payments`, `portal_accounts`, `portal_sessions`
  - Verified RLS-enabled tables (`9/9`): all 9 tables listed above
  - Verified active-slot partial unique index: `idx_appointments_active_slot`
- **Workspace Copy CLI Dry-Run (`runId: 1c6307f4-19c3-4525-a0bb-783cb5ff5d7a`, `506 ms`):**
  - Source counts: `appointments=1`, `ip_daily_bookings=1`, `desk_config=1`, remaining 6 tables `0`
  - `validation.ok = true`, `rejects = 0`, `duplicateSlotConflicts = 0`, `duplicateAccountConflicts = 0`, `missingTables = []`, `batchesCommitted = 0`
- **Workspace Copy CLI Execute + Reconciliation (`runId: b8196cd5-db45-422f-92f7-38da49302f46`, `644 ms`):**
  - Migrated counts: `appointments=1`, `ip_daily_bookings=1`, `desk_config=1`, remaining 6 tables `0`
  - `batchesCommitted = 3`
  - All `12/12` reconciliation checks passed (`reconciliation.ok = true`, `confirmed=0`, `completed=0`, `cancelled=1`, `deskConfigHash=c24202e5bb29986c...`, zero orphans).

---

## 3. Populated 9-Table Clinic Fixture Rehearsal (`Part B` — Crash/Resume & Idempotency)

After clean truncation of `kdc_stage6_rehearsal`, a populated SQLite clinic fixture covering all 9 tables was migrated:
- **Fixture Snapshot Identity:** `147,456` bytes, SHA-256 `3c04e00a64d80828278c4690172c5f78db00fb31c569b3cca515a33075d424fb`, `walBytes = 0`.
- **Dry-Run (`runId: 30bee502-9d6d-49ad-9856-b56ce80bd2d8`, `545 ms`):** `validation.ok = true`, `0` rejects, `0` conflicts, `batchesCommitted = 0`, excluded expired sessions (`desk_sessions=1`, `portal_sessions=1`).
- **Multi-Boundary Interrupted Runs + Checkpoint Resume (`runId: 7eba9f13-c38f-4781-b0e1-43392f56677e`, `721 ms`):**
  1. Simulated **pre-commit failure** in `appointments` batch 1 (`batchSize = 2`), saving partial-table checkpoint progress (`appointments` batch 0 committed).
  2. Resumed (`batchSize = 1`) through `clinical_records`, then injected a **post-commit / pre-checkpoint failure** immediately after `payments` batch 0 committed (`onAfterBatchCommit`), leaving the PG batch committed while the checkpoint cursor remained at row 0 of `payments`.
  3. Resumed again — replaying `payments` batch 0 idempotently with zero errors — then injected a **pre-commit failure** on `payments` batch 1 (`onBeforeBatchCommit`).
  4. Final resume (`resumedFromCheckpoint = true`) committed the remaining `6` batches through `payments` and `payment_audit_log`.
- **Idempotent Second Full Execute (`runId: c6a1b732-77d0-43da-be4e-6fb936c7ecd8`, `720 ms`):**
  - Re-ran complete `--execute` (`13` batches committed) over the already-populated PostgreSQL target with `0` duplicate-key errors, identical post-migration checksums, and verified identical PostgreSQL system tuple columns (`xmin`, `ctid`) on `payments` and `payment_audit_log` (`0` unnecessary heap/tuple rewrites).
  - Verified `--force-overwrite-config` protection: changing `desk_config` in SQLite is rejected cleanly by default on pre-flight conflict detection and updates only when `forceOverwriteConfig: true` is passed explicitly.

### 3.1 Migration Table Metrics & Canonical SHA-256 Parity (All 9 Tables)

| Table (Topological Order) | SQLite Total | SQLite Eligible | Migrated / Target Rows | Skipped / Rejected | Canonical SHA-256 Matched (Source == Target) |
| :--- | :---: | :---: | :---: | :---: | :--- |
| `appointments` | 4 | 4 | 4 | 0 | `f44aac31061d438a02473277ff49850b53823da02a799e6bafe81fa43ec9efc0` |
| `ip_daily_bookings` | 2 | 2 | 2 | 0 | `f7cd683171f3a08ad9239a06099bb57b75624cd91a2edcfc5cd294f8c3411eca` |
| `desk_config` | 1 | 1 | 1 | 0 | `cd5afcbdd6eb5472f77f460a3ff866538352ce9d3052b89fa9a828d853cd676b` |
| `portal_accounts` | 3 | 3 | 3 | 0 | `31871d016008c0dd0abb392b3d1a95fb60d36389982a8c8db9926e60e1455906` |
| `desk_sessions` | 2 | 1 | 1 | 1 expired excluded | `8519e3ee734d0c5b40db9972cc9f01a49c1545ad988fd4906bb4a3f435fc2b40` |
| `portal_sessions` | 2 | 1 | 1 | 1 expired excluded | `6024f29432ae7620522d8075aa8379799b54dcb9c8d711ef687bd0a18027f9dd` |
| `clinical_records` | 2 | 2 | 2 | 0 | `fd548fd4f0585fe86c1ccbe2d45c69e3a1ae385933846037efa4363aac272746` |
| `payments` | 3 | 3 | 3 | 0 | `7b61a0d5f9170b4dbb41777edb99f50f7648171b26a552a2918d3ba3e414c8de` |
| `payment_audit_log` | 4 | 4 | 4 | 0 | `11683e937ac7de4b2989d3044b1ee3400ecf143f204f6e59a8bfce3d9645b7b5` |

---

## 4. Twelve-Point Reconciliation Results (`reconciliation.ok = true`)

Executed under PostgreSQL `BEGIN READ ONLY` with `SET LOCAL statement_timeout = '30000ms'` (`checkedAtIso: 2026-12-13T18:13:32.249Z`):

| # | Check Name | Status | Observed Result |
| :---: | :--- | :---: | :--- |
| 1 | Row counts across all 9 tables | **PASS** | `9/9` eligible SQLite row counts match PostgreSQL target counts. |
| 2 | Primary-key set equality | **PASS** | `0` missing PKs and `0` extra PKs across all 9 tables. |
| 3 | Canonical per-table SHA-256 checksums | **PASS** | Deterministic normalized JSON digests match verbatim across all 9 tables. |
| 4 | Appointment status breakdown totals | **PASS** | `confirmed=1`, `completed=2`, `cancelled=1` (matches SQLite == PostgreSQL). |
| 5 | Notification boolean totals | **PASS** | `clinic_notified=1`, `patient_notified=1` (`INTEGER 0/1` mapped to `BOOLEAN`). |
| 6 | Payment ledger exact integer paise totals & accounting parity | **PASS** | `count=3`, `total_bill_paise=2200000`, `amount_paid_paise=1950000` (gross pre-refund), `refunded_paise=250000`, `net_collected_paise=1700000`, `outstanding_balance_paise=500000`, `dedup_bill=2200000`, `dedup_outstanding=500000`, `invariant_violations=0`; modes `Cash=1, UPI=1, Card=1`; statuses `Paid=1, Partially Paid=2, Pending=0, Refunded=0`. |
| 7 | Payment audit trail integrity | **PASS** | `rows=4`, `orphans=0` (all referenced payments exist). |
| 8 | Clinical records parity & FK integrity | **PASS** | `rows=2`, `orphans=0` (including historical retention-preserved `2025-02-15` paid visit). |
| 9 | Portal accounts role/active/permissions & scrypt hash parity | **PASS** | `accounts=3` (non-env manual account + env staff/doctor), `matched=true`. |
| 10 | Expired session exclusion & active session parity | **PASS** | `desk_active=1`, `portal_active=1`, `expired_in_target=0`. |
| 11 | Desk passcode config hash parity | **PASS** | `entries=1`, verbatim SHA-256 `5f0d9e8a779db674...` (`5f0d9e8a779db67419f869e3b0641a6719b421e9e1b7a972d5e726b1ed49489e`). |
| 12 | Zero-orphan referential integrity & confirmed slot uniqueness | **PASS** | `orphanClinicalRecords=0`, `orphanPayments=0`, `orphanPaymentAuditLogs=0`, `orphanPortalSessions=0`, `duplicateConfirmedSlots=0`. |

> **Financial Accounting Definition Confirmed (Check 6 Audit):** Across SQLite ([`server/portalDb.ts`](../server/portalDb.ts)) and PostgreSQL ([`PostgresPortalRepository.ts`](../server/db/postgres/PostgresPortalRepository.ts)), `payments.amount_paid_paise` records **gross** collected funds received prior to refunds (`processPaymentRefund` keeps `amount_paid_paise` constant, increments `refunded_paise`, and recalculates `outstanding_balance_paise`). Thus `netCollectedPaise = confirmed_received ? max(0, amount_paid_paise - refunded_paise) : 0` (`1,950,000 - 250,000 = 1,700,000` paise = `₹17,000`), and `total_bill_paise (2,200,000) - net (1,700,000) = outstanding_balance_paise (500,000)` paise (`₹5,000`). Multi-installment appointments deduplicate `total_bill_paise` once per `appointment_id` (`dedupAppointmentBillPaise`, `dedupAppointmentOutstandingPaise`).

### 4.1 Post-Migration Runtime Verification (`kdc_app`, `NODE_ENV=production`)
Booted [`server.ts`](../server.ts) against `127.0.0.1:55433/kdc_stage6_rehearsal` using least-privilege `kdc_app` (and strict TLS CA verification):
- Verified `GET /healthz` returned `200 OK` and `GET /api/appointments/availability` reflected the migrated confirmed slot.
- Verified migrated non-env manual `portal_accounts` (`scrypt:` hash preserved verbatim) authenticated cleanly across `server.ts` HTTP login even without matching env seed vars, while migrated active session cookies remained valid and expired session cookies were rejected (`401`).
- Verified `/api/portal/payments` returned exact ledger totals (`totalCollected=17000` INR net of `2500` INR refund), `/api/portal/payments/:id/audit` preserved the audit trail, and `/api/portal/doctor/clinical-records?date=2026-12-21` returned the migrated clinical chart.

---

## 5. Closure Audit Safeguards, Rejected-Record Classifications & Redaction Verification

Validated in [`tests/sqliteToPostgresMigration.test.ts`](../tests/sqliteToPostgresMigration.test.ts) against malformed fixtures, financial edge cases, and non-empty SQLite WAL states:
- **WAL Integrity Guard & Enforcement:** `inspectSqliteSnapshotIdentity` detects non-empty `-wal` bytes (`walPresent=true`, `walBytes > 0`) and computes `walSha256`. `execute` mode now **refuses** migration against a non-empty `-wal` unless `allowNonEmptyWal` (`--allow-non-empty-wal`) is explicitly supplied, and checkpoint resumes reject any drift in either `.sqlite` SHA-256 or `-wal` SHA-256.
- **Explicit Validation Failures (Zero Silent Drops):** All 3 injected invalid records blocked execution and emitted typed classifications:
  - `appointments:INVALID_VISIT_DATE` (non-existent calendar date `2026-02-30`)
  - `portal_accounts:INVALID_SCRYPT_HASH` (non-`scrypt:` plaintext secret format)
  - `clinical_records:ORPHAN_APPOINTMENT_FK` (child row referencing rejected appointment)
- **Financial Regression Verification:** Verified unit regression covering gross `amount_paid_paise`, `refunded_paise`, `netCollectedPaise`, multi-installment per-appointment bill deduplication, and `Pending` invoice invariants (`invariantViolations = 0`).
- **Redaction Guarantee:** Verified `writeRedactedRejectLog` wrote machine-readable JSONL containing only `{ table, primaryKey, reasonCode, detail }` and zero patient names, phone numbers, clinical notes, or password material.

---

## 6. Verification Command Results (Post-Final-Edit)

| Check | Outcome | Observed Counts / Notes |
| :--- | :---: | :--- |
| Workspace SQLite integrity check | **PASS** | `data/clinic-bookings.sqlite` SHA-256 `31A5BDE42D875D9F809E93CBBB6740DBEE7544997B4F112AEBEB5EAE8286F7A9` unchanged; `-wal` `0` bytes. |
| `npm run lint` (`tsc --noEmit`) | **PASS** | `0` TypeScript errors. |
| `npm run build` (`vite build`) | **PASS** | `1949` modules transformed cleanly. |
| Default local suite (`npx tsx --test tests/*.test.ts`) | **PASS** | `50` tests: `43 passed, 0 failed, 7 skipped` (`duration_ms 18672.84`), Postgres live tests cleanly skipped when unconfigured. |
| Full live PG18 (`127.0.0.1:55433`) suite across all 11 test files | **PASS** | `50` tests: `50 passed, 0 failed, 0 skipped` (`duration_ms 42210.46`). |

---

## 7. Unresolved / Deferred Items Before Staging & Production Cutover

As authorized by the Stage 6 isolation boundary (no staging or production connections were opened), the following environment checks remain to be executed during a subsequent **staging dry-run window**:
1. **Supavisor Transaction Mode (`:6543`) Runtime Verification:** Live latency, connection-pool churn, and query-path verification against the managed Supabase/Supavisor Transaction Mode endpoint on port `6543` (`statement` timeout behavior & `prepare: false` / unnamed statements under real pooled multiplexing).
2. **Production TLS Redis (`rediss://`) Verification:** Multi-replica `RateLimiter` and `RetentionScheduler` verification against the actual managed `rediss://` TLS Redis endpoint with production CA/ACL credentials (local Stage 5B security remediation tested multi-replica coordination against a local RESP/Redis harness).
3. **Cold Maintenance Snapshot Window Check:** Verification during the planned cutover maintenance window that `SIGTERM` flushes `PRAGMA wal_checkpoint(TRUNCATE)` cleanly (`walBytes = 0`) before capturing the final frozen production SQLite snapshot.
