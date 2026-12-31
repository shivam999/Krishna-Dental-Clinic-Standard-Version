# Phase 1.2 — Final Supabase (PostgreSQL) Migration Specification

**Document Status:** Authoritative Implementation Blueprint (Consolidates [`docs/SUPABASE_MIGRATION_ASSESSMENT.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md) and [`docs/SUPABASE_MIGRATION_DESIGN_VALIDATION.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_DESIGN_VALIDATION.md), incorporating all ten validated findings `VAL-01` through `VAL-10`)  
**Work Mode:** Strictly Read-Only Design Work — zero source files, tests, dependencies, SQL schemas, `.env` files, Git state, Supabase resources, or hosting infrastructure modified or provisioned.  
**Target Stack:** Existing Vite + React + TypeScript + Tailwind CSS v4 + Express application ([`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts)) deployed on Hostinger KVM VPS (Nginx + Node.js `>= 22.13`) backed by Supabase PostgreSQL.

---

## 0. Architectural Scope & Mandatory Safeguards

This specification governs the upcoming SQLite-to-Supabase PostgreSQL migration while enforcing strict non-regression boundaries:

- **Application & UI Preservation:** Preserve React, Express, existing routes, frontend UI/UX (`src/`), dual Dark Obsidian / Light Clinical Teal skins, clinic schedules ([`src/utils/bookingSchedule.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts)), cancellation workflows, PDF generation ([`src/utils/appointmentPdfDoc.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/appointmentPdfDoc.ts)), and REST API contracts.
- **Auth Preservation:** Preserve Clinic Desk passcode + server-verified `kdc_desk_session` authentication ([`server.ts:1102-1292`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1102-L1292)); do **not** replace it with Supabase Auth.
- **Zero Client-Side DB Exposure:** Never import `@supabase/supabase-js` into `src/` or expose `DATABASE_URL`, `IP_HASH_SECRET`, Root CA secrets, or `service_role` keys via `VITE_*` variables.
- **Strict Quota & Concurrency Parity:** Preserve `MAX_ACTIVE_BOOKINGS_PER_PHONE = 2`, `MAX_DAILY_BOOKINGS_PER_IP = 3`, `RATE_LIMIT_MAX_REQUESTS = 20 / 10 min`, `DESK_AUTH_MAX_ATTEMPTS = 12 / 15 min`, and `SLIP_TOKEN_TTL_MS = 30 days`.

---

## 1. PostgreSQL Schema and Indexes (4 Tables)

*Addresses baseline schema and `VAL-03`, `VAL-09`, `VAL-10`.*

### Design Decision
Provision `public.appointments`, `public.ip_daily_bookings`, `public.desk_config`, and `public.desk_sessions` owned by the migration admin role (`postgres`), preserving SQLite partial-unique slot mutual exclusion and domain checks while upgrading booleans to native `BOOLEAN` and epoch timestamps/audit timestamps safely.

### Reason
Explicit `CHECK` constraints enforce clinic schedule invariants at the database boundary, native `BOOLEAN` maps directly to JS booleans in `StoredAppointment`, and preserving `idx_appointments_active_slot` enforces single-booking-per-slot atomicity regardless of Express worker count. Keeping `visit_date` and `booking_date` as `TEXT` (`YYYY-MM-DD`) avoids PostgreSQL `DATE` parsing into local JS midnight objects.

### Relevant Source Files
- [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L144-L198) (current SQLite DDL and indexes)

### Implementation Steps
Create migration `supabase/migrations/0001_initial_schema.sql` executed as the migration owner (`postgres`):

```sql
CREATE TABLE IF NOT EXISTS public.appointments (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL DEFAULT 'confirmed'
    CHECK (status IN ('confirmed', 'completed', 'cancelled')),
  patient_name TEXT NOT NULL,
  patient_age TEXT,
  patient_gender TEXT,
  patient_phone TEXT NOT NULL,
  patient_city TEXT,
  patient_state TEXT,
  visit_reason TEXT NOT NULL,
  visit_date TEXT NOT NULL CHECK (visit_date ~ '^\d{4}-\d{2}-\d{2}$'),
  time_slot TEXT NOT NULL,
  slot_start_minutes INTEGER NOT NULL CHECK (slot_start_minutes BETWEEN 0 AND 1439),
  notes TEXT NOT NULL DEFAULT '',
  slip_code TEXT NOT NULL,
  slip_expires_at BIGINT NOT NULL,
  clinic_notified BOOLEAN NOT NULL DEFAULT FALSE,
  clinic_notify_channels TEXT NOT NULL DEFAULT '',
  patient_notified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT appointments_slip_code_key UNIQUE (slip_code)
);

-- Single confirmed booking per 30-min IST slot; cancelled/completed bookings free the slot
CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_active_slot
  ON public.appointments (visit_date, slot_start_minutes)
  WHERE status = 'confirmed';

CREATE INDEX IF NOT EXISTS idx_appointments_visit_date
  ON public.appointments (visit_date, slot_start_minutes);

CREATE INDEX IF NOT EXISTS idx_appointments_phone_status_date
  ON public.appointments (patient_phone, status, visit_date);

CREATE TABLE IF NOT EXISTS public.ip_daily_bookings (
  ip_hash TEXT NOT NULL,
  booking_date TEXT NOT NULL CHECK (booking_date ~ '^\d{4}-\d{2}-\d{2}$'),
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (ip_hash, booking_date)
);

CREATE TABLE IF NOT EXISTS public.desk_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.desk_sessions (
  session_id_hash TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_desk_sessions_expires_at
  ON public.desk_sessions (expires_at);
```

### Required Tests
- Verify DDL executes cleanly and idempotently on a clean PostgreSQL 15+ / Supabase instance.
- Verify constraint names (`appointments_pkey`, `appointments_slip_code_key`, `idx_appointments_active_slot`) match error-handler checks (Requirement 6).
- Verify two `'cancelled'` rows plus one `'confirmed'` row can coexist for the same `(visit_date, slot_start_minutes)`, while two `'confirmed'` rows fail with `SQLSTATE 23505` on `idx_appointments_active_slot`.

### Security Implications
Prevent malformed dates, out-of-range slot minutes, invalid statuses, and negative counters at the storage layer even against buggy internal calls.

---

## 2. Runtime Role `kdc_app`, `NOBYPASSRLS`, and Default-Deny Browser Access

*Addresses `VAL-04`.*

### Design Decision
Enable Row Level Security (RLS) on all four tables with **zero permissive policies for `anon` and `authenticated`**, revoke all table/public grants from `PUBLIC`, `anon`, and `authenticated`, and connect Express at runtime using a dedicated non-owner role **`kdc_app`** (`NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`) paired with explicit `TO kdc_app` policies. Never connect the Express runtime as `postgres` or with `BYPASSRLS`.

### Reason
In PostgreSQL, table owners (`postgres`) automatically bypass RLS unless `FORCE ROW LEVEL SECURITY` is applied, and `postgres` / `BYPASSRLS` hold global administrative scope across schemas (`auth`, `storage`, DDL). A non-owner `NOBYPASSRLS` role limits blast radius strictly to runtime DML on clinic tables while ensuring Supabase's PostgREST Data API (`anon` / `authenticated` JWTs) cannot read or write any table row.

### Relevant Source Files
- [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) (all server-to-DB endpoints)
- [`src/utils/bookingsApi.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts) (same-origin `/api/*` browser client)

### Implementation Steps
1. Provision security grants and RLS in `supabase/migrations/0002_rls_and_role.sql` (**BLOCKED on staging check** for custom Supavisor role login—see Unresolved Blockers):
   ```sql
   REVOKE ALL ON TABLE
     public.appointments,
     public.ip_daily_bookings,
     public.desk_config,
     public.desk_sessions
   FROM PUBLIC, anon, authenticated;

   ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.ip_daily_bookings ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.desk_config ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.desk_sessions ENABLE ROW LEVEL SECURITY;

   -- Dedicated runtime role (set secret password exclusively via secure server config)
   CREATE ROLE kdc_app WITH LOGIN PASSWORD '<runtime-password>'
     NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

   GRANT USAGE ON SCHEMA public TO kdc_app;
   GRANT SELECT, INSERT, UPDATE, DELETE ON
     public.appointments,
     public.ip_daily_bookings,
     public.desk_sessions
     TO kdc_app;
   -- Grant desk_config only if needed for non-production local setup; omit or keep read-only in strict prod
   GRANT SELECT, INSERT ON public.desk_config TO kdc_app;

   CREATE POLICY kdc_app_appointments_rw ON public.appointments
     FOR ALL TO kdc_app USING (true) WITH CHECK (true);
   CREATE POLICY kdc_app_ip_daily_rw ON public.ip_daily_bookings
     FOR ALL TO kdc_app USING (true) WITH CHECK (true);
   CREATE POLICY kdc_app_desk_sessions_rw ON public.desk_sessions
     FOR ALL TO kdc_app USING (true) WITH CHECK (true);
   CREATE POLICY kdc_app_desk_config_rw ON public.desk_config
     FOR ALL TO kdc_app USING (true) WITH CHECK (true);
   ```
2. Optionally remove `public` from exposed PostgREST schemas in Supabase API Settings if no Supabase Client SDK calls are used.
3. Preserve Express-layer security responsibilities: staff passcode verification, `kdc_desk_session` cookie validation, CSRF checks (`hasCrossOriginCookieCsrfRisk`, `isSameOriginPost`), HTTP rate limiting, slip capability checks, and sanitized logging.

### Required Tests
- **RLS Negative Test:** Connect or invoke PostgREST/SQL as `anon` and `authenticated` roles across all 4 tables (`SELECT`, `INSERT`, `UPDATE`, `DELETE`) and verify 0 rows returned / permission denied (`42501`).
- **Least-Privilege Negative Test:** Verify `kdc_app` cannot execute `DROP TABLE`, `ALTER TABLE`, `TRUNCATE`, or read `auth.users`.
- **Fallback Verification:** Confirm `kdc_app` successfully completes booking, availability, Desk CRUD, session verification, and purge queries under RLS without `BYPASSRLS`.

### Security Implications
Even if the Supabase project URL or `anon` JWT key becomes known, patient PII (`appointments`), capability `slip_code` values, hashed IPs, and `desk_sessions` remain inaccessible outside the authenticated Express backend.

---

## 3. Supabase Connection, Root CA TLS Verification, and Pooler Compatibility

*Addresses `VAL-02`, `VAL-05`, `VAL-08`.*

### Design Decision
Use `pg` (`node-postgres`) `Pool` connecting over IPv4 via **Supabase Supavisor** (`Transaction Mode :6543` preferred, or `Session Mode :5432` if verified for concurrency) with **strict Root CA TLS verification** (`ssl: { ca: <Supabase Root CA>, rejectUnauthorized: true }`), **unnamed parameterized queries only** (no `name:` property), bounded pool timeouts, and a mandatory `pool.on('error')` handler.

### Reason
- Direct Supabase connections (`:5432` on `db.<ref>.supabase.co`) require IPv6 unless the paid IPv4 add-on is provisioned; Supavisor provides IPv4 egress for Hostinger VPS.
- `node-postgres` throws `SELF_SIGNED_CERT_IN_CHAIN` against Supabase's SSL chain unless the Supabase Root CA is supplied via `ssl.ca`, and passing an `ssl` config object overrides `?sslmode=` URL query parameters.
- Supavisor Transaction Mode (`:6543`) rejects session-pinned named prepared statements (`name: '...'`) and session-level `SET`/`LISTEN`/temp tables, whereas unnamed parameterized `$1` queries and transaction-scoped `pg_advisory_xact_lock` execute safely.
- Idle WAN connections dropped by remote poolers emit an unhandled `'error'` event on `pg.Pool` that crashes Node if `pool.on('error')` is missing.

### Relevant Source Files
- [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) (connection lifecycle)
- [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L50-L209) (startup env validation)

### Implementation Steps
1. Validate required production environment configuration at startup (`NODE_ENV === 'production'`):
   - `DATABASE_URL` (valid `postgres://` or `postgresql://` URL, never logged).
   - Root CA PEM loaded from `SUPABASE_DB_CA_PATH` (filesystem path to downloaded `supabase-root.crt`) or `SUPABASE_DB_CA_CERT` (PEM string); fail startup cleanly in production if missing or invalid rather than falling back to `rejectUnauthorized: false`.
2. Instantiate `new Pool({ connectionString, ssl: { ca, rejectUnauthorized: true }, max: 5, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, statement_timeout: 5000 })` — strip conflicting `sslmode=` params or supply `ssl` object consistently with explicit CA.
3. Attach non-fatal idle client error listener:
   ```ts
   pool.on('error', (err) => {
     const safeName = err instanceof Error ? err.name : 'PoolError';
     console.error(`[DB POOL ERROR] Idle client error (${safeName})`);
   });
   ```
4. Enforce code rule/lint check: **never** pass `name:` to `pool.query(...)` or `client.query(...)`, and **never** use session-scoped SQL (`SET`, `PREPARE`, `LISTEN`, `pg_advisory_lock`).
5. On Hostinger KVM VPS, run Nginx on `127.0.0.1` (`HOST=127.0.0.1`, `TRUST_PROXY=loopback`); avoid Hostinger Managed Node.js Web Hosting (idle spin-downs break `retentionTimer` and unverified proxy CIDRs collapse client IPs onto one proxy address). *(Exact pooler host/port and CA artifact remain `BLOCKED` pending Supabase project provisioning.)*

### Required Tests
- TLS handshake test verifying `rejectUnauthorized: true` succeeds with Supabase Root CA and fails cleanly when CA is invalid/mismatched.
- Repeated multi-query execution stress test against Supavisor Transaction Mode (`:6543`) confirming zero `prepared statement ... already exists / does not exist` errors.
- Simulated idle socket reset verifying `pool.on('error')` logs without terminating the Express process.

### Security Implications
Full MITM protection (`rejectUnauthorized: true` with pinned Supabase Root CA), zero CSP exposure (`connect-src` unchanged since connections stay server-side), and resilient WAN connection recovery.

---

## 4. Async Database Repository Interface & Route/Middleware Conversion

*Addresses `VAL-07`, `VAL-08`.*

### Design Decision
Convert [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) from synchronous `DatabaseSync` exports to an asynchronous PostgreSQL repository API returning Promises while preserving all TypeScript DTO shapes (`StoredAppointment`, `CreateAppointmentRecordInput`, `SlotConflictError`) and adding explicit quota errors (`DailyIpLimitError`, `PhoneBookingLimitError`). Convert every DB-calling Express middleware, route handler, startup hook, health check, retention job, and shutdown hook in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) to `async`/`await` wrapped safely against unhandled rejections.

### Reason
[`server.ts:1987-1990`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1987-L1990) logs `[PROCESS ERROR] Unhandled promise rejection` **without** exiting (`SEC-4A-03`), contradicting [`SUPABASE_MIGRATION_ASSESSMENT.md:203`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L203). Any unawaited async call or unwrapped middleware rejection would either fail silently or leave HTTP requests hanging until socket timeout.

### Relevant Source Files
- [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L7-L602)
- [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1101-L1854,L1929-L2015)

### Implementation Steps
1. Export async repository functions from `server/bookingsDb.ts` (preserving exact return DTOs):
   - Lifecycle: `initBookingsDb()`, `checkBookingsDbHealth(timeoutMs?)`, `closeBookingsDb()`, `purgeExpiredRecords()`
   - Availability & Atomic Booking: `getBookedSlotMinutesForDate(visitDate)`, `bookAppointmentAtomically(...)`, `updateAppointmentDeliveryMetadata(id, meta)`
   - Slips: `getAppointmentBySlipCode(code)`, `resolveSlipCodeFromDb(code)`, `cancelAppointmentBySlipCode(code)`
   - Desk: `listAppointmentsForDesk(options)`, `updateAppointmentStatus(id, nextStatus)`, `deleteAppointmentRecord(id)`
   - Desk Auth/Sessions: `getDeskAuthMode` callers (`getStoredDeskPasscodeHash()`, `claimDeskPasscodeHash(passcode)`), `createDeskSessionRecord(hash, expiresAt)`, `hasActiveDeskSession(hash, nowMs)`, `revokeDeskSessionRecord(hash)`
2. Convert async helpers in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts):
   - `getDeskAuthMode()`, `verifyDeskPasscode()`, `issueDeskToken()`, `verifyDeskToken()` → `async`.
   - [`requireDeskAuth`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1265-L1292) → wrapped with [`asyncHandler`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1331-L1335) (with `await next()` or `next()` called strictly after auth passes) so DB errors pass to [`createCentralizedErrorHandler()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1914).
3. Wrap every synchronous DB route in `asyncHandler`:
   - `GET /healthz` ([`1337`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1337))
   - `GET /api/appointments/availability` ([`1403`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1403))
   - `GET /api/desk/auth-status` ([`1591`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1591))
   - `POST /api/desk/setup` ([`1617`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1617))
   - `POST /api/desk/login` ([`1655`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1655))
   - `POST /api/desk/logout` ([`1690`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1690))
   - `GET /api/desk/appointments` ([`1718`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1718))
   - `PATCH /api/desk/appointments/:id` ([`1742`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1742))
   - `DELETE /api/desk/appointments/:id` ([`1767`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1767))
   - `GET /slip/:code` ([`1784`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1784))
   - `GET /slip/:code/cancel` ([`1811`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1811))
   - `POST /slip/:code/cancel` ([`1826`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1826))
   *(Routes `POST /api/appointments`, `GET /slip/:code/pdf`, and `GET /api/appointments/slip.pdf` already use `asyncHandler`, and simply `await` the async repository methods.)*
4. Update `retentionTimer` ([`1314-1320`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1314-L1320)) to `void (async () => { try { await purgeExpiredRecords(); } catch (err) { ... } })()` so async rejections are caught rather than escaping as `unhandledRejection`.

### Required Tests
- Simulate a DB connection outage on every route/middleware (especially `requireDeskAuth`, `/slip/:code/cancel`, `/healthz`, `/api/desk/logout`) and assert clean HTTP `500`/`503` via `createCentralizedErrorHandler` without hanging sockets or leaking stack traces/tokens.

### Security Implications
Prevents hung connections, silent middleware bypasses, and unlogged failures while preserving sanitized error output (`SEC-4A-01`, `SEC-4A-03`).

---

## 5. Atomic Booking Transactions & Advisory Lock Ordering

*Addresses `VAL-01`, `VAL-06`, `VAL-09`.*

### Design Decision
Replace the four separate SQLite calls in [`POST /api/appointments`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1428-L1479) (`getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`, `createAppointmentRecord`, `incrementDailyIpBookingCount`) with a single `bookAppointmentAtomically(...)` PostgreSQL transaction acquiring **two disjoint 2-argument advisory locks** in fixed hierarchical order (`namespace 1` IP/date → `namespace 2` patient phone). Keep outbound WhatsApp/Email HTTP alerts strictly outside the DB transaction.

### Reason
In single-threaded synchronous `node:sqlite`, check-then-act calls could not interleave; under `async` PostgreSQL, concurrent bookings for the same IP or mobile number can race between reads and writes. Using single-argument `pg_advisory_xact_lock(hashtext(...))` risks a 32-bit hash collision causing an AB-BA deadlock across concurrent transactions. Using two-argument `pg_advisory_xact_lock(ns, hashtext(...))` with `ns=1` always preceding `ns=2` establishes a strict global lock hierarchy (`(1, *) < (2, *)`) that cannot deadlock and releases automatically at `COMMIT`/`ROLLBACK` (Transaction Mode `:6543` compatible).

### Relevant Source Files
- [`server.ts:1417-1556`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1417-L1556)
- [`server/bookingsDb.ts:291-395`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L291-L395)

### Implementation Steps
Inside `bookAppointmentAtomically(params)`:
1. Compute `istClock = getIstClock()` once prior to transaction (`todayIst`, `minutesNowIst`), `ipHashes = computeIpHashes(params.clientIp)` (Requirement 9).
2. Acquire pooled client (`const client = await pool.connect()`), wrap in `try { await client.query('BEGIN'); ... } catch { await client.query('ROLLBACK'); throw err; } finally { client.release(); }`:
   - **Step A (Ordered Disjoint Advisory Locks):**
     ```sql
     SELECT pg_advisory_xact_lock(1, hashtext($1)); -- $1 = `${ipHashes.v2}:${todayIst}` (or normalized IP+date key)
     SELECT pg_advisory_xact_lock(2, hashtext($2)); -- $2 = input.patientPhone
     ```
     Wait: Lock key for IP should normalize across `ipHashes.v2` (which depends only on `clientIp`, deterministic for both `v1` and `v2` checks) + `todayIst`, so two concurrent requests from the same IP always take the same `(1, ...)` lock!
   - **Step B (Daily IP Quota Check — Dual `v2`/`v1` Transition):**
     Check `COALESCE(SUM(count), 0)::int` for `booking_date = $todayIst AND ip_hash IN ($v2, $v1)`. If `>= MAX_DAILY_BOOKINGS_PER_IP` (`3`), throw `DailyIpLimitError` (`ROLLBACK`, no increment).
   - **Step C (Active Future Phone Quota Check — Strict `>`):**
     Preserve exact operator from [`bookingsDb.ts:303`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L303):
     ```sql
     SELECT COUNT(*)::int AS total
     FROM public.appointments
     WHERE patient_phone = $1
       AND status = 'confirmed'
       AND (visit_date > $2 OR (visit_date = $2 AND slot_start_minutes > $3));
     ```
     If `>= MAX_ACTIVE_BOOKINGS_PER_PHONE` (`2`), throw `PhoneBookingLimitError` (`ROLLBACK`, no increment).
   - **Step D (Insert Appointment):**
     Insert into `public.appointments` (`clinic_notified = false`, `patient_notified = false`, `RETURNING *`). Map constraint errors precisely (Requirement 6).
   - **Step E (Increment Daily IP Counter Under `v2` Only Inside Same Txn):**
     ```sql
     INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count, updated_at)
     VALUES ($1, $2, 1, NOW())
     ON CONFLICT (ip_hash, booking_date)
     DO UPDATE SET count = public.ip_daily_bookings.count + 1, updated_at = NOW();
     ```
   - **Step F (`COMMIT` & External Alerts):**
     Commit transaction and release `client` immediately. Execute WhatsApp/Email `fetch` notifications afterwards and call `updateAppointmentDeliveryMetadata` (`server.ts:1549`).

### Required Tests
- Concurrent burst (`Promise.all` of 20 requests) targeting:
  1. Same `(visit_date, slot_start_minutes)` → strictly `1` succeeds (`201`), `19` fail (`409` or `429`), **zero** failed requests increment `ip_daily_bookings`.
  2. Same phone number across distinct slots → strictly `2` succeed (`201`), remainder receive `429 PHONE_BOOKING_LIMIT`.
  3. Same IP across distinct phones/slots → strictly `3` succeed (`201`), remainder receive `429 IP_DAILY_LIMIT`.
  4. Overlapping `(IP1/Phone2)` + `(IP2/Phone1)` + `(IP1/Phone1)` requests → verify zero PostgreSQL `40P01` deadlocks.

### Security Implications
Closes async quota-bypass race windows, guarantees failed/conflicted slots never consume daily IP quotas, and prevents slow third-party HTTP calls from starving the DB connection pool.

---

## 6. Exact PostgreSQL Error-to-HTTP Mapping

*Addresses `VAL-01`.*

### Design Decision
Inspect PostgreSQL `err.code` and `err.constraint` explicitly rather than matching generic `23505` or substring messages.

### Reason
`appointments` enforces three distinct uniqueness rules (`appointments_pkey`, `appointments_slip_code_key`, `idx_appointments_active_slot`). Mapping generic `23505` to `SlotConflictError` would falsely return `"This 30-minute slot was just booked..."` (`409`) if a caller reuses an existing `id` (`req.body.id`, [`server.ts:315-316`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L315-L316)) or if `slip_code` collides.

### Relevant Source Files
- [`server/bookingsDb.ts:380-389, 516-527`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L380-L389)
- [`server.ts:1480-1494, 1758-1765`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1480-L1494)

### Implementation Steps
| PostgreSQL Condition / Domain Error | Repository Error Thrown | HTTP Status & Payload (`server.ts`) |
| :--- | :--- | :--- |
| `err.code === '23505' && err.constraint === 'idx_appointments_active_slot'` (on `INSERT` or `PATCH` re-confirm) | `SlotConflictError` | `409` `{ error, code: 'SLOT_CONFLICT', bookedSlotMinutes }` (booking) or `409` `{ error }` (`PATCH`) |
| `err.code === '23505' && err.constraint === 'appointments_slip_code_key'` | Retry slip code generation (up to 3 attempts) or `Error` | `500` sanitized error if retries exhausted |
| `err.code === '23505' && err.constraint === 'appointments_pkey'` | `DuplicateAppointmentIdError` (or regenerate server `id` if duplicate client `id`) | `409` `{ error: 'An appointment with this reference ID already exists.' }` (never misleading `SLOT_CONFLICT`) |
| Daily IP count `>= 3` inside txn | `DailyIpLimitError` | `429` `{ error, code: 'IP_DAILY_LIMIT' }` |
| Future active phone count `>= 2` inside txn | `PhoneBookingLimitError` | `429` `{ error, code: 'PHONE_BOOKING_LIMIT' }` |
| `err.code === '57014'` (statement timeout) / `08*` (connection) / `53300` (too many conns) | Rethrow after `ROLLBACK` | `500`/`503` generic client message via `createCentralizedErrorHandler`, sanitized log via `getSafeLogPath` |

### Required Tests
- Inject duplicate `id` on `POST /api/appointments` and assert it does **not** return `SLOT_CONFLICT`.
- Trigger `idx_appointments_active_slot` collision on both `POST /api/appointments` and `PATCH /api/desk/appointments/:id` (restoring `'confirmed'` over a newly booked slot) and verify `409` + accurate `bookedSlotMinutes`.

### Security Implications
Prevents raw PostgreSQL error details, constraint metadata, or SQL payloads from leaking to clients.

---

## 7. PostgreSQL `BIGINT` and `TIMESTAMPTZ` Mapping

*Addresses `VAL-03`.*

### Design Decision
Store `slip_expires_at` (`appointments`) and `expires_at` (`desk_sessions`) as `BIGINT` epoch milliseconds and **explicitly parse `Number(row.*)` with `Number.isSafeInteger` validation** in DB mappers; store `created_at` and `updated_at` as `TIMESTAMPTZ` and normalize via `.toISOString()` in `mapRow()`. Keep `visit_date` and `booking_date` as `TEXT`.

### Reason
`node-postgres` returns PostgreSQL `BIGINT` (OID 20) as JS **`string`** by default. Without explicit `Number()` conversion, [`hasActiveDeskSession`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L590) (`typeof row.expires_at !== 'number'`) would treat **100% of active Desk sessions as invalid and delete them on read**, breaking Clinic Desk refresh persistence! Similarly, `pg` parses `TIMESTAMPTZ` into JS `Date` objects whereas `StoredAppointment` exposes `createdAt: string` and `updatedAt: string`.

### Relevant Source Files
- [`server/bookingsDb.ts:94-120, 415-423, 580-596`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L94-L120)

### Implementation Steps
1. Add helper `parsePgBigIntMs(value: unknown): number`: converts `string | number`, checks `Number.isFinite(n) && Number.isSafeInteger(n)`, throws if invalid. Apply to `row.slip_expires_at` and `row.expires_at`.
2. Add helper `parsePgTimestamptzIso(value: unknown): string`: if `value instanceof Date`, return `value.toISOString()`; otherwise parse string via `new Date(String(value)).toISOString()`.
3. Update `hasActiveDeskSession(sessionIdHash, nowMs)`: parse `expiresAt = parsePgBigIntMs(row.expires_at)` before comparing `expiresAt <= nowMs`.
4. Do **not** alter `pg.types.setTypeParser(20, ...)` globally without verifying no third-party code expects strings; explicit per-column helper coercion in `bookingsDb.ts` is explicit, localized, and type-safe.

### Required Tests
- Unit & integration test verifying `desk_sessions` creation followed by `hasActiveDeskSession` with OID-20 string values returned by real `pg` queries survives refresh and expires accurately at `expires_at <= nowMs`.
- Verify `StoredAppointment.createdAt`, `updatedAt`, and `slipExpiresAt` match exact JSON types (`string`, `string`, `number`) expected by [`src/utils/bookingsApi.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts#L165-L175).

