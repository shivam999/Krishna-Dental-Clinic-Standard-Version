# Krishna Dental Clinic — Stage 7.3B: Staging Deployment Runbook

**Status:** Pre-Execution Runbook (Awaiting Explicit Approval to Provision & Deploy Staging)  
**Scope:** Multi-Replica Express + Managed PostgreSQL (Supavisor `:6543`) + Managed TLS Redis (`rediss://.../0`)

> [!IMPORTANT]
> **Critical Execution Order & Credential Boundary:** Execute out-of-band schema DDL (`0001` through `0006`) AND any Stage 6 SQLite $\rightarrow$ PostgreSQL data migration using **database migration administrator credentials** (`MIGRATION_DATABASE_URL` on `:5432`) **before** booting `server.ts` runtime containers with **runtime database credentials** (`DATABASE_URL` for `kdc_app` on `:6543`). Starting `server.ts` first inserts `acct-env-*` rows that can trigger pre-flight `LOWER(username)` / `LOWER(email)` collisions during migration. Boot without `0005` or `0006` fails startup schema verification. Keep `MIGRATION_DATABASE_URL` completely absent from application runtime containers.

---

## 1. Pre-Deployment Verification Gates (Local)

Confirm local baseline before packaging or deploying:
1. Run `npm ci` (or verify clean `node_modules`).
2. Run `npm run lint` (`0` TypeScript errors).
3. Run `npm run build` (`vite build` succeeds cleanly with `PUBLIC_APP_URL` either **unset** for dynamic runtime injection OR set to the exact staging HTTPS origin).
4. Run the regression suite under the project’s authorized test workflow. The recorded pre-Phase-3 baseline (`76 passed, 0 failed, 10 skipped`) predates migration `0006`; live PostgreSQL verification must use a disposable isolated database with `0001..0006` applied.

---

## 2. Step-by-Step Staging Provisioning & Cutover

### Phase A — Provision Managed Staging Infrastructure
1. **PostgreSQL (Supabase Staging Project):**
   - Record **Direct / Session (`:5432`)** DBA connection string as `MIGRATION_DATABASE_URL` (for operator CLI only).
   - Record **Supavisor Transaction (`:6543`)** endpoint host/project ref (keep `DATABASE_URL` targeted to `kdc_app.<project_ref>`).
   - Download/verify Supabase Root CA PEM bundle (`SUPABASE_DB_CA_PATH` / `SUPABASE_DB_CA_CERT`).
   - Enable daily automated backups + WAL PITR.
2. **Managed Redis (`rediss://`):**
   - Provision a **standalone Redis or single-endpoint proxy** supporting RESP2 on `/0` (do **not** use Redis Cluster or Sentinel).
   - Create least-privilege ACL user restricted strictly to `~kdc:staging:*` with the **11 required commands** (`-@all +ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del`; do **not** add `+auth`, `+quit`, or `/0` `+select` — see [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md)).
   - Obtain private CA PEM if provider does not use public WebPKI (`REDIS_TLS_CA_PATH` / `REDIS_TLS_CA_CERT`).
