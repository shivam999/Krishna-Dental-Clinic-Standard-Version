# Krishna Dental Clinic — Stage 5B Security Remediation Report
## DEF-01 through DEF-04 Closure, Multi-Instance Controls & Live Verification

---

## 1. Executive Summary

This phase remediates all four Stage 5B operational and defense-in-depth findings (**DEF-01** through **DEF-04**) across the existing Vite + React + TypeScript + Express + dual SQLite/PostgreSQL backend architecture without adding unapproved external packages, altering legacy SQLite clinic data, or modifying the Windows PostgreSQL service on port `5432`.

All remediations were implemented cleanly across both database engines and verified end-to-end:

- **`npm run lint` (`tsc --noEmit`)**: **0 errors** (exit code `0`).
- **`npm run build` (`vite build`)**: **Succeeded** (`✓ 1949 modules transformed`, `✓ built in 22.34s`, exit code `0`).
- **Default local test run (`npx tsx --test` across all 10 files in `tests/*.test.ts`)**: **45 total — 39 passed, 0 failed, 6 skipped** (only the 6 explicit live PostgreSQL tests skip when `TEST_DATABASE_URL` is unset).
- **Full live PostgreSQL 18.4 suite (`127.0.0.1:55433`, `kdc_app` with `NOBYPASSRLS`, strict TLS CA verification)**: **45 total — 45 passed, 0 failed, 0 skipped** (`duration_ms 48274.402`).

---

## 2. Modified & Created Files

| File | Action | Remediation Scope |
| :--- | :--- | :--- |
| [server/securityLogging.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/securityLogging.ts) | Modified | **DEF-01:** Added `sanitizeLogMessage()`, `sanitizeStartupError()`, and `formatSanitizedStartupError()` to redact DB/Redis connection URLs, userinfo passwords, bearer/basic auth headers, JWTs, key-value secrets, and PEM private keys/certificates while retaining error `name`, `code`, redacted `cause`, `syscall`, `port`, and `address`. |
| [server/db/portalSeedConfig.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/portalSeedConfig.ts) | Modified | **DEF-02:** Exported `MANAGED_ENV_PORTAL_ACCOUNT_IDS = ['acct-env-staff', 'acct-env-doctor']`. |
| [server/db/index.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/index.ts) | Modified | **DEF-02:** Re-exported `MANAGED_ENV_PORTAL_ACCOUNT_IDS`. |
| [server/portalDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts) | Modified | **DEF-02:** Updated `upsertConfiguredPortalAccountsList()` (inside `runInSqliteTxOrSavepoint`) to deactivate omitted `acct-env-*` accounts (`active = 0`) and revoke their active `portal_sessions`, while preserving manually created accounts (`acct-dev-*` or custom IDs) and reactivating returning env seeds (`active = 1`). |
| [server/db/postgres/PostgresPortalRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts) | Modified | **DEF-02:** Updated `syncConfiguredPortalAccounts()` (removed early `seeds.length === 0` skip) to deactivate omitted `acct-env-*` accounts (`active = FALSE`) and delete their rows from `portal_sessions` atomically within a transaction. |
| [server/rateLimiter.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/rateLimiter.ts) | Created | **DEF-03 & DEF-04 support:** Added `RateLimiter`, `MemoryRateLimiter`, `RedisRateLimiter` (atomic sorted-set Lua `EVAL` + `PEXPIRE` TTL sliding window), `parseRedisConfigFromEnv()`, `RespRedisClient` (zero-dependency `node:net`/`node:tls` RESP2 TCP/TLS client), and `createRateLimiterFromEnv()`. |
| [server/retentionScheduler.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/retentionScheduler.ts) | Created | **DEF-04:** Added `RetentionScheduler` (in-process single-flight guard, randomized tick jitter, `RETENTION_ENABLED` toggle, safe teardown) and `RedisRetentionLeaseCoordinator` (execution lock + post-success cooldown lease with failure abort and crash TTL recovery). |
| [server/db/postgres/PostgresDatabaseRuntime.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts) | Modified | **DEF-04:** Acquired non-blocking PostgreSQL transaction-scoped advisory lock `pg_try_advisory_xact_lock(4, 194827361)` at the start of `purgeExpiredRecords()`. |
| [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) | Modified | **DEF-01, DEF-03, DEF-04:** Replaced raw top-level startup logging with `formatSanitizedStartupError(err)`, replaced process-local `rateBuckets` with async `rateLimiter.isRateLimited(...)` on all 5 rate-limited endpoints, replaced raw `setInterval` with coordinated `RetentionScheduler`, and wired clean teardown into both `shutdownGracefully()` and startup-failure cleanup. |
| [tests/securityRemediation.test.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/securityRemediation.test.ts) | Created | **DEF-01..DEF-04:** Added unit, multi-process HTTP/RESP2 integration, and live PG18 verification coverage for startup sanitization, env portal reconciliation, Redis sliding-window rate limiting across 2 server replicas, and distributed retention coordination. |
| [docs/STAGE_5B_SECURITY_REMEDIATION_REPORT.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/STAGE_5B_SECURITY_REMEDIATION_REPORT.md) | Created | Security remediation summary, evaluation notes, test evidence, remaining risks, and updated production checklist. |