### Security Implications
Prevents silent Desk session lockout and ensures accurate TTL enforcement for 24-hour staff sessions and 30-day capability slips.

---

## 8. `Asia/Kolkata` (IST) Date & Time Handling Without Host-TZ Dependencies

*Addresses `VAL-09`, `VAL-10`.*

### Design Decision
Preserve [`getIstClock()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L260-L279) UTC+05:30 arithmetic and explicit `TEXT` `'YYYY-MM-DD'` clinic dates; replace host-timezone-dependent `new Date(y, m - 1, d).getDay()` in [`isDateSunday()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L42-L47) with `new Date(Date.UTC(y, m - 1, d)).getUTCDay()`; preserve exact Unicode en-dash (`–`, U+2013) `time_slot` strings and strict `slot_start_minutes > $3` phone quota check ([`bookingsDb.ts:303`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L303)).

### Reason
PostgreSQL servers on Supabase run in `UTC`, while Hostinger VPS hosts may run in `UTC` or regional timezones. Relying on OS `TZ` (or `CURRENT_DATE` in Postgres SQL) would misclassify clinic closing times, Sunday hours, or same-day slot cutoffs around `18:30 UTC` (`00:00 IST`).

### Relevant Source Files
- [`server.ts:260-279, 373-422`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L260-L279)
- [`src/utils/bookingSchedule.ts:42-73`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L42-L73)
- [`server/bookingsDb.ts:255-307`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L255-L307)

