# Krishna Dental Clinic — Stage 7.2 Regression Test & Live PG 18.4 Verification Report

**Command Gate (`LOC-05`):** Passed cleanly (`0` failures across default & live PostgreSQL `18.4` suites)  
**Target Environment:** Local workstation + isolated scratch PostgreSQL `18.4` cluster on `127.0.0.1:55433` (TLS `ssl=on`, `verify-full`, `hostssl scram-sha-256`, disposable DBs `kdc_test_db` & `kdc_stage6_rehearsal`)  
**Legacy PostgreSQL (`:5432`) & Production / Staging:** Untouched (`0` connections)

---

## 1. Execution Matrix & Results

| Check | Command | Result | Counts / Metrics |
| :--- | :--- | :---: | :--- |
| TypeScript check | `npm run lint` (`tsc --noEmit`) | **PASS** | `0` errors across `src/`, `server/`, `tests/` |
| Production build | `npm run build` (`cross-env NODE_ENV=production vite build`) | **PASS** | `dist/index.html` (`6.39 kB`) retains `__PUBLIC_APP_URL__` template; zero backend secret env vars in `dist/assets/*.js` |
| Default unit/integration suite | `npx tsx --test tests/*.test.ts` | **PASS** | `74` total: **`64` passed**, **`0` failed**, **`10` skipped** (live PG tests skipped cleanly when `TEST_DATABASE_URL` unset; `41,058.34ms`) |
| Full live PostgreSQL `18.4` suite | Isolated scratch PG `18.4` (`127.0.0.1:55433`, migrations `0001`–`0004`, `kdc_app` + `kdc_test_admin`) | **PASS** | `74` total: **`74` passed**, **`0` failed**, **`0` skipped** (`52,248.36ms`) |
| Workspace SQLite integrity | `Get-FileHash data\clinic-bookings.sqlite -Algorithm SHA256` before/after default & live PG suites | **PASS** | Identical SHA-256 `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247` (`163,840` bytes, `0`-byte `-wal`) |

---

## 2. Stage 7.2 New & Updated Test Coverage

