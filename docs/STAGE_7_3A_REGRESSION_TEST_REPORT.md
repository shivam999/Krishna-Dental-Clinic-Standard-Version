# Krishna Dental Clinic — Stage 7.3A Regression Test Report

**Date:** 2026-12-14  
**Test File Added:** [`tests/stage7_3ARemediation.test.ts`](../tests/stage7_3ARemediation.test.ts)  
**Target Finding:** `AUD71-05` (`defaultPermissionsForRole`, `getPortalRoleSetupMode`, `SqlitePortalRepository`, and `SqliteDatabaseRuntime` configuration injection parity)

---

## 1. Regression Coverage Added

Four focused regression tests were added in [`tests/stage7_3ARemediation.test.ts`](../tests/stage7_3ARemediation.test.ts), using isolated temporary SQLite databases under `os.tmpdir()` and restoring all touched `process.env` keys inside `finally`:

1. **`AUD71-05 (Stage 7.3A): defaultPermissionsForRole honors missing, explicit, and default configuration cleanly`** (`6.89ms` full run / `3.42ms` standalone)
   - Missing config (`{}`) keeps doctor payment writes `false` even when `process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'true'`.
   - Staff permissions remain unchanged (`canRecordPayments: true`, `canEditClinicalNotes: false`).
   - Explicit `{ DOCTOR_PAYMENT_WRITE_ENABLED: 'false' }` and `{ DOCTOR_PAYMENT_WRITE_ENABLED: ' true ' }` override conflicting `process.env` values cleanly.
   - Omitting `env` preserves default `process.env` resolution.

2. **`AUD71-05 (Stage 7.3A): getPortalRoleSetupMode honors injected env for missing, partial, and explicit credentials`** (`89.97ms` full run / `80.65ms` standalone)
   - Empty injected env (`{}`) returns `'locked'` (prod) / `'unclaimed'` (dev) even while conflicting `STAFF_PORTAL_*` / `DOCTOR_PORTAL_*` credentials exist in `process.env`.
   - Partial injected credentials (username without password) stay `'locked'` in production.
   - Explicit injected staff/doctor credentials return `'configured'` even when `process.env` is cleared.
   - Explicit boolean override (`envConfiguredOverride = false` or `true`) preserves existing override precedence.

3. **`AUD71-05 (Stage 7.3A): independent SqlitePortalRepository & SqliteDatabaseRuntime instances apply distinct injected env configs`** (`684.43ms` full run / `486.70ms` standalone)
   - Two `SqliteDatabaseRuntime` instances (`rtEnabled` with `DOCTOR_PAYMENT_WRITE_ENABLED: 'true'` vs `rtDisabled` with `'false'`) claim local dev doctor accounts with matching injected permissions regardless of conflicting `process.env`.
   - Two independent `SqlitePortalRepository` instances (`repoEnabled` vs `repoDisabled`) plus a default `new SqlitePortalRepository()` concurrently query the same doctor account (`permissions_json = '{}'`), returning distinct setup modes (`'configured'` vs `'locked'`) and distinct effective payment permissions across `authenticatePortalAccount`, `resolveActivePortalSession`, `getPortalAccountById`, and `updatePortalAccountPermissions`.

4. **`AUD71-05 (Stage 7.3A): PostgresPortalRepository behavior remains unchanged under injected env`** (`281.50ms` full run / `187.06ms` standalone)
   - Verifies existing `PostgresPortalRepository` constructor injection (`DOCTOR_PAYMENT_WRITE_ENABLED = 'true'` vs `'false'` and `getPortalRoleSetupMode`) continues operating identically against a mock `PgPoolLike`.

---

## 2. Verification Command Results

| Check | Command | Observed Result |
| :--- | :--- | :--- |
| TypeScript Check | `npm run lint` (`tsc --noEmit`) | **PASS** — Exit code `0`, `0` errors |
| Production Build | `npm run build` (`vite build`) | **PASS** — Exit code `0`, `dist/index.html` `6.39 kB` |
| Targeted Stage 7.3A Suite | `npx tsx --test tests/stage7_3ARemediation.test.ts` | **PASS** — `4` passed, `0` failed, `0` skipped (`2,289.46ms`) |
| Full Offline Test Suite | `npx tsx --test tests/*.test.ts` | **PASS** — `78` total: **`68` passed**, **`0` failed**, **`10` skipped** (`45,174.39ms`; the 10 skipped tests are live PostgreSQL integration tests explicitly gated on `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` being unset) |
| Workspace SQLite Integrity | `Get-FileHash data\clinic-bookings.sqlite -Algorithm SHA256` | **PASS** — Unchanged: `6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247` |

*(Note: Skipped live PostgreSQL tests in the offline test run are counted separately as skipped and are not counted as passed; Stage 7.3A introduced zero PostgreSQL code changes and verified existing `PostgresPortalRepository` env injection behavior directly.)*
