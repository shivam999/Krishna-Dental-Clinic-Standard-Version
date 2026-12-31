# Stage 8 — Database Field & Architecture Gap Analysis (SQLite + PostgreSQL 18)

**Document Status:** Audit & Design Proposal (Read-Only Review — No Code or Schema Changed)  
**Scope:** Cross-engine analysis covering SQLite ([bookingsDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts), [portalDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/portalDb.ts)), PostgreSQL/Supabase migrations ([0001_initial_schema.sql](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0001_initial_schema.sql), [0002_rls_and_role.sql](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0002_rls_and_role.sql), [0003_portals_and_payments.sql](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/supabase/migrations/0003_portals_and_payments.sql)), repository parity ([SqliteBookingRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqliteBookingRepository.ts), [PostgresBookingRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresBookingRepository.ts), [SqlitePortalRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/sqlite/SqlitePortalRepository.ts), [PostgresPortalRepository.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/db/postgres/PostgresPortalRepository.ts)), and migration tooling under `server/migration/`.

---

## 1. Existing 9-Table Inventory & Critical Architectural Findings

| Table | Engine Status | Existing Role | Critical Gaps Found |
| --- | --- | --- | --- |
| `appointments` | SQLite + PG (`0001`) | Bookings, slot index, notification meta | Missing `booking_source`, `assigned_doctor_id`, `checked_in_at`, expanded queue status (`checked_in`, `in_consultation`, `no_show`), `rescheduled_from_visit_date`, and `patient_profile_id` link; `visit_date` uses `TEXT` (fine for IST date), but missing indexes on `created_at` & `(status, visit_date)` |
| `ip_daily_bookings` | SQLite + PG (`0001`) | Public anti-abuse IP quota | Works well; no Desk/Staff UI exposure needed |
| `desk_config`, `desk_sessions` | SQLite + PG (`0001`) | Legacy `/desk` passcode + sessions | No user accountability; slated for deprecation after Staff adoption |
| `portal_accounts` | SQLite + PG (`0003`) | `staff` & `doctor` accounts + `permissions_json` | Missing `'admin'` role check option, `doctor_specialization` / `registration_label` metadata for multi-doctor support |
| `portal_sessions` | SQLite + PG (`0003`) | 12-hour role sessions | Solid; needs clean cleanup when accounts are deactivated/permissions change |
| `clinical_records` | SQLite + PG (`0003`) | One-row-per-appointment consultation note | Missing `consultation_status` (`draft`/`completed`), `diagnosis`, `dental_chart_json`, `treatment_progress_json`, `prescription_json`, `post_care_instructions`, `completed_at`; **CRITICAL:** `ON DELETE CASCADE` risks 90-day clinical record loss during retention purge! |
| `payments` | SQLite + PG (`0003`) | Integer-paise billing receipts & balances | Strong integrity (`paise`, `idempotency_key`); missing `appointment_id` aggregate cache or indexed batch query in `/api/portal/appointments` (currently causes N+1 loop!) |
| `payment_audit_log` | SQLite + PG (`0003`) | Append-only financial audit trail | Strong; `kdc_app` permissions and migration idempotency verified in Stage 6 |

### Two High-Impact Data Integrity Bugs Discovered During Stage 8 Audit
1. **Retention Purge Can Silently Destroy Clinical Records (`bookingsDb.ts:341-349`, `PostgresDatabaseRuntime.ts:217-224`):**
   - Both SQLite and PostgreSQL retention jobs delete `appointments` where `visit_date < cutoff AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.appointment_id = a.id)`.
   - Because `clinical_records.appointment_id` currently defines **`ON DELETE CASCADE`**, any unpaid consultation older than 90 days is **permanently destroyed** during retention!
   - **Fix:** Change `clinical_records.appointment_id` FK to **`ON DELETE RESTRICT`** (matching `payments`) AND exclude appointments with `clinical_records` or `follow_ups` in `purgeExpiredRecords()`.
