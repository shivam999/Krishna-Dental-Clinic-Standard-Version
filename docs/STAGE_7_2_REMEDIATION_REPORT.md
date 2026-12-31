# Krishna Dental Clinic — Stage 7.2 Local Remediation Report (`AUD71-01` through `AUD71-07`)

**Milestone:** Stage 7.2 Local Remediation (`LOC-01` through `LOC-05`)  
**Scope:** Local workspace code, configuration, tests, and documentation ONLY (zero staging provisioning, zero production deployment, zero connections to external Supabase/Redis, legacy Windows PostgreSQL port `5432` untouched, zero new npm dependencies, Stage 8 UI features & Stage 8A Phase 0 untouched).

---

## 1. Executive Summary

All seven findings identified in the Stage 7.1 code review (`AUD71-01` through `AUD71-07`) have been remediated in the local workspace and verified across TypeScript type-checking (`npm run lint`), production bundle build (`npm run build`), the default offline test suite (`64 passed, 0 failed, 10 live-PG skipped`), and the isolated PostgreSQL `18.4` (`127.0.0.1:55433`, TLS `verify-full`, least-privilege `kdc_app` + admin `kdc_test_admin`) rehearsal suite (`74 passed, 0 failed, 0 skipped`).

---

## 2. Subtask Mapping (`LOC-01`–`LOC-05` to `AUD71-01`–`AUD71-07`)

| Identifier | Scope Mapped |
| :--- | :--- |
| **`LOC-01`** | `AUD71-02` — Multi-certificate X.509 PEM CA bundle parsing & validation (`SUPABASE_DB_CA_*`, `REDIS_TLS_CA_*`) |
| **`LOC-02`** | `AUD71-01`, `AUD71-04`, `AUD71-05`, `AUD71-06`, `AUD71-07` — Core backend runtime hardening (`server/rateLimiter.ts`, `server/shutdownCoordinator.ts`, `server/publicAppUrl.ts`, `server/bookingsDb.ts`, `server/db/*`, `server/securityLogging.ts`, `server.ts`, `vite.config.ts`) |
| **`LOC-03`** | `AUD71-03` (Part A) — `.env.example`, `PRODUCTION_DEPLOYMENT_RUNBOOK.md`, and `RENDER_DEPLOYMENT_RUNBOOK.md` reconciliation |
| **`LOC-04`** | `AUD71-03` (Part B) — Reconciliation of all seven `docs/STAGE_7_*.md` architecture/security/readiness reports |
| **`LOC-05`** | Full local verification gate: `npm run lint`, `npm run build`, default `npx tsx --test`, and live PG `18.4` (`127.0.0.1:55433`) suite + deliverable generation |

---

## 3. Code & Runtime Changes by Finding

