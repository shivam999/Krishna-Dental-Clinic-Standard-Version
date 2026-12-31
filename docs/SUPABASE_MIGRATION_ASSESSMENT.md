# Phase 1 — Supabase (PostgreSQL) Migration & Hostinger Node.js Compatibility Assessment

**Project:** Krishna Dental Clinic (Chilakaluripet, Andhra Pradesh)  
**Assessment Mode:** Strictly Read-Only Audit (zero files, dependencies, schemas, or configurations modified)  
**Target Stack Direction:** Preserve Vite + React + TypeScript + Tailwind CSS v4 + Express application; evaluate replacing local `node:sqlite` (`server/bookingsDb.ts`) with Supabase-managed PostgreSQL for deployment on Hostinger Node.js hosting.

---

## Executive Summary

The existing application keeps all persistence strictly encapsulated inside a single server-side module, [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts), accessed exclusively by [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) across four relational tables (`appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`). No React UI components (`src/`) or client-side code touch SQLite directly.

Migrating from Node's built-in synchronous `node:sqlite` (`DatabaseSync`) to Supabase PostgreSQL requires solving **five structural shifts**:

1. **Synchronous → Asynchronous Boundary:** Every function in [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) is synchronous (`DatabaseSync.prepare().get/all/run()`), whereas PostgreSQL drivers (`pg` or `postgres`) are asynchronous. Express handlers—especially [`requireDeskAuth`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1265-L1292), [`/api/desk/*`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1591-L1781), [`/slip/:code*`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1784-L1841), [`/healthz`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1331-L1348), retention cleanup, and shutdown—must transition safely to `async`/`await` without leaking unhandled promise rejections.
2. **Composite Booking Atomicity:** In [`POST /api/appointments`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1417-L1494), the partial unique slot index (`idx_appointments_active_slot`) guarantees single-slot exclusivity, but the per-IP daily quota (`MAX_DAILY_BOOKINGS_PER_IP = 3`) and active future phone limit (`MAX_ACTIVE_BOOKINGS_PER_PHONE = 2`) currently execute as separate pre-insert reads (`getDailyIpBookingCount`, `countActiveFutureBookingsForPhone`) followed by a post-insert write (`incrementDailyIpBookingCount`). Under async PostgreSQL concurrency, these must be consolidated into a single database transaction with transactional locking (`pg_advisory_xact_lock`) to eliminate race windows.
3. **Database Error Translation & Dialect Alignment:** SQLite `INTEGER` booleans (`0`/`1`), `INTEGER` millisecond timestamps (`slip_expires_at`, `expires_at`), `INSERT OR IGNORE`, `INSERT OR REPLACE`, and error message string matching (`'UNIQUE constraint failed'`) must map to native PostgreSQL `BOOLEAN`, `BIGINT`/`TIMESTAMPTZ`, `ON CONFLICT ... DO NOTHING / DO UPDATE`, and `SQLSTATE '23505'` constraint inspection (`err.code === '23505'`).
4. **Supabase Security & RLS Posture:** Because patients do not log into Supabase Auth and Clinic Desk uses custom server-verified passcodes and `kdc_desk_session` HMAC/DB cookies, the Express server should connect directly over TLS using a privileged Postgres connection string while enabling **Row Level Security (RLS) with zero public policies (default-deny)** on all four tables so Supabase's PostgREST Data API (`anon`/`authenticated` roles) cannot expose patient PII or Desk hashes.
5. **Hostinger + Supabase Networking (IPv4 vs. IPv6):** Supabase Direct Connection (`:5432`) resolves to IPv6 by default unless the paid IPv4 add-on is enabled. Because Hostinger Node.js environments typically connect over IPv4 and run behind Nginx/reverse proxies, production connections should target **Supabase Supavisor Session Pooler (`:5432`, IPv4)** or **Transaction Pooler (`:6543`, IPv4, with prepared statements disabled)**, paired with Hostinger **VPS** (recommended over Shared/Cloud managed Node hosting for long-lived Express processes, WebSocket/TLS stability, and explicit `TRUST_PROXY` configuration).

---

## 1. Complete SQLite Schema and Relationships

