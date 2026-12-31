# Krishna Dental Clinic — Stage 7.3A Configuration Consistency Fix Report (`AUD71-05`)

**Date:** 2026-12-14  
**Scope:** Local workspace remediation for the remaining `AUD71-05` SQLite configuration-injection parity finding identified in [`STAGE_7_2_INDEPENDENT_VERIFICATION.md`](./STAGE_7_2_INDEPENDENT_VERIFICATION.md).  
**Constraints Respected:** Local workspace only; no dependencies added; no database schemas changed; no PostgreSQL behavior changed; original `data/clinic-bookings.sqlite` untouched (`SHA-256: 6A577803193AB9A4FC1BD4CE98B6051D8A020D8CDFC0F8CE83BFEB37615EA247`); PostgreSQL port `5432`, staging, and production untouched.

---

## 1. Root Cause Identified

During Stage 7.2 verification, [`server/portalDb.ts`](../server/portalDb.ts) was found to still read global `process.env` directly inside two helper paths used by [`SqlitePortalRepository`](../server/db/sqlite/SqlitePortalRepository.ts):

1. `defaultPermissionsForRole(role)` read `process.env.DOCTOR_PAYMENT_WRITE_ENABLED` directly, causing `parsePermissions`, `mapAccountRow`, `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `resolveActivePortalSession`, `getPortalAccountById`, and `updatePortalAccountPermissions` to ignore caller-injected environment settings.
2. `getPortalRoleSetupMode(role, isProduction, envConfiguredOverride)` read `process.env.STAFF_PORTAL_*` / `process.env.DOCTOR_PORTAL_*` directly when `envConfiguredOverride` was `undefined`.
3. `SqlitePortalRepository` had no `env` constructor parameter, and `SqliteDatabaseRuntime` instantiated `new SqlitePortalRepository()` without passing `this.env`.

---

## 2. Implemented Changes

All changes follow the exact `env: Record<string, string | undefined> = process.env` convention already established in [`PostgresPortalRepository`](../server/db/postgres/PostgresPortalRepository.ts), [`SqliteDatabaseRuntime`](../server/db/sqlite/SqliteDatabaseRuntime.ts), and [`server/db/portalSeedConfig.ts`](../server/db/portalSeedConfig.ts), without introducing extra configuration abstractions or altering PostgreSQL logic.

### 2.1 [`server/portalDb.ts`](../server/portalDb.ts)
- Reused existing helpers from [`server/db/portalSeedConfig.ts`](../server/db/portalSeedConfig.ts) (`defaultPortalPermissionsForRole`, `isPortalRoleEnvConfigured`).
- Updated and exported `defaultPermissionsForRole(role, env = process.env)` to delegate to `defaultPortalPermissionsForRole(role, env)`.
- Updated internal permission helpers `parsePermissions(role, rawJson, env = process.env)` and `mapAccountRow(row, env = process.env)` to forward `env`.
- Updated `upsertConfiguredPortalAccountsList(seeds, env = process.env)` and `syncConfiguredPortalAccounts(env = process.env)` to pass `env` through `buildConfiguredPortalAccountSeeds(env)` and fallback defaults.
- Updated `getPortalRoleSetupMode(role, isProduction, envConfiguredOverride?, env = process.env)` to evaluate `isPortalRoleEnvConfigured(role, env)` when `envConfiguredOverride` is omitted, while preserving explicit `boolean` override behavior (`true` / `false`).
- Updated `claimLocalDevPortalAccount`, `authenticatePortalAccount`, `resolveActivePortalSession`, `getPortalAccountById`, and `updatePortalAccountPermissions` to accept optional trailing `env: Record<string, string | undefined> = process.env` and pass it into `defaultPermissionsForRole`, `parsePermissions`, and `mapAccountRow`.
- Verified via `Select-String` that zero direct `process.env.<KEY>` reads remain in `server/portalDb.ts`; `process.env` appears only as optional parameter defaults.

### 2.2 [`server/db/sqlite/SqlitePortalRepository.ts`](../server/db/sqlite/SqlitePortalRepository.ts)
- Added `constructor(private readonly env: Record<string, string | undefined> = process.env) {}` matching `PostgresPortalRepository`.
- Forwarded `this.env` from:
  - `syncConfiguredPortalAccounts`
  - `getPortalRoleSetupMode` (accepting `envConfiguredForRole?: boolean` so omitted overrides fall back cleanly to `this.env` while preserving `PortalRepository` interface compatibility)
  - `claimLocalDevPortalAccount`
  - `authenticatePortalAccount`
  - `getPortalAccountById`
  - `updatePortalAccountPermissions`
  - `resolveActivePortalSession`

### 2.3 [`server/db/sqlite/SqliteDatabaseRuntime.ts`](../server/db/sqlite/SqliteDatabaseRuntime.ts)
- Initialized `this.portals = new SqlitePortalRepository(this.env);` inside the `SqliteDatabaseRuntime` constructor (after `options` is bound), ensuring both `runtime.portals` and transactional `tx.portals` inherit the runtime's injected `env`.

---

## 3. Impact & Scope Boundaries

- **Unchanged behavior when `env` is omitted:** All standalone functions and `new SqlitePortalRepository()` default to `process.env` identically to prior behavior.
- **PostgreSQL untouched:** [`PostgresPortalRepository.ts`](../server/db/postgres/PostgresPortalRepository.ts), [`PostgresDatabaseRuntime.ts`](../server/db/postgres/PostgresDatabaseRuntime.ts), [`PortalRepository.ts`](../server/db/interfaces/PortalRepository.ts), and `server/db/migrations/` were not modified.
- **Authentication & authorization logic untouched:** Role checks, password hashing/verification, session expiration, and explicit per-account permission overrides remain identical.
