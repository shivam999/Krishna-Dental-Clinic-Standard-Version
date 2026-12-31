# Stage 8 — Role & Permission Matrix (RBAC & Data Privacy)

**Document Status:** Audit & Design Proposal (Read-Only Review — No Code Changed)  
**Clinic:** Krishna Dental Clinic  
**Current Implementation Files:** `server.ts` (`requireDeskAuth`, `requirePortalAuth`, `GET /api/portal/appointments`, `PATCH /api/portal/appointments/:id/status`), `server/portalSeedConfig.ts`, `server/db/types/portal.types.ts`, `supabase/migrations/0002_rls_and_role.sql`, `supabase/migrations/0003_portals_and_payments.sql`.

---

## 1. Current Role Model & Security Gaps

Currently, the application recognizes:
- **Public Patient (Unauthenticated):** Public booking, slot check, slip PDF/HTML + slip-code self-cancellation.
- **Legacy Desk Passcode (`/desk`):** Single shared passcode (`CLINIC_DESK_PASSCODE`) authenticating `kdc_desk_session`. Has **zero** user identity, **zero** audit attribution, and yet permits `DELETE /api/desk/appointments/:id` and full schedule/phone listing.
- **Staff (`PortalRole = 'staff'`):** `canRecordPayments: true`, `canEditPayments: true`, `canRefundPayments: true`, `canManageAppointments: true`, `canEditClinicalNotes: false`.
- **Doctor (`PortalRole = 'doctor'`):** `canEditClinicalNotes: true`, `canManageAppointments: true`, payment writes disabled unless `DOCTOR_PAYMENT_WRITE_ENABLED=true`.
- **Missing Role — Clinic Administrator:** Currently there is **no** `'admin'` role, so:
  - Staff accounts can currently **refund** payments (`canRefundPayments: true` by default!) and **update billing descriptions** without a supervisor-only approval tier.
  - Neither Staff nor Doctor currently has a UI to manage user permissions (`permissions_json`) or review cross-clinic appointment/security audit logs (`audit_logs` only exist for payments, not appointments or access!).

### Critical Privacy Guardrails Today (Must Be Preserved & Extended)
- `server.ts:2323-2325` attaches `clinicalRecord` to `GET /api/portal/appointments` **exclusively** when `req.portalAccount.role === 'doctor'`.
- `GET/PUT /api/portal/doctor/clinical-records` requires `requirePortalAuth(activeRuntime, ['doctor'])`, returning `403 ROLE_FORBIDDEN` to `staff`.
- Public Supabase roles (`anon`, `authenticated`) have **default-deny RLS** (`0002_rls_and_role.sql` + `0003_portals_and_payments.sql`), while runtime Express uses least-privilege `kdc_app` (`NOSUPERUSER NOBYPASSRLS`).

---

## 2. Proposed Role Hierarchy & Permission Flags