All schema DDL executes inside [`initBookingsDb()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L123-L214) using `node:sqlite` `DatabaseSync`. Database initialization configures three SQLite PRAGMAs at [`server/bookingsDb.ts:139-143`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L139-L143):
- `PRAGMA journal_mode = WAL;`
- `PRAGMA busy_timeout = 5000;`
- `PRAGMA foreign_keys = ON;`

### Table Inventory

| Table | Purpose | Source Lines | Relationships |
| --- | --- | --- | --- |
| `appointments` | Stores patient bookings, status lifecycle, capability slip tokens, and delivery flags. | [`server/bookingsDb.ts:144-165`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L144-L165) | Standalone entity (no foreign keys declared). |
| `ip_daily_bookings` | Daily hashed-IP online booking counters for abuse throttling (`MAX_DAILY_BOOKINGS_PER_IP = 3`). | [`server/bookingsDb.ts:177-183`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L177-L183) | Standalone; composite PK `(ip_hash, booking_date)`. |
| `desk_config` | Key-value store currently holding local dev `desk_passcode_hash` (`scrypt:<salt>:<64-hex>`). | [`server/bookingsDb.ts:185-189`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L185-L189) | Standalone KV table. |
| `desk_sessions` | Active hashed Clinic Desk session IDs (`kdc-desk-sid:<sid>`) with epoch-ms expiry. | [`server/bookingsDb.ts:191-198`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L191-L198) | Standalone; indexed by `expires_at`. |

### Exact Column & Index Definitions

1. **`appointments`** ([`server/bookingsDb.ts:144-175`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L144-L175)):
   - `id TEXT PRIMARY KEY` (e.g., `KDC-...`)
   - `status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'completed', 'cancelled'))`
   - `patient_name TEXT NOT NULL`
   - `patient_age TEXT` (nullable)
   - `patient_gender TEXT` (nullable)
   - `patient_phone TEXT NOT NULL`
   - `patient_city TEXT` (nullable)
   - `patient_state TEXT` (nullable)
   - `visit_reason TEXT NOT NULL`
   - `visit_date TEXT NOT NULL` (ISO `YYYY-MM-DD`)
   - `time_slot TEXT NOT NULL` (canonical label, e.g., `2:00 PM - 2:30 PM`)
   - `slot_start_minutes INTEGER NOT NULL` (minutes from midnight IST)
   - `notes TEXT NOT NULL DEFAULT ''`
   - `slip_code TEXT UNIQUE NOT NULL` (`crypto.randomBytes(18).toString('base64url')`, 24 chars, [`bookingsDb.ts:340-342`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L340-L342))
   - `slip_expires_at INTEGER NOT NULL` (Unix epoch milliseconds)
   - `clinic_notified INTEGER NOT NULL DEFAULT 0` (`0` or `1`)
   - `clinic_notify_channels TEXT NOT NULL DEFAULT ''` (comma-separated channels)
   - `patient_notified INTEGER NOT NULL DEFAULT 0` (`0` or `1`)
   - `created_at TEXT NOT NULL` (ISO-8601 UTC timestamp)
   - `updated_at TEXT NOT NULL` (ISO-8601 UTC timestamp)
   - **Indexes:**
     - `idx_appointments_active_slot`: `UNIQUE INDEX ON appointments (visit_date, slot_start_minutes) WHERE status = 'confirmed'` ([`167-169`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L167-L169))
     - `idx_appointments_visit_date`: `(visit_date, slot_start_minutes)` ([`171-172`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L171-L172))
     - `idx_appointments_phone_status_date`: `(patient_phone, status, visit_date)` ([`174-175`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L174-L175))

2. **`ip_daily_bookings`** ([`177-183`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L177-L183)):
   - `ip_hash TEXT NOT NULL`, `booking_date TEXT NOT NULL`, `count INTEGER NOT NULL DEFAULT 0`, `updated_at TEXT NOT NULL`, `PRIMARY KEY (ip_hash, booking_date)`

3. **`desk_config`** ([`185-189`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L185-L189)):
   - `key TEXT PRIMARY KEY`, `value TEXT NOT NULL`, `updated_at TEXT NOT NULL`

4. **`desk_sessions`** ([`191-198`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L191-L198)):
   - `session_id_hash TEXT PRIMARY KEY`, `expires_at INTEGER NOT NULL`, `created_at TEXT NOT NULL`
   - Index `idx_desk_sessions_expires_at` on `(expires_at)` ([`197-198`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L197-L198))

---

## 2. All SQLite-Specific Queries and Operations

Every database call in the codebase goes through exported helpers in [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts); [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) never executes raw SQL directly, and [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts#L8) is the only test file importing `DatabaseSync` directly (to seed/inspect expired sessions and stale config during integration tests).

| Function | File & Lines | SQLite Dialect Specifics | Postgres Conversion Impact |
| --- | --- | --- | --- |
| `initBookingsDb` / `getDb` | [`123-214`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L123-L214) | `DatabaseSync`, filesystem `mkdirSync`, `WAL` / `busy_timeout` / `foreign_keys` PRAGMAs | Replace with `Pool` initialization & schema verify/migration check |
| `checkBookingsDbHealth` | [`216-227`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L216-L227) | Synchronous `SELECT 1 AS ok` | `await pool.query('SELECT 1 AS ok')` with short query timeout |
| `closeBookingsDb` | [`229-260`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L229-L260) | `PRAGMA wal_checkpoint(TRUNCATE)` + synchronous `db.close()` | `await pool.end()` |
| `purgeExpiredRecords` | [`262-287`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L262-L287) | Deletes old `appointments`, `ip_daily_bookings`, and expired `desk_sessions` using `changes` count | `DELETE ...` returning `rowCount` |
| `getBookedSlotMinutesForDate` | [`289-297`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L289-L297) | `SELECT slot_start_minutes ... WHERE visit_date = ? AND status = 'confirmed'` | Parameterized `$1` |
| `countActiveFutureBookingsForPhone` | [`299-307`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L299-L307) | Boolean precedence `status = 'confirmed' AND (visit_date > ? OR (visit_date = ? AND slot_start_minutes >= ?))` | Standard SQL (`$1, $2, $3`) |
| `getDailyIpBookingCount` | [`313-321`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L313-L321) | Lookup `(ip_hash, booking_date)` | Parameterized `$1, $2` |
| `incrementDailyIpBookingCount` | [`323-338`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L323-L338) | `ON CONFLICT(ip_hash, booking_date) DO UPDATE SET count = count + 1, updated_at = excluded.updated_at` | Identical syntax in PostgreSQL (`EXCLUDED.updated_at`) |
| `createAppointmentRecord` | [`344-391`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L344-L391) | `INSERT INTO appointments (...)`, inspects `err.message.includes('UNIQUE constraint failed')` | Inspect PG `err.code === '23505'` & `err.constraint` |
| `updateAppointmentDeliveryMetadata` | [`393-414`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L393-L414) | Stores `clinicNotified ? 1 : 0`, `patientNotified ? 1 : 0` | Use native PostgreSQL `BOOLEAN` |
| `getAppointmentBySlipCode` | [`416-425`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L416-L425) | `WHERE slip_code = ? AND slip_expires_at > ?` (`Date.now()`) | Compare `slip_expires_at > $2` (`BIGINT` or `TIMESTAMPTZ`) |
| `cancelAppointmentBySlipCode` | [`427-441`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L427-L441) | Conditional update `WHERE slip_code = ? AND slip_expires_at > ?` then `SELECT` | Single `UPDATE ... RETURNING *` |
| `listAppointmentsForDesk` | [`443-489`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L443-L489) | Scopes `'day'`, `'upcoming'`, `'all'` sorted by `visit_date, slot_start_minutes, created_at` | Standard SQL (`$1`) |
| `updateAppointmentStatus` | [`491-528`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L491-L528) | Updates status; catches SQLite unique constraint if restoring `'confirmed'` onto occupied slot | Catch PG `23505` on `idx_appointments_active_slot` |
| `deleteAppointmentRecord` | [`530-535`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L530-L535) | `DELETE FROM appointments WHERE id = ?` checking `.changes > 0` | Check `result.rowCount > 0` |
| `getStoredDeskPasscodeHash` | [`537-547`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L537-L547) | `SELECT value FROM desk_config WHERE key = 'desk_passcode_hash'` | Standard SQL |
| `claimDeskPasscodeHash` | [`549-560`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L549-L560) | `INSERT OR IGNORE INTO desk_config ...`, returns `changes > 0` | `INSERT INTO desk_config ... ON CONFLICT (key) DO NOTHING` |
| `createDeskSessionRecord` | [`562-571`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L562-L571) | `INSERT OR REPLACE INTO desk_sessions ...` | `INSERT INTO desk_sessions ... ON CONFLICT (session_id_hash) DO UPDATE SET ...` |
| `hasActiveDeskSession` | [`573-597`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L573-L597) | Reads row; if `expires_at <= nowMs`, deletes row inside read path | `SELECT ... WHERE session_id_hash = $1 AND expires_at > $2` (+ optional cleanup) |
| `revokeDeskSessionRecord` | [`599-602`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L599-L602) | `DELETE FROM desk_sessions WHERE session_id_hash = ?` | Standard SQL |

---

## 3. Booking Transaction and Concurrency Behavior

The online booking creation flow in [`server.ts:1417-1588`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1417-L1588) executes these steps sequentially:

1. **In-memory sliding-window rate limit:** [`isRateLimited`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1419-L1425) (`book:<clientIp>`, max 20 attempts per 10 min).
2. **Daily IP quota check:** [`getDailyIpBookingCount`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1428-L1434) against `MAX_DAILY_BOOKINGS_PER_IP` (`3`, [`server.ts:215`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L215)).
3. **Input & schedule validation:** [`validateBookingInput`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1436) and [`validateClinicScheduleSlot`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1443).
4. **Active future phone limit check:** [`countActiveFutureBookingsForPhone`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1449-L1460) against `MAX_ACTIVE_BOOKINGS_PER_PHONE` (`2`, [`server.ts:214`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L214)).
5. **Appointment insertion:** [`createAppointmentRecord`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1464-L1478) catches [`SlotConflictError`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1481-L1490) (mapped from SQLite partial unique constraint failure on `(visit_date, slot_start_minutes) WHERE status = 'confirmed'`) and returns HTTP `409 Conflict` alongside refreshed `bookedSlotMinutes`.
6. **IP counter increment:** [`incrementDailyIpBookingCount`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1479) runs **only after** `createAppointmentRecord` succeeds (so failed slots do not consume daily IP quota).
7. **External WhatsApp/Email delivery & metadata update:** Runs asynchronously *after* booking commit ([`server.ts:1522-1553`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1522-L1553)), followed by [`updateAppointmentDeliveryMetadata`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1549).

### Concurrency Assessment
- **Single-Slot Race Protection:** Protected at the database layer by `idx_appointments_active_slot` (`WHERE status = 'confirmed'`), which remains enforceable in PostgreSQL.
- **Check-Then-Act Gap Under Async PostgreSQL:** Because SQLite `DatabaseSync` executes synchronously on the single Node event loop thread with no `await` points between step 2 (`getDailyIpBookingCount`), step 4 (`countActiveFutureBookingsForPhone`), step 5 (`createAppointmentRecord`), and step 6 (`incrementDailyIpBookingCount`), two bookings could not interleave in SQLite. Once these become `await`ed PostgreSQL queries, concurrent requests for the same phone number or same IP *can* interleave across network round-trips and exceed the `2`-phone or `3`-IP cap unless serialized inside a PostgreSQL transaction (see Section 13).
- **Safe Non-Transactional External Alerts:** Step 7 runs outside the DB lock intentionally; external HTTP timeouts (`AbortSignal.timeout(10000)` on email at [`server.ts:1087`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1087)) must **never** hold open a PostgreSQL database transaction or pool connection.

---

## 4. Availability and Cancellation Workflows

### Slot Availability (`GET /api/appointments/availability`)
- Handled at [`server.ts:1403-1414`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1403-L1414).
- Validates optional `?date=YYYY-MM-DD` (defaults to IST today via `getIstClock().todayIso`), queries [`getBookedSlotMinutesForDate(visitDate)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L289-L297), sets `Cache-Control: no-store`, and returns `{ visitDate, bookedSlotMinutes }` containing zero PII.
- Also returned alongside `201` booking responses ([`server.ts:1555`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1555)) and `409` slot conflicts ([`server.ts:1482`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1482)).

