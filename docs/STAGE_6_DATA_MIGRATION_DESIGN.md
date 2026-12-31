# Krishna Dental Clinic — Stage 6 Data Migration Design
## Phase 2–5 Specification: Mapping, Idempotent Runner, Reconciliation & Production Pool Readiness

**Status:** Implemented, Closure-Audited & Isolated PG18 Rehearsal Verified (Pending Staging `:6543`/`rediss://` Dry-Run & Cutover Authorization)  
**Source Engine:** SQLite (`node:sqlite`, `BOOKINGS_DB_PATH` / `data/clinic-bookings.sqlite`)  
**Target Engine:** PostgreSQL 18 / Supabase (`supabase/migrations/0001..0005`: `0001` $\rightarrow$ `0002` $\rightarrow$ `0003` $\rightarrow$ `0004` $\rightarrow$ `0005`)

---

## 1. Phase 2 — Source-to-Target Data Mapping & Edge-Case Rules

### 1.1 Dependency-Ordered Migration DAG (Foreign-Key Safe)
Tables MUST be migrated in strict topological order (parents before children):

1. **Tier 0 (Independent Parents / Config):**
   - `appointments`
   - `ip_daily_bookings`
   - `desk_config`
   - `portal_accounts`
2. **Tier 1 (Children of Tier 0):**
   - `desk_sessions` (no FK; filtered to non-expired active sessions unless `--include-expired-sessions`)
   - `portal_sessions` (FK -> `portal_accounts.id` `ON DELETE CASCADE`; filtered to active sessions & existing `account_id`)
   - `clinical_records` (FK -> `appointments.id` `ON DELETE RESTRICT` per `0004_phase0_clinical_retention_fk.sql`)
   - `payments` (FK -> `appointments.id` `ON DELETE RESTRICT`)
3. **Tier 2 (Children of Tier 1):**
   - `payment_audit_log` (FK -> `payments.id` `ON DELETE RESTRICT`)

> **Important Interaction with Retention Policy:** Even if `appointments.visit_date` is older than `RETENTION_DAYS`, any appointment referenced by `clinical_records` or `payments` **must be migrated in Tier 0** first so foreign keys on `clinical_records` and `payments` succeed cleanly.

---

### 1.2 Column-by-Column Type & Semantic Mapping Matrix

