# Phase 2B — Stage 3 Implementation Report: SQLite Repository Adapter Implementation

**Status:** Complete — SQLite repository adapters are implemented and verified alongside the existing runtime.  
**Active Runtime:** Unchanged on synchronous SQLite (`server.ts`, SQL migrations, PostgreSQL runtime adapters, `DATABASE_PROVIDER` switching, and frontend components were not modified).

---

## 1. Files Created

| File | Responsibility |
|---|---|
| [`server/db/sqlite/sqliteErrorMapper.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/sqliteErrorMapper.ts) | Translates legacy `bookingsDb`/`portalDb` errors and raw SQLite constraint, busy, lock, and closed-connection errors into Stage 2 typed `DatabaseError` subclasses (`SlotConflictError`, `AppointmentInUseError`, `UniqueConstraintError`, `PaymentValidationError`, `DuplicatePaymentError`, `DatabaseTransactionError`, `DatabaseUnavailableError`), plus `assertActiveSqliteTx()`. |
| [`server/db/sqlite/SqliteTransactionContext.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteTransactionContext.ts) | Manages a single top-level `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` lifecycle on the shared `DatabaseSync` connection and explicitly rejects nested top-level transactions. |
| [`server/db/sqlite/SqliteBookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteBookingRepository.ts) | Asynchronous `BookingRepository` implementation wrapping `server/bookingsDb.ts` and coordinating atomic quota + active-slot booking via `createAppointmentWithQuotas`. |
| [`server/db/sqlite/SqlitePortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqlitePortalRepository.ts) | Asynchronous `PortalRepository` implementation wrapping `server/portalDb.ts` across portal auth, sessions, clinical notes, billing snapshots, payments, corrections, refunds, audit trails, and patient summaries. |
| [`server/db/sqlite/SqliteDatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteDatabaseRuntime.ts) | Implements `DatabaseRuntime` (`provider = 'sqlite'`) and exports `createSqliteDatabaseRuntime()` covering `init`, `withTransaction`, `purgeExpiredRecords`, `checkHealth`, and `close`. |
| [`tests/sqliteAdapter.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/sqliteAdapter.test.ts) | Isolated adapter test suite covering CRUD, atomic booking quota/slot enforcement, transaction savepoint & rollback guarantees, error mapping, portal RBAC/sessions, clinical records, and integer-paise payment/refund atomicity. |

---

## 2. Minimal Extensions to Existing Authoritative Modules

No business rules or existing synchronous call signatures were altered:

- [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts): Added `getAppointmentById(id)` and `listAppointmentHistoryByPhone(patientPhone)` reusing the existing `mapRow` projection so `SqliteBookingRepository` delegates cleanly without duplicating SQL queries or column mapping.
- [`server/portalDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts):
  - Added `runInSqliteTxOrSavepoint(name, fn)` inspecting Node `DatabaseSync.isTransaction` so direct `server.ts` calls preserve `BEGIN IMMEDIATE` while calls executing inside `SqliteTransactionContext` use `SAVEPOINT ...` instead of failing on nested `BEGIN IMMEDIATE`.
  - Extracted `upsertConfiguredPortalAccountsList(seeds)` (called by `syncConfiguredPortalAccounts()`) so repository callers pass explicit normalized seeds without duplicating credential hashing/upserts.
  - Added optional `envConfiguredOverride?: boolean` to `getPortalRoleSetupMode()` so `SqlitePortalRepository` forwards the caller-supplied `envConfiguredForRole` boolean cleanly.
  - Added `getClinicalRecordByAppointmentId(appointmentId)` for single-appointment clinical record lookup.

---

## 3. Repository Methods Implemented

### `SqliteBookingRepository` (22 methods)
- Availability & quotas: `getBookedSlotMinutesForDate`, `getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `checkBookingEligibility`, `incrementDailyIpBookingCount`, `hasActiveSlotConflict`.
- Appointments & slips: `createAppointmentRecord`, `createAppointmentWithQuotas`, `getAppointmentById`, `getAppointmentBySlipCode`, `resolveSlipCode`, `updateAppointmentDeliveryMetadata`, `cancelAppointmentBySlipCode`, `listAppointments`, `listAppointmentHistoryByPhone`, `updateAppointmentStatus`, `deleteAppointmentRecord`.
- Clinic Desk auth/sessions: `getStoredDeskPasscodeHash`, `claimDeskPasscodeHash`, `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`.

### `SqlitePortalRepository` (21 methods)
- Accounts & sessions: `syncConfiguredPortalAccounts`, `getPortalRoleSetupMode`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `getPortalAccountById`, `updatePortalAccountPermissions`, `createPortalSessionRecord`, `resolveActivePortalSession`, `revokePortalSessionRecord`.
- Clinical notes: `listClinicalRecordsForDate`, `getClinicalRecordByAppointmentId`, `upsertClinicalRecord`.
- Billing, payments, refunds & audit: `getAppointmentBillingSnapshot`, `createPaymentRecord`, `correctPaymentRecord`, `processPaymentRefund`, `listPaymentRecords`, `summarizePayments`, `getPaymentById`, `getPaymentAuditTrail`, `listPatientSummaries`.

### `SqliteDatabaseRuntime` (5 lifecycle methods + repositories)
- Exposes `provider = 'sqlite'`, `bookings`, `portals`, and implements `init`, `withTransaction`, `purgeExpiredRecords`, `checkHealth`, and `close`.

---

## 4. Transaction Design

- **Top-Level Write Lock (`SqliteTransactionContext`):** Calling `runtime.withTransaction(fn)` opens a single `BEGIN IMMEDIATE;` transaction on `getSharedSqliteDb()` and marks `tx.isActive = true`.
- **No Nested Top-Level Transactions:** Attempting `runtime.withTransaction(...)` while `db.isTransaction` is already true throws `DatabaseTransactionError('Nested top-level transactions are not supported.')`, aborting and rolling back any uncommitted outer work.
- **Savepoint Bridging Inside Shared Helpers:** Legacy multi-step write helpers in `server/portalDb.ts` use `runInSqliteTxOrSavepoint()`. When invoked directly by `server.ts`, they start `BEGIN IMMEDIATE;`. When invoked via `SqlitePortalRepository` inside an outer `withTransaction(tx)`, they automatically use `SAVEPOINT ...` / `RELEASE SAVEPOINT ...` / `ROLLBACK TO SAVEPOINT ...` so all work participates atomically in the outer transaction without committing prematurely.
- **Root Exception Preservation:** In `SqliteDatabaseRuntime.withTransaction`, rollback failures in `catch` are swallowed so the caller's original application/database error propagates intact.

---

## 5. Atomic Booking Implementation (`createAppointmentWithQuotas`)

`SqliteBookingRepository.createAppointmentWithQuotas` coordinates the complete booking guard and insertion path under one `BEGIN IMMEDIATE;` transaction (or `SAVEPOINT kdc_booking_atomic_sp` when called inside an outer `withTransaction`):

1. Queries daily IP booking count (`istToday`) — if `>= maxDailyPerIp`, rolls back cleanly and returns `{ outcome: 'ip_limit_reached', dailyIpCount }` without touching `appointments` or `daily_ip_limits`.
2. Queries active future bookings for `patientPhone` (`istToday`, `istMinutesNow`) — if `>= maxActivePerPhone`, rolls back cleanly and returns `{ outcome: 'phone_limit_reached', activePhoneCount }` with zero partial writes or IP counter changes.
3. Inserts the appointment via `createAppointmentRecord` — any active-slot `SlotConflictError` triggers rollback before reaching the IP counter increment.
4. Increments `daily_ip_limits` and commits/releases the savepoint, returning `{ outcome: 'created', appointment }`.

---

## 6. Payment & Refund Transaction Behavior

- `createPaymentRecord`, `correctPaymentRecord`, and `processPaymentRefund` execute within `runInSqliteTxOrSavepoint` in `server/portalDb.ts`, preserving integer-paise arithmetic (`inrToPaise`/`paiseToInr`), cumulative balance calculation, `idempotency_key` deduplication, `payment_audit_log` append-only insertion, and Doctor payment-write permission isolation.
- When called inside `runtime.withTransaction(tx)`, payment insertion and its audit entry roll back atomically together if a later step in the callback throws.
- Attempting to delete an appointment referenced by `payments.appointment_id` (`ON DELETE RESTRICT`) maps `FOREIGN KEY constraint failed` cleanly to `AppointmentInUseError`.

---

## 7. Error Mapping (`sqliteErrorMapper.ts`)

| Source Condition | Mapped Stage 2 Error |
|---|---|
| `bookingsDb.SlotConflictError` or `UNIQUE constraint failed` on `appointments.visit_date` / `idx_appointments_active_slot` | `SlotConflictError` (`SLOT_CONFLICT`) |
| `FOREIGN KEY constraint failed` | `AppointmentInUseError` (`APPOINTMENT_IN_USE`) |
| Other `UNIQUE constraint failed` errors | `UniqueConstraintError` (`UNIQUE_CONSTRAINT`) |
| `portalDb.DuplicatePaymentError` | `DuplicatePaymentError` (`DUPLICATE_PAYMENT`) |
| `portalDb.PaymentValidationError` | `PaymentValidationError` preserving exact validation sub-code |
| `database connection has been closed`, `not open`, `SQLITE_CANTOPEN` | `DatabaseUnavailableError` (`DB_UNAVAILABLE`) |
| `cannot start a transaction`, `cannot commit`, `SQLITE_BUSY`, nested `withTransaction`, inactive `tx` commit | `DatabaseTransactionError` (`DB_TRANSACTION_ERROR`) |

---

## 8. Test Coverage (`tests/sqliteAdapter.test.ts`)

Added two isolated end-to-end test suites using disposable temporary SQLite files (`BOOKINGS_DB_PATH` under `os.tmpdir()`):

1. **`SqliteDatabaseRuntime CRUD, atomic booking quotas, transaction rollback & error mapping`:**
   - Verified `init()`, `checkHealth()`, atomic quota + appointment insert + IP counter increment.
   - Verified duplicate active slot raises `SlotConflictError` with zero IP counter increment and zero orphan rows.
   - Verified `phone_limit_reached` and `ip_limit_reached` return structured outcomes with clean rollback.
   - Verified slip lookup/expiration/cancellation freeing active slots, delivery metadata updates, phone history lookup, Clinic Desk passcode claim/session lifecycle, nested transaction rejection rolling back outer writes (`DatabaseTransactionError`), and post-`close()` health failure + `DatabaseUnavailableError`.
2. **`SqlitePortalRepository auth, sessions, clinical notes, payment/refund atomicity & error mapping`:**
   - Verified portal account sync, production lock/configured setup modes, cross-portal rejection (`WRONG_PORTAL`), Doctor read-only payment permissions, session create/resolve/revoke, and clinical note upsert/fetch.
   - Verified outer `withTransaction` rollback removes both tentative `payments` and `payment_audit_log` rows.
   - Verified `PaymentValidationError` (`PAYMENT_NOT_CONFIRMED`), `DuplicatePaymentError`, payment correction, partial refund, `getPaymentAuditTrail` (`created`, `corrected`, `refunded`), collection totals (`summarizePayments`), patient ledger summaries (`listPatientSummaries`), and `AppointmentInUseError` on payment-linked appointment deletion.

---

## 9. Commands Executed & Results

Executed after all Stage 3 edits:

1. **`npm run lint` (`tsc --noEmit`):** Passed (exit code `0`).
2. **`npm run build` (`cross-env NODE_ENV=production vite build`):** Passed in `3.93s` (exit code `0`).
3. **`npx tsx --test tests/*.test.ts`** (`dbContracts.test.ts`, `deskAuth.test.ts`, `pgFoundation.test.ts`, `portalPayments.test.ts`, `securityLogging.test.ts`, `sqliteAdapter.test.ts`):
   - **Total:** `24` tests — **`23` passed**, **`0` failed**, **`1` skipped**.
   - **Skipped:** `Live PostgreSQL Stage 3-5: strict TLS SANs, schema/privilege startup audit, kdc_app permissions/denials, partial index, query wrapper, and pool lifecycle` (`# TEST_DATABASE_URL is not configured in this environment`).

---

## 10. Known Limitations

- **Synchronous SQLite Event Loop Semantics:** `SqliteDatabaseRuntime` satisfies the async repository interfaces cleanly while wrapping Node's synchronous `node:sqlite` driver (`DatabaseSync`), so queries execute synchronously inside Promise wrappers and share a single connection lock.
- **`server.ts` Still Directly Wired to `bookingsDb` / `portalDb`:** Intentional for Stage 3; Express routes remain unchanged and synchronous until Stage 5 wiring.
- **No Live PostgreSQL Execution in Default Test Run:** The optional live PostgreSQL test in `tests/pgFoundation.test.ts` remains skipped unless `TEST_DATABASE_URL` is supplied.

---

## 11. Proposed Stage 4 Plan (PostgreSQL Repository Adapter Implementation)

Pending approval, Stage 4 will implement `server/db/postgres/`:
1. `PostgresTransactionContext.ts` (pool client checkout + `BEGIN` / `COMMIT` / `ROLLBACK` reusing `withPgTransaction` socket error handling).
2. `postgresErrorMapper.ts` (translating PostgreSQL `SQLSTATE` `23505`/`idx_appointments_active_slot`, `23503`, `40001`/`40P01`, `57P01` to Stage 2 `DatabaseError` subclasses without leaking raw PG details).
3. `PostgresBookingRepository.ts` implementing `BookingRepository`, including deterministic two-key `pg_advisory_xact_lock` ordering inside `createAppointmentWithQuotas`, IST-safe date/time math, and versioned HMAC IP hashing compatibility.
4. `PostgresPortalRepository.ts` implementing `PortalRepository`, preserving parent-appointment `FOR UPDATE` locking before payment writes, integer-paise storage, `BIGINT` (`toSafeEpochMillis`), and `TIMESTAMPTZ` (`toIsoTimestampString`) normalization.
5. `PostgresDatabaseRuntime.ts` integrating `pgConnection.ts` retry/pool lifecycle, `pgSchemaVerify.ts`, and `checkPgHealth` timeout socket cleanup, plus Stage 4 adapter tests running against the isolated PostgreSQL instance.