### Patient Self-Cancellation (`/slip/:code/cancel`)
- **`GET /slip/:code/cancel`** ([`server.ts:1811-1823`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1811-L1823)): Strictly read-only confirmation view; never mutates state. Fetches [`getAppointmentBySlipCode(code)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L416-L425).
- **`POST /slip/:code/cancel`** ([`server.ts:1826-1841`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1826-L1841)):
  - Enforces [`isSameOriginPost(req)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L565-L631) (CSRF defense).
  - Calls [`cancelAppointmentBySlipCode(code)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L427-L441), which updates `status = 'cancelled'` when `status != 'cancelled'` and `slip_expires_at > now`. Because `idx_appointments_active_slot` applies `WHERE status = 'confirmed'`, setting `status = 'cancelled'` immediately frees that `(visit_date, slot_start_minutes)` slot for subsequent bookings.
  - Redirects via `303 See Other` to `/slip/:code?cancelled=1`.

### Staff Status Management & Deletion (`/api/desk/appointments/:id`)
- **`PATCH /api/desk/appointments/:id`** ([`server.ts:1742-1765`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1742-L1765)): Transitions status among `'confirmed'`, `'completed'`, `'cancelled'`. Restoring `'confirmed'` on an already-booked slot catches `SlotConflictError` and returns `409` ([`bookingsDb.ts:517-525`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L517-L525); [`server.ts:1759-1762`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1759-L1762)).
- **`DELETE /api/desk/appointments/:id`** ([`server.ts:1767-1781`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1767-L1781)): Permanently deletes record from `appointments`.

---

## 5. Clinic Desk Authentication and Session Persistence

Authentication spans [`server.ts:1101-1292`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1101-L1292) and [`server.ts:1591-1716`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1591-L1716):

- **Passcode Resolution (`getDeskAuthMode` & `verifyDeskPasscode`):**
  - Production (`IS_PRODUCTION === true`): Requires `CLINIC_DESK_PASSCODE` env var ([`1103-1105`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1103-L1105)); if absent, mode is `'locked'` (`503`) and `POST /api/desk/setup` returns `404` ([`1617-1621`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1617-L1621)). Verified via SHA-256 + `crypto.timingSafeEqual` ([`1112-1117`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1112-L1117)).
  - Development (`IS_PRODUCTION === false`): Falls back to `desk_config` key `'desk_passcode_hash'` (`scrypt` salted hash) claimed via `/api/desk/setup` ([`1107-1123`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1107-L1123), [`1629-1645`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1629-L1645)).
- **Hybrid Signed Cookie + Server-Side Session Storage (`issueDeskToken` / `verifyDeskToken`):**
  - On login/setup, server generates a 24-byte random `sid`, hashes it (`SHA-256('kdc-desk-sid:' + sid)` at [`1129-1131`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1129-L1131)), persists `(session_id_hash, expires_at)` into `desk_sessions` (24h TTL = `DESK_TOKEN_TTL_MS`), signs `{ role: 'desk', sid, exp }` with HMAC-SHA256 (`DESK_SESSION_SECRET`), and sets cookie `kdc_desk_session` (`Path=/api/desk; HttpOnly; SameSite=Lax; Secure` when `IS_PRODUCTION || req.secure` at [`1153-1180`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1153-L1180)).
  - On refresh (`GET /api/desk/auth-status`) or API call (`requireDeskAuth`), token signature **and** `hasActiveDeskSession` DB row presence are verified ([`1238-1246`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1238-L1246)).
  - On `POST /api/desk/logout` ([`1690-1716`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1690-L1716)): Validates `hasCrossOriginCookieCsrfRisk`, executes `revokeDeskSessionRecord`, verifies `!hasActiveDeskSession` (returning `500` if revocation did not take effect), and clears cookie.

### Migration Impact
- Because `desk_sessions` will live in Supabase PostgreSQL, Desk sessions survive server restarts and horizontal Node instances automatically.
- `requireDeskAuth` ([`server.ts:1265`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1265)) is Express middleware that currently calls `verifyDeskToken` synchronously. During migration it **must** become `async` (`Promise<void>`) with `try { ... next(); } catch (err) { next(err); }` so transient PostgreSQL outages forward cleanly to `createCentralizedErrorHandler` instead of crashing Node.

---

## 6. PDF Generation and Slip-Token Validation

The backend uses `jsPDF` (`sendAppointmentSlipPdf` at [`server.ts:442-457`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L442-L457), calling [`buildAppointmentPdfDoc`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L9-L14) from `src/utils/appointmentPdfDoc.ts`) purely in-memory, returning `Buffer` with `Cache-Control: private, no-store` and `X-Robots-Tag: noindex, nofollow`.

Two verification paths exist:
1. **Stateful DB Slip Code (`/slip/:code`, `/slip/:code/pdf`, `/slip/:code/cancel`):** Looks up [`appointments.slip_code`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L416-L425) where `slip_expires_at > Date.now()` (`30 days` TTL via `SLIP_TOKEN_TTL_MS`). Supports live status display (`confirmed` / `completed` / `cancelled`) and self-cancellation. Note [`resolveSlipCodeFromDb`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1800) reads directly from SQLite via `getAppointmentBySlipCode` and returns `404` on invalid/expired codes.
2. **Stateless HMAC Slip Token (`GET /api/appointments/slip.pdf?token=...`):** Handled at [`server.ts:1843-1853`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1843-L1853) using [`verifySignedSlipToken`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L798-L833) signed with `PDF_SIGNING_SECRET`. Zero database queries are performed on this fallback route, so it requires **no changes** during PostgreSQL migration.

---

## 7. Rate Limiting and Client IP Handling

### Current Implementation
- **Short-Window Memory Limiter:** [`rateBuckets`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L222-L248) is a single-process in-memory `Map<string, number[]>` (pruned when size `> 5000`). Used for:
  - `book:<clientIp>`: max `20` requests per `10 min` ([`server.ts:212-213, 1419-1425`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1419-L1425)).
  - `desk-auth:<clientIp>`: max `12` requests per `15 min` ([`server.ts:216-217, 1623-1627, 1656-1660`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1656-L1660)).
- **Persistent Daily IP Quota:** `ip_daily_bookings` DB table hashes `ip_hash = SHA-256('kdc-ip:' + ip)` ([`bookingsDb.ts:309-311`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L309-L311)) and enforces `MAX_DAILY_BOOKINGS_PER_IP = 3` (`server.ts:215`).
- **Client IP Extraction:** [`getClientIp(req)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L541-L551) reads `req.ip || req.socket?.remoteAddress`, strips IPv4-mapped `::ffff:` prefixes, and relies on [`parseTrustProxyConfig(process.env.TRUST_PROXY)`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L103-L148) (`false` by default; accepts `'loopback'`, `'linklocal'`, `'uniquelocal'`, or explicit IP/CIDR entries—rejects `'true'` and arbitrary hop counts).

