# STARTUP_TOOLKIT_ARCHITECTURE_AUDIT.md — Krishna Dental Clinic

> **Audit Date:** 2026-12-27  
> **Mode:** Strict Read-Only Audit (zero source, schema, package, DB, or Git mutations)  
> **Clinic Identity:** Krishna Dental Clinic — **Dr. Saravan Kumar Vemula, BDS** (~10 years experience, ~22,000 patients treated), Chilakaluripet, Palnadu, Andhra Pradesh.

---

## 1. Executive Verdict

**Preserve the existing architecture.** This repository is **not** an early prototype—it is a well-engineered, dual-backend (`SQLite WAL` + `PostgreSQL 18.4` / Supabase-ready), RBAC-enforced, accessibility-audited web platform with **95 automated tests** (85 passed, 0 failed, 10 live-PG tests cleanly skipped in this read-only run).

**Do NOT migrate to Cloudflare Workers, do NOT replace auth with Clerk, and do NOT rebuild existing booking/desk/portal flows.** Focus production readiness strictly on:
1. Repository hygiene & private GitHub CI/CD.
2. Managed PostgreSQL (`ap-south-1`, Mumbai) + Upstash Redis TLS (Mumbai) + always-on Node.js `>=22.13` hosting + Cloudflare DNS/SSL/CDN/WAF proxy.
3. Completing transactional patient emails via Resend (removing `.local` fallback).
4. Closing specific security/workflow gaps (RBAC `admin` role, staff refund separation, audit log for appointment deletions/changes, missing check-in/waiting queue, prescription/medical history tables, and strict PII-scrubbed Sentry monitoring).

---

## 2. Verified Current Stack & Repository Structure

| Layer | Verified Technology / Version | Evidence |
| --- | --- | --- |
| **Runtime** | Node `>=22.13` (`.node-version`: `22.13`; local shell: `v26.14.0`, npm `11.21.3`) | `package.json:6-8`, `.node-version:1` |
| **Frontend** | React `19.0.1`, Vite `8.3.0`, TypeScript `7.0.2`, Tailwind CSS `4.3.3` (`@tailwindcss/vite`), `lucide-react` `0.546.0`, `@vis.gl/react-google-maps` `1.10.2`, `jspdf` `4.2.1` | `package.json:17-42` |
| **Backend** | Express `4.21.2`, `tsx` `4.21.0` & `cross-env` `10.1.0` *(already in `dependencies`!)*, `dotenv` `17.2.3`, `pg` `8.23.1`, Node built-in `node:sqlite`, `node:crypto`, `node:net`, `node:tls` | `package.json:17-31`, `server.ts`, `server/rateLimiter.ts` |
| **UI & Themes** | Dual-theme preserved: **Light Clinical Teal** default (`data-theme="light"`, `/theme-init.js`), **Dark Obsidian** alternative; Fraunces + Inter / Plus Jakarta Sans / DM Sans + IBM Plex Mono | `index.html`, `src/skins/light/`, `DESIGN.md` |
| **Database Layer** | Abstract async repository pattern (`BookingRepository`, `PortalRepository`, `DatabaseRuntime`, `TransactionContext`) with strict `SQLite` default (`data/clinic-bookings.sqlite`) and explicit `DATABASE_PROVIDER=postgres` opt-in (no silent fallback) | `server/db/createDatabaseRuntime.ts`, `server/db/sqlite/*`, `server/db/postgres/*` |
| **Migrations & Reconciliation** | 5 ordered SQL migrations (`0001`–`0005`), least-privilege `kdc_app` role (`NOBYPASSRLS`), RLS policies, `ON DELETE RESTRICT` FK protection, plus `validateSqliteSource.ts`, `migrateSqliteToPostgres.ts`, and 12-point canonical SHA-256 `reconcileDatabases.ts` | `supabase/migrations/0001–0005`, `server/migration/*` |
| **Rate Limiting & Retention** | Custom zero-dep `RespRedisClient` TLS sliding-window Lua (`redis.call('TIME')`), fail-closed `503 RATE_LIMIT_UNAVAILABLE`, plus `RedisRetentionLeaseCoordinator` distributed lock + jittered 6h `RetentionScheduler` | `server/rateLimiter.ts`, `server/retentionScheduler.ts` |
| **Lifecycle & Ops** | `/healthz`, `SIGTERM`/`SIGINT` bounded graceful shutdown (`shutdownCoordinator.ts`, capped 9.5s), `closeBookingsDb()` WAL truncation checkpoint, `assertBuiltHtmlMatchesRuntimeUrl()` canonical origin guard | `server.ts:2945-3085`, `server/publicAppUrl.ts`, `server/shutdownCoordinator.ts` |
| **Version Control / CI** | **MISSING** (`Test-Path .git` = `False`, `Test-Path .github` = `False`). Large delivery folders & ZIPs sit in workspace root (`client-delivery-*`, `FINAL-CLIENT-DELIVERY-*`, `krishna-dental-clinic*.zip`, `dental-3d-particles-4k.png`) | Root inspection (2026-12-27) |

