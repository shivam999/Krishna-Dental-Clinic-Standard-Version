# Krishna Dental Clinic — Stage 7: Local Remediation Report (`STG-AUD-01` – `STG-AUD-07`)

> **Stage 7.2 Addendum Notice:** Independent Stage 7.1 code review (`STAGE_7_1_FINAL_CODE_REVIEW.md`) identified follow-up items `AUD71-01` through `AUD71-07`, which have now been remediated and superseded in [STAGE_7_2_REMEDIATION_REPORT.md](./STAGE_7_2_REMEDIATION_REPORT.md) (`RATE_LIMIT_FAIL_CLOSED=true` returning HTTP `503 RATE_LIMIT_UNAVAILABLE`, `DEPLOYMENT_TOPOLOGY=single-instance` attestation, startup Redis `PING`+ACL capability probe, Redis server-side `TIME`, full multi-PEM validation in `pgConnection.ts`, unified `<=9500ms` shutdown deadline, `env` injection consistency, and `PUBLIC_APP_URL` build/runtime consistency verification).
> [!NOTE]
> **Execution Scope & Hard Restrictions Honored (Original Stage 7 Remediation Pass):**

---

## 1. Executive Summary

All seven audit findings from the Stage 7 readiness audit (`STG-AUD-01` through `STG-AUD-07`) have been implemented, hardened, and verified locally across both default SQLite mode and full live PostgreSQL 18.4 (`kdc_app` least-privilege runtime + isolated migration target).

| Audit ID | Remediation Summary | Primary Files Updated |
| :--- | :--- | :--- |
| **STG-AUD-01** | Coordinated startup purge via `RetentionScheduler`; disabled startup & scheduled purging across SQLite and PostgreSQL when `RETENTION_ENABLED=false` (including `'0'`, `'no'`, `'off'`). | [database.types.ts](../server/db/types/database.types.ts), [DatabaseRuntime.ts](../server/db/interfaces/DatabaseRuntime.ts), [createDatabaseRuntime.ts](../server/db/createDatabaseRuntime.ts), [bookingsDb.ts](../server/bookingsDb.ts), [SqliteDatabaseRuntime.ts](../server/db/sqlite/SqliteDatabaseRuntime.ts), [PostgresDatabaseRuntime.ts](../server/db/postgres/PostgresDatabaseRuntime.ts), [retentionScheduler.ts](../server/retentionScheduler.ts), [server.ts](../server.ts) |
| **STG-AUD-02** | `server.ts` passes `{ initOptions: { runStartupPurge: false } }` to `initializeDatabaseRuntime()` and executes the initial retention sweep exclusively through `RetentionScheduler.runOnce()`, sharing the 5.1h Redis cooldown across rolling restarts while retaining PostgreSQL `pg_try_advisory_xact_lock(4, 194827361)` concurrency protection. | [server.ts](../server.ts), [PostgresDatabaseRuntime.ts](../server/db/postgres/PostgresDatabaseRuntime.ts), [retentionScheduler.ts](../server/retentionScheduler.ts) |
| **STG-AUD-03** | Updated `closeBookingsDb()` to inspect the complete `{ busy, log, checkpointed }` tuple returned by `PRAGMA wal_checkpoint(TRUNCATE)` plus remaining `-wal` bytes on disk; never reports `walCheckpointed=true` unless `busy === 0`, frame counts match cleanly, and `-wal` is verified absent/0-byte (emits `[SHUTDOWN WARNING]` otherwise). | [bookingsDb.ts](../server/bookingsDb.ts), [server.ts](../server.ts) |
| **STG-AUD-04** | Added `REDIS_TLS_CA_PATH` + `REDIS_TLS_CA_CERT` `crypto.X509Certificate` validation, strict `tls.connect` CA & RFC 6125 `checkServerIdentity` verification, per-command leased connection pooling (`RespRedisClient` with `REDIS_POOL_MAX`, isolating timed-out/broken sockets), startup `PING` connectivity check when `NODE_ENV=production`, and explicit rejection/documentation for unsupported Redis Cluster (`-MOVED`/`-ASK`) and Sentinel topologies. | [rateLimiter.ts](../server/rateLimiter.ts), [server.ts](../server.ts) |
| **STG-AUD-05** | Enforced fail-closed Redis policy in `NODE_ENV=production`: booting without `REDIS_URL` now throws loudly unless `RATE_LIMIT_ALLOW_MEMORY=true` is explicitly opted in for approved single-instance SQLite deployments. Preserved existing rate-limit thresholds (`12`/15m auth, `20`/10m booking). | [rateLimiter.ts](../server/rateLimiter.ts), existing production spawn harnesses in `tests/` |
| **STG-AUD-06** | Audited `.env.example` against all `process.env.*` keys across `server.ts` and `server/`, updated all PostgreSQL/Supavisor, Redis TLS, IP-hash, shutdown, and retention templates, and updated SQLite-centric sections of `PRODUCTION_DEPLOYMENT_RUNBOOK.md` and `RENDER_DEPLOYMENT_RUNBOOK.md`. | [.env.example](../.env.example), [PRODUCTION_DEPLOYMENT_RUNBOOK.md](./PRODUCTION_DEPLOYMENT_RUNBOOK.md), [RENDER_DEPLOYMENT_RUNBOOK.md](./RENDER_DEPLOYMENT_RUNBOOK.md) |
| **STG-AUD-07** | Validated Supavisor `:6543` transaction-mode compatibility (zero session `SET`, zero `TEMP TABLE`, zero session advisory locks, zero `PREPARE`/`LISTEN`, strict `wrapPgPool` unnamed query enforcement), separated `MIGRATION_DATABASE_URL` client query timeout default (`30000ms`) from runtime `DATABASE_URL` (`5000ms`), documented schema+migration ordering prior to `server.ts` portal seeding, and aligned `SIGTERM` defaults (`SHUTDOWN_DRAIN_TIMEOUT_MS=6500` + `PG_SHUTDOWN_DRAIN_MS=2500` = `9000ms` `< 10s` container `SIGKILL`). | [migrateSqliteToPostgres.ts](../server/migration/migrateSqliteToPostgres.ts), [server.ts](../server.ts), [pgConnection.ts](../server/pgConnection.ts), [0002_rls_and_role.sql](../supabase/migrations/0002_rls_and_role.sql) |

