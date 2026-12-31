# Krishna Dental Clinic — Stage 7: Managed Connectivity Plan (Supavisor, Redis TLS & Proxy)

> [!NOTE]
> **Planning Deliverable Only:** This plan specifies exact configuration baselines, validation checks, and failure-mode expectations for staging managed services. **No external staging connections have been executed yet.**

---

## 1. Supabase / Supavisor Transaction Mode (`:6543`) Connectivity Plan

### 1.1 Connection Separation Architecture

| Connection Purpose | Env Variable | Role | Target Port & Routing | Statement Timeout Strategy |
| :--- | :--- | :--- | :--- | :--- |
| **Live Express App Runtime** | `DATABASE_URL` | `kdc_app` (via Supavisor tenant username `kdc_app.<project_ref>`) | Supabase Pooler **Transaction Mode (`:6543`)** | No startup GUC options (`SIG-04`); role-level `5000ms` (`0002_rls_and_role.sql:101`) + client `PG_QUERY_TIMEOUT_MS` (default `5000ms`, max `30000ms`). |
| **Out-of-Band Schema DDL (`0001` through `0006`) & Stage 6 Migration** | `MIGRATION_DATABASE_URL` | Migration admin (`postgres` or dedicated DBA migration role; **omit** from app runtime) | Direct DB (`:5432`) or Supavisor **Session Mode (`:5432`)** | Batch transaction `SET LOCAL statement_timeout = '30000ms'` + `PG_QUERY_TIMEOUT_MS=30000` during migration CLI runs. |

### 1.2 Verified Runtime Code Guarantees (`server/pgConnection.ts`, `server/pgSchemaVerify.ts`)
- **Verified Facts:**
  - `parsePgConnectionConfigFromEnv()` enforces a non-empty database path segment (`/<dbName>`, e.g. `/postgres`), records `sanitizedTarget`, and strips URL SSL query params (`sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`) so `node-postgres` always obeys explicit `{ ssl: { ca, rejectUnauthorized: true } }`.
  - Both `SUPABASE_DB_CA_CERT` (inline PEM, `\n` normalized) and `SUPABASE_DB_CA_PATH` (file path) validate **every** X.509 certificate block in multi-PEM CA bundles via `new crypto.X509Certificate(...)` and reject unclosed/malformed blocks before pool creation (`AUD71-02`).
  - `wrapPgPool()` / `wrapPgClient()` enforce unnamed parameterized queries (`NamedPreparedStatementForbiddenError` on any `.name` property). `pg.Pool` relies on `idleTimeoutMillis` (`30000ms`), `pool.on('error')` idle-error eviction, and `shouldDestroyPgClientOnError()` eviction (`maxLifetimeSeconds` is not set).
  - `initPgPoolWithRetry()` performs bounded startup retries and runs `verifyPgSchemaAndPrivileges()` confirming `current_user = PG_EXPECTED_ROLE` (default `'kdc_app'`), `NOSUPERUSER`, `NOBYPASSRLS`, zero DDL privileges, RLS active on all 12 tables, required SELECT/INSERT policies on Phase 3 audit tables, and zero grants on `anon` / `authenticated`. It does not hardcode `current_database() === 'postgres'`.
  - `checkPgHealth()` executes `BEGIN READ ONLY` + `SET LOCAL statement_timeout` + `SELECT 1 AS ok` + `COMMIT`, destroying stalled clients (`client.release(err)`) to prevent pool exhaustion.
- **Provider Assumptions (Pending Live Supavisor Verification):** Supavisor `:6543` tenant login (`kdc_app.<project_ref>`) resolving SQL `current_user = 'kdc_app'`, preserving role-level `5000ms` timeout GUCs, and supporting `pg_advisory_xact_lock` / `SAVEPOINT` semantics across multiplexed backend sessions are staging assumptions to verify during `STG-PG-02`/`04`.

### 1.3 Staging Configuration Baseline (PostgreSQL)

```ini
DATABASE_PROVIDER=postgres
DATABASE_URL=postgresql://kdc_app.<project_ref>:<URL_ENCODED_PASSWORD>@<aws-region>.pooler.supabase.com:6543/postgres
SUPABASE_DB_CA_PATH=/etc/secrets/supabase-ca-2021.crt   # OR inline SUPABASE_DB_CA_CERT=...
PG_POOL_MAX=5
PG_CONNECTION_TIMEOUT_MS=5000
PG_IDLE_TIMEOUT_MS=30000
PG_QUERY_TIMEOUT_MS=5000
PG_ENFORCE_LEAST_PRIVILEGE=true
PG_VERIFY_PORTAL_TABLES=true
PG_EXPECTED_ROLE=kdc_app
```

