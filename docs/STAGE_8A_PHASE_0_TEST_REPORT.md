# Stage 8A Phase 0 — Test & Browser Verification Report

**Project:** Krishna Dental Clinic  
**Stage:** Stage 8A — Phase 0 Critical Remediation  
**Date:** 2026-12-14  

---

## 1. Automated Build, Lint & Test Execution Summary

| Check / Suite | Scope | Passed | Failed | Skipped | Exit Code | Notes |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `npm run lint` (`tsc --noEmit`) | Full TypeScript codebase (`src/`, `server/`, `tests/`) | — | 0 | — | 0 | Zero compiler errors after final edit |
| `npm run build` (`vite build`) | Production client bundle (`dist/`) | — | 0 | — | 0 | Built 1,950 modules cleanly in 14.42s |
| Default test run (`npx tsx --test tests/*.test.ts`) | All 13 test files (SQLite + HTTP + unit + Phase 0) | 56 | 0 | 9 | 0 | The 9 skipped tests are opt-in live PostgreSQL checks when `TEST_DATABASE_URL` / `TEST_MIGRATION_*` are unset |
| Live PG18 run (`127.0.0.1:55433`, migrations `0001`–`0004`, TLS `verify-full`) | Complete test suite including Stage 3–8A live PG18 suites | **65** | **0** | **0** | **0** | Executed inside isolated user-space scratch PG 18.4 cluster; cluster stopped & deleted after run |

---

## 2. Stage 8A Phase 0 Automated Test Coverage (`tests/stage8Phase0.test.ts`)

1. **SQLite FK Rebuild & Clinical Retention (`Stage 8A Phase 0: SQLite legacy ON DELETE CASCADE clinical_records rebuilds idempotently...`):**
   - Verifies a legacy SQLite database created with `ON DELETE CASCADE` on `clinical_records.appointment_id` upgrades idempotently to `ON DELETE RESTRICT`.
   - Verifies attempting `deleteAppointmentRecord` on an unpaid appointment with a `clinical_records` row fails with `AppointmentInUseError` rather than silently cascading.
   - Verifies `purgeExpiredRecords()` retains appointments referenced by `clinical_records` (including clinical notes and `follow_up_date`) and future `follow_ups` tables, while purging expired plain unpaid appointments.
2. **PostgreSQL Mapper & Retention (`Stage 8A Phase 0: PostgreSQL errorMapper maps clinical_records 23001/23503...`):**
   - Verifies SQLSTATE `23001` / `23503` FK errors on `clinical_records` map cleanly to `AppointmentInUseError`.
   - Verifies `PostgresDatabaseRuntime.purgeExpiredRecords()` SQL includes `public.clinical_records` exclusion alongside `public.payments`.
3. **Batched Billing Math & Query Complexity (`Stage 8A Phase 0: SQLite batched billing snapshots match single-appointment math...`):**
   - Tests paid, partially paid, pending, refunded, cancelled, multi-installment, and 50+ appointment sets, confirming parity between batched `getAppointmentBillingSnapshots` and single-appointment `getAppointmentBillingSnapshot`, O(1) query count per chunk, empty-list short-circuit (`0` queries), and missing-ID tolerance.
4. **End-to-End HTTP Endpoints (`Stage 8A Phase 0: HTTP endpoints enforce 409 on clinical FK delete...`):**
   - Boots live Express server in production mode (`RATE_LIMIT_ALLOW_MEMORY=true`), authenticates Desk, Staff, and Doctor portals, verifies Staff HTTP `403` on clinical endpoints, writes a clinical record as Doctor, confirms `GET /api/portal/appointments?scope=all` attaches batched billing for both roles without leaking `clinicalRecord` to Staff, and confirms `DELETE /api/desk/appointments/:id` returns HTTP `409`.
5. **CSV Formula Injection Neutralization (`Stage 8A Phase 0: CSV export sanitization...`):**
   - Tests `=`, `+`, `-`, `@`, `\t`, `\r`, leading-whitespace, newline-prefixed, and null/C0 control character vectors across RFC 4180 quoting while verifying numeric amounts, dates, and phone strings remain uncorrupted and all 3 UI exporters import `src/utils/csvExport.ts`.
6. **UI Modal A11y & Doctor Copy Static Assertions (`Stage 8A Phase 0: PaymentManagementPanel wires accessible dialogs...`):**
   - Verifies all 4 dialog hooks and `aria-labelledby` / `aria-describedby` wiring in `PaymentManagementPanel.tsx` and absence of `HTTP 403` / `clinical endpoints` developer copy in `DoctorDashboardPage.tsx`.
7. **Live PG18 Scratch Cluster E2E (`Stage 8A Phase 0 Live PG18 (127.0.0.1:55433)...`):**
   - Applies `0004_phase0_clinical_retention_fk.sql` twice (verifying idempotency) on isolated scratch PG 18.4 (`127.0.0.1:55433`), connects as least-privilege `kdc_app`, asserts `AppointmentInUseError` on delete of clinical-linked unpaid appointment, asserts expired clinical appointment survival vs non-clinical purge on `purgeExpiredRecords()`, and verifies batched `getAppointmentBillingSnapshots` on live PG18.

---

## 3. Live Browser UI & Accessibility Verification

Executed against an ephemeral local server (`http://127.0.0.1:4199`, subsequently stopped) using pre-seeded test data (`Modal Verify Patient`, `KDC-RCP-20261214-AA38A838`, ₹5,000 total bill / ₹2,000 collected):

| Verified Item | Theme / Viewport | Result | Key Observations |
| :--- | :--- | :---: | :--- |
| **Receipt Modal** (`PaymentManagementPanel`) | Light Clinical Teal / `1440×900` | PASS | `role="dialog"`, `aria-modal="true"`, `aria-labelledby="payment-receipt-dialog-title"`, `aria-describedby="payment-receipt-dialog-desc"`, focus moves inside dialog, `Tab`/`Shift+Tab` trapped, `Escape` closes & restores focus to trigger |
| **Audit Modal** (`PaymentManagementPanel`) | Light Clinical Teal / `1440×900` | PASS | Accessible attributes verified, initial focus on Close button, keyboard trap active, `Escape` restores focus to trigger |
| **Correct Modal** (`PaymentManagementPanel`) | Light Clinical Teal / `1440×900` | PASS | Initial focus on `#correct-payment-mode`, `<label for>` associations verified for all 4 inputs (`correct-payment-mode`, `correct-tx-ref`, `correct-treatment`, `correct-reason`), `Tab`/`Shift+Tab` trapped, `Escape` restores focus |
| **Refund Modal** (`PaymentManagementPanel`) | Dark Obsidian / `1440×900` | PASS | Initial focus on `#refund-amount-input`, `<label for>` associations verified for `refund-amount-input` and `refund-reason-input`, `Tab`/`Shift+Tab` trapped, `Escape` restores focus |
| **Payments Responsive Layout** | Dark Obsidian / `390×844` | PASS | Zero horizontal document overflow (`scrollWidth <= innerWidth`) |
| **Doctor Clinical Note Copy** (`DoctorDashboardPage`) | Dark Obsidian / `390×844` | PASS | Heading `"Consultation & Treatment Note"` and text `"Clinical notes are private to authenticated Doctor Portal accounts."` rendered cleanly; `"HTTP 403"` and `"clinical endpoints"` absent |