### Security & Migration Considerations
- Moving `ip_daily_bookings` to PostgreSQL preserves daily quota enforcement across server restarts and multi-worker instances.
- **Note on `'kdc-ip:'` unsalted hash (`bookingsDb.ts:310`):** IPv4 addresses (`2^32`) are trivially reversible via rainbow tables if the `ip_daily_bookings` table were ever leaked. Adding an optional HMAC key (e.g., keyed by `DESK_SESSION_SECRET` or a dedicated salt) or retaining short retention (`3 days`) keeps privacy risk low.
- **Reverse Proxy Alignment:** On Hostinger behind Nginx/reverse proxy, `TRUST_PROXY` MUST be configured accurately (e.g., `TRUST_PROXY=loopback` if Nginx is local on the VPS, or Hostinger's verified proxy IP/CIDR); otherwise `req.ip` collapses to `127.0.0.1` for *every* patient, exhausting `MAX_DAILY_BOOKINGS_PER_IP` after 3 total clinic bookings per day.

---

## 8. Retention and Cleanup Jobs

[`purgeExpiredRecords`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L262-L287) runs at two points in [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1307-L1318):
1. Immediately at startup inside `initBookingsDb()` ([`bookingsDb.ts:212`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L212), [`server.ts:1307`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1307)).
2. Every 6 hours via `setInterval` (`retentionTimer.unref()`, [`server.ts:1311-1318`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1311-L1318)).

**Retention Rules:**
- `appointments`: Deletes rows where `visit_date < cutoffDate` (`BOOKING_RETENTION_DAYS`, clamped `7..3650`, default `90`, [`bookingsDb.ts:63-69, 270-273`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L270-L273)).
- `ip_daily_bookings`: Deletes rows where `booking_date < ipCutoffDate` (last `3 days`, [`bookingsDb.ts:276-280`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L276-L280)).
- `desk_sessions`: Deletes expired sessions where `expires_at <= nowMs` ([`bookingsDb.ts:282-284`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L282-L284)).

### Migration Impact
- Wrap `purgeExpiredRecords()` inside `try / catch` inside the `setInterval` callback so a transient Supabase network blip every 6 hours logs a sanitized warning rather than emitting an unhandled promise rejection (which triggers `process.exit(1)` via the `unhandledRejection` handler at [`server.ts:1985-1992`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1985-L1992)).
- `retentionTimer.unref()` remains ideal for Hostinger VPS / single-process Node.js. (If deploying on Hostinger Shared/Cloud where Node spins down or runs multi-worker, add a Supabase `pg_cron` job or keep the idempotent Node interval with safe lockless `DELETE` queries.)

---

## 9. Health Checks and Graceful Shutdown

### Health Check (`GET /healthz`)
- Defined at [`server.ts:1331-1348`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1331-L1348).
- Sets `Cache-Control: no-store`.
- Calls [`checkBookingsDbHealth()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L216-L227) (`SELECT 1 AS ok`).
- Returns `200 { status: 'ok' }` or `503 { status: 'degraded' }` without exposing DB URLs, file paths, or error stacks.
- **PostgreSQL Adjustment:** Use `await checkBookingsDbHealth()` with an explicit short query timeout (e.g., `statement_timeout = 2000` ms or `Promise.race` with a 2s timer) so a half-open network socket to Supabase does not hang health probes indefinitely.

### Graceful Shutdown & Startup Cleanup
- Shutdown handler ([`server.ts:1933-1971`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1933-L1971)): On `SIGTERM`/`SIGINT`, closes HTTP server (`server.close()`), waits for active HTTP requests to drain up to `8000 ms`, calls `closeBookingsDb()`, and exits cleanly. Guarded by idempotent `shutdownInProgress` boolean.
- Startup failure cleanup ([`server.ts:1998-2010`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1998-L2010)): If `app.listen()` throws after `initBookingsDb()`, calls `closeBookingsDb()` before `process.exit(1)`.
- **PostgreSQL Adjustment:**
  - In SQLite, `closeBookingsDb()` ran `PRAGMA wal_checkpoint(TRUNCATE)` synchronously.
  - In PostgreSQL, `closeBookingsDb()` becomes `async closeBookingsDb(): Promise<void>` calling `await pool.end()` (with a bounded drain timeout, e.g., `3000 ms`, so shutdown cannot stall if a remote TCP socket hangs). Keep `await closeBookingsDb()` inside `shutdownGracefully` and the `startServer().catch(...)` startup failure handler.
  - Retain the `unhandledRejection` / `uncaughtException` fail-fast policy ([`server.ts:1973-1996`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1973-L1996)), while ensuring Express async routes always pass errors to `next(err)` via `asyncHandler`.

---

## 10. PostgreSQL Schema Mapping

Mapping SQLite types to strict PostgreSQL DDL preserves exact application invariants while improving type safety and indexing:

| SQLite Type & Usage | Recommended PostgreSQL Type | Rationale |
| --- | --- | --- |
| `TEXT` IDs / codes (`id`, `slip_code`, `ip_hash`, `session_id_hash`) | `TEXT` | Identical variable-length UTF-8 representation in PostgreSQL (no artificial `VARCHAR` penalty). |
| `status CHECK (...)` | `TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'completed', 'cancelled'))` | Preserves existing string union and avoids painful `CREATE TYPE ... ENUM` alters later. |
| `visit_date TEXT` (`YYYY-MM-DD`) | `TEXT` (with `CHECK (visit_date ~ '^\d{4}-\d{2}-\d{2}$')`) **or** `DATE` | Keeping `TEXT` (`YYYY-MM-DD`) avoids driver `Date`-object timezone shifting (`UTC` vs `IST`) when parsing JS `Date` objects; `TEXT` sorts identically in lexicographical ISO order. |
| `slot_start_minutes INTEGER` | `INTEGER` (`SMALLINT` also valid; `INTEGER` avoids driver edge cases) | Holds `0..1439` IST minutes cleanly. |
| `clinic_notified` / `patient_notified` (`0`/`1`) | `BOOLEAN NOT NULL DEFAULT FALSE` | Native boolean type mapped directly to JS `boolean` in `StoredAppointment`. |
| `slip_expires_at` / `expires_at` (`INTEGER` epoch ms) | `BIGINT NOT NULL` **or** `TIMESTAMPTZ NOT NULL` | **`BIGINT`** keeps 1:1 parity with `Date.now()` (`number` ms) across JS/TS (`verifyDeskToken`, `getAppointmentBySlipCode`), requiring zero timezone math; `TIMESTAMPTZ` is cleaner for SQL inspection (`NOW()`). `BIGINT` minimizes risk of DST/precision drift in Node epoch checks. |
| `created_at` / `updated_at` (`TEXT` ISO) | `TIMESTAMPTZ NOT NULL DEFAULT NOW()` | Maps cleanly to `.toISOString()` in Node while supporting native PG sorting/queries. |

### Proposed PostgreSQL DDL (`supabase/migrations/0001_initial_schema.sql`)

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
  slip_code TEXT UNIQUE NOT NULL,
  slip_expires_at BIGINT NOT NULL,
  clinic_notified BOOLEAN NOT NULL DEFAULT FALSE,
  clinic_notify_channels TEXT NOT NULL DEFAULT '',
  patient_notified BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Atomic slot lock: only one 'confirmed' appointment per (visit_date, slot_start_minutes)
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

---

## 11. Recommended Database Abstraction

Do **not** use the `@supabase/supabase-js` HTTP/PostgREST client as the primary booking persistence engine, because PostgREST does not support multi-statement interactive SQL transactions across checks + inserts without writing every step inside custom PL/pgSQL RPC functions.

Instead:
1. **Use direct PostgreSQL TCP pooling via `pg` (`node-postgres`) or `postgres` (`postgres.js`)** on the Express backend (`server/`).
   - **`pg` (`Pool`)** is the most mature choice for Express + TypeScript: explicit `pool.connect()` -> `BEGIN` / `COMMIT` / `ROLLBACK`, explicit SQLSTATE `23505` handling, works seamlessly with both Supabase Session Pooler (`5432`) and Transaction Pooler (`6543`—`pg` uses unnamed simple/extended queries by default without session-pinned prepared statement caching unless named explicitly).
2. **Keep the interface boundary clean** inside [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) (or split into `server/db/` interface + backend adapter if keeping temporary local SQLite dev fallback):
   - Export an async repository API (`initBookingsDb(): Promise<...>`, `bookAppointmentAtomically(...)`, `checkBookingsDbHealth(): Promise<...>`, `closeBookingsDb(): Promise<void>`, etc.) with unchanged TypeScript DTOs (`StoredAppointment`, `SlotConflictError`, plus explicit `DailyIpLimitError` / `PhoneBookingLimitError` thrown from the atomic transaction).
   - Keep zero PostgreSQL/SQL details leaking into `server.ts` HTTP handlers or `src/` React components.
3. **Configuration Variables (`DATABASE_URL`):**
   - Require `DATABASE_URL` (TLS enforced: `sslmode=require` / `ssl: { rejectUnauthorized: true }` or Supabase root CA bundle) in production, validated at startup alongside `PUBLIC_APP_URL`, `DESK_SESSION_SECRET`, `PDF_SIGNING_SECRET`, and `CLINIC_DESK_PASSCODE`.

---

## 12. Supabase RLS and Server-Side Security Model

Because **all** authentication, authorization, validation, and data access occur on the Node/Express server ([`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts)) and **never** in browser React code (`src/`):

