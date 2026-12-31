# Staff & Doctor Portals with Payment Management — Implementation Report

## 1. Architecture Summary

This implementation adds role-separated Staff and Doctor authentication portals alongside a shared, database-backed Payment Management and Audit module while keeping **SQLite (`server/bookingsDb.ts`)** as the active runtime database and preserving all public website routes, appointment booking flows, WhatsApp/PDF slip features, and existing Clinic Desk (`/desk`) operations.

- **Frontend Routing & Dual-Theme Parity (`src/App.tsx`, `src/skins/dark/index.ts`, `src/skins/light/index.ts`, `src/data/clinic.ts`):**
  - Added routes `/portals` (`portal-select`), `/staff/login` (`staff-login`), `/doctor/login` (`doctor-login`), `/staff/dashboard` (`staff-dashboard`), and `/doctor/dashboard` (`doctor-dashboard`).
  - Both lazy skin bundles (`darkSkin` and `lightSkin`) expose the five portal components so Light Clinical Teal (default) and Dark Obsidian themes stay visually and functionally consistent using existing semantic `@theme` tokens (`src/index.css`).
  - All portal pages set `<meta name="robots" content="noindex,nofollow" />` on the client, and `server.ts` serves `X-Robots-Tag: noindex, nofollow` plus `Disallow` rules in `/robots.txt` for `/portals`, `/staff/`, `/doctor/`, and `/api/`.
  - Public footers (`src/components/Footer.tsx`, `src/skins/light/components/Footer.tsx`) add a `Staff & Doctor Portals` navigation link without exposing any patient or billing data on public pages.

- **Authentication & Session Management (`server.ts`, `server/portalDb.ts`):**
  - Separate authentication endpoints: `POST /api/portal/staff/login` and `POST /api/portal/doctor/login`.
  - Passwords are hashed and verified using Node `crypto.scryptSync` (`scrypt$` per-account random salt + `timingSafeEqual`), and credentials submitted against the wrong portal return HTTP `403` (`WRONG_PORTAL`) rather than allowing cross-role access.
  - Sessions are stored server-side in `portal_sessions` (keyed by SHA-256 hash of a cryptographic `sid`) and transmitted via an HMAC-SHA256 signed token stored in an `HttpOnly`, `SameSite=Lax`, `Path=/api/portal` cookie (`kdc_portal_session`), with `Secure` enabled in production/HTTPS.
  - All mutating portal requests enforce same-origin CSRF checks (`hasCrossOriginCookieCsrfRisk`) and session revocation verification on `POST /api/portal/logout`.
  - Public self-registration is disabled: production requires explicit server environment variables (`STAFF_PORTAL_USERNAME` / `STAFF_PORTAL_PASSWORD` and `DOCTOR_PORTAL_USERNAME` / `DOCTOR_PORTAL_PASSWORD`), returning `503` when unconfigured and `404` on `/api/portal/dev-setup`. Non-production local development permits a single one-time claim per role when unclaimed, locking immediately afterward.

---

## 2. Role-Based Access & Permission Matrix

Authorization is enforced on the Express backend via `requirePortalAuth(allowedRoles)` and per-account `permissions` evaluated from the live `portal_accounts` row on every request:

