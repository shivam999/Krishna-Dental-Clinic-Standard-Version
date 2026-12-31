# Krishna Dental Clinic — Stage 7 Connectivity: Source-to-Runbook Audit

**Audit Type:** Read-only Source-to-Runbook Reconciliation (No live staging/production connections executed)  
**Verified Baseline:** Post–Stage 7.3A & Stage 8A Phase 0 (`server.ts`, `server/rateLimiter.ts`, `server/retentionScheduler.ts`, `server/pgConnection.ts`, `server/pgSchemaVerify.ts`, `server/db/`, `server/migration/`, `supabase/migrations/0001..0004`)

---

## 1. Executive Reconciliation Summary

Cross-checking the managed connectivity and Stage 7.3B documentation against the actual TypeScript runtime and migration codebase uncovered **five concrete documentation discrepancies** and confirmed all core TLS, pooling, fail-closed rate-limiting, proxy validation, and least-privilege checks in source:

| # | Area | Prior Documentation Claim | Verified Source Behavior | Corrective Action |
| :--- | :--- | :--- | :--- | :--- |
| **1** | **Redis ACL (`AUTH`, `QUIT`, `SELECT`)** | `STAGE_7_MANAGED_CONNECTIVITY_PLAN.md`, `STAGE_7_3B_STAGING_ARCHITECTURE.md`, and `STAGE_7_3B_DEPLOYMENT_RUNBOOK.md` listed `AUTH`, `QUIT`, and `SELECT` inside the mandatory ACL user allowlist. | `AUTH` runs unauthenticated (`noauth` flag in Redis 6/7/8); `SELECT` is **never sent** when `REDIS_URL` targets DB `/0` (`config.db === 0`, `rateLimiter.ts:611`); `close()` writes `QUIT` fire-and-forget on idle sockets without reading any reply and immediately calls `sock.destroy()` (`rateLimiter.ts:791-798`). Minimal app ACL allowlist is **11 commands**. | Remove `+auth`, `+quit`, and `+select` from minimal `/0` ACL prescriptions across Stage 7 / 7.3B docs; publish exact matrix in `STAGE_7_CONNECTIVITY_ACL_MATRIX.md`. |
| **2** | **`REDIS_KEY_PREFIX` Delimiter Behavior** | Docs implied any `REDIS_KEY_PREFIX` cleanly matches `kdc:staging:*`. | `parseRedisConfigFromEnv()` accepts `[a-zA-Z0-9:._-]{1,64}` (`rateLimiter.ts:247-250`) and does **not** append a trailing `:` automatically (default `'kdc:'`). Keys match `kdc:staging:*` strictly when `REDIS_KEY_PREFIX=kdc:staging:` includes the trailing `:`. | Explicitly require trailing colon (`kdc:staging:`) in env matrix, connectivity plan, and runbook. |
| **3** | **PostgreSQL Config Validation vs Clamping** | `STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md` noted clamping vs throwing subtly. | Live app boot (`server/db/createDatabaseRuntime.ts:129-132`) strictly throws `DatabaseConfigurationError` when `PG_POOL_MAX` (`1..20`), `PG_CONNECTION_TIMEOUT_MS` (`1000..30000`), `PG_IDLE_TIMEOUT_MS` (`5000..120000`), or `PG_QUERY_TIMEOUT_MS` (`1000..30000`) is out of range; `server/migration/migrateSqliteToPostgres.ts:83-97` bypasses `createDatabaseRuntime.ts` and uses `parsePgConnectionConfigFromEnv()` clamping (with `PG_QUERY_TIMEOUT_MS` defaulting to `30000`). | Clarify strict validation (runtime) vs clamping (`migration/cli.ts`) in env matrix and audit doc. |
| **4** | **`PORTAL_SESSION_SECRET` Fallback Algorithm** | `STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md` (and `.env.example`) described `PORTAL_SESSION_SECRET` fallback as `HKDF`, whereas `STAGE_7_3B_STAGING_ARCHITECTURE.md` stated `HMAC-SHA256`. | `server.ts:180-183` computes `crypto.createHmac('sha256', DESK_SESSION_SECRET).update('krishna-dental-portal-signing-key-v1').digest('hex')` (`IP_HASH_SECRET` uses HKDF-SHA256 in `postgresCryptoHelpers.ts`). | Align `STAGE_7_3B_ENVIRONMENT_VARIABLE_MATRIX.md` to `HMAC-SHA256` (note `.env.example:15` remains outside audit docs-only edit scope). |
| **5** | **Code Guarantees vs Provider Assumptions** | Earlier connectivity docs blended verified TypeScript behavior with Supabase Supavisor / managed Redis / cloud LB operational assumptions. | Live Supavisor `:6543` tenant rewrite (`kdc_app.<ref>`), role GUC timeouts under pooled backend reuse, advisory lock behavior behind Supavisor `:6543`, and cloud LB/CDN CIDR behavior cannot be proven locally against scratch PG `18.4`. | Explicitly separate **Verified Source Facts** from **Provider/Topology Assumptions** in all connectivity docs. |