2. **N+1 Billing Query + Unbounded Patient Summary Load (`server.ts:2316-2328`, `portalDb.ts:1472-1505`):**
   - `GET /api/portal/appointments` runs up to **500 sequential/concurrent `getAppointmentBillingSnapshot()` queries** per HTTP call.
   - `listPatientSummaries()` loads up to `1000` appointments + **every row in `payments` without a `LIMIT`** into Node memory to compute totals in JS.
   - **Fix:** Replace N+1 calls with a single batched SQL aggregate (`LEFT JOIN` / `WHERE appointment_id = ANY($1)`) and convert `listPatientSummaries` into a paginated SQL query with `LIMIT/OFFSET` + `COUNT(*) OVER()`.

---

## 2. Patient Identity Model Evaluation (No Redundant Duplication)

**Design Principle:** *Preserve the existing `patient_phone` mobile identity model for public bookings while solving family-member name collisions cleanly without breaking public booking quotas.*

### Current Behavior & Problem
- Today, patients have no separate table; `patient_phone` acts as the implicit patient key in `listPatientSummaries()` and `listAppointmentHistoryByPhone()`.
- However, `appointments` stores `patient_name`, `patient_age`, `patient_gender`, `patient_city`, `patient_state` redundantly on every visit, and `listPatientSummaries()` keeps only the *newest* appointment's demographics (`byPhone.set(a.patient_phone, ...)`). If a mother books for herself (`+91 98xxxxxx12`) and later for her son using the same mobile number, the mother's record disappears from the Staff Patients table!

### Recommended Non-Duplicating Evolution: `patient_profiles` Linked by `(normalized_phone, normalized_name)`
- Keep `appointments.patient_*` fields intact for point-in-time booking slips & backward compatibility with `/api/bookings` and `/slip/:code`.
- Add a lightweight **`patient_profiles`** table keyed by `(patient_phone, LOWER(TRIM(patient_name)))` (plus optional `id` like `pat-<hex>` as **Patient ID / Key**):
  - **Staff / Walk-In Lookup:** Typing a phone returns matching family profiles under that mobile number (`1. Lakshmi Devi (48y F)` vs `2. Karthikeya (11y M)` + `[+ New person on this mobile]`), eliminating duplicate creation while cleanly separating family members!
  - **Public Booking Compatibility:** `POST /api/bookings` keeps using `patient_phone` for `MAX_ACTIVE_BOOKINGS_PER_PHONE` spam quotas without forcing public patients to register accounts, and auto-links or resolves `patient_profile_id` inside the booking transaction.
  - **Medical Alerts Location:** Persistent safety flags (`medical_alerts`, `allergies`, `systemic_conditions` — Doctor-only) live cleanly on **`patient_profiles`** so allergies follow the patient across every future appointment instead of being re-typed per visit.

---

## 3. Field-by-Field Gap Analysis (`DB Field` vs `Calculated` vs `UI-Only`)

