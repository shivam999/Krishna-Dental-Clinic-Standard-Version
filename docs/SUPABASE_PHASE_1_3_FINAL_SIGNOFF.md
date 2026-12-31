# Phase 1.3 — Final Technical Sign-Off Review

**Reviewer Role:** Principal PostgreSQL Architect & Application Security Reviewer  
**Reviewed Specification:** [`docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md)  
**Cross-Checked Codebase:** [`server.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts), [`server/bookingsDb.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts), [`src/utils/bookingSchedule.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingSchedule.ts), [`src/utils/bookingsApi.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts), and [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts)  
**Review Mode:** Strictly Read-Only Sign-Off Audit (zero code, tests, SQL migrations, dependencies, `.env`, Git state, Supabase, Hostinger, or production data modified or created)

---

## Final Sign-Off Verdict

### **VERDICT: APPROVED WITH CONDITIONS**

The consolidated specification in [`docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md) establishes a sound, defense-in-depth PostgreSQL + Express architecture that preserves all clinical accuracy, booking limits, capability slip semantics, Clinic Desk authentication, and existing API contracts.

Implementation of Phase 2 may proceed **only on the condition that**:
1. The five external infrastructure/configuration blockers (**`BLK-01` – `BLK-05`**) are resolved before production cutover; **and**
2. The technical corrections identified in this sign-off (**`SIG-01` – `SIG-09`**) are incorporated directly into the Phase 2 implementation.

---

## Findings Summary Register

