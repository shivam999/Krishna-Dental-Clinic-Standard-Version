# Stage 8 — Proposed Redesigned Workspace UI & Responsive Design

**Document Status:** Design Proposal (Read-Only Review — No Code Changed)  
**Design Authority:** [AGENTS.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/AGENTS.md), [DESIGN.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/DESIGN.md), [src/index.css](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/index.css).  
**Key Constraint Adherence:** Strict **Light Clinical Teal** default + **Dark Obsidian** parity, existing fonts (`Plus Jakarta Sans` / `DM Sans` / `Inter` / `Fraunces` / `IBM Plex Mono`), existing `MotionPrimitives` & `globalButtonPress`, zero new animation/chart libraries (GSAP/Lenis/Three.js prohibited).

---

## 1. Visual & Structural Problems Solved from Current Screenshots

Based on inspection of [staff-dashboard-appointments-light.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/staff-dashboard-appointments-light.png), [staff-payments-dark-desktop.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/staff-payments-dark-desktop.png), [doctor-clinical-dark-desktop.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-clinical-dark-desktop.png), and [doctor-dashboard-light-mobile.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-dashboard-light-mobile.png):

1. **Workspace Shell Separation (Reclaiming ~115px Above the Fold):**
   - Replace the marketing `<Header>` (`Reason for visit` pill bar, announcement ribbon, and 6-link patient nav) on authenticated portal/desk routes (`/staff/dashboard`, `/doctor/dashboard`, `/desk`) with a clean **Clinic Workspace Topbar**:
     - Left: Clinic Emblem + Workspace Badge (`Staff Operations` vs `Doctor Clinical Portal`) + current signed-in user chip.
     - Right: Live IST Clock (`tabular-nums`), Dark/Light Theme Toggle, `Public Site` quick link (opens `/` in safe tab or navigates intentionally), `Refresh`, and `Sign Out`.
2. **Inline Walk-In Form -> Slide-Over Drawer:**
   - Moving the 10-field Walk-In / Phone Booking form into a right-hand **480px Slide-Over Drawer** ensures KPI counts and today's schedule remain visible on screen immediately on load.
3. **2-Viewport Mobile Card Stacking -> Compact 2x2 / Horizontal Summary Strip:**
   - On `390px` mobile ([doctor-dashboard-light-mobile.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/portal_verify/doctor-dashboard-light-mobile.png)), compact metric chips (`Waiting 2 | In Chair 1 | Left 5 | Follow-ups 3`) take 1 single wrap-grid row instead of 5 tall vertical cards, and tabs switch to a clean segmented pill strip or sticky bottom mobile bar.
4. **High-Density Table + Context Drawer Pattern:**
   - Default views display compact tabular rows (`IBM Plex Mono` for IDs, dates, times, phones, currency; clean status pills) with a **Columns** visibility popover, instead of oversized cards or 15-column horizontal scrollbars.

---

## 2. Proposed Staff / Desk Workspace Layout (`/staff/dashboard`)

### Desktop Architecture (`1280px–1440px`)
```text
+---------------------------------------------------------------------------------------------------+
| [Emblem] Krishna Dental Clinic · Staff Operations   [@staff · IST 10:14 AM]  [Theme] [Site] [Out] |
+---------------------------------------------------------------------------------------------------+
| Tabs: [Appointments & Queue]  [Follow-Ups Due (3)]  [Patients]  [Payments & Reports]   [+ Walk-In]|
+---------------------------------------------------------------------------------------------------+
| KPI Strip:  Scheduled Today (14) | Waiting (3) | In Chair (1) | Completed (6) | Unpaid Bills (2)  |
+---------------------------------------------------------------------------------------------------+
| Controls Bar:                                                                                     |
|  [Day | Timeline | Upcoming | All]  [Date < 12/12/2026 >]  [Search name / phone / ID...]         |
|  Filters: [Status v] [Treatment v] [Doctor v] [Payment v]   [Columns v] [Export Filtered CSV]     |
+---------------------------------------------------------------------------------------------------+
| Bulk Bar (visible when >=1 row checked): [3 selected] [Mark No-Show] [Send Reminder] [Export CSV] |
+---------------------------------------------------------------------------------------------------+
| Compact Table (Sticky Header, Hover Row -> Click row opens Appointment & Patient 360 Drawer):    |
| [ ] Time/Slot   | Ref     | Patient / Age       | Mobile       | Treatment       | Status | Pay  | Act |
| [ ] 09:00-09:30 | #A2C2   | Asha Kumari (34y F) | 98480 12345  | Checkup & Clean | CheckedIn 10m | Paid | [Resched][...] |
| [ ] 09:30-10:00 | #B91F   | Ravi Teja (42y M)   | 99123 45678  | Root Canal      | Confirmed | Unbilled | [Check In][...] |
+---------------------------------------------------------------------------------------------------+
| Pagination: Showing 1–25 of 68 appointments                        [25 / page v]  [< Prev] [Next >]|
+---------------------------------------------------------------------------------------------------+
```