| Entity | Proposed Field / Column | Type (SQLite / PG) | Why Needed | Classification | Nullable / Default |
| --- | --- | --- | --- | --- | --- |
| `patient_profiles` (New) | `id` | `TEXT PRIMARY KEY` | Persistent Patient Key (`pat-...`) requested for Doctor & Staff profile drawers | **DB field** | Required |
| `patient_profiles` | `patient_phone`, `patient_name`, `normalized_name` | `TEXT` | Composite unique `(patient_phone, normalized_name)` prevents family overwrite & enables fast lookup | **DB field** | Required |
| `patient_profiles` | `latest_age`, `latest_gender`, `city`, `state` | `TEXT NULL` | Current demographics cached from latest edit/visit | **DB field** | Nullable |
| `patient_profiles` | `medical_alerts_json` | `TEXT NOT NULL DEFAULT '{}'` | Allergies, chronic illnesses, anticoagulants, pregnancy flag (Doctor-only read/write) | **DB field** | `'{}'` |
| `appointments` | `patient_profile_id` | `TEXT NULL REFERENCES patient_profiles(id)` | Ties visit history & longitudinal timeline reliably even if patient spells name slightly differently later | **DB field** | Nullable (backfilled via migration) |
| `appointments` | `booking_source` | `TEXT NOT NULL DEFAULT 'online'` | Distinguishes `'online'`, `'desk'`, `'staff_walkin'`, `'follow_up'` | **DB field** | `'online'` |
| `appointments` | `assigned_doctor_id` | `TEXT NULL REFERENCES portal_accounts(id)` | Supports doctor filtering, queue attribution & future multi-doctor scaling | **DB field** | `NULL` (resolved to default/clinic lead in UI) |
| `appointments` | `status` (expanded) | `TEXT CHECK (...)` | Expand `'confirmed','completed','cancelled'` -> add `'checked_in','in_consultation','no_show'` | **DB field** | `'confirmed'` |
| `appointments` | `checked_in_at` | `TEXT` / `TIMESTAMPTZ NULL` | Exact waiting-room arrival timestamp for FIFO queue & wait-time metric | **DB field** | `NULL` |
| `appointments` | `wait_minutes` | N/A | Live waiting duration (`NOW() - checked_in_at`) while `status = 'checked_in'` | **Calculated** | Computed in UI/API |
| `appointments` | `rescheduled_count` / `rescheduled_at` | `INTEGER DEFAULT 0` / `TIMESTAMPTZ NULL` | Quick glance whether booking was moved from prior slot | **DB field** (optional; full before/after stored in `appointment_audit_log`) | `0` / `NULL` |
| `appointments` | `payment_status` & `outstanding_balance` | N/A | Reception payment column (`Unbilled`, `Pending`, `Partially Paid`, `Paid`, `Refunded`) | **Calculated** | Batched SQL `LEFT JOIN` over `payments` |
| `appointments` | `visit_type` (`New` vs `Follow-up`) | N/A | Doctor queue badge distinguishing initial vs returning visits | **Calculated** | `booking_source === 'follow_up' \|\| priorCompletedVisits > 0` |
| `appointments` | `previous_visit_date`, `last_treatment` | N/A | Displayed in Doctor queue & Drawer without manual history lookup | **Calculated** | Indexed lateral/window query over prior completed visits |
| `appointments` | `quick_actions`, `selected_checkbox`, `column_prefs` | N/A | Table row actions, multi-select state, column visibility preferences | **UI-only** | Client state / non-PII UI pref |
| `clinical_records` | `consultation_status` | `TEXT NOT NULL DEFAULT 'completed'` | Enables `Save Draft` vs `Complete Consultation` (`'draft' \| 'completed'`) | **DB field** | Existing rows backfill `'completed'` |
| `clinical_records` | `diagnosis` | `TEXT NOT NULL DEFAULT ''` | Separates primary diagnosis from free-form clinical findings | **DB field** | `''` |
| `clinical_records` | `dental_chart_json` | `TEXT NOT NULL DEFAULT '{}'` | Structured FDI tooth notation conditions & tooth notes | **DB field** | `'{}'` |
| `clinical_records` | `treatment_progress_json` | `TEXT NOT NULL DEFAULT '[]'` | Multi-sitting procedure step status (`planned`, `in_progress`, `completed`, `deferred`) | **DB field** | `'[]'` |
| `clinical_records` | `prescription_json` | `TEXT NOT NULL DEFAULT '[]'` | Structured medication / post-care instructions rendered cleanly for printing | **DB field** | `'[]'` |
| `clinical_records` | `post_care_instructions` | `TEXT NOT NULL DEFAULT ''` | Patient-friendly recovery guidance (soft diet, warm saline rinses, etc.) | **DB field** | `''` |
| `clinical_records` | `completed_at` | `TEXT` / `TIMESTAMPTZ NULL` | Timestamp when consultation was finalized (`draft` -> `completed`) | **DB field** | `NULL` |
| `follow_ups` (New) | `id`, `appointment_id`, `patient_profile_id`, `recommended_date`, `recall_category`, `status`, `booked_appointment_id`, `created_by_account_id` | Relational table | Bridges Doctor recall guidance (`recommended`, `booked`, `completed`, `missed`, `cancelled`) to Staff Desk booking loop **without** exposing private clinical notes | **DB field** | Indexed by `(status, recommended_date)` |
| `follow_ups` | `followup_due_state` | N/A | Computed badge (`Due Today`, `Overdue Xd`, `Upcoming`, `Booked`) vs IST today | **Calculated** | Derived from `recommended_date` & `status` |
| `clinical_attachments` (New, Phase 3) | `id`, `clinical_record_id`, `appointment_id`, `storage_provider`, `storage_key`, `original_filename`, `mime_type`, `byte_size`, `attachment_kind`, `uploaded_by_account_id`, `created_at` | Relational metadata table | Tracks diagnostic radiographs (IOPA/OPG) & clinical photos stored in private encrypted object storage (zero raw files/BLOBs in SQLite/PG!) | **DB field** | Doctor-only access |
| `appointment_audit_log` (New) | `id`, `appointment_id`, `action`, `actor_account_id`, `actor_username`, `actor_role`, `reason`, `details_json`, `created_at` | Append-only audit table | Records `created`, `checked_in`, `rescheduled`, `edited`, `status_changed`, `reminded`, `deleted` (with actor accountability!) | **DB field** | `kdc_app` `SELECT, INSERT` only |

