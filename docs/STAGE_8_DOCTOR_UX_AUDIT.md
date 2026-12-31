# Stage 8 — Doctor Clinical Workspace UX Audit

**Document Status:** Audit & Design Proposal (Read-Only Review — No Code Changed)  
**Clinic:** Krishna Dental Clinic, Chilakaluripet, Palnadu, Andhra Pradesh  
**Clinical Owner:** Dr. Saravan Kumar Vemula, BDS  
**Scope:** `/doctor/dashboard` ([DoctorDashboardPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/DoctorDashboardPage.tsx)), [PaymentManagementPanel.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/PaymentManagementPanel.tsx) (read-only mode), [portalApi.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/portalApi.ts), and Doctor endpoints in `server.ts`.

---

## 1. Executive Assessment of Current Doctor Dashboard

The Doctor Portal (`DoctorDashboardPage.tsx`, 592 lines) provides working role-gated authentication (`role='doctor'`), appointment status toggling, a basic consultation form (`chiefComplaint`, `clinicalNotes`, `treatmentPlan`, `followUpDate`), and read-only collection metrics (`PaymentManagementPanel` with `readOnly={true}`). However, as verified in [doctor-clinical-dark-desktop.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-clinical-dark-desktop.png) and [doctor-dashboard-light-mobile.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-dashboard-light-mobile.png), its UX behaves like an administrative form rather than a fast, chairside clinical workspace:

### Key Clinical UX, Workflow & Technical Defects Verified
1. **Schedule vs Queue Blindness (`doctor-clinical-dark-desktop.png`):**
   - The default view (`Daily Appointments`) opens on `today` and displays `SCHEDULE VIEW: 0` when today's queue happens to be empty, offering **no** instant summary of **Waiting Room (Checked-in)**, **In Consultation**, **Follow-ups Due Today/Overdue**, or **Missed Appointments (`No Show`)**.
   - **3 out of 5 KPI cards** on the Doctor Portal (`TODAY CASH`, `TODAY UPI / CARD`, `TODAY TOTAL`) are financial rather than clinical (`DoctorDashboardPage.tsx:311-334`), cluttering the clinical header and pushing mobile tabs off-screen ([doctor-dashboard-light-mobile.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-dashboard-light-mobile.png)).
2. **Disconnected Consultation Workflow (`DoctorDashboardPage.tsx:365-580`):**
   - Clicking `Open Consultation Note` switches to a separate tab with a plain `<select>` dropdown (`Patient Appointment *`) listing **all** fetched appointments (`allAppointments`, max 500) mixed together without grouping by today's active/checked-in patients first!
   - Saving a consultation note does **not** automatically transition or prompt to complete the appointment, nor does setting `followUpDate` reserve a slot or notify reception.
   - There is **no Draft vs Completed state** (`consultation_status`), **no Diagnosis field**, **no Medical Alerts / Allergy banner**, **no FDI Dental / Tooth Chart**, **no Treatment Progress tracker**, and **no Prescription / Post-Care Instructions** print view.