---

## 2. Phase-by-Phase Details

### Phase 1 — Retention Correctness (`STG-AUD-01`, `STG-AUD-02`)
- **Explicit Init Control:** `DatabaseRuntimeInitOptions` (`runStartupPurge?: boolean`) flows cleanly through `initializeDatabaseRuntime()` into both `SqliteDatabaseRuntime.init()` and `PostgresDatabaseRuntime.init()`. Direct `runtime.init()` callers still default to `isRetentionEnabledFromEnv()` (honoring `false`, `0`, `no`, `off`), while `server.ts` passes `runStartupPurge: false` so startup purging never bypasses `RetentionScheduler`.
- **Single Coordinated Policy:** `server.ts` executes `await retentionScheduler.runOnce()` once after `runtime.init()` and `syncConfiguredPortalAccounts()`. If `RETENTION_ENABLED=false`, startup and scheduled sweeps both return `{ status: 'disabled' }` with zero deletions. When enabled alongside Redis, rolling restarts inspect `${REDIS_KEY_PREFIX}retention:cooldown` (`5.1h`) and skip redundant purges cleanly (`skipped_cooldown`); if an initial coordinated sweep fails, `server.ts` logs `[RETENTION WARNING]` cleanly and relies on the background scheduler retry rather than aborting boot.
- **Database Concurrency Guard Preserved:** `PostgresDatabaseRuntime.purgeExpiredRecords()` continues wrapping sweeps inside `withPgTransaction()` with `pg_try_advisory_xact_lock(4, 194827361)` (`NOT EXISTS (SELECT 1 FROM payments ...)` preserved).

