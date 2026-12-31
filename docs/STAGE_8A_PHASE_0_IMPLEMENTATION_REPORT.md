# Stage 8A Phase 0 — Implementation Report

**Project:** Krishna Dental Clinic  
**Stage:** Stage 8A — Phase 0 Critical Remediation (Prerequisites Only)  
**Date:** 2026-12-14  
**Status:** Complete (awaiting user review and explicit authorization before Phase 1)

---

## 1. Scope Boundaries Respected

All work remained strictly inside the six authorized Phase 0 workstreams defined in `docs/STAGE_8_IMPLEMENTATION_ROADMAP.md`:

1. Clinical record and follow-up retention protection
2. Foreign-key deletion protection (`clinical_records.appointment_id` `ON DELETE RESTRICT`)
3. Batched appointment billing queries (`GET /api/portal/appointments`)
4. `PaymentManagementPanel` modal accessibility across all four dialogs
5. Shared CSV formula-injection protection across all frontend exporters
6. Doctor Dashboard technical copy cleanup

**Out-of-scope items NOT started (per Phase 0 authorization):** `patient_profiles`, `follow_ups`, `appointment_audit_log`, `clinical_attachments`, `admin` RBAC, pagination UI changes, or general Desk/Doctor/Portal UI redesigns.

---

## 2. Workstream-by-Workstream Summary

### Workstream 1 — Clinical Record & Follow-Up Retention Protection
- **SQLite (`server/bookingsDb.ts`, L322–369):** Updated `purgeExpiredRecords()` to inspect `sqlite_master` dynamically for `payments`, `clinical_records`, `follow_ups`, and `portal_sessions` and exclude any appointment referenced by `clinical_records` (including clinical consultation notes and `follow_up_date`) or by `follow_ups` (if present in future schemas), matching existing `payments` retention protection.
- **SQLite init order (`server/db/sqlite/SqliteDatabaseRuntime.ts`):** Ensured `initPortalTables(getSharedSqliteDb())` runs before startup `purgeExpiredRecords()` so legacy SQLite `clinical_records` FK rebuilds execute prior to initial sweep.
- **PostgreSQL (`server/db/postgres/PostgresDatabaseRuntime.ts`, L191–228):** Updated `purgeExpiredRecords()` `DELETE FROM public.appointments a` predicate with `AND NOT EXISTS (SELECT 1 FROM public.clinical_records c WHERE c.appointment_id = a.id)`, keeping expired non-clinical, unpaid appointments eligible for 90-day privacy purge while protecting clinical records.

### Workstream 2 — Foreign-Key Deletion Protection (`ON DELETE RESTRICT`)
- **PostgreSQL migration (`supabase/migrations/0004_phase0_clinical_retention_fk.sql`):**
  - Runs atomically inside `BEGIN; ... COMMIT;`.
  - Pre-checks for zero orphaned `public.clinical_records` rows (`LEFT JOIN public.appointments`).
  - Dynamically drops existing FK constraint(s) on `public.clinical_records(appointment_id)` from `pg_constraint` and creates `CONSTRAINT clinical_records_appointment_id_fkey FOREIGN KEY (appointment_id) REFERENCES public.appointments(id) ON DELETE RESTRICT`.
  - Re-affirms `ENABLE ROW LEVEL SECURITY` and `GRANT SELECT, INSERT, UPDATE ON public.clinical_records TO kdc_app` without adding `DELETE` privileges or disturbing RLS policies.
- **PostgreSQL error mapping (`server/db/postgres/postgresErrorMapper.ts`, L98–103):** Mapped `23001` (`restrict_violation`) and `23503` (`foreign_key_violation`) referencing `clinical_records` to `AppointmentInUseError`, ensuring `DELETE /api/desk/appointments/:id` returns HTTP `409 Conflict` consistently across PostgreSQL and SQLite.
- **SQLite (`server/portalDb.ts`, L267–360):** Updated `CREATE TABLE IF NOT EXISTS clinical_records` to `ON DELETE RESTRICT` and added idempotent `ensureClinicalRecordsFkRestrict(db)` to rebuild legacy `ON DELETE CASCADE` tables atomically inside `BEGIN IMMEDIATE ... COMMIT` outside active transactions after verifying zero orphaned rows and running `PRAGMA foreign_key_check('clinical_records')`.

### Workstream 3 — Batched Appointment Billing Queries
- **Interface & Repositories:**
  - `server/db/interfaces/PortalRepository.ts`: Added `getAppointmentBillingSnapshots(appointmentIds: string[], tx?: TransactionContext): Promise<Map<string, AppointmentBillingSnapshot>>`.
  - `server/portalDb.ts` (L993–1085) & `server/db/sqlite/SqlitePortalRepository.ts`: Implemented chunked `LEFT JOIN` aggregation (`CHUNK_SIZE = 500`) across `appointments` and aggregated `payments` sums so multiple installments, refunds, partial payments, and pending payments avoid join-row multiplication while returning exact integer-paise snapshots (with `getAppointmentBillingSnapshot(id)` delegating to the batched helper).
  - `server/db/postgres/PostgresPortalRepository.ts` (L800–865): Implemented batched CTE aggregation (`WITH payment_totals AS (... ARRAY_AGG(p.total_bill_paise ORDER BY p.created_at ASC))[1] ... WHERE p.appointment_id = ANY($1::text[]) GROUP BY p.appointment_id)`) preserving integer-paise arithmetic.