---

## 2. Redis Client & Key-Isolation Audit (`server/rateLimiter.ts`, `server/retentionScheduler.ts`, `server.ts`)

### 2.1 Verified Transport, Pooling, and Protocol Guarantees
- **Custom RESP2 Socket Client (`RespRedisClient` in `server/rateLimiter.ts:500-808`):**
  - Zero external npm Redis packages (`node:net` and `node:tls` only).
  - Pool bounds: `REDIS_POOL_MAX` clamped `1..32`, default `8` (`L165-169, L259`).
  - Timeouts: `connectTimeoutMs = 3000`, `commandTimeoutMs = 2000` (`L511-512`), enforced per-socket across connect + command waits; stalled sockets are destroyed (`sock.destroy()`).
  - TLS verification (`L560-574`): `rediss://` sets `rejectUnauthorized: true`, passes `servername` (SNI) when target host is not an IP (`isIP(host) === 0`), runs explicit RFC 6125 `tls.checkServerIdentity()`, and attaches `ca` only when `REDIS_TLS_CA_CERT` or `REDIS_TLS_CA_PATH` is set (validating every certificate block in multi-PEM bundles via `new crypto.X509Certificate(block)`, `L171-206`).
  - Cluster / Sentinel exclusion (`L302-308`): RESP `-MOVED` / `-ASK` errors immediately reject with an explicit configuration error; no Cluster topology refresh or Sentinel discovery exists.
  - Database routing (`L236-243, L611-617`): Pathname `/${db}` defaults to `0` when omitted; `SELECT <db>` is executed **only if `config.db > 0`**.

### 2.2 Fail-Closed & Startup Probe Behavior (`AUD71-01`, `AUD71-06`)
- **Startup Guard (`createRateLimiterFromEnv`, `L978-1063`):**
  - Production (`NODE_ENV=production`) or multi-instance (`DEPLOYMENT_TOPOLOGY=multi-instance` or `WEB_CONCURRENCY`/`INSTANCE_COUNT`/`REPLICAS`/`RENDER_INSTANCE_COUNT > 1`) requires `REDIS_URL`, locks `RATE_LIMIT_FAIL_CLOSED=true` (rejecting `'false'`), and rejects `RATE_LIMIT_ALLOW_MEMORY=true` unless `DEPLOYMENT_TOPOLOGY=single-instance` **and** zero multi-instance env indicators exist.