| Capability / Endpoint | `staff` | `doctor` (Default) | `doctor` (With `DOCTOR_PAYMENT_WRITE_ENABLED=true` or Explicit DB Grant) |
|---|---|---|---|
| Sign in via `/staff/login` (`POST /api/portal/staff/login`) | Allowed | Forbidden (`403 WRONG_PORTAL`) | Forbidden (`403 WRONG_PORTAL`) |
| Sign in via `/doctor/login` (`POST /api/portal/doctor/login`) | Forbidden (`403 WRONG_PORTAL`) | Allowed | Allowed |
| View & filter appointments (`GET /api/portal/appointments`) | Allowed (without clinical notes) | Allowed (with clinical notes) | Allowed (with clinical notes) |
| Schedule / update appointment status (`/api/portal/staff/appointments*`) | Allowed | Forbidden (`403 ROLE_FORBIDDEN`) | Forbidden (`403 ROLE_FORBIDDEN`) |
| Read & write clinical notes (`/api/portal/doctor/clinical-records*`) | Forbidden (`403 ROLE_FORBIDDEN`) | Allowed | Allowed |
| View patient ledger summaries (`GET /api/portal/patients`) | Allowed | Allowed | Allowed |
| View payments, receipts, collection summaries & audit logs (`GET /api/portal/payments*`) | Allowed | Allowed | Allowed |
| Record new payment (`POST /api/portal/payments`) | Allowed | Forbidden (`403 PAYMENT_WRITE_FORBIDDEN`) | Allowed |
| Correct payment metadata (`PATCH /api/portal/payments/:id`) | Allowed | Forbidden (`403 PAYMENT_EDIT_FORBIDDEN`) | Allowed |
| Process refund (`POST /api/portal/payments/:id/refund`) | Allowed | Forbidden (`403 PAYMENT_REFUND_FORBIDDEN`) | Allowed |
| Delete payment row (`DELETE /api/portal/payments/:id`) | Forbidden (`403 PAYMENT_DELETE_FORBIDDEN`) | Forbidden (`403 PAYMENT_DELETE_FORBIDDEN`) | Forbidden (`403 PAYMENT_DELETE_FORBIDDEN`) |

---

## 3. Payment Security, Integrity & Audit Controls

Implemented in `server/portalDb.ts`, `server.ts`, and `src/components/portals/PaymentManagementPanel.tsx`:

1. **Initial Payment-Recording Model Only:** No external payment gateway (Razorpay, PhonePe, Paytm, etc.) is integrated.
2. **Payment Modes & Confirmation:** Supports `Cash`, `UPI`, and `Card`. Selecting `UPI` or `Card` never assumes funds cleared; collecting funds requires explicit `paymentConfirmed: true` (otherwise rejected with `400 PAYMENT_NOT_CONFIRMED`). Pending bills (`markAsPending: true`) record `₹0` collected under status `Pending`.
3. **Sensitive Credential Blocking:** Client validation and server-side guards reject 13–19 digit card numbers (PANs), CVV/CVC indicators, and ATM/UPI PIN strings (`400 SENSITIVE_DATA_REJECTED`). Only optional short references (e.g., UTR or POS authorization suffix) may be saved.
4. **Integer-Paise Accounting & Overpayment Prevention:** Monetary totals (`total_bill_paise`, `amount_paid_paise`, `outstanding_balance_paise`, `refunded_paise`) are stored as integer paise (`₹1 = 100 paise`) to prevent floating-point drift. Server validation rejects negative/zero bills, negative payments, overpayments exceeding remaining appointment balance, and over-refunds exceeding net collected amounts.
5. **Status Transitions & Unique Receipts:** Automatically computes `Paid`, `Partially Paid`, `Pending`, and `Refunded` (only after actual refund processing) across single or multi-installment payments for an appointment. Generates unique `KDC-RCP-YYYYMMDD-XXXXXXXX` receipt identifiers enforced by a `UNIQUE` database constraint.
6. **Duplicate Submission Protection:** Enforces client-supplied `idempotency_key` (`UNIQUE` index) plus a 10-second identical transaction window guard inside `BEGIN IMMEDIATE` SQLite transactions, returning `409 DUPLICATE_PAYMENT`.
7. **Immutable Financial Ledger & Audit Trail:** Deletion of `payments` rows is blocked at the API layer (`403`), FK constraints (`ON DELETE RESTRICT` / desk delete conflict handling returning `409`) prevent deleting appointments that have recorded payments, retention cleanup (`purgeExpiredRecords` in `server/bookingsDb.ts`) excludes appointments linked to `payments`, and every `created`, `corrected`, and `refunded` event writes an append-only row into `payment_audit_log`.
8. **Printable Receipts & Safe Logging:** `PaymentManagementPanel.tsx` provides receipt preview modal + CSS `@media print` receipt formatting (`.portal-print-receipt` in `src/index.css`) and CSV formula-safe export. `server/securityLogging.ts` redacts concrete payment, staff appointment, and clinical record IDs in fallback error log paths.

---

## 4. Database Schema & SQLite / PostgreSQL Compatibility