| Table | Column(s) | SQLite Type / Value | PostgreSQL Type | Transformation / Validation Rule |
| :--- | :--- | :--- | :--- | :--- |
| **`appointments`** | `id`, `patient_name`, `patient_phone`, `visit_reason`, `time_slot`, `slip_code` | `TEXT` | `TEXT` | Trim/preserve verbatim; verify non-empty; check uniqueness (`id`, `slip_code`). |
| | `patient_age`, `patient_gender`, `patient_city`, `patient_state` | `TEXT \| NULL` | `TEXT \| NULL` | Preserve `NULL` cleanly; normalize empty string `''` -> `NULL` if present (`bookingsDb` stores `null`). |
| | `patient_email` *(optional, `0005`)* | `TEXT \| NULL` *(or absent in legacy pre-0005 SQLite)* | `TEXT \| NULL` | Missing column, `NULL`, `""`, and whitespace-only strings normalize to `null`; non-empty addresses trim leading/trailing whitespace on both extraction and reconciliation without overwriting differing non-empty emails. |
| | `notes`, `clinic_notify_channels` | `TEXT` (`NOT NULL DEFAULT ''`) | `TEXT NOT NULL DEFAULT ''` | Coerce unexpected `NULL` -> `''`. |
| | `status` | `TEXT` | `TEXT` (`CHECK`) | Must belong to `{'confirmed', 'completed', 'cancelled'}`; reject invalid row. |
| | `visit_date` | `TEXT` | `TEXT` (`~ '^\d{4}-\d{2}-\d{2}$'`) | Validate strict `YYYY-MM-DD` calendar date before insert (PG `CHECK` rejects malformed dates). |
| | `slot_start_minutes` | `INTEGER` | `INTEGER` (`0..1439`) | Verify finite integer in `0..1439`. |
| | `slip_expires_at` | `INTEGER` (epoch ms) | `BIGINT` (`int8`) | Validate integer (`0 <= n <= Number.MAX_SAFE_INTEGER`); pass as string/integer parameter cleanly for `pg` `int8`. |
| | `clinic_notified`, `patient_notified` | `INTEGER` (`0 \| 1`) | `BOOLEAN` (`NOT NULL`) | Explicit conversion `Number(val) === 1` -> `true`, `0` -> `false`. |
| | `created_at`, `updated_at` | `TEXT` (ISO-8601 UTC) | `TIMESTAMPTZ` | Parse via `Date.parse()`, normalize with `.toISOString()` (`UTC Z`); reject unparseable timestamps. |
| **`ip_daily_bookings`** | `ip_hash` | `TEXT` (`64`-hex SHA-256) | `TEXT` | Preserve verbatim (`v1` SHA-256 hashes remain readable via PostgreSQL `computeIpHashCandidates` `ANY(readHashes)`). |
| | `booking_date` | `TEXT` | `TEXT` (`~ '^\d{4}-\d{2}-\d{2}$'`) | Validate strict `YYYY-MM-DD`; skip expired quota rows older than `7` days only if safe (or migrate all valid rows so reconciliation matches 1:1, recommended: **migrate all valid rows**, let retention purge afterward). |
| | `count` | `INTEGER` | `INTEGER` (`>= 0`) | Assert integer `>= 0`. |
| | `updated_at` | `TEXT` | `TIMESTAMPTZ` | Validate & normalize ISO-8601 UTC. |
| **`desk_config`** | `key`, `value` | `TEXT` | `TEXT` | Preserve verbatim. If `key === 'desk_passcode_hash'`, verify `scrypt:<32-hex>:<128-hex>` format; **NEVER re-hash or overwrite existing target hash unless `--force-overwrite-config` is explicitly passed.** |
| | `updated_at` | `TEXT` | `TIMESTAMPTZ` | Validate & normalize ISO-8601 UTC. |
| **`desk_sessions`** | `session_id_hash` | `TEXT` (SHA-256 hex) | `TEXT` | Filter `expires_at > snapshotNowMs` (exclude dead sessions cleanly). Preserve `session_id_hash` verbatim. |
| | `expires_at` | `INTEGER` | `BIGINT` | Safe integer check (`> snapshotNowMs`). |
| | `created_at` | `TEXT` | `TIMESTAMPTZ` | ISO-8601 UTC normalization. |
| **`portal_accounts`** | `id`, `username`, `display_name` | `TEXT` | `TEXT` | Preserve verbatim. Check pre-existing case-insensitive collision on `LOWER(username)` and `LOWER(email)` before insert! |
| | `email` | `TEXT \| NULL` | `TEXT \| NULL` | Preserve `NULL`; normalize whitespace-only `""` -> `NULL` (avoid sparse email index conflicts if malformed). |
| | `role` | `TEXT` | `TEXT` (`'staff' \| 'doctor'`) | Validate `'staff' \| 'doctor'`. |
| | `password_hash` | `TEXT` | `TEXT` | Assert valid `scrypt:<salt>:<derived>` format; **preserve hash verbatim (zero re-hashing)**. |
| | `permissions_json` | `TEXT` (JSON object) | `TEXT` | Validate `JSON.parse()` succeeds and produces valid boolean `PortalPermissions` keys (`canRecordPayments`, etc.); serialize canonical/verbatim string. |
| | `active` | `INTEGER` (`0 \| 1`) | `BOOLEAN` | Explicit `Number(val) === 1` -> `true`. |
| | `created_at`, `updated_at` | `TEXT` | `TIMESTAMPTZ` | ISO-8601 UTC normalization. |
| **`portal_sessions`** | `session_id_hash`, `account_id`, `role` | `TEXT` | `TEXT` | Filter `expires_at > snapshotNowMs`; verify parent `account_id` exists in migrated/target `portal_accounts` and matches `active = TRUE`. |
| | `expires_at`, `created_at` | `INTEGER` / `TEXT` | `BIGINT` / `TIMESTAMPTZ` | Safe integer + ISO-8601 UTC normalization. |
| **`clinical_records`** | `id`, `appointment_id`, `patient_name`, `patient_phone`, `chief_complaint`, `clinical_notes`, `treatment_plan`, `follow_up_date`, `updated_by_account_id`, `updated_by_name` | `TEXT` / `TEXT \| NULL` | `TEXT` / `TEXT \| NULL` | Verify FK `appointment_id` exists; validate optional `follow_up_date` if non-null; preserve empty-string vs `NULL` parity (`''` for NOT NULL columns, `null` for `follow_up_date`). |
| | `created_at`, `updated_at` | `TEXT` | `TIMESTAMPTZ` | ISO-8601 UTC normalization. |
| **`payments`** | `id`, `receipt_number`, `appointment_id`, `patient_name`, `appointment_date`, `treatment_description`, `payment_mode`, `payment_status`, `transaction_ref`, `recorded_by_*`, `idempotency_key` | `TEXT` / `TEXT \| NULL` | `TEXT` / `TEXT \| NULL` | Check `appointment_id` FK; normalize empty string `idempotency_key` -> `NULL` if ever `''` (keeps sparse uniqueness safe); validate enum values; verify `total_bill_paise > 0`, `amount_paid_paise >= 0`, `outstanding_balance_paise >= 0`, `refunded_paise >= 0`. |
| | `confirmed_received` | `INTEGER` (`0 \| 1`) | `BOOLEAN` | Explicit `Number(val) === 1`. |
| | `payment_at`, `created_at`, `updated_at` | `TEXT` | `TIMESTAMPTZ` | ISO-8601 UTC normalization. |
| **`payment_audit_log`** | `id`, `payment_id`, `action`, `actor_account_id`, `actor_username`, `actor_role`, `details_json` | `TEXT` | `TEXT` | Verify `payment_id` FK; validate `actor_role IN ('staff', 'doctor')`; validate `JSON.parse(details_json)` parses cleanly. |
| | `created_at` | `TEXT` | `TIMESTAMPTZ` | ISO-8601 UTC normalization. |