| ID | Severity | Focus Area | Summary |
| :--- | :---: | :--- | :--- |
| **SIG-01** | **HIGH** | Health-Check Cancellation (#2) | Bare `Promise.race` in `/healthz` does not abort stalled PostgreSQL queries or free checked-out `pg.Pool` connections; repeated health probes during partial network blackholes will exhaust `max: 5` pool connections. |
| **SIG-02** | **HIGH** | Production Rollback (#4) | Reverting traffic to the pre-cutover SQLite snapshot after live Supabase bookings accrue would silently lose patient appointments and break issued slips; requires automated burn-in backups and mandatory reverse-sync export before SQLite failback. |
| **SIG-03** | **HIGH** | Connection Recovery & Pool Safety (#5) | Specification's transaction template (`catch { await client.query('ROLLBACK'); throw err; } finally { client.release(); }`) masks socket errors on broken-connection `ROLLBACK` and returns dead/tainted clients to `pg.Pool` unless passed `client.release(destroyErr)`. |
| **SIG-04** | **MEDIUM** | Transaction Mode Timeout Contradiction (#2, #5) | Specification Section 3 passes startup `statement_timeout: 5000` on `pg.Pool` while targeting Supavisor Transaction Mode (`:6543`), where session/startup timeout params do not persist reliably across multiplexed backends. Must use role-level `ALTER ROLE kdc_app SET ...`, `pg.Pool` `query_timeout`, and `SET LOCAL`. |
| **SIG-05** | **MEDIUM** | Privilege & Startup DDL Gap (#3) | `initBookingsDb()` currently executes `CREATE TABLE` DDL (`bookingsDb.ts:144-199`), which `kdc_app` rightly lacks permission to run; spec must replace startup DDL with out-of-band migrations + runtime schema-presence check, and explicitly revoke `CREATE ON SCHEMA public` + future default privileges. |
| **SIG-06** | **MEDIUM** | Advisory Lock Key Normalization (#1) | [`getClientIp`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L541-L551) does not lowercase/canonicalize native IPv6 strings before hashing, and `bookAppointmentAtomically` should defensively canonicalize `patientPhone` once at entry so lock keys, quota queries, and inserted rows can never diverge. |
| **SIG-07** | **LOW** | Startup DB Transient Retry (#5) | A brief Supavisor pooler blip during host reboot would cause `initBookingsDb()` to fail startup immediately without bounded startup retry backoff (while preserving `SEC-4A-02` cleanup on final failure). |
| **SIG-08** | **LOW** | Existing Auth Test Harness Parity | [`tests/deskAuth.test.ts:8`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts#L8) directly imports `node:sqlite` `DatabaseSync`; Phase 2 requires a `TEST_DATABASE_URL` PostgreSQL test fixture strategy so all Desk auth/expiry tests run cleanly against Postgres. |
| **SIG-09** | **LOW** | Operational Monitoring | Spec should explicitly require alerting on sustained `/healthz` `503` flaps, `pool.on('error')` bursts, and backup verification prior to production cutover. |
| **BLK-01..05** | **BLOCKER** *(for Prod Cutover)* | Unresolved Staging/Infra Inputs | Custom role `kdc_app` auth through Supavisor (`BLK-01`), exact pooler host/port/Root CA (`BLK-02`), historical SQLite ETL need (`BLK-03`), `IP_HASH_SECRET` vs HKDF (`BLK-04`), and Cloudflare proxy usage (`BLK-05`). |

---

## Detailed Review of the Five Required Focus Areas

### 1. Advisory Lock Key Normalization (`SIG-06` — **MEDIUM**)

* **Verified Lock Design in Spec:**
  Section 5 uses two-argument transaction-scoped advisory locks in fixed order:
  1. `SELECT pg_advisory_xact_lock(1, hashtext($1));` (Namespace `1`: IP + `todayIst`)
  2. `SELECT pg_advisory_xact_lock(2, hashtext($2));` (Namespace `2`: `patientPhone`)
* **Verification Result:**
  - **Lock Ordering:** Every booking transaction acquires `(1, *)` strictly before `(2, *)`. Neither `cancelAppointmentBySlipCode` nor `updateAppointmentStatus` acquires advisory locks, so no AB-BA lock cycle can form across booking, cancellation, or Desk updates.
  - **Quota vs Lock Consistency:** Because `ipHashes.v2` is deterministically computed from the single normalized `clientIp`, locking on `${ipHashes.v2}:${todayIst}` serializes concurrent same-IP requests accurately even during the `v2` + `v1` dual-read quota check.
  - **Normalization Gap Found (`SIG-06`):**
    1. In [`server.ts:541-551`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L541-L551), `getClientIp()` handles IPv4-mapped IPv6 (`::ffff:1.2.3.4`), **but returns native IPv6 strings verbatim without case/zero-compression normalization** (`2001:DB8::1` vs `2001:db8::1`). Two requests from the same client with different IPv6 text casing would yield different lock keys and IP hashes.
    2. [`server.ts:323-328`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L323-L328) canonicalizes `patientPhone` inside `validateBookingInput`, yet `bookAppointmentAtomically` inside `server/bookingsDb.ts` accepts `patientPhone` as a plain `string`.
* **Required Condition (`SIG-06`):**
  Canonicalize `clientIp` (lowercase trimmed IP; canonical IPv6 formatting via Node's `net` / `URL` parsing without altering IPv4 dotted strings) and re-validate/normalize `canonicalPhone = normalizeIndianPhone(input.patientPhone)` once at the very top of `bookAppointmentAtomically`, passing those exact canonical variables into both `pg_advisory_xact_lock(...)`, quota queries, and `INSERT`.

---

### 2. Health-Check Cancellation & Timeout Safety (`SIG-01`, `SIG-04` — **HIGH / MEDIUM**)

* **Gap Identified in Spec (`SIG-01` — HIGH):**
  Specification Section 10 ([`line 457`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md#L457)) specifies `Promise.race` with a `2000 ms` timeout on `checkBookingsDbHealth()`. In `node-postgres` (`pg`), `Promise.race` rejects the JS caller promise to HTTP `503`, **but does NOT cancel the in-flight PostgreSQL query or close the hung socket**. Repeated `/healthz` probes during a stalled WAN/Supavisor incident would pin and exhaust all `max: 5` pool connections.
* **Protocol Timeout Gap (`SIG-04` — MEDIUM):**
  Section 3 ([`line 192`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md#L192)) passes `statement_timeout: 5000` in `new Pool(...)`, which is unreliable on Supavisor Transaction Mode (`:6543`) because session-level parameters do not persist across multiplexed backends.
* **Required Conditions (`SIG-01`, `SIG-04`):**
  1. Set role-level operational guardrails in `0002_rls_and_role.sql`:
     ```sql
     ALTER ROLE kdc_app SET statement_timeout = '5000ms';
     ALTER ROLE kdc_app SET lock_timeout = '3000ms';
     ALTER ROLE kdc_app SET idle_in_transaction_session_timeout = '10000ms';
     ```
  2. Configure `query_timeout: 5000` and `connectionTimeoutMillis: 5000` on `pg.Pool` so `node-postgres` tears down dead TCP sockets client-side.
  3. Implement `checkBookingsDbHealth()` safely with **both** server-side transaction timeout and forced client-socket cleanup on client timeout:
     - Check out a client within `2000 ms`; if `pool.connect()` resolves *after* the timeout expires, immediately release/destroy it inside `.then((c) => c.release(true))` so no orphan client leaks.
     - Run `BEGIN READ ONLY; SET LOCAL statement_timeout = '2000ms'; SELECT 1 AS ok; COMMIT;` guarded by a `2000 ms` JS timer (`AbortController` / timer flag) that calls **`client.release(new Error('Health check timeout'))`** if the query fails to finish on time — causing `pg.Pool` to destroy the stalled TCP socket immediately rather than keeping it checked out. *(Note: `GET /healthz` must also return `503` without consuming pool connections during `isShuttingDown` — already handled at [`server.ts:1340-1343`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1340-L1343).)*

---

### 3. PostgreSQL Privileges & Role Isolation (`SIG-05` — **MEDIUM**)

* **Verification Against Spec Section 2:**
  - `kdc_app` has `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION`, owns **no** tables, grants only `SELECT, INSERT, UPDATE, DELETE` on `appointments`, `ip_daily_bookings`, and `desk_sessions` (plus `SELECT, INSERT` on `desk_config`), and operates under `ENABLE ROW LEVEL SECURITY` with explicit `TO kdc_app` policies.
  - `anon`, `authenticated`, and `PUBLIC` have `REVOKE ALL` on all four tables and zero permissive RLS policies.
  - PostgreSQL 15+ revokes `CREATE` on schema `public` from `PUBLIC` by default, and Supabase denies `PUBLIC` `USAGE` on `auth` and `storage`.
* **Hardening Gaps Found (`SIG-05`):**
  1. Spec did not explicitly include `REVOKE CREATE ON SCHEMA public FROM PUBLIC, kdc_app;` and `ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM PUBLIC, anon, authenticated;` in `0002_rls_and_role.sql`, nor a verification query asserting `kdc_app` has **zero** role memberships (`pg_auth_members`) and **zero** access to `auth` / `storage` / `realtime`.
  2. Current SQLite [`initBookingsDb()`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts#L144-L199) runs `CREATE TABLE IF NOT EXISTS ...` on Express boot. Because `kdc_app` intentionally has **zero DDL privileges**, `initBookingsDb()` in PostgreSQL mode **must NOT execute `CREATE TABLE` DDL**; instead it must verify connectivity + expected table/column existence and fail fast cleanly if schema migrations have not been applied by `postgres`.
  3. **`BLK-01` reminder:** Custom role authentication (`kdc_app.<project-ref>`) through Supavisor remains unverified on live Supabase infrastructure and stays `BLOCKED` until tested in staging.

---

### 4. Production Rollback & Post-Cutover Data Safety (`SIG-02` — **HIGH**)

* **Gap Identified in Spec (`SIG-02` — HIGH):**
  Specification Section 12 ([`lines 530-532`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md#L530-L532)) states that during immediate rollback you can *"Revert Hostinger VPS runtime / Nginx upstream back to the preserved untouched SQLite archive (`BOOKINGS_DB_PATH`)... if before new Supabase bookings accrue"* and leaves post-cutover divergence to *"manual reconciliation"*.
  - Once DNS/traffic opens to real patients, bookings, self-cancellations, and Desk completions start accruing immediately. Failing back to the stale pre-cutover SQLite file without reverse synchronization **would silently drop real patient appointments**, allow double-bookings on newly reserved slots, and invalidate issued 22-char `slip_code` URLs.
* **Required Rollback & Backup Architecture (`SIG-02`):**
  1. **Phase A — Pre-Cutover Canary Rollback (Zero Live Patient Writes):** Run all health, booking, PDF, and Desk smoke checks on a non-public staging/internal port prior to switching public Nginx/DNS; abort without touching SQLite if any check fails.
  2. **Phase B — Post-Cutover Rollback Protocol (Mandatory Reverse-Sync Gate):**
     - Put site briefly into maintenance mode (`503`) to stop new writes in PostgreSQL.
     - Run a pre-built, tested **PostgreSQL → SQLite reverse-sync script** exporting all rows (`appointments`, `ip_daily_bookings`, `desk_sessions`) modified or inserted after `cutover_timestamp` (or full snapshot export from PostgreSQL / latest burn-in dump) into a fresh SQLite database file, reconciling counts and verifying zero `idx_appointments_active_slot` conflicts.
     - **Hard Rule:** Production traffic must **never** be routed back to a stale SQLite file from before cutover while any post-cutover PostgreSQL writes exist.
  3. **Post-Cutover Backup & Restoration Verification:**
     - During the initial 72-hour burn-in window, schedule frequent automated `pg_dump --format=custom` backups (e.g., hourly, plus daily backups thereafter or Supabase PITR on Pro plans) encrypted at rest off-host, and execute a staging `pg_restore` drill confirming full restore + `/slip/:code` validation before production launch.

---

### 5. Connection Recovery & Error Handling (`SIG-03`, `SIG-07` — **HIGH / LOW**)

* **Transaction Cleanup Bug in Spec (`SIG-03` — HIGH):**
  In [`SUPABASE_FINAL_MIGRATION_SPECIFICATION.md:278`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md#L278):
  ```ts
  try { await client.query('BEGIN'); ... } catch { await client.query('ROLLBACK'); throw err; } finally { client.release(); }
  ```
  If `client.query(...)` fails because the underlying TCP socket reset (`ECONNRESET`, `08006`, `57P01`), executing unguarded `await client.query('ROLLBACK')` **throws a secondary error that hides the true root-cause error**, and calling plain `client.release()` can return a broken or inconsistent connection back into `pg.Pool`!
* **Required Fixes (`SIG-03`, `SIG-07`):**
  1. Guard rollback inside `catch`: `await client.query('ROLLBACK').catch(() => {});`.
  2. Track `let destroyClient: Error | boolean = false;` (set `true` on any non-domain, non-constraint DB/socket/timeout error, or unconditionally check `err`) and call **`client.release(destroyClient)`** inside `finally` so `pg.Pool` destroys broken sockets rather than recycling them.
  3. Keep `pool.on('error', ...)` **and** verify via automated fault-injection testing that dropping all idle TCP connections (or temporarily restarting the PostgreSQL backend) results in automatic fresh reconnection on subsequent requests and recovery of `/healthz` from `503` back to `200` without restarting Express.
  4. (`SIG-07` — LOW): Add bounded startup retry (e.g., `3` attempts, `1500 ms` delay) in `initBookingsDb()` for transient pooler cold-starts while still propagating final failure into `SEC-4A-02` `closeBookingsDb()`.

---

## Additional Verification Checks

| Check | Result | Verified Notes |
| :--- | :---: | :--- |
| **`VAL-01` – `VAL-10` Coverage** | **PASS (with conditions)** | All 10 Phase 1.1 findings (`VAL-01` constraint inspection, `VAL-02` Root CA TLS, `VAL-03` `BIGINT`/`TIMESTAMPTZ`, `VAL-04` `kdc_app`, `VAL-05` Hostinger KVM VPS, `VAL-06` 2-arg locks, `VAL-07` `unhandledRejection`/async guards, `VAL-08` `pool.on('error')`, `VAL-09` strict `>` & HMAC IP hash, `VAL-10` 7d purge / 22-ch `slip_code` / `Date.UTC`) are explicitly carried into Sections 1–13 and `DEC-01`–`DEC-11`. |
| **Contradiction Check (`DEC-01` – `DEC-11`)** | **1 MINOR CONTRADICTION (`SIG-04`)** | `Section 3` (`statement_timeout: 5000` inside `Pool`) conflicted with `:6543` Transaction Mode restriction against session state. Resolved via `SIG-04` (use role defaults `ALTER ROLE kdc_app SET ...` + `query_timeout` + `SET LOCAL`). |
| **API & Clinic Desk Preservation** | **PASS** | Zero changes to HTTP methods, routes, response JSON schemas, status codes, booking caps (`2` phone / `3` IP / `20` burst), 30-min clinic schedules, Desk auth cookies, CSRF defenses, or PDF generation (`appointmentPdfDoc.ts`). |
| **ETL Idempotency & Reconciliation** | **PASS (with `SIG-02`)** | Pre-cutover WAL checkpoint, conflict pre-check, `ON CONFLICT DO NOTHING`, boolean/epoch/UTF-8 en-dash preservation, and per-status count reconciliation are solid once paired with `SIG-02` reverse-sync rollback protection. |
| **Missing Production Requirements** | **`SIG-05`, `SIG-08`, `SIG-09`** | Startup schema-verification query (no DDL in `kdc_app`), PostgreSQL integration parity for [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts), and alerting on `/healthz` `503` & backup drills. |

---

## Mandatory Phase 2 Pre-Conditions Checklist

Phase 2 code/SQL implementation is **APPROVED WITH CONDITIONS** pending completion of:
1. Resolve **`BLK-01` – `BLK-05`** (staging `kdc_app.<project-ref>` Supavisor auth test, exact pooler hostname/port/`supabase-root.crt`, SQLite ETL scope, `IP_HASH_SECRET` vs HKDF decision, Cloudflare confirmation).
2. Incorporate **`SIG-01` – `SIG-09`** into Phase 2 SQL migrations, `server/bookingsDb.ts`, `server.ts`, tests, and deployment runbooks—specifically:
   - **`SIG-01`:** `/healthz` client destruction on timeout (`client.release(err)`) + `SET LOCAL statement_timeout = '2000ms'`.
   - **`SIG-02`:** Reverse-sync PostgreSQL → SQLite failback script + frequent burn-in backups + tested `pg_restore` drill.
   - **`SIG-03`:** `ROLLBACK.catch(() => {})` + `client.release(destroyClient)` + verified pool recovery test.
   - **`SIG-04`:** Role-level `ALTER ROLE kdc_app SET statement_timeout / lock_timeout / idle_in_transaction_session_timeout` + `Pool` `query_timeout`.
   - **`SIG-05`:** Explicit `REVOKE CREATE ON SCHEMA public`, `ALTER DEFAULT PRIVILEGES`, role-membership checks, and non-DDL startup schema verification in `initBookingsDb()`.
   - **`SIG-06`:** Native IPv6 lowercase/canonical normalization + defensive single-entry `patientPhone` normalization in `bookAppointmentAtomically`.
   - **`SIG-07`–`SIG-09`:** Bounded startup retry, `tests/deskAuth.test.ts` Postgres test target, and operational monitoring/alerting rules.

---

*Strictly read-only Phase 1.3 technical sign-off complete. No source code, tests, SQL migrations, dependencies, `.env` files, Git state, Supabase resources, Hostinger setups, credentials, or production data were touched.*
