# Phase 1.1 — Supabase Migration Design Validation Report

**Project:** Krishna Dental Clinic (Chilakaluripet, Andhra Pradesh)  
**Assessment Mode:** Strictly Read-Only Validation (zero application source files, tests, schemas, dependencies, Git state, or hosting configurations modified)  
**Reviewed Design Document:** [`docs/SUPABASE_MIGRATION_ASSESSMENT.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md)  
**Authoritative Code References:** [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts), [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts), [`src/utils/bookingSchedule.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts), [`src/utils/appointmentPdfDoc.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/appointmentPdfDoc.ts), [`src/utils/bookingsApi.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts), and [`docs/PHASE_4A_1_SECURITY_FIX_REPORT.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_4A_1_SECURITY_FIX_REPORT.md).

---

## Executive Summary & Findings Register

A line-by-line verification of [`docs/SUPABASE_MIGRATION_ASSESSMENT.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md) against the actual Express/SQLite codebase and external Supabase/PostgreSQL/Hostinger platform behavior confirmed the overall architectural direction (server-side PostgreSQL via `pg`, default-deny public RLS, advisory-locked booking transaction, and Hostinger KVM VPS), **but identified 10 concrete design defects, factual discrepancies, and migration hazards** that must be corrected before Phase 2 implementation begins.

