# Optional Email Address in Appointment Booking — Implementation Report

**Date:** 2026-12-15  
**Scope:** Local workspace only (dual-theme React frontend, Express API, SQLite + PostgreSQL schemas, Stage 6 migration/reconciliation, automated tests, and rendered browser verification).  
**PostgreSQL Migration Number:** `0005` (`supabase/migrations/0005_optional_patient_email.sql`).

---

## 1. Summary of Changes

Implemented an optional **`Email Address (Optional)`** input across both Krishna Dental Clinic appointment booking flows (Homepage booking modal and Dedicated Book Appointment page) in both themes (**Light Clinical Teal** and **Dark Obsidian**), backed by shared frontend/server validation, privacy-safe public responses/logs, and schema parity across SQLite and PostgreSQL.

### Files Created
1. `src/utils/emailValidation.ts`
   - Shared zero-dependency validator `validateAndNormalizeOptionalEmail()` with `MAX_PATIENT_EMAIL_LENGTH = 254` and `INVALID_PATIENT_EMAIL_MESSAGE = 'Please enter a valid email address.'`.
   - Trims leading/trailing whitespace; treats omitted, `null`, `""`, and whitespace-only values as valid optional `undefined` (stored as SQL `NULL`).
   - Validates non-empty addresses against format, internal whitespace, control characters, domain label rules, and TLD rules.
2. `supabase/migrations/0005_optional_patient_email.sql`
   - Additive idempotent PostgreSQL migration:
     ```sql
     BEGIN;
     ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS patient_email TEXT;
     COMMIT;
     ```
   - Preserves existing rows (`patient_email = NULL`), existing RLS policies (`kdc_app_appointments_rw`), and table-level `kdc_app` privileges.
3. `tests/optionalEmailBooking.test.ts`
   - Automated unit, SQLite legacy-upgrade, PostgreSQL repository/verifier mock, Stage 6 migration/reconciliation parity, real HTTP Express `POST /api/appointments` + `/slip/:code` privacy/PDF checks, and dual-skin UI source verification tests.
4. `OPTIONAL_EMAIL_BOOKING_IMPLEMENTATION_REPORT.md`
   - This report.

### Files Modified
1. `src/data/clinic.ts` — Added optional `patientEmail?: string` to `BookingRequest`.
2. `src/components/AppointmentBookingForm.tsx` (Dark Obsidian skin — used by both Homepage modal and `#booking` page)
   - Added full-width email field labeled `Email Address (Optional)` with placeholder `Enter your email address`, `type="email"`, `inputMode="email"`, `autoComplete="email"`, `autoCapitalize="none"`, `spellCheck={false}`, `maxLength={254}`, and no `required` attribute.
   - Live change/blur trimming and inline validation error (`Please enter a valid email address.`) only when non-empty and invalid; clears immediately when emptied or corrected; submits cleanly when left blank.
3. `src/skins/light/components/AppointmentBookingForm.tsx` (Light Clinical Teal skin — used by both Homepage modal and `#booking` page)
   - Matching field behavior, accessibility attributes (`aria-invalid`, `aria-describedby`), and Light Clinical Teal surface/border tokens.
4. `server.ts`
   - Updated `validateBookingInput()` to validate optional `body.patientEmail ?? body.email` using `validateAndNormalizeOptionalEmail()`, returning HTTP `400` on invalid non-empty email and omitting when blank.
   - Passed `patientEmail` into `createAppointmentWithQuotas()` in `POST /api/appointments` and `createAppointmentRecord()` in `POST /api/portal/staff/appointments`.
   - Preserved privacy: excluded `patientEmail` from `AppointmentSlipPayload`, `verifySlipToken()`, public `POST /api/appointments` HTTP JSON `booking` response, public `/slip/:code` HTML, `/slip/:code/pdf` slips, WhatsApp notification messages, and application logs.
5. `server/bookingsDb.ts`
   - Added `patientEmail?: string` to `StoredAppointment` and `CreateAppointmentRecordInput`, `patient_email TEXT` to `CREATE TABLE IF NOT EXISTS appointments`, idempotent `PRAGMA table_info('appointments')` auto-upgrade (`ALTER TABLE appointments ADD COLUMN patient_email TEXT`) for legacy SQLite files, and updated `createAppointmentRecord()` + `mapRow()`.