### Slide-Over Drawers in Staff Workspace
1. **New Booking / Walk-In Drawer (Right 480px):**
   - Mobile input triggers instant **Patient Match Card** (shows existing family profiles sharing that phone or `"New patient on this mobile"`).
   - Quick Booking Source chips (`Walk-in [auto-check-in optional]`, `Phone / Desk`, `Follow-up recall`).
   - Slot selector grouped by Morning / Afternoon / Evening showing **open vs booked** live availability.
2. **Appointment Detail & Patient 360 Drawer (Right 520px, triggered on row click):**
   - Header: Patient Name, ID, Mobile (1-click Call + WhatsApp Reminder), Booking Source & Created Date.
   - Timeline Steps: `Confirmed` -> `Checked In (10:12 AM)` -> `In Consultation` -> `Completed` (or `No Show` / `Cancelled`).
   - Quick Edit Demographics / Reschedule tab (atomic new date/slot picker) + Payment Snapshot (`₹1,500 billed / ₹500 due` -> `Collect Payment` button) + Print PDF Slip + Delete Unpaid (with typed or explicit confirmation dialog) + Appointment Audit Log. **Zero clinical notes or medical alerts displayed here.**

---

## 3. Proposed Doctor Clinical Workspace Layout (`/doctor/dashboard`)

### Desktop Architecture (`1280px–1440px`)
```text
+---------------------------------------------------------------------------------------------------+
| [Dr Photo] Dr. Saravan Kumar Vemula, BDS · Clinical Portal  [IST 10:14 AM]  [Theme] [Site] [Out]  |
+---------------------------------------------------------------------------------------------------+
| Tabs: [Consultation Queue]  [Follow-Ups & Missed]  [Patients Directory]  [Collections (Read-Only)]|
+---------------------------------------------------------------------------------------------------+
| Clinical Strip:  Waiting (3)  |  In Chair (1)  |  Remaining (4)  |  Draft Notes (1) | F/U Due (3)|
+---------------------------------------------------------------------------------------------------+
| Queue Filter Chips: [Waiting & Active] [All Today] [Upcoming] [Completed] [Missed]  [Search...]   |
+---------------------------------------------------------------------------------------------------+
| Clinical Queue Table:                                                                             |
| Time        | Patient (ID/Age) | Visit Type      | Medical Alert | Last Visit & Plan | Consult | Act |
| 09:00 AM    | Asha Kumari 34F  | New · Checkup   | [!] Penicillin| First visit       | Draft   | [Resume ->]|
| Waiting 10m | Ravi Teja 42M    | F/U · Root Canal| None          | 05/12 · RCT #46 S1| Not Start| [Start ->] |
+---------------------------------------------------------------------------------------------------+
```

### Two-Pane Chairside Consultation Workspace (`Start / Resume Consultation`)
Opens as a full-height **960px–1100px Clinical Sheet / Drawer** (keeping queue intact underneath on close):
- **Left Context Rail (340px):**
  - Sticky **Medical Alerts & Allergies** card (editable by doctor; prominent `#BA1A1A` / `#F28B82` border when flagged).
  - Patient Identity (`Patient ID`, Name, Age/Gender, Phone, City, Visit Count).
  - **Visit Timeline** (expandable prior appointments + past diagnoses + past prescriptions + attachment thumbnails).
