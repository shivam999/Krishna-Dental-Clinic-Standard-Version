# TEST_RESULTS.md — Krishna Dental Clinic

**Last Executed:** 2027-01-01 (Phase 6 Zero-Skip SQLite + Live PG18 Verification on `Krishna-Dental-Clinic-Export-20261229`)  
**Node / npm:** Node `v26.14.0` (`.node-version`: `22.13`), npm `11.21.3`  
**Isolated PostgreSQL Target:** Disposable `initdb` cluster on `127.0.0.1:55433` (`TLSv1.3` `hostssl`, stopped & removed after run; local `:5432` untouched)

---

## 1. Executed Phase 6 Verification Commands & Results

| Check | Command | Exit Code | Result |
| --- | --- | :---: | --- |
| **TypeScript Type-Check** | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** — 0 errors |
| **Full Zero-Skip Test Suite** | `$env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npm test` (with `TEST_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL`, `TEST_MIGRATION_APP_URL`, `SUPABASE_DB_CA_PATH` targeting `127.0.0.1:55433`) | `0` | **PASS** — **102 tests: 102 passed, 0 failed, 0 skipped** (`110.3s`) |
| **Production Build** | `npm run build` (`cross-env NODE_ENV=production vite build`) | `0` | **PASS** — Vite production bundle built in `3.33s` |
| **Live DB Integrity** | `Get-FileHash ..\data\clinic-bookings.sqlite -Algorithm SHA256` | `0` | **UNCHANGED** (`BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) |

---

## 2. Live PostgreSQL 18 Tests Verified (Zero Skips)

- `Live PostgreSQL Stage 5A` (`databaseFactory.test.ts`) — **PASS**
- `Live PostgreSQL Stage 3-5` (`pgFoundation.test.ts`: strict TLS SANs, `kdc_app` least privilege, partial index, pool lifecycle) — **PASS**
- `Live PostgreSQL Stage 4` (`postgresAdapter.test.ts`: advisory locks, RLS, ledger & audit immutability) — **PASS**
- `Live PostgreSQL Stage 5B` (`runtimeIntegration.test.ts`: full HTTP E2E, concurrency, quotas, desk soft-cancel `200`, staff refund default denial `403`, granted refund `200`, clinical notes, `SIGTERM`) — **PASS**
- `DEF-02 & DEF-04 Live PG18 (kdc_app)` (`securityRemediation.test.ts`) — **PASS**
- `Stage 6 Live PG18 Rehearsal` (`sqliteToPostgresMigration.test.ts`: 12-table migration, resume, idempotency, 12-point reconciliation, `kdc_app` `HttpOnly` cookie verification) — **PASS**
- `Phase 4 (Live PG18 kdc_app)` & `AUD71-01/05` (`stage7Remediation.test.ts`, `stage7_2Remediation.test.ts`) — **PASS**
- `Stage 8A Phase 0 Live PG18` (`stage8Phase0.test.ts`) — **PASS**
- `Phase 6 Live PG18` (`phase6PostgresParity.test.ts`: `0006`–`0007` runtime parity, MFA persistence, `kdc_app` audit immutability, refund separation) — **PASS**
