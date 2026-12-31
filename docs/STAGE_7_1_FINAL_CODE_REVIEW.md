# Krishna Dental Clinic — Stage 7.1: Final Code Review & Remediation Audit

> [!IMPORTANT]
> **Audit Scope & Execution Posture:**  
> This report documents an independent, **strictly read-only** technical code review of the Stage 7 local remediations (`STG-AUD-01` – `STG-AUD-07`) and overall staging readiness.  
> - **Zero source, test, migration, lockfile, `.env*`, or database files were modified.**  
> - **Zero connections** were opened to external staging/production services or the local Windows PostgreSQL service on port `5432`.  
> - `data/clinic-bookings.sqlite` remains untouched (`147,456` bytes, SHA-256 `31A5BDE42D875D9F809E93CBBB6740DBEE7544997B4F112AEBEB5EAE8286F7A9`, `-wal` `0` bytes).

---

## 1. Executive Decision

**Final Decision: `B — READY AFTER SPECIFIED LOCAL FIXES`**

All seven Stage 7 remediation items (`STG-AUD-01` through `STG-AUD-07`) have genuine, well-engineered implementations in the codebase and strong unit/local PG18 coverage (`50/58` default SQLite suite; `58/58` sequential live PG18 `:55433` suite reported in [STAGE_7_REMEDIATION_REPORT.md](./STAGE_7_REMEDIATION_REPORT.md)). No `Critical` or `High` data-corruption or authentication-bypass defects remain.

However, **seven concrete local findings** (`3` Medium, `4` Low) were identified directly in source code and deployment documentation—most notably:
1. Runbook environment blocks that omit `RATE_LIMIT_ALLOW_MEMORY=true` and portal/IP-hash secrets (causing immediate boot failure in `NODE_ENV=production` if followed verbatim) alongside contradicting `"Pending Approval"` sections and inaccurate `REDIS_POOL_MAX` bounds (`AUD71-03`).
2. `server/pgConnection.ts` validating only the first X.509 certificate block in a multi-PEM CA bundle (`AUD71-02`).
3. Multi-instance runtime silent fallback to per-process `MemoryRateLimiter` when `RATE_LIMIT_FAIL_CLOSED` is unset and startup `PING` succeeds despite misconfigured Redis ACLs on `EVAL` (`AUD71-01`).

**Production deployment is NOT authorized.** Resolve the specified local fixes cleanly, then proceed to external staging provisioning and validation.

---

## 2. Verification of Stage 7 Remediations (`STG-AUD-01` – `STG-AUD-07`)

