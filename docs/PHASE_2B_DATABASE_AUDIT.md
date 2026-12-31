# Phase 2B — Database Architecture Audit & Implementation Proposal (Stage 1)

**Document Mode:** Strictly Read-Only Stage 1 Audit & Architectural Blueprint (zero application source files, configurations, schemas, or dependencies modified).  
**Target Stack:** React 19 + TypeScript + Vite 8 + Express (`4.21.2`) running on Node.js `>= 22.13` with existing `node:sqlite` active runtime and `pg` (`8.23.1`) PostgreSQL foundation.

---

## 1. Existing Database Architecture Inventory

### 1.1 Active Runtime Modules (SQLite)
| Module | Responsibility | Connection Lifecycle |
|---|---|---|
| [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) | Appointment booking storage, partial-unique active slot enforcement, daily IP quotas, phone active-booking quotas, retention purging, Clinic Desk passcode/config (`desk_config`), and Clinic Desk sessions (`desk_sessions`). | Lazily opens singleton `DatabaseSync` (`node:sqlite`) with `PRAGMA journal_mode = WAL`, `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`. Exposes `getSharedSqliteDb()`, `initBookingsDb()`, `checkBookingsDbHealth()`, `closeBookingsDb()`. |
| [`server/portalDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts) | Staff/Doctor portal accounts (`portal_accounts`), portal sessions (`portal_sessions`), doctor-restricted clinical records (`clinical_records`), integer-paise payment ledger (`payments`), immutable audit log (`payment_audit_log`), and patient billing summaries. | Shares the singleton connection via `getSharedSqliteDb()` and runs DDL lazily via `initPortalTables()`. |

### 1.2 Provisioned PostgreSQL Foundation Modules (Not Yet Wired to Express Traffic)
| Module | Responsibility | Status |
|---|---|---|
| [`server/pgConnection.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts) | Strict TLS CA validation (`parsePgConnectionConfigFromEnv`), unnamed-query enforcement (`wrapPgPool`, `wrapPgClient`, `executePgQuery`), transaction lifecycle (`withPgTransaction`), read-only health check with socket eviction (`checkPgHealth`), bounded startup retry (`initPgPoolWithRetry`), and idempotent pool drain (`closePgPool`). | Verified in unit mocks + live PostgreSQL 18.4 (`127.0.0.1:55432`). |
| [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts) | Startup verification without DDL (`verifyPgSchemaAndPrivileges`): checks table existence, column types, `idx_appointments_active_slot`, RLS enabled, `anon`/`authenticated` privilege denial, zero unintended policy grants, `kdc_app` non-owner/`NOBYPASSRLS` flags, and prohibited non-app schema/role access. | Verified for Phase 2A's 4 tables (`appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`); **not yet extended to the 5 Phase 3 tables in `0003`**. |
| [`supabase/migrations/0001_initial_schema.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql) | Base 4 clinic tables + `idx_appointments_active_slot` partial unique index. | Executed twice idempotently on local PG 18.4. |
| [`supabase/migrations/0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql) | `kdc_app` least-privilege `NOBYPASSRLS` non-owner role, role-level timeouts (`statement_timeout`, `lock_timeout`, `idle_in_transaction_session_timeout`), default-deny RLS policies. | Executed twice idempotently on local PG 18.4. |
| [`supabase/migrations/0003_portals_and_payments.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0003_portals_and_payments.sql) | 5 portal/payment tables, FKs (`ON DELETE RESTRICT` on payments/audit log), RLS policies, and append-only/no-delete grants for `kdc_app`. | Executed twice idempotently on local PG 18.4. |

---

## 2. Direct Database Dependencies & Call Sites

No Express route in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) imports `node:sqlite` directly; all runtime persistence flows through function imports from `server/bookingsDb.ts` and `server/portalDb.ts`:

### 2.1 Imports in `server.ts`
- **From `server/bookingsDb.ts` (`server.ts:20-47`):**
  - Lifecycle: `initBookingsDb`, `checkBookingsDbHealth`, `closeBookingsDb`, `purgeExpiredRecords`, `getRetentionDays`
  - Public Booking & Availability: `getBookedSlotMinutesForDate`, `getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `createAppointmentRecord`, `incrementDailyIpBookingCount`, `updateAppointmentDeliveryMetadata`, `SlotConflictError`
  - Slip Pages & Self-Cancel: `getAppointmentBySlipCode`, `cancelAppointmentBySlipCode`, `resolveSlipCodeFromDb`
  - Clinic Desk Auth & Schedule: `getStoredDeskPasscodeHash`, `claimDeskPasscodeHash`, `verifyScryptPasscodeHash`, `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`, `listAppointmentsForDesk`, `updateAppointmentStatus`, `deleteAppointmentRecord`
- **From `server/portalDb.ts` (`server.ts:48-74`):**
  - Portal Accounts & Sessions: `syncConfiguredPortalAccounts`, `getPortalRoleSetupMode`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `createPortalSessionRecord`, `resolveActivePortalSession`, `revokePortalSessionRecord`
  - Staff & Doctor Operations: `listClinicalRecordsForDate`, `upsertClinicalRecord`, `listPatientSummaries`
  - Payments & Audit: `getAppointmentBillingSnapshot`, `createPaymentRecord`, `correctPaymentRecord`, `processPaymentRefund`, `listPaymentRecords`, `summarizePayments`, `getPaymentById`, `getPaymentAuditTrail`, `PaymentValidationError`, `DuplicatePaymentError`

### 2.2 Test Suite Direct DB Coupling
- [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts) opens `new DatabaseSync(dbPath)` directly in-process to inject/backdate `desk_sessions.expires_at` for session expiry testing.
- [`tests/portalPayments.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/portalPayments.test.ts) opens `new DatabaseSync(dbPath)` directly to update `portal_accounts.permissions_json` for testing explicitly granted Doctor payment permissions, and tests `0003_portals_and_payments.sql` statically.
- All integration tests spawn `server.ts` as an isolated HTTP server (`HOST=127.0.0.1`). When PostgreSQL support is integrated in Stage 5, `portalPayments` and `deskAuth` behavior must remain verified against both `sqlite` and `postgres` providers cleanly.

---

## 3. Transaction Boundaries & Concurrency Audit

Inspecting all SQL statements across `server.ts`, `bookingsDb.ts`, and `portalDb.ts` identified exact transaction characteristics and three concurrency hazards to resolve in Phase 2B:

| Area | Current SQLite Behavior | Phase 2B Finding & PostgreSQL Design Requirement |
|---|---|---|
| **Public Booking Creation** (`server.ts:1697-1778`, `bookingsDb.ts:339-415`) | 4 separate synchronous calls: `getDailyIpBookingCount` -> `countActiveFutureBookingsForPhone` -> `createAppointmentRecord` -> `incrementDailyIpBookingCount`. No outer transaction. | **AUDIT-01:** Under PostgreSQL `async` execution and concurrent requests, IP/phone quota checks can race before commit, or duplicate errors occur asymmetrically. Wrap booking validation/quota checks/insert/IP increment inside a **single atomic transaction** (`createAppointmentWithQuotasAtomic`), using transaction-scoped advisory locks (`pg_advisory_xact_lock` in separate namespaces for IP hash vs phone) in deterministic lock order, letting `idx_appointments_active_slot` serve as final conflict guard (`23505` -> `SlotConflictError`). Failed booking rolls back IP increment automatically. |
| **Payment Creation** (`portalDb.ts:952-1115`) | Uses `BEGIN IMMEDIATE` in SQLite (global writer mutex), checks `idempotency_key`, 10s duplicate window, appointment existence, bill consistency, remaining outstanding balance, inserts `payments` + `payment_audit_log`, commits. | **AUDIT-02:** PostgreSQL `READ COMMITTED` allows concurrent readers inside simultaneous transactions to read the same stale `existingRows` sum unless serialized. Must execute inside `withPgTransaction`, issuing `SELECT ... FROM public.appointments WHERE id = $1 FOR UPDATE` first (locking parent appointment row to serialize all installments cleanly with zero deadlocks), handle `23505` on `payments_idempotency_key_unique` -> `DuplicatePaymentError` and receipt retry on unlikely hex collision. |
| **Payment Correction & Refund** (`portalDb.ts:1133-1326`) | Uses `BEGIN IMMEDIATE` in SQLite; reads `payments` row, recomputes `refunded_paise` / `outstanding_balance_paise` across appointment rows, updates `payments`, inserts `payment_audit_log`. | **AUDIT-03:** In PostgreSQL, lock `appointments` row `FOR UPDATE` first (same parent->child lock order as creation!), then lock `payments` row `FOR UPDATE`, verify refundable balance & immutable constraints, update `payments`, and append `payment_audit_log`. |
| **Slip Self-Cancellation & Status Update** (`bookingsDb.ts:451-469`, `526-559`) | Separate `SELECT` + `UPDATE` without `BEGIN IMMEDIATE`. | Use atomic `UPDATE ... WHERE slip_code = $1 AND slip_expires_at > $2 RETURNING *` or explicit transaction handling `23505` (`constraint === 'idx_appointments_active_slot'`) -> `SlotConflictError`. |
| **Retention Cleanup** (`bookingsDb.ts:260-302`) | Sequential `DELETE` queries excluding appointments referenced in `payments`. | Execute cleanly in one transaction on PostgreSQL using identical `NOT EXISTS (SELECT 1 FROM public.payments ...)` guard. |

---

## 4. Schema Differences (SQLite vs. PostgreSQL) & Type Mapping

| Aspect | SQLite (`bookingsDb.ts`, `portalDb.ts`) | PostgreSQL (`0001`–`0003`) | Repository Normalization Requirement |
|---|---|---|---|
| **Booleans** | `INTEGER` (`0` / `1`) | Native `BOOLEAN` (`TRUE` / `FALSE`) | PG adapter sends JS `boolean`, maps row boolean directly into domain DTOs. |
| **TIMESTAMPTZ columns** | `TEXT` ISO-8601 UTC (`new Date().toISOString()`) | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | `node-postgres` returns `Date` objects; PG adapter must format `value instanceof Date ? value.toISOString() : String(value)`. |
| **BIGINT epoch timestamps** (`slip_expires_at`, `expires_at`) | `INTEGER` | `BIGINT` (`int8`) | **`pg` returns `int8` columns as `string` by default.** PG adapter MUST convert `Number(row.expires_at)` carefully (epoch ms < `Number.MAX_SAFE_INTEGER`). |
| **Primary / Foreign Key error codes** | SQLite error message string matching (`UNIQUE constraint failed`, `FOREIGN KEY constraint failed`) | Structured PostgreSQL SQLSTATE + `.constraint`: `23505` (`unique_violation`), `23503` (`foreign_key_violation`), `23001` (`restrict_violation`), `42501` (`insufficient_privilege`) | Map driver-specific errors inside each adapter to domain errors (`SlotConflictError`, `DuplicatePaymentError`, `PaymentValidationError`, `AppointmentInUseError`) so route handlers stay 100% driver-agnostic. |
| **Payment date range filter (`dateFrom` / `dateTo`)** | `SUBSTR(payment_at, 1, 10) >= ?` (lexicographical ISO prefix compare) | `payment_at` is `TIMESTAMPTZ` | Must avoid timezone-dependent casting (`payment_at::text`). Compare explicitly against canonical UTC/IST date logic so SQLite and PostgreSQL return identical rows for identical timestamps (to be covered in Stage 6 parity tests). |
| **Schema Verifier Completeness (`server/pgSchemaVerify.ts`)** | `initPortalTables()` creates tables lazily at runtime. | `kdc_app` cannot execute DDL (`0001`–`0003` run out-of-band). | Extend `pgSchemaVerify.ts` to inspect all **9** tables (`0001` + `0003`), verify `kdc_app` lacks `DELETE` on `payments` and `UPDATE`/`DELETE` on `payment_audit_log`, and verify RLS across all 9 tables before traffic starts. |

---

## 5. Async Conversion Scope & Express Lifecycle Impact

Converting repository methods to `async` (`Promise<...>`) impacts the following synchronous boundaries in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts):

1. **Startup Sequence (`startServer()`):** Replace synchronous `initBookingsDb()` + `syncConfiguredPortalAccounts()` with `await databaseRuntime.init()` (which fails startup and exits cleanly if `DATABASE_PROVIDER=postgres` fails validation, TLS CA checks, connectivity retry, or `verifyPgSchemaAndPrivileges`). Enforce **zero fallback** from Postgres -> SQLite or SQLite -> Postgres.
2. **Startup Cleanup on Error (`SEC-4A-02`):** Ensure `await databaseRuntime.close()` runs cleanly if `app.listen()` rejects after DB init.
3. **Graceful Shutdown (`SIGTERM` / `SIGINT`):** Make `finish()` in `shutdownGracefully` async (stopping HTTP connections first, draining, then calling `await databaseRuntime.close()` which checkpoints/closes SQLite or drains `pg` pool within bounded timeout).
4. **Authentication Middlewares:** `requireDeskAuth` (`server.ts:1265`) and `requirePortalAuth` (`server.ts`) currently run synchronously before passing `next()`. Both must await `hasActiveDeskSession` / `resolveActivePortalSession` inside guarded `Promise` handlers forwarding unexpected infrastructure failures to `next(err)`.
5. **Express Route Handlers & Background Timers:** All `/api/appointments*`, `/api/desk/*`, `/api/portal/*`, `/slip/*`, `/healthz`, and the 6-hour `retentionTimer` must `await` repository promises and wrap route handlers cleanly with `asyncHandler` so no promise rejections escape Express's centralized error handler. Note `verifyScryptPasscodeHash` remains pure synchronous crypto (`node:crypto`), or stays fast scrypt verification cleanly inside login calls.
6. **Health Endpoint (`/healthz`):** Must await `databaseRuntime.checkHealth()` (running `SELECT 1` on SQLite or `checkPgHealth()` with bounded timeout and socket destruction on PostgreSQL) and return HTTP `503` cleanly without leaking connection strings or stack traces.

---

## 6. Security & RLS Compatibility Analysis

1. **RLS & Connection Pooling (Supavisor Compatibility):**
   - `0002_rls_and_role.sql` and `0003_portals_and_payments.sql` already establish default-deny against `PUBLIC`, `anon`, and `authenticated`, and grant `kdc_app` (`NOBYPASSRLS`, non-owner) explicit table-level privileges with policy expressions `USING (true) WITH CHECK (true)`.
   - Because role isolation (`staff` vs `doctor`), per-account permissions (`canRecordPayments`, `canEditPayments`, `canRefundPayments`), and session ownership are enforced inside Express (`requirePortalAuth` + route handlers) without relying on session-scoped PostgreSQL GUCs (`SET app.user_id`), the architecture is cleanly compatible with **both Supavisor Transaction Mode (`:6543`) and Session Mode (`:5432`)** as long as:
     - Unnamed parameterized queries only (`wrapPgPool` already enforces this),
     - Zero `SET` commands that must outlive a transaction,
     - Zero session-level advisory locks (`pg_advisory_lock` is forbidden; only `pg_advisory_xact_lock` is allowed),
     - No multi-statement temporary tables.
2. **Credential Hygiene & Configuration Validation:**
   - `DATABASE_PROVIDER` must accept ONLY `'sqlite'` (default) or `'postgres'`; any invalid value throws a fatal configuration error at startup.
   - `parsePgConnectionConfigFromEnv()` must enforce `rejectUnauthorized: true`, validate root CA PEM cleanly, never log `DATABASE_URL` or passwords (`sanitizedTarget` only), and block any insecure override (`sslmode=disable` is stripped cleanly).
3. **Immutable Audit & FK Safety:**
   - PostgreSQL `kdc_app` lacks `DELETE` on `payments` and `UPDATE`/`DELETE` on `payment_audit_log`, adding kernel-level defense-in-depth beneath Express API `403` guards.
   - Appointments with `payments` rows remain protected by `ON DELETE RESTRICT` (`23001`), mapped in `/api/desk/appointments/:id` to HTTP `409 Conflict`.

---

## 7. Migration Utility & Cutover Risks

| Risk | Mitigation Strategy in Stage 7 |
|---|---|
| **Non-Atomic / Partial Cutover Data** | Separate dry-run & commit migration script reads SQLite safely read-only, runs inside single PostgreSQL transactions in dependency order (`appointments` -> `ip_daily_bookings` -> `desk_config` -> `portal_accounts` -> `clinical_records` -> `payments` -> `payment_audit_log`), preserving exact IDs, `slip_code`, `receipt_number`, integer paise totals, and timestamps. |
| **Active Cookie Session Invalidation** | Exclude ephemeral `desk_sessions` / `portal_sessions` by default unless explicitly requested, avoiding invalid-token state drift during cutover (staff simply re-sign in once after DB switch). |
| **Type Conversion / Balance Drift** | Post-migration reconciliation validates exact row counts per table, checks FK orphan count = 0, verifies sum(`total_bill_paise`), sum(`amount_paid_paise`), sum(`refunded_paise`), and verifies `idx_appointments_active_slot` uniqueness before printing migration summary report. |
| **Client-Side Local Storage PII** | Already zero patient/payment PII in `localStorage`; preserved cleanly. |

---

## 8. Proposed Modular Repository Layout & Implementation Sequence

Rather than keeping monolithic SQLite files mixed with PostgreSQL plumbing, organize `server/db/` cleanly:

```text
server/
  bookingsDb.ts                  # Optional compatibility barrel or removed once server/tests switch cleanly
  portalDb.ts                    # Same
  pgConnection.ts                # Retained/reused by postgres adapter
  pgSchemaVerify.ts              # Extended to verify all 9 tables + 0003 least privileges
  securityLogging.ts             # Retained unchanged
  db/
    types.ts                     # Shared domain DTOs & typed domain errors (SlotConflictError, PaymentValidationError, DuplicatePaymentError, AppointmentInUseError)
    interfaces/
      BookingRepository.ts       # Async appointment, availability, quota, slip, desk config/session methods
      PortalRepository.ts        # Async portal account, session, clinical record, payment, refund, audit & patient summary methods
      DatabaseRuntime.ts         # Unified provider runtime contract (init, checkHealth, close, provider, bookingRepo, portalRepo, runMaintenancePurge)
    sqlite/
      SqliteBookingRepository.ts
      SqlitePortalRepository.ts
      createSqliteRuntime.ts
    postgres/
      PostgresBookingRepository.ts
      PostgresPortalRepository.ts
      createPostgresRuntime.ts
    factories/
      createDatabaseRuntime.ts   # Reads DATABASE_PROVIDER ('sqlite' default | 'postgres'), zero fallback
    migrate/
      sqliteToPostgres.ts        # Standalone read-only SQLite -> PostgreSQL migration & reconciliation utility (Stage 7)
```

### Recommended Stage Progression
1. **Stage 1 (Completed Here):** Audit and architecture blueprint (`docs/PHASE_2B_DATABASE_AUDIT.md`).
2. **Stage 2:** Domain types, errors, `BookingRepository`, `PortalRepository`, and `DatabaseRuntime` TypeScript interfaces (no runtime behavior change yet).
3. **Stage 3:** SQLite adapter refactoring implementing async interfaces + regression tests confirming 100% SQLite parity.
4. **Stage 4:** Extend `pgSchemaVerify.ts` for all 9 tables + implement `PostgresBookingRepository` & `PostgresPortalRepository` with `FOR UPDATE` locking, advisory xact quota locks, and SQLSTATE error mapping.
5. **Stage 5:** `createDatabaseRuntime.ts` factory (`DATABASE_PROVIDER`) + convert `server.ts` routes, auth middleware, health check, retention job, and graceful shutdown to async `DatabaseRuntime`.
6. **Stage 6:** Live concurrency & parity test suite across SQLite AND PostgreSQL 18.4 (simultaneous booking slot conflicts, IP/phone quota locks, concurrent partial payments & refunds, RBAC, TLS, pool lifecycle).
7. **Stage 7:** Non-destructive `sqliteToPostgres` migration utility + dry-run/reconciliation tests + rollback runbook verification.
8. **Stage 8:** Real Supabase staging / Supavisor compatibility validation (pending provisioned Supabase host/CA).
9. **Stage 9:** Final documentation suite (`DATABASE_ARCHITECTURE.md`, `POSTGRESQL_DEPLOYMENT.md`, `SQLITE_TO_POSTGRESQL_MIGRATION.md`, `DATABASE_ROLLBACK.md`, `DATABASE_BACKUP_RESTORE.md`, `PHASE_2B_IMPLEMENTATION_REPORT.md`, and updating `STAFF_DOCTOR_PAYMENT_IMPLEMENTATION_REPORT.md`).

---

**Stage 1 Complete — Stopped before Stage 2.** No application source files, database schemas, dependencies, or configurations were altered during this audit. Awaiting approval to proceed to **Stage 2 (Repository Interfaces)**.