Introduce a backwards-compatible third role **`admin`** (`PortalRole = 'staff' | 'doctor' | 'admin'`, optional until `ADMIN_PORTAL_*` is configured — or granted to Dr. Saravan's clinical owner account via `isAdmin` / `role='admin'` + explicit granular `PortalPermissions`).

### Recommended Granular `PortalPermissions` (Additive, Backward-Compatible)
Keep existing 5 flags and add explicit fine-grained flags (defaulting safely when absent in legacy `permissions_json`):
- Existing: `canRecordPayments`, `canEditPayments`, `canRefundPayments`, `canManageAppointments`, `canEditClinicalNotes`
- New recommended flags:
  - `canViewPayments` (boolean — allows viewing payment status/ledger; `false` hides billing from pure front-desk/legacy views if restricted)
  - `canDeleteUnpaidAppointments` (boolean — `false` for standard `staff` by default once `admin` exists, or `true` only with explicit grant + audit reason)
  - `canExportCsv` (boolean — defaults `true` for `staff`/`admin`, configurable; redacts clinical columns unconditionally)
  - `canManageUsers` (boolean — `true` for `admin` only)
  - `canViewClinicalRecords` (boolean — `true` strictly for `doctor`; **hard-locked `false` for `staff` and non-clinical `admin`** unless the Clinic Owner signs in as `doctor`!)

> **Clinical Confidentiality Principle:** Even a non-doctor `admin` (if an administrative manager account is ever created) should **not** gain write access (and ideally not read access) to sensitive clinical notes, diagnosis, tooth charts, or X-ray attachments unless they also hold a verified clinician (`doctor`) account.

---

## 3. Comprehensive Action & Data Permission Matrix

| Capability / Data Field | Legacy `/desk` (Passcode) | Reception (`staff`) | Doctor (`doctor`) | Clinic Admin (`admin`) | Guardrails & Server Enforcement |
| --- | --- | --- | --- | --- | --- |
| **View Patient Contact Info** (Name, Mobile, City/State) | Read-only (Today/Upcoming) | **Yes** | **Yes** | **Yes** | Authenticated session required; `Cache-Control: no-store`; zero patient PII in `localStorage` |
| **View Full Demographics** (Age, Gender, Notes, Booking Source) | Read (limited) | **Yes** | **Yes** | **Yes** | Staff sees booking notes; medical alerts hidden |
| **Edit Patient Profile / Appointment Demographics** | **No** | **Yes** | **Yes** (own/active) | **Yes** | `PATCH /api/portal/appointments/:id` logs before/after diff in `appointment_audit_log` |
| **Create Booking / Walk-In** | **No** | **Yes** (`canManageAppointments`) | **Yes** (Follow-up / urgent) | **Yes** | Server slot uniqueness + `booking_source` tagged automatically |
| **Check-In / Queue Status** (`checked_in`, `in_consultation`, `no_show`) | **No** | **Yes** (`confirmed <-> checked_in`, `no_show`, `cancelled`) | **Yes** (`checked_in -> in_consultation -> completed`) | **Yes** | Validated state machine transitions; timestamped `checked_in_at` |
| **Reschedule Appointment** | **No** | **Yes** (`canManageAppointments`) | **Yes** | **Yes** | Atomic transaction preserving `appointment_id`, payments & clinical link; slot lock check |
| **View Non-Clinical Follow-Up Due Date** | **No** | **Yes** (Date + generic recall tag only) | **Yes** | **Yes** | **Never** exposes `clinical_notes`, `diagnosis`, or `prescription` to Staff/Admin |
| **View / Edit Clinical Notes & Diagnosis** | **No (401/N/A)** | **DENIED (403)** | **Yes** (`canEditClinicalNotes`) | **DENIED (403)** (unless clinician) | Column-level projection in `/api/portal/appointments` + `requirePortalAuth(['doctor'])` |
| **View / Edit Dental Chart & Rx / Post-Care** | **No** | **DENIED (403)** | **Yes** | **DENIED (403)** | Separate `doctor` namespace `/api/portal/doctor/*`; print Rx strictly from Doctor workspace |
| **View / Upload Diagnostic Imaging Attachments** | **No** | **DENIED (403)** | **Yes** | **DENIED (403)** | Authenticated/signed private object stream; zero public URLs; MIME/size validated |
| **View / Edit Medical Alerts & Allergies** | **No** | **Masked / Optional Critical Flag Only*** | **Yes** (Full read/write) | **DENIED** | *Default: Doctor-only (`medical_alerts`). Optional future boolean `has_medical_alert` only if clinic approves front-desk emergency flag* |
| **View Treatment Plan (Clinical Detail)** | **No** | **DENIED (403)** (sees only `visit_reason` & billing `treatment_description`) | **Yes** | **DENIED (403)** | Prevents accidental clinical leak through shared billing fields; Staff uses service description only |
| **View Payment Status & Receipts** | **DENIED** | **Yes** (`canViewPayments`) | **Yes** (Read-only default) | **Yes** | Omitted completely from `/api/desk/*` responses |
| **Record Payments & Issue Receipts** | **No** | **Yes** (`canRecordPayments`) | **No** (unless env/admin enabled) | **Yes** | Integer-paise math, idempotency key, confirmation checkbox, `payment_audit_log` |
| **Correct Payment Metadata** (Mode / UTR / Desc) | **No** | **Yes** (`canEditPayments`) | **No** (default) | **Yes** | Mandatory written `reason` (>=3 chars); immutable ledger (`amount_paid` immutable; use refund!) |
| **Issue Refunds** | **No** | **Conditional** (`canRefundPayments`, recommend restricting to Lead Staff / Admin!) | **No** (default) | **Yes** | **Recommendation:** Default `canRefundPayments=false` for junior front-desk once `admin` exists; require mandatory reason + atomic audit |
| **Delete Records** (Appointments / Payments / Clinical) | `DELETE` unpaid only (deprecate!) | **Unpaid + No-Clinical Only** (recommend `canDeleteUnpaidAppointments`) | **No** | **Unpaid + No-Clinical Only** | **NEVER** hard-delete `payments`, `payment_audit_log`, or `clinical_records`; FK `ON DELETE RESTRICT` on both! |
| **Export CSV** (Appointments / Payments) | Basic client list | **Filtered Appointments & Payments CSV** (`canExportCsv`) | **Appointments / Collections CSV** | **Yes** + Audit Exports | Strict role projection (no clinical columns in appointment CSV); CSV formula-injection escaping (`'=` prefix) |
| **Manage Accounts, Permissions & View System Audit Logs** | **No** | **No** | **No** (unless Clinic Owner/Admin) | **Yes** (`canManageUsers`) | Server-enforced `403` otherwise; audit log entries are append-only |

---

## 4. Strict Data-Leakage & Endpoint Isolation Rules

1. **Zero Clinical Data in Shared Appointment Payloads for Non-Doctors:**
   - Continue strict enforcement in `GET /api/portal/appointments` (and any new `GET /api/portal/appointments/:id` detail drawer endpoint): populate `clinicalRecord`, `medicalAlerts`, `consultationStatus`, and `dentalChart` **only** when `req.portalAccount.role === 'doctor'`.
   - For `staff` and `admin`, the `followUps` join returns **only** `{ id, recommendedDate, status, recallLabel }` where `recallLabel` is a safe scheduling category (e.g. `"Follow-up visit"` or `visitReason`) — **never** doctor clinical notes.
2. **Payment Isolation from `/desk`:**
   - `/api/desk/*` never queries `payments`, `clinical_records`, or `follow_ups`. Passcode auth lacks individual attribution and should be phased out once staff accounts are active.
3. **Immutable Ledgers & Soft Deletion:**
   - **Never** `DELETE` rows from `payments`, `payment_audit_log`, `appointment_audit_log`, or `clinical_records`.
   - Update `clinical_records` FK in `0003` / SQLite from `ON DELETE CASCADE` to **`ON DELETE RESTRICT`** (critical fix — see [STAGE_8_DATABASE_FIELD_GAP_ANALYSIS.md](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/docs/STAGE_8_DATABASE_FIELD_GAP_ANALYSIS.md) Section 5!). Unpaid, non-clinical accidental bookings can be cancelled (`status='cancelled'`) or deleted (`DELETE`), whereas any appointment with a clinical note or payment is **undeletable** and preserved for medico-legal & financial compliance.
4. **PostgreSQL `kdc_app` Principle of Least Privilege:**
   - Keep `anon` / `authenticated` default-deny RLS policies across all new tables (`patient_profiles`, `follow_ups`, `appointment_audit_log`, `clinical_attachments`).
   - Grant `kdc_app` `SELECT, INSERT, UPDATE` (NO `DELETE`!) on `appointment_audit_log` and `payment_audit_log` so even a compromised Express handler cannot tamper with audit history!
   - Grant `kdc_app` `SELECT, INSERT, UPDATE, DELETE` only where operationally required (`appointments`, `patient_profiles`, `follow_ups`, `clinical_attachments`).