### Implementation Steps
1. Pass explicit IST `todayIso` and `minutesNow` from `getIstClock()` into `bookAppointmentAtomically` and `purgeExpiredRecords()` (using IST `todayIso` minus `retentionDays` / `7 days` cleanly or explicit UTC millisecond cutoff `Date.now() - days * 86_400_000`).
2. Update [`isDateSunday(dateStr)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L42-L47) to compute weekday via `Date.UTC(y, m - 1, d)` + `.getUTCDay() === 0`.
3. Never use PostgreSQL `CURRENT_DATE` or `NOW()::date` for clinic scheduling, availability, or daily IP quotas; always pass Node's IST `visitDate` / `todayIso` parameters.

### Required Tests
- Execute test suite under `TZ=America/New_York`, `TZ=UTC`, and `TZ=Asia/Kolkata` around `18:29 UTC` / `18:31 UTC` and verify identical `todayIso`, Sunday schedule detection (`10:30 AM – 1:00 PM` & `2:00 PM – 3:00 PM`), and strict `slot_start_minutes > minutesNow` phone quota behavior.

### Security Implications
Prevents off-by-one-day schedule bypasses and ensures consistent quota resets at midnight IST.

---

## 9. Versioned HMAC IP Hashing with Non-Breaking Legacy Transition

*Addresses `VAL-09`, `VAL-10`.*

### Design Decision
Upgrade IP hashing in [`server/bookingsDb.ts:309-311`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L309-L311) from fixed-prefix `SHA-256('kdc-ip:' + ip)` (`v1`) to keyed HMAC-SHA256 `v2:<hex>` during migration, using a temporary non-breaking **dual-read (`v2` + `v1`) / write-`v2`-only** transition across the existing 7-day `ip_daily_bookings` retention lifecycle.

### Reason
Bare `SHA-256('kdc-ip:' + ip)` over IPv4 (`2^32` addresses) is trivially reversible via rainbow lookup if database dumps leak. Querying `ip_hash IN ($v2, $v1)` while inserting strictly into `$v2` preserves active same-day IP limits across cutover without retaining reversible `v1` hashes past the automatic 7-day purge ([`bookingsDb.ts:265`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L265)). *(Key source option `IP_HASH_SECRET` vs HKDF subkey from `DESK_SESSION_SECRET` is `BLOCKED` pending decision.)*

### Relevant Source Files
- [`server/bookingsDb.ts:265-275, 309-333`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L309-L333)

### Implementation Steps
1. Implement `computeIpHashes(ip: string): { v2: string; v1: string }`:
   - `v2 = 'v2:' + crypto.createHmac('sha256', ipHashSecret).update(ip).digest('hex')`
   - `v1 = crypto.createHash('sha256').update('kdc-ip:' + ip).digest('hex')`
2. Inside `bookAppointmentAtomically`:
   - Quota read sums `COALESCE(SUM(count), 0)::int` where `booking_date = $todayIst AND ip_hash IN ($v2, $v1)`.
   - Upsert writes/increments strictly `$v2`.
3. Retain `v1` legacy read for at least 7 days post-cutover (or skip migrating historical `v1` rows older than cutover `todayIso`, retiring `v1` code after cutover `todayIso` rolls past).

### Required Tests
- Pre-seed a `v1` unprefixed hash row with `count = 2` for `todayIst`; verify a booking from the same IP succeeds (`count` becomes `1` under `v2`, total `3`), and the next booking returns `429 IP_DAILY_LIMIT` without incrementing either row.
- Verify no raw IP or unprefixed `v1` hash is written on new bookings.

### Security Implications
Eliminates offline IPv4 reversal of database backups while maintaining anti-abuse parity across deployment.

---

## 10. Retention, Health Checks, Pool Error Handling, Shutdown, Startup Cleanup & Rejection Policy

*Addresses `VAL-07`, `VAL-08`, `VAL-10`.*

### Design Decision
Preserve `GET /healthz` (`Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`, zero internal details), bounded graceful HTTP drain (`8000 ms`), startup failure DB cleanup (`SEC-4A-02`), 6-hour background retention (`90 days` default appointments, `7 days` `ip_daily_bookings`, expired `desk_sessions`), and the `SEC-4A-03` `unhandledRejection` / `uncaughtException` policy — adapting each cleanly to asynchronous `pg.Pool` lifecycles.

### Reason
Matches all Phase 4A/4A.1 hardening guarantees (`verify-phase4a.cjs`, `securityLogging.test.ts`), fixes the `VAL-07` silent async rejection hazard in `retentionTimer`, and guarantees remote DB stalls cannot hang `/healthz` probes or `SIGTERM` exits.

### Relevant Source Files
- [`server.ts:1303-1350, 1929-2015`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1929-L2015)
- [`server/bookingsDb.ts:205-287`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L205-L287)

### Implementation Steps
1. **Health Check (`GET /healthz`, [`server.ts:1337-1350`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1337-L1350)):**
   `checkBookingsDbHealth()` executes `SELECT 1 AS ok` wrapped in a bounded `2000 ms` timeout (`Promise.race` + `AbortController`/timer cleanup). Return `200 { ok: true }` or `503 { ok: false }`. Never expose connection strings, hostnames, or stack traces.
2. **Retention Cleanup (`purgeExpiredRecords`):**
   Convert [`bookingsDb.ts:260-275`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L260-L275) (`90-day` clamped `7..3650` appointments, `7-day` `ip_daily_bookings`, `expires_at <= Date.now()` `desk_sessions`) to `async`, returning deleted appointment count from `result.rowCount`. Call inside `async () => { try { await purgeExpiredRecords(); } catch (err) { ... } }` inside the 6-hour `setInterval(...).unref()`.
3. **Graceful Shutdown & Startup Cleanup ([`server.ts:1932-2010`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1932-L2010)):**
   - Convert `finish()` inside `shutdownGracefully` to `async` calling `await closeBookingsDb()` **after** `server.close()` drains active HTTP requests (bounded `pool.end()` with a `3000 ms` race guard so a hung TCP pool never blocks `process.exit`).
   - In `startServer()`'s startup `catch`, await `closeBookingsDb()` before rethrowing (`SEC-4A-02`).
4. **Process Policy (`SEC-4A-03`):**
   Keep `process.on('unhandledRejection', ...)` non-terminating (logging sanitized `err.name` only) and `process.on('uncaughtException', ...)` calling `shutdownGracefully('uncaughtException', 1)` — safe because all Express async middlewares/routes use `asyncHandler` and `retentionTimer`/`pool.on('error')` catch errors explicitly.

### Required Tests
- Verify `GET /healthz` returns `200 { ok: true }` when DB is up and `503 { ok: false }` within `<= 2500 ms` when DB is closed or blackholed, with `Cache-Control: no-store`.
- Verify `SIGTERM` drains in-flight async bookings before calling `await pool.end()` and exits `0`.
- Verify startup failure after `initBookingsDb()` (`EADDRINUSE`) calls `await closeBookingsDb()` and exits `1`.

### Security Implications
Prevents stale health probes, hung deploys, DB connection leaks on failed starts, and token/PII exposure in process error logs.

---

## 11. Preservation of Booking IDs, Slip Codes, PDF Links, Self-Cancel & Desk Sessions

*Addresses `VAL-03`, `VAL-10`.*

### Design Decision
Preserve all external identifiers, capability token formats, URL schemes, PDF binary output, and staff auth cookies identically across SQLite and PostgreSQL.

### Reason
Patients holding printed/WhatsApp slips issued before migration must continue viewing `/slip/:code`, downloading `/slip/:code/pdf` or `/api/appointments/slip.pdf?token=...`, and self-cancelling via `/slip/:code/cancel` without broken links; staff on `/desk` stay authenticated if unexpired `desk_sessions` and `DESK_SESSION_SECRET` are preserved.

### Relevant Source Files
- [`server.ts:315-316, 442-457, 798-845, 1186-1246, 1784-1853`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1784-L1853)
- [`server/bookingsDb.ts:335-343, 415-461, 573-602`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L415-L461)

### Implementation Steps
- Preserve `appointments.id` format (`kdc-${Date.now()}-${2B hex}` or sanitized client `rawId`), `slip_code` format (`crypto.randomBytes(16).toString('base64url')` — 16 bytes / 22 chars validated against `/^[A-Za-z0-9_-]{12,40}$/`), and `SLIP_TOKEN_TTL_MS` (`30 days`).
- Preserve `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, `CLINIC_DESK_PASSCODE`, and `PUBLIC_APP_URL` values across cutover.
- Ensure `/slip/:code`, `/slip/:code/pdf`, `/slip/:code/cancel` (`GET` & CSRF-guarded `POST` 303 redirect), `/api/appointments/slip.pdf?token=...`, and `kdc_desk_session` (`Path=/api/desk; HttpOnly; SameSite=Lax; Secure`) routes remain byte-for-byte compatible.

### Required Tests
- E2E test validating pre-migration-style `id` (`kdc-...`) and 22-char `slip_code` resolve HTML slip (`200`), downloadable `application/pdf` (`200`), CSRF-enforced cancel (`403` cross-origin, `303` same-origin freeing slot in `availability`), stateless HMAC `?token=` PDF (`200`), and `/desk` refresh session cookie persistence.

### Security Implications
Maintains `noindex, nofollow` and `private, no-store` cache controls on all slip/PDF/Desk responses alongside `getSafeLogPath` redaction (`SEC-4A-01`).

---

## 12. SQLite-to-PostgreSQL Migration & Rollback Procedures

*Addresses `VAL-03`, `VAL-09`, `VAL-10`.*

### Design Decision
Execute a repeatable, idempotent one-shot ETL migration during a brief maintenance window (`scripts/migrate-sqlite-to-pg.ts` in Phase 2, **if existing SQLite data exists** — *currently `BLOCKED` pending data confirmation*), accompanied by verified count reconciliation and a bounded rollback procedure.

### Reason
Preserves historical appointments, active 30-day patient slips, 7-day IP records, and active 24-hour Desk sessions with zero duplicate/corrupted slot states.

### Relevant Source Files
- [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L139-L287) (WAL checkpoint, schema columns)

### Implementation Steps
1. **Pre-Cutover Freeze & Backup:**
   - Stop accepting writes on the SQLite service (graceful `SIGTERM` drain running `PRAGMA wal_checkpoint(TRUNCATE)`).
   - Archive verified backup of `data/clinic-bookings.sqlite` (`.sqlite`, `-wal`, `-shm`) off-host before running ETL.
2. **Schema & RLS Provisioning:**
   - Run `0001_initial_schema.sql` and `0002_rls_and_role.sql` as `postgres` on the target Supabase DB.
3. **One-Shot Idempotent ETL (`ON CONFLICT DO NOTHING` inside a PG transaction):**
   - **`appointments`:** Pre-check zero conflicting `'confirmed'` `(visit_date, slot_start_minutes)` duplicates; transform `0`/`1` → `false`/`true`, preserve UTF-8 `time_slot` en-dash `–`, keep `visit_date` as `TEXT`, cast `slip_expires_at` to `BIGINT`, `created_at`/`updated_at` to `TIMESTAMPTZ`.
   - **`ip_daily_bookings`:** Migrate active `booking_date >= istTodayIso` rows (or last `7 days`, retaining legacy `v1` hashes cleanly for dual-read expiry).
   - **`desk_config`:** Migrate only for non-production parity if needed (`CLINIC_DESK_PASSCODE` governs production).
   - **`desk_sessions`:** Migrate unexpired rows (`expires_at > Date.now()`) with `DESK_SESSION_SECRET` preserved.
4. **Verification Gate Before Traffic Cutover:**
   - Reconcile exact row counts (`appointments` grouped by `status`, active `desk_sessions`, `ip_daily_bookings`) between SQLite and PostgreSQL.
   - Smoke-test `/healthz`, `/api/appointments/availability`, an existing `/slip/:code` HTML/PDF, and `/desk` authentication against staging/new service before switching DNS/Nginx upstream.
5. **Rollback Procedure:**
   - **Pre-divergence / immediate rollback (first hours):** Revert Hostinger VPS runtime / Nginx upstream back to the preserved untouched SQLite archive (`BOOKINGS_DB_PATH`) if a critical production defect emerges before new Supabase bookings accrue.
   - **Post-cutover recovery:** Use PostgreSQL point-in-time / `pg_dump` backups; manual reconciliation if any dual-write split occurred.

### Required Tests
- Dry-run ETL against an anonymized fixture SQLite database containing `confirmed`, `completed`, and `cancelled` bookings, Unicode notes/en-dashes, active `desk_sessions`, and `ip_daily_bookings`; re-run ETL a second time to verify idempotency and exact row counts.

### Security Implications
ETL script reads SQLite read-only, runs over TLS with Root CA validation, never prints patient PII or secrets to stdout, and leaves archived SQLite files protected (`chmod 600` / encrypted backup).

---

## 13. Security, Concurrency, Integration & Production-Readiness Test Requirements

### Design Decision
Phase 2 implementation cannot be marked complete without automated passing proof across TypeScript compilation, Vite bundling, updated [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts), [`tests/securityLogging.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/securityLogging.test.ts), new PostgreSQL concurrency & RLS integration suites, and full dual-theme E2E verification.

### Required Test Matrix
1. **Static & Build Gates:** `npm run lint` (`tsc --noEmit`) and `npm run build` pass with zero errors and zero DB credentials bundled in `dist/`.
2. **PostgreSQL RLS & Least-Privilege Verification:** `anon` and `authenticated` roles denied (`42501`/0 rows) on all 4 tables; `kdc_app` succeeds on clinic CRUD and fails on DDL/`auth.*`.
3. **Supavisor Pooler & TLS Verification:** Connection over Transaction Mode (`:6543`) with pinned Supabase Root CA (`rejectUnauthorized: true`) succeeds without named-prepared-statement failures; `pool.on('error')` survives forced idle disconnect.
4. **Atomic Concurrency Suite:** Parallel `Promise.all` bursts prove strict 1-slot exclusivity (`idx_appointments_active_slot`), 2-active-future-phone cap (`>` operator), 3-daily-IP cap (dual `v2`/`v1`), clean rollback with zero IP increment on `409`, distinct `appointments_pkey` handling (`VAL-01`), and zero `40P01` deadlocks.
5. **Timezone, Coercion & Token Parity:** Under `TZ=America/New_York`, `TZ=UTC`, and `TZ=Asia/Kolkata`, verify `BIGINT` session persistence (`Number()`), `TIMESTAMPTZ` ISO strings, Sunday schedule, `/slip/:code*`, `/api/appointments/slip.pdf?token=...`, and `v2` HMAC IP transition.
6. **Lifecycle & Security Regression:** `GET /healthz` (`200` + bounded `2s` `503` timeout), `SIGTERM` drain + `pool.end()`, startup error DB cleanup, `SEC-4A-01` token redaction, and Desk auth/logout/refresh tests (`tests/deskAuth.test.ts`, `tests/securityLogging.test.ts`).
7. **Dual-Theme Production UI Smoke Check:** Playwright verification of Booking, Clinic Desk, and Home/Treatments/Awards/Vision/ShoutOut across Dark Obsidian and Light Clinical Teal skins.

---

## Unresolved Decisions (`BLOCKED` Until Confirmed)

The following five operational and credential decisions **remain `BLOCKED`** and must be confirmed by the project owner / target infrastructure before Phase 2 implementation begins. **No credentials, hostnames, ports, prices, or infrastructure settings have been invented.**

| ID | Blocked Decision | Impacted Specification Sections | Required Confirmation Input |
| :--- | :--- | :--- | :--- |
| **BLK-01** | **Supabase Custom Runtime-Role Authentication** | Section 2 (`kdc_app`) | Verify on a staging Supabase project whether Supavisor allows direct pooler login for custom role `kdc_app.<project-ref>` (`NOBYPASSRLS`) via SQL Editor `CREATE ROLE`, or document required Supabase pooler fallback posture. |
| **BLK-02** | **Exact Pooler Hostname, Port & Root CA Artifact** | Section 3 (TLS & Pooler) | Obtain exact Supabase Dashboard **Connect** hostname, selected mode/port (`:6543` Transaction Mode vs `:5432` Session Mode), and official `supabase-root.crt` CA file. |
| **BLK-03** | **Existing SQLite Data Migration Requirement** | Section 12 (ETL & Cutover) | Confirm whether existing `data/clinic-bookings.sqlite` contains live production bookings requiring ETL migration, or whether Supabase cutover starts fresh. |
| **BLK-04** | **IP Hash Secret Management** | Section 9 (`v2` HMAC) | Confirm whether to introduce a dedicated `IP_HASH_SECRET` (`>= 32` chars) env var or derive the key via HKDF-SHA256 from `DESK_SESSION_SECRET` (`'kdc-ip-daily-limit-v2'`). |
| **BLK-05** | **Cloudflare Proxy Usage** | Section 3 (Hostinger VPS Ingress) | Confirm whether Cloudflare HTTP proxy sits in front of Hostinger VPS Nginx; if enabled, configure Nginx `ngx_http_realip_module` (`set_real_ip_from`) or add verified Cloudflare CIDRs alongside `TRUST_PROXY=loopback`. |

---

## Final Decision Register

| Decision ID | Decision | Status | Traceability |
| :--- | :--- | :---: | :--- |
| **DEC-01** | Keep Express + `pg` (`Pool`) server-side architecture; zero `@supabase/supabase-js` or DB secrets in `src/`. | **FINALIZED** | Section 0, 3 |
| **DEC-02** | Map 4 SQLite tables 1:1 to PostgreSQL (`TEXT` ISO dates, `INTEGER` minutes, `BOOLEAN` flags, `BIGINT` epoch ms with `Number()`, `TIMESTAMPTZ` audit dates with `.toISOString()`). | **FINALIZED** | Section 1, 7 (`VAL-03`, `VAL-10`) |
| **DEC-03** | Enable RLS on all 4 tables with zero `anon`/`authenticated` policies + `REVOKE ALL`; connect Express as non-owner `kdc_app` (`NOBYPASSRLS`) rather than `postgres` or `BYPASSRLS`. | **FINALIZED** *(auth test `BLK-01`)* | Section 2 (`VAL-04`) |
| **DEC-04** | Connect via IPv4 Supavisor (`:6543` Transaction Mode preferred), pinned Supabase Root CA (`rejectUnauthorized: true`), unnamed parameterized queries only, and `pool.on('error')`. | **FINALIZED** *(host/CA `BLK-02`)* | Section 3 (`VAL-02`, `VAL-08`) |
| **DEC-05** | Wrap every async DB route, `requireDeskAuth`, `/healthz` (`2s` timeout), `retentionTimer`, and `closeBookingsDb` safely; preserve `SEC-4A-03` `unhandledRejection` logging behavior. | **FINALIZED** | Section 4, 10 (`VAL-07`) |
| **DEC-06** | Consolidate booking quotas + insert + IP increment inside one transaction using 2-argument ordered advisory locks `(1, ip+date)` → `(2, phone)` and strict `slot_start_minutes > $3`. | **FINALIZED** | Section 5 (`VAL-06`, `VAL-09`) |
| **DEC-07** | Inspect `err.code === '23505' && err.constraint === 'idx_appointments_active_slot'` for `409 SlotConflictError`; handle `appointments_pkey` and `appointments_slip_code_key` distinctly. | **FINALIZED** | Section 6 (`VAL-01`) |
| **DEC-08** | Keep IST calculations inside Node (`getIstClock`) and switch `isDateSunday()` to `Date.UTC` + `.getUTCDay()`. | **FINALIZED** | Section 8 (`VAL-10`) |
| **DEC-09** | Upgrade `ip_daily_bookings` hashing to `v2` keyed HMAC with dual-read (`v2` + legacy `v1`) transition over the 7-day purge window. | **FINALIZED** *(key source `BLK-04`)* | Section 9 (`VAL-09`) |
| **DEC-10** | Deploy on **Hostinger KVM VPS** (Node `>= 22.13`, `HOST=127.0.0.1`, local Nginx, `TRUST_PROXY=loopback`); avoid Managed Node.js Web Hosting due to idle spin-downs and unverified proxy CIDRs. | **FINALIZED** *(Cloudflare `BLK-05`)* | Section 3 (`VAL-05`) |
| **DEC-11** | Preserve `kdc-...` IDs, 22-char `slip_code` (30d TTL), stateless `?token=` HMAC PDFs, `/slip/:code/cancel`, and `/desk` `kdc_desk_session` cookies; execute verified ETL & rollback if live SQLite data exists (`BLK-03`). | **FINALIZED** | Section 11, 12 |
| **BLK-01..05** | Staging custom-role Supavisor test, exact Supabase pooler URL/port/Root CA, SQLite ETL scope, `IP_HASH_SECRET` vs HKDF choice, and Cloudflare proxy check. | **BLOCKED** | Unresolved Decisions |

---

*Strictly read-only Phase 1.2 design specification complete. Zero source code, tests, dependencies, SQL schemas, `.env` files, Git state, Supabase resources, or hosting setups were created or modified.*
