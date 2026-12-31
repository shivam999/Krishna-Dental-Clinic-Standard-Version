# Krishna Dental Clinic — Stage 7: Staging Readiness Architecture & Configuration Audit

> [!NOTE]
> **Historical Baseline Notice (Resolved in Stage 7 & Stage 7.2):**  
> This document preserves the original **read-only Stage 7 pre-remediation audit** conducted against the Stage 6–closed codebase (`STG-AUD-01` through `STG-AUD-07`). All seven original findings plus subsequent Stage 7.1 review findings (`AUD71-01` through `AUD71-07`) have now been implemented and locally verified — see [STAGE_7_REMEDIATION_REPORT.md](./STAGE_7_REMEDIATION_REPORT.md) and [STAGE_7_2_REMEDIATION_REPORT.md](./STAGE_7_2_REMEDIATION_REPORT.md) for current code behavior.

> [!IMPORTANT]
> **Original Audit Scope & Constraint Compliance (Read-Only):**  
> This audit was performed strictly read-only against the Stage 6–closed codebase (`server.ts`, `server/`, `supabase/migrations/`, `package.json`, `.env.example`, `vite.config.ts`).  
> - **Zero runtime files modified.**  
> - **Zero dependencies added.**  
> - **Zero staging, production, or PostgreSQL `:5432` connections attempted.**  
> - **`data/clinic-bookings.sqlite` and PostgreSQL `:5432` remain untouched.**  
> - Any Stage 7 code/configuration remediation proposed in this report requires **explicit user authorization** before editing.

---

## 1. Executive Summary & Staging Architecture Topology

Stage 7 transitions Krishna Dental Clinic from local single-node SQLite + isolated PostgreSQL 18 (`127.0.0.1:55433`) verification toward a multi-instance managed staging environment backed by:
- **Application Tier:** Stateless Node.js (`>=22.13`) + Express replicas (`server.ts`) behind a TLS-terminating reverse proxy.
- **Database Tier:** Supabase PostgreSQL 18 via **Supavisor Transaction Mode (`:6543`)** for live runtime requests as least-privilege role `kdc_app`, and direct/session PostgreSQL (`MIGRATION_DATABASE_URL`) exclusively for out-of-band DDL (`0001..0003`) and Stage 6 data migration.
- **Coordination Tier:** Managed TLS Redis (`rediss://`) via a custom zero-dependency RESP2 client (`RespRedisClient` in `server/rateLimiter.ts`) powering sliding-window distributed rate limiting and distributed retention sweep cooldown leases.

### Summary of Critical & High Findings