- **Right Editor Pane:**
  - **Clinical Fields:** Chief Complaint, Clinical Findings, Diagnosis.
  - **FDI Dental Chart Accordion:** Clean upper/lower quadrant SVG grid (`18–11 | 21–28` / `48–41 | 31–38`) with quick condition palette + per-tooth note chip.
  - **Treatment Plan & Progress Checklist:** Add/update planned steps with `Planned | In Progress | Completed` states.
  - **Prescription & Post-Care Instructions:** Dynamic medicine/instruction table + `Print Clinical Summary / Rx` action.
  - **Diagnostic Attachments (Phase 3):** Upload & preview IOPA/OPG radiographs safely.
  - **Follow-Up Recommendation:** Preset date chips (`+3d`, `+1w`, `+1m`, `+6m`) + non-clinical recall tag (`e.g. Crown cementation` synced to Staff queue).
  - **Sticky Footer Bar:** `Save Draft` (keeps status `'draft'`) | `Complete Consultation & Close Visit` (primary CTA).

---

## 4. Dual-Theme Fidelity, Accessibility & Responsive Behavior

### Dual-Theme Tokens (Zero Hardcoded Colors)
- Uses strictly semantic CSS variables from [src/index.css](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/index.css):
  - **Light Clinical Teal (`:root[data-theme="light"]`):** Crisp `#FFFFFF` table/drawer cards (`bg-surface-container-lowest`), `#F7F8F5` canvas (`bg-surface`), `#087E83` primary actions (`bg-primary`), `#075E63` workspace header (`bg-primary-container`), `#D5E4E4` hairline borders (`border-border-panel`), soft semantic status pills (`--color-status-*`).
  - **Dark Obsidian (`@theme`):** Deep `#070707` / `#0B0B0B` table & drawer surfaces, `#030303` canvas, `#77D1D4` primary actions, `#171717` / `#262626` subtle rim borders.
- Extend `--color-status-*` tokens cleanly in `src/index.css` for `checked_in` (warm teal/amber highlight), `in_consultation` (violet `--color-secondary` tint `#8C75D2`), and `no_show` (muted warning/amber) in both themes with WCAG 2.2 AA (`>= 4.5:1`) contrast.

### Accessibility (`WCAG 2.2 AA`)
- **Fix Modal Accessibility Gap:** Wire `useDialogAccessibility` ([src/hooks/useDialogAccessibility.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/hooks/useDialogAccessibility.ts)) into **every** new Slide-Over Drawer AND all 4 existing modals in [PaymentManagementPanel.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/components/portals/PaymentManagementPanel.tsx#L1176-L1556) (`Receipt`, `Audit`, `Correct`, `Refund`), adding `Escape` dismissal, Tab focus trapping, and focus restoration.
- **Explicit Confirmation Dialogs:** Destructive/high-impact transitions (`Delete Unpaid Booking`, `Cancel Appointment`, `Mark No-Show`, `Process Refund`) use clear non-blocking confirmation dialogs rather than browser `window.confirm()`.
- **Loading, Empty & Error States:** Skeleton table rows matching column widths during fetch/pagination, clear scoped empty states (e.g., `"No appointments match your filters — [Clear Filters]"` rather than `0` mystery), and non-destructive retry banners on transient API failures.

### Responsive Breakpoints (`390px`, `768px`, `1280px+`)
- **Desktop (`>=1024px`):** Full configurable compact table + side-by-side filters + right slide-over drawer.
- **Tablet (`768px–1023px`):** Hides optional columns automatically (`Booking Source`, `Booking Date`, `Age`) via responsive breakpoints + lets user toggle via `Columns` menu; drawer spans 85vw cleanly with zero `overflow-x` clipping.
- **Mobile (`~390px`):** Automatically switches table container from horizontal table to **compact structured mobile cards** (Time + Status + Patient Name + Primary Action visible on 2 tight lines, `>=44px` tap targets, `>=16px` input text preventing iOS auto-zoom), while Drawers become full-screen bottom/right sheets with sticky action footers.