3. **Secret Manager:**
   - Generate independent 32-byte keys (`openssl rand -hex 32`) for `DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, and `IP_HASH_SECRET`.
   - Generate strong credentials (`openssl rand -base64 18`) for `CLINIC_DESK_PASSCODE`, `STAFF_PORTAL_PASSWORD`, `DOCTOR_PORTAL_PASSWORD`, and `kdc_app` DB password (URL-encode special characters before embedding in `DATABASE_URL`).
4. **Application Hosting Service (`>= 2` Replicas):**
   - Configure Node `>= 22.13`, `HOST=0.0.0.0`, `GET /healthz` probe, and platform `SIGTERM -> SIGKILL` grace timeout **`>= 10s`**.

---

### Phase B — Out-of-Band Schema DDL (`0001` through `0006`)
Using an isolated operator shell with **database migration administrator credentials** (`MIGRATION_DATABASE_URL` over Direct/Session `:5432` DBA role, never runtime `DATABASE_URL`) and TLS verification enabled (`PGSSLMODE=verify-full`, `PGSSLROOTCERT=<CA_PATH>`):

1. Apply migrations strictly in numerical sequence:
   ```bash
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0001_initial_schema.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0002_rls_and_role.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0003_portals_and_payments.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0004_phase0_clinical_retention_fk.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0005_optional_patient_email.sql
   psql "$MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -f supabase/migrations/0006_audit_retention_and_staff_refund_policy.sql
   ```
2. Activate least-privilege **runtime database credentials** (`kdc_app` role) out-of-band:
   ```sql
   ALTER ROLE kdc_app WITH LOGIN PASSWORD '<STRONG_GENERATED_PASSWORD>';
   ```
3. Verify schema constraints & privilege boundaries before opening traffic:
   - `public.appointments.patient_email` exists as nullable `text` (`0005_optional_patient_email.sql`, enforced at boot by `server/pgSchemaVerify.ts`).
   - `clinical_records_appointment_id_fkey` reports `confdeltype = 'r'` (`ON DELETE RESTRICT`).
   - All 12 tables in `public` have `relrowsecurity = true`; the three Phase 3 audit tables each have exact `kdc_app` SELECT and INSERT policies.
   - `kdc_app` has `rolsuper = false`, `rolbypassrls = false`, `rolcreatedb = false`, `rolcreaterole = false`, zero `DELETE` grant on `payments`, and `SELECT, INSERT` only on `payment_audit_log`.
   - `anon` and `authenticated` retain zero table privileges.

---

### Phase C — Optional Stage 6 SQLite $\rightarrow$ PostgreSQL Staging Data Load
*(Execute ONLY if seeding staging from a sanitized/anonymized SQLite snapshot; never touch live `data/clinic-bookings.sqlite`.)*

1. Checkpoint & validate snapshot cleanly so `walBytes === 0`:
   ```bash
   sqlite3 <STAGING_SQLITE_SNAPSHOT> "PRAGMA wal_checkpoint(TRUNCATE); PRAGMA integrity_check;"
   ```
2. Export `MIGRATION_DATABASE_URL`, `SUPABASE_DB_CA_PATH` (or `_CERT`), and `PG_QUERY_TIMEOUT_MS=30000`.
3. Dry-run & pre-flight check:
   ```bash
   npx tsx server/migration/cli.ts --sqlite <STAGING_SQLITE_SNAPSHOT> --dry-run --reconcile --rejects <REJECTS_JSONL>
   ```
   **Gate:** `0` validation rejects, `0` pre-flight collisions, `walBytes = 0`.
4. Execute migration & 12-point reconciliation:
   ```bash
   npx tsx server/migration/cli.ts --sqlite <STAGING_SQLITE_SNAPSHOT> --execute --checkpoint <CHECKPOINT_JSON> --rejects <REJECTS_JSONL>
   ```
   **Gate:** All 12 tables committed, `12/12` reconciliation pass (`row count`, `PK parity`, `SHA-256 table digest`, integer `paise` sums, all audit trails, `FK` parity).
5. Verify idempotent repeat execution:
   - Re-run `--execute` cleanly; confirm `0` duplicate `payment_audit_log` rows and identical 12-point reconciliation hashes.

---

### Phase D — Configure Staging Runtime Environment & Deploy
Populate runtime secrets & env vars on **`>= 2` replicas** per [`STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md`](./STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md):
1. Verify **`MIGRATION_DATABASE_URL` is ABSENT** from app container env.
2. Verify `DATABASE_PROVIDER=postgres`, `DATABASE_URL=postgresql://kdc_app.<ref>:...@<pooler>:6543/postgres`, `SUPABASE_DB_CA_*`, `PG_POOL_MAX=5`, `PG_QUERY_TIMEOUT_MS=5000`, `PG_ENFORCE_LEAST_PRIVILEGE=true`, `PG_VERIFY_PORTAL_TABLES=true`, `PG_EXPECTED_ROLE=kdc_app`.
3. Verify `DEPLOYMENT_TOPOLOGY=multi-instance`, `REDIS_URL=rediss://.../0`, `REDIS_KEY_PREFIX=kdc:staging:`, `REDIS_POOL_MAX=8`, `RATE_LIMIT_FAIL_CLOSED=true` (`RATE_LIMIT_ALLOW_MEMORY` unset/`false`).
4. Verify `PUBLIC_APP_URL=https://<staging-host>`, `TRUST_PROXY=<calibrated-cidr-or-preset>`, `DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, `IP_HASH_SECRET`, `CLINIC_DESK_PASSCODE`, `STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`, `DOCTOR_PAYMENT_WRITE_ENABLED=false`.
5. Keep real notification credentials (`WHATSAPP_ACCESS_TOKEN`, `TWILIO_AUTH_TOKEN`, `RESEND_API_KEY`) **unset** so synthetic staging bookings never alert real patients/staff.
6. Deploy built bundle (`npm run build && npm run start`).

---

## 3. Post-Deployment Smoke Checks & Failure Drills

1. **Health & Security Headers:**
   - `GET /healthz` returns `200 { ok: true }` (`Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`).
   - `GET /` returns `HSTS`, `CSP`, `X-Frame-Options: DENY`, `<link rel="canonical" href="https://<staging-host>/" />`, `Cache-Control: no-store`.
   - `GET /desk`, `/staff`, `/doctor` carry `X-Robots-Tag: noindex, nofollow`.
2. **`TRUST_PROXY` Real-IP Verification (see [`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`](./STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md)):**
   - Send 13 invalid `/api/desk/login` attempts from one IP while rotating forged `X-Forwarded-For` values $\rightarrow$ 13th triggers `429`; confirm two distinct client IPs maintain independent `ip_daily_bookings` quotas.
   - Verify direct internet bypass to container/ALB origin (for Topology C/D) is network-blocked.
3. **Cross-Replica Consistency & Fail-Closed Redis Drill:**
   - Trigger `> 12` rapid failed `/api/desk/login` attempts distributed across replicas $\rightarrow$ `13th` returns `429`.
   - Temporarily block Redis connectivity or revoke ACL $\rightarrow$ protected booking/login POST returns **`503`** (`code: 'RATE_LIMIT_UNAVAILABLE'`, `Retry-After: 5`) and emits `[RATE LIMITER]` log alert; restore Redis $\rightarrow$ requests recover cleanly without restart.
4. **Stage 8A Phase 0 Clinical FK & RBAC Check:**
   - Doctor creates `clinical_records` note on synthetic appointment $\rightarrow$ Staff listing returns billing summary without `clinicalRecord`; Desk delete returns **`409 Conflict`** (`AppointmentInUseError`); capture pre-smoke `pg_dump` before appending any immutable `payments` smoke rows.
5. **Graceful `SIGTERM` & Rolling Restart Cooldown:**
   - Trigger rolling restart $\rightarrow$ `/healthz` flips immediately to `503`, HTTP/Redis/PG drain cleanly (`forced=false`, `exit 0`), and `RedisRetentionLeaseCoordinator` `5.1h` cooldown prevents duplicate retention runs.

---

## 4. Backup & Rollback Strategy

- **Before Any Staging Schema or Payment Test:** Take logical backup via `:5432` (`pg_dump --format=custom --no-owner`) because `payments` & `payment_audit_log` prohibit `kdc_app` deletes and preserve audit immutability.
- **Application Rollback (Schema-Compatible):** Redeploy previous artifact keeping env secrets untouched; active `desk_sessions` / `portal_sessions` remain valid in PostgreSQL.
- **Database Rollback:** Restore pre-deployment Supabase snapshot / `pg_dump` via DBA `:5432` endpoint, never via `:6543` or app role.