6. `server/db/types/booking.types.ts` — Added `patientEmail?: string` to `StoredAppointment` and `CreateAppointmentRecordInput`.
7. `server/db/postgres/PostgresBookingRepository.ts` — Added `patient_email` to `PgAppointmentRow`, `mapAppointmentRow()`, and `insertAppointmentWithExecutor()` (`$15`), storing empty/omitted email as SQL `NULL`.
8. `server/pgSchemaVerify.ts` — Added `patient_email: ['text']` to `REQUIRED_COLUMN_TYPES.appointments`.
9. Stage 6 SQLite -> PostgreSQL migration & reconciliation modules:
   - `server/migration/types.ts` (`NormalizedAppointmentRow.patient_email`)
   - `server/migration/validateSqliteSource.ts` (`normalizeOptionalString(raw.patient_email)`)
   - `server/migration/migrateSqliteToPostgres.ts` (`21`-column batch insert + `ON CONFLICT DO UPDATE` + `IS DISTINCT FROM`)
   - `server/migration/reconcileDatabases.ts` (PG row normalization for `patient_email`)
10. `tests/postgresAdapter.test.ts` — Included `patient_email` in `INSERT INTO public.appointments` and `SELECT` mock rows.

---

## 2. Database & Existing Data Compatibility

- **PostgreSQL (`0005_optional_patient_email.sql`)**: Existing migration files `0001`–`0004` were left untouched. Migration `0005` uses `ALTER TABLE public.appointments ADD COLUMN IF NOT EXISTS patient_email TEXT;` so existing appointments remain intact with `patient_email = NULL`.
- **SQLite (`server/bookingsDb.ts`)**: New schemas create `patient_email TEXT`. Existing databases upgraded on initialization via `PRAGMA table_info('appointments')` safely append `patient_email` without table drops or row loss (`kdc-1796929968209-79e6` preserved cleanly). Note: running existing test `tests/databaseFactory.test.ts` without a custom `BOOKINGS_DB_PATH` initialized `data/clinic-bookings.sqlite` through `getDb()`, applying the non-destructive `ALTER TABLE appointments ADD COLUMN patient_email TEXT` while preserving the existing row (`test_patient_1`).
- **Stage 6 Parity**: Pre-`0005` read-only SQLite sources without `patient_email` normalize missing values to `null` cleanly alongside PostgreSQL rows so canonical SHA-256 reconciliation matches without schema mismatch.

---

## 3. Verification Results

All automated checks ran cleanly after final code edits:

| Check / Command | Outcome | Notes |
| --- | --- | --- |
| `npm run lint` (`tsc --noEmit`) | **Passed** | Exit code `0`, zero TypeScript errors across client, server, and tests. |
| `npm run build` (`vite build`) | **Passed** | Exit code `0`, built `1951` modules cleanly (`dist/` updated). |
| `npx tsx --test tests\optionalEmailBooking.test.ts tests\sqliteAdapter.test.ts tests\postgresAdapter.test.ts tests\pgFoundation.test.ts tests\sqliteToPostgresMigration.test.ts tests\stage8Phase0.test.ts` | **Passed** | **29 passed, 0 failed**, 4 skipped (live PostgreSQL tests skipped cleanly because `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` are not set). |
| `npx tsx --test tests\optionalEmailBooking.test.ts tests\databaseFactory.test.ts tests\deskAuth.test.ts tests\runtimeIntegration.test.ts` | **Passed** | **14 passed, 0 failed**, 3 skipped (live PostgreSQL tests skipped cleanly). |

### Rendered Browser Verification (`http://127.0.0.1:4177` with isolated temp SQLite DB)
- **Light Clinical Teal Homepage Modal (`Book online`, Desktop):** Verified `Email Address (Optional)`, placeholder `Enter your email address`, `type="email"`, no `required`, inline error `Please enter a valid email address.` on invalid input, error cleared when emptied, and booking submission succeeded with empty email (`patient_email: NULL` confirmed in SQLite).
- **Dark Obsidian Theme (Homepage Modal + `#booking` Page, Desktop):** Verified crisp input styling, placeholder, helper text (`Optional — leave blank if you prefer updates by phone or WhatsApp`), contrast, and layout.
- **Light Clinical Teal `#booking` Page (Mobile `390x844`):** Verified inline error on `bad-email@`, automatic whitespace trimming on blur (`"  patient.ui@example.com  "` -> `"patient.ui@example.com"`), and successful appointment submission (`patient_email: 'patient.ui@example.com'` confirmed in SQLite).
- **Pre-existing Mobile Note:** Browser inspection noted that `#booking` overall `document.documentElement.scrollWidth` (~649px) exceeds `390px` due to pre-existing page/header/card widths outside the form inputs; the Email Address field itself renders cleanly at `w-full` alongside sibling form controls without wrapping defects.

---

## 4. Next Steps for Staging / Production PostgreSQL Rollout

- Apply `supabase/migrations/0005_optional_patient_email.sql` as the database migration admin role before deploying application instances that include `server/pgSchemaVerify.ts` startup checks (`REQUIRED_COLUMN_TYPES.appointments.patient_email`).
