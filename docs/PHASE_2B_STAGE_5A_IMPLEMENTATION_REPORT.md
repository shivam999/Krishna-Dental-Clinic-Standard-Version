# Phase 2B — Pre-Stage 5 Verification & Stage 5A Implementation Report

**Status:** Complete through **Stage 5A (Database Provider Factory)** — stopped before **Stage 5B** per authorization boundaries.  
**Active Application Runtime:** `server.ts`, `server/bookingsDb.ts`, `server/portalDb.ts`, and `src/*` remain unmodified on SQLite until Stage 5B/5C wiring.

---

## 1. Before Stage 5 — Root Cause Investigations & Live PostgreSQL Verification

### 1.1 `tests/deskAuth.test.ts` Timeout Investigation & Fix
- **Root Cause Determination:** Measured `server.ts` startup directly under both modes without modifying application code:
  - In `NODE_ENV=development` (required by Test 1 to verify localhost HTTP cookies omit the `Secure` attribute), `server.ts` dynamically imports and initializes Vite 8 dev middleware (`createViteServer`). Cold initialization on Windows measured up to **`18,412 ms`** standalone (and `~8.7s–12.5s` under parallel test load), exceeding `tests/deskAuth.test.ts`'s fixed `40 × 200 ms` (`8,000 ms`) loop.
  - In `NODE_ENV=production` (Test 2, serving prebuilt `dist/`), startup + full auth assertions completed in **`1,606 ms`–`2,030 ms`**.
  - **Conclusion:** Caused strictly by **Vite dev middleware cold initialization latency** vs. a hardcoded 8s test poll limit, NOT an application readiness or authentication bug.
