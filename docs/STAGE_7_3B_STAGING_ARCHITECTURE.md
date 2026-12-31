# Krishna Dental Clinic — Stage 7.3B: Staging Architecture

**Status:** Verified Against Source Post–Stage 7.3A & Stage 8A Phase 0 (Awaiting Separate Staging Provisioning Approval)  
**Primary Runtime Target:** Multi-Replica Stateless Express (`>= 2` instances) + Managed PostgreSQL (Supavisor `:6543`) + Managed TLS Redis (`rediss://.../0`)  
**Workspace VCS Note:** No `.git` repository exists in this workspace root; all SQL migrations (`0001`–`0005`) and source files were verified directly on disk.

---

## 1. Staging Reference Topology

```mermaid
flowchart LR
  Patient["Patient / Staff / Doctor Browsers"] -->|"HTTPS (PUBLIC_APP_URL)"| Proxy["Staging Ingress / CDN Proxy"]
  Proxy -->|"X-Forwarded-For + TLS Terminated"| App1["Express App Replica 1 (kdc_app)"]
  Proxy -->|"X-Forwarded-For + TLS Terminated"| App2["Express App Replica 2 (kdc_app)"]

  App1 -->|"Unnamed TLS Queries (:6543)"| Supavisor["Supabase Supavisor Transaction Pool (:6543)"]
  App2 -->|"Unnamed TLS Queries (:6543)"| Supavisor
  Supavisor -->|"RLS + kdc_app (NOSUPERUSER, NOBYPASSRLS)"| PG["Managed PostgreSQL 18 Staging DB"]

  App1 -->|"RESP2 TLS + ACL + EVAL TIME (:6379/0)"| Redis["Managed Standalone/Proxy TLS Redis"]
  App2 -->|"RESP2 TLS + ACL + EVAL TIME (:6379/0)"| Redis

  Ops["Out-of-Band Admin / Migration CLI (CI / Operator)"] -->|"Direct/Session TLS (:5432, MIGRATION_DATABASE_URL)"| PG
```

---

## 2. Application Runtime Tier (`server.ts`, `package.json`, `vite.config.ts`)

| Requirement / Behavior | Level | Verified Implementation & Constraints |
| :--- | :--- | :--- |
| **Node.js Runtime** | Mandatory | `>= 22.13` (`package.json` `engines.node`; verified locally on Node `v26.14.0`). |
| **Production Build & Start** | Mandatory | Build: `npm ci && npm run build` (`vite build` outputs `dist/`). Start: `npm run start` (`cross-env NODE_ENV=production tsx server.ts`). `tsx`, `cross-env`, `express`, `pg`, `dotenv`, `jspdf` reside in `dependencies`. |
| **Network Bind (`HOST` / `PORT`)** | Mandatory | `HOST=0.0.0.0` recommended/mandatory in containers (`server.ts` defaults to `127.0.0.1` when unset); `PORT` defaults to `3000`. |
| **Stateless Scaling (`>= 2` Replicas)** | Mandatory (for PG staging) | Zero in-memory session or booking state when `DATABASE_PROVIDER=postgres` and `REDIS_URL` is set (`RATE_LIMIT_ALLOW_MEMORY` stays `false`, `DEPLOYMENT_TOPOLOGY=multi-instance`). |
| **SQLite Fallback Constraint** | Conditional | Only if running single-instance SQLite verification: strictly `1` instance (`DEPLOYMENT_TOPOLOGY=single-instance` + `RATE_LIMIT_ALLOW_MEMORY=true` + persistent SSD at `BOOKINGS_DB_PATH`). |
| **Health & Readiness Probe** | Mandatory | Configure platform probe to **`GET /healthz`** (`server.ts:1609-1622`). Sets `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`; flips immediately to `503 { ok: false }` during shutdown (`isShuttingDown=true`) or failed `activeRuntime.checkHealth(2000)`. |

---

## 3. PostgreSQL & Supavisor Connectivity Architecture

### 3.1 Connection & Credential Separation
1. **Runtime Application Path (`DATABASE_URL`):**
   - Uses Supavisor **Transaction Mode (`:6543`)** with least-privilege tenant user `kdc_app.<project_ref>`.
   - Runtime containers **must NOT** receive `MIGRATION_DATABASE_URL`, superuser credentials, or DDL privileges.