### Phase 2 — SQLite WAL Shutdown Correctness (`STG-AUD-03`)
- `closeBookingsDb()` (`server/bookingsDb.ts`) executes `instance.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get()` rather than `.exec(...)` and captures `busy`, `log`, and `checkpointed`, plus remaining `-wal` bytes on disk after `.close()`.
- `walCheckpointed=true` is reported **only** when `busy === 0`, checkpointed frames cover `log` frames cleanly, `.close()` succeeds, and `-wal` is verified `0` bytes (or absent). Otherwise `server.ts` emits `[SHUTDOWN WARNING] SQLite WAL truncation could not be verified (external reader or busy checkpoint).` along with `walBusy`, `walFrames`, `walCheckpointedFrames`, and `walRemainingBytes`.

### Phase 3 — Redis Security & Reliability (`STG-AUD-04`, `STG-AUD-05`)
- **Strict TLS Verification:** `loadAndValidateRedisCaPem()` supports both `REDIS_TLS_CA_PATH` and inline `REDIS_TLS_CA_CERT` (with `\n` unescaping), parses every PEM block through `crypto.X509Certificate`, enforces `rejectUnauthorized: true` + `tls.checkServerIdentity()`, and supplies SNI `servername` for hostname endpoints.
- **Leased Connection Pool:** `RespRedisClient` now leases an isolated socket per command (`REDIS_POOL_MAX`, clamped `1..32`, default `8`). If a command times out (`2000ms`) or receives malformed framing/Cluster redirect (`-MOVED` / `-ASK`), only that leased socket is destroyed (`destroy()`), preventing head-of-line cascade failures across concurrent callers on the replica.
- **Startup Connectivity & Production Fail-Closed Guard:** Stage 7 introduced startup `PING` and `RATE_LIMIT_ALLOW_MEMORY=true` opt-in; Stage 7.2 (`AUD71-01` & `AUD71-06`) subsequently upgraded this to atomic Redis ACL capability probing (`PING` + `EVAL`/`TIME`/sorted-set/`PEXPIRE` + `DEL`), mandatory `DEPLOYMENT_TOPOLOGY=single-instance` attestation for memory opt-in, Redis server-side `TIME`, and HTTP `503 RATE_LIMIT_UNAVAILABLE` fail-closed error handling during Redis runtime outages. Existing rate-limit thresholds (`12`/15m for Desk/Portal auth & setup, `20`/10m for booking creation) remain unchanged.
- **Unsupported Topologies Documented:** `.env.example` and Redis error messages explicitly document that Redis Cluster (`-MOVED`/`-ASK`) and Redis Sentinel are unsupported; managed standalone or single-endpoint proxy `rediss://.../0` URLs are required.

### Phase 4 — Supavisor `:6543`, Migration Timeouts, `.env.example` & `SIGTERM` Budgets (`STG-AUD-06`, `STG-AUD-07`)
- **Supavisor `:6543` Compatibility Check:** Audited `server/` (`server/pgConnection.ts`, `server/db/postgres/`, `server/pgSchemaVerify.ts`, `server/migration/`) and `supabase/migrations/`:
  - Zero non-`LOCAL` `SET`, zero `CREATE TEMP TABLE`, zero session-level `pg_advisory_lock`, zero `PREPARE` / `DEALLOCATE`, and zero `LISTEN` / `NOTIFY` usage.
  - `wrapPgPool()` / `wrapPgClient()` reject any query carrying a non-`undefined` `.name` (`NamedPreparedStatementForbiddenError`), keeping Supavisor Transaction Mode `:6543` protocol-safe.
- **Timeout & Seed Ordering Separation:** `parseMigrationPgConfig()` (`server/migration/migrateSqliteToPostgres.ts`) reads `MIGRATION_DATABASE_URL` strictly without fallback to `DATABASE_URL` and defaults `PG_QUERY_TIMEOUT_MS` to `'30000'` (while runtime `DATABASE_URL` defaults to `5000ms` + `kdc_app` role defaults `statement_timeout='5000ms'`, `lock_timeout='3000ms'`, `idle_in_transaction_session_timeout='10000ms'`). Conflict diagnostics explicitly remind operators to complete schema + Stage 6 migration before booting `server.ts` in `postgres` mode so `acct-env-*` seeding cannot collide with migrated `portal_accounts`.
- **Graceful Shutdown Budget:** `server.ts` defaults `SHUTDOWN_DRAIN_TIMEOUT_MS=6500` and `PG_SHUTDOWN_DRAIN_MS=2500` (`9000ms` total), fitting cleanly within common `10s` container `SIGTERM` $\rightarrow$ `SIGKILL` limits.

