# Phase 2A.3 — Live Isolated PostgreSQL 18.4 Validation Report

**Validation Date:** 2026-12-11  
**Target Environment:** Isolated Native Scratch Cluster `PostgreSQL 18.4` (`127.0.0.1:55432`, DB `kdc_test_db`, Data Dir `C:\Users\sivas\AppData\Local\Temp\kdc-pg18-scratch-data`)  
**Active Application Status:** **SQLite Preserved** — `server.ts`, `server/bookingsDb.ts`, Clinic Desk auth, booking routes, and host service `postgresql-x64-18` (`5432`) remain completely untouched.  
**Scratch Cluster State Post-Validation:** **Running** on `127.0.0.1:55432` (managed background daemon; zero credentials saved on disk).

---

## 1. Real PostgreSQL Tests Executed & Verified

### Stage 1 — Single-User Credential Recovery & Strict Scratch TLS
- **Single-user password recovery:** Confirmed prior scratch PID exited with setup shell (`no server running`); removed stale `postmaster.pid`, reset `kdc_test_admin` password via `postgres.exe --single` (`password_encryption=scram-sha-256`) using an in-memory random alphanumeric token (`SINGLE_USER_PASSWORD_RESET => OK`).
- **Ephemeral X.509 v3 Test CA & SAN Server Cert:** Minted throwaway Root CA (`v3_ca`, `CA:true`, `%TEMP%\kdc-pg18-scratch-certs\test-root.crt`) and leaf cert (`DNS:localhost, IP:127.0.0.1`, removed CA key post-signing), enabled `ssl = on` in `$scratchDir\postgresql.conf`, and restarted on `127.0.0.1:55432`.
- **Verified Auth & TLS:** `psql.exe` authenticated as `kdc_test_admin` to `kdc_test_db` under `PGSSLMODE=verify-full` across both `127.0.0.1` (`TLSv1.3`, `pg_stat_ssl.ssl = t`) and `localhost` (`localhost_san_ok`).

### Stage 2 — Twice-Executed Migrations & Transactional Rollback
1. **First execution (`0001_initial_schema.sql` then `0002_rls_and_role.sql`):** Executed cleanly (`BEGIN ... COMMIT`), creating all 4 tables, indexes, `kdc_app`, role timeouts, and RLS policies.
2. **Prepared isolated simulation roles & schema:** Created `anon`, `authenticated` (`NOLOGIN`), and `vault` (revoked from `PUBLIC`) strictly inside scratch `kdc_test_db`.
3. **Second execution (`0001` then `0002`):** Completed cleanly (`COMMIT` with PostgreSQL `already exists, skipping` notices for tables/indexes, and atomic `DROP POLICY` / `CREATE POLICY` replacement).
4. **Transactional rollback proof:** `BEGIN; CREATE TABLE public._tx_rollback_probe (x int); DO $$ BEGIN RAISE EXCEPTION 'simulated_migration_failure'; END $$; COMMIT;` rolled back cleanly (`probe_table_exists = 0`).
5. **Post-activation re-run proof:** Activated `kdc_app` (`LOGIN PASSWORD` in memory), then re-executed `0002_rls_and_role.sql` a **third time** — confirmed `kdc_app`'s `LOGIN` bit and password remained intact (`tests/pgFoundation.test.ts` authenticated cleanly right afterward).

### Stage 3 — Live `kdc_app` Privileges, RLS, Timeouts & Partial Unique Index
- **Public Role Denials (`psql`):**
  - `SET ROLE anon; SELECT count(*) FROM public.appointments;` → `ERROR: permission denied for table appointments` (exit `1`).
  - `SET ROLE authenticated; SELECT count(*) FROM public.appointments;` → `ERROR: permission denied for table appointments` (exit `1`).
  - `pg_policies` verified exactly 4 policies (`appointments`, `desk_config`, `desk_sessions`, `ip_daily_bookings`), all scoped strictly `TO {kdc_app}`.
- **Live Node/PostgreSQL Test Suite (`tests/pgFoundation.test.ts`, `2207.31ms`, synthetic data only, cleaned afterward):**
  - `initPgPoolWithRetry` + `verifyPgSchemaAndPrivileges` passed with `enforceLeastPrivilege: true` (`currentUser = 'kdc_app'`, 4 tables, 4 RLS tables, `idx_appointments_active_slot`, `vault` schema denied).
  - Verified active role GUCs: `statement_timeout = '5s'`, `lock_timeout = '3s'`, `idle_in_transaction_session_timeout = '10s'`.
  - Verified `SQLSTATE 42501` (`insufficient_privilege`) denials for `kdc_app` on: `CREATE TABLE`, `DROP TABLE`, `TRUNCATE ip_daily_bookings`, `SELECT ... FROM pg_authid`, `UPDATE public.desk_config`, and `DELETE FROM public.desk_config`.
  - Verified `kdc_app` permitted DML (`INSERT`/`SELECT` on `desk_config`, `INSERT`/`UPDATE`/`DELETE` on `appointments`) and partial unique index behavior: duplicate `'confirmed'` slot failed with `err.code === '23505' && err.constraint === 'idx_appointments_active_slot'`, while cancelling the first `'confirmed'` row allowed a new `'confirmed'` appointment on that same `(visit_date, slot_start_minutes)`.