- **Readiness-Based Strategy Implemented ([`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts)):**
  - Preserved all authentication tests, cookie assertions, and `NODE_ENV=development` / `NODE_ENV=production` runs untouched.
  - `startTestServer` now captures both `stdout` and `stderr`, triggers immediately on early child exit with full diagnostics, reacts to the `'Krishna Dental Clinic server listening on'` readiness banner, applies a `2000 ms` per-probe HTTP timeout, requires both `GET /healthz` (`200`, `{ ok: true }`) and `GET /api/desk/auth-status` (`200`) within mode-aware deadlines (`45,000 ms` dev / `20,000 ms` prod), and enforces `SIGKILL` fallback in `stopServer` on Windows process restarts.

### 1.2 Live PostgreSQL 18.4 Environment & Real-Database Findings
- **Isolated Test Cluster:** Provisioned a separate PostgreSQL 18.4 scratch cluster at `%LOCALAPPDATA%\Temp\kdc-pg18-stage5` listening on `127.0.0.1:55433` and `[::1]:55433` with a freshly signed Root CA (`test-root.crt`) and TLS server certificate (`DNS:localhost, IP:127.0.0.1, IP:::1`). The existing Windows `postgresql-x64-18` service on port `5432` was left untouched.
- **Migrations Executed Twice:** Created `anon` and `authenticated` roles, applied `0001_initial_schema.sql`, `0002_rls_and_role.sql`, and `0003_portals_and_payments.sql` **twice** cleanly without error, and activated `kdc_app` with an ephemeral out-of-band test credential.
- **Live PostgreSQL Findings & Bugs Fixed:**
  1. **Transaction-Bound Repository Context Bug Fixed:** Live rollback testing showed that calling `tx.bookings.createAppointmentWithQuotas(...)` or `tx.bookings.cancelAppointmentBySlipCode(...)` inside `runtime.withTransaction(...)` had previously opened an independent pooled transaction because `tx.bookings` was not bound to `tx` and `createAppointmentWithQuotas` lacked `tx?: TransactionContext`. Fixed across [`BookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/BookingRepository.ts), [`SqliteBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteBookingRepository.ts), [`PostgresTransactionContext.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresTransactionContext.ts), [`PostgresDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts), [`PostgresBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresBookingRepository.ts), and [`PostgresPortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts), using `SAVEPOINT kdc_booking_atomic_sp` when `createAppointmentWithQuotas` runs inside an outer transaction.
  2. **`syncConfiguredPortalAccounts` `NOT NULL` Guard Fixed:** Real PostgreSQL rejected `permissions_json = NULL` (`23502`) when `ConfiguredPortalAccountSeed.permissions` was omitted; updated [`PostgresPortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts#L336) to default via `defaultPermissionsForRole(seed.role)`.
- **Verified Live PostgreSQL Behaviors ([`tests/postgresAdapter.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/postgresAdapter.test.ts) & [`tests/pgFoundation.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts)):**
  - Strict TLS SAN validation (`127.0.0.1` + `localhost`), mismatched CA rejection, and unnamed-query enforcement.
  - RLS active across all 9 tables, `kdc_app` `NOBYPASSRLS`, zero `anon`/`authenticated`/`PUBLIC` privileges, and SQLSTATE `42501` denial on `DELETE FROM public.payments`, `UPDATE/DELETE public.payment_audit_log`, `UPDATE/DELETE public.desk_config`, and DDL.
  - Transaction commit/rollback across `appointments` + `ip_daily_bookings` and nested transaction rejection (`DatabaseTransactionError`).
  - Concurrent `Promise.all` slot collision (1 wins `'created'`, 1 fails `SlotConflictError`) and concurrent same-IP daily quota enforcement via `pg_advisory_xact_lock` (1 `'created'`, 1 `'ip_limit_reached'`).
  - Full portal & payment ledger flow: clinical note upsert/read, partial Cash payment, `idempotency_key` duplicate rejection (`DuplicatePaymentError`), UPI correction, partial refund, over-refund rejection (`PaymentValidationError`), full refund, 4-entry audit trail (`created`, `corrected`, `refunded`), billing snapshot totals, and `ON DELETE RESTRICT` (`AppointmentInUseError`).

---

## 2. Stage 5A — Database Provider Factory

Implemented [`server/db/createDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/createDatabaseRuntime.ts) (re-exported via [`server/db/index.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/index.ts)):

- **`resolveDatabaseProvider(env)`:**
  - Returns `'sqlite'` when `DATABASE_PROVIDER` is unset, empty, or `'sqlite'` (case-insensitive) — even if `DATABASE_URL` happens to exist in `.env`.
  - Returns `'postgres'` ONLY when `DATABASE_PROVIDER=postgres`.
  - Throws `DatabaseConfigurationError` on any unrecognized provider (`mysql`, `pg`, `postgresql`, `auto`, etc.) without fallback.
- **`validateDatabaseEnvironment(provider, env, postgresOptions)`:**
  - Validates `BOOKING_RETENTION_DAYS` (`7`–`3650`) and `BOOKINGS_DB_PATH` sanity on SQLite.
  - On `'postgres'`, synchronously validates `DATABASE_URL` and strict PEM Root CA (`SUPABASE_DB_CA_CERT` or `PGSSLROOTCERT`) via `parsePgConnectionConfigFromEnv` (mapping failures to `DatabaseConfigurationError`), plus `PG_POOL_MAX`, `PG_CONNECTION_TIMEOUT_MS`, `PG_IDLE_TIMEOUT_MS`, `PG_QUERY_TIMEOUT_MS`, boolean flags `PG_ENFORCE_LEAST_PRIVILEGE` / `PG_VERIFY_PORTAL_TABLES` (default `true`), and `PG_EXPECTED_ROLE` identifier format.
  - Never falls back from `'postgres'` to `'sqlite'`.
- **`createDatabaseRuntime(options?)` & `initializeDatabaseRuntime(options?)`:**
  - Preserves the `DatabaseRuntime` interface cleanly across providers.
  - `initializeDatabaseRuntime` asynchronously runs `await runtime.init()` and closes/cleans up any partially created pool on startup error before rethrowing.
  - Hardened [`PostgresDatabaseRuntime`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts) `init()` and `close()` with serialized in-flight promise guards so repeated or concurrent calls are idempotent and safe.

---

## 3. Modified & Created Files Inventory

- [`server/db/createDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/createDatabaseRuntime.ts) *(new)* — Provider resolver, strict env validation, runtime factory, and safe async initializer.
- [`server/db/index.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/index.ts) — Re-exports Stage 5A factory APIs and types.
- [`server/db/interfaces/BookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/BookingRepository.ts) — Added optional `tx?: TransactionContext` to `createAppointmentWithQuotas`.
- [`server/db/sqlite/SqliteBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteBookingRepository.ts) — Added `tx?: TransactionContext` validation via `assertActiveSqliteTx(tx)` on `createAppointmentWithQuotas`.
- [`server/db/postgres/PostgresTransactionContext.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresTransactionContext.ts) — Bound `tx.bookings` and `tx.portals` to the active `TransactionContext`.
- [`server/db/postgres/PostgresBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresBookingRepository.ts) — Added `boundTx` enforcement, `SAVEPOINT kdc_booking_atomic_sp` inside outer transactions, and `runWithPgExecutor` on `createAppointmentWithQuotas` / `cancelAppointmentBySlipCode`.
- [`server/db/postgres/PostgresPortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts) — Added `boundTx` enforcement and defaulted omitted `seed.permissions` via `defaultPermissionsForRole(seed.role)`.
- [`server/db/postgres/PostgresDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts) — Constructed transaction-bound `PostgresBookingRepository` / `PostgresPortalRepository` inside `withTransaction` and serialized `init()` / `close()`.
- [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts) — Readiness-based startup polling (`stdout` + `/healthz` + `/api/desk/auth-status`) accommodating Vite dev cold start without weakening auth assertions.
- [`tests/postgresAdapter.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/postgresAdapter.test.ts) — Upgraded live PostgreSQL Stage 4 integration suite covering real RLS, privilege denials, rollback, concurrent slot & IP quota races, clinical notes, payments, refunds, and audit trail.
- [`tests/databaseFactory.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/databaseFactory.test.ts) *(new)* — Unit, cleanup-on-failure, idempotency, and live PostgreSQL Stage 5A factory tests.

---

## 4. Verification Commands & Actual Results

Executed after all code, factory, and test edits:

1. **`npm run lint` (`tsc --noEmit`):** Passed (exit code `0`).
2. **`npm run build` (`cross-env NODE_ENV=production vite build`):** Passed in `13.16s` (`1949` modules transformed, exit code `0`).
3. **Default regression run (`npx tsx --test tests/*.test.ts`, without `TEST_DATABASE_URL`):**
   - **Result:** `34` tests — **`31` passed**, **`0` failed**, **`3` skipped** (exit code `0`, `11.38s`).
   - **Skipped (`3`):** `Live PostgreSQL Stage 3-5` (`tests/pgFoundation.test.ts`), `Live PostgreSQL Stage 4` (`tests/postgresAdapter.test.ts`), and `Live PostgreSQL Stage 5A` (`tests/databaseFactory.test.ts`) because `TEST_DATABASE_URL` was not set in the default shell.
   - Notably, `tests/deskAuth.test.ts` passed (`8743.51ms` dev + `1605.93ms` prod).
4. **Full live PostgreSQL regression run (`TEST_DATABASE_URL` + `SUPABASE_DB_CA_CERT` set against isolated PG 18.4 on `127.0.0.1:55433`, all 8 test files):**
   - **Result:** `34` tests — **`34` passed**, **`0` failed**, **`0` skipped** (exit code `0`, `18.02s`).

---

## 5. Stop Point & Next Step (Stage 5B)

Stage 5A and all **Before Stage 5** conditions (1–6) are verified and complete. Execution stops here before Stage 5B pending your approval to convert service-layer/repository consumers and `server.ts` routes to asynchronous `DatabaseRuntime` calls.