### SQLite Runtime Schema (`server/portalDb.ts`, `server/bookingsDb.ts`)
Adds five relational tables while leaving existing `appointments`, `ip_daily_bookings`, `desk_config`, and `desk_sessions` intact:
- `portal_accounts`: Staff and doctor identities (`role` CHECK `('staff', 'doctor')`, case-insensitive unique `username` & `email`, scrypt password hash, JSON permissions, `active` flag).
- `portal_sessions`: Server-side session hashes referencing `portal_accounts(id)` (`ON DELETE CASCADE`), indexed by `expires_at` and `account_id`.
- `clinical_records`: Doctor-authored consultation notes (`chief_complaint`, `clinical_notes`, `treatment_plan`, `follow_up_date`), unique per `appointment_id` referencing `appointments(id)` (`ON DELETE CASCADE`).
- `payments`: Financial ledger linked to `appointments(id)` via `ON DELETE RESTRICT`, indexed by `appointment_id`, `payment_at`, `(payment_mode, payment_status)`, lowercase `patient_name`, plus unique constraints on `receipt_number` and `idempotency_key`.
- `payment_audit_log`: Append-only event stream referencing `payments(id)` (`ON DELETE RESTRICT`) with `action` CHECK `('created', 'corrected', 'refunded')`, actor metadata, and JSON event details.

### PostgreSQL Parity Migration (`supabase/migrations/0003_portals_and_payments.sql`)
- Wrapped in `BEGIN; ... COMMIT;` and intended to run after `0001_initial_schema.sql` and `0002_rls_and_role.sql`.
- Uses `TIMESTAMPTZ`, `BIGINT`, `BOOLEAN`, `INTEGER`, regex `CHECK` constraints on ISO dates, default-deny RLS (`REVOKE ALL` from `PUBLIC`, `anon`, and `authenticated`; `ENABLE ROW LEVEL SECURITY` on all 5 tables), and least-privilege `kdc_app` grants (`payments` omits `DELETE`; `payment_audit_log` grants only `SELECT, INSERT`).
- Note: Active runtime queries still target SQLite (`server/bookingsDb.ts` and `server/portalDb.ts`); PostgreSQL repository conversion remains separate per project plan.

---

## 5. Changed and Newly Created Files

| File | Purpose |
|---|---|
| `server/bookingsDb.ts` | Exported `getSharedSqliteDb()` and protected `payments`-linked appointments during retention purge + expired `portal_sessions` cleanup. |
| `server/portalDb.ts` | *(New)* SQLite repository for portal accounts/sessions, doctor clinical records, paise-based payment recording, corrections, refunds, filtering, summaries, and audit logging. |
| `supabase/migrations/0003_portals_and_payments.sql` | *(New)* PostgreSQL parity migration with RLS and least-privilege `kdc_app` grants. |
| `server/securityLogging.ts` | Added fallback route-template redaction for `/api/portal/payments/:id*`, `/api/portal/staff/appointments/:id`, `/api/portal/appointments/:id/billing`, and `/api/portal/doctor/clinical-records/:appointmentId`. |
| `server.ts` | Added portal session/cookie/CSRF helpers, `requirePortalAuth` RBAC middleware, all `/api/portal/*` endpoints, `409` delete guard on `/api/desk/appointments/:id`, `noindex` / `robots.txt` / SEO HTML handling for portal routes. |
| `.env.example` | Documented optional `STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`, `DOCTOR_PAYMENT_WRITE_ENABLED`, and `PORTAL_SESSION_SECRET` variables (empty placeholders only). |
| `src/data/clinic.ts` | Extended `PageRoute` union with `portal-select`, `staff-login`, `doctor-login`, `staff-dashboard`, and `doctor-dashboard`. |
| `src/utils/portalApi.ts` | *(New)* Typed client fetch wrappers and error class (`PortalApiError`) using `credentials: 'same-origin'`. |
| `src/components/portals/PortalLoginPages.tsx` | *(New)* `PortalSelectionPage`, `StaffLoginPage`, and `DoctorLoginPage` with password visibility toggles and theme parity. |
| `src/components/portals/PaymentManagementPanel.tsx` | *(New)* Shared payment collection form (`Cash` / `UPI` / `Card`), filterable history table, daily/range collection summary cards, printable receipt modal, audit trail modal, and permission-gated correction/refund dialogs. |
| `src/components/portals/StaffDashboardPage.tsx` | *(New)* Staff dashboard with appointment registration/management, patient balance register, and payment collection/reports. |
| `src/components/portals/DoctorDashboardPage.tsx` | *(New)* Doctor dashboard with medical identity header, daily overview KPIs, doctor-restricted clinical consultation notes, and read-only (unless explicitly granted) payment reports. |
| `src/skins/dark/index.ts` & `src/skins/light/index.ts` | Registered lazy-loaded portal page exports identically across both themes. |
| `src/App.tsx` | Added pathname (`/portals`, `/staff/login`, `/doctor/login`, `/staff/dashboard`, `/doctor/dashboard`) and `popstate` routing, document titles, and `noindex,nofollow` meta synchronization. |
| `src/components/Footer.tsx` & `src/skins/light/components/Footer.tsx` | Added `Staff & Doctor Portals` Quick Link in both theme footers. |
| `src/index.css` | Added `@media print` styling for `.portal-print-receipt`. |
| `tests/portalPayments.test.ts` | *(New)* Integration & security test suite covering logging redaction, migration parity assertions, dev one-time setup, production RBAC isolation, full/partial/pending payments, duplicates, refunds, audit logs, and logout revocation. |

