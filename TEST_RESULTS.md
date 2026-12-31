# TEST_RESULTS.md — Krishna Dental Clinic

**Last Executed:** 2026-12-31 (Phase 0 Baseline on `Krishna-Dental-Clinic-Export-20261229`)  
**Node / npm:** Node `v26.14.0` (`.node-version`: `22.13`), npm `11.21.3`

---

## 1. Executed Phase 0 Verification Commands & Results

| Check | Command | Exit Code | Result |
| --- | --- | :---: | --- |
| **TypeScript Type-Check** | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** — 0 errors |
| **Automated Test Suite** | `$env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npm test` (`tsx --test --test-concurrency=1 tests/*.test.ts`) | `0` | **PASS** — **96 tests: 86 passed, 0 failed, 10 skipped** (duration `81.7s`) |
| **Production Build** | `npm run build` (`cross-env NODE_ENV=production vite build`) | `0` | **PASS** — 2,548 modules transformed in `4.64s` (`dist/` generated) |
| **Live DB Integrity** | `Get-FileHash ..\data\clinic-bookings.sqlite -Algorithm SHA256` | `0` | **UNCHANGED** (`BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) |

---

## 2. Skipped Tests Breakdown (10 Tests)

All 10 skipped tests require live PostgreSQL connection strings (`TEST_DATABASE_URL` and/or `TEST_MIGRATION_DATABASE_URL`) targeting an isolated non-production PostgreSQL instance (intentionally unconfigured in Phase 0):
- `Live PostgreSQL Stage 5A: initializeDatabaseRuntime...` (`databaseFactory.test.ts`)
- `Live PostgreSQL Stage 3-5: strict TLS SANs, schema/privilege startup audit...` (`pgFoundation.test.ts`)
- `Live PostgreSQL Stage 4: transactions, concurrency advisory locks, RLS...` (`postgresAdapter.test.ts`)
- `Phase 4 (Live PG18 kdc_app)...` & `AUD71-01/05 (Live PG18 kdc_app)...` (`stage7Remediation.test.ts` / `stage7_2Remediation.test.ts`)
- `Stage 6 Live PG18 Rehearsal...` (`sqliteToPostgresMigration.test.ts`)
- `Stage 8A Phase 0 Live PG18...` (`stage8Phase0.test.ts`)
- Plus remaining live-PG integration assertions in `runtimeIntegration.test.ts` / `optionalEmailBooking.test.ts`.

---

## 3. Not Yet Verified in Phase 0

- Live Express + API end-to-end browser walkthrough across Light Clinical Teal & Dark Obsidian at `390px`, `768px`, and `1440px` (`AdminDashboardPage` + portal flows).
- Live Resend email delivery & WhatsApp Cloud API (`v27.0`) / Twilio sandbox delivery.
- Automated tests for TOTP MFA (not yet implemented) and wired patient confirmation emails (not yet wired).
