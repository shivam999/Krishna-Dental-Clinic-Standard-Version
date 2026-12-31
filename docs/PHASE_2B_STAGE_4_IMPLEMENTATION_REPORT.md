# Phase 2B — Stage 4 Implementation Report: PostgreSQL Repository Adapter Implementation

**Status:** Complete — PostgreSQL repository adapters, extended 9-table/ledger privilege verification, SQLSTATE error mapping, and Stage 4 unit/mocked adapter tests are implemented and verified.  
**Active Runtime:** Unchanged on synchronous SQLite (`server.ts`, `server/bookingsDb.ts`, `server/portalDb.ts`, `server/db/sqlite/*`, `supabase/migrations/*`, and frontend components under `src/` were not modified).

---

## 1. Files Created & Modified

### Created Files (`server/db/postgres/` & `tests/`)

| File | Responsibility |
|---|---|
| [`server/db/postgres/postgresErrorMapper.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/postgresErrorMapper.ts) | Translates PostgreSQL SQLSTATE codes (`23505`, `23001`/`23503`, `42501`, `40001`/`40P01`/`55P03`/`57014`/`22P02`/`23502`/`23514`/`25P02`, `08*`, `57P*`, `53300`), socket failures, closed-pool errors, `PgConfigurationError`, `PgSchemaVerificationError`, and `NamedPreparedStatementForbiddenError` into typed Stage 2 `DatabaseError` subclasses without leaking connection strings or raw SQLSTATE details. |
| [`server/db/postgres/postgresCryptoHelpers.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/postgresCryptoHelpers.ts) | Pure `node:crypto` + `node:net` security helpers (`getRetentionDays`, `hashPasswordScrypt`, `verifyScryptPasscodeHash`, `normalizeClientIp`, `computeIpHashCandidates`, `validateNoSensitivePaymentSecrets`) with zero `node:sqlite` dependency, IPv4/IPv6 canonicalization, and `v2:` HMAC-SHA256 write + `v2`+legacy `v1` dual-read IP hashing. |
| [`server/db/postgres/PostgresTransactionContext.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresTransactionContext.ts) | Implements Stage 2 `TransactionContext` backed by a checked-out `PgClientLike` stored privately in a module-local `WeakMap<TransactionContext, PgClientLike>` (never leaked across repository contracts), handling `BEGIN`/`COMMIT`/`ROLLBACK` and `SIG-03` broken-socket destruction via `shouldDestroyPgClientOnError`. |
| [`server/db/postgres/PostgresBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresBookingRepository.ts) | Asynchronous 22-method `BookingRepository` implementation using unnamed parameterized queries (`$1..$n`), deterministic two-key `pg_advisory_xact_lock` ordering inside `createAppointmentWithQuotas`, and `toSafeEpochMillis` / `toIsoTimestampString` boundary normalization. |
| [`server/db/postgres/PostgresPortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts) | Asynchronous 21-method `PortalRepository` implementation enforcing parent `appointments` `FOR UPDATE` locking before child `payments` row locks, `SAVEPOINT kdc_pay_insert` receipt/idempotency retry, integer-paise arithmetic, UTC day bounds on payment queries, and append-only `payment_audit_log` writes. |
| [`server/db/postgres/PostgresDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts) | Implements `DatabaseRuntime` (`provider = 'postgres'`) and exports `createPostgresDatabaseRuntime()`, coordinating `initPgPoolWithRetry`, 9-table/ledger privilege verification, `purgeExpiredRecords`, `AsyncLocalStorage` nested-transaction rejection in `withTransaction`, `checkHealth`, and idempotent `close()`. |
| [`tests/postgresAdapter.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/postgresAdapter.test.ts) | Automated Stage 4 test suite covering 9-table/privilege checks, SQLSTATE/driver error mapping, IPv6/HMAC dual-read IP hashing, mocked runtime/repository invariants (lock ordering, savepoints, `BIGINT` precision guard, UTC date bounds, nested tx rejection, post-close unavailability), plus an optional `TEST_DATABASE_URL` live PostgreSQL integration suite. |

### Minimal Extensions to Existing Phase 2A Modules

- [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts): Added `REQUIRED_PORTAL_TABLES`, `REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES`, `REQUIRED_PORTAL_COLUMN_TYPES`, and `verifyPortalTables?: boolean` (defaults to `false` to keep existing Phase 2A 4-table tests in [`tests/pgFoundation.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts) unchanged). When `verifyPortalTables: true`, verifies all 9 tables, columns, RLS enabled flags, absence of `PUBLIC` grants, and financial ledger least-privilege restrictions (`kdc_app` lacks `DELETE` on `public.payments` and `UPDATE`/`DELETE` on `public.payment_audit_log`).
- [`server/pgConnection.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts): Forwarded `verifyPortalTables: options.verifyPortalTables` inside `initPgPoolWithRetry` (single-option pass-through).

---

## 2. Repository Methods & Verification Scope Implemented

### `PostgresBookingRepository` (22 methods)
- Availability & quotas: `getBookedSlotMinutesForDate`, `getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `checkBookingEligibility`, `incrementDailyIpBookingCount`, `hasActiveSlotConflict`.
- Appointments & slips: `createAppointmentRecord`, `createAppointmentWithQuotas`, `getAppointmentById`, `getAppointmentBySlipCode`, `resolveSlipCode`, `updateAppointmentDeliveryMetadata`, `cancelAppointmentBySlipCode`, `listAppointments`, `listAppointmentHistoryByPhone`, `updateAppointmentStatus`, `deleteAppointmentRecord`.
- Clinic Desk auth/sessions: `getStoredDeskPasscodeHash`, `claimDeskPasscodeHash`, `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`.

### `PostgresPortalRepository` (21 methods)
- Accounts & sessions: `syncConfiguredPortalAccounts`, `getPortalRoleSetupMode`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `getPortalAccountById`, `updatePortalAccountPermissions`, `createPortalSessionRecord`, `resolveActivePortalSession`, `revokePortalSessionRecord`.
- Clinical notes: `listClinicalRecordsForDate`, `getClinicalRecordByAppointmentId`, `upsertClinicalRecord`.
- Billing, payments, refunds & audit: `getAppointmentBillingSnapshot`, `createPaymentRecord`, `correctPaymentRecord`, `processPaymentRefund`, `listPaymentRecords`, `summarizePayments`, `getPaymentById`, `getPaymentAuditTrail`, `listPatientSummaries`.

### `PostgresDatabaseRuntime` (5 lifecycle methods + repositories)
- Exposes `provider = 'postgres'`, `bookings`, `portals`, and implements `init()`, `withTransaction(fn)`, `purgeExpiredRecords(nowMs?)`, `checkHealth(timeoutMs?)`, and `close(drainTimeoutMs?)`.

---

## 3. Concurrency, Locking & Financial Ledger Design

### Deterministic Advisory Lock Ordering (`createAppointmentWithQuotas`)
1. Always runs inside a PostgreSQL transaction (`BEGIN` via `runWithPgExecutor`), computing two deterministic `hashtext(...)` 32-bit lock keys:
   - Lock key namespace `1`: `pg_advisory_xact_lock(1, hashtext(ipWriteHash || ':' || istToday))` — serialized **strictly first**.
   - Lock key namespace `2`: `pg_advisory_xact_lock(2, hashtext(canonicalPhone))` — serialized **strictly second** (only when `canonicalPhone` is non-empty).
2. Evaluates daily IP quota across `ipHashes.readHashes` (`ip_daily_bookings`), evaluates active future bookings for `patientPhone`, inserts the appointment (`SlotConflictError` on `23505` / `idx_appointments_active_slot`), and increments `ip_daily_bookings` atomically within the same transaction.

### Parent-Before-Child Row Locking & Savepoint Recovery (`payments` & `payment_audit_log`)
- **`createPaymentRecord`:** Checks `idempotency_key` deduplication, acquires `SELECT id, patient_name, visit_date FROM public.appointments WHERE id = $1 FOR UPDATE` **strictly before** reading prior appointment `payments` rows (`ORDER BY created_at ASC FOR UPDATE`), computes integer-paise totals (`total_bill_paise`, `amount_paid_paise`, `outstanding_balance_paise`), and wraps `INSERT INTO public.payments` in `SAVEPOINT kdc_pay_insert` / `ROLLBACK TO SAVEPOINT kdc_pay_insert` so receipt-number collisions retry cleanly without aborting the outer PostgreSQL transaction while still allowing `idempotency_key` conflicts to map to `DuplicatePaymentError`.
- **`correctPaymentRecord` & `processPaymentRefund`:** Perform a non-locking lookup of `appointment_id` from `public.payments`, acquire parent `SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE` **strictly before** locking `public.payments` row(s) (`FOR UPDATE`), preserving consistent lock ordering and preventing parent/child deadlocks with concurrent payment creations or deletions.
- **Appointment Deletion Guard (`deleteAppointmentRecord`):** Deletes an appointment only when not referenced by payments (`ON DELETE RESTRICT` maps SQLSTATE `23001`/`23503` on `payments` cleanly to `AppointmentInUseError`). `purgeExpiredRecords()` explicitly skips payment-linked appointments via `AND NOT EXISTS (SELECT 1 FROM public.payments p WHERE p.appointment_id = a.id)`.

### Transaction Lifecycle & Supavisor Compatibility
- Every PostgreSQL query passes through `executePgQuery` using unnamed `$1..$n` parameterized statements (`name?: never`) for PostgreSQL / Supavisor Transaction Mode compatibility.
- `PostgresDatabaseRuntime.withTransaction` tracks active top-level transactions via `AsyncLocalStorage<boolean>` and rejects nested `withTransaction` calls immediately with `DatabaseTransactionError('Nested top-level transactions are not supported.')`.

---

## 4. Boundary Type Normalization & Error Mapping

- **Boundary Normalization:** Uses `toSafeEpochMillis` for `BIGINT` (`slip_expires_at`, `expires_at`) so valid node-postgres decimal strings parse cleanly while integers above `Number.MAX_SAFE_INTEGER` throw explicitly, and `toIsoTimestampString` for `TIMESTAMPTZ` columns. Date filters in `queryFilteredRawPayments` apply explicit half-open UTC timestamps (`>= YYYY-MM-DDT00:00:00.000Z` and `< (dateTo + 1 UTC day)T00:00:00.000Z`) matching SQLite semantics.
- **SQLSTATE & Driver Error Translation (`postgresErrorMapper.ts`):**

| PostgreSQL / Driver Condition | Mapped Stage 2 Error |
|---|---|
| `23505` with constraint `idx_appointments_active_slot` | `SlotConflictError` (`SLOT_CONFLICT`) |
| `23505` (other unique constraints) | `UniqueConstraintError` (`UNIQUE_CONSTRAINT`) |
| `23001` / `23503` referencing `payments` / `payment_audit_log` | `AppointmentInUseError` (`APPOINTMENT_IN_USE`) |
| `23001` / `23503` (other FK violations) | `DatabaseTransactionError` (`DB_TRANSACTION_ERROR`) |
| `42501` (`insufficient_privilege`) | `InsufficientPermissionsError` (`INSUFFICIENT_PERMISSIONS`) |
| `40001`, `40P01`, `55P03`, `57014`, `22P02`, `23502`, `23514`, `25P02`, `NamedPreparedStatementForbiddenError` | `DatabaseTransactionError` (`DB_TRANSACTION_ERROR`) |
| `08*` (`08000`–`08007`) or socket errors (`ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, etc.) | `DatabaseConnectionError` (`DB_CONNECTION_ERROR`) |
| `57P01`, `57P02`, `57P03`, `53300`, closed pool/client termination | `DatabaseUnavailableError` (`DB_UNAVAILABLE`) |
| `PgConfigurationError`, `PgSchemaVerificationError` | `DatabaseConfigurationError` (`DB_CONFIGURATION_ERROR`) |

---

## 5. Verification Commands Executed & Observed Results

Executed after all Stage 4 code and test edits:

1. **`npm run lint` (`tsc --noEmit`):**
   - **Result:** Passed (exit code `0`).
2. **`npm run build` (`cross-env NODE_ENV=production vite build`):**
   - **Result:** Passed in `37.09s` (`1949` modules transformed, exit code `0`).
3. **`npx tsx --test tests/postgresAdapter.test.ts` (isolated Stage 4 suite):**
   - **Result:** `5` tests — **`4` passed**, **`0` failed**, **`1` skipped**.
   - **Skipped:** `Live PostgreSQL Stage 4: PostgresDatabaseRuntime CRUD, advisory-locked quotas, FOR UPDATE payments/refunds & audit` (`# TEST_DATABASE_URL is not configured in this environment`).
4. **`npx tsx --test tests/*.test.ts` (full regression suite across all 7 test files):**
   - **Result:** `29` tests — **`26` passed**, **`1` failed**, **`2` skipped** (exit code `1`).
   - **Passed (`26`):**
     - `tests/dbContracts.test.ts`: `5/5` passed.
     - `tests/pgFoundation.test.ts`: `7/7` passed (`1` skipped — `Live PostgreSQL Stage 3-5` because `TEST_DATABASE_URL` is unset).
     - `tests/portalPayments.test.ts`: `4/4` passed.
     - `tests/postgresAdapter.test.ts`: `4/4` non-live tests passed (`1` skipped — `Live PostgreSQL Stage 4` because `TEST_DATABASE_URL` is unset).
     - `tests/securityLogging.test.ts`: `3/3` passed.
     - `tests/sqliteAdapter.test.ts`: `2/2` passed.
     - `tests/deskAuth.test.ts`: `1/2` passed (`Clinic Desk cookie attributes, CSRF protection & logout revocation in production` passed in `3066.48ms`).
   - **Failed (`1`, pre-existing dev-startup timeout in untouched `tests/deskAuth.test.ts`):**
     - `tests/deskAuth.test.ts:143` — `Clinic Desk cookie auth: login, refresh/restart persistence, invalid/expired sessions, logout & protected APIs` failed with `Error: Timed out waiting for server on port 3211`.
     - **Verified Root Cause:** Also reproduced standalone (`npx tsx --test tests/deskAuth.test.ts` — `1` passed, `1` failed at `9592ms`). Measuring `server.ts` directly in `NODE_ENV=development` (Vite v8 middleware cold import under `tsx`) showed `ready=True` in `18412ms`, exceeding `tests/deskAuth.test.ts`'s fixed `40 × 200ms` (`8000ms`) poll loop. `tests/deskAuth.test.ts` and `server.ts` were left untouched per Stage 4 scope constraints.

---

## 6. Known Limitations & Risks

1. **Mocked Pool Verification for Stage 4 Adapters:** Without `TEST_DATABASE_URL` configured during this run, `tests/postgresAdapter.test.ts` verifies query construction, advisory lock sequencing, parent-before-child `FOR UPDATE` order, savepoint retries, boundary conversions, error mapping, and `verifyPortalTables` checks against mocked `PgPoolLike`/`PgClientLike` fixtures rather than a live PostgreSQL server; the live integration suite (`Live PostgreSQL Stage 4`) remains skipped until `TEST_DATABASE_URL` is supplied.
2. **Existing `tests/deskAuth.test.ts` Dev Startup Timeout:** Test #1 in [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts#L100-L120) polls for only `8000ms` while Vite v8 dev middleware initialization inside `server.ts` currently takes ~`18.4s` cold on this Windows environment.
3. **`server.ts` Still Directly Synchronous / SQLite-Bound:** Express request handlers remain directly coupled to `server/bookingsDb.ts` and `server/portalDb.ts` until Stage 5 provider selection and async route wiring.
4. **Supabase/Supavisor Transaction Mode Runtime:** Not yet verified end-to-end against a hosted Supabase Transaction Mode endpoint (`?pgbouncer=true` / Supavisor port 6543).

---

## 7. Proposed Stage 5 Plan (Runtime Provider Factory & `server.ts` Async Conversion)

Pending review and approval of Stage 4, Stage 5 will:
1. Introduce `server/db/createDatabaseRuntime.ts` selecting `sqlite` (`createSqliteDatabaseRuntime`) or `postgres` (`createPostgresDatabaseRuntime`) based on `DATABASE_PROVIDER` (defaulting to `sqlite` so existing deployments keep zero-config behavior).
2. Convert Express route handlers and startup/shutdown lifecycle in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) to consume the active `DatabaseRuntime` (`runtime.bookings`, `runtime.portals`, `runtime.init()`, `runtime.checkHealth()`, `runtime.close()`), preserving all endpoints, RBAC, CSRF protections, cookie flags, slip PDF signing, and `healthz` behavior.
3. Execute cross-provider integration parity tests verifying identical HTTP/API behavior on both `DATABASE_PROVIDER=sqlite` and `DATABASE_PROVIDER=postgres` (when `TEST_DATABASE_URL` is provided).