---

## 6. Verification Results

Executed after the final code edit:

### A. Static Checks, Build & Node Integration Suite (With Live PostgreSQL 18.4 Scratch Cluster)
1. **`npm run lint` (`tsc --noEmit`):** Passed with exit code `0`.
2. **`npm run build` (`cross-env NODE_ENV=production vite build`):** Passed with exit code `0` in `4.53s` (1949 modules transformed; portal chunks emitted cleanly).
3. **`npx tsx --test tests/*.test.ts` (`deskAuth.test.ts`, `pgFoundation.test.ts`, `portalPayments.test.ts`, `securityLogging.test.ts`) with `TEST_DATABASE_URL` pointing to `kdc_app@127.0.0.1:55432/kdc_test_db` and `SUPABASE_DB_CA_PATH`:**
   - Total: `17` tests — **`17` passed**, **`0` failed**, **`0` skipped**.
   - `tests/pgFoundation.test.ts` (`8` tests): all `8` passed, including `Live PostgreSQL Stage 3-5: strict TLS SANs, schema/privilege startup audit, kdc_app permissions/denials, partial index, query wrapper, and pool lifecycle`.
   - `tests/portalPayments.test.ts` (`4` tests): all `4` passed.
   - `tests/deskAuth.test.ts` (`2` tests): both passed.
   - `tests/securityLogging.test.ts` (`3` tests): all `3` passed.
4. **Live `0003_portals_and_payments.sql` Parity Execution (`psql` + TLS `kdc_app` Pool Checks):**
   - Executed `0001_initial_schema.sql`, `0002_rls_and_role.sql`, and `0003_portals_and_payments.sql` twice in sequence as `kdc_test_admin` with `ON_ERROR_STOP=1` against PostgreSQL 18.4 (`127.0.0.1:55432`) — both passes succeeded idempotently.
   - Verified via live TLS queries as `kdc_app`: RLS enabled on all 5 portal/payment tables (`portal_accounts`, `portal_sessions`, `clinical_records`, `payments`, `payment_audit_log`), zero `PUBLIC` table privileges, `DELETE ON public.payments` denied (`SQLSTATE 42501`), `UPDATE` & `DELETE` on `public.payment_audit_log` denied (`SQLSTATE 42501`), and `ON DELETE RESTRICT` blocking deletion of appointments with linked payments (`SQLSTATE 23001`).
   - Verified the existing host `postgresql-x64-18` Windows service remained `Running` untouched.

