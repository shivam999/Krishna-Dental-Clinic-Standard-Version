# Krishna Dental Clinic — Phase 2B Stage 5B Implementation Report
## Runtime Integration and End-to-End Verification

---

## 1. Executive Summary

Stage 5B completes the integration of the asynchronous `DatabaseRuntime` and provider factory (`createDatabaseRuntime.ts` / `initializeDatabaseRuntime()`) into `server.ts` across all Express routes, authentication middleware, background retention maintenance, health readiness checks, and shutdown cleanup paths.

All 10 Stage 5B objectives were implemented and verified against both SQLite (default backward-compatible provider) and an isolated live PostgreSQL 18.4 scratch cluster (`127.0.0.1:55433`, least-privilege `kdc_app` role with `NOBYPASSRLS`, strict TLS CA verification):

- **TypeScript check (`npm run lint`)**: **0 errors**.
- **Production bundle (`npm run build`)**: **Succeeded** (`✓ 1949 modules transformed`, `11.04s`).
- **Default test run (`npx tsx --test tests/*.test.ts`, no `TEST_DATABASE_URL`)**: **33 passed, 0 failed, 5 skipped** (the 5 live PostgreSQL tests explicitly skip when `TEST_DATABASE_URL` is unset).
- **Full live PostgreSQL test run (`run-pg-live.mjs` across all 9 test files on `127.0.0.1:55433`)**: **38 passed, 0 failed, 0 skipped**.
- **SQLite data preservation & Windows PG service isolation**: Untouched; Windows service on port `5432` was not modified.

---

## 2. Architecture & Modified Files

### Modified / Created Files

| File | Action | Purpose |
| :--- | :--- | :--- |
| [server/db/portalSeedConfig.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/portalSeedConfig.ts) | Created | Provider-agnostic builders (`buildConfiguredPortalAccountSeeds`, `isPortalRoleEnvConfigured`, `defaultPortalPermissionsForRole`) for env-configured Staff & Doctor portal accounts. |
| [server/db/index.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/index.ts) | Modified | Re-exported portal seed helpers plus `verifyScryptPasscodeHash`, `hashPasswordScrypt`, and `getRetentionDays` so `server.ts` depends solely on `server/db/index.ts`. |
| [server/pgConnection.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts) | Modified | Fixed startup retry timer bug in `defaultDelay()` by removing `t.unref()` so awaited startup retries keep the Node event loop alive until retries complete and fail with exit code `1` on persistent connection/TLS failures. |
| [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) | Modified | Replaced all direct synchronous `./server/bookingsDb.ts` and `./server/portalDb.ts` imports with `initializeDatabaseRuntime()` and injected async `DatabaseRuntime` (`runtime.bookings`, `runtime.portals`, `runtime.checkHealth`, `runtime.purgeExpiredRecords`, `runtime.close`) across every route, middleware, health probe, retention timer, and graceful shutdown/startup-failure cleanup path; exported `startServer()` guarded by CLI entrypoint detection. |
| [tests/runtimeIntegration.test.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/runtimeIntegration.test.ts) | Created | Stage 5B integration suite verifying transaction propagation/rollback/nested tx rejection, `DATABASE_PROVIDER` default & invalid/missing config fail-loud checks, live PostgreSQL untrusted CA rejection, full live HTTP E2E workflows over `kdc_app`, and deterministic `SIGTERM` shutdown cleanup. |
| [docs/PHASE_2B_STAGE_5B_IMPLEMENTATION_REPORT.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_2B_STAGE_5B_IMPLEMENTATION_REPORT.md) | Created | Stage 5B verification & readiness report. |

### Consumer Verification (`bookingsDb.ts` & `portalDb.ts`)

