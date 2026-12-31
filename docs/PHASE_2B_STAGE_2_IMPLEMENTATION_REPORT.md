# Phase 2B — Stage 2 Implementation Report: Shared Asynchronous Repository Interfaces

**Status:** Complete — Active runtime remains unchanged on SQLite (`server/bookingsDb.ts`, `server/portalDb.ts`, and `server.ts` were not modified).  
**Scope:** Strictly Stage 2 interface contracts, shared domain types, safe type conversion utilities, error taxonomy, and compile/contract tests.

---

## 1. Files Created

| File | Role |
|---|---|
| [`server/db/errors/DatabaseErrors.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/errors/DatabaseErrors.ts) | Typed database and domain error hierarchy free of driver-specific SQLSTATE codes. |
| [`server/db/types/database.types.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/types/database.types.ts) | Provider union (`'sqlite' \| 'postgres'`), runtime lifecycle summaries, safe `BIGINT`/epoch & ISO timestamp conversion helpers. |
| [`server/db/types/booking.types.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/types/booking.types.ts) | Appointment DTOs, atomic quota/booking result discriminated union, and slip summary types. |
| [`server/db/types/portal.types.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/types/portal.types.ts) | Portal roles, permissions, credential seed/setup/auth results, session resolution, and clinical record DTOs. |
| [`server/db/types/payment.types.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/types/payment.types.ts) | Integer-paise monetary helpers, payment modes/statuses, billing snapshots, collection summaries, audit entries, and patient summaries. |
| [`server/db/interfaces/TransactionContext.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/TransactionContext.ts) | Driver-neutral transaction scope (`isActive`, `bookings`, `portals`, `commit`, `rollback`) + lock-ordering contract documentation. |
| [`server/db/interfaces/BookingRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/BookingRepository.ts) | Async contract for bookings, atomic quota+slot booking, slot conflict checks, slips, history, Clinic Desk auth/sessions. |
| [`server/db/interfaces/PortalRepository.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/PortalRepository.ts) | Async contract for Staff/Doctor accounts, sessions, clinical records, payments, corrections, refunds, audit trails, and patient summaries. |
| [`server/db/interfaces/DatabaseRuntime.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/DatabaseRuntime.ts) | Unified provider lifecycle contract (`init`, `withTransaction`, `purgeExpiredRecords`, `checkHealth`, `close`). |
| [`server/db/index.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/index.ts) | Barrel export for all contracts, domain DTOs, conversion utilities, and typed errors. |
| [`tests/dbContracts.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/dbContracts.test.ts) | Unit, conversion precision, driver-isolation, and compile-time async signature tests (`5` tests). |

Zero existing application files (`server/bookingsDb.ts`, `server/portalDb.ts`, `server.ts`, `supabase/migrations/*`, or frontend components) were altered during Stage 2.

---

## 2. Interface Methods & Responsibilities

### `BookingRepository`
Covers all appointment, quota, slip, and Clinic Desk workflows asynchronously (`Promise<...>`):
- Availability & quotas: `getBookedSlotMinutesForDate`, `getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `checkBookingEligibility`, `incrementDailyIpBookingCount`, `hasActiveSlotConflict`.
- Atomic & CRUD appointments: `createAppointmentRecord`, `createAppointmentWithQuotas` (coordinating IP daily limit, phone active limit, active-slot uniqueness, insertion, and IP counter increment cleanly in one transaction without leaking PG advisory locks), `getAppointmentById`, `getAppointmentBySlipCode`, `resolveSlipCode`, `updateAppointmentDeliveryMetadata`, `cancelAppointmentBySlipCode`, `listAppointments`, `listAppointmentHistoryByPhone`, `updateAppointmentStatus`, `deleteAppointmentRecord`.
- Clinic Desk auth/sessions: `getStoredDeskPasscodeHash`, `claimDeskPasscodeHash`, `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`.

### `PortalRepository`
Covers all Staff/Doctor Portal authentication, clinical records, and financial ledger workflows asynchronously:
- Accounts & sessions: `syncConfiguredPortalAccounts`, `getPortalRoleSetupMode`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `getPortalAccountById`, `updatePortalAccountPermissions`, `createPortalSessionRecord`, `resolveActivePortalSession`, `revokePortalSessionRecord`.
- Clinical notes (Doctor-restricted at API boundary): `listClinicalRecordsForDate`, `getClinicalRecordByAppointmentId`, `upsertClinicalRecord`.
- Billing, payments, refunds & audit: `getAppointmentBillingSnapshot`, `createPaymentRecord`, `correctPaymentRecord`, `processPaymentRefund`, `listPaymentRecords`, `summarizePayments`, `getPaymentById`, `getPaymentAuditTrail`, `listPatientSummaries`.

### `DatabaseRuntime`
Manages provider initialization (`init`), top-level transactions (`withTransaction`), retention cleanup (`purgeExpiredRecords`), `/healthz` probes (`checkHealth`), and graceful drain/checkpoint/close (`close`).

---

## 3. Transaction Ownership Model

- **Scoped Ownership via `DatabaseRuntime.withTransaction(fn)`:** A caller passes an async callback receiving `tx: TransactionContext`. The runtime begins the transaction, passes `tx` (exposing `tx.bookings` and `tx.portals` bound to the single underlying database connection/transaction), commits if `fn` resolves, rolls back cleanly on any rejection (swallowing secondary rollback errors if a socket broke), and guarantees connection release in `finally`.
- **No Nested Transactions:** Adapters operate flatly per top-level `TransactionContext` (optional `tx?: TransactionContext` on repository methods lets multi-step callers enlist an existing transaction without nesting).
- **No Connection Leakage:** Raw `DatabaseSync` (`node:sqlite`) and `PoolClient` (`pg`) never cross interface boundaries.
- **Documented Lock Ordering Invariants (`TransactionContext.ts`):**
  1. Parent `appointments` rows must always be locked (`SELECT ... FOR UPDATE` in PostgreSQL) before child `payments` or `payment_audit_log` operations.
  2. Multi-key quota checks requiring transaction-scoped advisory locks (`pg_advisory_xact_lock`) must acquire them in a deterministic fixed order (IP quota namespace before phone quota namespace).

---

## 4. Error Model

Domain/database errors in `server/db/errors/DatabaseErrors.ts` inherit from `DatabaseError` with semantic codes (`DatabaseErrorCode`) free of SQLite error strings or PostgreSQL SQLSTATE codes:
- Infrastructure & configuration: `DatabaseConfigurationError`, `DatabaseConnectionError`, `DatabaseUnavailableError`, `DatabaseTransactionError`.
- Constraint & domain conflicts: `UniqueConstraintError`, `SlotConflictError` (`SLOT_CONFLICT`), `AppointmentInUseError` (`APPOINTMENT_IN_USE`), `RecordNotFoundError`.
- Permissions & financial controls: `InsufficientPermissionsError`, `PaymentValidationError` (`PAYMENT_VALIDATION_ERROR`, `PAYMENT_NOT_CONFIRMED`, `OVERPAYMENT_BLOCKED`, `BILL_MISMATCH`, `SENSITIVE_DATA_BLOCKED`, `APPOINTMENT_NOT_FOUND`), `DuplicatePaymentError`.

---

## 5. Type Conversion Rules

- **PostgreSQL `BIGINT` (`int8`) Protection (`toSafeEpochMillis`):** `node-postgres` returns `BIGINT` values as decimal strings by default. `toSafeEpochMillis` accepts `number | string | bigint`, validates non-negative integer format and `<= Number.MAX_SAFE_INTEGER` (using `BigInt` comparison), and throws `DatabaseError` rather than allowing silent IEEE-754 precision loss.
- **Monetary Values (`inrToPaise`, `paiseToInr`):** Preserves integer paise (`₹1 = 100 paise`, capped at ₹1,00,00,000) cleanly inside database adapters and converts safely to rounded 2-decimal INR numbers in DTOs.
- **Timestamps (`toIsoTimestampString`):** Normalizes both SQLite UTC ISO strings and PostgreSQL `TIMESTAMPTZ` JS `Date` objects into canonical `.toISOString()` strings.

---

## 6. Compatibility with Current SQLite Modules

- All method names, inputs, DTO fields (`StoredAppointment`, `PortalAccountPublic`, `ClinicalRecord`, `PaymentRecord`, `PaymentAuditEntry`, `CollectionSummary`, `AppointmentBillingSnapshot`, `PatientSummary`), error types, and integer-paise math align 1:1 with [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) and [`server/portalDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts).
- SQLite stays 100% untouched and active throughout Stage 2.

---

## 7 & 8. Commands Executed & Test Results

Executed after creating all Stage 2 files:
1. **`npm run lint` (`tsc --noEmit`):** Passed with exit code `0`.
2. **`npm run build` (`cross-env NODE_ENV=production vite build`):** Passed with exit code `0` (`4.58s`).
3. **`npx tsx --test tests/*.test.ts` (`dbContracts.test.ts`, `deskAuth.test.ts`, `pgFoundation.test.ts`, `portalPayments.test.ts`, `securityLogging.test.ts`):**
   - Total: `22` tests — **`21` passed**, **`0` failed**, **`1` skipped**.
   - All `5` new tests in `tests/dbContracts.test.ts` passed cleanly (error taxonomy, `BIGINT` overflow rejection, timestamp normalization, integer paise precision, async compile-time contract checks, and zero `node:sqlite`/`pg`/`any` leakage).
   - `Live PostgreSQL Stage 3-5` in `tests/pgFoundation.test.ts` was skipped (`TEST_DATABASE_URL` unset in default run).

---

## 9. Known Limitations

- Stage 2 defines contracts, conversion utilities, and contract tests only; adapters in Stage 3 (`Sqlite*`) and Stage 4 (`Postgres*`) have not yet been implemented, and `server.ts` remains wired directly to the synchronous SQLite modules until Stage 5.

---

## 10. Proposed Stage 3 Changes

1. Implement `SqliteBookingRepository`, `SqlitePortalRepository`, `SqliteTransactionContext` (`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`), and `createSqliteRuntime` under `server/db/sqlite/` wrapping the proven SQLite logic asynchronously (`async`/`await` + domain error mapping).
2. Add focused SQLite adapter unit/parity tests verifying identical results to the existing `bookingsDb.ts` and `portalDb.ts` modules before refactoring `server.ts` in Stage 5.