### 3.1 `AUD71-01` — Fail-Closed Production Rate Limiting, Topology Guards & Redis ACL Startup Probe
- **Files Modified:** [`server/rateLimiter.ts`](../server/rateLimiter.ts), [`server.ts`](../server.ts#L1516-L1596), [`server/securityLogging.ts`](../server/securityLogging.ts)
- **Changes:**
  - Added [`RateLimiterServiceUnavailableError`](../server/rateLimiter.ts#L11-L21) (`statusCode = 503`, `code = 'RATE_LIMIT_UNAVAILABLE'`) and `DeploymentTopology` (`'single-instance' | 'multi-instance'`).
  - `createRateLimiterFromEnv()` now rejects `RATE_LIMIT_ALLOW_MEMORY=true` in production unless `DEPLOYMENT_TOPOLOGY=single-instance` is also attested AND multi-instance worker/replica env indicators (`WEB_CONCURRENCY`, `INSTANCE_COUNT`, `REPLICAS`, `RENDER_INSTANCE_COUNT` > 1) are absent. Any `multi-instance` signal forces `REDIS_URL` regardless of `RATE_LIMIT_ALLOW_MEMORY`.
  - Added `RATE_LIMIT_FAIL_CLOSED` (default `true`): `RATE_LIMIT_FAIL_CLOSED=false` is explicitly forbidden in production and multi-instance deployments.
  - `RedisRateLimiter.isRateLimited()` defaults to `failClosed = true`: on runtime Redis failure, emits a throttled sanitized `[RATE LIMITER]` alert (`mode=fail-closed-503`, never logging credentials) and throws `RateLimiterServiceUnavailableError`, automatically recovering on subsequent requests when Redis returns.
  - Replaced inline `rateLimiter.isRateLimited()` calls in `server.ts` across all 5 rate-limited endpoints (`/api/appointments`, `/api/desk/setup`, `/api/desk/login`, `/api/portal/dev-setup`, `/api/portal/:role/login`) with [`enforceEndpointRateLimit()`](../server.ts#L1575-L1596), returning HTTP `503` with `Retry-After: 5` and JSON `{ error, code: 'RATE_LIMIT_UNAVAILABLE' }` instead of HTTP `429` or crash. `/healthz` continues returning `200`.
  - Added [`verifyRedisRateLimiterCapabilities()`](../server/rateLimiter.ts#L931-L976) invoked at boot: validates `PING` (`PONG`), runs an atomic Lua capability probe (`EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`) on a disposable `${keyPrefix}__startup_probe:<uuid>` key (`5000ms` TTL), and removes it via `DEL`. Boot aborts with sanitized `[CONFIG]` error if any ACL permission is denied.

### 3.2 `AUD71-02` (`LOC-01`) — Full Multi-Certificate PEM Bundle Validation
- **Files Modified:** [`server/pgConnection.ts`](../server/pgConnection.ts#L81-L125), [`server/rateLimiter.ts`](../server/rateLimiter.ts#L170-L215)
- **Changes:**
  - Replaced single-block PEM parsing with global extraction of every `-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----` block, rejecting any unclosed/stray `-----BEGIN`/`-----END` markers outside matched blocks and running `new crypto.X.509Certificate(block)` validation across **all** certificates in the bundle (catching corrupt intermediate or root certificates even when the first cert is valid).
  - Preserved strict TLS verification (`rejectUnauthorized: true`, RFC 6125 `checkServerIdentity`, TLS 1.2+ minimum).

### 3.3 `AUD71-04` — Unified Bounded Graceful Shutdown Deadline & Honest Telemetry
- **Files Created / Modified:** [`server/shutdownCoordinator.ts`](../server/shutdownCoordinator.ts), [`server.ts`](../server.ts#L2959-L3009)
- **Changes:**
  - Created [`resolveShutdownBudget()`](../server/shutdownCoordinator.ts#L30-L71) and [`executeGracefulShutdown()`](../server/shutdownCoordinator.ts#L144-L320).
  - Enforces a single unified container shutdown deadline capped at `MAX_CONTAINER_SHUTDOWN_BUDGET_MS = 9500ms` (default `6500 + 2500 = 9000ms`), warning via `[CONFIG WARNING]` when configured HTTP + DB timeouts exceed container stop limits.
  - Drains HTTP connections within `httpDrainTimeoutMs`, then closes the Redis client pool and database/SQLite WAL **concurrently** under the remaining `hardDeadlineAt - Date.now()` budget.
  - Never reports `dbClosed=true`, `walCheckpointed=true`, or `timedOut=false` if any component or the overall deadline timed out; sets process exit code `1` on forced/timed-out shutdowns while retaining backward-compatible clean SIGTERM logs.

### 3.4 `AUD71-05` — Explicit `env` & `nowMs` Dependency Injection
- **Files Modified:** [`server/bookingsDb.ts`](../server/bookingsDb.ts), [`server/db/sqlite/SqliteDatabaseRuntime.ts`](../server/db/sqlite/SqliteDatabaseRuntime.ts), [`server/db/postgres/postgresCryptoHelpers.ts`](../server/db/postgres/postgresCryptoHelpers.ts), [`server/db/postgres/PostgresBookingRepository.ts`](../server/db/postgres/PostgresBookingRepository.ts), [`server/db/postgres/PostgresPortalRepository.ts`](../server/db/postgres/PostgresPortalRepository.ts), [`server/db/postgres/PostgresDatabaseRuntime.ts`](../server/db/postgres/PostgresDatabaseRuntime.ts)
- **Changes:**
  - Added explicit `env = process.env` parameters across `getRetentionDays`, `computeIpHashCandidates`, `getDbFilePath`, `initBookingsDb`, `purgeExpiredRecords`, `SqliteDatabaseRuntime`, `PostgresBookingRepository`, `PostgresPortalRepository`, and `PostgresDatabaseRuntime` (including transaction-bound repository factories in `withTransaction()`).
  - Fixed `purgeExpiredRecords({ nowMs })` so all retention cutoffs (`cutoffIso`, `ipCutoffIso`, `desk_sessions`, `portal_sessions`) derive consistently from `nowMs`.

### 3.5 `AUD71-06` — Atomic Redis Server-Side `TIME` Clock Synchronization
- **Files Modified:** [`server/rateLimiter.ts`](../server/rateLimiter.ts#L42-L90)
- **Changes:**
  - Updated `SLIDING_WINDOW_LUA_SCRIPT` so Redis computes `redis.call('TIME')` directly inside the atomic Lua eval (`ARGV[4]` empty in production/multi-node paths), adding `0` extra network round trips while eliminating container clock-skew drift.
  - Deterministic unit tests continue passing explicit `ARGV[4]` when an injected `nowFn` override is supplied. Added `parseRedisTimeResponse()` and `RespRedisClient.time()` / `RespRedisClient.del()`.

### 3.6 `AUD71-07` — Build-Time vs. Runtime `PUBLIC_APP_URL` Consistency Gate
- **Files Created / Modified:** [`server/publicAppUrl.ts`](../server/publicAppUrl.ts), [`vite.config.ts`](../vite.config.ts), [`server.ts`](../server.ts#L1503-L1515)
- **Changes:**
  - Created centralized canonical origin validation and HTML consistency checks (`validatePublicAppUrl`, `injectBuildPublicUrlIntoHtml`, `inspectHtmlBuiltOrigin`, `assertBuiltHtmlMatchesRuntimeUrl`).
  - `vite.config.ts` now validates build-time `PUBLIC_APP_URL` loudly (removing silent catch) and tags baked builds with `<meta name="kdc-build-public-app-url" content="..." />`.
  - `server.ts` reads `dist/index.html` at startup in production and fails loudly before listening if a build-time origin was baked and conflicts with runtime `PUBLIC_APP_URL`.

---

## 4. Workspace Integrity & Test Harness Fix Note

- During initial `AUD71-05` test execution (`task-5022`), pre-existing test [`tests/securityRemediation.test.ts`](../tests/securityRemediation.test.ts#L546-L565) (`DEF-02`) called `createDatabaseRuntime({ env: { DATABASE_PROVIDER: 'sqlite' } })` while mutating global `process.env.BOOKINGS_DB_PATH` instead of including `BOOKINGS_DB_PATH` inside the injected `env` object. Once `SqliteDatabaseRuntime` strictly honored injected `env`, that test resolved default `data/clinic-bookings.sqlite` instead of its scratch file and inserted 3 `portal_accounts` rows (`acct-dev-staff`, `acct-env-staff`, `acct-env-doctor`) and 1 `portal_sessions` row (`2026-12-14T16:59:29Z`), leaving the existing clinic rows (`appointments=1`, `ip_daily_bookings=1`, `desk_config=1`) untouched.
- Remediation applied: updated `DEF-02` in `tests/securityRemediation.test.ts` to pass `BOOKINGS_DB_PATH: dbPath` inside `env`, removed only those 4 `DEF-02` test rows (`2026-12-14T16:59:%`) from `data/clinic-bookings.sqlite`, truncated the WAL (`walRemainingBytes = 0`, returning `portal_accounts=0, portal_sessions=0, appointments=1, ip_daily_bookings=1, desk_config=1`), recorded clean baseline SHA-256 `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`, and verified that SHA-256 remained byte-for-byte identical after every subsequent test run (default and live PG `18.4`).