| Audit ID | Verdict | Verified Implementation Evidence | Audit Notes / Exceptions |
| :--- | :--- | :--- | :--- |
| **STG-AUD-01** (`RETENTION_ENABLED=false` & startup purge) | **PASS** | `isRetentionEnabledFromEnv()` ([retentionScheduler.ts:260-266](../server/retentionScheduler.ts#L260-L266)) handles `'false'`, `'0'`, `'no'`, `'off'` case-insensitively. [server.ts:1554-1556](../server.ts#L1554-L1556) passes `{ initOptions: { runStartupPurge: false } }` to `initializeDatabaseRuntime()`, preventing premature purge inside `SqliteDatabaseRuntime.init()` ([SqliteDatabaseRuntime.ts:37-39](../server/db/sqlite/SqliteDatabaseRuntime.ts#L37-L39)) and `PostgresDatabaseRuntime.init()` ([PostgresDatabaseRuntime.ts:92-93,113-120](../server/db/postgres/PostgresDatabaseRuntime.ts#L92-L93)). Initial sweep runs strictly through `retentionScheduler.runOnce()` ([server.ts:1567-1572](../server.ts#L1567-L1572)). | Minor env-injection nuance tracked under `AUD71-05` (`getRetentionDays()` reads `process.env` directly rather than `options.env`). |
| **STG-AUD-02** (Rolling restart cooldown & PG advisory lock) | **PASS** | `RetentionScheduler` shares `${REDIS_KEY_PREFIX}retention:lock` (`120s`) and `${REDIS_KEY_PREFIX}retention:cooldown` (`Math.floor(intervalMs * 0.85) = 18,360,000 ms` = `5.1h`) via Lua scripts in [retentionScheduler.ts:28-115,151-152](../server/retentionScheduler.ts#L28-L115). On failed initial purge (`status === 'failed'`), [server.ts:1585-1589](../server.ts#L1585-L1589) logs `[RETENTION WARNING]` without crashing boot and aborts lock without writing cooldown (`ABORT_RETENTION_LEASE_LUA`). `PostgresDatabaseRuntime.purgeExpiredRecords()` wraps deletion in `withPgTransaction()` with `pg_try_advisory_xact_lock(4, 194827361)` and `NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.appointment_id = a.id)` ([PostgresDatabaseRuntime.ts:204-224](../server/db/postgres/PostgresDatabaseRuntime.ts#L204-L224)). | True multi-process concurrent `server.ts` race across 2 live Node OS processes hitting Redis + PG was tested separately (Scheduler unit lease + PG promise concurrency), not combined end-to-end across two spawned `server.ts` replicas in staging. |
| **STG-AUD-03** (SQLite WAL checkpoint verification) | **PASS** | `closeBookingsDb()` ([bookingsDb.ts:248-320](../server/bookingsDb.ts#L248-L320)) runs `instance.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get()`, validates `busy === 0`, integer `log`/`checkpointed`, `cpVal >= logVal`, closes the handle, and checks filesystem `-wal` size (`fs.statSync(walPath).size`). Sets `checkpointed = false` whenever `walRemainingBytes > 0`, `busy !== 0`, `!closed`, or `statSync` fails. [server.ts:2976-2983](../server.ts#L2976-L2983) emits `[SHUTDOWN WARNING]` truthfully. | Verified cleanly by both code inspection and [stage7Remediation.test.ts:868-985](../tests/stage7Remediation.test.ts#L868-L985). |
| **STG-AUD-04** (Redis TLS, pool isolation, startup `PING`, Cluster/Sentinel notice) | **PASS (with doc/probe nuances)** | `loadAndValidateRedisCaPem()` ([rateLimiter.ts:117-155](../server/rateLimiter.ts#L117-L155)) supports `REDIS_TLS_CA_CERT` + `REDIS_TLS_CA_PATH`, validates **every** PEM cert block with `crypto.X509Certificate`, and rejects CA overrides on plaintext `redis://` ([rateLimiter.ts:201-206](../server/rateLimiter.ts#L201-L206)). `RespRedisClient` ([rateLimiter.ts:345-746](../server/rateLimiter.ts#L345-L746)) enforces `rejectUnauthorized: true`, `minVersion: 'TLSv1.2'`, RFC 6125 `tls.checkServerIdentity()`, SNI `servername` for hostnames, per-command leased sockets (`REDIS_POOL_MAX` clamped `1..32`, default `8`), isolated timed-out/broken socket destruction, startup `PING` ([server.ts:1550-1552](../server.ts#L1550-L1552)), and `-MOVED`/`-ASK` rejection ([rateLimiter.ts:250-258](../server/rateLimiter.ts#L250-L258)). | **3 nuances found:** (1) `STAGE_7_REMEDIATION_REPORT.md:41` misstates `REDIS_POOL_MAX` as `1..16, default 4` (`AUD71-03`); (2) startup `PING` does not verify `EVAL`/`ZADD` ACL permissions (`AUD71-01`); (3) sliding window uses Node `Date.now()` vs Redis `TIME` (`AUD71-06`). |
| **STG-AUD-05** (Fail-closed Redis in production & preserved limits) | **PARTIAL PASS** | `createRateLimiterFromEnv()` ([rateLimiter.ts:844-856](../server/rateLimiter.ts#L844-L856)) throws at startup if `NODE_ENV=production` and `REDIS_URL` is unset unless `RATE_LIMIT_ALLOW_MEMORY=true`. Rate limits remain intact (`12`/15m auth & setup, `20`/10m booking). | **Gap (`AUD71-01`):** `RATE_LIMIT_FAIL_CLOSED` defaults to `false` ([rateLimiter.ts:867](../server/rateLimiter.ts#L867)); runtime Redis outages or ACL `EVAL` denials silently degrade multi-replica rate limiting to per-process `MemoryRateLimiter`. |
| **STG-AUD-06** (`.env.example` & Runbooks) | **FAIL (Docs Drift)** | Most Stage 5–7 variables exist in [.env.example](../.env.example). | **Gap (`AUD71-03`):** `.env.example` omits `WHATSAPP_API_VERSION` ([server.ts:935](../server.ts#L935)). `PRODUCTION_DEPLOYMENT_RUNBOOK.md` and `RENDER_DEPLOYMENT_RUNBOOK.md` omit `RATE_LIMIT_ALLOW_MEMORY=true` & portal/IP-hash keys inside copy-paste env blocks (fatal boot error under `STG-AUD-05`), keep stale `"Pending Approval"` sections, and Stage 7 plan/validation docs remain pre-remediation snapshots. |
| **STG-AUD-07** (Supavisor `:6543`, migration timeouts, `SIGTERM` budget) | **PASS (with ceiling nuance)** | Zero non-`LOCAL` `SET`, zero `PREPARE`, zero `TEMP TABLE`, zero `LISTEN/NOTIFY`, zero session advisory locks; `wrapPgPool()`/`wrapPgClient()` reject named statements ([pgConnection.ts](../server/pgConnection.ts)). `parseMigrationPgConfig()` isolates `MIGRATION_DATABASE_URL` and defaults `PG_QUERY_TIMEOUT_MS` to `30000` ([migrateSqliteToPostgres.ts:82-120](../server/migration/migrateSqliteToPostgres.ts#L82-L120)) vs runtime `5000ms` + `kdc_app` role defaults ([0002_rls_and_role.sql:101-103](../supabase/migrations/0002_rls_and_role.sql#L101-L103)). `server.ts:2932-2943` defaults `SHUTDOWN_DRAIN_TIMEOUT_MS=6500` + `PG_SHUTDOWN_DRAIN_MS=2500` (`9000ms`). | **Nuance (`AUD71-04`):** `forceTimer` (`6500ms`) waits sequentially for `rateLimiter.close()` + `activeRuntime.close(2500)` *after* expiring, and `clampShutdownMs` allows `25000 + 10000 = 35000ms`. |

---

## 3. Detailed Audit Findings

### Finding `AUD71-01` — Runtime Redis Failure / ACL Denial Silently Degrades Multi-Replica Rate Limiting (`RATE_LIMIT_FAIL_CLOSED` Default `false`)
- **Severity:** `Medium`
- **Relevant file and function:**
  - `server/rateLimiter.ts`: `createRateLimiterFromEnv` ([rateLimiter.ts:867-884](../server/rateLimiter.ts#L867-L884)), `RedisRateLimiter.isRateLimited` ([rateLimiter.ts:782-815](../server/rateLimiter.ts#L782-L815))
  - `.env.example`: line 45 ([.env.example:45](../.env.example#L45))
- **Actual evidence:**
  - At line `867`, `const failClosed = env.RATE_LIMIT_FAIL_CLOSED?.trim().toLowerCase() === 'true';` defaults `failClosed` to `false`.
  - When `IS_PRODUCTION && redisClient` runs `verifyConnectivity()` ([server.ts:1550-1552](../server.ts#L1550-L1552)), only `redisClient.ping()` (`PING` -> `PONG`) is executed ([rateLimiter.ts:699-702,881-883](../server/rateLimiter.ts#L881-L883)).
  - At runtime, if Redis returns `-NOPERM` on `EVAL`/`ZADD`/`ZREMRANGEBYSCORE`/`PEXPIRE` (an ACL restriction on key prefix or command allowlist), times out (`>2000ms`), or experiences network partition, `RedisRateLimiter.isRateLimited()` catches the error at line `799` and executes `return this.fallbackLimiter.isRateLimited(bucketKey, windowMs, maxRequests)` (line `813`)—silently downgrading shared cluster rate limits to per-process memory with only a 30s-throttled `console.error`.
- **Business or security impact:**
  - In a multi-replica deployment (`>=2` instances), brute-force protections on Clinic Desk (`12`/15m) and Staff/Doctor Portals (`12`/15m) and daily/window booking caps (`20`/10m) silently split per container whenever Redis rejects `EVAL` or becomes degraded. Additionally, staging can report healthy startup via `PING` even if the Redis ACL user lacks `EVAL` or `~${REDIS_KEY_PREFIX}*` permissions, masking ACL misconfigurations until log inspection.
- **Required corrective action:**
  1. Document clearly in `.env.example` and staging/production runbooks that multi-instance production requires either `RATE_LIMIT_FAIL_CLOSED=true` (when strict brute-force enforcement outweighs booking availability during Redis downtime) or active alerting on `[RATE LIMITER] Redis backend error`.
  2. Enhance startup `verifyConnectivity()` (or an explicit staging readiness probe) to test a harmless prefixed script/key or `EVAL` capability if needed, OR document the exact Redis ACL verification check in staging readiness.
- **Staging validation necessary:** **Yes.** Must verify both `RATE_LIMIT_FAIL_CLOSED=false` (30s log throttling + fallback recovery) and `RATE_LIMIT_FAIL_CLOSED=true` (`429` fail-closed while `/healthz` stays `200`) across `>=2` live replicas plus Redis ACL `~prefix:*` permission compatibility.

---

### Finding `AUD71-02` — Multi-Certificate PEM Bundle Partial Validation in PostgreSQL CA Loader
- **Severity:** `Medium`
- **Relevant file and function:**
  - `server/pgConnection.ts`: `loadAndValidateCaPem` ([pgConnection.ts:112-125](../server/pgConnection.ts#L112-L125))
  - Contrast with `server/rateLimiter.ts`: `loadAndValidateRedisCaPem` ([rateLimiter.ts:138-153](../server/rateLimiter.ts#L138-L153))
- **Actual evidence:**
  - In `loadAndValidateCaPem()`:
    ```ts
    const firstCertMatch = trimmedPem.match(
      /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
    );
    if (!firstCertMatch) {
      throw new Error('Malformed PEM');
    }
    new crypto.X509Certificate(firstCertMatch[0]);
    ```
  - Without `/g` iteration, only the **first** certificate block is parsed via `new crypto.X509Certificate(...)`. By contrast, `loadAndValidateRedisCaPem()` in `rateLimiter.ts:139-149` matches `/g` and validates **every** `certBlock` in the bundle.
- **Business or security impact:**
  - Supabase CA bundles commonly bundle Intermediate + Root CA certificates in one PEM file. A corrupted, truncated, or malformed second certificate in `SUPABASE_DB_CA_PATH` / `SUPABASE_DB_CA_CERT` passes `parsePgConnectionConfigFromEnv()` silently and fails only later inside OpenSSL TLS context setup.
- **Required corrective action:**
  - Update `loadAndValidateCaPem()` in `server/pgConnection.ts` to match `/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g` and validate every certificate block with `new crypto.X509Certificate(block)`, adding a multi-PEM bundle regression test (valid+invalid cert block) in `tests/pgFoundation.test.ts`.
- **Staging validation necessary:** **Yes.** Confirm the real Supabase Root/Intermediate CA bundle (`SUPABASE_DB_CA_PATH` and `SUPABASE_DB_CA_CERT`) passes startup validation cleanly over Supavisor `:6543`.

---

### Finding `AUD71-03` — Runbook Copy-Paste Configs Fail Production Boot & Contain Stale/Inaccurate Stage 7 Specs
- **Severity:** `Medium`
- **Relevant files and sections:**
  - [docs/PRODUCTION_DEPLOYMENT_RUNBOOK.md](./PRODUCTION_DEPLOYMENT_RUNBOOK.md#L48-L121), [Section 7](./PRODUCTION_DEPLOYMENT_RUNBOOK.md#L209-L215)
  - [docs/RENDER_DEPLOYMENT_RUNBOOK.md](./RENDER_DEPLOYMENT_RUNBOOK.md#L14-L19), [Section 2](./RENDER_DEPLOYMENT_RUNBOOK.md#L53-L69)
  - [docs/STAGE_7_REMEDIATION_REPORT.md](./STAGE_7_REMEDIATION_REPORT.md#L41)
  - [docs/STAGE_7_MANAGED_CONNECTIVITY_PLAN.md](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md#L63-L64), [docs/STAGE_7_STAGING_CUTOVER_READINESS.md](./STAGE_7_STAGING_CUTOVER_READINESS.md#L17-L25), [docs/STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md#L56-L63)
  - [.env.example](../.env.example#L60-L70), [server.ts:935](../server.ts#L935)
- **Actual evidence:**
  1. **Boot-breaking env omissions in deployment runbooks:** Option A ([PRODUCTION_DEPLOYMENT_RUNBOOK.md:55-64](./PRODUCTION_DEPLOYMENT_RUNBOOK.md#L55-L64)), Option B (lines `76-85`), Option C (lines `102-114`), and Render Section 2 Step 3 ([RENDER_DEPLOYMENT_RUNBOOK.md:59-69](./RENDER_DEPLOYMENT_RUNBOOK.md#L59-L69)) configure `NODE_ENV=production` without `REDIS_URL` and **omit `RATE_LIMIT_ALLOW_MEMORY=true`** inside the env lists (only referencing it in a top note). Because `createRateLimiterFromEnv()` throws when `REDIS_URL` is missing in production unless `RATE_LIMIT_ALLOW_MEMORY=true` ([rateLimiter.ts:848-851](../server/rateLimiter.ts#L848-L851)), following Options A/B/C or Render Section 2 verbatim causes an immediate startup crash. Those env lists also omit `PORTAL_SESSION_SECRET`, `STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`, `IP_HASH_SECRET`, and `RETENTION_ENABLED`.
  2. **Contradictory obsolete "Pending Approval" checklists:** `PRODUCTION_DEPLOYMENT_RUNBOOK.md` Section 7 (`lines 209-215`) and `RENDER_DEPLOYMENT_RUNBOOK.md` Section 1.1 (`lines 14-19`) and `line 53` (`once added`) still instruct operators to request approval to implement `tsx`/`cross-env`, `/healthz`, and `SIGTERM` drain—contradicting line `8` of both files stating those features are already implemented.
  3. **Inaccurate `REDIS_POOL_MAX` specification in remediation report:** [STAGE_7_REMEDIATION_REPORT.md:41](./STAGE_7_REMEDIATION_REPORT.md#L41) states `REDIS_POOL_MAX, clamped 1..16, default 4`, whereas [rateLimiter.ts:208](../server/rateLimiter.ts#L208) actually configures `clampPoolInt(env.REDIS_POOL_MAX, 8, 1, 32)` (`default 8`, `1..32`).
  4. **Un-updated Stage 7 pre-remediation planning docs:** `STAGE_7_MANAGED_CONNECTIVITY_PLAN.md:63-64` still states `"No REDIS_TLS_CA_PATH"`, `"No Startup PING"`, and `"No connection pool"`, while `STAGE_7_REMEDIATION_REPORT.md:78` points operators to those docs alongside `STAGE_7_STAGING_CUTOVER_READINESS.md` (`8s + 3s` shutdown budget, `STG-AUD-01..06` unapplied) and `STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md` (`runtime.init()` ignores `RETENTION_ENABLED=false`).
  5. **Undocumented `.env` variable:** `WHATSAPP_API_VERSION` ([server.ts:935](../server.ts#L935), default `'v21.0'`) is not listed in [.env.example](../.env.example).
- **Business or security impact:**
  - Operators provisioning staging/single-instance baselines face immediate startup failures, portal credential misconfigurations, outdated manual workarounds, and conflicting documentation about Redis pool limits, retention behavior, and TLS CA file path support.
- **Required corrective action:**
  - Update Option A/B/C and Render runbook env templates + remove stale Section 7 / Section 1.1 `"Pending Approval"` blocks; add `WHATSAPP_API_VERSION` to `.env.example`; correct `REDIS_POOL_MAX` (`1..32, default 8`) in `STAGE_7_REMEDIATION_REPORT.md`; and add resolved status notes (or sync sections) in the three `STAGE_7_*` planning/validation docs.
- **Staging validation necessary:** **No (for local doc correction)**, **Yes (for verifying staging deployment templates end-to-end against real provisioned services).**

---

### Finding `AUD71-04` — Graceful Shutdown Serial Deadline Ceiling Can Exceed 10s Container `SIGKILL` Budget
- **Severity:** `Low`
- **Relevant file and function:**
  - `server.ts`: `shutdownGracefully` ([server.ts:2927-3005](../server.ts#L2927-L3005))
- **Actual evidence:**
  - Default timers ([server.ts:2932-2943](../server.ts#L2932-L2943)) set `SHUTDOWN_DRAIN_TIMEOUT_MS=6500` and `PG_SHUTDOWN_DRAIN_MS=2500` (`9000ms` nominal sum).
  - However, `forceTimer` runs for the full `SHUTDOWN_DRAIN_TIMEOUT_MS` (`6500ms`), and `finish(true)` ([server.ts:2958-2995](../server.ts#L2958-L2995)) **then** serially awaits `rateLimiter.close()` + `activeRuntime.close(PG_SHUTDOWN_DRAIN_MS)` (`up to 2500ms`). If HTTP draining takes `6500ms` and PG draining hits `2500ms` (plus `rateLimiter.close()` synchronous teardown / overhead = `>=9000ms`), margin under a strict `10s` `SIGKILL` grace period is `< 1s`. Additionally, `clampShutdownMs` allows setting `SHUTDOWN_DRAIN_TIMEOUT_MS` up to `25000ms` and `PG_SHUTDOWN_DRAIN_MS` up to `10000ms` (`35000ms` worst-case) with zero startup warning if combined timeouts exceed `10s`.
- **Business or security impact:**
  - Under stalled DB connections during `SIGTERM` with maxed HTTP drain, a `10s` orchestrator timeout (`Render`, `Fly`, default `docker stop`) could send `SIGKILL` before `process.exit(...)`, causing ungraceful TCP termination.
- **Required corrective action:**
  - Document the `6500 + 2500 <= 9000ms` default and platform `SIGKILL` timeout alignment (`>= 15s` recommended when available) in deployment runbooks; optionally track a unified shutdown deadline budget or warn at startup if `SHUTDOWN_DRAIN_TIMEOUT_MS + PG_SHUTDOWN_DRAIN_MS > 9500`.
- **Staging validation necessary:** **Yes.** Validate `SIGTERM` under active requests against Supavisor `:6543` and TLS Redis in the actual staging container orchestrator.

---

### Finding `AUD71-05` — Injected `env` Dictionary Bypassed by `getRetentionDays()`, `computeIpHashCandidates()`, and `SqliteDatabaseRuntime.purgeExpiredRecords(nowMs)`
- **Severity:** `Low`
- **Relevant files and functions:**
  - `server/db/postgres/PostgresDatabaseRuntime.ts`: `init`, `purgeExpiredRecords` ([PostgresDatabaseRuntime.ts:83,116,125,199](../server/db/postgres/PostgresDatabaseRuntime.ts#L83))
  - `server/db/postgres/postgresCryptoHelpers.ts`: `getRetentionDays`, `resolveIpHmacKey` ([postgresCryptoHelpers.ts:5-11,48-56](../server/db/postgres/postgresCryptoHelpers.ts#L5-L11))
  - `server/bookingsDb.ts`: `getRetentionDays` ([bookingsDb.ts:64-70](../server/bookingsDb.ts#L64-L70))
  - `server/db/sqlite/SqliteDatabaseRuntime.ts`: `purgeExpiredRecords` ([SqliteDatabaseRuntime.ts:72-78](../server/db/sqlite/SqliteDatabaseRuntime.ts#L72-L78))
- **Actual evidence:**
  - `createDatabaseRuntime({ env })` passes `env` into `resolveDatabaseProvider(env)`, `parsePgConnectionConfigFromEnv(env)`, and `isRetentionEnabledFromEnv(env)`.
  - However, `getRetentionDays()` and `resolveIpHmacKey()` ignore injected `env` and always read `process.env.BOOKING_RETENTION_DAYS`, `process.env.IP_HASH_SECRET`, and `process.env.DESK_SESSION_SECRET`. Similarly, `SqliteDatabaseRuntime.purgeExpiredRecords(_nowMs)` discards `_nowMs` and calls `sqlitePurgeExpiredRecords()` which reads `Date.now()` and `process.env.BOOKING_RETENTION_DAYS`.
- **Business or security impact:**
  - Zero runtime bug in `server.ts` (which passes `process.env` implicitly), but creates subtle coupling in programmatic callers or isolated multi-tenant/harness tests expecting `options.env` / `nowMs` overrides to isolate behavior cleanly.
- **Required corrective action:**
  - Optionally thread `this.options.env` into `getRetentionDays(env)` and forward `nowMs` into `sqlitePurgeExpiredRecords(nowMs)` during a cleanup pass.
- **Staging validation necessary:** **No.** Static/unit fix only.

---

### Finding `AUD71-06` — `RedisRateLimiter` Sliding Window Uses Node Wall-Clock `Date.now()` Instead of Redis Server `TIME`
- **Severity:** `Low`
- **Relevant file and function:**
  - `server/rateLimiter.ts`: `RedisRateLimiter.isRateLimited` ([rateLimiter.ts:788-797](../server/rateLimiter.ts#L788-L797)) and `SLIDING_WINDOW_LUA_SCRIPT` ([rateLimiter.ts:27-45](../server/rateLimiter.ts#L27-L45))
- **Actual evidence:**
  - `RedisRateLimiter` injects `const now = this.nowFn();` (default `Date.now()`) as `ARGV[1]` into `SLIDING_WINDOW_LUA_SCRIPT`, which evaluates `cutoff = now - window`, `ZREMRANGEBYSCORE`, and `ZADD key now member`.
- **Business or security impact:**
  - If two horizontally scaled containers experience clock skew (`>1–2s` NTP drift), one replica can evict (`ZREMRANGEBYSCORE`) or extend window boundaries slightly differently from another replica. (Deterministic `nowFn` injection was intentionally added for unit tests, making this a conscious trade-off).
- **Required corrective action:**
  - Acceptable with managed NTP-synced PaaS containers (`Render`, `Fly`, `Cloud Run`), or update Lua to fall back to Redis `TIME` when no custom test `nowFn` override is provided. Track as a low operational assumption.
- **Staging validation necessary:** **No** (assuming standard NTP-synced containers; multi-replica limit convergence is verified in staging).

---

### Finding `AUD71-07` — Build-Time `PUBLIC_APP_URL` Bake Can Desync With Runtime `PUBLIC_APP_URL` Across Environments
- **Severity:** `Low`
- **Relevant files and functions:**
  - `vite.config.ts`: `resolveBuildPublicUrl` & `inject-public-app-url` ([vite.config.ts:5-31](../vite.config.ts#L5-L31))
  - `server.ts`: `renderHtmlWithSeo` ([server.ts:2848-2867](../server.ts#L2848-L2867))
- **Actual evidence:**
  - When `PUBLIC_APP_URL` is exported during `npm run build`, Vite replaces every `__PUBLIC_APP_URL__` token statically in `dist/index.html` (`vite.config.ts:29`).
  - At runtime, `server.ts:2850` executes `rawHtml.replaceAll('__PUBLIC_APP_URL__', baseUrl)`, which becomes a no-op if Vite already substituted a build-time domain into `dist/index.html`.
- **Business or security impact:**
  - Promoting a staging `dist/` artifact into production (or reusing a local build with a staging `PUBLIC_APP_URL` set during `npm run build`) embeds the wrong canonical URL and Open Graph URLs without failing startup.
- **Required corrective action:**
  - Enforce in CI/CD & staging checklists either: (a) always run `npm run build` with `PUBLIC_APP_URL` **unset** (letting `server.ts` inject `PUBLIC_APP_URL` cleanly at request time from validated env), or (b) rebuild per target environment with matching `PUBLIC_APP_URL`.
- **Staging validation necessary:** **Yes.** Inspect `GET /` `<link rel="canonical">` and `og:url` on staging against `PUBLIC_APP_URL`.

---

## 4. Deep Verification Matrix (Security, Schema, Runtime, Code Hygiene)

### 4.1 Schema, RLS & `kdc_app` Least-Privilege Verification (`supabase/migrations/0001..0003` & `pgSchemaVerify.ts`)
- **All 9 tables verified:** `appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`, `portal_accounts`, `portal_sessions`, `clinical_records`, `payments`, `payment_audit_log`.
- **Row Level Security & Public Isolation:** Every migration revokes all privileges from `PUBLIC`, `anon`, and `authenticated`, enables `RLS` across all 9 tables, sets `ALTER DEFAULT PRIVILEGES ... REVOKE ALL`, and defines permissive policies **exclusively** `TO kdc_app`.
- **Least-Privilege Runtime Role (`kdc_app`):** Created `NOLOGIN`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`, `NOREPLICATION`, `NOINHERIT`, owning zero tables, zero `CREATE` on `public`, `TRUNCATE/REFERENCES/TRIGGER` withheld, `UPDATE/DELETE` withheld on `desk_config`, `DELETE` withheld on `payments`, and `UPDATE/DELETE` withheld on `payment_audit_log` ([0002_rls_and_role.sql:79-117](../supabase/migrations/0002_rls_and_role.sql#L79-L117), [0003_portals_and_payments.sql:148-153](../supabase/migrations/0003_portals_and_payments.sql#L148-L153)).
- **Startup Enforcement (`pgSchemaVerify.ts:358-510`):** Asserts `current_user === expectedRuntimeRole` (`kdc_app`), zero superuser/bypassrls/createdb/createrole, zero table ownership, zero dangerous privileges on `desk_config` / `payments` / `payment_audit_log`, zero access to `auth` / `storage` / `realtime` / `vault` / `pgbouncer` / non-app schemas, and zero membership in `RESTRICTED_BUILT_IN_ROLES`.
- **Architectural Note:** RLS is coarse role-level isolation (`TO kdc_app USING (true)`), while multi-user RBAC (`staff` vs `doctor`, patient slip capabilities via 128-bit `slip_code`) is enforced in the Express application layer. `kdc_app` credentials must strictly never be exposed outside Express runtime env.

### 4.2 Authentication, Sessions, CSRF & XSS Hygiene
- **Desk & Portal Passwords / Sessions:** Scrypt hashing (`scrypt:salt:derived` 64-byte `timingSafeEqual`), HMAC-signed session tokens backed by hashed session IDs (`kdc-desk-sid:` / portal session hash) in DB (`desk_sessions` / `portal_sessions`), expired-session pruning on read, logout revocation, and brute-force limits (`12`/15m).
- **Cookies & CSRF:** `HttpOnly`, `SameSite=Lax`, `Secure` when `IS_PRODUCTION || req.secure` ([server.ts:1145-1165](../server.ts#L1145-L1165)); cookie-authenticated `POST`/`PATCH`/`DELETE` endpoints validate origin/referer & `Sec-Fetch-Site`.
- **Frontend Token Storage Check (`src/`):** Inspected all `localStorage` / `sessionStorage` / `Authorization` / `token` references across `src/`. Only UI theme preference (`krishna_dental_theme`) and legacy cleanup (`removeItem`) use `localStorage`. [portalApi.ts:166-280](../src/utils/portalApi.ts#L166-L280) uses `credentials: 'same-origin'` cookies exclusively; [bookingsApi.ts:205-343](../src/utils/bookingsApi.ts#L205-L343) holds transient Desk bearer token strictly in React memory (`0` persistent storage exposure).

### 4.3 Secret, Token & PII Logging Scrubbing
- `formatSanitizedStartupError()` & `sanitizeLogMessage()` ([server/securityLogging.ts](../server/securityLogging.ts)) scrub database URLs, passwords, tokens, PEM blocks, and `PORTAL`/`DESK` query/path tokens.
- Verified `startServer().catch()` ([server.ts:3082-3085](../server.ts#L3082-L3085)) wraps arbitrary startup failures with `formatSanitizedStartupError(err)` and cleans up `RetentionScheduler`, `rateLimiter`, and `runtime.close()` in the `catch` block ([server.ts:3044-3074](../server.ts#L3044-L3074)).

### 4.4 Environment Variable Completeness & Build/SEO Checks
- Extracted all `process.env.*`, `env.*`, and bracket env lookups (`server.ts:85`, `createDatabaseRuntime.ts:39,59`) across `server.ts`, `server/**/*.ts`, and `vite.config.ts`.
- All operational variables are present in [.env.example](../.env.example) **except `WHATSAPP_API_VERSION`** ([server.ts:935](../server.ts#L935)) — captured in `AUD71-03`.
- Verified `npm run build` / `server.ts` injects CSP (`frame-ancestors 'none'`, `object-src 'none'`, no `'unsafe-inline'` scripts), `Strict-Transport-Security`, `X-Frame-Options: DENY`, `/robots.txt`, `/sitemap.xml`, and `X-Robots-Tag: noindex, nofollow` across `/desk`, `/portals`, `/staff/*`, `/doctor/*`, `/api/*`, and `/slip/*`.

---

## 5. Automated Test Suite Audit (`12` Test Files — What Was Tested vs Not Tested)

| Test Suite | Automated Scope Covered Locally | Live PG18 (`:55433`) Tests (8 Opt-In Total) | Staging-Only / Unverified Gaps |
| :--- | :--- | :--- | :--- |
| [databaseFactory.test.ts](../tests/databaseFactory.test.ts) | `resolveDatabaseProvider`, invalid provider fail-loud, `createDatabaseRuntime` env validation, idempotent `init()`, concurrent `close()` | 1 live test (`initializeDatabaseRuntime` + `checkHealth` + `close`) | — |
| [dbContracts.test.ts](../tests/dbContracts.test.ts) | Typed error hierarchy, safe `BIGINT` parsing, ISO timestamps, integer paise arithmetic, driver-free interface separation | — | — |
| [deskAuth.test.ts](../tests/deskAuth.test.ts) | Readiness-based Desk cookie auth, persistence across restart, expired/revoked sessions, production cookie flags & CSRF | — | — |
| [pgFoundation.test.ts](../tests/pgFoundation.test.ts) | Migration DDL invariants, `parsePgConnectionConfigFromEnv` TLS CA/redaction, `NamedPreparedStatementForbiddenError`, `verifyPgSchemaAndPrivileges` mocks, `checkPgHealth` timeouts, `withPgTransaction` rollback + error preservation, `initPgPoolWithRetry` | 1 live test (strict TLS SANs + wrong-CA rejection, `kdc_app` privileges/denials, partial index, pool lifecycle) | Multi-cert CA bundle with invalid 2nd cert (`AUD71-02`); real Supavisor `:6543` proxy |
| [portalPayments.test.ts](../tests/portalPayments.test.ts) | Log scrubbing of payment/clinical IDs, `0003` SQL invariants, dev-setup single claim, Staff/Doctor RBAC isolation, idempotency, refunds, audit log | — (SQLite E2E) | Full multi-user live RBAC + Ledger stress across Supavisor `:6543` |
| [postgresAdapter.test.ts](../tests/postgresAdapter.test.ts) | 9-table `pgSchemaVerify`, `postgresErrorMapper`, IPv6 HMAC v2+v1 dual-read, advisory locks, `FOR UPDATE` ordering | 1 live test (Stage 4 transactions, advisory locks, RLS, ledger & audit immutability) | — |
| [runtimeIntegration.test.ts](../tests/runtimeIntegration.test.ts) | SQLite transaction propagation/rollback/nested rejection, `server.ts` provider selection & invalid config fail-loud | 2 live tests (wrong TLS CA boot fail-loud without leaks; full `server.ts` HTTP E2E + `SIGTERM`) | Notice live `server.ts` E2E test passes `RATE_LIMIT_ALLOW_MEMORY=true` rather than live Redis! |
| [securityLogging.test.ts](../tests/securityLogging.test.ts) | `getSafeLogPath`, centralized Express error redaction, unmatched slip-token redaction & SQLite startup fail close | — | — |
| [securityRemediation.test.ts](../tests/securityRemediation.test.ts) | `DEF-01` startup log sanitization, `DEF-02` SQLite `acct-env-*` reconciliation, `DEF-03` Redis Lua & multi-instance `server.ts` plaintext Redis, `DEF-04` `RetentionScheduler` failure/TTL recovery | 1 live test (`kdc_app` `acct-env-*` reconciliation + concurrent advisory-locked `purgeExpiredRecords()`) | Live multi-process `server.ts` with `PostgresDatabaseRuntime` + TLS Redis combined |
| [sqliteAdapter.test.ts](../tests/sqliteAdapter.test.ts) | `SqliteDatabaseRuntime` booking CRUD, quotas, portals, payments, refunds, transactions | — | — |
| [sqliteToPostgresMigration.test.ts](../tests/sqliteToPostgresMigration.test.ts) | Read-only SQLite validation, PII-redacted reject log, financial paise reconciliation regression, active-WAL blocker | 1 live test (Stage 6 9-table populated fixture, interruption resume, repeat idempotency, 12-point reconciliation, `kdc_app` server verification) | Multi-megabyte WAN migration (`MIGRATION_DATABASE_URL` `:5432` + `PG_QUERY_TIMEOUT_MS=30000`) |
| [stage7Remediation.test.ts](../tests/stage7Remediation.test.ts) | `STG-AUD-01`..`07`: `RETENTION_ENABLED=false`, Redis cooldown & recovery, SQLite WAL busy/log/checkpointed/-wal check, TLS Redis CA/hostname/pool/Cluster rejection, fail-closed missing `REDIS_URL`, `parseMigrationPgConfig` `30000ms` timeout | 1 live test (`kdc_app` `RETENTION_ENABLED=false` row retention + role timeouts) | Runtime `RATE_LIMIT_FAIL_CLOSED=true` outage chaos drill on live `server.ts`; `RETENTION_ENABLED=no/0` on live PG; live Redis TLS proxy ACL `EVAL` check |