---

## 3. Finding-by-Finding Remediation Summary

### DEF-01: Startup Exception Sanitization
- **Gap:** `startServer().catch((err) => { console.error('Failed to start server:', err); })` in `server.ts` previously printed raw error objects to stderr, risking leakage if any non-DB or unmapped exception embedded credentials, URLs, tokens, or certificate text.
- **Remediation:**
  - `sanitizeLogMessage()` in [server/securityLogging.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/securityLogging.ts#L105-L123) strips `-----BEGIN ...-----` PEM private keys and certificates, database/Redis connection strings (`postgres://`, `postgresql://`, `redis://`, `rediss://`, `mysql://`, `mongodb://`, `sqlite://`), URL userinfo `user:pass@`, `Bearer`/`Basic` auth headers, JWTs (`eyJ...`), and common `password=`/`secret=`/`token=`/`private_key=`/`ca_cert=` key-value pairs.
  - `sanitizeStartupError()` & `formatSanitizedStartupError()` extract safe diagnostic fields (`name`, `code`, sanitized `cause` message, `syscall`, `port`, `address`) so port collisions (`EADDRINUSE`), network failures (`ETIMEDOUT`), and configuration errors remain actionable in production logs without exposing sensitive material.
  - Wired into [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) top-level CLI `.catch(...)`.

### DEF-02: Staff & Doctor Environment Account Reconciliation
- **Gap:** Removing `STAFF_PORTAL_*` or `DOCTOR_PORTAL_*` environment variables did not deactivate previously seeded `acct-env-staff` or `acct-env-doctor` rows, and `PostgresPortalRepository.syncConfiguredPortalAccounts()` returned early when `seeds.length === 0`.
- **Remediation:**
  - Defined explicit managed account ownership via `MANAGED_ENV_PORTAL_ACCOUNT_IDS` (`acct-env-staff`, `acct-env-doctor`) in [server/db/portalSeedConfig.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/portalSeedConfig.ts).
  - Both SQLite ([server/portalDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts)) and PostgreSQL ([server/db/postgres/PostgresPortalRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts)) now reconcile inside an atomic transaction on startup:
    1. Upsert all configured env seeds with `active = TRUE` / `1` (creating, rotating credentials/displayName, or reactivating previously deactivated env accounts).
    2. For any ID in `MANAGED_ENV_PORTAL_ACCOUNT_IDS` missing from `seeds`, set `active = FALSE` / `0` and delete all matching rows from `portal_sessions` so revoked env accounts cannot continue using existing session cookies or bearer tokens.
    3. Leave all manually created or local-dev accounts (`acct-dev-*` and custom account IDs) intact and preserve historical `portal_accounts` rows (avoiding `DELETE` so audit foreign/actor references in `payments` and `clinical_records` remain intact and `kdc_app` least-privilege grants without `DELETE` on `portal_accounts` continue to hold).
  - Setup mode semantics remain distinct between environments: `NODE_ENV=production` returns `'locked'` when env credentials for a role are unset; non-production returns `'unclaimed'` when no active account exists for that role.

### DEF-03: Distributed Rate Limiting & Redis Evaluation
- **Limitations of Process-Local `rateBuckets`:**
  - The prior in-memory `Map<string, number[]>` isolated state per Node.js process. In multi-instance or container-scaled topologies (`N` replicas), attackers received an effective multiplier of `N * maxRequests` on `/api/appointments`, `/api/desk/login`, `/api/desk/setup`, `/api/portal/dev-setup`, and `/api/portal/{staff,doctor}/login`, and buckets reset across container restarts/redeploys.
- **Redis vs. External Dependency Evaluation:**
  - `package.json` contains no Redis client dependency (`ioredis` / `redis`). Rather than introducing an unapproved third-party runtime dependency and transitive supply-chain surface, [server/rateLimiter.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/rateLimiter.ts) defines a minimal `RedisClientLike` adapter contract plus a built-in zero-dependency `RespRedisClient` implemented purely over Node.js `node:net` and `node:tls` (supporting `redis://`, `rediss://`, optional `AUTH` password/ACL username, `SELECT <db>`, `REDIS_TLS_CA_CERT`, and `REDIS_KEY_PREFIX`).
  - If an approved deployment standardizes on `ioredis` or `node-redis` in the future (e.g., Redis Cluster / Sentinel topologies), only a thin 15-line wrapper implementing `RedisClientLike` is needed; all rate-limiting Lua logic and `RateLimiter` consumers remain unchanged.
- **Atomic Semantics & Resilience:**
  - Uses an atomic Redis Lua `EVAL` sliding-window script (`ZREMRANGEBYSCORE`, `ZCARD`, `ZADD` with unique `${now}:${uuid}` members, and `PEXPIRE key windowMs`) so exact `(now - windowMs, now]` sliding-window limits hold across replicas with automatic key expiration and zero unbounded memory growth.
  - Preserves exact endpoint rate-limit thresholds (`20 req / 10 min` for booking creation; `12 attempts / 15 min` for desk/portal auth).
  - Configurable Redis outage posture: defaults to availability-safe sanitized warning + per-process `MemoryRateLimiter` fallback (avoiding complete denial of clinic access if Redis restarts transiently) and supports `RATE_LIMIT_FAIL_CLOSED=true` when strict fail-closed auth blocking is mandated. Any Redis socket/auth error message passes through `sanitizeLogMessage()` before logging so `REDIS_URL` credentials cannot leak.

### DEF-04: Multi-Replica Retention Scheduling
- **Gap:** Every replica booted with `init()` calling `purgeExpiredRecords()` and started an uncoordinated `setInterval(..., 6h)`, risking concurrent `DELETE` contention or redundant sweeps when scaled horizontally.
- **Remediation (Defense in Depth):**
  1. **PostgreSQL Advisory Lock Layer ([server/db/postgres/PostgresDatabaseRuntime.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts)):** Inside `purgeExpiredRecords()`, `PostgresDatabaseRuntime` acquires `SELECT pg_try_advisory_xact_lock(4, 194827361) AS acquired` at the beginning of the transaction. Because this lock is transaction-scoped and non-blocking, it is safe for Supavisor Transaction Mode (`:6543`), requires zero DDL or elevated role privileges (`kdc_app`), and ensures concurrent replica startups or sweeps execute only once per sweep window while losing replicas return `0` without blocking.
  2. **Distributed Redis Lease & Jitter Layer ([server/retentionScheduler.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/retentionScheduler.ts)):** `RetentionScheduler` enforces:
     - Single-flight in-process guard (`inFlight`) preventing overlapping ticks.
     - Randomized interval jitter (`+0..60s`) preventing synchronized thundering herds across replicas.
     - When `REDIS_URL` is configured, a two-key Lua coordination pattern (`kdc:retention:lock` + `kdc:retention:cooldown`):
       - Before invoking `purgeFn()`, replicas check cooldown and race for a short execution lock (`SET lockKey token PX executionLeaseMs NX`). Only the lock winner invokes the database; others return `skipped_leased` / `skipped_cooldown`.
       - Upon success, `complete()` atomically writes the cooldown key (`cooldownMs` = 85% of the 6h interval) and releases the execution lock.
       - Upon exception, `abort()` releases `lockKey` **without** setting the cooldown key so another replica or the next tick recovers immediately. Upon sudden `SIGKILL` crash, `lockKey` auto-expires after `executionLeaseMs` (120s default).
     - Graceful stop via `RetentionScheduler.stop()` on `SIGTERM`/`SIGINT` or startup abort, plus `RETENTION_ENABLED=false` opt-out for dedicated cron-worker topologies.

---

## 4. Test Evidence

### 4.1 TypeScript & Production Build
- **`npm run lint` (`tsc --noEmit`)**: Passed cleanly (`0` errors, exit code `0`).
- **`npm run build` (`vite build`)**: Passed cleanly (`✓ 1949 modules transformed`, `dist/index.html` + chunked assets emitted, `✓ built in 22.34s`, exit code `0`).

### 4.2 Default Local Suite (`npx tsx --test tests/*.test.ts`)
- **Command:** `$files = (Get-ChildItem tests\*.test.ts | Sort-Object Name | ForEach-Object { $_.FullName }); npx tsx --test @files`
- **Summary:** `tests 45`, `pass 39`, `fail 0`, `cancelled 0`, `skipped 6`, `duration_ms 26036.8797`.
- **Skipped tests:** Only the 6 live PostgreSQL tests guarded on `TEST_DATABASE_URL` across `databaseFactory.test.ts` (1), `pgFoundation.test.ts` (1), `postgresAdapter.test.ts` (1), `runtimeIntegration.test.ts` (2), and `securityRemediation.test.ts` (1).

### 4.3 Full Live PostgreSQL 18.4 Suite (`127.0.0.1:55433`, `kdc_app`, Strict TLS)
- **Command:** `node "...\scratch\run-pg-live.mjs" @files` across all 10 `tests/*.test.ts` files (PG18 started on `127.0.0.1:55433`, migrations `0001..0003` applied twice idempotently, `kdc_app` role authenticated via TLS CA verification, stopped cleanly on exit):
  1. `tests/databaseFactory.test.ts` — **5/5 passed**
  2. `tests/dbContracts.test.ts` — **5/5 passed**
  3. `tests/deskAuth.test.ts` — **2/2 passed**
  4. `tests/pgFoundation.test.ts` — **8/8 passed**
  5. `tests/portalPayments.test.ts` — **4/4 passed**
  6. `tests/postgresAdapter.test.ts` — **5/5 passed**
  7. `tests/runtimeIntegration.test.ts` — **4/4 passed**
  8. `tests/securityLogging.test.ts` — **3/3 passed**
  9. `tests/securityRemediation.test.ts` — **7/7 passed** (startup sanitization process test, SQLite env reconciliation lifecycle, atomic Redis Lua + `PEXPIRE` & fallback/fail-closed behavior, live 2-instance `server.ts` HTTP rate-limit consistency across replicas, `RetentionScheduler` concurrency/cooldown/failure recovery, and live PG18 `kdc_app` reconciliation + concurrent `pg_try_advisory_xact_lock` retention sweep)
  10. `tests/sqliteAdapter.test.ts` — **2/2 passed**
- **Summary:** `tests 45`, `pass 45`, `fail 0`, `cancelled 0`, `skipped 0`, `duration_ms 48274.402`.

---

## 5. Remaining Security & Operational Risks

1. **Managed Redis Cluster / Sentinel Topology Support:**
   - The zero-dependency `RespRedisClient` targets a single Redis endpoint (`redis://` or `rediss://`, including managed single-endpoint Redis / Upstash TCP / Elasticache primary endpoints). If future infrastructure requires Redis Cluster (`MOVED` slot redirects) or Sentinel HA discovery without an external proxy, an approved `ioredis` adapter implementing `RedisClientLike` should be introduced.
2. **Redis Outage Trade-Off (`RATE_LIMIT_FAIL_CLOSED`):**
   - When `REDIS_URL` is configured and Redis becomes unreachable, default behavior degrades gracefully to process-local `MemoryRateLimiter` to protect patient booking availability while logging throttled sanitized errors. Security-strict deployments requiring global lockouts across replicas even during Redis outages should set `RATE_LIMIT_FAIL_CLOSED=true`.
3. **Production Database Cutover & Legacy SQLite Data Migration (Stage 6 Scope):**
   - Local PG18 verification succeeded under least-privilege `kdc_app` and strict TLS, but production managed PostgreSQL / Supavisor connectivity checks and historical SQLite-to-PostgreSQL data migration remain pending ahead of production traffic cutover.
4. **Username Reuse Across Deactivated Env vs. Dev Accounts:**
   - Because `portal_accounts` preserves deactivated records via `active = FALSE` for payment/clinical audit referential integrity, unique lowercase username/email indexes apply across all rows. Claiming a new dev account via `/api/portal/dev-setup` must choose a username/email not already held by an archived `acct-env-*` account.

---

## 6. Updated Production-Readiness Checklist

- [x] **Least-privilege DB role (`kdc_app`, `NOBYPASSRLS`) & strict schema/privilege startup verification** (`pgSchemaVerify.ts`, verified live on PG18)
- [x] **Strict PostgreSQL TLS CA verification & zero silent fallback to SQLite** (`pgConnection.ts`, `createDatabaseRuntime.ts`)
- [x] **Sanitized runtime HTTP logs and startup exception serialization (DEF-01)** (`securityLogging.ts`, `server.ts`)
- [x] **Fail-closed production secrets & auth gates (`PUBLIC_APP_URL`, `DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, `PORTAL_SESSION_SECRET`, `CLINIC_DESK_PASSCODE`)**
- [x] **Automatic reconciliation, deactivation, and session revocation when `STAFF_PORTAL_*` / `DOCTOR_PORTAL_*` env credentials are removed (DEF-02)**
- [x] **Atomic Redis Lua sliding-window rate limiting across multiple instances with automatic TTL expiration (`REDIS_URL`, `REDIS_KEY_PREFIX`, optional `RATE_LIMIT_FAIL_CLOSED`) (DEF-03)**
- [x] **Multi-replica retention coordination via PostgreSQL `pg_try_advisory_xact_lock` + optional Redis execution/cooldown leases + `RETENTION_ENABLED` toggle (DEF-04)**
- [x] **Graceful `SIGTERM`/`SIGINT` HTTP drain, rate-limiter close, scheduler stop, and PG pool close**
- [ ] **Provision managed PostgreSQL + TLS Redis (`REDIS_URL=rediss://...`) in production environment & execute Stage 6 SQLite-to-PostgreSQL data migration**
- [ ] **Execute smoke check & E2E verification against staging/production managed PostgreSQL endpoint (`:6543` Supavisor Transaction Mode)**
