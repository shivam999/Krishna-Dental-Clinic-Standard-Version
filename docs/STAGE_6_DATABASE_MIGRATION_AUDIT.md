# Krishna Dental Clinic — Stage 6 Database Migration Audit
## Phase 1 Repository, Schema, Security & Runtime Architecture Audit

**Status:** Read-Only Audit Complete (No Database Modifications Performed)  
**Target Architecture:** Vite + React + TypeScript + Express (`server.ts`) with Dual-Provider `DatabaseRuntime` (`sqlite` default, `postgres` PostgreSQL 18 / Supabase + Supavisor Transaction Mode `:6543`)  
**Audited Baseline:** Stage 5B Security Remediation (`DEF-01` through `DEF-04` verified)

---

## 1. Current Runtime Architecture & Initialization Lifecycle

### 1.1 Provider Selection & Startup Flow
- **Entrypoint:** [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) (`startServer()`)
- **Database Factory:** [server/db/createDatabaseRuntime.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/createDatabaseRuntime.ts)
  - `DATABASE_PROVIDER` unset or empty defaults strictly to `'sqlite'` for backward compatibility.
  - `DATABASE_PROVIDER=postgres` instantiates `PostgresDatabaseRuntime` with `enforceLeastPrivilege: true`, `expectedRuntimeRole: 'kdc_app'`, and `verifyPortalTables: true`.
  - Unsupported values fail closed with `DatabaseConfigurationError`; PostgreSQL **never** falls back silently to SQLite.
- **Startup Initialization Sequence (`startServer()`):**
  1. `createRateLimiterFromEnv()` initializes `RedisRateLimiter` (`RespRedisClient` over `node:net`/`node:tls`) if `REDIS_URL` is configured, else `MemoryRateLimiter`.
  2. `initializeDatabaseRuntime()` calls `runtime.init()`:
     - On SQLite: initializes schema via `bookingsDb.ts` & `portalDb.ts`, configures `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;`, and calls `purgeExpiredRecords()`.
     - On PostgreSQL: parses strict TLS/URL/pool config (`pgConnection.ts`), initializes `pg.Pool` (no startup `statement_timeout` GUC so Supavisor `:6543` stays compatible), retries transient connect errors (`3` attempts), verifies all 9 tables, column types, `idx_appointments_active_slot`, RLS enabled on all tables, zero grants to `anon`/`authenticated`/`PUBLIC`, and least-privilege `kdc_app` role (`pgSchemaVerify.ts`), then calls `this.purgeExpiredRecords()`.
  3. `runtime.portals.syncConfiguredPortalAccounts(buildConfiguredPortalAccountSeeds())` runs inside a transaction to upsert `acct-env-staff` / `acct-env-doctor` and deactivate/revoke omitted env accounts (`DEF-02`).
  4. `RetentionScheduler` starts periodic cleanup (default 6h + `0..60s` jitter) optionally backed by `RedisRetentionLeaseCoordinator`.
  5. Express routes bind (`/healthz`, booking APIs, `/api/desk/*`, `/api/portal/*`, `/slip/:code*`), followed by centralized redacted error handling and HTTP listener startup.
- **Shutdown Lifecycle (`shutdownGracefully()`):**
  - Marks `isShuttingDown = true` (`/healthz` returns `503`), stops `RetentionScheduler`, closes HTTP keep-alive/idle connections (8s drain timeout), closes `rateLimiter`, and awaits `runtime.close()` (SQLite `PRAGMA wal_checkpoint(TRUNCATE);` + close; PostgreSQL `pool.end()` with 3s drain timeout).
  - Startup failures also run cleanup (`retentionScheduler.stop()`, `rateLimiter.close()`, `runtime.close()`) before logging through `formatSanitizedStartupError(err)`.