| Finding ID | Area | Severity | Verified Observation |
| :--- | :--- | :--- | :--- |
| **STG-AUD-01** | Retention / `RETENTION_ENABLED=false` | **High** | `RETENTION_ENABLED=false` (`isRetentionEnabledFromEnv` in `server/retentionScheduler.ts:260-266`) disables **only** `RetentionScheduler` (`server.ts:1574-1579`). Both `PostgresDatabaseRuntime.init()` (`PostgresDatabaseRuntime.ts:109`) and `SqliteDatabaseRuntime.init()` (`SqliteDatabaseRuntime.ts:29` $\rightarrow$ `bookingsDb.ts:212`) **unconditionally execute `purgeExpiredRecords()` synchronously during startup**, bypassing `RETENTION_ENABLED=false` and blocking boot if purge fails. |
| **STG-AUD-02** | Retention Cooldown Bypass on Restart | **High** | Because `runtime.init()` runs `purgeExpiredRecords()` before `RetentionScheduler` or `RedisRetentionLeaseCoordinator` is wired (`server.ts:1548-1579`), rolling deployments or frequent staging restarts **bypass the 5.1-hour Redis cooldown** (`retention:cooldown`) and trigger retention sweeps on every boot (only concurrency-protected by `pg_try_advisory_xact_lock(4, 194827361)`). |
| **STG-AUD-03** | SQLite WAL Shutdown Truncation Visibility | **Medium** | `closeBookingsDb()` (`server/bookingsDb.ts:243-244`) uses `instance.exec('PRAGMA wal_checkpoint(TRUNCATE);')` without inspecting the `[busy, log, checkpointed]` result tuple. If an external reader holds a lock during shutdown, `exec()` succeeds without error and logs `walCheckpointed=true` even when `walBytes > 0`, causing strict migration `--execute` runs to abort. |
| **STG-AUD-04** | Managed Redis TLS / Client Constraints | **Medium** | `RespRedisClient` (`server/rateLimiter.ts:271-507`) has: (a) no `REDIS_TLS_CA_PATH` loader or startup `X509Certificate` validation; (b) **lazy connection** (no startup `PING`), deferring auth/TLS/network failures until the first protected request or 6h retention tick; (c) a **single shared socket** per replica with a `2000ms` command timeout that destroys the socket and rejects all concurrent waiters on timeout; (d) non-zero `/db` emits `SELECT <db>` (incompatible with single-DB providers like Upstash Redis) and no Redis Cluster `MOVED`/`ASK` support. |
| **STG-AUD-05** | Multi-Instance Fallback & Clock Skew | **Medium** | When `REDIS_URL` is unset (even in `NODE_ENV=production`), `createRateLimiterFromEnv()` (`server/rateLimiter.ts:593-620`) silently uses per-process `MemoryRateLimiter`. Additionally, `RedisRateLimiter` passes Node's `Date.now()` (`ARGV[1]`) into Lua rather than Redis `TIME`, creating sensitivity to container clock skew. |
| **STG-AUD-06** | `.env.example` & Runbook Drift | **Low** | `.env.example` (28 keys) omits all PostgreSQL, Redis, IP-hash, and Retention environment variables (`DATABASE_PROVIDER`, `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `SUPABASE_DB_CA_CERT`, `SUPABASE_DB_CA_PATH`, `PG_*`, `IP_HASH_SECRET`, `REDIS_URL`, `REDIS_KEY_PREFIX`, `REDIS_TLS_CA_CERT`, `RATE_LIMIT_FAIL_CLOSED`, `RETENTION_ENABLED`). Pre-Stage-2 deployment runbooks (`PRODUCTION_DEPLOYMENT_RUNBOOK.md`, `RENDER_DEPLOYMENT_RUNBOOK.md`) still reflect SQLite single-instance assumptions. |
| **STG-AUD-07** | Graceful `SIGTERM` Window vs PaaS Limits | **Low-Med** | `SHUTDOWN_DRAIN_TIMEOUT_MS` (`8000ms` in `server.ts:2909`) plus `PostgresDatabaseRuntime.close(3000)` (`PostgresDatabaseRuntime.ts:255`) yields up to **~11s** worst-case shutdown before `SIGKILL` on platforms with a 10s grace period (e.g., Render default). |

---

## 2. Detailed Investigation Across All 8 Required Audit Areas

### 2.1 Supabase / Supavisor Transaction-Mode Connectivity (`:6543`)

#### Verified Facts
- **No Startup Session GUCs (`SIG-04`):** `createManagedPgPool()` (`server/pgConnection.ts:278-289`) configures `connectionString`, `ssl: { ca, rejectUnauthorized: true }`, `max` (default `5`, `1..20`), `connectionTimeoutMillis` (default `5000ms`, `1000..30000`), `idleTimeoutMillis` (default `30000ms`, `5000..120000`), and `query_timeout` (default `5000ms`, `1000..30000`). It deliberately omits connection-startup `options` / `statement_timeout`.
- **Database Role-Level Timeouts:** `supabase/migrations/0002_rls_and_role.sql:101-103` applies defaults directly to `kdc_app`: `statement_timeout = '5000ms'`, `lock_timeout = '3000ms'`, `idle_in_transaction_session_timeout = '10000ms'`.
- **Named Prepared Statement Enforcement:** `wrapPgPool()`, `wrapPgClient()`, `assertUnnamedPgQuery()`, and `executePgQuery()` (`server/pgConnection.ts:182-260`) reject any query config carrying a non-`undefined` `name` property with `NamedPreparedStatementForbiddenError`.
- **Transaction-Scoped Coordination & Health Check:** `purgeExpiredRecords()` (`PostgresDatabaseRuntime.ts:191-200`) acquires `pg_try_advisory_xact_lock(4, 194827361)` inside `withPgTransaction()`, and `checkPgHealth()` (`pgConnection.ts:450-454`) runs `BEGIN READ ONLY`, `SET LOCAL statement_timeout = '<timeoutMs>ms'`, `SELECT 1 AS ok`, `COMMIT`.
- **Strict TLS Parsing:** `parsePgConnectionConfigFromEnv()` (`pgConnection.ts:130-179`) strips conflicting URL SSL query params (`sslmode`, `sslcert`, `sslkey`, `sslrootcert`, `sslcrl`, `ssl`) and parses `SUPABASE_DB_CA_CERT` (with `\n` unescaping) or `SUPABASE_DB_CA_PATH` through `crypto.X509Certificate`, setting `rejectUnauthorized: true`.
- **Least-Privilege Startup Audit:** `PostgresDatabaseRuntime.init()` verifies (`pgSchemaVerify.ts`) `current_user = 'kdc_app'` (default `PG_EXPECTED_ROLE`), `NOSUPERUSER`, `NOBYPASSRLS`, zero DDL permissions, RLS enabled on all 9 tables, and zero grants on `anon`/`authenticated`.

#### Assumptions
- Supavisor Transaction Mode (`:6543`) forwards the tenant-qualified login username (`kdc_app.<project_ref>`) to PostgreSQL as role `kdc_app`, so `SELECT current_user` inside PostgreSQL resolves to `'kdc_app'` (matching `PG_EXPECTED_ROLE` default `'kdc_app'`).
- The staging hosting provider allows outbound IPv4/IPv6 TCP `:6543` to the Supabase pooler hostname (`aws-*.pooler.supabase.com`).

#### Risks
- **Supavisor `DISCARD ALL` / Role GUC Behavior:** Under transaction pooling, Supavisor runs `DISCARD ALL` (or session reset) between client transactions depending on configuration; whether `ALTER ROLE kdc_app SET statement_timeout = '5000ms'` persists identically across pooled server connections or depends on client `query_timeout` (`PG_QUERY_TIMEOUT_MS`) must be verified live against staging `:6543`.
- **Supavisor SAN/CA Match:** Staging must use the genuine Supabase/Supavisor Root CA bundle matching the pooler hostname's TLS SAN; `pgConnection.ts` rejects system-only CAs if `SUPABASE_DB_CA_CERT` / `SUPABASE_DB_CA_PATH` is missing.
- **Migration Timeout Ceiling:** `parsePgConnectionConfigFromEnv()` clamps `PG_QUERY_TIMEOUT_MS` to `[1000, 30000]`, so migration runs over WAN use at most `30000ms` client-side timeout even though `migrateSqliteToPostgres.ts` issues `SET LOCAL statement_timeout = '30000ms'` per batch.

#### Pending External Dependencies
- Staging Supabase project reference (`<project_ref>`), `kdc_app.<project_ref>` pooler URL (`:6543`), direct/session `MIGRATION_DATABASE_URL`, and Supabase Root CA PEM bundle.

---

### 2.2 Managed Redis TLS Connectivity & Certificate Verification

#### Verified Facts
- **Zero External Packages:** `package.json` includes no `ioredis` or `redis` npm dependency. All Redis commands use `RespRedisClient` (`server/rateLimiter.ts:271-507`) over Node `node:net` and `node:tls`.
- **TLS & SNI Handling:** `parseRedisConfigFromEnv()` (`rateLimiter.ts:107-165`) enables TLS when protocol is `rediss:`. `ensureConnected()` (`rateLimiter.ts:390-397`) creates `tls.connect()` with `rejectUnauthorized: true`, sets `servername` when host is not an IP literal (enabling SNI on multi-tenant cloud Redis), optionally passes `ca: this.config.tlsCaCert` (`\n` unescaped), and enforces `connectTimeoutMs = 3000` and `commandTimeoutMs = 2000`.
- **Auth & DB Selection:** Supports Redis 6+ ACL `AUTH <username> <password>` (`rateLimiter.ts:445-450`), legacy `AUTH <password>` (`rateLimiter.ts:451-453`), and `SELECT <db>` when `/db > 0` (`rateLimiter.ts:455-457`).
- **Missing File-Based CA & Startup Parse:** Unlike PostgreSQL (`pgConnection.ts`), Redis supports **only** inline `REDIS_TLS_CA_CERT` (no `REDIS_TLS_CA_PATH`), does not run `crypto.X509Certificate` validation at startup, and if `REDIS_TLS_CA_CERT` is omitted, defaults to Node's built-in root trust store.
- **Lazy Connection:** `createRateLimiterFromEnv()` (`server/rateLimiter.ts:593-620`) constructs `RespRedisClient` without opening a socket or issuing `PING` during `startServer()`.

#### Assumptions
- Managed staging Redis speaks standard RESP2 (`AUTH`, `SELECT`, `EVAL`, `SET ... PX ... NX`) over TLS 1.2/1.3 using either public WebPKI certificates trusted by Node's Mozilla CA store or a private CA supplied via `REDIS_TLS_CA_CERT`.
- Staging Redis runs as a single logical endpoint (standalone/managed HA primary proxy) using database `/0`.

#### Risks
- **Silent Boot Misconfiguration:** Bad Redis credentials, expired TLS certs, untrusted private CAs, or firewall blocks do **not** prevent `startServer()` from succeeding or fail `/healthz`; failures surface only when the first client hits a rate-limited endpoint or after `6h` when `RetentionScheduler` runs.
- **Single-Socket Head-of-Line Failure:** Both `RedisRateLimiter` and `RedisRetentionLeaseCoordinator` multiplex onto one TCP/TLS socket (`RespRedisClient.socket`). A single `2000ms` command timeout destroys `sock` (`rateLimiter.ts:345-347`), immediately rejecting all other in-flight `pending` requests on that replica.
- **Database Index Incompatibility (`SELECT`):** Passing a `/db > 0` URL (e.g., `/1`) to single-DB managed services like Upstash triggers a handshake `ERR SELECT` failure.
- **No Redis Cluster Redirect Support:** `RespRedisClient` cannot handle `-MOVED` / `-ASK` slot redirects.

#### Pending External Dependencies
- Provisioned managed TLS Redis instance (`rediss://...`), confirmation of standalone/proxy RESP2 mode on DB `/0`, ACL permissions (`EVAL`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, `SET`, `GET`, `EXISTS`, `DEL`, `PING`), and whether a custom `REDIS_TLS_CA_CERT` is required.

---

### 2.3 Distributed Rate-Limiter Behavior Across Application Instances

#### Verified Facts
- **Protected Routes (`server.ts`):**
  1. `POST /api/appointments` (`server.ts:1684`): `book:<clientIp>`, `20` requests / `10 min` (`RATE_LIMIT_WINDOW_MS = 600_000`, `RATE_LIMIT_MAX_REQUESTS = 20`).
  2. `POST /api/desk/setup`, `POST /api/desk/login` (`server.ts:1833, 1877`): `desk-setup:<clientIp>` / `desk-auth:<clientIp>`, `12` attempts / `15 min`.
  3. `POST /api/portal/dev-setup`, `POST /api/portal/:role/login` (`server.ts:2169, 2248`): `portal-dev-setup:<clientIp>` / `portal-auth:<clientIp>`, `12` attempts / `15 min`.
- **Atomic Sliding Window:** `RedisRateLimiter` (`server/rateLimiter.ts:24-42, 543-576`) executes a single `EVAL` Lua script per check (`ZREMRANGEBYSCORE`, `ZCARD`, conditional `ZADD` with unique `${now}:${crypto.randomUUID()}` member, and `PEXPIRE`), using key namespace `${REDIS_KEY_PREFIX}rl:<bucketKey>` (default `kdc:rl:...`).
- **Two Failure Modes:** Controlled by `RATE_LIMIT_FAIL_CLOSED`:
  - `true`: Redis errors log once per `30s` and return `true` (HTTP `429`), blocking all rate-limited bookings/logins during Redis outages.
  - `false` / unset: falls back silently to per-process `MemoryRateLimiter`.
- **Keying Dependency on `TRUST_PROXY`:** `getClientIp(req)` (`server.ts:531-541`) reads `req.ip` (normalizing `::ffff:` IPv4-mapped IPv6). In `server.ts:107-152`, `TRUST_PROXY` defaults to `false` and rejects `true` or numeric hop counts, accepting only `loopback`, `linklocal`, `uniquelocal`, or explicit IP/CIDR literals.

#### Assumptions
- All staging application replicas connect to the same Redis endpoint and share identical `REDIS_KEY_PREFIX` (and isolated staging prefix, e.g., `kdc:staging:`, distinct from future production `kdc:prod:`).
- Staging reverse proxy hops match the configured `TRUST_PROXY` CIDR/keyword list.

#### Risks
- **Unintentional Local Fallback in Staging:** If `REDIS_URL` is accidentally omitted on one or more staging containers, `server.ts` boots with `MemoryRateLimiter` without warning, invalidating cross-instance rate limiting.
- **`TRUST_PROXY` Mismatch Blast Radius:** If `TRUST_PROXY=false` behind a load balancer, all staging users map to the load balancer's IP (`10.x.x.x` / `127.0.0.1`), causing shared global `429` throttling AND rapid exhaustion of PostgreSQL `ip_daily_bookings` (`MAX_DAILY_BOOKINGS_PER_IP = 3` in `server.ts:233`).
- **Node Clock Dependency:** Passing Node `Date.now()` into Lua means skew between two staging replicas shifts sliding-window cutoffs slightly (non-fatal if NTP-synced, risky if drift exceeds seconds).

#### Pending External Dependencies
- Confirmation of staging hosting provider's proxy topology (exact proxy CIDR or `uniquelocal`/`loopback` behavior for `TRUST_PROXY`) and `RATE_LIMIT_FAIL_CLOSED` staging vs. production policy.

---

### 2.4 Retention Scheduler Startup Behavior & 6-Hour Cooldown

#### Verified Facts
- **Startup Purge Sequence (`server.ts:1548-1579`):**
  1. `initializeDatabaseRuntime()` invokes `PostgresDatabaseRuntime.init()` or `SqliteDatabaseRuntime.init()`.
  2. `PostgresDatabaseRuntime.init()` (`PostgresDatabaseRuntime.ts:109`) calls `this.purgeExpiredRecords()` **synchronously before returning** (and before `app.listen`). If `purgeExpiredRecords()` throws, `init()` closes the pool and **aborts `startServer()`** (`PostgresDatabaseRuntime.ts:116-120`).
  3. Only *after* `initializeDatabaseRuntime()` succeeds does `server.ts:1574-1579` instantiate `RetentionScheduler` and call `.start()`.
- **Periodic Schedule & Lease Math (`server/retentionScheduler.ts:128-258`):**
  - Interval: `6 * 60 * 60 * 1000 = 21,600,000 ms` (`6h`), plus random `0..60,000 ms` jitter. First scheduled run occurs at `6h + jitter` (not immediately on `start()`).
  - Execution Lease (`kdc:retention:lock`): `SET ... PX 120000 NX` (`120s`).
  - Cooldown Key (`kdc:retention:cooldown`): `cooldownMs = Math.floor(21,600,000 * 0.85) = 18,360,000 ms` (**5.1 hours**), written on `lease.complete()`. Intentionally `< 6h` so the next `6h` tick passes cooldown cleanly unless another replica ran within the past `5.1h`.
  - DB Backup Coordination (`PostgresDatabaseRuntime.ts:194-200`): `pg_try_advisory_xact_lock(4, 194827361)` skips duplicate concurrent purges if Redis lease coordination throws/falls back.
- **Retention Deletion Rules (`PostgresDatabaseRuntime.ts:186-230`, `bookingsDb.ts:260-285`):** Deletes appointments where `visit_date < cutoffIso` (`now - BOOKING_RETENTION_DAYS`, default `30`, min `7`, max `3650`) **only if** `NOT EXISTS (SELECT 1 FROM payments p WHERE p.appointment_id = a.id)`, deletes `ip_daily_bookings` older than 7 days, and deletes expired `desk_sessions` / `portal_sessions` (`expires_at <= nowMs`). Notice `clinical_records` has `ON DELETE CASCADE` (`0003_portals_and_payments.sql:55`), whereas `payments` has `ON DELETE RESTRICT`.

#### Assumptions
- Staging database queries for `appointments` purge complete well inside `5000ms` (`kdc_app` `statement_timeout`) because staging dataset size is modest and indexed (`idx_appointments_visit_date`, `idx_payments_appointment_id`).

#### Risks
- **Startup Bypass of Redis 5.1h Cooldown (`STG-AUD-02`):** Rolling deployments or multi-deploy staging iterations execute `purgeExpiredRecords()` on *every* container startup regardless of `kdc:retention:cooldown`.
- **Boot Failure Coupling:** A transient DB lock timeout (`lock_timeout = 3000ms`) during startup purge crashes container startup rather than deferring to the background scheduler.
- **Unpaid Historical Clinical Records:** Any synthetic/migrated appointment older than `BOOKING_RETENTION_DAYS` **without** a `payments` row is deleted along with any linked `clinical_records` (via `ON DELETE CASCADE`) on the very first server boot if retention runs.

#### Pending External Dependencies
- Staging `BOOKING_RETENTION_DAYS` target policy and whether migrated staging fixtures include unpaid historical records `< cutoffIso` meant to be inspected before purge.

---

### 2.5 `RETENTION_ENABLED=false` Behavior (Including Startup)

#### Verified Facts
- `isRetentionEnabledFromEnv()` (`server/retentionScheduler.ts:260-266`) returns `false` when `RETENTION_ENABLED` (case-insensitive, trimmed) is `'false'`, `'0'`, or `'no'`; otherwise `true`.
- `server.ts:1576` passes `enabled: isRetentionEnabledFromEnv()` **only** into `new RetentionScheduler({ ... })`.
- `RetentionScheduler.start()` (`retentionScheduler.ts:160-165`) and `RetentionScheduler.runOnce()` (`retentionScheduler.ts:192-195`) immediately return/no-op (`{ status: 'disabled' }`) when `this.enabled === false`.
- **Bypass at Startup (`STG-AUD-01`):** Neither `createDatabaseRuntime()` / `initializeDatabaseRuntime()` (`server/db/createDatabaseRuntime.ts`), nor `PostgresDatabaseRuntime.init()` (`PostgresDatabaseRuntime.ts:109`), nor `SqliteDatabaseRuntime.init()` / `initBookingsDb()` (`bookingsDb.ts:212`) checks `RETENTION_ENABLED` or accepts a startup-purge toggle. Thus **setting `RETENTION_ENABLED=false` does NOT stop retention deletion during application startup.**

#### Assumptions
- Staging operators expecting `RETENTION_ENABLED=false` to act as a freeze switch for historical appointment/session inspection would otherwise lose unpaid rows older than `BOOKING_RETENTION_DAYS` and all expired sessions upon server boot.

#### Risks
- **Unintended Data Loss in Staging/Investigation:** Booting `server.ts` with `RETENTION_ENABLED=false` against a freshly migrated snapshot immediately deletes old unpaid appointments (and cascading `clinical_records`), `ip_daily_bookings` >7 days, and expired sessions before inspection.
- **Audit Expectation Gap:** Security/functional smoke tests checking that `RETENTION_ENABLED=false` preserves expired records across restart will fail under current code unless remediated (requires user approval in a subsequent implementation step).

#### Pending External Dependencies
- User authorization to wire `isRetentionEnabledFromEnv()` (or `skipStartupPurge`) into `initializeDatabaseRuntime()` / `server.ts` before staging cutover rehearsal.

---

### 2.6 Graceful `SIGTERM` Shutdown & SQLite WAL Checkpoint Behavior

#### Verified Facts
- **Express Drain Sequence (`server.ts:2909-2976`):** On `SIGTERM`/`SIGINT`:
  1. Sets `isShuttingDown = true` $\rightarrow$ `/healthz` (`server.ts:1598-1600`) immediately responds `503 { ok: false }` for load balancer deregistration.
  2. Calls `retentionScheduler?.stop()` (`clearTimeout` on periodic timer).
  3. Starts `SHUTDOWN_DRAIN_TIMEOUT_MS = 8000` force-exit timer (`.unref()`).
  4. Calls `server.close(...)` + `server.closeIdleConnections()`.
  5. Inside `finish(forced)`: closes `rateLimiterRuntime.rateLimiter.close()` (sends `QUIT` + destroys `RespRedisClient` socket), then awaits `activeRuntime.close()`.
  6. Calls `process.exit(forced ? 1 : exitCode)`.
- **PostgreSQL Pool Drain:** `PostgresDatabaseRuntime.close(drainTimeoutMs = 3000)` (`PostgresDatabaseRuntime.ts:255-281` $\rightarrow$ `pgConnection.ts:484-510`) awaits any in-flight `initPromise`, calls `pool.end()` raced against `3000ms` timeout, logs `dbClosed` & `timedOut`.
- **SQLite WAL Checkpoint (`server/bookingsDb.ts:233-258`):** Calls `instance.exec('PRAGMA wal_checkpoint(TRUNCATE);')`, sets `checkpointed = true`, then closes `instance` in `finally`.
- **Missing `busy` Tuple Check (`STG-AUD-03`):** Unlike `.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()` (which returns `{ busy, log, checkpointed }`), `.exec(...)` ignores return rows. If another process (e.g., backup script or SQLite viewer) holds a shared read lock during shutdown, SQLite leaves `busy = 1` with uncheckpointed WAL bytes while `server.ts:2937` still logs `walCheckpointed=true, dbClosed=true`.
- **Interaction with Stage 6 Migration Guard:** `validateSqliteSource.ts` computes `walBytes` and `walSha256`, and `migrateSqliteToPostgres.ts` aborts `--execute` when `walBytes > 0` unless `--allow-non-empty-wal` is supplied.

#### Assumptions
- Active HTTP requests in staging complete within `8000ms` and Postgres pool idle connections close promptly.

#### Risks
- **Exit Time Exceeding PaaS `SIGKILL` Window:** `8000ms` HTTP drain + `3000ms` PG drain totals up to `11s` before `process.exit()`. Hosts with a `10s` `SIGTERM` grace limit (e.g., Render) may `SIGKILL` the process mid-`pool.end()` under heavy stalled connections.
- **False-Clean SQLite Cutover Signal:** Relying solely on `walCheckpointed=true` log output without verifying `-wal` size (`0` bytes) on disk could confuse operators before running `--execute`.

#### Pending External Dependencies
- Staging container platform's exact `SIGTERM` $\rightarrow$ `SIGKILL` grace window (e.g., `10s` vs `30s`) and load-balancer `/healthz` deregistration interval.

---

### 2.7 Staging Migration Dry-Run & Reconciliation Strategy

#### Verified Facts
- **Privileged vs Runtime Split:** `parseMigrationPgConfig()` (`server/migration/migrateSqliteToPostgres.ts:83-96`) strictly requires `MIGRATION_DATABASE_URL` and refuses to fall back to `DATABASE_URL` (`kdc_app`). Runtime safety check (`inspectTargetDatabase`, lines 142-155) also verifies target `kdc_app` exists with `rolsuper = false` and `rolbypassrls = false`.
- **9-Table Topological Order (`server/migration/types.ts`):** `appointments` $\rightarrow$ `ip_daily_bookings` $\rightarrow$ `desk_config` $\rightarrow$ `portal_accounts` $\rightarrow$ `desk_sessions` $\rightarrow$ `portal_sessions` $\rightarrow$ `clinical_records` $\rightarrow$ `payments` $\rightarrow$ `payment_audit_log`.
- **Read-Only Source & Snapshot Safety:** `validateSqliteSource.ts` opens SQLite `{ readOnly: true }`, records file SHA-256 + `-wal` size/SHA-256, validates all rows with PII/secret-redacted JSONL reject logs, and aborts `--execute` if `walBytes > 0` (without `--allow-non-empty-wal`).
- **Pre-Flight Conflict Check (`migrateSqliteToPostgres.ts:169-240`):** Checks `desk_config` value mismatches (requires `--force-overwrite-config` to overwrite), `appointments.slip_code` uniqueness collisions, confirmed active slot `(visit_date, slot_start_minutes)` collisions, and `portal_accounts` `LOWER(username)` / `LOWER(email)` collisions.
- **Reconciliation CLI Default (`server/migration/cli.ts:89`):** `reconcile = reconcile ?? mode !== 'dry-run'`. Thus `--validate-only` and `--execute` run the 12-point `BEGIN READ ONLY` reconciler automatically, whereas `--dry-run` skips reconciliation unless `--reconcile` is explicitly passed.
- **Batch Transaction Client Timeout:** Each migration batch sets `SET LOCAL statement_timeout = '30000ms'`, while `parseMigrationPgConfig()` still applies `PG_QUERY_TIMEOUT_MS` (default `5000ms` unless set to `30000`).

#### Assumptions
- The staging PostgreSQL target starts cleanly initialized via `0001_initial_schema.sql`, `0002_rls_and_role.sql`, `0003_portals_and_payments.sql`, `0004_phase0_clinical_retention_fk.sql`, and `0005_optional_patient_email.sql` out-of-band using `MIGRATION_DATABASE_URL` **prior** to any migration `--execute` AND **prior** to starting `server.ts` with runtime `DATABASE_URL` (`kdc_app`; otherwise `syncConfiguredPortalAccounts()` inserts `acct-env-*` rows that could trigger pre-flight `LOWER(username)` conflicts, and booting without `0005` fails `verifyPgSchemaAndPrivileges()`).
- Staging source data uses an **anonymized/sanitized copy** of SQLite (or synthetic staging fixture), never raw unredacted production patient records if staging does not hold production PHI clearance.

#### Risks
- **WAN `query_timeout` Aborts:** Leaving `PG_QUERY_TIMEOUT_MS` unset (default `5000ms`) during a 250-row upsert batch over WAN to Supabase may cause client-side `node-postgres` query timeout even though server `SET LOCAL statement_timeout = '30000ms'` is active.
- **Environment Account Pre-Seed Collision:** Booting staging Express before running migration populates `acct-env-staff` / `acct-env-doctor` and potentially conflicts with migrated `portal_accounts` sharing the same username/email.
- **Legacy v1 vs v2 IP Hash Parity:** `PostgresBookingRepository` hashes incoming IPs using HMAC-SHA256 (`v2` via `IP_HASH_SECRET`) while also querying legacy `v1` SHA-256 hashes migrated from SQLite (`postgresCryptoHelpers.ts:68-85`), ensuring migrated daily IP quotas continue to be enforced without false resets.

#### Pending External Dependencies
- Provisioned staging Supabase DB, DBA execution of `0001..0005` via `MIGRATION_DATABASE_URL` + `ALTER ROLE kdc_app WITH LOGIN PASSWORD ...`, sanitized staging SQLite snapshot (`walBytes = 0`), and confirmation of `MIGRATION_DATABASE_URL` port/session routing (`:5432` direct or Supavisor session mode) distinct from runtime `DATABASE_URL` (`:6543`).

---

### 2.8 Staging Application Security & Functional Smoke-Test Strategy

#### Verified Facts
- **Startup Production Guardrails (`server.ts:84-226, 1092-1101, 1532-1538`):**
  - Requires `PUBLIC_APP_URL` as pure `https://` origin (no credentials, query, hash, or path).
  - Requires `DESK_SESSION_SECRET` & `PDF_SIGNING_SECRET` (`>= 32` chars); `PORTAL_SESSION_SECRET` must be `>= 32` chars if set (else derived via HKDF-style HMAC from `DESK_SESSION_SECRET`).
  - `CLINIC_DESK_PASSCODE` missing $\rightarrow$ server boots with Desk locked (`503`). `/api/desk/setup` and `/api/portal/dev-setup` disabled (`404`/`503`) in `NODE_ENV=production`.
  - `STAFF_PORTAL_*` / `DOCTOR_PORTAL_*` reconciled idempotently at boot via `syncConfiguredPortalAccounts` (`acct-env-staff`, `acct-env-doctor`); clearing env credentials deactivates only `acct-env-*`, preserving manual portal accounts.
- **HTTP Security Headers & Cookies (`server.ts:458-492, 1145-1337`):**
  - Production CSP removes `'unsafe-inline'` from `script-src` and sets `frame-ancestors 'none'`, plus `X-Frame-Options: DENY` and `Strict-Transport-Security: max-age=31536000; includeSubDomains`.
  - Session cookies (`kdc_desk_session` on `Path=/api/desk`, `kdc_portal_session` on `Path=/api/portal`) enforce `HttpOnly; SameSite=Lax; Secure` in production.
  - CSRF protection (`isSameOriginPost`, `hasCrossOriginCookieCsrfRisk`) validates `Sec-Fetch-Site`, `Origin`, and `Referer` against `AUTHORITATIVE_PUBLIC_APP_URL` on cookie-authenticated mutations and `/slip/:code/cancel`.
- **Financial & Audit Integrity Constraints (`0003_portals_and_payments.sql:151-153`, `PostgresBookingRepository`):** `kdc_app` has **zero `DELETE` grant on `payments` or `payment_audit_log`** (`payment_audit_log` is `SELECT, INSERT` append-only), and deleting an appointment that has linked `payments` is blocked (`409 AppointmentInUseError`).
- **Build-Time + Request-Time SEO Origin:** `vite.config.ts` and `server.ts:2830-2849` replace `__PUBLIC_APP_URL__` with `PUBLIC_APP_URL` and inject `<meta name="robots" content="noindex,nofollow" />` + `X-Robots-Tag` on `/desk`, `/portals`, `/staff/*`, `/doctor/*`, `/api/*`, `/slip/*`.

#### Assumptions
- Staging domain serves HTTPS exclusively (`https://staging...`), matching `PUBLIC_APP_URL` and `npm run build` / runtime `PUBLIC_APP_URL`.
- Outbound clinic notifications (`RESEND_API_KEY`, `TWILIO_*`, `WHATSAPP_*`) remain **disabled/unset or sandboxed** during staging smoke testing so synthetic test bookings do not spam real clinic staff or external phones.

#### Risks
- **Non-Reversible Payment Smoke Records:** Because `kdc_app` cannot `DELETE` from `payments` or `payment_audit_log`, any synthetic payment recorded during staging smoke tests remains permanently in the staging ledger unless staging DB is refreshed/re-seeded or dedicated synthetic smoke identifiers (`Test Smoke Patient`) are isolated/documented.
- **Vite Build vs Runtime `PUBLIC_APP_URL` Skew:** Building `dist/` with one `PUBLIC_APP_URL` and running `server.ts` with another works at request time only if `__PUBLIC_APP_URL__` placeholder wasn't already baked into `dist/index.html` by Vite (`vite.config.ts` replaces `__PUBLIC_APP_URL__` during `vite build` if `PUBLIC_APP_URL` is set in build env!).

#### Pending External Dependencies
- Staging HTTPS hostname (`PUBLIC_APP_URL`), confirmation of proxy SSL termination forwarding `X-Forwarded-Proto: https` (or `TRUST_PROXY`), staging secrets, and confirmation whether clinic notification keys remain disabled in staging.