### B. Headless Google Chrome Production E2E, UI, Theme & Responsive Verification
Executed against a live production build (`NODE_ENV=production`, `PUBLIC_APP_URL=https://krishnadental.example`, isolated temp SQLite database, synthetic test accounts only) using local Google Chrome over Chrome DevTools Protocol:
- **Routes Verified:** `/portals`, `/staff/login`, `/staff/dashboard`, `/doctor/login`, `/doctor/dashboard`.
- **Viewports Verified:** Desktop `1280px` and Mobile `390px` (`document.documentElement.scrollWidth <= window.innerWidth` passed on every route with zero horizontal overflow defects).
- **Themes Verified:** Both **Light Clinical Teal** (first-visit default) and **Dark Obsidian** (header toggle switch), verifying typography, form contrast, error/status alerts, receipt modal, table layout, and button states across `12` captured screenshots in `portal_verify/`:
  - `portals-light-desktop.png`, `portals-dark-desktop.png`, `portals-dark-mobile.png`
  - `staff-login-wrong-portal-light.png`
  - `staff-dashboard-appointments-light.png`, `receipt-modal-light-desktop.png`
  - `staff-payments-dark-desktop.png`, `staff-payments-dark-mobile.png`
  - `doctor-login-dark-desktop.png`, `doctor-clinical-dark-desktop.png`
  - `doctor-payments-light-desktop.png`, `doctor-dashboard-light-mobile.png`
- **Functional & Security Flows Verified Live in Chrome:**
  - Password visibility toggle on `/staff/login` (`type="password"` <-> `text`).
  - Cross-portal credential rejection in UI and API (`403 WRONG_PORTAL` with link to `/doctor/login`).
  - Staff `HttpOnly` cookie persistence across full page reload and session revocation on Sign Out.
  - Staff patient appointment scheduling, Patient Register summary visibility, full/partial payment collection across `Cash` (`₹500`), `UPI` (`₹600`, `UTR8844221100`), and `Card` (`₹400`, `POS-9102`) on a `₹1,500` bill, automatic outstanding balance recalculation, payment filtering, CSV export trigger, `₹200` refund processing (net Card `₹200`, net collected `₹1,300`, outstanding balance `₹200`), and immutable Audit Log modal.
  - UI blocking of 16-digit PAN entry in transaction reference; API `403` enforcement when Doctor attempts `POST /api/portal/payments` or any role attempts `DELETE /api/portal/payments/:id`.
  - Doctor login (`Dr. Saravan Kumar Vemula`), consultation & treatment record saving, and default **Read-Only Payment View** enforcement (record form absent).
  - Zero runtime console errors, zero uncaught exceptions, and zero HTTP `>= 500` network responses.

---

## 7. Bugs Discovered & Fixed During Verification

1. **Windows Temp Directory Cleanup Race (`tests/portalPayments.test.ts`, `tests/deskAuth.test.ts`):** Added `{ maxRetries: 5, retryDelay: 120 }` and guarded `fs.rmSync` in test teardown so transient Windows SQLite WAL handle locks on child exit no longer cause spurious `EPERM` test failures.
2. **E2E Verification Fixes in Harness (No App Code Defects Found in UI):** Scoped test selectors cleanly to `main form`, waited for React controlled-input state flush and lazy theme skin mounts, and matched CSS-uppercased dialog headings reliably.

---

## 8. Remaining Blockers & Limitations

1. **Supavisor Staging & Runtime PostgreSQL Repository Pending (Phase 2B):** While `0001`–`0003` migrations and `pgFoundation.test.ts` now pass against the isolated local PostgreSQL 18.4 scratch cluster with strict TLS, local PostgreSQL does not prove Supabase Supavisor Transaction Mode compatibility, and active application traffic continues to run on SQLite until Phase 2B converts `bookingsDb.ts` and `portalDb.ts` to async PostgreSQL queries.
2. **Production Account Provisioning Required:** Before deploying with `NODE_ENV=production`, server administrators must configure strong credentials for `STAFF_PORTAL_USERNAME`, `STAFF_PORTAL_PASSWORD`, `DOCTOR_PORTAL_USERNAME`, and `DOCTOR_PORTAL_PASSWORD` (and optionally `PORTAL_SESSION_SECRET`), as portal logins remain locked (`503`) otherwise.
3. **Browser `window.print()` Dialog Invocation:** CSS `@media print` rules for `.portal-print-receipt` were implemented in `src/index.css` and the Print Receipt button renders in the verified receipt modal, though physical print-spooler output was not captured in headless mode.