### 1.2 Repository Surface & Transaction Boundaries
All persistence flows pass exclusively through asynchronous repository interfaces:
- **`BookingRepository` (20 methods):**
  - Slots & Quotas: `getBookedSlotMinutesForDate`, `getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `checkBookingEligibility`, `incrementDailyIpBookingCount`, `hasActiveSlotConflict`.
  - Appointments: `createAppointmentRecord`, `createAppointmentWithQuotas` (atomic TX/LOCK protecting IP daily cap, active future phone cap, partial unique slot index, and IP counter increment), `getAppointmentById`, `getAppointmentBySlipCode`, `resolveSlipCode`, `updateAppointmentDeliveryMetadata`, `cancelAppointmentBySlipCode`, `listAppointments`, `listAppointmentHistoryByPhone`, `updateAppointmentStatus`, `deleteAppointmentRecord` (enforces `payments` `ON DELETE RESTRICT`).
  - Desk Auth & Sessions: `getStoredDeskPasscodeHash`, `claimDeskPasscodeHash`, `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`.
- **`PortalRepository` (21 methods):**
  - Accounts & Auth: `syncConfiguredPortalAccounts`, `getPortalRoleSetupMode`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `getPortalAccountById`, `updatePortalAccountPermissions`.
  - Portal Sessions: `createPortalSessionRecord`, `resolveActivePortalSession`, `revokePortalSessionRecord`.
  - Clinical Records: `listClinicalRecordsForDate`, `getClinicalRecordByAppointmentId`, `upsertClinicalRecord`.
  - Payments & Audit: `getAppointmentBillingSnapshot`, `createPaymentRecord`, `correctPaymentRecord`, `processPaymentRefund`, `listPaymentRecords`, `summarizePayments`, `getPaymentById`, `getPaymentAuditTrail`, `listPatientSummaries`.
- **Transaction Boundaries:**
  - `SqliteTransactionContext`: Uses `BEGIN IMMEDIATE` + SQLite `db.isTransaction` savepoint guards (`AsyncLocalStorage` nested TX rejection).
  - `PostgresTransactionContext`: Acquires a single dedicated pool `PgClientLike` for `BEGIN ... COMMIT/ROLLBACK` (keeping session state pinned for Transaction Mode pooling) and enforces `SET LOCAL statement_timeout` inside transactions when needed rather than session startup parameters.

---

## 2. Authoritative SQLite Inventory (`read-only` inspection)

- **Discovered SQLite Databases in Workspace:** Only **1** database file exists: [`data/clinic-bookings.sqlite`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/data/clinic-bookings.sqlite) (`147,456` bytes; configurable via `BOOKINGS_DB_PATH`).
- **SQLite PRAGMAs:** `journal_mode = WAL`, `foreign_keys = ON`.
- **Tables & Observed Row Counts (`2026-12-13`):**

| Table | Row Count | Notes from Read-Only Inspection |
| :--- | :---: | :--- |
| `appointments` | `1` | `id='kdc-1796929968209-79e6'`, `status='cancelled'`, `visit_date='2026-12-16'`, `slot_start_minutes=840`, `clinic_notified=0`, `patient_notified=0`, ISO timestamps |
| `ip_daily_bookings` | `1` | `64`-char hex `ip_hash` (`3316b6d5f6df...`, SHA-256 legacy `kdc-ip:` format), `booking_date='2026-12-11'`, `count=1` |
| `desk_config` | `1` | `key='desk_passcode_hash'`, value length `168` (`scrypt:<32-hex-salt>:<128-hex-derived>`) |
| `desk_sessions` | `0` | Empty |
| `portal_accounts` | `0` | Empty |
| `portal_sessions` | `0` | Empty |
| `clinical_records` | `0` | Empty |
| `payments` | `0` | Empty |
| `payment_audit_log` | `0` | Empty |

- **SQLite Indexes (`11` named + autoindexes):** Matches all logical indexes needed by Clinic Desk, booking quotas, clinical lookup, payment receipt/idempotency uniqueness, and session expiration cleanup.
- **Note on Real Production Environments:** A live deployment host may contain populated operational rows in all 9 tables on disk (`BOOKINGS_DB_PATH`). Stage 6 migration tooling must assume arbitrary non-empty data volumes across all 9 tables, WAL sidecar files (`-wal`, `-shm`), active/historical edge cases, and legacy schema states.

---

## 3. Target PostgreSQL Schema Inventory (`supabase/migrations/0001..0005`)

Authoritative DDL resides in (applied sequentially out-of-band by DBA via `MIGRATION_DATABASE_URL`, before booting runtime containers with `DATABASE_URL` / `kdc_app`):
- [`supabase/migrations/0001_initial_schema.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql)
- [`supabase/migrations/0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql)
- [`supabase/migrations/0003_portals_and_payments.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0003_portals_and_payments.sql)
- [`supabase/migrations/0004_phase0_clinical_retention_fk.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0004_phase0_clinical_retention_fk.sql) *(Stage 8A Phase 0: `ON DELETE RESTRICT` on `clinical_records.appointment_id`)*
- [`supabase/migrations/0005_optional_patient_email.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0005_optional_patient_email.sql) *(Stage 7.3E: nullable `appointments.patient_email TEXT`)*

