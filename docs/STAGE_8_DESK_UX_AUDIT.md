# Stage 8 — Clinic Desk & Staff Reception UX Audit

**Document Status:** Audit & Design Proposal (Read-Only Review — No Code Changed)  
**Clinic:** Krishna Dental Clinic, Chilakaluripet, Palnadu, Andhra Pradesh  
**Scope:** Reception & appointment management workspaces across `/desk` ([ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/pages/ClinicDeskPage.tsx) and [light ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/skins/light/pages/ClinicDeskPage.tsx)), `/staff/dashboard` ([StaffDashboardPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/StaffDashboardPage.tsx)), [PaymentManagementPanel.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/PaymentManagementPanel.tsx), [bookingsApi.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts), [portalApi.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/portalApi.ts), and `server.ts`.

---

## 1. Executive Assessment of Current Reception Surfaces

Krishna Dental Clinic currently operates **two overlapping reception interfaces** backed by different authentication models and feature sets:

| Aspect | Legacy Clinic Desk (`/desk`) | Staff Portal Dashboard (`/staff/dashboard`) |
| --- | --- | --- |
| **Components** | Duplicated across dark ([src/pages/ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/pages/ClinicDeskPage.tsx)) & light ([src/skins/light/pages/ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/skins/light/pages/ClinicDeskPage.tsx)) | Shared theme-tokenized component ([StaffDashboardPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/StaffDashboardPage.tsx)) |
| **Auth Model** | Shared passcode (`CLINIC_DESK_PASSCODE`); zero individual staff accountability | Individual staff accounts (`portal_accounts` with `role='staff'`), granular permissions, audit attribution |
| **Walk-In / Phone Booking** | Missing (cannot create bookings from `/desk`) | Present (`POST /api/portal/staff/appointments`), but expands inline at the top of the page, pushing KPI cards and schedule below the fold |
| **Patient Register** | Missing | Present (`Patient Records` tab via `GET /api/portal/patients`), grouped by phone (`patient_phone`) |
| **Billing & Receipts** | Missing | Present (`PaymentManagementPanel` + `Collect Payment` deep-link per appointment) |
| **Delete Unpaid Booking** | Present (`DELETE /api/desk/appointments/:id` with inline confirm; blocks if linked payment exists) | **Missing** (staff must go to legacy `/desk` to delete erroneous bookings!) |
| **Search / Filtering / Sorting / Pagination** | Missing (`day`, `upcoming`, `all` scope pills only; hard `LIMIT 500`) | Missing (`day`, `upcoming`, `all` scope pills only; fires 2 full queries on mount + N+1 billing query per row!) |
| **Calendar / Week View** | Missing (card list only) | Missing (card list only) |
| **Check-In / Chair Queue / Rescheduling** | Missing | Missing |

### Key UX, Functional & Performance Defects Verified
1. **Fragmented Workflow & Duplicated Code:** Receptionists cannot delete mistaken bookings in `/staff/dashboard`, yet cannot register walk-ins, view patients, or collect payments in `/desk`. Maintaining two 750-line copies of `ClinicDeskPage.tsx` (dark + light) invites UI drift.
2. **Inline Walk-In Form Pushes Schedule Below the Fold (`staff-dashboard-appointments-light.png`):** Opening the walk-in registration card (`StaffDashboardPage.tsx:222`) inserts a tall 10-field form *above* the KPI grid (`staff-dashboard-appointments-light.png`), pushing the entire appointment list completely off-screen at 1024px desktop height.
3. **Marketing Header Overhead (`Header.tsx`):** The public site announcement bar, `"Reason for visit"` quick-schedule pill, and public nav bar (`Home / Treatments / Awards / Vision / ShoutOut / Book Appointment`) remain rendered above internal clinic dashboards (~115px height), reducing scannable workspace density and risking accidental navigation away during check-in.
4. **Severe Backend Fan-Out & Hard `LIMIT 500` (`server.ts:2316-2328`, `StaffDashboardPage.tsx:98-102`):**
   - Every refresh on `/staff/dashboard` runs `fetchPortalAppointments(scope)` **plus** `fetchPortalAppointments('all')` (up to 500 rows twice) **plus** `fetchPatientsSummary()` (loads 1000 appointments + **all** payment rows unbounded).
   - Server handler `GET /api/portal/appointments` triggers an **N+1 query loop** (`await Promise.all(appointments.map(item => getAppointmentBillingSnapshot(item.id)))` at `server.ts:2316-2328`), issuing up to **500 separate SQL queries** per request.
   - No server-side search, pagination, doctor filter, treatment filter, status filter, or date-range filter exists; CSV export in `/desk` silently drops records past the 500-row cap.