### 1.3 Critical Data Anomaly & Conflict Policies
1. **Multiple Confirmed Appointments on Same `(visit_date, slot_start_minutes)`:**
   - Pre-flight check scans SQLite for duplicate `status = 'confirmed'` slots before writing anything. Halts migration (`fail-fast`) and logs exact offending IDs unless resolved in source data first.
2. **`portal_accounts` Seeded (`acct-env-*`) Collisions:**
   - On target PostgreSQL, if `syncConfiguredPortalAccounts` ran during staging tests before migration, `acct-env-staff` / `acct-env-doctor` (or matching lowercase `username`/`email`) may already exist.
   - Policy: **Pre-flight account ownership check**. If the target database already has non-empty conflicting `portal_accounts` rows that differ from source, fail cleanly with actionable diagnostics (staging scratch DB should start clean post-schema-migration `0001..0005` before data import, OR use `--on-conflict=verify-identical` rather than silently overwriting credentials).
3. **`payment_audit_log` & `payments` Financial Integrity & Accounting Definition:**
   - **Authoritative Business Definition (`server/portalDb.ts` & `PostgresPortalRepository.ts`):**
     - `payments.amount_paid_paise` stores **GROSS** collected funds received for that receipt **before** any refunds. `processPaymentRefund` never mutates `amount_paid_paise`; it accumulates refunds in `refunded_paise` and recalculates `outstanding_balance_paise`.
     - **Net collected per receipt:** `confirmed_received ? max(0, amount_paid_paise - refunded_paise) : 0`.
     - **Multi-installment appointment balance:** Each receipt stores `total_bill_paise` of the appointment (`SUM(total_bill_paise)` across receipts counts multiple installments separately), so aggregate billing (`summarizePayments`, `getAppointmentBillingSnapshot`, and reconciler `dedupAppointmentBillPaise` / `dedupAppointmentOutstandingPaise`) deduplicates `total_bill_paise` once per `appointment_id`.
     - **Stage 6 Rehearsal Accounting Formula (1 receipt/appointment, 3 receipts):** `total_bill_paise (2,200,000) - (gross amount_paid_paise (1,950,000) - refunded_paise (250,000)) = outstanding_balance_paise (500,000)`, where net collected = `1,700,000` paise (`₹17,000`).
   - Verify pre-insert: `refunded_paise <= amount_paid_paise`, `Pending` invoices have `amount_paid_paise = 0` and `confirmed_received = false`, `Refunded` status satisfies `refunded_paise == amount_paid_paise`, and non-negative integer amounts. Flag any pre-existing anomaly before loading.
