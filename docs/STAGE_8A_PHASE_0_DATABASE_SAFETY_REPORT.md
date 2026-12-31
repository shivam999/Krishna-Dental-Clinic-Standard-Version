# Stage 8A Phase 0 — Database Safety Report

**Project:** Krishna Dental Clinic  
**Stage:** Stage 8A — Phase 0 Critical Remediation  
**Date:** 2026-12-14  

---

## 1. Host & Workspace Database Isolation Attestation

| Target Asset | Isolation Guarantee & Observed Verification |
| :--- | :--- |
| **Workspace SQLite (`data/clinic-bookings.sqlite`)** | Untouched by Stage 8A Phase 0 test suites (all SQLite tests run exclusively in `os.tmpdir()` isolated directories via `BOOKINGS_DB_PATH`). Verified `data/clinic-bookings.sqlite` SHA-256 checksum remained `0BE1F1DE6518746291AA985841B294E0B7BBD35E1AC660AC3E49E95BC05A8255` before and after final verification runs, with `0`-byte WAL (`clinic-bookings.sqlite-wal`). |
| **Windows PostgreSQL Service (port `5432`)** | Never targeted, queried, altered, or restarted (`Get-Service postgresql-x64-18` checked status only: `Running`). Zero test or migration connection strings referenced port `5432`. |
| **Scratch PostgreSQL 18.4 Cluster (`127.0.0.1:55433`)** | Created exclusively in `%TEMP%` with loopback-only binding (`listen_addresses = '127.0.0.1'`), `scram-sha-256` authentication, ephemeral TLS CA/SAN certificates, `kdc_app` (`NOSUPERUSER`, `NOBYPASSRLS`) role grants verified via `pgSchemaVerify.ts`, tested across `0001`–`0004`, and completely stopped and deleted after test completion (`Test-NetConnection 127.0.0.1 -Port 55433` confirmed `False`). |
| **Staging / Production Environments** | Zero connections attempted; no staging or production credentials modified or exposed. |

---

## 2. Schema Migration Safety (`0004_phase0_clinical_retention_fk.sql` & SQLite Rebuild)

### PostgreSQL (`supabase/migrations/0004_phase0_clinical_retention_fk.sql`)
1. **Transactional Boundary:** Wrapped in `BEGIN; ... COMMIT;`.
2. **Pre-flight Orphan Check:** Fails fast if any `public.clinical_records` row lacks a parent `public.appointments` row before modifying the foreign key.
3. **Zero Data Loss:** Only updates the foreign-key delete rule (`ON DELETE CASCADE` -> `ON DELETE RESTRICT`) while keeping all clinical notes, timestamps, and appointment rows intact.
4. **Dynamic Constraint Lookup:** Drops any pre-existing FK on `public.clinical_records(appointment_id)` regardless of constraint name before adding `clinical_records_appointment_id_fkey`.
5. **Idempotency & Privilege Preservation:** Verified idempotent by executing `0004` twice sequentially during live PG18 verification; preserves `ENABLE ROW LEVEL SECURITY`, default-deny RLS policies, and `GRANT SELECT, INSERT, UPDATE ON public.clinical_records TO kdc_app` (no `DELETE` grant added to `kdc_app`).

### SQLite (`server/portalDb.ts` & `server/db/sqlite/SqliteDatabaseRuntime.ts`)
1. **Legacy Table Detection:** `ensureClinicalRecordsFkRestrict(db)` inspects `PRAGMA foreign_key_list('clinical_records')`; when already `RESTRICT`, it is a no-op.
2. **Safe Atomic Rebuild:** When an older SQLite file has `ON DELETE CASCADE`, verifies zero active transaction, confirms zero orphaned rows, disables FK checks briefly (`PRAGMA foreign_keys = OFF`), copies all columns and indexes atomically (`BEGIN IMMEDIATE ... COMMIT`), validates referential integrity (`PRAGMA foreign_key_check('clinical_records')`), and restores `PRAGMA foreign_keys = ON` inside `finally`.
3. **Startup Sequence Safety:** `SqliteDatabaseRuntime.init()` executes `initPortalTables(...)` before `purgeExpiredRecords()`, ensuring legacy `clinical_records` tables are upgraded and protected prior to initial retention cleanup.

---

## 3. Clinical & Payment Data Retention Guarantees

- **Retention Protection Symmetry:** Both SQLite (`purgeExpiredRecords`) and PostgreSQL (`PostgresDatabaseRuntime.purgeExpiredRecords`) exclude expired appointments linked to either `payments` or `clinical_records` (including clinical notes and `follow_up_date`), while continuing to purge non-clinical, unpaid appointments past the retention window when `RETENTION_ENABLED !== 'false'`.
- **Appointment Deletion Guard:** Deleting an unpaid appointment with a linked `clinical_records` entry raises `AppointmentInUseError` (mapped from SQLite FK constraint errors and PostgreSQL SQLSTATE `23001`/`23503`), returning HTTP `409 Conflict` cleanly on `DELETE /api/desk/appointments/:id` instead of cascading away clinical records.
- **Zero Clinical/PII Leakage:** Batched billing snapshots (`getAppointmentBillingSnapshots`) maintain strict `O(1)` chunked aggregation without row multiplication and preserve Staff vs. Doctor RBAC separation on `GET /api/portal/appointments`.