- Searched runtime entrypoints (`server.ts`, `server/pgConnection.ts`, `server/pgSchemaVerify.ts`, `server/securityLogging.ts`): **0 direct imports** from `server/bookingsDb.ts` or `server/portalDb.ts` remain outside `server/db/sqlite/`.
- Every HTTP endpoint and auth guard now consumes the active `DatabaseRuntime` selected by `initializeDatabaseRuntime()`:
  - Unset or empty `DATABASE_PROVIDER` -> defaults strictly to `sqlite` (`SqliteDatabaseRuntime`).
  - `DATABASE_PROVIDER=sqlite` -> `SqliteDatabaseRuntime`.
  - `DATABASE_PROVIDER=postgres` -> `PostgresDatabaseRuntime` (validates `DATABASE_URL` + `SUPABASE_DB_CA_CERT` synchronously and never falls back to SQLite).
  - Unsupported values (e.g., `mysql`) -> throws `DatabaseConfigurationError` before `app.listen()`.

### Key Fixes Discovered During Stage 5B Verification

1. **Bug Fix — `initPgPoolWithRetry` Silent Exit-0 on TLS / Connect Retry (`SIG-07` edge case):**
   - `defaultDelay()` in [server/pgConnection.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L529-L534) previously called `t.unref()` on its retry sleep `setTimeout`.
   - When `server.ts` attempted startup with an untrusted `SUPABASE_DB_CA_CERT`, the initial TLS handshake failed immediately, closed its socket, and entered `await delayFn(...)`. With zero active sockets and an `.unref()`'d timer, Node.js drained the event loop prematurely and exited with code **`0`** instead of retrying and failing with exit code **`1`**.
   - **Resolution:** Removed `t.unref()` from `defaultDelay()`. Subsequent verification confirmed `server.ts` rejects untrusted CA certificates cleanly and exits with code **`1`** without SQLite fallback or credential leakage.
2. **Atomic Booking Quotas & Linked-Appointment Delete Protection in `server.ts`:**
   - Updated `POST /api/appointments` in [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) to call `runtime.bookings.createAppointmentWithQuotas(...)` atomically within a transaction rather than chaining separate non-atomic quota reads, inserts, and IP increments.
   - Updated `DELETE /api/desk/appointments/:id` to handle `AppointmentInUseError` explicitly (`HTTP 409`) in addition to SQLite constraint error messages, ensuring cross-database parity when linked clinical or payment rows block deletion.
3. **Env-Configured Portal Accounts on PostgreSQL:**
   - Wired `runtime.portals.syncConfiguredPortalAccounts(buildConfiguredPortalAccountSeeds())` after `initializeDatabaseRuntime()` so `STAFF_PORTAL_*` and `DOCTOR_PORTAL_*` credentials synchronize cleanly into both SQLite and PostgreSQL at startup.

---

## 3. Test Results & Execution Logs

### 3.1 Lint & Production Build (`npm run lint && npm run build`)

- `tsc --noEmit`: passed cleanly (exit code `0`).
- `vite build`: passed cleanly (`✓ 1949 modules transformed`, `✓ built in 11.04s`, exit code `0`).

### 3.2 Default Local Suite (`npx tsx --test tests/*.test.ts`, no `TEST_DATABASE_URL`)

- **Command:** `npm run lint ; npm run build ; npx tsx --test tests/*.test.ts`
- **Summary:**
  - `tests 38`
  - `pass 33`
  - `fail 0`
  - `skipped 5` (`TEST_DATABASE_URL is not configured in this environment` across `databaseFactory.test.ts`, `pgFoundation.test.ts`, `postgresAdapter.test.ts`, and `runtimeIntegration.test.ts`)
  - `duration_ms 14311.40`

### 3.3 Full Live PostgreSQL Suite (`127.0.0.1:55433`, `kdc_app`, Strict TLS)

