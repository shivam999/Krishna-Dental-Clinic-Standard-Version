# Krishna Dental Clinic — Stage 7.3B: Staging Readiness Plan

**Document Type:** Planning & Source Verification Only (No Infrastructure Provisioned, No Deployment, No Production Changes)  
**Baseline Verified:** Post–Stage 7.2, Stage 7.3A & Stage 8A Phase 0 (`npm run lint`: `0` errors; `npm run build`: PASS; offline test suite: `68 passed, 0 failed, 10 skipped`; live PG `18.4` post–Stage 7.3A on isolated scratch `127.0.0.1:55433`: `78 passed, 0 failed, 0 skipped` plus `13/13` on `kdc_stage73b_test`; `data/clinic-bookings.sqlite` SHA-256 unchanged: `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`).  
**Companion Operational Deliverables:** [`STAGE_7_3B_STAGING_ARCHITECTURE.md`](./STAGE_7_3B_STAGING_ARCHITECTURE.md) · [`STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md`](./STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md) · [`STAGE_7_3B_DEPLOYMENT_RUNBOOK.md`](./STAGE_7_3B_DEPLOYMENT_RUNBOOK.md) · [`STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md`](./STAGE_7_3B_STAGING_ACCEPTANCE_MATRIX.md) · [`STAGE_7_3B_FINAL_VALIDATION_REPORT.md`](./STAGE_7_3B_FINAL_VALIDATION_REPORT.md)

---

## 1. Independent Source Verification of Completed Work (Stage 7.2 & Stage 7.3A)

All claims in [`STAGE_7_2_INDEPENDENT_VERIFICATION.md`](./STAGE_7_2_INDEPENDENT_VERIFICATION.md), [`STAGE_7_2_FINAL_ACCEPTANCE_MATRIX.md`](./STAGE_7_2_FINAL_ACCEPTANCE_MATRIX.md), and [`STAGE_7_3A_CONFIGURATION_FIX_REPORT.md`](./STAGE_7_3A_CONFIGURATION_FIX_REPORT.md) were verified directly against the current TypeScript and SQL sources:

| ID / Scope | Remediation Status | Source Code Verified |
| :--- | :---: | :--- |
| **`AUD71-01` (`LOC-02`)** | **Verified Complete** | [`server/rateLimiter.ts`](../server/rateLimiter.ts) (`createRateLimiterFromEnv`, `verifyRedisRateLimiterCapabilities`, `RedisRateLimiter`), [`server.ts`](../server.ts#L1575-L1601) (`enforceEndpointRateLimit` across all 5 auth/booking endpoints), [`server/securityLogging.ts`](../server/securityLogging.ts#L63-L74) (`503 RATE_LIMIT_UNAVAILABLE`, `Retry-After: 5`). Production rejects missing `REDIS_URL` unless **both** `RATE_LIMIT_ALLOW_MEMORY=true` and `DEPLOYMENT_TOPOLOGY=single-instance` are set AND multi-replica env vars (`WEB_CONCURRENCY`, `INSTANCE_COUNT`, `REPLICAS`, `RENDER_INSTANCE_COUNT`) are `<= 1`/unset. `RATE_LIMIT_FAIL_CLOSED=false` throws in production/multi-instance. |
| **`AUD71-02` (`LOC-01`)** | **Verified Complete** | [`server/pgConnection.ts`](../server/pgConnection.ts#L81-L130) (`loadAndValidateCaPem`) & [`server/rateLimiter.ts`](../server/rateLimiter.ts#L162-L206) (`loadAndValidateRedisCaPem`). Both strip nothing insecurely, validate **every** certificate block globally (`/g`) via `new crypto.X509Certificate(block)`, reject unclosed/malformed `-----BEGIN`/`-----END` markers, and strip conflicting URL SSL query params (`sslmode`, `ssl`, etc.) in favor of `rejectUnauthorized: true`. |
| **`AUD71-03` (`LOC-03`, `LOC-04`)** | **Verified Complete** | [`.env.example`](../.env.example), runbooks, and Stage 7 docs match source bounds. *Phase 3 addendum:* current schema sequence is `0001` through `0006`; `0006` adds admin role support, append-only audit tables, their runtime RLS policies, and the one-time staff refund permission change. The earlier `0001`–`0005` scratch rehearsal does not validate `0006`. |
| **`AUD71-04` (`LOC-02`)** | **Verified Complete** | [`server/shutdownCoordinator.ts`](../server/shutdownCoordinator.ts) (`resolveShutdownBudget`, `executeGracefulShutdown`) & [`server.ts`](../server.ts#L2959-L3009). Enforces one unified deadline capped at `MAX_CONTAINER_SHUTDOWN_BUDGET_MS = 9500ms` (default `6500 + 2500 = 9000ms`), drains HTTP first, then runs Redis and DB shutdown concurrently (`Promise.all()`). Reports `dbClosed=false`, `walCheckpointed=false`, `timedOut=true` honestly on timeout and exits non-zero (`1`). |
| **`AUD71-05` (`LOC-02`) + Stage 7.3A** | **Verified Complete** | PostgreSQL repositories (`PostgresDatabaseRuntime`, `PostgresBookingRepository`, `PostgresPortalRepository`, `postgresCryptoHelpers`), `bookingsDb.purgeExpiredRecords({ nowMs, env })`, `SqliteDatabaseRuntime`, `SqlitePortalRepository(env)`, and [`server/portalDb.ts`](../server/portalDb.ts) (`defaultPermissionsForRole`, `getPortalRoleSetupMode`, `parsePermissions`, `mapAccountRow`, etc.) now all honor injected `env` consistently with zero direct `process.env.<KEY>` reads inside `portalDb.ts` or `SqlitePortalRepository.ts`. |
| **`AUD71-06` (`LOC-02`)** | **Verified Complete** | [`SLIDING_WINDOW_LUA_SCRIPT`](../server/rateLimiter.ts#L66-L90) calls `redis.call('TIME')` atomically (`0` extra round-trips) whenever `ARGV[4]` override is omitted. |
| **`AUD71-07` (`LOC-02`)** | **Verified Complete** | [`server/publicAppUrl.ts`](../server/publicAppUrl.ts), [`vite.config.ts`](../vite.config.ts), [`server.ts`](../server.ts#L1503-L1511,L2918-L2921). Validates pure HTTPS origin in production, embeds `<meta name="kdc-build-public-app-url">`, and fails startup loudly if baked HTML origin disagrees with runtime `PUBLIC_APP_URL`. |

**Verified SQLite WAL Shutdown Caveat:** In [`server/bookingsDb.ts`](../server/bookingsDb.ts#L251-L323) and [`SqliteDatabaseRuntime.ts`](../server/db/sqlite/SqliteDatabaseRuntime.ts#L96-L109), `closeBookingsDb()` runs synchronous `node:sqlite` `PRAGMA wal_checkpoint(TRUNCATE)` + `.close()` and inspects `(busy, log, checkpointed)` plus post-close `-wal` file size. Because native synchronous `node:sqlite` calls block the JS thread while executing, `_drainTimeoutMs` cannot preempt an active C-level checkpoint, though any busy/incomplete truncation accurately clears `walCheckpointed=false`. Staging should run `DATABASE_PROVIDER=postgres` rather than SQLite.

---

## 2. Proposed Staging Architecture Plan

### 2.1 Application Hosting Requirements
- **Mandatory:**
  - Node.js `>= 22.13` (`package.json` `engines.node`).
  - Build command (`npm ci && npm run build`) must retain runtime dependencies (`tsx`, `cross-env`, `express`, `pg`, `dotenv`, `jspdf`) and produce `dist/`.
  - Start command: `npm run start` (`cross-env NODE_ENV=production tsx server.ts`).
  - `HOST=0.0.0.0` (container/PaaS ingress reachability; `server.ts` defaults to `127.0.0.1` if unset) and `PORT` bound cleanly.
  - Platform `SIGTERM -> SIGKILL` grace timeout `>= 10s` (application enforces unified shutdown deadline `<= 9500ms`, default `9000ms`).
  - Run `>= 2` stateless replicas in staging to validate multi-instance coordination (`DATABASE_PROVIDER=postgres` + `REDIS_URL`). *(If testing SQLite fallback instead, strictly `1` instance + persistent SSD disk at `BOOKINGS_DB_PATH` is mandatory.)*
- **Recommended:**
  - `512 MB`–`1 GB` RAM per replica, outbound TLS (`:443`, `:6543`, `:5432` for out-of-band CLI jobs, Redis TLS port) allowed via egress rules.

### 2.2 PostgreSQL Hosting & Connection Requirements
- **Mandatory:**
  - Managed PostgreSQL (Supabase staging project) exposing **Supavisor Transaction Mode (`:6543`)** for `DATABASE_URL` (`kdc_app.<project_ref>`) and **Direct / Session Mode (`:5432`)** for out-of-band `MIGRATION_DATABASE_URL` (`postgres` / DBA role).
  - **Strict Separation:** `MIGRATION_DATABASE_URL` MUST NOT be present in live Express runtime container environment variables.
  - Explicit Root CA PEM verification (`SUPABASE_DB_CA_PATH` or `SUPABASE_DB_CA_CERT`) with `rejectUnauthorized: true` (multi-PEM chains validated block-by-block at boot).
  - Runtime role `kdc_app`: `NOSUPERUSER`, `NOBYPASSRLS`, non-owner, zero DDL rights, and RLS enabled with zero `PUBLIC` / `anon` / `authenticated` privileges (`verifyPgSchemaAndPrivileges()` enforces at startup when `PG_ENFORCE_LEAST_PRIVILEGE=true`).
  - Unnamed parameterized queries only (`NamedPreparedStatementForbiddenError` prevents `:6543` prepared-statement collisions).
- **Recommended:**
  - Provision staging Supabase project completely isolated from any production data; seed only synthetic/anonymized data.

### 2.3 Redis Hosting, TLS, ACL & Availability Requirements
- **Mandatory:**
  - Standalone Redis or fixed single-endpoint proxy supporting RESP2 on DB `/0` (`RespRedisClient` explicitly rejects Redis Cluster `-MOVED`/`-ASK` redirects and does not support Sentinel discovery).
  - TLS transport (`rediss://`) enforcing TLS 1.2+, SNI, and RFC 6125 `tls.checkServerIdentity()`; configure `REDIS_TLS_CA_PATH` or `REDIS_TLS_CA_CERT` if using a private/custom CA.
  - Minimal Redis ACL allowlist on DB `/0`: strictly **11 commands** (`-@all +ping +eval +time +zremrangebyscore +zcard +zadd +pexpire +exists +get +set +del`) scoped to `~<REDIS_KEY_PREFIX>*` (require trailing `:`, e.g., `kdc:staging:*`, covering `__startup_probe:*`, `rl:*`, and `retention:*`). Standard Redis `AUTH` (`noauth`), unused `/0` `SELECT`, and fire-and-forget `QUIT` are omitted (see [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md)).
  - `DEPLOYMENT_TOPOLOGY=multi-instance` and `RATE_LIMIT_FAIL_CLOSED=true` (enforced; `false` throws at startup). Outages must intentionally return HTTP `503 RATE_LIMIT_UNAVAILABLE` rather than failing open to `MemoryRateLimiter`.
  - Unique staging `REDIS_KEY_PREFIX` (e.g., `kdc:staging:`) so staging keys never collide with any other environment.
- **Recommended:**
  - `REDIS_POOL_MAX=8` per instance (bounds `1..32`); deploy provider HA / managed persistence so rate-limit & retention leases stay available.

### 2.4 Environment-Variable Inventory Summary
Environment configuration divides cleanly into seven groups (fully itemized in **Section 3**):
1. Server, Proxy & Shutdown (`NODE_ENV`, `HOST`, `PORT`, `PUBLIC_APP_URL`, `TRUST_PROXY`, `SHUTDOWN_DRAIN_TIMEOUT_MS`, `PG_SHUTDOWN_DRAIN_MS`)
2. Signing, Session & Desk Secrets (`DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, `IP_HASH_SECRET`, `CLINIC_DESK_PASSCODE`)
3. Database Provider & Retention (`DATABASE_PROVIDER`, `BOOKING_RETENTION_DAYS`, `RETENTION_ENABLED`, `BOOKINGS_DB_PATH` for SQLite only)
4. Managed PostgreSQL / Migration (`DATABASE_URL`, `MIGRATION_DATABASE_URL`, `SUPABASE_DB_CA_PATH`/`CERT`, `PG_POOL_MAX`, `PG_CONNECTION_TIMEOUT_MS`, `PG_IDLE_TIMEOUT_MS`, `PG_QUERY_TIMEOUT_MS`, `PG_ENFORCE_LEAST_PRIVILEGE`, `PG_VERIFY_PORTAL_TABLES`, `PG_EXPECTED_ROLE`)
5. Redis TLS & Rate Limiting (`DEPLOYMENT_TOPOLOGY`, `REDIS_URL`, `REDIS_KEY_PREFIX`, `REDIS_POOL_MAX`, `REDIS_TLS_CA_PATH`/`CERT`, `RATE_LIMIT_FAIL_CLOSED`, `RATE_LIMIT_ALLOW_MEMORY`)
6. Staff & Doctor Portals (`STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`, `DOCTOR_PAYMENT_WRITE_ENABLED`)
7. Client Maps & Optional Notification Channels (`VITE_GOOGLE_MAPS_API_KEY`, `CLINIC_WHATSAPP_NUMBER`, `WHATSAPP_*`, `TWILIO_*`, `RESEND_API_KEY`, `CLINIC_NOTIFY_*`)

### 2.5 Secret-Management Approach
- **Mandatory:**
  - Store all secrets exclusively in the hosting provider's encrypted runtime secret manager / KMS (never in `.env` files committed to Git, container layers, or `dist/`).
  - Production/staging secrets `DESK_SESSION_SECRET` and `PDF_SIGNING_SECRET` must be `>= 32` characters (`server.ts` enforces minimum length and fails boot otherwise). If `PORTAL_SESSION_SECRET` is explicitly set, it must also be `>= 32` characters (otherwise derives via HMAC-SHA256 from `DESK_SESSION_SECRET`).
  - Rotate staging secrets independently from development/production; use separate credentials for `kdc_app` (runtime DML) vs `postgres` (migrations).
  - Never pass backend secrets with `VITE_` prefix; only `VITE_GOOGLE_MAPS_API_KEY` (referrer-restricted to the staging origin) belongs in client builds.
- **Recommended:**
  - Explicitly set dedicated 64-hex `PORTAL_SESSION_SECRET` and `IP_HASH_SECRET` (`openssl rand -hex 32`) rather than relying on `DESK_SESSION_SECRET` fallback derivations (`HMAC-SHA256` for portal tokens; `HKDF-SHA256` for IP hashes), isolating key domains.

### 2.6 `PUBLIC_APP_URL` & Allowed-Origin Configuration
- **Mandatory:**
  - Note: The codebase does **not** use an `ALLOWED_ORIGINS` env var. Same-origin CSRF/POST protection (`isSameOriginPost()` and `hasCrossOriginCookieCsrfRisk()` in `server.ts`), canonical links, OpenGraph, JSON-LD, `/robots.txt`, `/sitemap.xml`, and slip/PDF URLs all derive strictly from `PUBLIC_APP_URL`.
  - In `NODE_ENV=production`, `PUBLIC_APP_URL` is **mandatory** and must be a pure `https://` origin (`scheme://host[:port]`) with no credentials, path, query string, or fragment.
  - Build/runtime consistency (`AUD71-07`): Either build `dist/` with `PUBLIC_APP_URL` **unset** (preserving `__PUBLIC_APP_URL__` for dynamic runtime injection) OR build with `PUBLIC_APP_URL` set to the **exact** staging HTTPS origin used at runtime (`assertBuiltHtmlMatchesRuntimeUrl()` aborts boot on mismatch).
  - CSP (`buildSecurityCspHeader()` in `server.ts`) restricts `frame-ancestors 'none'`, `form-action 'self'`, `object-src 'none'`, and allows only `'self'` plus Google Fonts & Google Maps endpoints.
  - Calibrate `TRUST_PROXY` (`false` direct; `loopback`/`linklocal`/`uniquelocal` or explicit LB/CDN IP/CIDR literals) so `req.ip` reflects real client IPs without header spoofing (`TRUST_PROXY=true` and integer hop counts are rejected).
- **Recommended:**
  - Configure HTTP->HTTPS redirect and `www`->canonical redirect at the staging ingress CDN/proxy so browsers never hit non-canonical origins.

### 2.7 Database Migration Execution Order (Out-of-Band Migration vs. Application Runtime)
- **Credential & Role Separation:**
  - **Out-of-Band Migration Execution (`MIGRATION_DATABASE_URL`):** Executed manually/from CI migration job over Direct/Session (`:5432`) with database migration administrator credentials (`postgres` or dedicated migrator role). Never embedded in application runtime environments.
  - **Application Runtime Deployment (`DATABASE_URL`):** Executed by Express `server.ts` replicas over Supavisor Transaction Mode (`:6543`) with least-privilege runtime database credentials (`kdc_app.<project_ref>`). Performs **zero DDL** and validates `0001`–`0006` structural, RLS, and audit-policy parity read-only at startup via `verifyPgSchemaAndPrivileges()`.
- **Mandatory Sequence (Before Booting Express Replicas):**
  1. Provision empty staging PostgreSQL database.
  2. Apply SQL migrations **in exact order** out-of-band using `MIGRATION_DATABASE_URL` (`postgres` / DBA owner over `:5432`):
     1. `supabase/migrations/0001_initial_schema.sql`
     2. `supabase/migrations/0002_rls_and_role.sql`
     3. `supabase/migrations/0003_portals_and_payments.sql`
     4. `supabase/migrations/0004_phase0_clinical_retention_fk.sql` *(Stage 8A Phase 0: `ON DELETE RESTRICT` on `clinical_records.appointment_id`)*
     5. `supabase/migrations/0005_optional_patient_email.sql` *(Stage 7.3E: nullable `appointments.patient_email TEXT`; required at boot by `server/pgSchemaVerify.ts`)*
  3. Enable `kdc_app` login out-of-band (`ALTER ROLE kdc_app WITH LOGIN PASSWORD '<dba-secret>';`).
  4. If seeding from a sanitized SQLite snapshot via `server/migration/cli.ts`:
     - Verify `walBytes = 0` on the copied snapshot (never touch live `data/clinic-bookings.sqlite`).
     - Run `--dry-run --reconcile` (`0` rejects, `0` pre-flight collisions).
     - Run `--execute` with `PG_QUERY_TIMEOUT_MS=30000` (auto-defaulted in `parseMigrationPgConfig()`), verifying `12/12` reconciliation pass.
     - Run repeat `--execute` idempotency check (`0` duplicate audit rows, identical digests).
  5. **Only after migrations/seeding finish**, deploy and boot `server.ts` replicas with **runtime** `DATABASE_URL` (`kdc_app`, keeping `MIGRATION_DATABASE_URL` unset). *(Booting `server.ts` first inserts `acct-env-*` rows that can collide with migrated `portal_accounts` usernames/emails, and booting before `0005` fails `PgSchemaVerificationError`.)*

### 2.8 Runtime Database Connection Configuration
- **Mandatory:**
  - `DATABASE_PROVIDER=postgres`
  - `DATABASE_URL=postgresql://kdc_app.<project_ref>:<URL_ENCODED_PASSWORD>@<pooler>:6543/postgres`
  - `SUPABASE_DB_CA_PATH` or `SUPABASE_DB_CA_CERT` configured and readable.
  - `PG_ENFORCE_LEAST_PRIVILEGE=true`, `PG_VERIFY_PORTAL_TABLES=true`, `PG_EXPECTED_ROLE=kdc_app`.
- **Recommended:**
  - `PG_POOL_MAX=5` (bounds `1..20`; keep low per replica so multi-replica total fits Supavisor pool quota), `PG_CONNECTION_TIMEOUT_MS=5000` (`1000..30000`), `PG_IDLE_TIMEOUT_MS=30000` (`5000..120000`), `PG_QUERY_TIMEOUT_MS=5000` (`1000..30000`, matching DB role `statement_timeout = 5000ms`), `BOOKING_RETENTION_DAYS=90` (`7..3650`), `RETENTION_ENABLED=true` (coordinated across replicas by PG advisory lock `(4, 194827361)` + 5.1h Redis `RETENTION` lease cooldown).

### 2.9 Health Checks, Readiness Checks & Monitoring
- **Mandatory:**
  - Configure platform HTTP health/readiness probe to **`GET /healthz`**.
  - Verified behavior (`server.ts:1609-1622`): unauthenticated, sets `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`, flips immediately to `503 { ok: false }` when `isShuttingDown=true`, otherwise executes `activeRuntime.checkHealth(2000)` (`BEGIN READ ONLY` + `SELECT 1`) and returns `200 { ok: true }` or `503 { ok: false }`.
  - Configure log alerts on `[RATE LIMITER]` (triggers immediately on Redis fail-closed `503` outages), `[SHUTDOWN WARNING]`, `[RETENTION WARNING]`, and repeated `/healthz` `503` failures.
- **Recommended:**
  - Synthetic staging uptime check hitting `GET /healthz` and `GET /api/appointments/availability` every `30s–60s`.

### 2.10 Logging & Error Handling
- **Mandatory:**
  - Express centralized error handler (`createCentralizedErrorHandler()`) and `getSafeLogPath()` automatically redact slip codes, appointment IDs, payment IDs, query params, JWTs, PEM certs, and connection URLs before writing logs, returning generic `{ error: 'Internal server error.' }` (`500`) or `503 RATE_LIMIT_UNAVAILABLE` without stack traces.
  - Startup failures run through `formatSanitizedStartupError()` so secrets/URLs never leak on misconfigured boots.
- **Recommended:**
  - Aggregate stdout/stderr into the staging log sink with `14–30` day retention and alert rules for `[PROCESS ERROR]`, `[RATE LIMITER]`, and exit code `1`.

### 2.11 Backup & Recovery Requirements
- **Mandatory:**
  - Automated daily Supabase/PostgreSQL backups + WAL PITR enabled before opening staging to sustained QA.
  - Pre-migration / pre-smoke-test logical backup (`pg_dump` via `:5432`) because `payments` and `payment_audit_log` enforce append-only / `ON DELETE RESTRICT` financial immutability (`0003`/`0004`) and payment test rows cannot simply be deleted.
  - *(If any SQLite fallback snapshot is taken)* never raw-copy a live WAL DB; use `sqlite3 .backup` or `VACUUM INTO` + `PRAGMA integrity_check;`.
- **Recommended:**
  - Rehearse one point-in-time or snapshot restore on staging before promoting architecture to production.

### 2.12 Shutdown & Restart Behavior
- **Mandatory:**
  - Container stop grace period must be `>= 10s` so the app's unified `<= 9500ms` shutdown deadline (default `SHUTDOWN_DRAIN_TIMEOUT_MS=6500` + `PG_SHUTDOWN_DRAIN_MS=2500` = `9000ms`) completes HTTP draining (`server.close` / `closeIdleConnections`) + concurrent Redis (`rateLimiter.close()`) and DB teardown (`pool.end()`) cleanly before `SIGKILL`.
  - Rolling restarts preserve the `5.1h` Redis `retention:cooldown` key (`RedisRetentionLeaseCoordinator`) so rapid restarts do not trigger repeated retention sweeps.
  - Any forced close, timeout, or failed DB close exits with process code `1`.

---

## 3. Staging Environment-Variable Matrix

> **All examples use non-secret placeholders only.** No real credentials, tokens, or connection strings appear below.

| Variable Name | Purpose | Required / Optional | Example Format (Placeholder) | Classification | Build vs Runtime | Validation Behavior When Missing or Invalid |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | Enables production security headers, CSP, secret minimums, & fail-closed checks | **Required** | `production` | Non-secret | Build & Runtime | Treated as non-production if not `'production'`; `npm run start`/`build` set `production` via `cross-env` |
| `HOST` | TCP bind address for Express listener | **Required** (containers) | `0.0.0.0` | Non-secret | Runtime | Defaults to `127.0.0.1` if unset; throws `[CONFIG] Invalid HOST value` if invalid IP/hostname |
| `PORT` | HTTP listening port | Optional | `3000` | Non-secret | Runtime | Defaults to `3000` if unset or `NaN` |
| `PUBLIC_APP_URL` | Authoritative HTTPS origin for canonical/OG/JSON-LD, sitemap, slips, & CSRF same-origin check | **Required** (Runtime); Optional (Build) | `https://staging.example.invalid` | Non-secret | Build & Runtime | Missing in prod runtime throws `[SECURITY] Required production environment variable PUBLIC_APP_URL is missing`; rejects non-HTTPS in prod, paths/queries/hashes/creds, or build/runtime origin mismatch |
| `TRUST_PROXY` | Reverse proxy IP/CIDR allowlist for real client IP extraction | **Required** behind LB/CDN | `uniquelocal` (or CIDR list) | Non-secret | Runtime | Defaults to `false` (direct socket IP); rejects `'true'` or hop-count integers with `[SECURITY] Invalid TRUST_PROXY entry` |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | HTTP drain share of unified shutdown budget (ms) | Optional | `6500` | Non-secret | Runtime | Defaults to `6500`; clamped `[250..9500]`; combined sum `> 9500` logs `[CONFIG WARNING]` and clamps to `9500ms` |
| `PG_SHUTDOWN_DRAIN_MS` | DB/Redis close share of unified shutdown budget (ms) | Optional | `2500` | Non-secret | Runtime | Defaults to `2500`; clamped `[250..9500]`; combined sum `> 9500` clamps total deadline to `9500ms` |
| `DESK_SESSION_SECRET` | HMAC signing key for Clinic Desk sessions (& HMAC-SHA256 fallback for portal / HKDF-SHA256 fallback for IP keys) | **Required** | `<64-hex-placeholder>` | **Secret** | Runtime | Missing or `< 32` chars in prod throws `[SECURITY] ... DESK_SESSION_SECRET ...`; ephemeral random in dev |
| `PDF_SIGNING_SECRET` | HMAC signing key for `/api/appointments/slip.pdf` tokens | **Required** | `<64-hex-placeholder>` | **Secret** | Runtime | Missing or `< 32` chars in prod throws `[SECURITY] ... PDF_SIGNING_SECRET ...`; ephemeral random in dev |
| `PORTAL_SESSION_SECRET` | HMAC signing key for Staff & Doctor portal session cookies/tokens | Optional (Recommended) | `<64-hex-placeholder>` | **Secret** | Runtime | If set in prod with `< 32` chars throws `[SECURITY] PORTAL_SESSION_SECRET must be at least 32 characters`; if unset, derives HMAC-SHA256 key from `DESK_SESSION_SECRET` |
| `IP_HASH_SECRET` | HMAC key for PostgreSQL `v2` IP daily quota hashes | Optional (Recommended) | `<64-hex-placeholder>` | **Secret** | Runtime | Falls back to HKDF from `DESK_SESSION_SECRET` if unset (or `v1` SHA-256 if neither exists); dual-reads `v1` |
| `CLINIC_DESK_PASSCODE` | Passcode protecting `/desk` & `/api/desk/*` | **Required** (unless intentionally locked) | `<strong-passcode-placeholder>` | **Secret** | Runtime | Missing in prod logs `[SECURITY WARNING]` and locks `/api/desk/setup` + login (`503` locked response) |
| `DATABASE_PROVIDER` | Selects active storage backend (`sqlite` or `postgres`) | **Required** for PG staging | `postgres` | Non-secret | Runtime | Defaults to `sqlite` when unset; unknown values throw `DatabaseConfigurationError` (never falls back) |
| `BOOKINGS_DB_PATH` | SQLite DB file path (used **only** when `DATABASE_PROVIDER=sqlite`) | Optional (SQLite only) | `/var/data/clinic-bookings.sqlite` | Non-secret | Runtime | Defaults to `data/clinic-bookings.sqlite`; empty whitespace string throws `DatabaseConfigurationError` |
| `BOOKING_RETENTION_DAYS` | Retention period in days for non-clinical/non-billed expired bookings | Optional | `90` | Non-secret | Runtime | Defaults to `90`; non-integer or outside `7..3650` throws `DatabaseConfigurationError` in factory |
| `RETENTION_ENABLED` | Enables/disables startup & 6h retention purge | Optional | `true` (or `false` during rehearsal) | Non-secret | Runtime | Defaults to `true`; `'false'`/`'0'`/`'no'`/`'off'` disables both startup and scheduled purging |
| `DATABASE_URL` | PostgreSQL Supavisor `:6543` runtime DSN for `kdc_app` | **Required** (`postgres`) | `postgresql://kdc_app.<ref>:<pw>@<host>:6543/postgres` | **Secret** | Runtime | Missing/malformed/non-postgres/missing-db throws `PgConfigurationError` (no SQLite fallback) |
| `MIGRATION_DATABASE_URL` | Out-of-band `:5432` DBA DSN used strictly by migration CLI/DDL tools | **Required** (Migration CLI only; **omit** from app runtime) | `postgresql://postgres.<ref>:<pw>@<host>:5432/postgres` | **Secret** | Out-of-band CLI only | Missing throws `[CONFIG] MIGRATION_DATABASE_URL is required` in CLI; invalid URL/CA throws `PgConfigurationError` |
| `SUPABASE_DB_CA_PATH` | Filesystem path to PostgreSQL Root CA PEM bundle | **Required** (`postgres`, unless `_CERT` set) | `/etc/secrets/supabase-ca.crt` | Non-secret | Runtime & Migration | Missing file or invalid/partial X.509 PEM block throws `PgConfigurationError`; required unless `SUPABASE_DB_CA_CERT` is provided |
| `SUPABASE_DB_CA_CERT` | Inline PostgreSQL Root CA PEM bundle (`\n` supported) | **Required** (`postgres`, unless `_PATH` set) | `-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----` | Non-secret | Runtime & Migration | Invalid or malformed multi-PEM X.509 certificate block throws `PgConfigurationError` |
| `PG_POOL_MAX` | Max connections per instance pool (`1..20`) | Optional | `5` | Non-secret | Runtime | Defaults to `5`; out of `1..20` or non-int throws `DatabaseConfigurationError` in factory (clamped in `pgConnection`) |
| `PG_CONNECTION_TIMEOUT_MS` | PG TCP/TLS connect timeout (`1000..30000` ms) | Optional | `5000` | Non-secret | Runtime | Defaults to `5000`; out of `1000..30000` throws `DatabaseConfigurationError` in factory |
| `PG_IDLE_TIMEOUT_MS` | PG idle client release timeout (`5000..120000` ms) | Optional | `30000` | Non-secret | Runtime | Defaults to `30000`; out of `5000..120000` throws `DatabaseConfigurationError` in factory |
| `PG_QUERY_TIMEOUT_MS` | Client query timeout (`1000..30000` ms; migration defaults `30000`) | Optional | `5000` (runtime) / `30000` (migration) | Non-secret | Runtime & Migration | Defaults to `5000` runtime / `30000` migration CLI; out of `1000..30000` throws `DatabaseConfigurationError` |
| `PG_ENFORCE_LEAST_PRIVILEGE` | Enforces `NOSUPERUSER`, `NOBYPASSRLS`, non-owner checks at boot | Optional (Recommended `true`) | `true` | Non-secret | Runtime | Defaults to `true`; non-boolean throws `DatabaseConfigurationError`; privilege violation fails startup (`PgSchemaVerificationError`) |
| `PG_VERIFY_PORTAL_TABLES` | Verifies all 12 clinic/portal tables & audit immutability at boot | Optional (Recommended `true`) | `true` | Non-secret | Runtime | Defaults to `true`; non-boolean throws `DatabaseConfigurationError`; missing table/grant fails startup |
| `PG_EXPECTED_ROLE` | Expected `SELECT current_user` identity on PostgreSQL | Optional | `kdc_app` | Non-secret | Runtime | Defaults to `kdc_app`; invalid SQL identifier (`^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`) throws `DatabaseConfigurationError` |
| `DEPLOYMENT_TOPOLOGY` | Explicit single- vs multi-instance deployment attestation | **Required** (`multi-instance` in staging) | `multi-instance` | Non-secret | Runtime | Invalid value throws `[CONFIG] Invalid DEPLOYMENT_TOPOLOGY`; required `'single-instance'` when omitting `REDIS_URL` in prod |
| `REDIS_URL` | Managed TLS Redis endpoint (`rediss://...` on `/0`) | **Required** (Staging / multi-instance / prod default) | `rediss://<user>:<pw>@<host>:6379/0` | **Secret** | Runtime | Missing in prod/multi-instance throws `[CONFIG]` unless single-instance memory approval is active; non-`rediss://`/`redis://` or bad DB index throws |
| `REDIS_KEY_PREFIX` | Key namespace isolating staging buckets & retention leases | **Required** (for isolation; default `kdc:`) | `kdc:staging:` | Non-secret | Runtime | Defaults to `kdc:`; invalid chars or length `> 64` throws `[CONFIG] REDIS_KEY_PREFIX contains unsupported characters` |
| `REDIS_TLS_CA_PATH` | Filesystem path to private Redis TLS CA PEM bundle | Optional | `/etc/secrets/redis-ca.crt` | Non-secret | Runtime | Missing file, non-`rediss://` URL, or invalid X.509 PEM block throws `[CONFIG]` |
| `REDIS_TLS_CA_CERT` | Inline private Redis TLS CA PEM bundle | Optional | `-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----` | Non-secret | Runtime | Non-`rediss://` URL or malformed X.509 PEM block throws `[CONFIG]` |
| `REDIS_POOL_MAX` | Pooled Redis sockets per process (`1..32`) | Optional | `8` | Non-secret | Runtime | Defaults to `8`; out-of-range numeric values clamp to `1..32` |
| `RATE_LIMIT_FAIL_CLOSED` | Forces HTTP `503 RATE_LIMIT_UNAVAILABLE` on Redis runtime outages | Optional (Default `true`; must not be `false`) | `true` | Non-secret | Runtime | Invalid non-bool throws `[CONFIG]`; `'false'` throws in production or multi-instance |
| `RATE_LIMIT_ALLOW_MEMORY` | Emergency SQLite single-instance override to allow in-memory rate limits | Optional (**Do NOT set `true`** in PG/multi-instance staging) | `false` | Non-secret | Runtime | Rejected if `'true'` alongside `DEPLOYMENT_TOPOLOGY=multi-instance` or worker env vars `> 1`, or without `DEPLOYMENT_TOPOLOGY=single-instance` |
| `STAFF_PORTAL_USERNAME` | Env-managed staff account username (`acct-env-staff`) | **Required** (to enable Staff portal) | `staging.staff` | Non-secret | Runtime | If either username or password is missing, staff portal stays locked in production |
| `STAFF_PORTAL_PASSWORD` | Env-managed staff account password | **Required** (to enable Staff portal) | `<strong-password-placeholder>` | **Secret** | Runtime | Paired with `STAFF_PORTAL_USERNAME`; omitting locks staff portal in production |
| `STAFF_PORTAL_DISPLAY_NAME` | UI display name for env-managed staff account | Optional | `Front Desk Staff (Staging)` | Non-secret | Runtime | Defaults to `'Front Desk Staff'` |
| `STAFF_PORTAL_EMAIL` | Optional email login identifier for staff portal | Optional | `staff-staging@example.invalid` | Non-secret | Runtime | Treated as `undefined` when unset |
| `DOCTOR_PORTAL_USERNAME` | Env-managed doctor account username (`acct-env-doctor`) | **Required** (to enable Doctor portal) | `dr.staging` | Non-secret | Runtime | If either username or password is missing, doctor portal stays locked in production |
| `DOCTOR_PORTAL_PASSWORD` | Env-managed doctor account password | **Required** (to enable Doctor portal) | `<strong-password-placeholder>` | **Secret** | Runtime | Paired with `DOCTOR_PORTAL_USERNAME`; omitting locks doctor portal in production |
| `DOCTOR_PORTAL_DISPLAY_NAME` | UI display name for env-managed doctor account | Optional | `Dr. Saravan Kumar Vemula, BDS` | Non-secret | Runtime | Defaults to `'Dr. Saravan Kumar Vemula, BDS'` |
| `DOCTOR_PORTAL_EMAIL` | Optional email login identifier for doctor portal | Optional | `doctor-staging@example.invalid` | Non-secret | Runtime | Treated as `undefined` when unset |
| `DOCTOR_PAYMENT_WRITE_ENABLED` | Grants default payment write/refund permissions to doctor accounts | Optional (`false` recommended) | `false` | Non-secret | Runtime | Defaults to `false` (strict `'true'` check) |
| `VITE_GOOGLE_MAPS_API_KEY` | Browser Google Maps embed API key (referrer-restricted) | Optional | `<referrer-restricted-maps-key>` | **Client-Public Key** (Never server secret) | **Build time** | Maps component falls back if unset; changing requires re-running `npm run build` |
| `CLINIC_WHATSAPP_NUMBER` | Clinic WhatsApp target number for booking notifications | Optional | `919999999999` | Non-secret | Runtime | Defaults to verified clinic number (`919948604141`) if unset or invalid length |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta WhatsApp Cloud API phone number ID (omit in staging unless sandboxed) | Optional | `<meta-phone-id>` | Non-secret | Runtime | Skips Meta Cloud delivery if unset or `WHATSAPP_ACCESS_TOKEN` missing |
| `WHATSAPP_ACCESS_TOKEN` | Meta WhatsApp Cloud API bearer token | Optional (**Omit in staging**) | `<meta-token-placeholder>` | **Secret** | Runtime | Falls back to Twilio/manual link if unset |
| `WHATSAPP_API_VERSION` | Meta Graph API version | Optional | `v27.0` | Non-secret | Runtime | Defaults to `'v27.0'` when unset; sanitized to `[a-zA-Z0-9._-]` |
| `TWILIO_ACCOUNT_SID` | Twilio fallback account SID (omit in staging) | Optional (**Omit in staging**) | `<twilio-sid-placeholder>` | Non-secret / Sensitive | Runtime | Skips Twilio delivery if SID, auth token, or From number missing |
| `TWILIO_AUTH_TOKEN` | Twilio fallback auth token | Optional (**Omit in staging**) | `<twilio-token-placeholder>` | **Secret** | Runtime | Skips Twilio delivery if missing |
| `TWILIO_WHATSAPP_FROM` | Twilio WhatsApp sender (`whatsapp:+...`) | Optional | `whatsapp:+14155238886` | Non-secret | Runtime | Prepends `whatsapp:` automatically if omitted; skips Twilio if missing |
| `RESEND_API_KEY` | Resend email API key (omit in staging unless sandboxed) | Optional (**Omit in staging**) | `<resend-key-placeholder>` | **Secret** | Runtime | Skips clinic email alerts if missing or `CLINIC_NOTIFY_EMAIL` unset |
| `CLINIC_NOTIFY_EMAIL` | Destination email for booking alerts | Optional | `staging-alerts@example.invalid` | Non-secret | Runtime | Skips email delivery if unset |
| `CLINIC_NOTIFY_FROM_EMAIL` | Sender address for Resend alerts | Optional | `appointments@example.invalid` | Non-secret | Runtime | Defaults to `'appointments@krishnadentalclinic.local'` |

---

## 4. Pre-Staging Execution Checklist (Awaiting Separate Approval)

1. Provision staging Supabase PostgreSQL + TLS Redis (`rediss://.../0`), configure ACLs, and obtain Root CA PEMs.
2. Apply `supabase/migrations/0001` through `0006` out-of-band via `MIGRATION_DATABASE_URL`, then activate `kdc_app` login.
3. Run Stage 6 migration `--dry-run --reconcile` -> `--execute` -> repeat `--execute` against an isolated sanitized SQLite snapshot (`walBytes = 0`).
4. Populate staging runtime secrets & non-secret env vars per Section 3 (omitting `MIGRATION_DATABASE_URL` and live patient notification credentials).
5. Build `dist/` (`npm run build`), deploy `>= 2` replicas, calibrate `TRUST_PROXY`, verify `/healthz`, execute the Stage 7 validation suite (including Redis outage `503` + recovery drill and `SIGTERM` drain), and collect Go/No-Go sign-off before production.