- **Startup Capability Verification (`verifyRedisRateLimiterCapabilities`, `L931-976`):**
  - Runs once at `startServer()` (`server.ts:1518-1520`) before HTTP listeners bind.
  - Executes `PING`, then `EVAL` with `SLIDING_WINDOW_LUA_SCRIPT` against `${keyPrefix}__startup_probe:<uuid>`, which deterministically runs `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, and `PEXPIRE` (because probe limit `10 > 0`), followed by `DEL` on the probe key.
- **Runtime Rate Limiting & Outage Behavior (`server.ts:1575-1601`, `rateLimiter.ts:844-877`):**
  - Always sends `EVAL` (never `EVALSHA` or `SCRIPT LOAD`), using `redis.call('TIME')` on Redis rather than Node app clocks (`AUD71-06`).
  - Under `failClosed=true`, runtime Redis failures log throttled (`30s`) `[RATE LIMITER]` alerts without connection strings and throw `RateLimiterServiceUnavailableError`, returning HTTP `503` (`code: 'RATE_LIMIT_UNAVAILABLE'`, `Retry-After: 5`, `Cache-Control: no-store`).

### 2.3 Complete Keyspace Trace (`${keyPrefix}` = `REDIS_KEY_PREFIX?.trim() || 'kdc:'`)
Every key generated in production runtime strictly begins with `keyPrefix`:
1. `${keyPrefix}__startup_probe:<uuid>` (`server/rateLimiter.ts:947`) — startup ACL probe key (written & `DEL`eted at boot; 5s PEXPIRE safety net).
2. `${keyPrefix}rl:book:<clientIp>` (`server.ts:1697` + `server/rateLimiter.ts:850`) — `POST /api/appointments` sliding window (10m / 20 reqs).
3. `${keyPrefix}rl:desk-auth:<clientIp>` (`server.ts:1914, 1954`) — `POST /api/desk/setup` (dev only) & `POST /api/desk/login` (15m / 12 attempts).
4. `${keyPrefix}rl:portal-auth:<clientIp>` (`server.ts:2138`) — `POST /api/portal/dev-setup` (dev only; 15m / 12 attempts).
5. `${keyPrefix}rl:portal-auth:<staff|doctor>:<clientIp>` (`server.ts:2215`) — `POST /api/portal/staff/login` & `/api/portal/doctor/login` (15m / 12 attempts).
6. `${keyPrefix}retention:lock` (`server/retentionScheduler.ts:69`) — distributed 120s lease lock (`SET ... PX ... NX` via Lua).
7. `${keyPrefix}retention:cooldown` (`server/retentionScheduler.ts:70`) — distributed 5.1h (`0.85 * 6h`) post-sweep cooldown (`SET ... PX ...` via Lua).

Full command ACL breakdown and verification of `AUTH`/`QUIT`/`SELECT` reside in [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md).

---

## 3. PostgreSQL, Supavisor (`:6543`) & Migration (`:5432`) Connectivity Audit

### 3.1 Runtime Connection Specification (`server/pgConnection.ts`, `server/db/`)
- **Environment Entry & Validation:**
  - `validateDatabaseEnvironment()` (`server/db/createDatabaseRuntime.ts:100-154`) validates:
    - `DATABASE_URL` (`postgresql://` or `postgres://`, non-empty host and `/dbName`, SSL query params stripped).
    - `SUPABASE_DB_CA_PATH` or `SUPABASE_DB_CA_CERT` (multi-PEM bundle; every `BEGIN CERTIFICATE...END CERTIFICATE` block validated via `new crypto.X509Certificate(block)` — `AUD71-02`).
    - `PG_POOL_MAX` (`1..20`, default `5`), `PG_CONNECTION_TIMEOUT_MS` (`1000..30000`, default `5000`), `PG_IDLE_TIMEOUT_MS` (`5000..120000`, default `30000`), `PG_QUERY_TIMEOUT_MS` (`1000..30000`, default `5000`).
    - `PG_ENFORCE_LEAST_PRIVILEGE` (default `true`), `PG_VERIFY_PORTAL_TABLES` (default `true`), `PG_EXPECTED_ROLE` (default `'kdc_app'`, validated regex `^[a-zA-Z_][a-zA-Z0-9_]{0,62}$`).
- **Expected Database & Role Identity:**
  - `parsePgConnectionConfigFromEnv()` (`pgConnection.ts:155-167`) enforces a non-empty `dbName` path segment (`postgres` in standard Supabase deployments) and records `sanitizedTarget = "${hostname}${portPart}/${dbName}"` (without credentials).
  - Runtime schema verification (`pgSchemaVerify.ts:359-510`) queries SQL `current_user` (must equal `PG_EXPECTED_ROLE`, i.e., `kdc_app`, not the Supavisor routing suffix `kdc_app.<project_ref>`) and validates schema objects inside `public`. It does **not** hardcode `current_database() === 'postgres'`.
