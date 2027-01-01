# TEST_RESULTS.md — Krishna Dental Clinic

**Last Executed:** 2027-01-01 (Phase 5 Complete on `Krishna-Dental-Clinic-Export-20261229`)  
**Node / npm:** Node `v26.14.0` (`.node-version`: `22.13`), npm `11.21.3`

---

## 1. Executed Phase 5 Verification Commands & Results

| Check | Command | Exit Code | Result |
| --- | --- | :---: | --- |
| **TypeScript Type-Check** | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** — 0 errors |
| **Automated Test Suite** | `$env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npm test` (`tsx --test --test-concurrency=1 tests/*.test.ts`) | `0` | **PASS** — **101 tests: 91 passed, 0 failed, 10 skipped** (`99.6s`) |
| **Production Build** | `npm run build` (`cross-env NODE_ENV=production vite build`) | `0` | **PASS** — Vite production bundle built in `3.49s` |
| **Live DB Integrity** | `Get-FileHash ..\data\clinic-bookings.sqlite -Algorithm SHA256` | `0` | **UNCHANGED** (`BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) |

---

## 2. Phase 5 Test Coverage Added (`tests/phase5PatientEmails.test.ts` — 2/2 PASS)

- **Unit:** Verifies `validateProductionEmailConfig` rejects missing or `.local` `CLINIC_NOTIFY_FROM_EMAIL` when `RESEND_API_KEY` is set in production, verifies `resolveEmailFromAddress` returns `''` in production when unset, verifies transient `503` retries preserve `Idempotency-Key`, verifies duplicate `idempotencyKey` short-circuiting (`dedupRegistry`), verifies `400` non-retry behavior, and verifies email template excludes `/cancel` URLs.
- **Integration (Mock Local Resend Server):** Verifies production startup fails fast with `.local` sender, verifies booking with `patientEmail` delivers minimized confirmation email (reference/date/time/address/read-only `/slip/:code` link only; no clinical notes/demographics/`/cancel`), verifies transient `503` recovery, verifies permanent `500` outage resilience (booking still `201`), and verifies signed-link cancellation (`POST /slip/:code/cancel`) sends **exactly one** cancellation email even on repeated POSTs.

---

## 3. Skipped Tests Breakdown (10 Live PostgreSQL Tests)

All 10 skipped tests require isolated `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` (pending Phase 6 approval).