---

## 3. Baseline Verification Results (Executed Read-Only)

| Check | Command | Result | Details |
| --- | --- | --- | --- |
| **TypeScript Check** | `npm run lint` (`tsc --noEmit`) | **PASS** (exit `0`) | Zero type errors |
| **ESLint** | *(not configured)* | **NOT INSTALLED** | `package.json` defines `lint` as `tsc --noEmit`; no ESLint package/config exists |
| **Automated Test Suite** | `$env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npx tsx --test --test-concurrency=1 tests/*.test.ts` | **PASS** (exit `0`) | **95 tests: 85 passed, 0 failed, 10 skipped** (all 10 skipped require live PG env vars `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL`) — 106.6s |
| **Production Build** | `npm run build` | **NOT RUN** | Skipped intentionally in read-only audit to avoid overwriting existing `dist/`; run after approval |
| **Workspace DB Integrity** | `Get-FileHash data/clinic-bookings.sqlite -Algorithm SHA256` | **UNCHANGED** | Pre & Post: `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A` |

> **Test Suite Inventory (18 files under `tests/`):** `databaseFactory.test.ts`, `dbContracts.test.ts`, `deskAuth.test.ts`, `optionalEmailBooking.test.ts`, `pgFoundation.test.ts`, `portalPayments.test.ts`, `postgresAdapter.test.ts`, `runtimeIntegration.test.ts`, `securityLogging.test.ts`, `securityRemediation.test.ts`, `sqliteAdapter.test.ts`, `sqliteToPostgresMigration.test.ts`, `stage7Remediation.test.ts`, `stage7_2Remediation.test.ts`, `stage7_3ARemediation.test.ts`, `stage8Phase0.test.ts`, `stage8Phase1Accessibility.test.ts`, `stage8Phase2Remediation.test.ts`.

---

## 4. Corrections to Outdated Prior Audit Docs

Several earlier markdown reports in the repo are **stale** relative to current source code. **Do not re-implement already fixed work:**

| Earlier Stale Claim | Actual Verified State in Current Code | Evidence |
| --- | --- | --- |
| `tsx` / `cross-env` in `devDependencies` (`PRODUCTION_INFRASTRUCTURE_READINESS.md`, 2026-12-11) | **FIXED** — both are in `dependencies` | `package.json:22,30` |
| Missing `/healthz`, `SIGTERM`, `closeBookingsDb()` | **FIXED** — implemented with bounded 9.5s shutdown & WAL checkpoint | `server.ts:2945-3030`, `server/shutdownCoordinator.ts` |
| N+1 billing query loop on `GET /api/portal/appointments` (`STAGE_8_DESK_UX_AUDIT.md:31`) | **FIXED** — batched `getAppointmentBillingSnapshots(ids)` | `server.ts:2360-2362` |
| Missing CSV formula-injection protection (`STAGE_8_DESK_UX_AUDIT.md:107`) | **FIXED** — `sanitizeCsvCellValue` prefixes `= + - @ \t \r` and strips control chars | `src/utils/csvExport.ts` |
| `clinical_records` FK `ON DELETE CASCADE` risks losing clinical notes | **FIXED** — SQLite rebuild + migration `0004` enforce `ON DELETE RESTRICT`; `purgeExpiredRecords()` preserves linked appointments | `supabase/migrations/0004_phase0_clinical_retention_fk.sql`, `server/portalDb.ts` |