### Stages 4 & 5 — Query Wrapper, Strict TLS & Connection Layer Against Live Postgres
- **Strict TLS & SAN checks:** Handshake with scratch Root CA (`rejectUnauthorized: true`) passed on both `127.0.0.1` and `localhost`; handshake with mismatched CA (`VALID_TEST_PEM`) **rejected** cleanly.
- **Query wrapper enforcement on live connection:** Pool-level `.query({ name: ... })`, checked-out client `.query({ name: ... })`, and `withPgTransaction` `.query({ name: ... })` all threw `NamedPreparedStatementForbiddenError` before reaching PostgreSQL; unnamed parameterized `executePgQuery(..., [42])` succeeded (`{ val: 42, role_name: 'kdc_app' }`).
- **Transaction rollback & pool health:** `withPgTransaction` rolled back an earlier `ip_daily_bookings` insert cleanly when a subsequent `23505` slot conflict threw inside the same transaction; `checkPgHealth` returned `{ ok: true }`; `runtime.close(3000)` returned `{ closed: true }`.

---

## 2. Complete Command & Test Execution Matrix (Static/Mocked vs. Live PostgreSQL)

| Check / Suite | Type | Result | Details |
| :--- | :--- | :---: | :--- |
| `npm run lint` (`tsc --noEmit`) | Static TS check | **PASS** | Exit `0`. |
| `npm run build` (`vite build`) | Production bundle | **PASS** | Exit `0`, `1,944` modules in `10.74s`. |
| `tests/pgFoundation.test.ts` (tests 1–7) | Static SQL / unit / mocked `PgQueryable` & `PgPoolLike` | **7/7 PASS** | Covers DDL regex, env/TLS parser, mocked catalog/RLS, `SIG-01`/`SIG-03`/`SIG-07` fault injection, spy wrapper. |
| `tests/pgFoundation.test.ts` (test 8) | **Real PostgreSQL 18.4 live execution** | **1/1 PASS** | Duration `2207.31ms`; strict TLS SANs, `verifyPgSchemaAndPrivileges`, `kdc_app` GUCs/permissions/denials, `idx_appointments_active_slot`, query wrapper, `withPgTransaction` rollback, and `checkPgHealth`. |
| `tests/deskAuth.test.ts` | Live Express + SQLite regression | **2/2 PASS** | Duration `8307.06ms`; confirms SQLite Clinic Desk auth & CSRF intact. |
| `tests/securityLogging.test.ts` | Live Express + SQLite regression | **3/3 PASS** | Duration `3661.23ms`; confirms `SEC-4A-01`/`02` intact. |
| Real Supabase Supavisor staging checks | Managed cloud pooler | **PENDING (`BLK-01`, `BLK-02`)** | **Not executed here** (see Section 3 below). |

**Failures Observed:** `0` failures in the executed test run after X.509 v3 CA extensions and OpenSSL config isolation were applied. *(During initial Stage 1 script bring-up, OpenSSL initially failed due to a missing `openssl.cnf` path from `psqlODBC` and a missing `-extensions v3_ca` CA basicConstraint flag; both were corrected cleanly for the throwaway scratch certs before full validation passed.)*

---

## 3. Supavisor Checks Explicitly Still Pending (Cannot Be Proven Locally)

Local native PostgreSQL 18.4 validation **does not** prove Supabase Supavisor compatibility. The following checks remain **`PENDING` / `BLOCKED`** until a real Supabase staging project is provisioned:
1. Custom-role authentication (`kdc_app.<project_ref>`) through Supavisor's tenant `auth_query` mechanism (`BLK-01`).
2. Production Supavisor pooler hostname/port (`:6543` Transaction Mode vs `:5432` Session Mode) and real project `supabase-root.crt` Root CA verification (`BLK-02`).
3. Live multiplexed Transaction Mode (`:6543`) verification under Supavisor for `executePgQuery`, `withPgTransaction`, `checkPgHealth`, and `ALTER ROLE kdc_app SET ...` GUC persistence.

---

## 4. Preservation & Cluster Status Confirmation

- **Host Windows PostgreSQL (`postgresql-x64-18`):** Verified `Running (Automatic)` on port `5432` (PID `1600`) after validation; untouched (`pg_hba.conf`, data dir, and unrelated databases unmodified and uninspected).
- **Application Code & SQLite:** `server.ts`, `server/bookingsDb.ts`, booking routes, Clinic Desk auth, and frontend remain unmodified with SQLite active.
- **Scratch Cluster:** Left **running** on `127.0.0.1:55432` as a managed background daemon awaiting explicit cleanup approval.