### 3.1 Tables, Primary Keys, Foreign Keys & Constraints
1. **`public.appointments`**
   - PK: `id TEXT`
   - Unique: `slip_code TEXT UNIQUE`, Partial Unique `idx_appointments_active_slot ON (visit_date, slot_start_minutes) WHERE status = 'confirmed'`
   - CHECKs: `status IN ('confirmed', 'completed', 'cancelled')`, `visit_date ~ '^\d{4}-\d{2}-\d{2}$'`, `slot_start_minutes BETWEEN 0 AND 1439`
   - Typed columns: `patient_email TEXT` (nullable, added by `0005`), `slip_expires_at BIGINT`, `clinic_notified BOOLEAN`, `patient_notified BOOLEAN`, `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
2. **`public.ip_daily_bookings`**
   - PK: `(ip_hash, booking_date)`
   - CHECKs: `booking_date ~ '^\d{4}-\d{2}-\d{2}$'`, `count >= 0`
   - Typed: `updated_at TIMESTAMPTZ`
3. **`public.desk_config`**
   - PK: `key TEXT`
   - Typed: `updated_at TIMESTAMPTZ`
4. **`public.desk_sessions`**
   - PK: `session_id_hash TEXT`
   - Typed: `expires_at BIGINT`, `created_at TIMESTAMPTZ`
5. **`public.portal_accounts`**
   - PK: `id TEXT`, Unique CI indexes `idx_portal_accounts_username_lower` (`LOWER(username)`), `idx_portal_accounts_email_lower` (`LOWER(email) WHERE email IS NOT NULL AND email <> ''`)
   - CHECKs: `role IN ('staff', 'doctor')`
   - Typed: `active BOOLEAN`, `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
6. **`public.portal_sessions`**
   - PK: `session_id_hash TEXT`
   - FK: `account_id REFERENCES public.portal_accounts(id) ON DELETE CASCADE`
   - CHECK: `role IN ('staff', 'doctor')`, Typed: `expires_at BIGINT`, `created_at TIMESTAMPTZ`