2. **Out-of-Band Schema DDL & Data Migration (`MIGRATION_DATABASE_URL`):**
   - Uses Direct Postgres or Supavisor **Session Mode (`:5432`)** as DBA/owner (`postgres`) strictly from isolated operator/CI migration jobs.
   - `parseMigrationPgConfig()` defaults `PG_QUERY_TIMEOUT_MS` to **`30000`ms** (separate from runtime's **`5000`ms** default).

### 3.2 Transaction-Pool (`:6543`) & Schema Guarantees (`server/pgConnection.ts`, `server/pgSchemaVerify.ts`)
- **Zero Named Prepared Statements:** `wrapPgPool()` and `wrapPgClient()` reject any query object carrying a non-empty `.name` property (`NamedPreparedStatementForbiddenError`), preventing `:6543` pooled session collisions.
- **No Startup GUC Parameters:** No `options=` connection parameters are sent at connect (`SIG-04`); role-level timeouts come from `0002_rls_and_role.sql` (`statement_timeout = '5000ms'`, `lock_timeout = '3000ms'`, `idle_in_transaction_session_timeout = '10000ms'`) paired with client `PG_QUERY_TIMEOUT_MS` (`5000ms` default). *(Provider assumption: Supavisor `:6543` preservation of role-level timeouts and `kdc_app.<project_ref>` -> `current_user = 'kdc_app'` resolution must be verified live in staging; `node-postgres` recycles via `idleTimeoutMillis = 30000ms` and `shouldDestroyPgClientOnError()` rather than `maxLifetimeSeconds`.)*
- **Strict Multi-PEM TLS Verification:** `loadAndValidateCaPem()` parses **every** `-----BEGIN CERTIFICATE-----...-----END CERTIFICATE-----` block globally via `new crypto.X509Certificate(block)`, rejects unclosed or malformed PEM blocks, strips conflicting URL SSL params (`sslmode`, `ssl`, `sslrootcert`, `sslcert`, `sslkey`, `sslcrl`), and enforces `{ ssl: { ca, rejectUnauthorized: true } }`.
- **Non-DDL Boot Audit (`verifyPgSchemaAndPrivileges`):** At startup, confirms `current_user = PG_EXPECTED_ROLE` (`kdc_app`), `NOSUPERUSER`, `NOBYPASSRLS`, `NOCREATEDB`, `NOCREATEROLE`, non-ownership on tables, zero `PUBLIC`/`anon`/`authenticated` grants, RLS enabled on all 12 tables, required SELECT/INSERT runtime policies on all three Phase 3 audit tables, immutable audit grants, schema parity through migration `0006`, and the active unique partial slot index `idx_appointments_active_slot`.

### 3.3 Data Integrity & Retention Protection (`0004_phase0_clinical_retention_fk.sql` + `PostgresDatabaseRuntime.ts`)
- `clinical_records.appointment_id` enforces `ON DELETE RESTRICT` (`clinical_records_appointment_id_fkey`, PostgreSQL SQLSTATE `23001`/`23503` mapped to domain `AppointmentInUseError` $\rightarrow$ HTTP `409`).
- Retention purges (`PostgresDatabaseRuntime.purgeExpiredRecords`) delete expired appointments strictly when **no** row exists in `payments` AND **no** row exists in `clinical_records`, serialized across replicas via `pg_try_advisory_xact_lock(4, 194827361)` (and matching Redis cooldown when Redis is active).

---

## 4. Managed Redis TLS, ACL & Fail-Closed Rate-Limiting Architecture (`server/rateLimiter.ts`)

| Component | Verified Behavior & Staging Requirement |
| :--- | :--- |
| **Protocol & Topology Support** | Custom pooled RESP2 client (`RespRedisClient` over `node:tls`/`node:net`, zero npm Redis dependencies). Supports **standalone Redis or single-endpoint proxy on DB `/0`** (or omitted DB). **Redis Cluster (`-MOVED` / `-ASK` slot redirects) and Redis Sentinel discovery are explicitly unsupported.** |
| **Connection Pooling** | `REDIS_POOL_MAX` clamped to **`1..32`**, default **`8`** sockets per replica (`parseRedisPoolMax`). Socket connect timeout `3000ms`; command timeout `2000ms`. |
| **Transport Security (TLS)** | Staging must use `rediss://...`. Enables SNI (`servername` for DNS hosts) and enforces `rejectUnauthorized: true` + `tls.checkServerIdentity()`. Optional custom/private CA bundles via `REDIS_TLS_CA_PATH` or `REDIS_TLS_CA_CERT` validate every PEM block via `crypto.X509Certificate`. |
| **Minimal Redis ACL Commands (`/0`)** | Strictly 11 commands (`-@all`): `PING`, `EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, `EXISTS`, `GET`, `SET`, `DEL`. Key scope locked to `~<REDIS_KEY_PREFIX>*` (e.g., `~kdc:staging:*`, with trailing `:` required on `REDIS_KEY_PREFIX=kdc:staging:`). Standard Redis 6/7/8 `AUTH` runs under `noauth` pre-auth, `SELECT` is never sent on `/0`, and `QUIT` is best-effort before `sock.destroy()`, so `+auth`, `+quit`, and `/0` `+select` are omitted (see [`STAGE_7_CONNECTIVITY_ACL_MATRIX.md`](./STAGE_7_CONNECTIVITY_ACL_MATRIX.md)). |
| **Startup Capability Probe** | `verifyRedisRateLimiterCapabilities()` verifies `PING` and exercises the atomic Lua ACL probe (`EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, cleanup `DEL`) against `${REDIS_KEY_PREFIX}__startup_probe:<uuid>` before Express begins serving HTTP traffic. |
| **Server-Side Clock (`AUD71-06`)** | `SLIDING_WINDOW_LUA_SCRIPT` invokes `redis.call('TIME')` atomically inside Lua (`0` extra round-trips), eliminating app-host clock drift across replicas. |
| **Fail-Closed Outage Behavior** | In `NODE_ENV=production` / `multi-instance`, `RATE_LIMIT_FAIL_CLOSED` is locked `true` (`false` throws at boot). Any Redis runtime outage does **not** fall back to `MemoryRateLimiter`: `enforceEndpointRateLimit()` emits a throttled `[RATE LIMITER]` error log and returns **HTTP `503`** (`code: 'RATE_LIMIT_UNAVAILABLE'`, `Retry-After: 5`, `Cache-Control: no-store`) on the 5 protected routes (`/api/appointments`, `/api/desk/setup`, `/api/desk/login`, `/api/portal/:role/setup`, `/api/portal/:role/login`), recovering automatically once Redis returns. |