1. **Enable RLS on all 4 tables with ZERO permissive policies for `anon` or `authenticated`:**
   ```sql
   ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.ip_daily_bookings ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.desk_config ENABLE ROW LEVEL SECURITY;
   ALTER TABLE public.desk_sessions ENABLE ROW LEVEL SECURITY;
   ```
   With RLS enabled and no policies created, Supabase's auto-generated PostgREST API (`/rest/v1/*`) and Realtime subscriptions **default-deny all reads and writes** using the public `anon` or `authenticated` JWT keys. Even if the Supabase project URL or `anon` key were ever exposed, patient phone numbers, names, `slip_code` bearer tokens, `desk_passcode_hash`, and `desk_sessions` remain completely inaccessible via HTTP Data API.
2. **Server Connection Role:**
   - Express connects directly to PostgreSQL over TLS (`DATABASE_URL`). If connecting as `postgres` (or `service_role`-equivalent owner), RLS is bypassed automatically for trusted server queries, OR even better for defense-in-depth, create a dedicated non-superuser DB role (e.g., `kdc_app`) granted only `SELECT, INSERT, UPDATE, DELETE` on these 4 tables (no `DROP`/`TRUNCATE`/schema DDL privileges at runtime) and explicit table policies or `BYPASSRLS`.
3. **Never expose `SUPABASE_SERVICE_ROLE_KEY` or `DATABASE_URL` to Vite (`VITE_*`):**
   - Vite only bundles `VITE_*` variables into client JS; keep all database credentials strictly server-side in `process.env`.