---

## 3. Automated Test & Build Verification (Observed Results)

All checks below ran cleanly after the final code/test edits:

1. **TypeScript Lint (`npm run lint` / `tsc --noEmit`):** **0 errors**.
2. **Production Bundle (`npm run build` / `vite build`):** **Passed** (`1949` modules transformed cleanly, `✓ built in 14.78s`).
3. **Default Test Suite (`npx tsx --test tests/*.test.ts` without live PG env):**
   - **58 tests total — 50 passed, 0 failed, 8 skipped** (`duration_ms 45831.5066`).
   - All 7 non-live tests in [stage7Remediation.test.ts](../tests/stage7Remediation.test.ts) passed (covering `RETENTION_ENABLED=false`, Redis rolling-restart cooldown & failure recovery, SQLite WAL clean/busy/damaged shutdown behavior, Redis TLS CA & RFC 6125 verification, connection-pool stall isolation, Cluster rejection, fail-closed `NODE_ENV=production` policy, startup `PING`, preserved rate-limit thresholds, and `parseMigrationPgConfig` `30000ms` timeout separation).
   - The 8 skipped tests are strictly the opt-in live PostgreSQL tests awaiting `TEST_DATABASE_URL` / `TEST_MIGRATION_*`.
4. **Full Live PostgreSQL 18.4 Suite (`127.0.0.1:55433` isolated scratch cluster):**
   - Executed sequentially (`--test-concurrency=1`) against two disposable TLS-enabled databases (`kdc_stage6_suite_pg` running runtime/app tests under least-privilege `kdc_app`, and `kdc_stage6_rehearsal` running the Stage 6 migration + `kdc_app` cutover check).
   - **58 tests total — 58 passed, 0 failed, 0 skipped** (`duration_ms 90242.7978`).
   - Verified least-privilege `kdc_app` role timeouts (`statement_timeout='5000ms'`, `lock_timeout='3000ms'`, `idle_in_transaction_session_timeout='10000ms'`), `RETENTION_ENABLED=false` row preservation, concurrent `purgeExpiredRecords()` advisory locking, strict TLS verification, and full HTTP E2E flows.
   - Scratch PostgreSQL cluster stopped cleanly and temp directories removed (`Get-NetTCPConnection -LocalPort 55433` empty; Windows `:5432` untouched).
5. **Workspace SQLite Preservation:**
   - `data/clinic-bookings.sqlite`: `147,456` bytes, SHA-256 `31A5BDE42D875D9F809E93CBBB6740DBEE7544997B4F112AEBEB5EAE8286F7A9`, `clinic-bookings.sqlite-wal` `0` bytes.

---

## 4. Remaining External Dependencies (Before Staging Cutover)

1. Provision staging **Supabase** project (`MIGRATION_DATABASE_URL` over `:5432` for `0001..0003` DDL + Stage 6 migration, `DATABASE_URL` for `kdc_app.<project_ref>` over Supavisor `:6543`, and `SUPABASE_DB_CA_PATH` / `SUPABASE_DB_CA_CERT`).
2. Provision staging **Managed TLS Redis** (`rediss://.../0`, standalone/single-endpoint proxy, plus `REDIS_TLS_CA_PATH` / `REDIS_TLS_CA_CERT` if private CA).
3. Export staging `PUBLIC_APP_URL` consistently at both `npm run build` and `npm start` time, calibrate `TRUST_PROXY` to the verified ingress CIDR/subnet, and execute the staging rehearsal & multi-replica validation matrix defined in [STAGE_7_STAGING_CUTOVER_READINESS.md](./STAGE_7_STAGING_CUTOVER_READINESS.md) and [STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md).
