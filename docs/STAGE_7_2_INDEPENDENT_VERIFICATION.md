# Krishna Dental Clinic — Stage 7.2 Independent Completion Verification

**Audit Type:** Read-Only Independent Verification of Stage 7.2 (`AUD71-01`–`AUD71-07`, `LOC-01`–`LOC-05`)  
**Workspace Constraints Verified:** Zero source edits, zero database mutations (`data/clinic-bookings.sqlite` SHA-256 unchanged: `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`), zero staging/production connections, zero external Redis/Supabase connections, legacy Windows PostgreSQL (`:5432`) untouched, zero packages installed.

---

## 1. Independent Verification Summary & Commands Run

| Verification Gate | Command Executed (Read-Only Run) | Observed Result |
| :--- | :--- | :--- |
| TypeScript (`tsc --noEmit`) | `npm run lint` | **PASS** — Exit code `0`, `0` diagnostics |
| Production Client Build | `npm run build` | **PASS** — Exit code `0`; `dist/index.html` retains `__PUBLIC_APP_URL__` placeholders cleanly; `dist/assets/*.js` contains `0` backend secret references |
| Default Offline Suite | `npx tsx --test tests/*.test.ts` | **PASS** — `74` total: **`64` passed**, **`0` failed**, **`10` skipped** (`40,952.79ms`; all 10 skipped tests are live PostgreSQL tests explicitly gated when `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` are unset) |
| Isolated Live PostgreSQL `18.4` Suite | Scratch PG `18.4` (`127.0.0.1:55433`, `ssl=on`, `hostssl scram-sha-256`, `verify-full`, migrations `0001`–`0004`, `kdc_app` + `kdc_test_admin`) | **PASS** — `74` total: **`74` passed**, **`0` failed**, **`0` skipped** (`50,631.28ms`) |
| Workspace SQLite Integrity | `Get-FileHash data\clinic-bookings.sqlite -Algorithm SHA256` before/after both suites | **PASS** — Identical `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247` (`163,840` bytes, no `-wal`/`-shm`) |

*(Note: Skipped tests in the offline run are counted separately as skipped and never reported as passed; full execution without skips occurred only in the isolated `127.0.0.1:55433` live PG `18.4` run.)*

---

## 2. Finding-by-Finding Technical Evidence