4. **Optionally disable Supabase Data API exposure:**
   - In Supabase Dashboard → API Settings, `public` schema can even be removed from exposed PostgREST schemas if nothing external uses Supabase Client SDKs, adding an extra layer of isolation.

---

## 13. Atomic Booking Implementation Strategy

To eliminate the check-then-act concurrency windows noted in Section 3, consolidate `getDailyIpBookingCount` + `countActiveFutureBookingsForPhone` + `createAppointmentRecord` + `incrementDailyIpBookingCount` into a single **`bookAppointmentAtomically`** PostgreSQL transaction inside the DB layer:

```ts
// Inside PostgreSQL transaction using pool.connect()
await client.query('BEGIN');
try {
  // 1. Serialize concurrent requests per (ip_hash + booking_date) and per patient_phone
  //    using transaction-scoped advisory locks (auto-released on COMMIT/ROLLBACK)
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('ip:' || $1 || ':' || $2))`,
    [ipHash, todayIst],
  );
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtext('phone:' || $1))`,
    [input.patientPhone],
  );

  // 2. Enforce daily IP quota inside the lock
  const ipRes = await client.query(
    `SELECT count FROM public.ip_daily_bookings WHERE ip_hash = $1 AND booking_date = $2`,
    [ipHash, todayIst],
  );
  if ((ipRes.rows[0]?.count ?? 0) >= maxDailyPerIp) {
    throw new DailyIpLimitError();
  }

  // 3. Enforce max active future bookings per phone inside the lock
  const phoneRes = await client.query(
    `SELECT COUNT(*)::int AS active_count
     FROM public.appointments
     WHERE patient_phone = $1
       AND status = 'confirmed'
       AND (visit_date > $2 OR (visit_date = $2 AND slot_start_minutes >= $3))`,
    [input.patientPhone, todayIst, minutesNowIst],
  );
  if (phoneRes.rows[0].active_count >= maxActivePerPhone) {
    throw new PhoneBookingLimitError();
  }

  // 4. Insert appointment (protected by partial unique index idx_appointments_active_slot)
  //    Catch PG SQLSTATE '23505' -> throw new SlotConflictError(...)
  const insertRes = await client.query(`INSERT INTO public.appointments (...) VALUES (...) RETURNING *`, [...]);

  // 5. Increment IP daily counter inside the same transaction
  await client.query(
    `INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count, updated_at)
     VALUES ($1, $2, 1, NOW())
     ON CONFLICT (ip_hash, booking_date)
     DO UPDATE SET count = public.ip_daily_bookings.count + 1, updated_at = NOW()`,
    [ipHash, todayIst],
  );

  await client.query('COMMIT');
  return mapRowToStoredAppointment(insertRes.rows[0]);
} catch (err) {
  await client.query('ROLLBACK');
  throw err;
} finally {
  client.release();
}
```

