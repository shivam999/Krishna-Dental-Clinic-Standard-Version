# Stage 8 — Prioritized Implementation Roadmap & Verification Plan

**Document Status:** Execution Plan Awaiting Approval (Read-Only Review — No Code Changed)  
**Target Architecture:** Existing React 19 + Vite + TypeScript + Tailwind CSS v4 + Express + Dual DatabaseRuntime (`SQLite` + `PostgreSQL 18 / Supabase`).

---

## Summary Roadmap Table

| Phase | Workstream | Priority | Complexity | Schema Change? | Primary Value |
| --- | --- | --- | --- | --- | --- |
| **Phase 0** | Perf, Privacy & Retention Integrity Fixes | **Critical** | `M` | Minor constraint/purge fix | Fixes 90-day clinical cascade risk, N+1 500-query loop, modal a11y, and CSV injection |
| **Phase 1** | Desk & Staff Workspace UX Overhaul (List, Filters, Pagination, Drawers, Consolidate `/desk`) | **High** | `L` | None | Instant scannability, slide-over walk-in form, search/filter/sort/pagination, unpaid booking delete in Staff Portal |
| **Phase 2** | Scheduling, Queue & Schema Migration `0004` (`checked_in`, `no_show`, Reschedule, `booking_source`, `follow_ups`, `appointment_audit_log`) | **High** | `XL` | Yes (SQLite + PG `0004`) | Real waiting-room check-in queue, atomic rescheduling, follow-up hand-off loop, appointment audit log |
| **Phase 3** | Doctor Clinical Workspace v2 (Draft/Resume, Diagnosis, FDI Dental Chart, Treatment Progress, Rx Print, Patient Timeline) | **High** | `XL` | Yes (additive `clinical_records` cols) | Transforms Doctor Portal from flat form into true chairside EHR workspace |
| **Phase 4** | Composite `patient_profiles`, Diagnostic Attachments & `admin` RBAC Tier | **Medium** | `L` | Yes (`patient_profiles`, `clinical_attachments`) | Solves family mobile sharing cleanly, adds private radiograph storage & clinic admin controls |

---

## Detailed Phased Breakdown

### Phase 0 — Critical Correctness, Performance & Security Hardening (`Critical` · Complexity `M`)
- **Dependencies:** None (safe immediate win prior to UI redesign).
- **Deliverables:**
  1. **Retention Purge Guard & Foreign-Key Protection:** Exclude appointments referenced by `clinical_records` from `purgeExpiredRecords()` in both `server/bookingsDb.ts` and `PostgresDatabaseRuntime.ts`. Change `clinical_records.appointment_id` FK from `ON DELETE CASCADE` to `ON DELETE RESTRICT` in SQLite/PG migration.
  2. **Eliminate N+1 Billing Snapshot Loop:** Replace `Promise.all(appointments.map(getAppointmentBillingSnapshot))` in `server.ts` with a single batched repository method `getBillingSnapshotsForAppointments(ids[])` using `GROUP BY appointment_id`.
  3. **Remove Dual `'all'` Fetch & Unbounded `listPatientSummaries`:** Stop firing redundant `fetchPortalAppointments('all')` on mount; convert `listPatientSummaries` to paginated/filtered SQL aggregation.
  4. **Modal Accessibility & CSV Hardening:** Apply `useDialogAccessibility` to all 4 modals in `PaymentManagementPanel.tsx` (`Escape`, focus trap, focus return); sanitize CSV exports against spreadsheet formula injection (`=`, `+`, `-`, `@`).
  5. **Clean Doctor Portal Copy:** Remove internal developer prose (`"Staff accounts receive HTTP 403..."`) from `DoctorDashboardPage.tsx`.
- **Verification Gate:** Existing Vitest unit + live PG tests + `npm run lint` + `npm run build` + test proving old unpaid clinical appointments survive `purgeExpiredRecords()`.

---

### Phase 1 — Staff & Desk Operational UX Consolidation (`High` · Complexity `L`)
- **Dependencies:** Phase 0.
- **Deliverables:**
  1. **Workspace Shell Header (`PortalWorkspaceShell`):** Replace tall public marketing `<Header>` inside authenticated `/staff/dashboard`, `/doctor/dashboard`, and `/desk` with a slim workspace bar (preserving Dark/Light toggle, IST clock, Sign Out, and `Public Site` link).
  2. **Server-Side Search, Filter, Sort & Pagination API:** Extend `GET /api/portal/appointments` (and repository `listAppointmentsPaged`) to accept `q`, `scope`, `dateFrom`, `dateTo`, `status`, `treatment`, `doctorId`, `paymentStatus`, `sortBy`, `sortDir`, `page`, `pageSize`.
  3. **High-Density Table + Column Visibility + Walk-In Drawer + Detail Drawer:**
     - Move `StaffDashboardPage` Walk-In Registration into a right-hand Slide-Over Drawer with live duplicate phone lookup (`GET /api/portal/patients/lookup?phone=...`).
     - Replace giant appointment cards with compact scannable rows (`mobile` card fallback at `<=640px`), customizable optional columns, Appointment Detail Drawer, Filtered Server CSV Export (`GET /api/portal/appointments/export.csv`), and **Delete Unpaid Booking** action (`DELETE /api/portal/appointments/:id` enforcing zero payments & zero clinical notes).
  4. **Day Timeline / Slot Grid View & Legacy `/desk` Deprecation Banner:** Add visual Morning/Afternoon/Evening slot board + add notice on legacy `/desk` guiding staff to `/staff/dashboard`.
