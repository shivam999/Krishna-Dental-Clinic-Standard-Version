# Krishna Dental Clinic — Stage 7.1: Staging Readiness Checklist

> [!NOTE]
> **Historical Point-in-Time Snapshot (Superseded by Stage 7.3B/7.3C):** This checklist was authored during Stage 7.1 prior to Stage 7.2 (`AUD71-01..07`), Stage 7.3A (`AUD71-05`), Stage 8A Phase 0 (`0004_phase0_clinical_retention_fk.sql`), and the Stage 7 Connectivity ACL audit (`11` minimal Redis commands on `/0`, HTTP `503 RATE_LIMIT_UNAVAILABLE`). For active staging gates and cutover steps, use [`STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md`](./STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md), [`STAGE_7_3B_DEPLOYMENT_RUNBOOK.md`](./STAGE_7_3B_DEPLOYMENT_RUNBOOK.md), and [`STAGE_7_3C_FINAL_GO_NO_GO.md`](./STAGE_7_3C_FINAL_GO_NO_GO.md).

> [!CAUTION]
> **Historical Stage 7.1 Gating Decision (`B — READY AFTER SPECIFIED LOCAL FIXES`):**  
> Complete **Section 1 (Local Pre-Staging Corrections)** and confirm automated gates pass before provisioning or cutting over an external staging environment. **Production cutover remains prohibited until every staging gate below passes with recorded evidence.**

---

## 1. Local Pre-Staging Remediation Gate (Before Staging Provisioning)