4. **No Patient Data in `kdc_app` Logs:**
   - Reject logs and console summaries must NEVER print raw PII (`patient_name`, `patient_phone`, `clinical_notes`), passcode hashes, `session_id_hash`, or database URLs — identify records solely by primary key `id`, table name, and error classification!

---

## 2. Phase 3 — Migration Role & Tooling Design

### 2.1 Execution Role Separation (`MIGRATION_DATABASE_URL` vs. `DATABASE_URL`)
- **Application Runtime Role (`kdc_app`):** Cannot update `desk_config`, cannot bypass RLS cleanly if policies restrict, has a `5000ms` `statement_timeout`, and lacks `DELETE` on financial ledger tables. **`kdc_app` is strictly preserved as the runtime role for `server.ts`.**
- **Migration Runner Role:** Connects via explicit `MIGRATION_DATABASE_URL` (e.g., Supabase direct session connection / owner role `postgres` or dedicated offline role `kdc_migrator` with `BYPASSRLS` + `INSERT, UPDATE, SELECT` on all 12 tables, **never** granted to the running web application).
- **Target Pre-Flight Verification:** Before inserting a single row, verify target PostgreSQL has migrations `0001` through `0006` applied (all 12 tables, columns including `appointments.patient_email`, `ON DELETE RESTRICT` on `clinical_records`, `idx_appointments_active_slot`, RLS enabled, exact SELECT/INSERT policies on the three new audit tables, and `kdc_app` least-privilege grants still intact).