- **Setup:** Scratch PG18.4 cluster started on `127.0.0.1:55433`; migrations `0001_initial_schema.sql`, `0002_rls_and_role.sql`, and `0003_portals_and_payments.sql` applied twice idempotently; test runner executed with `TEST_DATABASE_URL` pointing to `kdc_app` (`NOBYPASSRLS`) and `SUPABASE_DB_CA_CERT` set to scratch root CA PEM; PG18 stopped cleanly afterward.
- **Test files executed (all 9 files):**
  1. `tests/databaseFactory.test.ts` — 5/5 passed
  2. `tests/dbContracts.test.ts` — 5/5 passed
  3. `tests/deskAuth.test.ts` — 2/2 passed
  4. `tests/pgFoundation.test.ts` — 8/8 passed
  5. `tests/portalPayments.test.ts` — 4/4 passed
  6. `tests/postgresAdapter.test.ts` — 5/5 passed (including live RLS, advisory locks, payment ledger & audit immutability)
  7. `tests/runtimeIntegration.test.ts` — 4/4 passed (including live `server.ts` untrusted CA rejection, full live HTTP E2E over `kdc_app`, and deterministic `SIGTERM` shutdown exit `0` + `[SHUTDOWN] Complete`)
  8. `tests/securityLogging.test.ts` — 3/3 passed (including redacted logs & startup cleanup assertion)
  9. `tests/sqliteAdapter.test.ts` — 2/2 passed
- **Summary:**
  - `tests 38`
  - `pass 38`
  - `fail 0`
  - `cancelled 0`
  - `skipped 0`
  - `duration_ms 34273.07`

---

## 4. Identified Security Gaps

1. **Top-Level Startup Catch Logging (`server.ts`):**
   - `startServer().catch((err) => { console.error('Failed to start server:', err); })` prints the thrown error object directly. While `PostgresDatabaseRuntime.init()` maps PostgreSQL failures through `postgresErrorMapper` (which strips credentials and certificate strings, verified by test assertions), adding an explicit redacting serializer around `startServer().catch(...)` provides defense-in-depth if any future startup hook throws an unexpected raw driver object.
2. **Stale Environment Portal Accounts on Credential Removal:**
   - When `STAFF_PORTAL_*` or `DOCTOR_PORTAL_*` env vars are removed after previously seeding `acct-env-staff` or `acct-env-doctor`, `syncConfiguredPortalAccounts([])` currently leaves previously seeded database rows `active = TRUE`. Production deployments (`NODE_ENV=production`) remain fail-closed (`getPortalRoleSetupMode` returns `'locked'`), but non-production databases retain the old active env row unless manually deactivated or wiped.
3. **Per-Process In-Memory Request Rate Limiter:**
   - HTTP burst rate limiting (`rateBuckets` in `server.ts`) uses an in-process `Map`, whereas durable daily IP quotas, phone active-booking limits, and slot uniqueness locks live inside PostgreSQL (`createAppointmentWithQuotas`). Under multi-instance horizontal scaling, per-instance burst rate limits will apply per replica rather than globally unless backed by a shared store.

---

## 5. Remaining Production-Readiness Risks

1. **Managed PostgreSQL / Supavisor Production Cutover Verification Pending:**
   - Stage 5B verified against local PostgreSQL 18.4 with strict CA verification and `kdc_app` privileges. Live connectivity, latency, and CA verification against the production managed database endpoint (e.g. Supabase Supavisor Transaction Mode `:6543`) remain to be validated during Stage 6 cutover using production secrets outside source control.
2. **Legacy SQLite Data Migration & Parity Reconciliation Pending:**
   - No production data cutover was executed in Stage 5B. Existing production SQLite appointments, portal accounts, clinical notes, payments, and audit history must be migrated/reconciled before flipping `DATABASE_PROVIDER=postgres` in production.
3. **Graceful Shutdown Pool Drain vs. Slow Queries:**
   - `shutdownGracefully()` waits up to `8000ms` (`SHUTDOWN_DRAIN_TIMEOUT_MS`) for HTTP sockets and `3000ms` (default `drainTimeoutMs` in `PostgresDatabaseRuntime.close()`) for pool connections. Any query exceeding `PG_QUERY_TIMEOUT_MS` (default `5000ms`) during shutdown could cause `runtime.close()` to report `timedOut=true`; operators should keep `PG_QUERY_TIMEOUT_MS` aligned below the process stop grace period.
4. **Multi-Replica Retention Timer Duplication:**
   - If deployed with multiple Node replicas pointing at one PostgreSQL instance, each replica runs `retentionTimer` every 6 hours. Although `purgeExpiredRecords()` is SQL-safe and idempotent, consolidating retention onto a scheduled database job or advisory-locked worker is recommended before horizontal scaling.