- **Express route (`server.ts`, L2316):** Replaced the N+1 `Promise.all(appointments.map(item => getAppointmentBillingSnapshot(item.id)))` fan-out in `GET /api/portal/appointments` with a single `getAppointmentBillingSnapshots(...)` batch call while preserving identical response structure and RBAC clinical-record isolation between Staff and Doctor accounts.

### Workstream 4 — `PaymentManagementPanel` Modal Accessibility
- **Dialog wiring (`src/components/portals/PaymentManagementPanel.tsx`):** Applied four independent `useDialogAccessibility` hooks (`src/hooks/useDialogAccessibility.ts`) across **Receipt**, **Audit**, **Correct**, and **Refund** modals:
  - Added `role="dialog"`, `aria-modal="true"`, `aria-labelledby`, `aria-describedby`, and `tabIndex={-1}`.
  - Configured explicit initial focus refs, focus trapping (`Tab` / `Shift+Tab`), backdrop click close, `Escape` dismissal guarded when submitting (`!modalSubmitting`), and focus return to triggering buttons.
  - Added matching `htmlFor` / `id` label bindings across form controls in Correct (`correct-payment-mode`, `correct-tx-ref`, `correct-treatment`, `correct-reason`) and Refund (`refund-amount-input`, `refund-reason-input`) modals.

### Workstream 5 — CSV Formula Injection Protection
- **Shared utility (`src/utils/csvExport.ts`):** Added centralized `sanitizeCsvCellValue`, `escapeCsvCell`, `buildSafeCsv`, and `downloadCsvFile`. Strips unsafe control characters (`\u0000–\u0008`, `\u000B`, `\u000C`, `\u000E–\u001F`, `\u007F`), checks leading or leading-whitespace-prefixed formula triggers (`=`, `+`, `-`, `@`, `\t`, `\r`), prepends `'`, normalizes embedded `\r`/`\n` to `' '`, and quotes/escapes double quotes cleanly per RFC 4180 while leaving plain numeric values (`1500`, `250.5`, phone numbers, ISO dates) uncorrupted.
- **Exporters updated:** Wired `PaymentManagementPanel.tsx`, `src/pages/ClinicDeskPage.tsx`, and `src/skins/light/pages/ClinicDeskPage.tsx` to `downloadCsvFile` and removed duplicated local CSV helpers. Confirmed via repository search that no backend `.csv` export endpoints exist in Stage 8A Phase 0.

### Workstream 6 — Doctor Dashboard Technical Copy Cleanup
- **`src/components/portals/DoctorDashboardPage.tsx`:** Replaced developer/HTTP implementation text (`"Accessible solely to authenticated Doctor Portal accounts. Staff accounts receive HTTP 403 on clinical endpoints."`) with clinical user-facing text (`"Consultation & Treatment Note"` and `"Clinical notes are private to authenticated Doctor Portal accounts."`). Backend HTTP `403` enforcement for Staff requests to clinical routes remains strictly active.

---

## 3. Modified and Created Files

| Action | File Path |
| :--- | :--- |
| Created | `supabase/migrations/0004_phase0_clinical_retention_fk.sql` |
| Created | `src/utils/csvExport.ts` |
| Created | `tests/stage8Phase0.test.ts` |
| Created | `docs/STAGE_8A_PHASE_0_IMPLEMENTATION_REPORT.md` |
| Created | `docs/STAGE_8A_PHASE_0_TEST_REPORT.md` |
| Created | `docs/STAGE_8A_PHASE_0_DATABASE_SAFETY_REPORT.md` |
| Modified | `server/bookingsDb.ts` |
| Modified | `server/portalDb.ts` |
| Modified | `server/db/interfaces/PortalRepository.ts` |
| Modified | `server/db/sqlite/SqliteDatabaseRuntime.ts` |
| Modified | `server/db/sqlite/SqlitePortalRepository.ts` |
| Modified | `server/db/postgres/PostgresDatabaseRuntime.ts` |
| Modified | `server/db/postgres/PostgresPortalRepository.ts` |
| Modified | `server/db/postgres/postgresErrorMapper.ts` |
| Modified | `server.ts` |
| Modified | `src/components/portals/PaymentManagementPanel.tsx` |
| Modified | `src/pages/ClinicDeskPage.tsx` |
| Modified | `src/skins/light/pages/ClinicDeskPage.tsx` |
| Modified | `src/components/portals/DoctorDashboardPage.tsx` |