### Key Properties of This Strategy
- **Zero Race Windows:** Even if 50 concurrent requests hit `POST /api/appointments` simultaneously for the same phone number, same IP, or same time slot, advisory locks (`pg_advisory_xact_lock`) serialize identical-phone / identical-IP checks cleanly without table-wide locking (`SERIALIZABLE` retry loops are not needed, and unrelated patients booking different slots do not block one another).
- **Transaction-Pooler Compatible:** `pg_advisory_xact_lock` is transaction-scoped (not session-scoped like `pg_advisory_lock`), so it works safely with both Supabase Session Pooler (`5432`) and Transaction Pooler (`6543`).
- **Clean Error Mapping:** PostgreSQL unique violation error `err.code === '23505'` on `idx_appointments_active_slot` maps deterministically to `SlotConflictError` → HTTP `409 Conflict`, rolling back the IP increment automatically so conflicted patients are not penalized.

---

## 14. SQLite-to-PostgreSQL Migration Strategy

If existing production/staging SQLite data must be preserved during cutover:

1. **Pre-Migration Preparation (Maintenance Window):**
   - Put existing service into brief read-only/maintenance mode (or drain Node server gracefully so SQLite WAL flushes cleanly via `PRAGMA wal_checkpoint(TRUNCATE)`).
   - Take a verified filesystem backup copy of `krishna-dental.sqlite` (`.sqlite` + `-wal` + `-shm` or `VACUUM INTO`).
2. **Provision Supabase Schema:**
   - Apply `0001_initial_schema.sql` (Section 10) and enable default-deny RLS policies (Section 12) on the empty Supabase database.
3. **One-Shot ETL Script (`scripts/migrate-sqlite-to-pg.ts` — future phase):**
   - Read from SQLite in read-only mode and insert inside a PostgreSQL transaction using `ON CONFLICT DO NOTHING` (idempotent reruns):
     - **`appointments`:** Preserve exact `id` (`KDC-...`), `slip_code`, `slip_expires_at`, `visit_date`, `time_slot`, `slot_start_minutes`, `status`, and convert `clinic_notified` / `patient_notified` (`0`/`1` → `false`/`true`) and `created_at` / `updated_at` (`TEXT` ISO → `TIMESTAMPTZ`). Validating that no duplicate `(visit_date, slot_start_minutes) WHERE status = 'confirmed'` rows exist before insertion ensures `idx_appointments_active_slot` succeeds without error.
     - **`ip_daily_bookings`:** Migrate recent rows (`booking_date >= today - 3 days`); convert `updated_at` to `TIMESTAMPTZ`.
     - **`desk_config`:** Migrate local config only if needed in non-production environments (production relies on `CLINIC_DESK_PASSCODE` env var).
     - **`desk_sessions`:** Optional—migrate unexpired rows (`expires_at > Date.now()`) if zero-relogin continuity is desired across cutover, **provided `DESK_SESSION_SECRET` stays unchanged** across old and new servers (otherwise existing HMAC cookies fail verification cleanly and prompt `/desk` re-login).
4. **Post-Load Verification:**
   - Compare row counts (`appointments` by `status`, active `desk_sessions`, recent `ip_daily_bookings`).
   - Spot-check existing active `/slip/:code` HTML rendering, `/slip/:code/pdf` export, and `/api/appointments/availability` against historical SQLite counts before cutting DNS/traffic over.
5. **Rollback Plan:**
   - Keep the pre-cutover SQLite file archived untouched during the burn-in window (`48–72 hours`). Any immediate rollback within minutes of cutover before new bookings diverge can revert to SQLite; post-cutover, PostgreSQL logical backups (`pg_dump`) + Supabase Point-in-Time Recovery (if Pro) / daily snapshots serve as system of record.

---

## 15. Hostinger Node.js Compatibility Requirements

Deploying the migrated Express + Vite + Supabase PostgreSQL application to **Hostinger** requires aligning hosting tier, Node runtime, Supabase IPv4 networking, and Express security headers:

1. **Hosting Tier Selection (VPS vs. Shared/Cloud Node.js App Hosting):**
   - **Recommended: Hostinger KVM VPS (Ubuntu/Debian + Nginx + systemd/PM2).** Express runs continuously (`npm run start`), maintains a warm PostgreSQL `pg.Pool` (`max: 5–10`), runs the 6-hour `retentionTimer` cleanly, handles graceful `SIGTERM`/`SIGINT` drain, and gives full control over Node `22.13+`, Nginx reverse-proxy headers, and `TRUST_PROXY` CIDR configuration.
   - **Hostinger Managed/Shared Node.js Web Hosting Caveats:** Shared Node plans rely on Passenger/process-sleeping or restart containers aggressively on idle, have lower outbound connection/process ceilings, and do not guarantee long-lived background timers (`retentionTimer`). If using managed Node hosting rather than VPS, disable long-lived pool idle assumptions (small `max: 3–5`, `idleTimeoutMillis: 15000`) and run DB retention via Supabase `pg_cron` rather than relying solely on Node `setInterval`.
2. **Node.js Version Compatibility:**
   - [`package.json`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/package.json#L33-L35) specifies `"engines": { "node": ">=22.13" }`, and `.node-version` pins `22.13`. Ensure Hostinger's active Node version is `>= 22.13` (Node 22 LTS). Once `node:sqlite` is replaced by `pg`, runtime compatibility also no longer depends on Node 22's experimental `node:sqlite` flag/API, though keeping Node 22 LTS aligns with [`package.json`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/package.json#L33-L35).
   - **Important `tsx` Note:** [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) runs via `tsx` (`package.json` `start` script). Verify Hostinger build (`npm ci && npm run build`) installs runtime dependencies (`tsx`, `cross-env`, `express`, `jspdf`, `pg`) cleanly within container RAM limits.
3. **Host & Port Binding (`HOST`, `PORT`):**
   - [`server.ts:54-76`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L54-L76) defaults `HOST` to `127.0.0.1` and `PORT` to `process.env.PORT || 3000`.
   - On Hostinger VPS behind local Nginx (`proxy_pass http://127.0.0.1:3000`), keeping `HOST=127.0.0.1` is ideal and prevents bypassing Nginx. On Hostinger Managed Node/Docker containers expecting `0.0.0.0`, set `HOST=0.0.0.0` explicitly.
4. **Reverse Proxy & `TRUST_PROXY` (`server.ts:103-148`):**
   - Because `server.ts` enforces strict `TRUST_PROXY` validation (default `false`; rejects `true` and hop counts):
     - Behind local Nginx on Hostinger VPS: set **`TRUST_PROXY=loopback`** and configure Nginx to pass `X-Forwarded-For` (`$proxy_add_x_forwarded_for`), `X-Forwarded-Proto` (`$scheme`), and `Host`.
     - Behind Cloudflare + Hostinger VPS: set `TRUST_PROXY` to `loopback` *plus* Cloudflare's documented proxy IPv4/IPv6 CIDRs (or restore real client IP in Nginx `set_real_ip_from` first so `TRUST_PROXY=loopback` sees the real client IP safely).
     - Failing to configure `TRUST_PROXY` behind Nginx causes `req.secure` to be false, breaks client IP distinction in `ip_daily_bookings` (all bookings share `127.0.0.1`), and hits the 3-bookings/day IP cap across unrelated clinic patients.
5. **Supabase IPv4 vs. IPv6 Networking (Critical for Hostinger):**
   - Supabase **Direct Connection** (`db.<project-ref>.supabase.co:5432`) resolves to **IPv6 only** unless Supabase's paid IPv4 add-on is purchased. Many Hostinger VPS and shared containers use IPv4-only egress (`ENETUNREACH` on IPv6).
   - **Required Fix:** Connect using Supabase's **Shared Supavisor Pooler** (`aws-0-<region>.pooler.supabase.com`), which supports **IPv4 on all Supabase plans**:
     - **Hostinger VPS (long-lived Node process):** Use **Session Mode (`:5432`)** or **Transaction Mode (`:6543`)** with `pg.Pool` (`max: 5–10`, TLS enabled).
     - Note: With **Transaction Mode (`:6543`)**, do **not** use named prepared statements (`name:` property in `pg` queries) or session-level `SET` / `pg_advisory_lock`; `pg_advisory_xact_lock` and simple parameterized `$1` queries in `node-postgres` (`pg`) are transaction-mode safe.
6. **CSP, TLS & Production Environment Variables:**
   - [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L150-L209) enforces at startup in `NODE_ENV=production`:
     - `PUBLIC_APP_URL` (`https://...` pure origin, no trailing path/query/credentials) — used for canonical/OG URLs, slip links, and `isSameOriginPost` CSRF checks.
     - `DESK_SESSION_SECRET` (`>= 32` chars).
     - `PDF_SIGNING_SECRET` (`>= 32` chars).
     - `CLINIC_DESK_PASSCODE` (without it, Clinic Desk locks with `503`).
     - Plus new `DATABASE_URL` pointing to Supabase Supavisor over SSL.
   - **CSP Check:** Since PostgreSQL connects strictly server-to-server from Node.js and the browser never connects to Supabase, **no CSP changes (`connect-src`) are needed** in `server.ts`.

---

## Phase 1 Implementation Checklist (Next Phase Preview — Not Executed Here)

1. **Dependencies:** Add `pg` and `@types/pg` (`npm install pg && npm install -D @types/pg`).
2. **Schema & RLS:** Provision `appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions` in Supabase with default-deny RLS.
3. **DB Layer:** Refactor [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) to async PostgreSQL `Pool` + atomic `bookAppointmentAtomically` transaction.
4. **Server Wiring:** Update [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) handlers, `requireDeskAuth`, `/healthz`, retention timer, and `closeBookingsDb` for `async`/`await` + `DATABASE_URL` startup validation.
5. **Testing:** Update [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts) and add concurrency + RLS/SQLSTATE `23505` integration tests against a test PostgreSQL schema.
6. **Hostinger Cutover:** Configure `.env` (`PUBLIC_APP_URL`, `TRUST_PROXY`, `DATABASE_URL` via Supavisor IPv4 pooler, secrets), verify `/healthz` (`200`), and run production E2E verification across both Dark & Light skins.