- **Unnamed Query & Transaction-Mode Enforcement (`pgConnection.ts:184-262, 280-291`):**
  - `wrapPgPool()` and `wrapPgClient()` enforce `assertUnnamedPgQuery()` on every `pool.query()` and `client.query()`, throwing `NamedPreparedStatementForbiddenError` if any query config passes a `name` property.
  - `createManagedPgPool()` intentionally omits startup GUC `options=` (`statement_timeout`) on `pg.Pool` for Supavisor `:6543` compatibility (`SIG-04`).
- **Timeout Layering (Defense in Depth):**
  1. **Role-Level PostgreSQL GUCs (`supabase/migrations/0002_rls_and_role.sql:101-103`):** `ALTER ROLE kdc_app SET statement_timeout = '5000ms'`, `lock_timeout = '3000ms'`, `idle_in_transaction_session_timeout = '10000ms'`.
  2. **Driver Client Timeout (`pgConnection.ts:288-290`):** `connectionTimeoutMillis` (`5000ms`), `query_timeout` (`5000ms`), `idleTimeoutMillis` (`30000ms`).
  3. **Health Check Bounded Transaction (`pgConnection.ts:406-484`):** `BEGIN READ ONLY`, `SET LOCAL statement_timeout = '${timeoutMs}ms'` (default `2000ms`, clamped `250..10000`), `SELECT 1 AS ok`, `COMMIT`; destroys timed-out sockets (`client.release(timeoutErr)`) and late-arriving `connect()` clients (`client.release(true)`).
  4. **Explicit Shutdown Budget (`server/shutdownCoordinator.ts`, `pgConnection.ts:486-512`):** `closePgPool(..., PG_SHUTDOWN_DRAIN_MS)` runs concurrently with Redis `close()` inside the unified `<= 9500ms` shutdown deadline (`AUD71-04`).
- **Connection Recycling & Broken Socket Eviction (`pgConnection.ts:295-392`):**
  - Note: `pg.Pool` does **not** configure `maxLifetimeSeconds`; sockets recycle on `idleTimeoutMillis` (`30000ms`), on pool idle errors (`pool.on('error')` increments `idleErrorCount`), and via `shouldDestroyPgClientOnError(err)` -> `client.release(failureToDestroy)` on SQLSTATE `08xxx`/`57P01-03`/`57014`/`53300` or socket errors (`ECONNRESET`, `ETIMEDOUT`, etc.), while SQLSTATE class `22`/`23` constraint errors keep the socket healthy.
- **Transactional Advisory Locks & Savepoints (`server/db/postgres/`):**
  - Booking quotas (`PostgresBookingRepository.ts:307-316`): `SAVEPOINT kdc_booking_atomic_sp` (inside explicit tx), `pg_advisory_xact_lock(1, hashtext(...))` and `pg_advisory_xact_lock(2, hashtext(...))`.
  - Retention sweep (`PostgresDatabaseRuntime.ts:210-213`): `pg_try_advisory_xact_lock(4, 194827361)` inside `withPgTransaction()`.
  - Payment mutations (`PostgresPortalRepository.ts:1046, 1185, 1294`): `SELECT ... FOR UPDATE` on parent `appointments` then `payments`, plus `SAVEPOINT kdc_pay_insert`.

### 3.2 Migration CLI Connection Specification (`server/migration/migrateSqliteToPostgres.ts`)
- **Isolated Credential (`parseMigrationPgConfig`, `L83-97`):**
  - Requires `MIGRATION_DATABASE_URL` explicitly; throws `[CONFIG] MIGRATION_DATABASE_URL is required` if omitted (never reads `DATABASE_URL` from the calling shell for migration writes).
  - Overrides `PG_QUERY_TIMEOUT_MS` default to **`30000`ms** (`30s` per batch transaction).
  - Requires valid `SUPABASE_DB_CA_PATH` / `SUPABASE_DB_CA_CERT` with strict `rejectUnauthorized: true`.
- **Target Inspection & Pre-Checks (`inspectTargetDatabase`, `L121-168`):**
  - Queries `current_database()`, `current_user`, `current_setting('server_version')`.
  - Runs `verifyPgSchemaAndPrivileges(client, { enforceLeastPrivilege: false, verifyPortalTables: true })`.
  - Confirms `pg_roles` contains `kdc_app` with `rolsuper = false` and `rolbypassrls = false`.
