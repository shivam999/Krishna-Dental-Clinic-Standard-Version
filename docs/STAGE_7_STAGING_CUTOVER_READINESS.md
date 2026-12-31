# Krishna Dental Clinic — Stage 7: Staging Cutover Readiness & Execution Plan

> [!NOTE]
> **Updated Stage 7.2 Staging Readiness Plan (Local Remediations Complete):**  
> Local remediations for `STG-AUD-01..07` and Stage 7.1 findings `AUD71-01..07` are now **implemented and verified locally**. Only **external staging provisioning, migration rehearsal, and cutover execution** await explicit authorization.

---

## 1. Current Baseline & Stage 7 Pre-Requisites

### Verified Baseline (Closed at Stage 6)
- `npm run lint`: passed (`0` errors).
- `npm run build`: passed.
- Automated test suite: `43 passed, 0 failed, 7 skipped` (default SQLite mode); `50 passed, 0 failed, 0 skipped` (live PostgreSQL 18 isolated scratch `:55433`).
- `server/migration/` implements 12-table topological batching, read-only SQLite validation, checkpointing (`walSha256`), `--dry-run`, `--validate-only`, `--execute`, `--resume`, and independent 12-point reconciliation including all audit histories.

### Pre-Staging Code/Config Remediations (Implemented in Stage 7 & Stage 7.2)
All code/configuration findings from `docs/STAGE_7_ARCHITECTURE_AUDIT.md` (`STG-AUD-01..07`) and `docs/STAGE_7_1_FINAL_CODE_REVIEW.md` (`AUD71-01..07`) have been implemented locally:

| Scope | Audit ID | Remediation Applied |
| :--- | :--- | :--- |
| **Stage 7** | **STG-AUD-01 / STG-AUD-02** | Coordinated startup purge via `RetentionScheduler`; `RETENTION_ENABLED=false` disables startup & scheduled purging, and rolling restarts honor the 5.1h Redis cooldown. |
| **Stage 7** | **STG-AUD-03** | `closeBookingsDb()` checks `PRAGMA wal_checkpoint(TRUNCATE)` tuple + `-wal` file bytes before reporting `walCheckpointed=true`. |
| **Stage 7 / 7.2** | **STG-AUD-04 / STG-AUD-05 / AUD71-01 / AUD71-06** | `RespRedisClient` (`REDIS_POOL_MAX` `1..32`, default `8`) validates TLS + CA bundles, performs startup `PING` + ACL capability probe (`EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, `DEL`), uses Redis `TIME` inside Lua, enforces HTTP `503 RATE_LIMIT_UNAVAILABLE` on outage (`RATE_LIMIT_FAIL_CLOSED=true`), and requires `RATE_LIMIT_ALLOW_MEMORY=true` + `DEPLOYMENT_TOPOLOGY=single-instance` for production in-memory exceptions. |
| **Stage 7.2** | **AUD71-02 / AUD71-04 / AUD71-05 / AUD71-07** | Full multi-PEM CA validation in `pgConnection.ts`, unified `<=9500ms` shutdown deadline coordinator, `env` dependency injection across retention/IP-hash/repositories, and startup `PUBLIC_APP_URL` build/runtime consistency check. |
| **Stage 7 / 7.2** | **STG-AUD-06 / STG-AUD-07 / AUD71-03** | Reconciled `.env.example`, `PRODUCTION_DEPLOYMENT_RUNBOOK.md`, `RENDER_DEPLOYMENT_RUNBOOK.md`, and Stage 7 docs; aligned `PG_QUERY_TIMEOUT_MS=30000` default for migration. |

---

## 2. Clean Staging Cutover Sequence (Step-by-Step Runbook)

> **Critical Ordering & Credential Rule:** Apply schema DDL `0001` through `0006` and complete any SQLite $\rightarrow$ PostgreSQL data migration out-of-band using **database migration administrator credentials** (`MIGRATION_DATABASE_URL` on `:5432`) **before** booting `server.ts` runtime containers with **runtime database credentials** (`DATABASE_URL` for `kdc_app` on `:6543`). Starting `server.ts` first causes `syncConfiguredPortalAccounts()` to write `acct-env-*` rows that may conflict with migrated `portal_accounts` usernames/emails; booting without `0005` or `0006` fails startup schema verification. Keep `MIGRATION_DATABASE_URL` absent from runtime container environments.

### Phase A: Staging Infrastructure & Schema Preparation
1. **Provision Empty Staging PostgreSQL (Supabase)** and Managed TLS Redis (`rediss://...` on `/0`).
2. **Apply Migrations Out-of-Band (`MIGRATION_DATABASE_URL` over `:5432` / Session Mode):**
   - `supabase/migrations/0001_initial_schema.sql`
   - `supabase/migrations/0002_rls_and_role.sql`
   - `supabase/migrations/0003_portals_and_payments.sql`
   - `supabase/migrations/0004_phase0_clinical_retention_fk.sql` *(Stage 8A Phase 0: enforces `ON DELETE RESTRICT` on `clinical_records.appointment_id`)*
   - `supabase/migrations/0005_optional_patient_email.sql` *(Stage 7.3E: adds nullable `appointments.patient_email TEXT`, required at runtime boot by `server/pgSchemaVerify.ts`)*
   - `supabase/migrations/0006_audit_retention_and_staff_refund_policy.sql` *(Phase 3: admin role, append-only audit tables, runtime RLS policies, and one-time staff refund permission migration)*
   - Activate `kdc_app` login out-of-band: `ALTER ROLE kdc_app WITH LOGIN PASSWORD '<dba-secret>';`
   - Confirm `anon` and `authenticated` roles retain zero table privileges and RLS is enabled on all 12 tables, with the required runtime policies on Phase 3 audit tables.
3. **Prepare Sanitized Staging SQLite Snapshot:**
   - Never run experiments against live `data/clinic-bookings.sqlite`. Copy an anonymized/sanitized snapshot to an isolated staging input path (e.g., `./tmp-staging-snapshot.sqlite` outside repo or gitignored scratch path).
   - Ensure `walBytes === 0` via clean SQLite close or `sqlite3 ... "PRAGMA wal_checkpoint(TRUNCATE);"` before proceeding.

### Phase B: Staging Dry-Run, Execute & Reconciliation
Set `MIGRATION_DATABASE_URL`, `SUPABASE_DB_CA_PATH` (or `SUPABASE_DB_CA_CERT`), and **`PG_QUERY_TIMEOUT_MS=30000`** (matching the batch `SET LOCAL statement_timeout = '30000ms'` over WAN):

1. **Dry-Run + Pre-Flight Check (`--dry-run --reconcile`):**
   - Command:
     `npx tsx server/migration/cli.ts --sqlite <STAGING_SQLITE_PATH> --dry-run --reconcile --rejects <REJECTS_JSONL_PATH>`
   - **Gate:** `0` validation rejects, `0` pre-flight conflicts (`desk_config`, `slip_code`, active slot, `LOWER(username)`/`LOWER(email)`), `walBytes = 0`, `kdc_app` verified `NOSUPERUSER` + `NOBYPASSRLS`.
2. **Execute Historical Data Load (`--execute`):**
   - Command:
     `npx tsx server/migration/cli.ts --sqlite <STAGING_SQLITE_PATH> --execute --checkpoint <CHECKPOINT_PATH> --rejects <REJECTS_JSONL_PATH>`
   - **Gate:** All 12 tables committed, `0` failed batches, automatic 12-point reconciliation reports **12/12 PASS** (row counts, PK parity, canonical SHA-256 table digests, integer paise financial sums `total_bill_paise` / `amount_paid_paise` / `refunded_paise` / `outstanding_balance_paise`, all audit append parity, FK parity).
3. **Idempotency Repeat Verification:**
   - Re-run `--execute` immediately against the already-populated staging DB (passing `--force-overwrite-config` only if intentional config keys differ).
   - **Gate:** `0` duplicate `payment_audit_log` rows, identical 12-point reconciliation totals and digests.

### Phase C: Multi-Instance Runtime Boot & Staging Validation
1. Configure runtime environment on **>=2 staging replicas** (ensure `MIGRATION_DATABASE_URL` is **absent** from app runtime env):
   - `NODE_ENV=production`, `DATABASE_PROVIDER=postgres`, `DATABASE_URL=postgresql://kdc_app.<ref>:...@<pooler>:6543/postgres`, `SUPABASE_DB_CA_*`, `PG_QUERY_TIMEOUT_MS=5000`, `PG_ENFORCE_LEAST_PRIVILEGE=true`, `PG_VERIFY_PORTAL_TABLES=true`, `PG_EXPECTED_ROLE=kdc_app`.
   - `DEPLOYMENT_TOPOLOGY=multi-instance`, `REDIS_URL=rediss://.../0`, `REDIS_KEY_PREFIX=kdc:staging:`, `REDIS_POOL_MAX=8`, `RATE_LIMIT_FAIL_CLOSED=true` (staging Redis outage chaos drill must verify HTTP `503 RATE_LIMIT_UNAVAILABLE` + `[RATE LIMITER]` alert + automatic recovery).
   - `PUBLIC_APP_URL=https://<staging-host>`, calibrated `TRUST_PROXY`, `DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, `IP_HASH_SECRET`, `CLINIC_DESK_PASSCODE`, `STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`.
   - Leave external notification secrets (`RESEND_*`, `TWILIO_*`, `WHATSAPP_*`) **unset** (or set `WHATSAPP_API_VERSION=v27.0` if testing Meta Cloud sandbox; verify the current Graph API version before cutover).
2. Run production frontend build (`npm run build`) either with `PUBLIC_APP_URL` unset (for runtime injection) or exported to the exact same `https://<staging-host>` runtime value (`assertBuiltHtmlMatchesRuntimeUrl` validates parity at boot).
3. Boot replicas and execute the full matrix in `docs/STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md` (auth migration hash compatibility, `/healthz`, Supavisor `:6543` concurrent bookings, Redis multi-instance rate limiting, `RetentionScheduler` cooldown, security headers, and graceful `SIGTERM` drain).

---

## 3. Staging Go / No-Go Exit Criteria (Before Production Authorization)

| Gate | Requirement | Status |
| :--- | :--- | :--- |
| **G-01** | Supavisor `:6543` boots cleanly as `kdc_app.<project_ref>` with `rejectUnauthorized: true`, rejects wrong CA cleanly, and passes `verifyPgSchemaAndPrivileges()` + unnamed-query enforcement. | Pending external Supabase staging |
| **G-02** | `rediss://` TLS Redis verifies SAN/CA cleanly, passes startup `PING` + ACL capability probe, and enforces shared sliding-window limits across `>=2` app replicas (`13th` request returns `429`), while Redis downtime returns controlled HTTP `503 RATE_LIMIT_UNAVAILABLE` + `[RATE LIMITER]` alert and recovers automatically. | Pending external Redis staging *(local verified in Stage 7.2)* |
| **G-03** | Stage 6 migration `--dry-run`, `--execute`, repeat idempotency `--execute`, and 12-point reconciliation pass `100%` over WAN with `PG_QUERY_TIMEOUT_MS=30000` (`walBytes=0`, `0` rejects). | Pending staging execution |
| **G-04** | Migrated `scrypt:` credentials (`desk_config`, `portal_accounts`), active sessions, `ip_daily_bookings` (`v1`+`v2` IP hashes), clinical records, financial ledgers, and signed PDF slips verify identically on `:6543`. | Pending staging execution |
| **G-05** | `RETENTION_ENABLED=false` preserves all expired records at startup and ticks, and multi-replica retention lock + `5.1h` cooldown prevents duplicate purges. | Pending staging execution *(code fixed & local verified)* |
| **G-06** | `SIGTERM` drains HTTP + Redis + PG pool within hosting grace timeout cleanly (`forced=false`, `exit 0`, `/healthz` returns `503` immediately on signal). | Pending staging execution |
| **G-07** | Zero secrets or patient PII appear in stdout/stderr logs, client bundles, HTTP error responses, or SQLite reject logs; `anon`/`authenticated` Supabase API checks remain denied. | Pending staging execution |

---

## 4. Assumptions, Risks & Pending External Dependencies

| Category | Item |
| :--- | :--- |
| **Assumptions** | 1. Staging Supabase and Redis services can be wiped/re-seeded if payment smoke tests append non-deletable rows (`payments` / `payment_audit_log`).<br>2. Staging CI/CD exports `PUBLIC_APP_URL` consistently (or leaves it unset at build time for dynamic injection).<br>3. All Stage 7 (`STG-AUD-01..07`) and Stage 7.2 (`AUD71-01..07`) remediations are in place locally prior to external staging execution. |
| **Risks** | 1. **Booting App Before Migration:** Creates `acct-env-*` rows that can trigger pre-flight collisions if usernames match migrated accounts.<br>2. **Client `5000ms` Timeout During WAN Migration (`PG_QUERY_TIMEOUT_MS`):** Omitting `PG_QUERY_TIMEOUT_MS=30000` during migration CLI runs over WAN (defaulted automatically in CLI `parseMigrationPgConfig()`, configurable via env) can fail batches if overridden lower.<br>3. **Strict Outage Fail-Closed Posture:** Redis downtime rejects protected write/auth routes with HTTP `503 RATE_LIMIT_UNAVAILABLE` until Redis is restored. |
| **Pending External Dependencies** | 1. Staging Supabase project + Supavisor `:6543` + `MIGRATION_DATABASE_URL` + Root CA PEM bundle.<br>2. Staging Managed TLS Redis (`rediss://.../0`) + ACL allowlist + optional private CA PEM.<br>3. Staging domain (`PUBLIC_APP_URL`), proxy topology (`TRUST_PROXY`), hosting platform `SIGTERM` grace timeout, and monitoring alerts for `[RATE LIMITER]`. |