- **Verification Gate:** Playwright UI checks across Dark Obsidian & Light Clinical Teal at `1440px`, `768px`, and `390px` (0 horizontal overflow, drawer Escape/Tab focus verified, pagination & CSV tests).

---

### Phase 2 — Queue Lifecycle, Atomic Rescheduling & `0004` Database Migration (`High` · Complexity `XL`)
- **Dependencies:** Phase 1.
- **Deliverables:**
  1. **Backward-Compatible Schema Migration (`0004_stage8_clinic_workspaces.sql` + SQLite upgrade + `server/migration/` update + `pgSchemaVerify.ts` update):**
     - Expand `appointments.status` enum (`confirmed`, `checked_in`, `in_consultation`, `completed`, `no_show`, `cancelled`) and update partial unique index `idx_appointments_active_slot` to `WHERE status IN ('confirmed', 'checked_in', 'in_consultation')`.
     - Add `appointments`: `booking_source`, `assigned_doctor_id`, `checked_in_at`, `rescheduled_count`, `last_reminded_at`.
     - Add tables: `follow_ups` (with safe non-clinical recall metadata) and append-only `appointment_audit_log`.
     - Enforce Supabase RLS default-deny (`anon`/`authenticated` zero grants) and least-privilege `kdc_app` grants (`SELECT, INSERT` only on audit log).
  2. **Check-In, Reschedule & Demographic Edit APIs:**
     - `POST /api/portal/appointments/:id/check-in` & validated state transitions.
     - `PATCH /api/portal/appointments/:id/reschedule` (transactional slot lock preserving `appointment_id`, payments, and clinical record).
     - `PATCH /api/portal/appointments/:id` (safe edit of demographics/notes + audit log).
     - `POST /api/portal/appointments/bulk-status` (bulk `no_show` / reminders) + WhatsApp reminder deep-links.
  3. **Follow-Ups Due Tab & Booking Loop:** Staff can view non-clinical `follow_ups` due/overdue and book follow-up appointments linking `booked_appointment_id`.
- **Verification Gate:** SQLite + live PostgreSQL `kdc_app` integration tests for concurrent reschedule slot conflict (`409`), status transitions, RLS isolation, and full Stage 6 rehearsal check on scratch PG.

---

### Phase 3 — Doctor Clinical Workspace v2 (`High` · Complexity `XL`)
- **Dependencies:** Phase 2 (for queue states `checked_in` / `in_consultation` and `follow_ups` table).
- **Deliverables:**
  1. **Additive `clinical_records` Columns:** `consultation_status` (`draft | completed`), `diagnosis`, `dental_chart_json`, `treatment_progress_json`, `prescription_json`, `post_care_instructions`, `completed_at`.
  2. **Doctor Split Consultation Workspace & Patient Timeline:**
     - Expose `GET /api/portal/doctor/patients/:key/timeline` (leveraging existing `listAppointmentHistoryByPhone` + clinical joins — strictly `doctor`-only!).
     - Build lightweight SVG **FDI Dental Chart** (`18–48` + pediatric toggle), multi-sitting treatment progress checklist, structured Rx/post-care editor with clean `@media print` view, `Save Draft` vs `Complete Consultation` (atomically completing visit + creating `follow_ups` entry).
  3. **Clinical Queue KPI Strip & Segmented Sub-Views:** `Waiting & Active`, `Follow-Ups & Missed`, `Patients`, and `Collections (Read-Only)`.
- **Verification Gate:** RBAC leakage tests asserting `403` and zero clinical fields on `/api/portal/appointments` when authenticated as `staff`; E2E draft -> resume -> complete -> follow-up booking flow across both SQLite & PG.

---

### Phase 4 — Composite `patient_profiles`, Diagnostic Attachments & `admin` RBAC (`Medium` · Complexity `L`)
- **Dependencies:** Phase 3.
- **Deliverables:**
  1. **`patient_profiles` Table & Medical Alerts Persistence:** Composite `(patient_phone, LOWER(TRIM(patient_name)))` disambiguation in Staff walk-in lookup + persistent Doctor-only `medical_alerts_json`.
  2. **Diagnostic Imaging (`clinical_attachments`):** Signed private object storage adapter (Supabase Storage private bucket in production / local protected storage dir in dev) + Doctor-only authenticated preview endpoint with strict MIME (`image/jpeg`, `image/png`, `image/webp`, `application/pdf`) & size validation.
  3. **Clinic Admin (`role='admin'`) & Account/Audit Management UI:** Granular permission controls (`canRefundPayments`, `canDeleteUnpaidAppointments`, `canExportCsv`, `canManageUsers`) and cross-clinic Audit Log viewer while preserving clinical confidentiality boundary.
- **Verification Gate:** Security audit verification of attachment isolation, family phone-disambiguation booking tests, `admin` vs `staff` vs `doctor` matrix tests.

---

## Rollback & Compatibility Safeguards
- Every phase ships behind non-breaking additive API contracts (`stored` defaults when new optional query/body params are absent).
- Keep legacy `/desk` online until Phase 1 Staff Portal parity is user-verified in production, then disable cleanly via configuration.
- Preserve existing public routes (`/`, `/treatments`, `/awards`, `/vision`, `/shoutout`, `/booking`, `/slip/:code`), PDF slip signatures, and payment integer-paise invariants across every phase.