---

## 4. Constraints, Indexes & PostgreSQL/SQLite Parity Details

### Partial Unique Index Update (CRITICAL for Expanded Statuses!)
Currently, active slot uniqueness is enforced by:
- SQLite (`bookingsDb.ts:144-147`): `CREATE UNIQUE INDEX idx_appointments_active_slot ON appointments (visit_date, slot_start_minutes) WHERE status = 'confirmed'`
- PostgreSQL (`0001_initial_schema.sql:33-36`): `CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments (visit_date, slot_start_minutes) WHERE status = 'confirmed'`

**Required Update When Expanding Statuses:**
When a patient checks in (`checked_in`) or enters the chair (`in_consultation`), their slot MUST remain occupied so public online booking does not double-book that 30-minute window! Conversely, `'cancelled'` and `'no_show'` free/do not block future re-booking, and `'completed'` marks a finished slot (keep historical behavior or include `status IN ('confirmed', 'checked_in', 'in_consultation')`!).
- **Recommended Partial Unique Predicate:**
  `WHERE status IN ('confirmed', 'checked_in', 'in_consultation')`
  *(And verify `getBookedSlotMinutesForDate` / `countActiveFutureBookingsForPhone` use the exact same `status IN ('confirmed', 'checked_in', 'in_consultation')` filter across SQLite & PG!)*

### Recommended New Indexes (Both SQLite & PostgreSQL)
1. `idx_appointments_status_visit_slot`: `(status, visit_date, slot_start_minutes)` — speeds up queue views (`checked_in`, `no_show`), follow-ups/missed queries, and active slot filtering.
2. `idx_appointments_patient_profile_date`: `(patient_profile_id, visit_date DESC, slot_start_minutes DESC)` — powers instant longitudinal timeline queries without scanning 1,000 rows.
3. `idx_appointments_created_at`: `(created_at DESC)` — supports Booking Date sorting & export range filtering.
4. `idx_appointments_doctor_date`: `(assigned_doctor_id, visit_date, slot_start_minutes)` — fast doctor-scoped schedules.
5. `idx_follow_ups_status_date`: `(status, recommended_date)` — fast Staff "Follow-Ups Due" and Doctor recall lists.
6. `idx_appointment_audit_appt_created`: `(appointment_id, created_at DESC)` — instant per-appointment audit history in drawers.
7. PostgreSQL-only optional trigram search index (`pg_trgm` if enabled in Supabase, or standard functional `LOWER(patient_name)` / prefix index) when dataset grows beyond ~10,000 patients.

