# Phase 2A.2 — PostgreSQL Foundation Corrections Report

**Implementation Date:** 2026-12-11  
**Baseline:** [PHASE_2A_1_AUTHENTICATION_AND_SECURITY_REVIEW.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/PHASE_2A_1_AUTHENTICATION_AND_SECURITY_REVIEW.md)  
**Active Runtime Status:** **SQLite Preserved** — `server.ts`, `server/bookingsDb.ts`, Clinic Desk auth, booking routes, and frontend UI remain unchanged. Zero passwords/secrets generated, zero Supabase projects created, zero deployments or Git actions run.

---

## 1. Corrections Applied

| ID / Area | File(s) Modified | Change Summary |
| :--- | :--- | :--- |
| **`AUTH-2A1-01` (Option A Role Identity)** | [`supabase/migrations/0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql#L1-L21) | Adopted Option A cleanly: `kdc_app` is the direct PostgreSQL login and runtime identity (`Supavisor username format: kdc_app.<project_ref>`). Preserves `NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION NOINHERIT`, provisions `NOLOGIN` initially with zero embedded passwords, preserves DBA-activated `LOGIN` state and password across re-runs (`ELSE` branch omits `LOGIN`/`NOLOGIN`/`PASSWORD`), and documents execution dependency strictly after `0001_initial_schema.sql`. |
| **`IDEM-2A1-01` (Migration Atomicity)** | [`supabase/migrations/0001_initial_schema.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql), [`supabase/migrations/0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql) | Wrapped both migrations in explicit `BEGIN;` and `COMMIT;` transaction boundaries so failed migrations roll back atomically and `DROP POLICY IF EXISTS ...; CREATE POLICY ...;` runs atomically inside MVCC. *(Real PostgreSQL twice-execution idempotency remains unverified until executed against a live PostgreSQL instance.)* |
| **`PRIV-2A1-01` (Extended Privilege & Policy Audit)** | [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L179-L315) | Expanded `anon` and `authenticated` negative checks to `'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'`; added `pg_policies` audit rejecting any policy granting access to `public`, `anon`, or `authenticated`; asserted `kdc_app` lacks `TRUNCATE, REFERENCES, TRIGGER` on all 4 clinic tables and lacks `UPDATE, DELETE` on `desk_config`; checked `USAGE, CREATE` denial across existing non-application schemas (`auth`, `storage`, `realtime`, `extensions`, `supabase_functions`, `vault`, `pgsodium`, `graphql`, `graphql_public`, `pgbouncer`, plus non-system schemas) while safely ignoring absent schemas. |
| **`CONN-2A1-01` (Centralized Unnamed-Query Wrapper)** | [`server/pgSchemaVerify.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgSchemaVerify.ts#L10-L22), [`server/pgConnection.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/pgConnection.ts#L180-L265) | Added `PgUnnamedQueryConfig` (`name?: never`), `wrapPgClient`, `wrapPgPool`, and `executePgQuery`, wired directly into `createManagedPgPool`. Both pool-level `.query()` and checked-out client / `withPgTransaction` `.query()` paths now enforce `assertUnnamedPgQuery` automatically before reaching the `pg` driver. |
| **Test Coverage** | [`tests/pgFoundation.test.ts`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/pgFoundation.test.ts) | Added assertions for `BEGIN;`/`COMMIT;` wrappers, `0002` dependency & `kdc_app.<project_ref>` documentation, `pg_policies` & `desk_config`/`TRUNCATE`/`vault`/`extensions` privilege failure cases, absent optional-schema safety, and spy tests proving both pool-level and checked-out-client/transaction query paths block named prepared statements prior to calling the driver. |

---

## 2. Verification Results (Executed After Final Edit)

| Command / Suite | Result | Observed Details |
| :--- | :---: | :--- |
| `npm run lint` (`tsc --noEmit`) | **PASS** | Exit code `0`; zero errors across workspace. |
| `npm run build` (`vite build`) | **PASS** | Exit code `0`; `1,944` modules built in `5.18s`. |
| `npx tsx --test tests/pgFoundation.test.ts` | **7 PASS / 1 SKIP / 0 FAIL** | Duration `1941.33ms`. All 7 static/unit/mock/spy suites passed; `Live PostgreSQL migration, RLS, and kdc_app privilege verification` was **skipped** (`TEST_DATABASE_URL is not configured in this environment`). Live PostgreSQL execution and double-run migration idempotency have **not** yet run against PostgreSQL. |
| `npx tsx --test tests/deskAuth.test.ts` | **2 PASS / 0 FAIL** | Duration `7425.42ms`. Active SQLite Clinic Desk cookie auth, refresh/restart persistence, CSRF, and logout revocation passed. |
| `npx tsx --test tests/securityLogging.test.ts` | **3 PASS / 0 FAIL** | Duration `3740.23ms`. Active SQLite `SEC-4A-01` redaction and `SEC-4A-02` startup DB cleanup passed. |

---

## 3. Supavisor Provisioning Reference (Pending Real Staging Infrastructure)

When staging/production PostgreSQL is provisioned later:
1. Run [`0001_initial_schema.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql) then [`0002_rls_and_role.sql`](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql) as `postgres`.
2. Activate `kdc_app` out-of-band as `postgres`: `ALTER ROLE kdc_app WITH LOGIN PASSWORD '<generated-secret>';`.
3. Connect Express via Supavisor using compound username **`kdc_app.<project_ref>`** (URL-encoding special password characters) and pinned Root CA (`SUPABASE_DB_CA_PATH` / `SUPABASE_DB_CA_CERT`).
4. Run both migrations twice against live PostgreSQL and execute `TEST_DATABASE_URL=... npx tsx --test tests/pgFoundation.test.ts` to establish live PostgreSQL proof before Phase 2B repository cutover.