| ID | Severity | Area | Finding Summary |
| :--- | :---: | :--- | :--- |
| **VAL-01** | **HIGH** | Transaction / Error Mapping | Phase 1 transaction catches generic `23505` instead of inspecting `err.constraint === 'idx_appointments_active_slot'`, risking false `409 SlotConflictError` on `id` or `slip_code` collisions. |
| **VAL-02** | **HIGH** | Supabase TLS / `pg` | Recommending `ssl: { rejectUnauthorized: true }` without the Supabase root CA fails with `SELF_SIGNED_CERT_IN_CHAIN` in `pg`, and `ssl` JS objects silently override `?sslmode=...` URL flags. |
| **VAL-03** | **HIGH** | `pg` Type Coercion | `node-postgres` returns PostgreSQL `BIGINT` (OID 20) as `string`, which would break `typeof row.expires_at !== 'number'` ([`bookingsDb.ts:590`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L590)) and invalidate every Desk session; `TIMESTAMPTZ` returns JS `Date` objects instead of `string`. |
| **VAL-04** | **HIGH** | RLS / Least Privilege | Phase 1 suggested connecting as `postgres` or granting `BYPASSRLS` to `kdc_app`, violating least privilege. Server should connect as non-owner `NOBYPASSRLS` role (`kdc_app`) with scoped RLS policy and full `anon`/`authenticated` revocation. |
| **VAL-05** | **HIGH** | Hostinger Hosting Fit | Hostinger Managed Node.js Web Apps spin down on idle and do not publish verifiable reverse-proxy CIDRs for `TRUST_PROXY`, threatening `retentionTimer` reliability and collapsing all patient IPs onto one proxy IP (`MAX_DAILY_BOOKINGS_PER_IP = 3`). |
| **VAL-06** | **MEDIUM** | Deadlock Safety | Phase 1 used single-arg 32-bit `pg_advisory_xact_lock(hashtext(...))` for both IP and phone locks; same-namespace 32-bit `hashtext` collision allows AB-BA deadlock. Must use 2-arg `(namespace, hashtext)` global lock hierarchy. |
| **VAL-07** | **MEDIUM** | `unhandledRejection` Discrepancy | Phase 1 ([`line 203`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L203)) wrongly claimed `unhandledRejection` triggers `process.exit(1)`. Actual [`server.ts:1987-1990`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1987-L1990) logs without exiting (matching Phase 4A.1 report [`lines 39-40`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_4A_1_SECURITY_FIX_REPORT.md#L39-L40)). Async gaps (`retentionTimer`, `requireDeskAuth`) would silently fail or stall without explicit async wrappers. |
| **VAL-08** | **MEDIUM** | `pg` Pool Resilience | Phase 1 omitted `pool.on('error')` handling (leaving idle WAN socket drops to crash Node via `uncaughtException`) and loosely described `pg` query protocol vs Supavisor Transaction Mode (`:6543`). |
| **VAL-09** | **MEDIUM** | Slot Quota Operator & IP Hash | Phase 1 wrote `>= $3` instead of strict `>` ([`bookingsDb.ts:303`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L303)) in phone active-booking query, and left bare SHA-256 IP hashing without a dual-read v2 keyed-HMAC cutover path. |
| **VAL-10** | **LOW** | Audit Factual Accuracy & TZ | Phase 1 misstated `ip_daily_bookings` retention (`3` vs actual `7 days`, [`bookingsDb.ts:265`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L265)) and `slip_code` size (`18B/24ch` vs actual `16B/22ch`, [`bookingsDb.ts:336`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L336)); [`isDateSunday`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L42-L47) also reads host local TZ rather than UTC calendar fields. |

---

## Detailed Validation Across All 8 Verification Topics

### 1. `unhandledRejection` Behavior: `server.ts` vs. Phase 4A.1 vs. Phase 1 Assessment (`VAL-07`)

* **Verified Actual Code (`server.ts:1987-1996`):**
  ```ts
  process.on('unhandledRejection', (reason: unknown) => {
    const safeName = reason instanceof Error ? reason.name : 'UnhandledRejection';
    console.error(`[PROCESS ERROR] Unhandled promise rejection (${safeName})`);
  });

  process.on('uncaughtException', (err: unknown) => {
    const safeName = err instanceof Error ? err.name : 'UncaughtException';
    console.error(`[PROCESS ERROR] Uncaught exception (${safeName}); initiating shutdown.`);
    void shutdownGracefully('uncaughtException', 1);
  });
  ```
* **Phase 4A.1 Report ([`docs/PHASE_4A_1_SECURITY_FIX_REPORT.md:36-40`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_4A_1_SECURITY_FIX_REPORT.md#L36-L40)):** Accurately states that `unhandledRejection` logs only `err.name` **without calling `process.exit(1)`**, while `uncaughtException` initiates `shutdownGracefully('uncaughtException', 1)`. Also accurately notes ([`line 37`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_4A_1_SECURITY_FIX_REPORT.md#L37)) that async Express handlers rely on [`asyncHandler`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1331-L1335) to forward rejections to `createCentralizedErrorHandler`.
* **Documented Discrepancy in [`docs/SUPABASE_MIGRATION_ASSESSMENT.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md):**
  * **Line 203** inaccurately states that an unhandled promise rejection in `purgeExpiredRecords()` *"triggers `process.exit(1)` via the `unhandledRejection` handler at `server.ts:1985-1992`"*.
  * **Line 223** inaccurately groups `unhandledRejection` and `uncaughtException` as a unified *"fail-fast policy (`server.ts:1973-1996`)"*. (Lines `1971-1974` are `closeIdleConnections()`, and handlers begin at line `1979`.)
* **Actual Runtime Consequence During PostgreSQL Migration:**
  * Because `server.ts` installs an `unhandledRejection` listener that **does not exit**, Node's default termination-on-unhandled-rejection behavior is suppressed.
  * When `purgeExpiredRecords()`, [`requireDeskAuth`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1265-L1292), or any other DB-calling route transitions from synchronous SQLite to `async` PostgreSQL, an unwrapped async throw will **not** crash/restart the server — instead `retentionTimer` fails silently or an HTTP request lacks `next(err)` and hangs until socket timeout unless explicitly guarded.
* **Corrected Recommendation:**
  1. Preserve the documented `SEC-4A-03` process policy unless explicitly revised during production ops hardening.
  2. Convert [`retentionTimer` (`server.ts:1314-1320`)](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1314-L1320) to an explicit `async` function awaiting `purgeExpiredRecords()` inside `try / catch` (a synchronous `try/catch` around an async function does not catch rejections), logging only a sanitized error name on transient failures.
  3. Wrap **every** route handler and async middleware calling `bookingsDb` (notably [`requireDeskAuth`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1265), `/healthz`, `/api/appointments/availability`, `/api/desk/*`, `/slip/:code*`) with [`asyncHandler`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1331-L1335).

---

### 2. Supabase RLS & Role Privilege Model (`VAL-04`)

* **Critique of Phase 1 Model:** [`SUPABASE_MIGRATION_ASSESSMENT.md:333`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L333) suggested running Express as `postgres` or granting `BYPASSRLS` to a custom role `kdc_app`. Both undermine defense-in-depth.

#### PostgreSQL Privilege Distinctions in Supabase
| Role / Attribute | Behavior in PostgreSQL / Supabase | Suitability for Express Runtime |
| :--- | :--- | :--- |
| **Table Owner (`postgres`)** | Owns tables created by migrations (`0001_initial_schema.sql`). **Automatically bypasses RLS on tables it owns** (unless `FORCE ROW LEVEL SECURITY` is set) and holds `CREATEDB`, `CREATEROLE`, `BYPASSRLS`, and cross-schema access (`auth`, `storage`). | **Admin / Migration only.** Too privileged for public-facing web app runtime. |
| **`BYPASSRLS` Role Attribute** | Global role flag instructing PostgreSQL to ignore RLS policies across **all** tables database-wide. | **Anti-pattern for app runtime.** If misused or over-privileged, nullifies DB-level isolation across future tables. |
| **`service_role` (Supabase Built-in)** | Non-login PostgREST JWT role (`NOLOGIN`, `BYPASSRLS`) intended for Supabase Data API / Edge admin calls. Never used for browser auth; not a direct TCP login identity. | **Keep unused / secret.** Express uses direct PostgreSQL TCP (`pg`), not PostgREST. |
| **`anon` & `authenticated` (Public API)** | Active PostgREST roles for browser HTTP requests using the public project URL & `anon` key (or Supabase Auth JWTs). Subject to RLS and standard schema/table `GRANT`s. | **Zero access.** Must have all table privileges revoked and zero permissive RLS policies. |
| **Ordinary Least-Privilege Role (`kdc_app`)** | Custom login role with `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`. Does **not** own the tables; RLS applies to every query unless an explicit policy `TO kdc_app` permits it. | **Recommended Express Server Role** (subject to verifying custom-role login through Supabase Supavisor on staging). |

#### Recommended Least-Privilege SQL Posture
```sql
-- 1. Lock down public PostgREST / Supabase Data API roles completely
REVOKE ALL ON TABLE public.appointments, public.ip_daily_bookings, public.desk_config, public.desk_sessions
  FROM PUBLIC, anon, authenticated;

ALTER TABLE public.appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ip_daily_bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.desk_sessions ENABLE ROW LEVEL SECURITY;
-- Zero policies for anon/authenticated => default-deny all Data API reads/writes.

-- 2. Dedicated non-owner runtime role (password stored solely in server DATABASE_URL)
CREATE ROLE kdc_app WITH LOGIN PASSWORD '<runtime-password>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;

GRANT USAGE ON SCHEMA public TO kdc_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  public.appointments,
  public.ip_daily_bookings,
  public.desk_sessions
  TO kdc_app;
-- Note: desk_config only needed in dev if CLINIC_DESK_PASSCODE env var is unset; omit in strict prod if unused.
GRANT SELECT, INSERT ON public.desk_config TO kdc_app;

-- 3. Explicit RLS policy scoped strictly to kdc_app (since kdc_app is NOT owner and has NOBYPASSRLS)
CREATE POLICY "kdc_server_appointments_all" ON public.appointments
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);
CREATE POLICY "kdc_server_ip_daily_all" ON public.ip_daily_bookings
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);
CREATE POLICY "kdc_server_desk_sessions_all" ON public.desk_sessions
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);
CREATE POLICY "kdc_server_desk_config_all" ON public.desk_config
  FOR ALL TO kdc_app USING (true) WITH CHECK (true);
```
*(Fallback if Supabase managed Supavisor blocks custom `LOGIN` roles in the target project tier: keep migrations separate, use `FORCE ROW LEVEL SECURITY` on tables only with carefully audited server access, or verify Supavisor custom-role auth during staging before Phase 2 cutover — tracked in Unresolved Questions below.)*

#### Security Responsibility Matrix

| Access Control Boundary | Enforced By | Source / Mechanism |
| :--- | :--- | :--- |
| Blocking browser/PostgREST `anon` & `authenticated` access to patient PII, `slip_code`, IP hashes, Desk sessions | **PostgreSQL (Supabase)** | `ENABLE ROW LEVEL SECURITY` + zero public policies + `REVOKE ALL FROM anon, authenticated`. |
| Preventing runtime DDL (`DROP`/`ALTER`/`TRUNCATE`) or `auth.*` schema tampering | **PostgreSQL** | Least-privilege `kdc_app` role (`NOSUPERUSER`, non-owner, table DML grants only). |
| Single confirmed patient per 30-min `(visit_date, slot_start_minutes)` slot | **PostgreSQL** | Partial unique index `idx_appointments_active_slot` (`WHERE status = 'confirmed'`). |
| Column domain constraints (`status`, `visit_date` ISO format, `slot_start_minutes` `0..1439`, `count >= 0`) | **PostgreSQL** | Column `CHECK` constraints in DDL. |
| Atomic quota serialization (`ip_daily_bookings` + `phone` count + slot insert) | **PostgreSQL** | Transaction + 2-arg `pg_advisory_xact_lock` + `ROLLBACK` on failure. |
| Clinic Desk staff passcode & cookie/session auth | **Express** (`server.ts`) | `CLINIC_DESK_PASSCODE` (`scrypt`/`sha256` + `timingSafeEqual`), `kdc_desk_session` HMAC + `desk_sessions` check ([`1102-1292`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1102-L1292)). |
| CSRF protection on Desk mutations & patient self-cancel | **Express** (`server.ts`) | [`hasCrossOriginCookieCsrfRisk`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L633-L648) & [`isSameOriginPost`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L565-L631). |
| `slip_code` capability access & 30-day TTL, stateless `?token=` PDF HMAC | **Express** (`server.ts`) | [`getAppointmentBySlipCode`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L415-L423) (`slip_expires_at > now`), [`verifySignedSlipToken`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L798-L833). |
| Sliding-window IP bursts (`rateBuckets`), Indian mobile/clinic-schedule validation, safe log redaction | **Express** (`server.ts`) | [`isRateLimited`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L224-L248), [`validateBookingInput`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L307-L371), [`validateClinicScheduleSlot`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L373-L422), [`securityLogging.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/securityLogging.ts). |

---

### 3. Atomic Booking Transaction Validation (`VAL-01`, `VAL-06`, `VAL-09`)

Inspecting [`server.ts:1417-1494`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1417-L1494) and [`server/bookingsDb.ts:291-395`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L291-L395) surfaced **three defects** in the Phase 1 Section 13 proposal:

1. **Unique Constraint Attribution Defect (`VAL-01`, HIGH):**
   * `appointments` has three unique indexes/constraints:
     1. `appointments_pkey` (`id`) — note [`server.ts:315-316`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L315-L316) currently accepts an optional client `body.id`!
     2. `appointments_slip_code_key` (`slip_code`)
     3. `idx_appointments_active_slot` (`(visit_date, slot_start_minutes) WHERE status = 'confirmed'`)
   * Current SQLite code in [`bookingsDb.ts:382-386`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L382-L386) & [`518-522`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L518-L522) checks `message.includes('UNIQUE constraint failed') && message.includes('appointments.visit_date')` so only slot conflicts map to `SlotConflictError`.
   * **Fix:** In PostgreSQL, inspect **both** `err.code === '23505'` **and** `err.constraint === 'idx_appointments_active_slot'` before throwing `SlotConflictError` (also generate `id` strictly server-side if desired, or handle `appointments_pkey` collision distinctly without claiming the 30-min slot is full).

2. **32-Bit Single-Namespace Advisory Lock Deadlock Risk (`VAL-06`, MEDIUM):**
   * Phase 1 Section 13 acquired `pg_advisory_xact_lock(hashtext('ip:' || ...))` and `pg_advisory_xact_lock(hashtext('phone:' || ...))` in a shared single 32-bit `int4` key space. If `hashtext(ipKey)` for Transaction A collides with `hashtext(phoneKey)` for Transaction B, transactions acquire locks out of order and can **deadlock**.
   * **Fix:** Use PostgreSQL's 2-argument `(namespace int4, key int4)` overload in strict canonical order:
     ```sql
     SELECT pg_advisory_xact_lock(1, hashtext($1)); -- Namespace 1: ipHash || ':' || todayIst
     SELECT pg_advisory_xact_lock(2, hashtext($2)); -- Namespace 2: patientPhone
     ```
     Because `(1, *)` and `(2, *)` are completely disjoint lock partitions and **every** transaction acquires namespace `1` before namespace `2` (while [`cancelAppointmentBySlipCode`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L425-L443) and [`updateAppointmentStatus`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L500-L533) acquire single-row table locks without advisory locks), lock cycles across IP/phone/slot cannot form. Furthermore, `pg_advisory_xact_lock` is transaction-scoped—automatically released on `COMMIT` or `ROLLBACK`—making it safe under Supavisor Transaction Mode (`:6543`).

3. **Wrong Inequality Operator in Phone Quota Query (`VAL-09`, MEDIUM):**
   * Phase 1 ([`line 90`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L90), [`line 375`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L375)) wrote `slot_start_minutes >= $3`.
   * Actual [`bookingsDb.ts:303`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L303) uses strict **`>`**: `AND (visit_date > $2 OR (visit_date = $2 AND slot_start_minutes > $3))`. Must preserve strict `>` so a currently underway slot matches exact existing logic.

4. **Verified Transaction Sequence (Validated Clean After Fixes):**
   * `getIstClock()` computes `(todayIso, minutesNow)` once before opening the DB transaction.
   * `BEGIN` → Lock `(1, ip+date)` → Lock `(2, phone)` → Check `ip_daily_bookings` `< 3` → Check `appointments` future confirmed count `< 2` → `INSERT INTO appointments` (catch `23505` + `constraint === 'idx_appointments_active_slot'` → `ROLLBACK` + `SlotConflictError` → HTTP `409`) → `INSERT/ON CONFLICT` increment `ip_daily_bookings` → `COMMIT` → Release client → Execute WhatsApp/Email fetch calls **outside** transaction → Update delivery metadata.
   * Confirmed: any quota error or slot conflict executes `ROLLBACK` before the IP upsert, ensuring failed bookings **never** increment `ip_daily_bookings`. Note also that [`updateAppointmentStatus`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L500-L533) (`PATCH /api/desk/appointments/:id`) must similarly check `err.code === '23505' && err.constraint === 'idx_appointments_active_slot'`.

---

### 4. Timestamp Conversion & `Asia/Kolkata` Handling (`VAL-03`, `VAL-10`)

| Field / Calculation | Current SQLite / Code Implementation | Verified PG Storage & `node-postgres` Handling |
| :--- | :--- | :--- |
| `getIstClock()` (`todayIso`, `maxDateIso`, `minutesNow`) | [`server.ts:260-279`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L260-L279): explicit `+ 330 * 60 * 1000` ms offset + `getUTC*()`. OS-TZ independent. | **Preserve unchanged.** Always compute IST window limits in Node via `getIstClock()`. |
| `isDateSunday(dateStr)` | [`bookingSchedule.ts:42-47`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L42-L47): uses `new Date(y, m - 1, d).getDay()`. Dependent on OS `TZ` (safe on UTC/IST; fragile elsewhere). | **Low fix in Phase 2:** Switch to `new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 0` so weekday evaluation is 100% host-TZ-independent. |
| `visit_date`, `booking_date` | `TEXT` `'YYYY-MM-DD'` (IST clinic dates, [`bookingsDb.ts:154, 179`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L154)). | **Keep as `TEXT` (`CHECK (~ '^\d{4}-\d{2}-\d{2}$')`), NOT `DATE`.** `pg` parses PG `DATE` into local-midnight JS `Date` objects, which shift backward by 1 calendar day if serialized on `Asia/Kolkata` (`UTC+05:30`) hosts. |
| `slot_start_minutes` | `INTEGER` IST minutes since midnight (`540..1200`). | Keep as `INTEGER CHECK (slot_start_minutes BETWEEN 0 AND 1439)`. Zero timezone shift. |
| `time_slot` | Canonical string with Unicode **en-dash `–` (U+2013)** ([`bookingSchedule.ts:62`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts#L62)). | Keep as UTF-8 `TEXT`; ETL must copy verbatim without ASCII-hyphen normalization. |
| `slip_expires_at`, `expires_at` | `INTEGER` Unix epoch ms (`Date.now() + TTL`). [`bookingsDb.ts:590`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L590) asserts `typeof row.expires_at !== 'number'`. | **Store as `BIGINT`, AND explicitly coerce `Number(row.*)` in DB mapper (`VAL-03`).** `pg` returns PG `BIGINT` (OID 20) as **`string`** by default! Without `Number(...)` parsing (validated `Number.isSafeInteger`), every Desk session check would return `false` and delete valid sessions! |
| `created_at`, `updated_at` | ISO-8601 UTC string (`new Date().toISOString()`). | Store as `TIMESTAMPTZ NOT NULL DEFAULT NOW()` and normalize in `mapRow()` via `val instanceof Date ? val.toISOString() : new Date(String(val)).toISOString()` (`VAL-03`). |
| `purgeExpiredRecords()` | [`bookingsDb.ts:255-275`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L255-L275): UTC date math (`getUTC*`) for 90-day appointment retention & **7-day** (`7 * 86400_000`) IP table purge. | Fix Phase 1 doc misstatement (`3 days` → `7 days`). Optional cleanup alignment: use IST `todayIso` offset consistently or retain UTC 7-day purge (safe since daily IP quota checks only `visitDate === istTodayIso`). |

---

### 5. Supavisor Connection Pooler & `node-postgres` (`pg`) Audit (`VAL-02`, `VAL-08`)

Reviewing Phase 1 against official Supabase Supavisor and `node-postgres` (`pg`) specifications:

1. **TLS / Root CA Certificate (`VAL-02`, HIGH):**
   * Phase 1 ([`line 316`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_MIGRATION_ASSESSMENT.md#L316)) specified `ssl: { rejectUnauthorized: true }` alongside `sslmode=require`, overlooking two documented `node-postgres` behaviors:
     1. Supabase's pooler certificate chain triggers `SELF_SIGNED_CERT_IN_CHAIN` in Node unless the **Supabase Root CA certificate** (downloaded from Supabase Dashboard *Database Settings → SSL Configuration*) is supplied via `ssl.ca`.
     2. Passing an `ssl` config object in `new Pool({ connectionString, ssl: { ... } })` **overrides** SSL URL parameters in `connectionString`.
   * **Corrected Config:** Support `SUPABASE_DB_CA_CERT` / `PG_SSL_CA_PATH` pointing to the official Supabase Root CA bundle (`ssl: { ca: ..., rejectUnauthorized: true }`) in production. Do **not** hardcode `rejectUnauthorized: false` in production.

2. **Session Mode (`5432`) vs. Transaction Mode (`6543`) & Prepared Statements (`VAL-08`):**
   * **Supavisor Transaction Mode (`:6543`):** Multiplexes backend connections at transaction boundaries. Named prepared statements (`name: '...'` in `pg` query objects) **fail** across multiplexed backends (`prepared statement "..." already exists` / `does not exist`). **Unnamed queries** (`pool.query(sql, params)` / `client.query({ text, values })` with no `name` property) and transaction-scoped `pg_advisory_xact_lock` execute safely.
   * **Supavisor Session Mode (`:5432`):** Binds 1:1 client-to-backend session, supporting named prepared statements, at the cost of lower concurrency ceilings (`max_connections` / pool_size).
   * **Recommendation:** Target **Transaction Mode (`:6543`)** (with strict discipline: zero `name:` prepared queries, zero session-level `SET`/`LISTEN`/temp tables, `pg_advisory_xact_lock` only) *or* **Session Mode (`:5432`)** if keeping low single-VPS `pool.max = 5`. Verify exact pooler URL/hostname from the Supabase project's **Connect** panel (do not hardcode `aws-0-` prefixes).

3. **Pool Sizing, Timeouts & Idle Error Handling (`VAL-08`):**
   * Register `pool.on('error', (err) => ...)` so remote TCP resets on idle Supabase connections log safely without throwing an unhandled `EventEmitter` `error` (which would trigger `uncaughtException` and exit Node!).
   * Set explicit `max: 5` (single Hostinger Express process), `connectionTimeoutMillis: 5000`, `idleTimeoutMillis: 30000`, and `statement_timeout: 5000` (plus a bounded `2000 ms` timeout on `GET /healthz` and `3000 ms` race guard on `pool.end()` during `shutdownGracefully`).

4. **IPv4 vs. IPv6:**
   * Confirmed via Supabase docs: direct DB endpoint (`db.<ref>.supabase.co:5432`) requires IPv6 unless Supabase's paid IPv4 add-on is enabled; Shared Supavisor Pooler provides IPv4 connectivity on all plans.

---

### 6. Hostinger VPS vs. Managed Node.js Web App Hosting (`VAL-05`)

Based strictly on documented Hostinger platform features (`support.hostinger.com`):

| Requirement (From Actual App) | Hostinger Managed Node.js Web Hosting | Hostinger KVM VPS (Nginx + systemd/PM2) |
| :--- | :--- | :--- |
| **Runtime Version ([`package.json:33-35`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/package.json#L33-L35))** | Supported (documents Node 18, 20, **22 LTS**, 24). | Supported (full control to install Node 22.13+ LTS). |
| **Long-Lived Process & [`retentionTimer`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1314-L1321)** | **Incompatible / Unreliable:** Hostinger explicitly documents that managed Node.js web apps **spin down after periods of inactivity** and wake on demand. Idle overnight intervals interrupt the 6-hour `purgeExpiredRecords` timer and drop warm pools. | **Fully Compatible:** Dedicated always-on Linux VM keeps Express, `pg.Pool`, and `retentionTimer` alive 24/7 with deterministic `SIGTERM` drain. |
| **Reverse Proxy & [`TRUST_PROXY`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L103-L148)** | **High Risk / Unverified:** Automated Hostinger ingress proxy cannot be customized and does not publish a static verifiable proxy CIDR in `server.ts`'s strict allowlist (`parseTrustProxyConfig` rejects `true` and hop counts). Without verified proxy trust, `getClientIp()` falls back to the proxy's socket IP for every visitor, exhausting `MAX_DAILY_BOOKINGS_PER_IP = 3` across unrelated clinic patients. | **Exact Fit:** Local Nginx on the same VPS forwards to `http://127.0.0.1:3000` with explicit `$proxy_add_x_forwarded_for` and `$scheme`. **`TRUST_PROXY=loopback`** matches [`server.ts:103-148`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L103-L148) strictly with zero guesswork. |
| **Static Assets, PDF Generation & `HOST`** | Shared resource ceilings (`RAM`/CPU/timeouts); `HOST=0.0.0.0` typically expected by managed ingress; custom headers/TLS locked to hPanel. | Full control: `HOST=127.0.0.1`, Nginx caching/compression alongside Express immutable headers, predictable `jsPDF` memory headroom. |

**Validation Conclusion:** **Hostinger KVM VPS is strongly recommended.** Hostinger Managed Node.js Web Hosting introduces unverified proxy-IP behavior against [`server.ts`'s `TRUST_PROXY` guard](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L103-L148) and interrupts long-lived process assumptions (`retentionTimer`, `rateBuckets`, warm `pg.Pool`).

---

### 7. Unsalted IP Hash & Privacy-Preserving Migration Strategy (`VAL-09`)

* **Current Defect ([`server/bookingsDb.ts:309-311`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L309-L311)):**
  `crypto.createHash('sha256').update('kdc-ip:' + ip).digest('hex')` uses an unkeyed public prefix `'kdc-ip:'`, making all $2^{32}$ IPv4 hashes trivially precomputable if DB backups leak.
* **Corrected Upgrade Design (Keyed HMAC + Non-Breaking Cutover):**
  1. **Versioned v2 Keyed Hash:**
     `ipHashV2 = 'v2:' + crypto.createHmac('sha256', ipHashKey).update(ip).digest('hex')`
     where `ipHashKey` is a dedicated `IP_HASH_SECRET` (`>= 32` chars in production, or a domain-separated HKDF-SHA256 subkey derived from `DESK_SESSION_SECRET` with info `'kdc-ip-daily-limit-v2'` if keeping existing env var surface unchanged).
  2. **Zero-Breakage Quota Preservation During Transition (24 Hours / 7-Day Window):**
     * **Reads (inside atomic booking transaction):** Compute both `v2Hash` and legacy `v1Hash` (`SHA-256('kdc-ip:' + ip)`), and check:
       ```sql
       SELECT COALESCE(SUM(count), 0)::int AS total
       FROM public.ip_daily_bookings
       WHERE booking_date = $1 AND ip_hash IN ($2, $3);
       ```
     * **Writes:** Always insert/increment strictly under `$2` (`v2Hash`).
     * **Automatic Legacy Expiry:** Because `ip_daily_bookings` daily quotas only inspect `booking_date = todayIst` (and [`purgeExpiredRecords`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L265-L273) purges rows older than **7 days**), any migrated `v1` rows are honored accurately for their remaining same-day quota and automatically purged within days, leaving zero reversible IP hashes in PostgreSQL.

---

### 8. Preservation of Identifiers, Slip Tokens, Sessions & PDF Links

| Artifact | Current Implementation | Migration Preservation Guarantee |
| :--- | :--- | :--- |
| **Booking ID (`id`)** | `kdc-${Date.now()}-${2B hex}` (or validated client `rawId` `[A-Za-z0-9_-]{1,40}`, [`server.ts:315-316`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L315-L316)). | `TEXT PRIMARY KEY` copies historical SQLite `id` verbatim; existing Clinic Desk references and patient PDFs stay valid. *(Optional hardening: keep server-generated IDs or map `appointments_pkey` collisions safely.)* |
| **Stateful Slip Code (`slip_code`)** | [`bookingsDb.ts:335-343`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L335-L343): **`crypto.randomBytes(16).toString('base64url')`** (**16 bytes / 22 chars**, correcting Phase 1's `18 bytes / 24 chars` error). Checked against `/^[A-Za-z0-9_-]{12,40}$/` (`416`) & `slip_expires_at > now` (`SLIP_TOKEN_TTL_MS = 30d`). | Verbatim `TEXT UNIQUE` + `BIGINT` (`Number(...)` coerced) preserves every live `/slip/:code`, `/slip/:code/pdf`, and `/slip/:code/cancel` link for its full remaining 30-day TTL. |
| **Stateless Slip Token (`?token=...`)** | [`server.ts:798-833, 1843-1853`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L798-L833): HMAC-SHA256 (`PDF_SIGNING_SECRET`), stateless, no DB reads. | Preserving `PDF_SIGNING_SECRET` keeps `/api/appointments/slip.pdf?token=...` 100% functional across migration. |
| **Clinic Desk Session (`kdc_desk_session`)** | [`server.ts:1186-1246`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1186-L1246): HMAC (`DESK_SESSION_SECRET`) + `desk_sessions` table (`kdc-desk-sid:<sid>` SHA-256 hash, 24h `expires_at`). | Migrating active `desk_sessions` (`expires_at > Date.now()`), keeping `DESK_SESSION_SECRET` intact, and coercing PG `BIGINT` to `Number()` preserves existing `/desk` cookies cleanly across cutover. |
| **Canonical URLs & PDF Links** | [`resolvePublicBaseUrl`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L835-L845) uses `PUBLIC_APP_URL`; [`src/utils/bookingsApi.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts#L186-L345) calls same-origin `/api/*`. | Zero changes to `PUBLIC_APP_URL`, PDF link rendering, WhatsApp payloads, or frontend routes. |

---

## Unresolved Questions (Must Be Confirmed Before Phase 2 Implementation)

1. **Supavisor Custom Role Authentication on Target Supabase Plan:** Does the target Supabase project's Supavisor endpoint support logging in cleanly via tenant-qualified custom role `kdc_app.<project-ref>` (using `pg_authid` auth), or does project policy prefer connecting through a scoped helper setup? *(Verify on a throwaway/staging Supabase project before Phase 2 DB provisioning.)*
2. **Supavisor Mode Preference (`6543` vs `5432`) & Root CA Artifact:** Confirm exact Supavisor pooler hostname, port choice (`:6543` Transaction Mode recommended with unnamed queries vs `:5432` Session Mode), and download the exact project Root CA certificate (`supabase-root.crt`) for `ssl.ca` + `rejectUnauthorized: true`.
3. **Production Data Cutover Scope:** Is there existing live booking data in `data/clinic-bookings.sqlite` that must be ETL-migrated via one-shot script during cutover, or is Supabase launching cleanly prior to production bookings?
4. **IP Hash Key Management:** Confirm whether `IP_HASH_SECRET` should be added as an explicit production environment variable or derived via HKDF-SHA256 from `DESK_SESSION_SECRET` (`'kdc-ip-daily-limit-v2'`) to keep the production `.env` variable count minimal.
5. **Hostinger KVM VPS Operational Stack & Cloudflare Usage:** Confirm whether Cloudflare DNS proxy will sit in front of Hostinger VPS Nginx; if Cloudflare proxy is active, Nginx `ngx_http_realip_module` (`set_real_ip_from`) or explicit Cloudflare CIDR inclusion in `TRUST_PROXY` is required alongside `TRUST_PROXY=loopback`.

---

## Final Recommended Implementation Architecture (Phase 2 Blueprint)

1. **Compute & Ingress (Hostinger KVM VPS):**
   - Ubuntu/Debian VPS running Node.js `>= 22.13` LTS (`npm start` via `systemd` or PM2), bound strictly to `HOST=127.0.0.1`, `PORT=3000`.
   - Local Nginx TLS reverse proxy (`PUBLIC_APP_URL=https://<clinic-domain>`), forwarding `X-Forwarded-For`, `X-Forwarded-Proto`, and `Host`, paired with **`TRUST_PROXY=loopback`**.
2. **Persistence Tier (Supabase Managed PostgreSQL):**
   - Tables (`appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`) owned by migration admin (`postgres`), with `Visit Date` & `Booking Date` kept as `TEXT` (`YYYY-MM-DD`), `slip_expires_at` / `expires_at` as `BIGINT` (parsed with `Number()`), `created_at` / `updated_at` as `TIMESTAMPTZ` (normalized to `.toISOString()`), and booleans as native `BOOLEAN`.
   - **Security:** `REVOKE ALL` + `ENABLE ROW LEVEL SECURITY` with **zero policies for `anon` and `authenticated`**; Express connects as non-owner `NOBYPASSRLS` role `kdc_app` with explicit DML grants and `TO kdc_app` policies.
   - **Connection Pool (`pg.Pool`):** Connects over IPv4 via **Supabase Supavisor (`:6543` Transaction Mode or `:5432` Session Mode)** using **strict TLS (`ca: <Supabase Root CA>`, `rejectUnauthorized: true`)**, `max: 5`, `pool.on('error')` non-fatal logging, unnamed `$1` parameterized queries only, and bounded query/shutdown timeouts.
3. **Express Async Repository & Concurrency ([`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) + [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts)):**
   - Async `BookingsDb` interface preserving exact TypeScript DTOs (`StoredAppointment`, `SlotConflictError`, plus `DailyIpLimitError`, `PhoneBookingLimitError`).
   - All booking checks (`ip_daily_bookings` dual v2/v1 check `< 3`, phone future confirmed count with strict `>` `< 2`, `INSERT appointments`, `ON CONFLICT` v2 IP upsert) unified inside a single PostgreSQL transaction guarded by 2-argument disjoint advisory locks `pg_advisory_xact_lock(1, hashtext(ipKey))` → `pg_advisory_xact_lock(2, hashtext(phone))` and strict `err.code === '23505' && err.constraint === 'idx_appointments_active_slot'` slot-conflict mapping.
   - All async Express middlewares (`requireDeskAuth`), routes, `/healthz` (`2s` DB timeout), and 6-hour `retentionTimer` safely wrapped (`asyncHandler` / `async try-catch`) so transient network errors never hang requests or leak secrets/tokens into logs.

---

*Read-only design validation complete. Zero application source files, tests, dependencies, Supabase resources, secrets, Git state, or hosting services were created or modified.*
