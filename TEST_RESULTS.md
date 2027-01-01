# TEST_RESULTS.md — Krishna Dental Clinic

**Last Executed:** 2027-01-01 (Phase 3 & Phase 4 Complete on `Krishna-Dental-Clinic-Export-20261229`)  
**Node / npm:** Node `v26.14.0` (`.node-version`: `22.13`), npm `11.21.3`

---

## 1. Executed Phase 3 & Phase 4 Verification Commands & Results

| Check | Command | Exit Code | Result |
| --- | --- | :---: | --- |
| **TypeScript Type-Check** | `npm run lint` (`tsc --noEmit`) | `0` | **PASS** — 0 errors |
| **Automated Test Suite** | `$env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npm test` (`tsx --test --test-concurrency=1 tests/*.test.ts`) | `0` | **PASS** — **99 tests: 89 passed, 0 failed, 10 skipped** (`95.4s`) |
| **Production Build** | `npm run build` (`cross-env NODE_ENV=production vite build`) | `0` | **PASS** — Vite production bundle built in `3.48s` |
| **Live DB Integrity** | `Get-FileHash ..\data\clinic-bookings.sqlite -Algorithm SHA256` | `0` | **UNCHANGED** (`BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) |

---

## 2. Newly Added & Verified Phase 3 / Phase 4 Tests

- **`tests/phase3AdminAndAudit.test.ts` (PASS):** Verifies `WRONG_PORTAL` accurate messages across `staff`/`doctor`/`admin`, Admin RBAC isolation (`403` on clinical/payments/appointments), managed staff default `canRefundPayments: false` (`403 PAYMENT_REFUND_FORBIDDEN`), admin permission grant (`200`), account deactivation (`401` on login), `acct-env-*` protection, and append-only SQLite trigger immutability on `appointment_audit_log`, `clinical_record_audit_log`, and `portal_account_audit_log`.
- **`tests/phase4TotpMfa.test.ts` (PASS — 2 tests):**
  - Unit: AES-256-GCM TOTP secret encryption + tamper rejection, RFC 6238 `±1` step clock-drift window (`±2` rejected), replay rejection (`MFA_CODE_REPLAYED`), and single-use HMAC recovery codes.
  - Integration: TOTP setup/confirm (`8` recovery codes shown once, encrypted DB storage), `kdc_portal_mfa_challenge` cookie isolation (`401` on `/api/portal/admin/accounts`), replay rejection, brute-force `429` throttling after 5 failed attempts (`mfa_failed` audited), single-use recovery code consumption (`mfa_recovery_used`), password + code re-auth required to disable MFA, and admin MFA reset revoking target sessions (`mfa_reset`).

---

## 3. Skipped Tests Breakdown (10 Live PostgreSQL Tests)

All 10 skipped tests require isolated `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` (scheduled for Phase 6).