5. **Card-Per-Appointment Density vs High-Speed Front Desk Scanning:** Each appointment renders as a large multi-row rounded card (`ClinicDeskPage.tsx:582-747`, `StaffDashboardPage.tsx:504-644`). Scanning 25–40 appointments/day requires excessive vertical scrolling compared to a compact table + detail drawer.
6. **Ambiguous Multi-Person Phone Identity (`listPatientSummaries`):** Grouping `Patient Records` solely by `patient_phone` takes demographics from the *latest* booking row (`visit_date DESC, created_at DESC`). When family members (e.g., parent and child) book on one mobile number, the newer booking overwrites the older patient's name, age, and gender in the directory.
7. **Legacy `/desk` Date-Scope Button Visual State:** On `/desk` (`ClinicDeskPage.tsx:467`) and `/staff/dashboard` (`StaffDashboardPage.tsx:403`), when switching between `Selected Day`, `Upcoming`, and `All Records`, the adjacent date input only drives `Selected Day` (`opacity-50` button in `staff-dashboard-appointments-light.png` visually reads as partially active/disabled rather than clearly communicating scope + date).

---

## 2. Requested Column & Data Element Evaluation

Every column requested for the Desk/Reception workspace is evaluated below with its current state, business rationale, data classification (**DB field**, **Calculated**, or **UI-only**), and recommended placement:

| # | Column / Field | Current State & Source | Why Needed | Classification | Table Visibility |
| --- | --- | --- | --- | --- | --- |
| 1 | **Appointment ID / Ref** | **Present** (`appointments.id`, e.g. `kdc-17969...-a2c2`) | Unique verbal/slip reference when patients call or present printed/PDF slips | **DB field** (`appointments.id`) | **Default** (compact last-6/8 chars or copyable mono chip; full ID in tooltip/drawer) |
| 2 | **Patient Name** | **Present** (`appointments.patient_name`) | Primary human identifier at reception counter | **DB field** (`appointments.patient_name`, linked to `patient_profiles`) | **Default** |
| 3 | **Mobile Number** | **Present** (`appointments.patient_phone`, 10 digits) | Duplicate lookup, check-in verification, WhatsApp/call actions | **DB field** (`appointments.patient_phone`) | **Default** (click-to-call / WhatsApp icon + tabular mono) |
| 4 | **Age (and Gender)** | **Present** (`patient_age`, `patient_gender`) | Clinical context & disambiguation when names repeat or share a phone | **DB field** (`appointments.patient_age`, `patient_gender`) | **Optional column** (default shown inline below/beside name or toggleable column; full details in Drawer) |
| 5 | **Booking Date** | **Present in DB** (`appointments.created_at`), **not shown in Staff table/cards** | Distinguishes advance bookings vs same-day urgency and helps resolve "when did I book?" disputes | **DB field** (`appointments.created_at`) | **Optional column** (toggleable; always shown in Drawer & CSV export) |
| 6 | **Appointment Date** | **Present** (`appointments.visit_date`, IST `YYYY-MM-DD`) | Core scheduling date for `Upcoming` / `All` / date-range views | **DB field** (`appointments.visit_date`) | **Default** (compact `DD/MM/YYYY` or relative badge `Today`/`Tomorrow` in `Selected Day`) |
| 7 | **Time Slot** | **Present** (`appointments.time_slot`, `slot_start_minutes`) | Chronological clinic flow & 30-min chair allocation | **DB field** (`time_slot` + `slot_start_minutes` sort key) | **Default** (sorted ascending in day view) |
| 8 | **Assigned Doctor** | **Missing in DB** (hardcoded single doctor `Dr. Saravan Kumar Vemula` in copy/PDF) | Enables doctor filtering, attribution in audit logs, and seamless scaling if an associate/visiting specialist joins | **DB field** (`appointments.assigned_doctor_id` FK -> `portal_accounts.id`, nullable -> clinic lead default) | **Optional column** (default hidden/compact badge when clinic has 1 active doctor; auto-visible when >=2 doctors exist; filterable) |
| 9 | **Treatment / Service** | **Present** (`appointments.visit_reason`) | Chair prep, duration expectation (e.g. root canal vs scaling), and pre-filling payment description | **DB field** (`appointments.visit_reason`) | **Default** |
| 10 | **Booking Source** | **Missing in DB** (online public vs `/staff/dashboard` walk-in both store identical rows) | Tracks channel mix (`Online`, `Desk / Phone`, `Walk-in`, `Follow-up`) and explains walk-in queue priority | **DB field** (`appointments.booking_source` enum) | **Optional column** (badge in Drawer & toggleable column; filterable) |
| 11 | **Appointment Status** | **Partial** (`confirmed`, `completed`, `cancelled` only) | Operational desk needs `Checked In`, `In Consultation`, and `No Show` to separate patients sitting in the waiting room from unarrived bookings | **DB field** (`appointments.status` expanded enum + `checked_in_at` / `status_updated_at`) | **Default** (color-coded pill + 1-click transition menu) |
| 12 | **Check-In Time** | **Missing in DB** | Measures actual waiting-room wait time and determines FIFO chair queue order for walk-ins & early arrivals | **DB field** (`appointments.checked_in_at` TIMESTAMPTZ/TEXT) + **Calculated** (`waitMinutes = now - checkedInAt` while `checked_in`) | **Optional column** (default shown inside Status cell when checked in e.g. `Checked in · 10:12 AM (14m wait)`, or toggleable column) |
| 13 | **Payment Status** | **Present via N+1 Snapshot** (`appointments` has no cached status; derived from `payments` aggregate) | Reception needs instant visibility at checkout (`Unbilled`, `Pending`, `Partially Paid`, `Paid`, `Refunded`) without opening Payments tab | **Calculated** (SQL LEFT JOIN / CTE aggregate over `payments`: `establishedTotalBill`, `totalNetCollected`, `remainingOutstanding`) | **Default** for `staff` with `canRecordPayments` / `doctor` / `admin`; **Omitted** for legacy `/desk` or accounts without billing view permission |
| 14 | **Follow-Up Status** | **Disconnected** (`clinical_records.follow_up_date` exists in doctor table, invisible to staff; no appointment link) | Front desk needs to know if doctor recommended a follow-up that still needs a slot booked (without exposing private clinical notes!) | **DB field** (`follow_ups` table or structured columns: `recommended_date`, `status`, `booked_appointment_id`) + **Calculated** (`due` / `overdue` against IST today) | **Optional column** (non-clinical badge only: `Follow-up due 20/12` — **zero clinical findings/notes exposed**) |
| 15 | **Quick Actions** | **Partial** (Status toggle, Slip PDF, WhatsApp, Collect Payment in Staff; Delete only in `/desk`) | One-click `Check In`, `Reschedule`, `Collect Payment`, `Book Follow-up`, `View Slip/Drawer`, `Cancel`, `Delete` (if unpaid) | **UI-only** (action menu + primary 1-click CTA driven by current status & role permissions) | **Default** (pinned right column: primary contextual button + `More` menu) |

