# Phase 2A.1 — PostgreSQL Foundation Security & Authentication Review

**Review Date:** 2026-12-11  
**Reviewed Artifacts:** [`supabase/migrations/0001_initial_schema.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql), [`supabase/migrations/0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql), [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts), [`server/pgConnection.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts), [`tests/pgFoundation.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts), [`docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_FINAL_MIGRATION_SPECIFICATION.md), and [`docs/SUPABASE_PHASE_1_3_FINAL_SIGNOFF.md`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/SUPABASE_PHASE_1_3_FINAL_SIGNOFF.md)  
**Review Mode:** Strictly Read-Only Audit — SQLite (`server.ts`, `server/bookingsDb.ts`) remains the active runtime database; zero code, SQL, secrets, Git state, Supabase resources, or deployments modified.

---

## Executive Summary & Explicit Recommendation

### **Recommendation for Phase 2B: APPROVED WITH CONDITIONS**

Phase 2A delivers a clean, well-structured PostgreSQL foundation (`pg.Pool` lifecycle, strict X.509 Root CA TLS verification with URL `sslmode` stripping, `SIG-01` health-check client eviction, `SIG-03` guarded transaction rollback + broken-socket destruction, `SIG-04` Transaction Mode alignment, and `SIG-05` non-DDL schema verification) while preserving SQLite completely intact.

However, **four unresolved issues** must be addressed explicitly before Phase 2B cutover and staging deployment:
1. **`AUTH-2A1-01` (HIGH):** `0002_rls_and_role.sql` leaves `kdc_app` as **`NOLOGIN NOINHERIT`**, which cannot authenticate directly through Supavisor unless an out-of-band `ALTER ROLE kdc_app WITH LOGIN PASSWORD ...` activation step is enforced **or** a separate `kdc_app_login` (`LOGIN INHERIT`) role is introduced with corresponding updates to timeouts and `pgSchemaVerify.ts`.
2. **`LIVE-2A1-01` (HIGH):** Zero PostgreSQL statements have been executed against a real PostgreSQL or Supabase Supavisor server yet (`Live PostgreSQL migration, RLS, and kdc_app privilege verification` was skipped because `TEST_DATABASE_URL` is unconfigured, even though host service `postgresql-x64-18` is present).
3. **`IDEM-2A1-01` (MEDIUM):** `0001_initial_schema.sql` and `0002_rls_and_role.sql` are not wrapped in explicit `BEGIN; ... COMMIT;` transactions, leaving an atomic window during `DROP POLICY IF EXISTS ...; CREATE POLICY ...;` re-runs and partial-failure exposure.
4. **`PRIV-2A1-01` / `CONN-2A1-01` (MEDIUM):** `pgSchemaVerify.ts` should extend public-role denial checks to `TRUNCATE, REFERENCES, TRIGGER`, verify `kdc_app` itself holds no accidental `UPDATE`/`DELETE` on `desk_config` or extra schema access (`extensions`, `supabase_functions`), and `createManagedPgPool` does not yet automatically enforce `assertUnnamedPgQuery` on all `Pool.query`/`Client.query` calls.

---

## 1. Runtime Role Architecture & Authentication Conclusion (`AUTH-2A1-01` — **HIGH**)

### Inspection Findings
- [`supabase/migrations/0002_rls_and_role.sql:70-91`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L70-L91) creates `kdc_app` with **`NOLOGIN`**, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE`, `NOBYPASSRLS`, `NOREPLICATION`, **`NOINHERIT`**. On re-execution (`ELSE` branch, `lines 82-88`), it omits `NOLOGIN`/`LOGIN` so a previously granted `LOGIN` bit is preserved.
- [`server/pgSchemaVerify.ts:207-211`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L207-L211) asserts `current_user === 'kdc_app'` (default `expectedRuntimeRole`).

### Authentication Analysis: Can `kdc_app NOLOGIN` Authenticate?
**No.** A `NOLOGIN` PostgreSQL role is rejected immediately on TCP/Supavisor login (`SQLSTATE 28000` / authentication refused). Because `0002_rls_and_role.sql` deliberately avoids embedding passwords in Git/migrations, **one of two explicit role architectures must be chosen and locked down before Phase 2B:**

| Architectural Dimension | **Option A: Direct Login Role `kdc_app` *(Recommended for Supavisor `:6543`)*** | **Option B: Separate Login Role `kdc_app_login` + Group Role `kdc_app`** |
| :--- | :--- | :--- |
| **Login Identity** | `kdc_app` (enabled out-of-band by DBA via `ALTER ROLE kdc_app WITH LOGIN PASSWORD '...';`) | `kdc_app_login` (`CREATE ROLE kdc_app_login WITH LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;` + `GRANT kdc_app TO kdc_app_login;`) |
| **Runtime Permission Role** | `kdc_app` (holds `USAGE ON SCHEMA public`, DML grants, `TO kdc_app` RLS policies) | `kdc_app` (`NOLOGIN`, holds `USAGE`, DML grants, `TO kdc_app` RLS policies) |
| **Role Membership & Inheritance** | Self-contained; zero role membership chain | `kdc_app_login` is a member of `kdc_app` with `INHERIT` enabled (and `kdc_app_login` must have zero membership in `postgres`, `anon`, `authenticated`, `pg_read_all_data`, etc.) |
| **Effective Role During App Queries (`current_user`)** | `kdc_app` natively for every statement (zero `SET ROLE` required on `:6543`) | `kdc_app_login` (`current_user`), exercising inherited privileges from `kdc_app` |
| **Role GUC Timeouts (`SIG-04`)** | `ALTER ROLE kdc_app SET statement_timeout / lock_timeout / idle_in_transaction_session_timeout` applies natively on connect | **Critical Gotcha:** Role GUCs on `kdc_app` do **NOT** inherit to `kdc_app_login`! Must set `ALTER ROLE kdc_app_login SET ...` directly |
| **RLS Policy Applicability** | Matches `TO kdc_app` directly (`kdc_app` non-owner + `NOBYPASSRLS`) | Matches `TO kdc_app` via `pg_has_role('kdc_app_login', 'kdc_app', 'USAGE')` because `kdc_app_login` holds `INHERIT` (non-owner + `NOBYPASSRLS`) |
| **Supavisor Username Format** | `kdc_app.<project_ref>` over `:6543` / `:5432` (password percent-encoded in URL) | `kdc_app_login.<project_ref>` over `:6543` / `:5432` |
| **Compatibility with Current Phase 2A Code** | **Compatible once DBA enables `LOGIN`** (`pgSchemaVerify.ts` already asserts `current_user === 'kdc_app'`) | **Incompatible as written:** `pgSchemaVerify.ts:207` fails (`kdc_app_login !== kdc_app`) unless `expectedRuntimeRole` & role-membership audit are updated |

### Explicit Design Recommendation (Option A vs Option B)
- **Adopt Option A (`kdc_app` as direct least-privilege login identity, activated out-of-band via `ALTER ROLE kdc_app WITH LOGIN PASSWORD '...'`)** unless operational policy strictly requires rotating multiple independent login identities (`kdc_app_login_a` / `kdc_app_login_b`). Option A avoids GUC inheritance pitfalls and needs zero per-transaction `SET ROLE` under Supavisor Transaction Mode (`:6543`).
- If **Option B** (separate login role) is ever required for zero-downtime password rotation via two member users, Phase 2B must: (1) create `kdc_app_login` with **`LOGIN INHERIT`** (`NOINHERIT` would strip all `kdc_app` grants and fail every query!), (2) apply `ALTER ROLE kdc_app_login SET statement_timeout/lock_timeout/idle_in_transaction_session_timeout`, (3) add a helper `assertHasEffectiveRole('kdc_app')` in `pgSchemaVerify.ts` alongside configurable `expectedRuntimeRole`, and (4) inspect transitive `pg_auth_members` privileges so `kdc_app_login` gains **only** `kdc_app` and nothing else.
- **Note on Supavisor Custom-Role Authentication (`BLK-01`):** Managed Supabase Supavisor expects `<role>.<project_ref>` and resolves custom roles dynamically against Postgres (`auth_query` / tenant lookup). Verify `kdc_app.<project_ref>` authentication against a live Supabase staging project (noting URL-encoding of special password characters) before Phase 2B production cutover.

---

## 2. Migration Idempotency Findings (`IDEM-2A1-01` — **MEDIUM**)

| Statement Group | File & Lines | Re-Run Idempotency | Failure / Concurrency Risk |
| :--- | :--- | :--- | :--- |
| `CREATE TABLE IF NOT EXISTS` (`appointments`, `ip_daily_bookings`, `desk_config`, `desk_sessions`) | [`0001:5-60`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql#L5-L60) | **Yes** (no-op if table exists) | No `BEGIN ... COMMIT` transaction boundary; partial failure leaves subset of tables created. Does not alter existing columns if later edited (future schema updates require `0003_*.sql`). |
| `CREATE [UNIQUE] INDEX IF NOT EXISTS` | [`0001:31-62`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql#L31-L62) | **Yes** | Atomic only if wrapped in `BEGIN ... COMMIT`. |
| `REVOKE CREATE / REVOKE ALL ON TABLE` | [`0002:13-43`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L13-L43) | **Yes** (guarded for `anon`/`authenticated` existence) | Fails mid-script if run before `0001` (line 13 `REVOKE CREATE` commits while line 16 fails unless wrapped in `BEGIN ... COMMIT`). |
| `ALTER DEFAULT PRIVILEGES IN SCHEMA public` | [`0002:46-61`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L46-L61) | **Yes** | Applies only to the executing admin role (`current_user` = `postgres`); re-running as a different admin role leaves `postgres` default privileges untouched unless both `0001` & `0002` run as `postgres`. |
| `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` | [`0002:64-67`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L64-L67) | **Yes** | Safe on repeat runs. |
| `DO $$ CREATE ROLE / ALTER ROLE kdc_app` + `ALTER ROLE SET ...` + `GRANT` | [`0002:70-109`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L70-L109) | **Yes** (`ELSE` preserves `LOGIN`/password) | Safe; note that if `kdc_app` stays `NOLOGIN`, runtime cannot connect until activated out-of-band. |
| `DROP POLICY IF EXISTS ...; CREATE POLICY ...;` | [`0002:112-138`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L112-L138) | **Yes on serial runs** | **Concurrency Hazard (`IDEM-2A1-01`):** Without `BEGIN; ... COMMIT;`, re-running `0002` against active traffic creates a microsecond gap after `DROP POLICY` where `kdc_app` queries fail RLS silently (`0` rows / `42501`). |

**Required Correction (`IDEM-2A1-01`):** Wrap both `0001_initial_schema.sql` and `0002_rls_and_role.sql` in `BEGIN; ... COMMIT;` so repeated execution is **failure-atomic** and policy replacement is MVCC-atomic with zero transient permission drops.

---

## 3. Effective Privilege & RLS Findings (`PRIV-2A1-01` — **MEDIUM**)

Inspecting [`0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql) alongside [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts):

### Verified Controls
- **Zero Superuser / Admin Flags:** `kdc_app` enforces `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`, and [`pgSchemaVerify.ts:212-223`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L212-L223) refuses startup if `rolsuper`, `rolbypassrls`, `rolcreatedb`, or `rolcreaterole` is true.
- **No Table Ownership & No `public` DDL:** Tables are owned by `postgres` (`pgSchemaVerify.ts:226-232`), `REVOKE CREATE ON SCHEMA public FROM PUBLIC, kdc_app` prevents creating rogue objects, and [`pgSchemaVerify.ts:221`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L221) verifies `has_schema_privilege(current_user, 'public', 'CREATE') === false`.
- **Supabase Schema Isolation & Built-In Roles:** `pgSchemaVerify.ts:235-261` explicitly verifies zero `USAGE` on `auth`, `storage`, `realtime` and zero membership in `pg_read_all_data`, `pg_write_all_data`, `pg_execute_server_program`, `pg_read_server_files`, and `pg_write_server_files`.
- **RLS Coverage:** All 4 tables enforce `ENABLE ROW LEVEL SECURITY` (`pgSchemaVerify.ts:156-177`), `REVOKE ALL` removes public grants (`0002:16-43`), and `TO kdc_app` policies govern runtime DML cleanly under `NOBYPASSRLS`.

### Privilege Verification Gaps Found (`PRIV-2A1-01`)
1. **`anon` / `authenticated` Privilege Check Scope ([`pgSchemaVerify.ts:189`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L189)):**
   Currently queries `'SELECT, INSERT, UPDATE, DELETE'` (`OR` semantics in PostgreSQL). Expanding to `'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'` (and checking `pg_policies` contains zero policies referencing `anon`, `authenticated`, or `PUBLIC`) verifies full defense-in-depth.
2. **Missing Negative Grant Checks for `kdc_app` Itself:**
   `pgSchemaVerify.ts` does not assert that `kdc_app` lacks **`TRUNCATE, REFERENCES, TRIGGER`** on all 4 tables, lacks **`UPDATE, DELETE`** on `desk_config` (intentionally omitted in `0002:109`), and lacks unintended access to `extensions`, `supabase_functions`, or `vault` schemas if present.

---

## 4. Connection, TLS & Supavisor Compatibility Findings (`CONN-2A1-01` — **MEDIUM**)

Inspecting [`server/pgConnection.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts):

| Security / Reliability Control | Code Reference | Verification Result |
| :--- | :--- | :--- |
| **Strict Certificate Verification & Root CA** | [`pgConnection.ts:86-126, 167-170`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L86-L126) | **STRONG:** Requires `SUPABASE_DB_CA_PATH` or `SUPABASE_DB_CA_CERT`, parses PEM structurally via `crypto.X509Certificate`, strips `?sslmode=` / `?sslrootcert=` params so URL flags cannot disable verification (`VAL-02`), and sets `ssl: { ca, rejectUnauthorized: true }` unconditionally. Zero `rejectUnauthorized: false` branches exist. |
| **Credential Redaction** | [`pgConnection.ts:128-176`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L128-L176) | **STRONG:** Configuration errors never print `DATABASE_URL` passwords; `sanitizedTarget` exposes only `hostname[:port]/db`. |
| **Supavisor Transaction Mode (`:6543`) Compatibility** | [`pgConnection.ts:180-184, 202-213`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L202-L213) | **GOOD (1 enforcement gap `CONN-2A1-01`):** `PoolConfig` correctly omits session `statement_timeout` (`SIG-04`), and `assertUnnamedPgQuery` rejects `{ name: ... }`. **Gap:** `createManagedPgPool` returns the raw `pg.Pool` without automatically intercepting `pool.query`/`client.query` calls, so callers must remember to invoke `assertUnnamedPgQuery` or route through a Phase 2B query wrapper. |
| **Pool Connection Timeouts & `pool.on('error')`** | [`pgConnection.ts:171-175, 215-226`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L215-L226) | **STRONG:** `max: 5`, `connectionTimeoutMillis: 5000`, `idleTimeoutMillis: 30000`, `query_timeout: 5000`, and `pool.on('error')` handles idle disconnects safely with sanitized error codes. |
| **Health-Check Timeout & Socket Destruction (`SIG-01`)** | [`pgConnection.ts:326-404`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L326-L404) | **STRONG (1 latency note):** Executes `BEGIN READ ONLY; SET LOCAL statement_timeout; SELECT 1 AS ok; COMMIT;`, destroys late `pool.connect()` orphans via `client.release(true)`, detaches `Promise.race` loser rejections cleanly, and destroys stalled query sockets via `client.release(timeoutErr)`. *Operational note:* 4 round trips consume 4x WAN RTT inside the `2000 ms` `/healthz` budget. |
| **Transaction Rollback & Client Eviction (`SIG-03`)** | [`pgConnection.ts:289-312`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L289-L312) | **STRONG:** Guards `ROLLBACK` (`catch(() => {})`) so broken-socket rollback errors cannot mask root errors, and passes socket/timeout failures (`08*`, `57P*`, `57014`, `53300`, `ECONN*`, `ETIMEDOUT`) to `client.release(failureToDestroy)` while reusing healthy clients after `22*`/`23*` constraint errors. |
| **Startup Retry & Bounded Shutdown (`SIG-07`)** | [`pgConnection.ts:406-514`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L406-L514) | **STRONG:** Bounded retry backoff (`3` attempts), instant abort without retry on `PgSchemaVerificationError`, idempotent `closeOnce()`, and bounded `3000 ms` `pool.end()` drain race. |

---

## 5. Actual PostgreSQL Integration Tests vs. Mock / Static Tests

**Honest Verification Boundary:** No live PostgreSQL integration tests have executed yet (`LIVE-2A1-01`).

| Test Category | Source | Execution Method | Status Observed |
| :--- | :--- | :--- | :--- |
| SQL DDL, role flags, timeout GUCs & zero hardcoded secrets | [`tests/pgFoundation.test.ts:155-186`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L155-L186) | Static regex verification of `0001`/`0002` files | **PASSED** (static only; not parsed by PostgreSQL engine) |
| `DATABASE_URL` validation, credential redaction, Root CA `X509Certificate` & `sslmode` stripping | [`tests/pgFoundation.test.ts:188-241`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L188-L241) | Unit test using Node `tls.rootCertificates[0]` | **PASSED** (config parser only; no live TLS handshake against Supavisor) |
| `assertUnnamedPgQuery` prepared statement guard | [`tests/pgFoundation.test.ts:243-250`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L243-L250) | Unit test | **PASSED** |
| `verifyPgSchemaAndPrivileges` (missing tables/types, RLS off, `anon` leak, `postgres`/`BYPASSRLS`/ownership/`auth` failures) | [`tests/pgFoundation.test.ts:252-317`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L252-L317) | **Mocked** `PgQueryable` (`buildHealthySchemaMock`) | **PASSED** (**mocked catalog responses only**, not real PostgreSQL engine) |
| `checkPgHealth`, `withPgTransaction`, `initPgPoolWithRetry`, `closePgPool` | [`tests/pgFoundation.test.ts:319-550`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L319-L550) | **Mocked** `PgPoolLike` fault-injection doubles | **PASSED** (mocked sockets/timers only) |
| Real PostgreSQL migration, RLS, `anon` denial, `kdc_app` permitted DML vs denied DDL/schema tests | [`tests/pgFoundation.test.ts:552-578`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts#L552-L578) | Real `pg` connection (`TEST_DATABASE_URL`) | **SKIPPED / NOT EXECUTED** (`TEST_DATABASE_URL` unset; local `postgresql-x64-18` service detected running on host OS without workspace test DB credentials configured) |
| SQLite Clinic Desk & security logging regressions | [`tests/deskAuth.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts), [`tests/securityLogging.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/securityLogging.test.ts) | Live `server.ts` against SQLite | **PASSED** (`2/2` and `3/3`; confirms SQLite untouched) |

---

## 6. Outstanding Blockers & Required Conditions Before Phase 2B Completion

1. **Resolve Role Activation Standard (`AUTH-2A1-01` — Must Close Before Phase 2B Runtime Tests):**
   Explicitly lock Option A (direct `kdc_app` login enabled out-of-band by DBA via `ALTER ROLE kdc_app WITH LOGIN PASSWORD '...'`) or Option B (`kdc_app_login` with `LOGIN INHERIT`, mirrored GUC timeouts, and updated `pgSchemaVerify.ts`), and document the Supavisor `kdc_app.<project_ref>` connection format cleanly in the provisioning runbook.
2. **Execute Live PostgreSQL & Supabase Supavisor Integration Tests (`LIVE-2A1-01`, `BLK-01`, `BLK-02`):**
   Against an isolated PostgreSQL instance (`TEST_DATABASE_URL`) and Supabase staging project:
   - Execute `0001_initial_schema.sql` and `0002_rls_and_role.sql` **twice** in sequence to prove true idempotency in PostgreSQL.
   - Verify actual **permitted** operations as `kdc_app` (DML on clinic tables, `idx_appointments_active_slot` behavior) and actual **denied** operations (`anon`/`authenticated` `SELECT/INSERT` rejected, `kdc_app` `CREATE TABLE` / `DROP TABLE` / `TRUNCATE` / `auth` / `storage` access rejected with `42501`).
   - Verify Supavisor `:6543` TLS handshake with real `supabase-root.crt` (`rejectUnauthorized: true`) and custom role `kdc_app.<project_ref>` authentication.
3. **Wrap Migrations in Explicit `BEGIN; ... COMMIT;` (`IDEM-2A1-01`)** cleanly at the start of Phase 2B.
4. **Tighten `pgSchemaVerify.ts` & Query Wrapper (`PRIV-2A1-01`, `CONN-2A1-01`):**
   Expand `has_table_privilege` public checks to `'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'`, assert `kdc_app` lacks `TRUNCATE`/`REFERENCES`/`TRIGGER` and extra schema access, check `pg_policies`, and enforce `assertUnnamedPgQuery` in a centralized query executor wrapper.
5. **Remaining Infrastructure Decisions (`BLK-03` – `BLK-05`):**
   Existing SQLite data ETL scope (`BLK-03`), `IP_HASH_SECRET` vs HKDF (`BLK-04`), and Cloudflare proxy configuration on Hostinger VPS (`BLK-05`).

---

*Phase 2A.1 read-only security & authentication review complete. Active SQLite application (`server.ts`, `server/bookingsDb.ts`), booking flows, Clinic Desk auth, and frontend UI remain completely untouched.*