---

## 5. Origin Enforcement, Proxy Calibration, Retention & Shutdown

### 5.1 `PUBLIC_APP_URL` & Reverse Proxy (`server/publicAppUrl.ts`, `server.ts`, `vite.config.ts`)
- **No `ALLOWED_ORIGINS` variable:** `PUBLIC_APP_URL` is the **single authoritative origin**. Do **not** invent or set `ALLOWED_ORIGINS`.
- In `NODE_ENV=production`, `PUBLIC_APP_URL` must be a strict `https://` origin (`scheme://host[:port]`, zero path, query, fragment, or userinfo).
- Controls same-origin CSRF checks (`isSameOriginPost`, `hasCrossOriginCookieCsrfRisk`), canonical `<link>` tags, OpenGraph, JSON-LD, `/robots.txt`, `/sitemap.xml`, and slip/PDF links.
- **Build/Runtime Parity (`AUD71-07`):** Either leave `PUBLIC_APP_URL` unset at `vite build` (keeping `__PUBLIC_APP_URL__` placeholders for runtime rendering) or export the **identical** canonical HTTPS origin at build time (verified at boot via `<meta name="kdc-build-public-app-url">`).
- **`TRUST_PROXY` Calibration:** Rejects `'true'` and arbitrary integer hop counts (`TRUST_PROXY` parser accepts only `'false'`, `'loopback'`, `'linklocal'`, `'uniquelocal'`, or explicit proxy IP/CIDR literals). Calibrate to exact staging topology (Direct, Private Proxy, Cloud LB, or `CDN + ALB` with origin-lockdown per [`STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md`](./STAGE_7_CONNECTIVITY_PROXY_VALIDATION.md)) so `ip_daily_bookings` (`MAX_DAILY_BOOKINGS_PER_IP = 3`) and IP rate limits reflect real clients without header spoofing.
- **CSP & Security Headers:** Production enforces `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, and strict CSP (`frame-ancestors 'none'`, `form-action 'self'`, `'self'` + Google Fonts & Google Maps).

### 5.2 Key Derivation, Session Secrets & Redaction
- `DESK_SESSION_SECRET` and `PDF_SIGNING_SECRET`: required `>= 32` chars in production.
- `PORTAL_SESSION_SECRET`: if explicitly provided in production, must be `>= 32` chars; when omitted, derives deterministically via **HMAC-SHA256** from `DESK_SESSION_SECRET` (explicit independent secret recommended in staging).
- `IP_HASH_SECRET`: explicit HMAC key recommended for `v2:<hmac>` IP daily quota hashes; falls back to **HKDF-SHA256** (`info: 'v2'`, `salt: 'kdc-ip-quota'`) from `DESK_SESSION_SECRET` and dual-reads legacy `v1` SHA-256 hashes.
- **Logging & Diagnostics (`server/securityLogging.ts`):** `getSafeLogPath()`, `createCentralizedErrorHandler()`, and `formatSanitizedStartupError()` strip query parameters, slip codes, appointment/payment/clinical IDs, JWTs, PEM certs, and connection strings from HTTP/startup/shutdown logs.

### 5.3 Unified Graceful Shutdown (`server/shutdownCoordinator.ts`)
- Enforces **one** overall deadline capped at `MAX_CONTAINER_SHUTDOWN_BUDGET_MS = 9500ms` (default `SHUTDOWN_DRAIN_TIMEOUT_MS = 6500` + `PG_SHUTDOWN_DRAIN_MS = 2500` = `9000ms`), leaving safety margin inside standard 10s container `SIGTERM -> SIGKILL` windows.
- `SIGTERM` / `SIGINT` flips `/healthz` to `503`, stops `RetentionScheduler`, drains HTTP connections (`server.close` + `closeIdleConnections`), then runs Redis close and DB close concurrently (`Promise.all`) within remaining budget. Timeouts or teardown errors report failure truthfully and exit with status `1`.
- **SQLite Caveat:** Synchronous native `node:sqlite` `PRAGMA wal_checkpoint(TRUNCATE)` in `closeBookingsDb()` blocks JS while executing (cannot be mid-call preempted), though incomplete checkpoints accurately clear `walCheckpointed=false`. Staging uses `DATABASE_PROVIDER=postgres`.

### 5.4 Retention Scheduler & Distributed Leases (`server/retentionScheduler.ts`)
- Runs startup sweep (unless `RETENTION_ENABLED=false`) plus 6-hour recurring ticks with jitter (`0..60s`).
- Multi-replica coordination uses `RedisRetentionLeaseCoordinator` (`SET ... PX 120000 NX` execution lock + **`5.1h` cooldown key** `0.85 * 6h`) so rolling restarts across replicas never trigger redundant retention sweeps, backed by PostgreSQL transaction advisory lock `pg_try_advisory_xact_lock(4, 194827361)`.

---

## 6. Explicit Staging Guardrails (Do Not Violate)

1. Do **not** set `RATE_LIMIT_ALLOW_MEMORY=true` on multi-instance PostgreSQL staging.
2. Do **not** deploy `MIGRATION_DATABASE_URL` into runtime Express containers.
3. Do **not** populate live clinic WhatsApp/Twilio/Resend credentials (`WHATSAPP_ACCESS_TOKEN`, `TWILIO_AUTH_TOKEN`, `RESEND_API_KEY`) unless sandboxed test sinks are configured.
4. Do **not** use production patient data or touch workspace `data/clinic-bookings.sqlite`; use only synthetic/anonymized data in staging.