| Gate ID | Required Local Action | Linked Finding | Verification Criteria |
| :--- | :--- | :--- | :--- |
| **LOC-01** | Update `loadAndValidateCaPem()` in [server/pgConnection.ts](../server/pgConnection.ts#L112-L125) to match **all** PEM blocks (`/g`) and parse each block through `new crypto.X509Certificate(...)`. | `AUD71-02` | Regression test in `tests/pgFoundation.test.ts` proves a 2-cert PEM bundle where cert #2 is corrupt throws `PgConfigurationError`. |
| **LOC-02** | Document `RATE_LIMIT_FAIL_CLOSED=true` vs `false` operational behavior + `[RATE LIMITER]` log alerting in `.env.example` and staging/production docs; verify/consider `EVAL` readiness probe or explicit staging ACL verification step. | `AUD71-01` | `.env.example` and staging validation plan explicitly instruct verifying Redis `EVAL` + `~prefix:*` ACL permissions and testing `RATE_LIMIT_FAIL_CLOSED=true`. |
| **LOC-03** | Fix boot-breaking omissions in [PRODUCTION_DEPLOYMENT_RUNBOOK.md](./PRODUCTION_DEPLOYMENT_RUNBOOK.md) (Options A/B/C env blocks missing `RATE_LIMIT_ALLOW_MEMORY=true` & portal/IP-hash keys; remove stale Section 7) and [RENDER_DEPLOYMENT_RUNBOOK.md](./RENDER_DEPLOYMENT_RUNBOOK.md) (Section 2 env block missing `RATE_LIMIT_ALLOW_MEMORY=true` & portal/IP-hash keys; remove stale Section 1.1 & line 53). | `AUD71-03` | Every copy-paste env template in both runbooks boots cleanly with `NODE_ENV=production` without throwing `[CONFIG] REDIS_URL is required`. |
| **LOC-04** | Add `WHATSAPP_API_VERSION=` to [.env.example](../.env.example), fix `REDIS_POOL_MAX` (`1..32, default 8`) in [STAGE_7_REMEDIATION_REPORT.md](./STAGE_7_REMEDIATION_REPORT.md#L41), and mark pre-remediation caveats in [STAGE_7_MANAGED_CONNECTIVITY_PLAN.md](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md), [STAGE_7_STAGING_CUTOVER_READINESS.md](./STAGE_7_STAGING_CUTOVER_READINESS.md), and [STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md) as **Resolved in Stage 7**. | `AUD71-03` | Zero env-key omissions between `server.ts` / `server/` / `vite.config.ts` and `.env.example`; zero contradictory docs. |
| **LOC-05** | Re-run full verification (`npm run lint`, `npm run build`, default tests, and live local PG18 scratch tests if `pg` binary available) after applying `LOC-01`–`LOC-04`. | All | `0` lint errors, clean Vite build, `0` test failures. |

---

## 2. External Staging Infrastructure Prerequisites

- [ ] **Staging Supabase Project Provisioned:**
  - Direct / Session Mode admin URL (`MIGRATION_DATABASE_URL`, port `5432`) isolated strictly to operator CLI migrations (never exposed in app runtime container env).
  - Supavisor Transaction Mode runtime URL (`DATABASE_URL`, port `6543`, username format `kdc_app.<project_ref>`).
  - Official Supabase Root/Intermediate CA PEM downloaded (`SUPABASE_DB_CA_PATH` or `SUPABASE_DB_CA_CERT`).
- [ ] **Staging Managed TLS Redis Provisioned:**
  - Standalone or single-endpoint proxy URL using TLS (`rediss://...`, `/0` database path). Confirm **not** Redis Cluster (`-MOVED`/`-ASK`) and **not** Sentinel discovery.
  - ACL user (if used) permits: `PING`, `AUTH`, `QUIT`, `SELECT`, `EVAL`, `SET`, `GET`, `EXISTS`, `DEL`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE` on `~kdc:staging:*`.
  - Custom CA PEM provided via `REDIS_TLS_CA_PATH` or `REDIS_TLS_CA_CERT` if not issued by public WebPKI.
- [ ] **Container Runtime & Ingress Configured:**
  - Platform capable of running **`>= 2` staging replicas** behind a TLS-terminating HTTPS proxy (`PUBLIC_APP_URL=https://<staging-host>`).
  - External patient notification keys (`RESEND_API_KEY`, `TWILIO_*`, `WHATSAPP_*`) remain **unset** in staging.

---

## 3. Staging Schema, Migration & Cutover Sequence

> [!IMPORTANT]
> **Mandatory Ordering:** Always apply schema DDL (`0001..0003`) and execute the Stage 6 SQLite $\rightarrow$ PostgreSQL migration **before** booting `server.ts` against staging. Booting `server.ts` first inserts `acct-env-*` rows that can collide with migrated `portal_accounts` pre-flight uniqueness checks.

1. **Apply Database Migrations Out-of-Band (`MIGRATION_DATABASE_URL` `:5432`):**
   - Execute [0001_initial_schema.sql](../supabase/migrations/0001_initial_schema.sql), [0002_rls_and_role.sql](../supabase/migrations/0002_rls_and_role.sql), and [0003_portals_and_payments.sql](../supabase/migrations/0003_portals_and_payments.sql).
   - Enable `kdc_app` login password out-of-band: `ALTER ROLE kdc_app WITH LOGIN PASSWORD '<dba-generated-secret>';`.
   - Confirm `anon` and `authenticated` roles retain zero table privileges and RLS is enabled on all `9` tables.
2. **Prepare Anonymized Staging SQLite Snapshot:**
   - Copy a sanitized/synthetic snapshot (never experiment against live `data/clinic-bookings.sqlite`), checkpoint WAL (`walBytes === 0`), and verify checksum.
3. **Dry-Run & Execute Stage 6 Migration (`PG_QUERY_TIMEOUT_MS=30000`):**
   - Run `npx tsx server/migration/cli.ts --sqlite <STAGING_SNAPSHOT> --dry-run --reconcile --rejects <REJECTS_JSONL>`. Verify `0` validation rejects and `0` pre-flight conflicts.
   - Run `npx tsx server/migration/cli.ts --sqlite <STAGING_SNAPSHOT> --execute --checkpoint <CKPT_JSON> --rejects <REJECTS_JSONL>`. Verify `12/12` reconciliation pass (`row counts`, `PKs`, `SHA-256 digests`, `paise` integer sums, `audit append`, `FKs`).
   - Run immediate repeat `--execute` idempotency check: verify `0` duplicate `payment_audit_log` entries and identical reconciliation digests.
4. **Build Frontend Consistently (`AUD71-07`):**
   - Build `dist/` with `PUBLIC_APP_URL` either **unset** (allowing runtime `server.ts` injection) or set strictly equal to the staging `https://<staging-host>` origin.
5. **Boot Multi-Replica Staging Runtime (`DATABASE_PROVIDER=postgres`):**
   - Ensure `MIGRATION_DATABASE_URL` is **absent** from runtime container env; set `SHUTDOWN_DRAIN_TIMEOUT_MS=6500`, `PG_SHUTDOWN_DRAIN_MS=2500`, `PG_QUERY_TIMEOUT_MS=5000`, `PG_ENFORCE_LEAST_PRIVILEGE=true`, `PG_VERIFY_PORTAL_TABLES=true`, `PG_EXPECTED_ROLE=kdc_app`.

---

## 4. Staging Runtime Verification Gates (Go / No-Go Exit Criteria)

| Staging Gate | Validation Test | Required Pass Evidence |
| :--- | :--- | :--- |
| **STG-G01** | **Supavisor `:6543` & Strict CA TLS** | App boots over `:6543` as `kdc_app.<project_ref>`; `verifyPgSchemaAndPrivileges()` passes (`current_user = 'kdc_app'`); wrong CA PEM fails boot cleanly with sanitized logs (`0` URL/password/PEM leaks). |
| **STG-G02** | **Managed TLS Redis & ACL `EVAL`** | Startup `PING` passes; live `POST /api/desk/login` across **2 replicas** shares counter (`6 + 6` allowed, `#13` returns `429`); zero `[RATE LIMITER] Redis backend error` logs under normal load. |
| **STG-G03** | **`RATE_LIMIT_FAIL_CLOSED` Chaos Drill** | With Redis blocked/unplugged: `RATE_LIMIT_FAIL_CLOSED=false` logs once per `30s` and degrades to memory; `RATE_LIMIT_FAIL_CLOSED=true` fails closed (`429`) on auth/booking while `/healthz` and `GET /api/appointments/availability` remain `200 OK`. |
| **STG-G04** | **`TRUST_PROXY` Calibration & IP Quotas** | Spoofed extra `X-Forwarded-For` hops cannot bypass rate limits or `ip_daily_bookings` (`3`/day), and distinct real client IPs receive separate buckets. |
| **STG-G05** | **Retention Policy & Multi-Replica Cooldown** | `RETENTION_ENABLED=false` preserves old unpaid fixtures across boots and 6h ticks; `RETENTION_ENABLED=true` sets `${prefix}retention:lock` + `5.1h` cooldown on Replica A and returns `skipped_cooldown` on Replica B rolling restart. Paid historical appointments remain untouched. |
| **STG-G06** | **Graceful `SIGTERM` & Readiness Flip** | On `SIGTERM`, `/healthz` flips immediately to `503 { ok: false }`, active request drains cleanly, Redis sends `QUIT`, and PG pool closes within `< 10s` (`forced=false, dbClosed=true, timedOut=false, exit 0`). |
| **STG-G07** | **Migrated Data & E2E Auth/Billing Parity** | Migrated `scrypt:` passcodes/passwords login cleanly; PDF slip verification, Staff vs Doctor RBAC denials (`403`), idempotent payment ledger writes, cookie flags (`HttpOnly; Secure; SameSite=Lax`), CSRF rejection (`403`), `<link rel="canonical">`, and `anon` PostgREST denial all pass. |
| **STG-G08** | **Zero Secret/PII Leak Audit** | Logs contain zero passwords, tokens, connection strings, PEM keys, phone numbers, or patient names across startup failures, runtime errors, and migration runs. |