7. **`public.clinical_records`**
   - PK: `id TEXT`, Unique: `appointment_id TEXT UNIQUE`
   - FK: `appointment_id REFERENCES public.appointments(id) ON DELETE RESTRICT` *(upgraded from `ON DELETE CASCADE` by `0004_phase0_clinical_retention_fk.sql`)*
   - Typed: `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
8. **`public.payments`**
   - PK: `id TEXT`, Unique: `receipt_number TEXT`, Unique: `idempotency_key TEXT`
   - FK: `appointment_id REFERENCES public.appointments(id) ON DELETE RESTRICT`
   - CHECKs: `total_bill_paise > 0`, `amount_paid_paise >= 0`, `outstanding_balance_paise >= 0`, `refunded_paise >= 0`, `payment_mode IN ('Cash', 'UPI', 'Card')`, `payment_status IN ('Paid', 'Partially Paid', 'Pending', 'Refunded')`, `recorded_by_role IN ('staff', 'doctor')`
   - Typed: `confirmed_received BOOLEAN`, `payment_at TIMESTAMPTZ`, `created_at TIMESTAMPTZ`, `updated_at TIMESTAMPTZ`
9. **`public.payment_audit_log`**
   - PK: `id TEXT`
   - FK: `payment_id REFERENCES public.payments(id) ON DELETE RESTRICT`
   - CHECK: `actor_role IN ('staff', 'doctor')`, Typed: `created_at TIMESTAMPTZ`

### 3.2 RLS & Role Matrix (`0002` & `0003`)
- All 9 tables have `ENABLE ROW LEVEL SECURITY`.
- `anon`, `authenticated`, and `PUBLIC` have zero table privileges and zero RLS policies (fail-closed PostgREST/Supabase JWT access).
- `kdc_app` (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`, `statement_timeout = '5000ms'`):
  - Full `SELECT, INSERT, UPDATE, DELETE` on `appointments`, `ip_daily_bookings`, `desk_sessions`, `portal_sessions`, `clinical_records`.
  - Restricted `SELECT, INSERT` on `desk_config` (NO `UPDATE`, NO `DELETE`).
  - Restricted `SELECT, INSERT, UPDATE` on `portal_accounts` (NO `DELETE`).
  - Restricted `SELECT, INSERT, UPDATE` on `payments` (NO `DELETE`).
  - Append-only `SELECT, INSERT` on `payment_audit_log` (NO `UPDATE`, NO `DELETE`).

---

## 4. Verification of Stage 5B Security Remediations (`DEF-01`..`DEF-04`)