---

## 3. Recommended Filters, Search, Sorting & Views

### Views
- **List / Table View (Default):** High-density compact table (row height ~52px) showing 12–15 appointments above the fold without scrolling, plus optional **Table Density** toggle (`Comfortable` / `Compact`).
- **Day Timeline / Slot Grid View (New):** Interactive time-block grid grouped by **Morning (9:00 AM – 1:00 PM)**, **Afternoon (2:00 PM – 5:00 PM)**, **Evening (5:00 PM – 8:00 PM)** (and Sunday hours `10:30 AM – 1:00 PM`, `2:00 PM – 3:00 PM`), highlighting **open 30-min gaps** so staff can click any open slot directly to book a walk-in or reschedule.
- **Week / Month Calendar Strip (New):** Compact 7-day load summary bar above `Selected Day` showing booked counts per date (e.g., `Fri 12 (8)`, `Sat 13 (11)`, `Sun 14 (3)`) so reception sees upcoming bottlenecks in one glance.

### Search, Filters & Server-Side Sorting
- **Unified Search Input (`q`):** Server-side debounced search matching `patient_name` (case-insensitive substring), `patient_phone` (normalized 10-digit suffix/exact), and `appointments.id` / `slip_code` reference.
- **Filters:**
  - **Date / Date Range:** Preset chips (`Today`, `Tomorrow`, `Next 7 Days`, `This Month`, `Custom From–To`, `All Dates`).
  - **Status (Multi-select chips):** `Confirmed`, `Checked In`, `In Consultation`, `Completed`, `No Show`, `Cancelled`.
  - **Treatment / Service:** Dropdown populated from `VISIT_REASONS` + distinct stored values.
  - **Doctor:** Dropdown (`All Doctors`, `Dr. Saravan Kumar Vemula`, any future active doctor accounts).
  - **Booking Source & Billing Filters (Optional filter popover):** `Source` (`Online`, `Walk-in`, `Desk/Phone`, `Follow-up`), `Payment` (`Unbilled`, `Balance Due`, `Paid`, `Refunded`), `Follow-up Due`.
- **Sorting (`sortBy`, `sortDir`):** Slot time (default ascending for Day/Upcoming, descending for History), Booking Date (`created_at`), Patient Name, Check-in Time, Outstanding Balance.
- **Server-Side Pagination:** `page`, `pageSize` (default `25`, options `25 | 50 | 100`) returning `{ items, totalCount, page, pageSize, stats }` — removing the silent 500-row truncation.

---

## 4. Missing Operational Workflows & Guardrails

1. **Right-Side Walk-In / Phone Booking Slide-Over Drawer:**
   - Triggered by `+ New Booking / Walk-In` CTA (`N` keyboard shortcut optional) without pushing the schedule down.
   - **Live Duplicate & Returning Patient Lookup:** As staff type a 10-digit phone number or name, call `GET /api/portal/patients/lookup?phone=...` to show matching existing patient profile(s) + active future bookings (preventing duplicate typing and flagging active 2-booking phone policy / same-day conflicts).
   - Allows selecting **Booking Source** (`Walk-in` vs `Desk / Phone` vs `Follow-up`) and optional **Immediate Check-In** toggle for walk-in patients already waiting at the clinic.
   - Supports **Override / Walk-In Urgent Squeeze** decision clarity: standard 30-min slots first, with clear handling if a confirmed slot was just vacated (`cancelled` / `no_show`).
2. **Front Desk Check-In & Live Queue Management:**
   - One-click **Check In** transitions `confirmed` -> `checked_in`, stamps `checked_in_at = NOW()`, and records who checked the patient in.
   - Live wait-time indicator (`Waiting 12m`) helps staff prioritize early arrivals and alert the doctor's queue.