### 2.1 `AUD71-01` (`LOC-02`) — Redis Runtime Fail-Closed, ACL Probe, HTTP 503 & Recovery
- **Actual Source Files & Functions:**
  - [`RateLimiterServiceUnavailableError`](../server/rateLimiter.ts#L11-L21), [`RedisRateLimiter`](../server/rateLimiter.ts#L820-L885), [`verifyRedisRateLimiterCapabilities`](../server/rateLimiter.ts#L931-L976), [`createRateLimiterFromEnv`](../server/rateLimiter.ts#L978-L1063) in `server/rateLimiter.ts`
  - [`startServer` & `enforceEndpointRateLimit`](../server.ts#L1513-L1601) in `server.ts` (wired at all 5 endpoints: [`L1699`](../server.ts#L1699), [`L1916`](../server.ts#L1916), [`L1956`](../server.ts#L1956), [`L2140`](../server.ts#L2140), [`L2217`](../server.ts#L2217))
  - [`createCentralizedErrorHandler`](../server/securityLogging.ts#L63-L74) in `server/securityLogging.ts`
- **Observed Implementation Evidence:**
  - Production without `REDIS_URL` rejects `RATE_LIMIT_ALLOW_MEMORY=true` unless `DEPLOYMENT_TOPOLOGY=single-instance` is also set AND `WEB_CONCURRENCY`, `INSTANCE_COUNT`, `REPLICAS`, and `RENDER_INSTANCE_COUNT` are all `<= 1`/unset. `DEPLOYMENT_TOPOLOGY=multi-instance` rejects memory fallback unconditionally.
  - `RATE_LIMIT_FAIL_CLOSED=false` throws `[CONFIG]` in both production and multi-instance modes. Default `RedisRateLimiter.failClosed` is `true`, throwing `RateLimiterServiceUnavailableError` (`503`) with throttled sanitized logging (`mode=fail-closed-503`) on Redis failures and resuming normal Redis evaluation automatically once Redis recovers.
  - Startup invokes `verifyConnectivity()` -> `verifyRedisRateLimiterCapabilities()`, checking `PING`, atomic `EVAL` (`SLIDING_WINDOW_LUA_SCRIPT` using `TIME`/`ZREMRANGEBYSCORE`/`ZCARD`/`ZADD`/`PEXPIRE`) on `${keyPrefix}__startup_probe:<uuid>`, and `DEL` cleanup.
  - All 5 rate-limited endpoints return `HTTP 503` + `Retry-After: 5` + `{ code: 'RATE_LIMIT_UNAVAILABLE' }` during Redis outage, while `/healthz` stays `200`.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-01` config guard, ACL probe/cleanup, live `server.ts` outage -> `503` -> recovery): **PASS** (`27.29ms`, `155.67ms`, `2,253.09ms`).
  - `tests/securityRemediation.test.ts` (`DEF-03` unit + multi-instance live replicas): **PASS** (`2,877.97ms`).
  - `tests/stage7Remediation.test.ts` (`Phase 3` startup fail-closed & TLS/pool isolation): **PASS** (`2,264.84ms`).
- **Missing / Insufficient Coverage:** In-process mock RESP2 TCP server simulates `NOPERM` ACL responses rather than a real external Redis Stack binary, and only 5 explicitly rate-limited auth/booking endpoints exist to test.
- **Residual Risk:** Low. If an operator explicitly pairs `RATE_LIMIT_ALLOW_MEMORY=true` + `DEPLOYMENT_TOPOLOGY=single-instance` on an undocumented multi-replica platform that exports none of `WEB_CONCURRENCY`/`REPLICAS`/`INSTANCE_COUNT`/`RENDER_INSTANCE_COUNT`, process-local memory limits will run per replica.
- **Status:** **`PASS`**

---

### 2.2 `AUD71-02` (`LOC-01`) — Multi-PEM CA Certificate Bundle Validation
- **Actual Source Files & Functions:**
  - [`loadAndValidateCaPem`](../server/pgConnection.ts#L81-L130) in `server/pgConnection.ts`
  - [`loadAndValidateRedisCaPem`](../server/rateLimiter.ts#L162-L206) in `server/rateLimiter.ts`
- **Observed Implementation Evidence:**
  - Matches all `-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----` blocks globally (`/g`), strips matched blocks to verify no unclosed/stray `-----BEGIN` or `-----END` fragments remain, and validates every extracted cert block individually with `new crypto.X509Certificate(block)`. Both PG (`ssl.rejectUnauthorized: true`) and Redis (`rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`, `tls.checkServerIdentity`) reject corrupt intermediate/trailing blocks.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-02 (LOC-01)` 2-cert bundle valid + cert1-valid/cert2-corrupt + dangling BEGIN for both `SUPABASE_DB_CA_*` and `REDIS_TLS_CA_*`): **PASS** (`11.81ms`).
  - Live scratch PG `18.4` (`verify-full`) and live mock Redis `rediss://` TLS tests: **PASS**.
- **Missing / Insufficient Coverage:** Non-PEM plain-text garbage outside `-----BEGIN`/`-----END` alongside a valid cert block is ignored rather than rejected unless it breaks block syntax; live scratch PG TLS uses a 1-tier scratch CA while multi-PEM parsing is verified via unit test using `tls.rootCertificates`.
- **Residual Risk:** Very low. Node TLS still ignores arbitrary comments outside PEM armor safely per OpenSSL convention.
- **Status:** **`PASS`**

---

### 2.3 `AUD71-03` (`LOC-03`, `LOC-04`) — Environment Examples & Documentation Consistency
- **Actual Files Audited:**
  - [`.env.example`](../.env.example), [`PRODUCTION_DEPLOYMENT_RUNBOOK.md`](./PRODUCTION_DEPLOYMENT_RUNBOOK.md), [`RENDER_DEPLOYMENT_RUNBOOK.md`](./RENDER_DEPLOYMENT_RUNBOOK.md), [`STAGE_7_REMEDIATION_REPORT.md`](./STAGE_7_REMEDIATION_REPORT.md), [`STAGE_7_ARCHITECTURE_AUDIT.md`](./STAGE_7_ARCHITECTURE_AUDIT.md), [`STAGE_7_MANAGED_CONNECTIVITY_PLAN.md`](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md), [`STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md`](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md), [`STAGE_7_STAGING_CUTOVER_READINESS.md`](./STAGE_7_STAGING_CUTOVER_READINESS.md)
- **Observed Evidence:**
  - Cross-checking env reads in `server.ts`, `server/rateLimiter.ts`, `server/pgConnection.ts`, `server/portalSeedConfig.ts`, and `server/shutdownCoordinator.ts` against `.env.example` confirms `WHATSAPP_API_VERSION=v21.0`, `IP_HASH_SECRET`, `PORTAL_SESSION_SECRET`, `DEPLOYMENT_TOPOLOGY`, `RATE_LIMIT_FAIL_CLOSED`, `RATE_LIMIT_ALLOW_MEMORY`, all `STAFF_PORTAL_*`/`DOCTOR_PORTAL_*` keys, and `REDIS_POOL_MAX` (`1..32`, default `8`) match source verbatim.
  - Grep scan across all 7 Stage 7 reports and both runbooks found `0` remaining `"Pending Approval"`, `"1..16"`, `"default 4"`, or contradicting `"NO-GO / STOP"` claims (`STAGE_7_STAGING_CUTOVER_READINESS.md:72` is only a section title).
- **Missing / Insufficient Coverage:** Verified by source-to-doc inspection and `Select-String` cross-checks; no automated doc-linter runs in CI.
- **Residual Risk:** Low. Operator must still choose `single-instance` vs `multi-instance` accurately in platform env vars.
- **Status:** **`PASS`**

---

### 2.4 `AUD71-04` (`LOC-02`) — Overall Shutdown Deadline & Measured Cleanup Behavior
- **Actual Source Files & Functions:**
  - [`resolveShutdownBudget`](../server/shutdownCoordinator.ts#L30-L71), [`executeGracefulShutdown`](../server/shutdownCoordinator.ts#L144-L320) in `server/shutdownCoordinator.ts`
  - [`shutdownGracefully`](../server.ts#L2959-L3009) in `server.ts`
- **Observed Implementation Evidence:**
  - `resolveShutdownBudget()` caps combined HTTP + DB drain budget at `MAX_CONTAINER_SHUTDOWN_BUDGET_MS = 9500ms` (default `6500 + 2500 = 9000ms`), logging `[CONFIG WARNING]` if exceeded.
  - `executeGracefulShutdown()` sets a single `hardDeadlineAt`, drains HTTP first within `httpDrainTimeoutMs`, then races `Promise.all([redisTask, dbTask])` concurrently against `remainingForTeardownMs = hardDeadlineAt - Date.now()`. On timeout, `dbClosed=false`, `walCheckpointed=false`, and `timedOut=true` are emitted accurately, and `server.ts` exits with code `1`.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-04` budget clamp + simultaneous async Redis/DB hangs resolving cleanly under ~225ms without serial stacking): **PASS** (`225.28ms`).
  - `tests/runtimeIntegration.test.ts` (live SQLite & PostgreSQL `18.4` `SIGTERM` shutdown) & `tests/stage7Remediation.test.ts` (Phase 2 busy WAL): **PASS**.
- **Missing / Insufficient Coverage:** No live `server.ts` subprocess test held an open stalled PostgreSQL query + HTTP request simultaneously across real `SIGTERM`; synchronous `node:sqlite` C-level `PRAGMA wal_checkpoint(TRUNCATE)` in `SqliteDatabaseRuntime.close()` ignores `_drainTimeoutMs` because synchronous native calls block the JS thread while active.
- **Residual Risk:** Low on PostgreSQL; synchronous SQLite checkpoint on an unusually huge/contended WAL shares Node event-loop blocking constraints.
- **Status:** **`PASS`**

---

### 2.5 `AUD71-05` (`LOC-02`) — Injected Configuration Consistency
- **Actual Source Files & Functions:**
  - [`bookingsDb.ts`](../server/bookingsDb.ts#L56-L70) (`getDbFilePath`, `getRetentionDays`, `getDb`, `initBookingsDb`, `purgeExpiredRecords({ nowMs, env })`), [`SqliteDatabaseRuntime`](../server/db/sqlite/SqliteDatabaseRuntime.ts#L35-L83)
  - [`postgresCryptoHelpers.ts`](../server/db/postgres/postgresCryptoHelpers.ts#L5-L92), [`PostgresBookingRepository`](../server/db/postgres/PostgresBookingRepository.ts#L90-L120), [`PostgresPortalRepository`](../server/db/postgres/PostgresPortalRepository.ts#L297-L315), [`PostgresDatabaseRuntime`](../server/db/postgres/PostgresDatabaseRuntime.ts#L71-L253)
  - Remaining direct `process.env` reader found: [`server/portalDb.ts:371, 544-549`](../server/portalDb.ts#L371) (`defaultPermissionsForRole`, `getPortalRoleSetupMode`, invoked by [`SqlitePortalRepository`](../server/db/sqlite/SqlitePortalRepository.ts#L55-L120))
- **Observed Implementation Evidence:**
  - `PostgresDatabaseRuntime`, both PostgreSQL repositories (including `withTransaction()`), `postgresCryptoHelpers`, `SqliteDatabaseRuntime.init()/purgeExpiredRecords()`, and `bookingsDb.purgeExpiredRecords({ nowMs, env })` consistently thread injected `env` and unified `nowMs`.
  - **Gap identified in audit:** `SqlitePortalRepository` and `server/portalDb.ts` still read `process.env.DOCTOR_PAYMENT_WRITE_ENABLED`, `process.env.STAFF_PORTAL_*`, and `process.env.DOCTOR_PORTAL_*` directly rather than receiving `this.env` from `SqliteDatabaseRuntime`. Additionally, legacy standalone `bookingsDb.ts` helpers (`getSharedSqliteDb`, `checkBookingsDbHealth`, `getDailyIpBookingCount`) rely on the initialized singleton rather than accepting per-call `env`.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-05` unit + live PG18): **PASS** (`578.10ms`, `344.72ms`).
  - `tests/securityRemediation.test.ts` (`DEF-02`, after Stage 7.2 fix passing `BOOKINGS_DB_PATH` inside injected `env`): **PASS**.
- **Residual Risk:** No production runtime risk when launched via `server.ts` (`process.env` is populated once at boot), and **zero impact on PostgreSQL production/staging**, but programmatic tests calling `createSqliteDatabaseRuntime({ env })` still leak `process.env` for portal permissions/setup mode.
- **Status:** **`PARTIAL`**

---

### 2.6 `AUD71-06` (`LOC-02`) — Redis Server-Side Clock Consistency
- **Actual Source Files & Functions:**
  - [`parseRedisTimeResponse`](../server/rateLimiter.ts#L42-L58), [`SLIDING_WINDOW_LUA_SCRIPT`](../server/rateLimiter.ts#L66-L90), [`RespRedisClient.time`](../server/rateLimiter.ts#L755-L758), [`RedisRateLimiter.isRateLimited`](../server/rateLimiter.ts#L844-L860) in `server/rateLimiter.ts`
- **Observed Implementation Evidence:**
  - `SLIDING_WINDOW_LUA_SCRIPT` checks optional numeric `ARGV[4]`; when unset (all production callers), it executes `redis.call('TIME')` atomically inside the same Lua call (`0` extra round trips) to compute millisecond timestamps consistently across all containers.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-06` simulated +/-10-minute `Date.now()` clock skew across 2 clients sharing Redis + `parseRedisTimeResponse` validation): **PASS** (`62.33ms`).
- **Missing / Insufficient Coverage:** Verified against controllable in-process mock RESP2 `TIME` implementation; not executed against external Redis binary.
- **Residual Risk:** Very low (requires `TIME` command permission in Redis ACL, which `AUD71-01` probes on startup).
- **Status:** **`PASS`**

---

### 2.7 `AUD71-07` (`LOC-02`) — `PUBLIC_APP_URL` Build/Runtime Consistency
- **Actual Source Files & Functions:**
  - [`validatePublicAppUrl`](../server/publicAppUrl.ts#L13-L67), [`injectBuildPublicUrlIntoHtml`](../server/publicAppUrl.ts#L82-L95), [`inspectHtmlBuiltOrigin`](../server/publicAppUrl.ts#L103-L138), [`assertBuiltHtmlMatchesRuntimeUrl`](../server/publicAppUrl.ts#L144-L169) in `server/publicAppUrl.ts`
  - [`vite.config.ts`](../vite.config.ts#L6-L27), [`server.ts`](../server.ts#L1503-L1511)
- **Observed Implementation Evidence:**
  - `vite.config.ts` validates build-time `PUBLIC_APP_URL` strictly (no silent swallow) and tags baked builds with `<meta name="kdc-build-public-app-url" ...>`. `server.ts` inspects `dist/index.html` pre-listen in production and fails startup loudly on origin mismatch. Verified live `dist/index.html` retains `__PUBLIC_APP_URL__` placeholders cleanly after `npm run build`.
- **Associated Tests & Execution Result:**
  - `tests/stage7_2Remediation.test.ts` (`AUD71-07` template preservation, meta-tag baking, mismatch error, malformed URL error): **PASS** (`2.91ms`).
- **Missing / Insufficient Coverage:** Unit tests exercise `assertBuiltHtmlMatchesRuntimeUrl()` directly on transformed `index.html` strings rather than spawning a temporary `vite build` subprocess with a baked staging URL followed by a real failing `server.ts` startup.
- **Residual Risk:** Low. `server.ts:1507` invokes the exact tested assertion synchronously prior to opening connections or listening.
- **Status:** **`PASS`**

---

## 3. Traceability (`LOC-01` through `LOC-05`)

- `LOC-01` -> `AUD71-02`: Verified (`loadAndValidateCaPem`, `loadAndValidateRedisCaPem`).
- `LOC-02` -> `AUD71-01`, `AUD71-04`, `AUD71-05`, `AUD71-06`, `AUD71-07`: Verified (`AUD71-05` rated `PARTIAL` on SQLite `portalDb.ts` parity; all others `PASS`).
- `LOC-03` -> `AUD71-03` (Part A: `.env.example`, `PRODUCTION_DEPLOYMENT_RUNBOOK.md`, `RENDER_DEPLOYMENT_RUNBOOK.md`): Verified (`PASS`).
- `LOC-04` -> `AUD71-03` (Part B: 7 `STAGE_7_*.md` docs): Verified (`PASS`).
- `LOC-05` -> Verification gates & Stage 7.2 report deliverables (`npm run lint`, `npm run build`, default `74` tests [`64` pass/`10` live-PG skip], live PG `18.4` `74/74` pass): Verified (`PASS`).

---

## 4. Final Decision

**Decision:** **`A. READY FOR STAGING REVIEW`**

**Rationale:** Every critical, high, and medium staging-readiness risk (`AUD71-01` fail-closed Redis + ACL + topology, `AUD71-02` multi-PEM CA validation, `AUD71-03` runbook/env parity, `AUD71-04` bounded single shutdown deadline, `AUD71-06` Redis `TIME`, and `AUD71-07` build/runtime URL gate), along with PostgreSQL runtime `env` dependency injection, is verified working end-to-end across `npm run lint`, `npm run build`, and `74/74` tests on isolated live PostgreSQL `18.4` (`127.0.0.1:55433`). The single `PARTIAL` finding (`AUD71-05` SQLite `server/portalDb.ts` still reading `process.env` for `DOCTOR_PAYMENT_WRITE_ENABLED`/`*_PORTAL_*`) has zero impact on PostgreSQL staging/production or single-process SQLite `server.ts` boots and may be aligned opportunistically alongside the optional end-to-end `vite build` subprocess test for `AUD71-07`.

**Stop Gate:** Awaiting explicit staging review/provisioning authorization. No staging/production changes or port `5432` operations have been performed.