### 2.2 Implemented Utility Architecture (`server/migration/`)
Implemented modules under `server/migration/` (strictly separate from runtime request handlers and `DATABASE_URL` / `kdc_app`):
- `server/migration/types.ts` — Shared row types, CLI flags, rejection/audit records, checkpoint v1 structure (including `sourceSha256`, `walSha256`, `snapshotNowMs`), and reconciliation summary interfaces.
- `server/migration/validateSqliteSource.ts` — Read-only (`DatabaseSync(..., { readOnly: true })`) pre-flight scanner verifying WAL readiness (computing `walSha256` and warning if non-empty `-wal` exists), validating every row against PostgreSQL CHECK/NOT NULL/FK/JSON/scrypt/date/payment-status invariants, and detecting duplicate unique keys prior to touching PostgreSQL.
- `server/migration/migrateSqliteToPostgres.ts` — Core resumable, transactional batch migrator:
  - **Modes & Safety Flags:**
    - `--dry-run` (validates full source dataset, verifies target PostgreSQL schema & `kdc_app` role safety, runs pre-flight conflict checks, writes **zero** target rows)
    - `--validate-only` (validates source + compares against existing target counts/checksums without mutating data)
    - `--execute` (performs ordered transactional batch upserts; refuses non-empty `-wal` unless `--allow-non-empty-wal` is explicitly supplied, and refuses overwriting differing pre-existing `desk_config` values unless `--force-overwrite-config` is supplied)
    - `--resume <checkpoint-file>` (resumes from persisted row offset cursor cleanly after verifying `sourceSha256`, optional `walSha256`, and `targetIdentity`)
  - **Idempotent Upsert Semantics (Zero Unintended Updates):**
    - Mutable tables use `INSERT INTO public.<table> (...) VALUES (...) ON CONFLICT (<pk>) DO UPDATE SET ... WHERE (...) IS DISTINCT FROM (...)` inside per-batch transactions (`SET LOCAL statement_timeout = '30000ms'`), preventing tuple updates when identical rows already exist in PostgreSQL.
    - Append-only `payment_audit_log`, `clinical_record_audit_log`, `appointment_audit_log`, and `portal_account_audit_log` use `ON CONFLICT (id) DO NOTHING`, paired with pre-flight verification that any matching existing `id` matches source verbatim (`0` silent overwrites or duplicates).
  - **Batching & Checkpoints:** Configurable batch size (default `250` rows/tx), persisting cursor checkpoint atomically (`temp` + `renameSync`). Because SQLite rows are ordered deterministically by primary key, each PG batch commits atomically, and replaying an already-committed batch on pre-checkpoint failure incurs `0` skips, `0` duplicates, and `0` tuple updates, checkpoint/data convergence is preserved across failures at any batch boundary.
  - **Redacted Reject Log:** Any malformed row encountered during validation writes `{ table, primaryKey, reasonCode, detail }` (zero PII, zero secrets) to `<rejects.jsonl>` and aborts via `MigrationValidationFailureError`.
- `server/migration/reconcileDatabases.ts` — Independent read-only verifier querying SQLite (`readOnly: true`) and PostgreSQL (`BEGIN READ ONLY`) side by side.
- `server/migration/cli.ts` — CLI entrypoint invoked explicitly via `npx tsx server/migration/cli.ts ...`, guaranteeing sanitized error output via `sanitizeLogMessage()` on any exception.

---

## 3. Phase 4 — Post-Migration Reconciliation & Determinism Design

Every executed migration and rehearsal concludes by running the reconciler across **all 12 verification dimensions**:

1. **Row Counts per Table:** Exact SQLite count vs. PostgreSQL count across all 12 tables (accounting explicitly for intentionally excluded expired `desk_sessions` / `portal_sessions`; the three audit tables are empty when absent in pre-0006 sources).
2. **Primary-Key Set Equality:** Ordered PK digest / missing-PK & extra-PK set diff for all 12 tables (`appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`, `portal_accounts`, `portal_sessions`, `clinical_records`, `payments`, and all four audit logs).
3. **Canonical Deterministic Row Checksums (SHA-256):** For each table, compute a deterministic per-row canonical JSON string sorted by PK (`id` / composite PK) using normalized UTC ISO timestamps, normalized booleans (`true`/`false`), normalized integer/bigint strings, and SHA-256 hash streams independently from SQLite and PostgreSQL, verifying digest equality (`sourceSha256 === targetSha256`).
4. **Appointment Status Totals:** Group-by `status` (`confirmed`, `completed`, `cancelled`) counts match verbatim.
5. **Notification Boolean Totals:** `SUM(clinic_notified::int)` and `SUM(patient_notified::int)` match verbatim.
6. **Payment Financial Totals (Exact Integer Paise & Accounting Parity):** `COUNT(*)`, `SUM(total_bill_paise)`, gross `SUM(amount_paid_paise)`, net collected `SUM(confirmed_received ? max(0, amount_paid_paise - refunded_paise) : 0)`, `SUM(outstanding_balance_paise)`, `SUM(refunded_paise)`, appointment-deduplicated `dedupAppointmentBillPaise` / `dedupAppointmentOutstandingPaise`, per-`payment_mode`/`payment_status` aggregates, and `invariantViolations = 0` match verbatim (`0` rounding/floating-point tolerance).
7. **Audit Trail Integrity:** Counts match for all four append-only audit logs; payment and appointment audit rows link to their parents, clinical audit rows match both clinical record and appointment, and portal audit actor/target IDs exist.
8. **Clinical Record FK Parity:** Clinical record count matches and there are `0` orphan appointment references; clinical audit record/appointment pairs match.
9. **Portal Accounts Role & Active Parity:** Group-by `(role, active)` counts match, `permissions_json` deep-equality check passes, and `scrypt:` hash digest prefix parity holds.
10. **Session Expiration Parity:** Zero expired sessions (`expires_at <= snapshotNowMs`) copied into PostgreSQL; active non-expired session hashes match 1:1.
11. **Desk Passcode Config Checksum:** Exact SHA-256 equality on `desk_config.value` (`desk_passcode_hash`).
12. **Zero-Orphan Foreign Key & Partial-Index Audit:** Verify `0` duplicate active confirmed slots and `0` broken references across all business and audit relationship edges.