- **Batch Execution & Reconciliation (`L1040-1044`, `reconcileDatabases.ts:380-392`):**
  - Commits up to `250` rows per table batch (`batchSize` clamped `1..2000`) inside `withPgTransaction` + `SET LOCAL statement_timeout = '30000ms'`.
  - Runs post-load 12-point reconciliation inside `BEGIN READ ONLY` + `SET LOCAL statement_timeout = '30000ms'`.

---

## 4. `TRUST_PROXY` & Client IP Audit (`server.ts`)

- `parseTrustProxyConfig()` (`server.ts:116-161`) defaults to `false`, rejects `'true'` and integer hop counts, and accepts only `'false'`, `'loopback'`, `'linklocal'`, `'uniquelocal'`, IPs, or IPv4/IPv6 CIDRs.
- `getClientIp(req)` (`server.ts:489-499`) normalizes `::ffff:` IPv4-mapped addresses and feeds both Redis rate-limit buckets (`book:`, `desk-auth:`, `portal-auth:`) and PostgreSQL `ip_daily_bookings` (`MAX_DAILY_BOOKINGS_PER_IP = 3`).
- Full topology templates (Direct, Private Reverse Proxy, Public Cloud LB, CDN + ALB), CIDR discovery workflow, and spoofing verification plan reside in [`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`](./STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md).

---

## 5. Explicit Separation: Verified Code Behavior vs Provider/Topology Assumptions

| Domain | Verified in Source / Local Scratch PG `18.4` | External Provider / Staging Assumptions (Pending Live Staging Validation) |
| :--- | :--- | :--- |
| **PostgreSQL & Supavisor** | Strict multi-PEM X.509 validation; URL `sslmode` stripping; unnamed queries enforced by `wrapPgPool`; no startup `statement_timeout` GUC sent; health check `SET LOCAL` + broken client eviction; `verifyPgSchemaAndPrivileges` passes on PG `18.4`; `0001..0004` DDL and 78/78 tests pass locally. | 1. Supavisor `:6543` tenant login `kdc_app.<project_ref>` resolves SQL `current_user = 'kdc_app'` cleanly.<br>2. Supavisor `:6543` preserves role-level `ALTER ROLE kdc_app SET statement_timeout = '5000ms'` and transaction-scoped `pg_advisory_xact_lock` / `SAVEPOINT` semantics cleanly across concurrent pool multiplexes.<br>3. Outbound `:6543` / `:5432` TLS SNI & Supabase Root CA bundle (`ca-2021.crt`) verify cleanly against live staging endpoints.<br>4. Supavisor idle server-side disconnects do not trigger unexpected query-time failures (only clean `idleErrorCount` increments / pool reconnects). |
| **Managed Redis TLS** | RESP2 wire framing, SNI + `checkServerIdentity`, multi-PEM CA validation, `/0` skips `SELECT`, best-effort `QUIT` on `close()`, startup `PING` + Lua probe + `DEL`, `EVAL` Lua sliding window (`TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`), fail-closed HTTP `503`, `RedisRetentionLeaseCoordinator`. | 1. Staging Redis provider exposes a standalone or single-endpoint proxy supporting RESP2 on `/0` (non-Cluster, non-Sentinel).<br>2. Staging Redis engine / proxy obeys standard Redis 6/7/8 `noauth` `AUTH` semantics and honors minimal 11-command ACL without vendor-specific proxy rejections.<br>3. Managed Redis TLS certificate validates cleanly against Node Mozilla CA bundle (or provider custom CA is supplied via `REDIS_TLS_CA_*`). |
| **Proxy & CDN** | `TRUST_PROXY` parser rejects `'true'`/integers; accepts `false`/keywords/IPs/CIDRs; `getClientIp()` feeds rate-limit & `ip_daily_bookings`; `PUBLIC_APP_URL` strictly controls origin CSRF checks in production. | 1. Hosting LB / reverse proxy appends real client IP to `X-Forwarded-For` without stripping prior edge headers inconsistently.<br>2. When CDN sits ahead of ALB, origin security groups/mTLS block direct bypass to the ALB so spoofed `X-Forwarded-For` cannot enter from arbitrary internet hosts.<br>3. Exact staging ingress/CDN proxy CIDR blocks match actual socket peer IPs (`req.socket.remoteAddress`). |