| Control | Source Verification | Verified Behavior |
| :--- | :--- | :--- |
| **DEF-01** Startup Error Sanitization | [securityLogging.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/securityLogging.ts), [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L3031-L3033) | Top-level `.catch()` calls `formatSanitizedStartupError(err)`, stripping PEM certs/keys, connection URLs, userinfo, JWTs, `Bearer`/`Basic`, and secret key-value pairs while keeping `name`, `code`, redacted `cause`, `syscall`, `port`, `address`. |
| **DEF-02** Env Account Reconciliation | [portalSeedConfig.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/portalSeedConfig.ts), [portalDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts), [PostgresPortalRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts) | `syncConfiguredPortalAccounts` runs atomically on boot even when `seeds` is empty, deactivating omitted `acct-env-*` accounts (`active = FALSE`), deleting their `portal_sessions`, reactivating returning env accounts, and leaving manual/dev accounts intact. |
| **DEF-03** Distributed Rate Limiting | [rateLimiter.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/rateLimiter.ts), [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) | Uses `RedisRateLimiter` (zero-dependency `RespRedisClient` TCP/TLS RESP2) with atomic Lua sorted-set sliding-window + `PEXPIRE` TTL across replicas on all 5 endpoints; configurable `RATE_LIMIT_FAIL_CLOSED`; sanitized throttled error logging. |
| **DEF-04** Retention Coordination | [retentionScheduler.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/retentionScheduler.ts), [PostgresDatabaseRuntime.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresDatabaseRuntime.ts#L194-L200) | `PostgresDatabaseRuntime.purgeExpiredRecords()` uses `pg_try_advisory_xact_lock(4, 194827361)`; `RetentionScheduler` adds single-flight guard, `0..60s` jitter, `RETENTION_ENABLED`, and Redis execution/cooldown lease (`kdc:retention:lock` + `kdc:retention:cooldown`). |

---

## 5. Additional Technical Review — Critical Architectural Findings

Deep code inspection uncovered **five concrete operational nuances and boundaries** that must be accounted for in Stage 6:

1. **PG Advisory Lock (`pg_try_advisory_xact_lock`) Does NOT Enforce Cooldown Without Redis:**
   - Because `pg_try_advisory_xact_lock(4, 194827361)` is transaction-scoped, it releases immediately on `COMMIT`/`ROLLBACK`. It prevents *simultaneous overlapping* retention sweeps across replicas, **not** sequential back-to-back sweeps separated by seconds/minutes (e.g., rolling restarts when `REDIS_URL` is unset). Cross-replica cooldown (`~5.1h` on 6h interval) relies strictly on `RedisRetentionLeaseCoordinator` (`REDIS_URL` reachable).
2. **`runtime.init()` Initial Retention Sweep Bypasses `RetentionScheduler`:**
   - `initializeDatabaseRuntime()` calls `PostgresDatabaseRuntime.init()` -> `this.purgeExpiredRecords()` **before** `RetentionScheduler` / `RedisRetentionLeaseCoordinator` is wired in `server.ts`. During rolling multi-replica restarts, each booting container invokes `purgeExpiredRecords()` once (safe against concurrent collision via `pg_try_advisory_xact_lock`, though not skipped by Redis cooldown). Setting `RETENTION_ENABLED=false` disables the periodic timer, **not** the initial `init()` purge call! During migration, this means **historical appointments WITH linked `payments` MUST be preserved** (already handled by `NOT EXISTS (SELECT 1 FROM payments ...)`), and **non-payment old appointments (`visit_date < cutoff`) will be purged on the first PG boot unless `RETENTION_DAYS` or cutover reconciliation accounts for them**.
3. **Redis `EXECUTION`/`ABORT` Fallback & TLS Testing Boundaries (`DEF-03`/`DEF-04`):**
   - Look at `RetentionScheduler.runOnce()` ([retentionScheduler.ts:214-221](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/retentionScheduler.ts#L214-L221)): if Redis throws during `tryAcquire()`, the scheduler logs a sanitized warning and falls back to executing `purgeFn()` guarded by PostgreSQL `pg_try_advisory_xact_lock`.
   - **`RespRedisClient` Limits & Unverified Paths:** `RespRedisClient` maintains a single persistent TCP/TLS socket (`EVAL` text per call, no `EVALSHA` cache, no Cluster `MOVED`/`ASK` or Sentinel support). Additionally, `tests/securityRemediation.test.ts` verified multi-instance HTTP rate limiting (`DEF-03`) against two real `server.ts` child processes over plain TCP RESP2, whereas `DEF-04` `RetentionScheduler` tests used a simulated `fakeNow` clock over plain TCP RESP2 — **live `rediss://` TLS (`REDIS_TLS_CA_CERT`) verification and Redis Cluster compatibility are not covered by local tests and MUST be verified against the staging managed Redis endpoint prior to production cutover**.
4. **Least-Privilege `kdc_app` Role CANNOT Serve as the Historical Data Migration Role:**
   - `kdc_app` has `SELECT, INSERT` only on `desk_config` (no `UPDATE`), no `DELETE` on `portal_accounts`/`payments`/`payment_audit_log`, `NOBYPASSRLS`, and `statement_timeout = '5000ms'`. Historical data migration requires idempotent upserts (including updating/reconciling `desk_config`, restoring historical `portal_accounts` status, and bypassing RLS cleanly in batch transactions), which **`kdc_app` cannot and must not perform**. Migration must run under a dedicated migration role / admin connection (`MIGRATION_DATABASE_URL`, e.g., `postgres` or a scoped `kdc_migrator` role used strictly offline/by CLI, never by the web server).
5. **Dual-Read IP Hashing (`ip_daily_bookings`) & Session Secret Coupling:**
   - SQLite (`bookingsDb.ts`) writes legacy SHA-256 hashes `sha256('kdc-ip:' + ip)` (`v1`), whereas PostgreSQL (`postgresCryptoHelpers.ts`) uses HMAC `v2` when `DESK_SESSION_SECRET` / `IP_HASH_SECRET` is configured and queries `[v2, v1]` via `SUM(count)`. Migrating `ip_daily_bookings` hashes verbatim works cleanly for active daily quota enforcement.
   - `appointments.slip_expires_at` / `/api/appointments/:id/pdf` tokens and `desk_sessions` / `portal_sessions` verification depend on `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, and `PORTAL_SESSION_SECRET` (or fallback HKDF from `DESK_SESSION_SECRET`). Rotating signing secrets during cutover invalidates active portal/desk sessions and signed PDF download links.