---

## 5. Production Deployment Compatibility

- **Why Cloudflare Workers is incompatible:** `server.ts` requires Express HTTP server binding, `node:sqlite`, `pg` raw TCP/TLS pools with custom CA certs, `RespRedisClient` raw `node:net`/`node:tls`, `crypto.scryptSync`, background `setInterval` retention scheduling, and `jsPDF` binary generation.
- **Recommended runtime:** Always-on **Node.js `>=22.13`** container/service (e.g., **Render Starter — Singapore**, or **DigitalOcean Basic Droplet — Bangalore** if strict India compute residency is preferred) behind **Cloudflare Free DNS/CDN/SSL/WAF**, connected to **Supabase Pro PostgreSQL (`ap-south-1`, Mumbai)** and **Upstash Redis Free (`ap-south-1`, Mumbai)**.

---

## 6. Four-Portal Workflow Audit

### 6.1 Patient Portal & Booking Experience
- **Currently Working:** Unauthenticated booking (`POST /api/appointments`), real-time 30-min slot availability, IST schedule validation, optional `patient_email` (`0005`), rate/daily IP & phone limits, unique `/slip/:code` HTML page, signed `/slip/:code/pdf` download, POST-only self-cancel `/slip/:code/cancel` (frees slot immediately), manual `wa.me` + optional Meta/Twilio WhatsApp.
- **Gaps & Missing Fields:**
  - **No patient email confirmation sent:** `server.ts:1833` only invokes `sendClinicEmailAlert` to `CLINIC_NOTIFY_EMAIL`; `stored.patientEmail` is stored in DB but never emailed on booking or cancellation.
  - **No patient registration / login / history / profile:** No authenticated patient portal (`patient_accounts`, password/OTP login, visit history, past prescriptions, saved family members). *Assess whether Chilakaluripet patients actually need login vs slip-code + email/WhatsApp reminders before adding auth complexity.*
  - **No reschedule flow:** Patients can cancel via slip link and rebook, but cannot reschedule atomically in one step.

### 6.2 Receptionist / Clinic Desk (`/desk` & `/staff/dashboard`)
- **Currently Working:** Legacy passcode Desk (`/desk`) + modern Staff Portal (`/staff/dashboard`) with walk-in booking (`POST /api/portal/staff/appointments`), status updates (`confirmed`/`completed`/`cancelled`), accessible cancel confirmation modal, patient summaries, payment recording/correction/refunds (`paise` integer math, idempotency keys, PAN/CVV/PIN regex rejection, `payment_audit_log`), CSV export with formula neutralization.
- **Gaps & Missing Fields / Relationships:**
  - **No check-in / waiting-room queue:** `appointments.status` only tracks `confirmed | completed | cancelled`. Missing `checked_in`, `in_consultation`, `no_show`, `checked_in_at`, `called_at`, `completed_at`, and token/queue number (`queue_position`).
  - **No doctor assignment:** Single-doctor assumption today; `appointments` has no `doctor_account_id` FK referencing `portal_accounts(id)`.
  - **Redundant initial API fetches & fixed 500-row cap:** `StaffDashboardPage.tsx` triggers overlapping `appointments` / `patients` fetches on mount and `listAppointments` lacks server-side pagination/search (`LIMIT 500`).
  - **Dual legacy surface:** `/desk` uses a shared passcode (`CLINIC_DESK_PASSCODE`) and permits `DELETE /api/desk/appointments/:id` (unpaid only, no audit trail), duplicating `/staff/dashboard`.
  - **Billing / Daily Reports gap:** Payment summary works (`GET /api/portal/payments/summary`), but no formal GST/non-GST PDF receipt export per payment, daily cash-drawer closing reconciliation report, or itemized treatment-line billing (`invoice_items`).