### 2.1 [`tests/stage7_2Remediation.test.ts`](../tests/stage7_2Remediation.test.ts) (`9` tests — `9/9` passed in live PG run)
1. **`AUD71-01` Topology & Fail-Closed Config Guard:** Asserts rejection of `RATE_LIMIT_ALLOW_MEMORY=true` alone in production, rejection when `DEPLOYMENT_TOPOLOGY=multi-instance` or worker indicators (`WEB_CONCURRENCY`, `INSTANCE_COUNT`, `REPLICAS`, `RENDER_INSTANCE_COUNT` > 1) are set, rejection of `RATE_LIMIT_FAIL_CLOSED=false` in prod and multi-instance modes, and acceptance with `[SECURITY WARNING]` only when both `RATE_LIMIT_ALLOW_MEMORY=true` and `DEPLOYMENT_TOPOLOGY=single-instance` are set.
2. **`AUD71-01` Startup ACL Capability Probe:** Executes `verifyRedisRateLimiterCapabilities()` against controllable in-process RESP2 server; verifies `__startup_probe:` cleanup via `DEL`, and confirms startup failure on denied ACL permissions (`EVAL`, `ZADD`, `ZREMRANGEBYSCORE`, `TIME`, `DEL`).
3. **`AUD71-01` Live Server Outage Fail-Closed & Automatic Recovery:** Launches live `server.ts` in production mode backed by controllable Redis; verifies initial HTTP `200`, triggers mid-run Redis outage -> confirms `/api/desk/login`, `/api/appointments`, `/api/portal/staff/login` return HTTP `503` + `code: 'RATE_LIMIT_UNAVAILABLE'` + `Retry-After: 5` while `/healthz` returns `200`, restores Redis -> confirms immediate recovery to `200`, asserts `[RATE LIMITER] ... mode=fail-closed-503` logged without Redis password leakage.
4. **`AUD71-06` Redis Server `TIME` Clock Synchronization:** Verifies `SLIDING_WINDOW_LUA_SCRIPT` uses `redis.call('TIME')`, `parseRedisTimeResponse()` validation, and window parity across two independent `RedisRateLimiter` clients under simulated +/-10-minute `Date.now()` clock skew with zero extra round trips.
5. **`AUD71-02` (`LOC-01`) Multi-Certificate PEM CA Bundle Validation:** Validates multi-cert `SUPABASE_DB_CA_PATH` / `REDIS_TLS_CA_CERT` bundles, rejects bundles where cert #1 is valid and cert #2 is corrupt, and rejects trailing unclosed `-----BEGIN CERTIFICATE-----` blocks.
6. **`AUD71-04` Unified Shutdown Budget & Stalled Resource Reporting:** Verifies `resolveShutdownBudget()` clamping + `[CONFIG WARNING]` above `9500ms`, simultaneous HTTP + Redis + DB stalls completing under one unified deadline without serial stacking, and truthful `dbClosed=false`, `walCheckpointed=false`, `timedOut=true` logging.
7. **`AUD71-05` Explicit `env` & `nowMs` Dependency Injection:** Confirms injected `env` and `nowMs` isolate `getRetentionDays`, `computeIpHashCandidates`, `SqliteDatabaseRuntime`, `purgeExpiredRecords`, `PostgresPortalRepository` (`DOCTOR_PAYMENT_WRITE_ENABLED`), `PostgresBookingRepository`, and `PostgresDatabaseRuntime` from `process.env` mutations.
8. **`AUD71-07` Canonical `PUBLIC_APP_URL` Consistency:** Confirms build without `PUBLIC_APP_URL` preserves `__PUBLIC_APP_URL__` placeholders, build with `PUBLIC_APP_URL` embeds `<meta name="kdc-build-public-app-url">`, matching runtime URL passes, mismatched runtime URL fails loudly, and malformed build URLs fail loudly.
9. **Live PG `18.4` (`kdc_app`) + Redis ACL Parity:** Initializes `PostgresDatabaseRuntime` with injected `env` against TLS-verified `kdc_test_db` on `127.0.0.1:55433`, executes `verifyConnectivity()` Redis ACL probe, `isRateLimited()`, and `checkHealth()`.

### 2.2 Updated Existing Regression Harnesses
- [`tests/securityRemediation.test.ts`](../tests/securityRemediation.test.ts): Updated `startInMemoryResp2RedisServer` for `TIME`, `DEL`, and `SLIDING_WINDOW_LUA_SCRIPT` arg layout; updated `DEF-03` unit expectations to verify default fail-closed `RateLimiterServiceUnavailableError` alongside explicit non-prod `failClosed=false` fallback; fixed `DEF-02` `env` injection to include `BOOKINGS_DB_PATH: dbPath`; added `DEPLOYMENT_TOPOLOGY: 'single-instance'` to single-process spawn fixture.
- [`tests/stage7Remediation.test.ts`](../tests/stage7Remediation.test.ts): Added `TIME`, `DEL`, and full sliding-window sorted-set handling to `startMockResp2Redis`; added explicit assertion that `RATE_LIMIT_ALLOW_MEMORY=true` alone fails in production without `DEPLOYMENT_TOPOLOGY=single-instance`.
- Single-process `server.ts` spawn fixtures updated with `DEPLOYMENT_TOPOLOGY: 'single-instance'` in [`tests/deskAuth.test.ts`](../tests/deskAuth.test.ts), [`tests/portalPayments.test.ts`](../tests/portalPayments.test.ts), [`tests/runtimeIntegration.test.ts`](../tests/runtimeIntegration.test.ts), [`tests/securityLogging.test.ts`](../tests/securityLogging.test.ts), [`tests/sqliteToPostgresMigration.test.ts`](../tests/sqliteToPostgresMigration.test.ts), and [`tests/stage8Phase0.test.ts`](../tests/stage8Phase0.test.ts).