3. **Atomic Rescheduling (`PATCH /api/portal/appointments/:id/reschedule`):**
   - Currently impossible without cancelling and re-creating a brand new booking ID (which breaks linked `payments` and `clinical_records`!).
   - Must execute atomically inside a transaction checking `(visit_date, slot_start_minutes)` slot uniqueness (`idx_appointments_active_slot`), preserving the `appointment_id`, payment ledger, and clinical history, updating `slip_expires_at` if needed, and appending an `appointment_audit_log` entry (`rescheduled` with `oldDate/oldSlot -> newDate/newSlot`, reason, actor).
4. **In-Place Safe Demographic / Notes Editing (`PATCH /api/portal/appointments/:id`):**
   - Allows staff to fix typos in `patient_name`, `patient_age`, `patient_gender`, `patient_city`, `visit_reason`, or front-desk `notes` with audit logging — without cancelling/rebooking.
5. **WhatsApp / Reminder Trigger Workflow:**
   - Currently `clinicNotifyChannels` records initial delivery metadata (`wa.me` or API link on `/desk` only), with **zero reminder/reschedule WhatsApp templates in Staff Portal**.
   - Add one-click `Send Confirmation / Reminder` and `Follow-up Reminder` actions generating pre-filled `wa.me` links (or Meta/Twilio API dispatch when configured) + tracking `last_reminded_at` in audit metadata.
6. **Follow-Up Booking Loop:**
   - Expose a **Follow-Ups Due** queue widget/filter in Staff Portal showing `follow_ups` where `status = 'recommended'` (showing **only** Patient Name, Phone, Last Visit Date, Recommended Follow-Up Date, and Non-Clinical Service/Reason — **never** private doctor notes), with a 1-click `Book Follow-Up` button that pre-fills the Walk-In/Booking Drawer and automatically links `follow_ups.booked_appointment_id`.
7. **Controlled Bulk Actions:**
   - Multi-row checkbox selection supporting: **Mark Selected as No-Show** (past unarrived confirmed slots), **Open Bulk Reminder List** (sequential queue, avoiding spam), and **Export Selected CSV**. Destructive actions (`Delete`) remain single-item or admin-confirmed with strict payment guards.
8. **Filtered CSV Export (Safe & Complete):**
   - Generate CSV on the server (`GET /api/portal/appointments/export.csv?...` with identical filter params and streaming/capped safe max e.g. 5,000 rows + CSV formula-injection neutralization `=`, `+`, `-`, `@` prefix protection!).
   - Currently `ClinicDeskPage.tsx:167` only exports the currently loaded 500-row client array and only sanitizes via quotes (`"`), leaving leading `=`, `+`, `-`, `@` formula injection unescaped if Excel opens malformed notes!
9. **Delete vs Cancel Parity:**
   - Bring **Delete Unpaid Booking** (`DELETE /api/portal/appointments/:id`) into Staff Portal (permission-gated + blocked with `409 Conflict` whenever any `payments` or `clinical_records` row exists, matching `AppointmentInUseError` / foreign key `ON DELETE RESTRICT`), while retiring or scoping down legacy `/desk`.

---

## 5. Legacy `/desk` Deprecation & Consolidation Recommendation

- **Recommendation (`High Priority`):** Unify daily reception operations under `/staff/dashboard` (using single shared theme-aware UI, individual accountable staff logins, walk-in creation, payments, and safe deletion).
- Keep `/desk` temporarily as a **compatibility fallback** gated by `CLINIC_DESK_PASSCODE` with **read-only today's schedule + slip download + basic confirm/cancel** (or redirect banner `"For full walk-in registration, billing, and patient records, sign in to the Staff Portal"`), **never** adding payments, patient directories, or clinical fields to `/desk` because `/desk` lacks per-user accountability.
- Once Staff Portal accounts are adopted in production, deprecate `/desk` behind a feature flag (`LEGACY_DESK_ENABLED=false`) and remove the duplicated `src/pages/ClinicDeskPage.tsx` + `src/skins/light/pages/ClinicDeskPage.tsx`.