### 6.3 Doctor Dashboard (`/doctor/dashboard`)
- **Currently Working:** Read-only/optional-write RBAC isolation (`DOCTOR_PAYMENT_WRITE_ENABLED` defaults `false`), daily appointments view, patient summaries, and `clinical_records` upsert (`chief_complaint`, `clinical_notes`, `treatment_plan`, `follow_up_date`).
- **Gaps & Missing Fields / Relationships:**
  - **Normalized clinical schema missing:** `clinical_records` is 1:1 with `appointment_id` (`UNIQUE(appointment_id)`). Missing structured **patient medical history** table (allergies, diabetes/BP/cardiac/pregnancy flags, current medications, blood group), **dental odontogram / tooth-number charting** (FDI notation), **diagnoses** (structured procedure/diagnosis codes), **prescriptions** (`prescriptions` + `prescription_items` + printable PDF Rx with Dr. Saravan Kumar Vemula's signature/DCI registration placeholder when supplied), and **structured `follow_ups` table** (reminder status, completed/booked flag — note `bookingsDb.ts` already guards against deleting appointments if a future `follow_ups` table exists).
  - **No clinical file/X-ray attachments:** No encrypted object storage (e.g., private Supabase Storage bucket with signed URLs) for intraoral X-rays, OPGs, or lab reports.
  - **No amendment audit history on clinical notes:** Updating `clinical_records` overwrites the row (`updated_at`/`updated_by_*`) rather than recording immutable `clinical_record_audit_log` revisions.

### 6.4 Administration & Role-Permission Architecture
- **Currently Working:** Env-synced single staff (`acct-env-staff`) and single doctor (`acct-env-doctor`) accounts in `portal_accounts` (`server/db/portalSeedConfig.ts`).
- **Gaps & Missing Fields:**
  - **No `'admin'` role:** Both SQLite `portal_accounts` (`server/portalDb.ts:176`) and PostgreSQL `0003` constrain `role IN ('staff', 'doctor')`.
  - **No multi-user CRUD / staff management UI:** Adding a second receptionist or associate dentist requires code/schema changes.
  - **No doctor schedule / holiday management UI:** Clinic hours and holidays are code-configured rather than DB-backed (`doctor_schedules`, `clinic_holidays`, `clinic_settings`).
  - **No unified audit log viewer or `appointment_audit_log`:** Only `payment_audit_log` exists today.

---

## 7. Data Protection & Backup Readiness Gaps

- **Backup & Restore:** SQLite currently lives in local `data/clinic-bookings.sqlite` with no automated encrypted off-host backup cron verified in repo. Moving to **Supabase Pro** adds daily backups (7-day retention); **additionally**, schedule weekly encrypted `pg_dump` exports to private off-region storage and run a documented restore drill before go-live.
- **DPDP Act 2023 Readiness (India):** Full rules enforcement matures toward mid-2027 (penalties up to ₹250 crore for security safeguard failures). Clinic should publish a clear **purpose-limited privacy notice** at booking/check-in, avoid marketing bundling, keep patient health records in **India (`ap-south-1`, Mumbai)** where practical, and establish a **72-hour breach response runbook**.

---

## 8. Key Architecture Recommendations

1. **Do NOT rebuild** the React + Express + dual-DB architecture.
2. **Initialize private GitHub repo** after removing/ignoring root backup archives (`client-delivery-*`, `*.zip`, `dental-3d-particles-4k.png`).
3. **Cut over production DB to Supabase Pro (Mumbai `ap-south-1`)** using the existing `0001`–`0005` migrations + `migrateSqliteToPostgres.ts` + `reconcileDatabases.ts`.
4. **Add incremental schema migration `0006+` (only after approval)** to support `'admin'` role, `appointment_audit_log`, `clinical_record_audit_log`, check-in queue status, `patient_medical_profiles`, `prescriptions`, and `follow_ups`.
5. **Decommission or audit-lock legacy `/desk` deletion** once staff confirm exclusive use of `/staff/dashboard`.