### 1.4 Supavisor Verification Matrix (To Execute Once Staging Creds Arrive)
1. **Valid CA Handshake:** Confirm `initializeDatabaseRuntime()` boots cleanly over `:6543` with `rejectUnauthorized: true`.
2. **Invalid / Wrong CA Rejection:** Supply a valid-format unrelated root CA PEM; confirm boot fails cleanly with sanitized log output (`formatSanitizedStartupError`) and **zero password/URL leaks**.
3. **Role Identity & Least Privilege:** Confirm `SELECT current_user` evaluates to `kdc_app` (even though login username is `kdc_app.<project_ref>`) and `verifyPgSchemaAndPrivileges()` passes with `PG_ENFORCE_LEAST_PRIVILEGE=true`.
4. **Transaction Pool Stress:** Run concurrent slot-booking and `/healthz` probes across multiple replicas to verify zero `prepared statement already exists` errors and confirm `idleErrorCount` behavior on idle Supavisor backend recycles.
5. **Effective Timeout Behavior:** Verify how long-running/locked queries behave under Supavisor `:6543` (`client.query` timeout `5000ms` vs server `5000ms` role GUC).

---

## 2. Managed Redis TLS (`rediss://`) Connectivity Plan

### 2.1 Verified Client Capabilities & Hard Constraints (`server/rateLimiter.ts`)
- **Verified Facts (Updated through Stage 7.2):**
  - Implemented as custom pooled RESP2 client `RespRedisClient` over `node:tls` / `node:net` (`server/rateLimiter.ts`, `REDIS_POOL_MAX` clamped `1..32`, default `8`); zero npm Redis libraries.
  - Supports `redis://` and `rediss://` (staging/production must enforce `rediss://`).
  - Sets `servername` for hostname targets (SNI) and enforces `rejectUnauthorized: true` + RFC 6125 `tls.checkServerIdentity()`.
  - Supports both file-based `REDIS_TLS_CA_PATH` and inline `REDIS_TLS_CA_CERT` (`\n` normalized), validating every PEM block via `crypto.X509Certificate`; omits `ca` (using Node's Mozilla CA store) when unset.
  - Supports ACL authentication (`AUTH <username> <password>`) and legacy (`AUTH <password>`) on fresh socket dial; Redis 6/7/8 executes pre-auth `AUTH` via the `noauth` flag before binding the target user. `close()` writes `QUIT` best-effort on idle sockets only without reading any reply before `sock.destroy()`.
  - Per-command socket timeouts: `connectTimeoutMs = 3000`, `commandTimeoutMs = 2000`.
  - Key namespace controlled by `REDIS_KEY_PREFIX` (`[a-zA-Z0-9:._-]{1,64}`, default `kdc:`); operators **must include a trailing colon** (e.g., `kdc:staging:`) so keys strictly match `kdc:staging:*`.
  - **Startup Capability Probe (`verifyRedisRateLimiterCapabilities`):** When `REDIS_URL` is set, startup runs `PING` plus an atomic Lua ACL probe (`EVAL` only — never `EVALSHA`/`SCRIPT LOAD`) exercising `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, and cleanup `DEL` on a short-TTL `${REDIS_KEY_PREFIX}__startup_probe:<uuid>` key before binding HTTP traffic (`AUD71-01`).
  - **Server-Side Clock & Fail-Closed HTTP 503:** Sliding-window Lua calls `redis.call('TIME')` directly (`0` extra round-trips, `AUD71-06`). Under `RATE_LIMIT_FAIL_CLOSED=true` (default and enforced in production/multi-instance), Redis outages emit throttled `[RATE LIMITER]` error alerts and return HTTP `503 RATE_LIMIT_UNAVAILABLE` (`Retry-After: 5`) without falling back to `MemoryRateLimiter` (`AUD71-01`).
- **Verified Client Constraints Requiring Staging Alignment:**
  1. **No `/db > 0` for Single-DB Providers:** Handshake executes `SELECT <db>` whenever `db > 0`. Staging URL must use `/0` or omit the path segment (`rediss://user:pass@host:port/0`).
  2. **Standalone / Proxy Endpoint Required:** `RespRedisClient` explicitly rejects Redis Cluster `-MOVED` / `-ASK` slot redirects and does not implement Sentinel discovery. Staging Redis must expose a standalone or single-endpoint proxy (Upstash, Render Key Value, Redis Cloud fixed endpoint, Memorystore proxy, etc.).

### 2.2 Staging Configuration Baseline (Redis)

```ini
DEPLOYMENT_TOPOLOGY=multi-instance
REDIS_URL=rediss://<acl_user>:<URL_ENCODED_PASSWORD>@<managed-redis-host>:<tls_port>/0
REDIS_KEY_PREFIX=kdc:staging:
REDIS_POOL_MAX=8
# Include only if Redis provider uses a private/custom CA instead of public WebPKI:
# REDIS_TLS_CA_PATH=/etc/secrets/redis-ca.crt
# REDIS_TLS_CA_CERT=-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----
RATE_LIMIT_FAIL_CLOSED=true    # Required in production/multi-instance; runtime failures return HTTP 503 RATE_LIMIT_UNAVAILABLE + [RATE LIMITER] alert
```

### 2.3 Minimal Redis ACL Command Allowlist (`~kdc:staging:*` on `/0`)
Per source verification (see [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md)), a least-privilege Redis 6/7/8 ACL user on logical DB **`/0`** requires **only 11 commands** (`-@all`):
- **Direct commands:** `PING` (startup check), `EVAL` (executes Lua in `RedisRateLimiter`, startup probe & `RedisRetentionLeaseCoordinator`), `DEL` (startup probe cleanup)
- **Lua `redis.call` commands:** `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE` (sliding-window rate limiter), `EXISTS`, `GET`, `SET` (retention lease lock & `5.1h` cooldown; `DEL` also runs inside lease scripts)
- **Omitted as unnecessary on `/0`:** `AUTH` (handled pre-auth via Redis `noauth` before user binding), `QUIT` (`close()` ignores reply before `sock.destroy()`), and `SELECT` (`SELECT <db>` is never sent when `REDIS_URL` uses `/0` or omits DB). Grant `SELECT` only if a non-zero `/db` is intentionally configured.
- **Key pattern restriction:** `~kdc:staging:*` (`READ`/`WRITE` scoped strictly to `REDIS_KEY_PREFIX=kdc:staging:*`, covering `__startup_probe:*`, `rl:*`, and `retention:*`). Never grant `+@all` or `+@scripting`.

---

## 3. Reverse Proxy & Client IP Calibration Plan (`TRUST_PROXY`)

- **Verified Facts (`server.ts:105-152, 531-541`):**
  - `server.ts` deliberately rejects `TRUST_PROXY=true` or hop-count integers to prevent `X-Forwarded-For` spoofing.
  - Only `false`, `loopback`, `linklocal`, `uniquelocal`, or comma-separated IP/CIDR literals are accepted.
  - Both `rateLimiter` (`book:<ip>`, `desk-auth:<ip>`, `portal-auth:<ip>`) and `ip_daily_bookings` (`MAX_DAILY_BOOKINGS_PER_IP = 3`) depend on `getClientIp(req)` returning the true client IP rather than the proxy IP.
- **Calibration Steps for Staging (see [`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`](./STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md)):**
  1. Identify the exact proxy topology (Direct `false`, Private Proxy `loopback`/`uniquelocal`/subnet CIDR, Public Cloud LB subnets, or Multi-Hop `CDN + ALB` requiring both ALB VPC CIDRs + CDN edge egress CIDRs **plus** ALB origin-lockdown so direct non-CDN requests cannot spoof `X-Forwarded-For`).
  2. Verify at staging `/api/appointments` and `/api/desk/login` that requests from two distinct client IPs produce distinct IP quota buckets and distinct rate-limit keys while forged `X-Forwarded-For` hops cannot override the proxy-appended client IP.

---

## 4. Assumptions, Risks & Pending External Dependencies

| Category | Item |
| :--- | :--- |
| **Assumptions** | 1. Staging hosting permits outbound TLS egress to Supabase (`:6543`, `:5432`) and Managed Redis TLS port.<br>2. Staging Redis exposes a non-Cluster RESP2 endpoint on DB `0`.<br>3. Staging reverse proxy terminates TLS and forwards `X-Forwarded-For` and `X-Forwarded-Proto: https`. |
| **Risks** | 1. **Redis Outage Service Denial (Fail-Closed):** Because production/multi-instance deployments enforce HTTP `503 RATE_LIMIT_UNAVAILABLE` rather than silent memory fallback during Redis outages (`AUD71-01`), monitoring must alert on `[RATE LIMITER]` log events so Redis interruptions are resolved promptly.<br>2. **Incorrect `TRUST_PROXY`:** Leaving `TRUST_PROXY=false` behind a cloud load balancer collapses all patients into one IP bucket (`429` outage).<br>3. **Network-Blocked Protected Endpoints:** Keep non-Cluster standalone/proxy Redis reachable on `/0` with full ACLs (`EVAL`, `TIME`, `ZADD`, `ZREMRANGEBYSCORE`, `ZCARD`, `PEXPIRE`, `DEL`). |
| **Pending External Dependencies** | 1. Staging Supabase project credentials (`MIGRATION_DATABASE_URL`, `:6543` `DATABASE_URL` for `kdc_app.<ref>`, Root CA cert).<br>2. Managed TLS Redis endpoint (`rediss://...`), ACL rules, and CA cert requirement.<br>3. Exact staging proxy CIDR / `TRUST_PROXY` topology and staging HTTPS domain (`PUBLIC_APP_URL`). |