### `server/migration/` Utility & Checkpoint Parity
- Stage 6's 9-table dependency-ordered migration utility (`server/migration/`) validates schema parity (`pgSchemaVerify.ts`) and preserves exact table/column lists.
- Any Stage 8 schema additions (`0004_stage8_clinic_workspaces.sql` + corresponding `initSchema()`/`initPortalTables()` in SQLite) **must** update `server/pgSchemaVerify.ts` and `server/migration/tableDefinitions.ts` in the same PR so SQLite-to-PostgreSQL migrations remain 100% deterministic and idempotent.

---

## 5. Backward-Compatible & Reversible Migration Strategy

To deploy Stage 8 schema changes safely onto existing SQLite (`data/clinic-bookings.sqlite`) and Supabase PostgreSQL 18 instances with **zero data loss**:

1. **Additive-First SQLite + `0004_stage8_clinic_workspaces.sql` (Forward):**
   - `ALTER TABLE appointments` adding `patient_profile_id`, `booking_source DEFAULT 'online'`, `assigned_doctor_id`, `checked_in_at`, `rescheduled_count DEFAULT 0`, `last_reminded_at`.
   - Update `appointments_status_check` (in PG: `DROP CONSTRAINT ...; ADD CONSTRAINT ... CHECK (status IN ('confirmed','checked_in','in_consultation','completed','no_show','cancelled'))`; in SQLite: rebuild `appointments` inside an exclusive transaction only if a `CHECK(status IN ...)` table constraint blocks new statuses — *inspecting `bookingsDb.ts:104`, SQLite enforces `CHECK(status IN ('confirmed', 'completed', 'cancelled'))`, so SQLite requires standard `CREATE TABLE appointments_v2 ... INSERT INTO appointments_v2 SELECT ...` table swap inside a verified transaction with `PRAGMA foreign_keys = OFF`!*).
   - Recreate `idx_appointments_active_slot` with `WHERE status IN ('confirmed', 'checked_in', 'in_consultation')`.
   - Rebuild/alter `clinical_records` FK to `ON DELETE RESTRICT`, adding `consultation_status DEFAULT 'completed'`, `diagnosis DEFAULT ''`, `dental_chart_json DEFAULT '{}'`, `treatment_progress_json DEFAULT '[]'`, `prescription_json DEFAULT '[]'`, `post_care_instructions DEFAULT ''`, `completed_at`.
   - Create `patient_profiles`, `follow_ups`, `appointment_audit_log`, `clinical_attachments` with default-deny RLS (`anon`/`authenticated` zero grants) and minimal `kdc_app` privileges (`SELECT, INSERT` only on `appointment_audit_log`).
   - Run **idempotent backfill**:
     - Seed `patient_profiles` from distinct `(patient_phone, LOWER(TRIM(patient_name)))` ordered newest-first; update `appointments.patient_profile_id`.
     - Seed `follow_ups` (`status='recommended'`) for existing `clinical_records` where `follow_up_date IS NOT NULL`.
2. **Rollback Plan (`0004_stage8_clinic_workspaces_down.sql`):**
   - Because all existing columns in `appointments`, `clinical_records`, and `payments` remain untouched and additive columns are nullable/defaulted, rolling back application code to Stage 7.1 continues to function as long as no non-legacy statuses (`checked_in`, `in_consultation`, `no_show`) are left active (down-migration maps `checked_in`/`in_consultation` -> `'confirmed'` and `no_show` -> `'cancelled'` before restoring strict 3-value constraint).
   - Always capture a validated pre-migration PostgreSQL `pg_dump` and read-only SQLite `.backup` snapshot prior to running `0004`.