---

## 4. Phase 5 — Verification Status: Local Verified vs. Pending Staging Readiness

### 4.1 Existing Local Evidence and Current Gap
- Earlier isolated PostgreSQL rehearsals covered migrations `0001`–`0005` and the original nine data tables. They do **not** validate migration `0006` or the three new audit histories.
- Current local tests validate source extraction for all 12 tables (including audit rows and pre-0006 compatibility), schema verifier policy expectations, role permissions, and SQLite HTTP flows. They do not execute the latest 12-table ETL against PostgreSQL because no isolated test database URL is configured.
- The previous `0001`–`0005` live rehearsal must not be treated as evidence for the current schema or migration path.

### 4.2 Pending Staging / Managed Infrastructure Checks (Deferred Until Cutover Authorization)
To eliminate runtime surprises before production traffic cutover, staging/cutover pre-checks still cover:

1. **Supavisor Transaction Mode (`:6543`) Compatibility Checklist:**
   - `DATABASE_URL` points to pooler `:6543` (`sslmode=verify-full` or `PG_SSL_CA_CERT_PATH` / `PG_SSL_CA_CERT`, `?pgbouncer=true` optional; **`options=-c statement_timeout=...` MUST NOT be passed** — `pgConnection.ts` rejects startup `statement_timeout` cleanly). *(Assumption grounded in Stage 4/5 code audit; not yet exercised against a live managed Supavisor `:6543` instance.)*
   - Server uses unnamed parameterized queries (`assertUnnamedPgQuery`) — zero prepared-statement collisions across pooled backend connections.
   - Least-privilege `kdc_app` passes `verifyPgSchemaAndPrivileges` on boot over `:6543`.
   - `checkPgHealth` uses `BEGIN READ ONLY` + `SET LOCAL statement_timeout` and evicts timed-out sockets (`client.release(err)`).
   - `pool.end()` drains cleanly under `SIGTERM` without hanging.
2. **Distributed Coordination Readiness (`REDIS_URL=rediss://...`):**
   - Explicitly validate TLS connection (`rediss://`) against staging/production managed Redis (`REDIS_TLS_CA_CERT` if custom CA), verifying `RespRedisClient` `AUTH` + `EVAL` sliding-window rate limits + `RedisRetentionLeaseCoordinator` execution/cooldown keys (`kdc:retention:*`). *(Local multi-replica test used an unencrypted loopback RESP harness; managed TLS `rediss://` remains pending staging verification.)*
   - Document `RATE_LIMIT_FAIL_CLOSED` choice cleanly before cutover (`false` = availability-safe local fallback; `true` = strict cross-replica auth lockout).
3. **Secret Continuity Across Cutover:**
   - Preserve exact production values for `DESK_SESSION_SECRET`, `PORTAL_SESSION_SECRET`, and `PDF_SIGNING_SECRET` so migrated sessions and issued booking slip PDF links continue verifying immediately on PostgreSQL.