3. **Zero Longitudinal Patient History in UI (Despite Unused Backend Support!):**
   - `BookingRepository.listAppointmentHistoryByPhone(patientPhone)` already exists in [BookingRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/interfaces/BookingRepository.ts#L107-L110), [SqliteBookingRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteBookingRepository.ts#L298-L308), and [PostgresBookingRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresBookingRepository.ts#L551-L568) — yet **no HTTP endpoint or UI panel exposes patient visit timeline** or prior clinical records when the doctor selects a patient!
4. **Technical / Developer Copy Exposed in Clinical UI (`doctor-clinical-dark-desktop.png`, `DoctorDashboardPage.tsx:464-466`):**
   - The clinical form subtitle literally states: *"Accessible solely to authenticated Doctor Portal accounts. Staff accounts receive HTTP 403 on clinical endpoints."* Implementation details like `HTTP 403` do not belong in clinical software copy.
5. **Unbounded Dual Query & N+1 Billing Overhead:**
   - Like the Staff dashboard, `DoctorDashboardPage` fetches `day/upcoming/all` scope **plus** `'all'` appointments (max 500) **plus** `clinicalRecords` (`LIMIT 200`) **plus** `todaySummary` on every reload, while `server.ts` executes N+1 billing queries per appointment.
6. **Hard-Coded Doctor Card Attribution (`DoctorDashboardPage.tsx:287-305`):**
   - The header hero renders `CLINIC_INFO.doctorFull` and Dr. Saravan's photo regardless of `account.displayName`. For future multi-doctor scaling, it should dynamically render `account.displayName` / doctor profile while preserving Dr. Saravan's verified profile and photo when signed in as him.

---

## 2. Evaluation of Requested Doctor Workspace Columns

All 12 requested columns/elements are evaluated below, separating **high-scan primary queue columns** from **Patient Profile / Consultation Drawer** details to avoid wide horizontal table clutter:

| # | Column / Element | Current State & Source | Why Needed | Classification | Placement |
| --- | --- | --- | --- | --- | --- |
| 1 | **Patient ID / Key** | **Implicit** (`appointments.patient_phone` acts as key; no persistent `patient_id` yet) | Anchors longitudinal history cleanly and differentiates family members sharing one mobile number | **DB field** (future `patients.id` e.g. `pat-...` or composite key; interim derived phone key) | **Optional column** + Drawer header badge |
| 2 | **Patient Name** | **Present** (`appointments.patient_name`) | Primary clinical queue identifier | **DB field** | **Default** |
| 3 | **Age (and Gender)** | **Present** (`patient_age`, `patient_gender`) | Pediatric vs adult dentition/dosage context before opening chart | **DB field** | **Default** (compact `34y / F` sub-label or column) |
| 4 | **Appointment Time** | **Present** (`time_slot`, `slot_start_minutes`) | Chronological slot anchor vs actual arrival (`checkedInAt`) | **DB field** | **Default** (first column in Schedule/Queue) |
| 5 | **Visit Type** | **Partial** (`visit_reason` exists; `New` vs `Follow-up` vs `Walk-in` missing) | Immediately separates new evaluations from ongoing RCT/crown sittings or follow-ups | **Calculated + DB field** (`visit_reason` + `booking_source` + prior visit count `> 0`) | **Default** (concise badge: `Follow-up · Root canal`, `New · Checkup`) |
| 6 | **Chief Complaint** | **Present in `clinical_records`** (`chief_complaint`), **fallback `appointments.notes`** | Shows why the patient is in the chair today before/during exam | **DB field** (`clinical_records.chief_complaint`, fallback `appointments.notes`) | **Default** in Consultation Queue / **Optional** in Schedule |
| 7 | **Medical Alerts / Allergies** | **Missing in DB** | Patient safety criticality (e.g., Penicillin allergy, Diabetes, Anticoagulants, Pregnancy, Hypertension) must stand out in red/amber before prescribing or anesthesia | **DB field** (`patient_medical_alerts` on `patient_profiles` or `clinical_records.medical_alerts_snapshot` — **Doctor-only read/write by default**) | **Default safety badge** whenever non-empty (e.g. alert chip next to patient name + sticky banner in Consultation Drawer) |
| 8 | **Previous Visit** | **Missing in UI** (computable via `appointments` by patient) | Tells the doctor immediately if the patient visited 3 days ago, 6 months ago, or is a first-time visitor | **Calculated** (`MAX(visit_date)` where `visit_date < current` and `status='completed'`, or indexed lateral join) | **Optional column** + always visible in Patient Timeline Drawer |
| 9 | **Last Treatment** | **Missing in UI** (computable via previous `clinical_records.treatment_plan` / `visit_reason`) | Prevents asking returning patients "which tooth did we treat last week?" during multi-sitting care | **Calculated** (latest prior `clinical_records.treatment_plan` or `appointments.visit_reason`) | **Optional column** + sticky "Last Visit Summary" card inside Consultation Drawer |
| 10 | **Consultation Status** | **Missing in DB** (only binary "has row in `clinical_records`" vs none) | Lets doctor save an incomplete chairside draft, handle an urgent walk-in, and resume without losing notes or falsely marking visit finalized | **DB field** (`clinical_records.consultation_status`: `'not_started'` [implicit], `'draft'`, `'completed'`) | **Default** (`Not Started`, `Draft`, `Completed`) |
| 11 | **Next Follow-Up** | **Partial** (`clinical_records.follow_up_date` string only; no booked link/status) | Tracks whether the patient actually booked their recommended recall or missed it | **DB field** (`follow_ups.recommended_date`, `status`, `booked_appointment_id`) | **Optional column** in Queue / **Default** in Follow-Ups Due tab |
| 12 | **Quick Actions** | **Partial** (`Open Consultation Note`, `Mark Completed`) | One-click `Start / Resume Consultation`, `Open Patient History`, `View Clinical Summary` | **UI-only** | **Default** (pinned right column) |

---

## 3. Clinical Workspace Architecture & Requested Features

Instead of cramming 12+ clinical panels into a table, separate the Doctor Portal into **4 focused sub-views** paired with a **Two-Pane Chairside Consultation Workspace (or Full-Height Clinical Drawer)**:

### A. Focused Sub-Views (Replacing Generic 3-Tab Layout)
1. **Today's Queue & Schedule (Default Tab):**
   - **Top Compact Clinical Strip:** `Waiting (Checked-in)`, `In Consultation`, `Scheduled Remaining`, `Completed Today`, `Follow-ups Due`. (Move Today's Revenue/Collections solely into the `Collections (Read-Only)` tab so the clinical queue stays distraction-free).
   - **Segmented Queue Sub-Filters:** `Waiting & Active` (prioritized by `checked_in_at` FIFO!), `All Today`, `Upcoming`, `Completed`, `Missed / No Show`.
2. **Follow-Ups Due & Missed (`Follow-Ups` Tab — New):**
   - Lists upcoming and overdue recommended follow-ups (`recommended_date <= today + 7d` without a completed visit), plus recent `no_show` / missed patients needing clinical recall check-in.
3. **Patient Clinical Directory & Timeline (`Patients` Tab — New for Doctor):**
   - Searchable longitudinal patient index (patient name, phone, last visit, allergies flag, ongoing treatment plans) opening a clean **Patient 360 Timeline Drawer**.
4. **Collections & Payment History (`Collections` Tab — Existing Read-Only):**
   - Preserves `PaymentManagementPanel` with `readOnly={!canEditPayments}` so doctor sees today's cash/UPI/card totals and receipts cleanly without modifying financial records unless explicitly permitted (`DOCTOR_PAYMENT_WRITE_ENABLED`).

### B. Chairside Consultation & Patient Profile Workspace (Clinical Drawer / Split View)
When the doctor clicks `Start Consultation` / `Resume Draft` on any appointment, open a calm, high-contrast **Clinical Split Workspace**:
- **Left Rail (~35% width on desktop, collapsible tab on mobile): Patient Context & Longitudinal Timeline**
  - **Sticky Medical Alert Banner:** High-contrast amber/coral alert box (`Allergies`, `Systemic Conditions`, `Current Medications`, `Blood Thinners / Pregnancy` flag) editable only by Doctor, persisted at patient profile level across visits.
  - **Patient Demographics Header:** Name, Age/Gender, Mobile, Town/City, Total Visits, Last Visit Date.
  - **Chronological Clinical Timeline:** Reverse-chronological accordion of every past visit (`visit_date`, `visit_reason`, `diagnosis`, `treatment_plan`, `prescriptions`, `dental_chart` summary, and any attached diagnostic X-ray thumbnails) — no need to search `Saved Clinical Records` manually!
- **Right Pane (~65% width): Structured Consultation Editor**
  1. **Chief Complaint** (pre-seeded optionally from patient booking `notes` / `visit_reason` with 1 click, editable).
  2. **Clinical Findings & Examination Notes** (free-text clinical findings).
  3. **Diagnosis (New — Structured + Free Text):** Concise primary diagnosis field (separate from raw exam notes) for clean summary & history scanning.
  4. **Interactive FDI Dental / Tooth Chart (New — `dental_chart_json`):**
     - Clean, lightweight SVG/HTML **FDI 2-digit chart** (`18–11 | 21–28` upper, `48–41 | 31–38` lower; optional pediatric primary teeth toggle `55–51 | 61–65`).
     - Tap any tooth to tag condition/status (`Healthy`, `Caries`, `RCT Planned`, `RCT Completed`, `Crown`, `Extraction / Missing`, `Implant`, `Filling`, `Periodontal`) + tooth-specific note. Stored as normalized JSON (`{ teeth: { "46": { status: "rct_in_progress", note: "BMP done" } } }`).
     - Zero heavy 3D/WebGL dependencies (pure accessible SVG/CSS buttons obeying `AGENTS.md`).
  5. **Treatment Plan & Multi-Sitting Progress (`treatment_plan` + `treatment_progress_json`):**
     - Track multi-visit procedures (e.g., `Sitting 1/3: Access Opening`, `Sitting 2/3: Obturation`, `Sitting 3/3: Zirconia Crown Prep`) with status (`Planned`, `In Progress`, `Completed`, `Deferred`).
  6. **Prescription & Post-Care Instructions (`prescription_json` / `post_care_instructions`):**
     - Structured medication/instruction rows (Medicine/Agent, Dosage, Frequency, Duration, Before/After Food, Post-Care Note — e.g. post-extraction gauze/ice instructions) with a **Print Clinical Summary / Rx** view (`window.print()` styled cleanly with clinic header & Dr. Saravan Kumar Vemula's name). *No pharmacy prices invented.*
  7. **Diagnostic Imaging / Attachments (`clinical_attachments`):**
     - Upload & preview X-rays (IOPA / OPG / RVG), intraoral photos, or lab reports via private authenticated upload + signed/authenticated stream route (`/api/portal/doctor/attachments/:id`) — **never** stored as raw base64/BLOBs in SQLite/PG tables and **never** readable by reception or public routes. *(Phase 3 storage integration; metadata table designed in Stage 8).*
  8. **Follow-Up Scheduling & Hand-Off (`followUpDate` + `followUpReason`):**
     - Doctor picks suggested recall date (`3 days`, `1 week`, `1 month`, `6 months`, or calendar date) + reason (`Crown trial`, `Suture removal`, `Checkup`).
     - Saves into `follow_ups` queue (`status = 'recommended'`) so front desk sees it immediately in **Follow-Ups Due**, OR optionally books an exact slot directly if reception is busy.
  9. **Save Draft vs Complete Consultation Footer:**
     - **Save Draft (`consultation_status = 'draft'`):** Auto-draft / manual save without closing visit; preserves partially entered chart/notes across refreshes.
     - **Complete Consultation (`consultation_status = 'completed'`):** Marks consultation finalized, sets `completed_at = NOW()`, transitions linked appointment status to `completed` (unless doctor unchecks `"Mark appointment completed"`), triggers follow-up hand-off to Staff Desk, and unlocks read-only billing reminder for checkout.

---

## 4. Non-Clinical / Role Boundary Guardrails for Doctor UX

- **Doctors remain isolated from reception/financial mutation unless explicitly granted:** Keep existing `canEditClinicalNotes` strictly `true` only for `doctor`, and financial writes (`canRecordPayments`, `canEditPayments`, `canRefundPayments`) `false` by default for doctors unless explicitly enabled (`DOCTOR_PAYMENT_WRITE_ENABLED=true`).
- **Clinical fields (`chief_complaint`, `clinical_notes`, `diagnosis`, `dental_chart_json`, `prescription_json`, `medical_alerts`, `clinical_attachments`) MUST NEVER appear in `/desk`, `/staff/dashboard`, or `PatientSummary` responses.** Only non-clinical follow-up scheduling metadata (`recommended_date`, `follow_up_reason_label`, `status`) is surfaced to reception so staff can book the patient's return visit.
