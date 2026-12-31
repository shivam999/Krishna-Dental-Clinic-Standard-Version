# STARTUP_TOOLKIT_IMPLEMENTATION_ROADMAP.md — 10-Phase Execution Plan

> **Audit Date:** 2026-12-27  
> **Gate Status:** **STOPPED — AWAITING EXPLICIT USER APPROVAL.**  
> Zero application source files, schemas, packages, databases, Git state, or external services have been modified during this audit. Each phase below executes **only after written approval** and must pass its verification gate before advancing.

---

## Mandatory Cross-Phase Verification Gate

After every approved implementation phase:
1. `npm run lint` (`tsc --noEmit`) passes (exit `0`).
2. Safe isolated tests pass (`KDC_FORBID_DEFAULT_SQLITE_PATH='true' npx tsx --test --test-concurrency=1 tests/*.test.ts`).
3. Live PostgreSQL integration tests run against an isolated test DB (never local `:5432` or production data).
4. `npm run build` succeeds cleanly.
5. `data/clinic-bookings.sqlite` remains untouched/verified.
6. Manual browser verification on desktop + mobile across **Light Clinical Teal** (default) and **Dark Obsidian** themes when UI changes occur.

---

## Phase-by-Phase Roadmap

### Phase 1: Repository Baseline & Architecture Audit ✅ *(COMPLETE — Read-Only)*
- **Status:** Finished 2026-12-27.
- **Deliverables:** All 5 `STARTUP_TOOLKIT_*.md` reports created; `tsc --noEmit` + `85/95` automated tests passed (`10` live-PG skipped); SQLite SHA-256 unchanged.
- **Next Gate:** User reviews and approves Phases 2–10 priorities (especially hosting region: Singapore Render vs Bangalore DigitalOcean, domain `.in`/`.com`, and whether online payments or patient login are needed).

---

### Phase 2: Repository Hygiene, Private GitHub & Security Hardening Prep
- **Scope (no behavior rewrite):**
  - Move/archive root backup ZIPs and `client-delivery-*` folders outside the repo working tree (with user confirmation).
  - Verify `.gitignore` & `.dockerignore` exclude `.env*`, `data/`, `*.sqlite*`, `.aistudio/`, and backup folders.
  - Initialize **private GitHub repository**, enable Push Protection / Secret Scanning, and add `.github/workflows/ci.yml` (`npm ci`, `tsc --noEmit`, isolated `tsx --test`, `npm audit --omit=dev --audit-level=high`, `vite build`).
  - Address `SEC-M1` (stricter cookie CSRF header check on production mutation routes) and `SEC-M2` (stop emitting raw session `token` in browser login JSON responses, updating tests cleanly).
  - Restrict `VITE_GOOGLE_MAPS_API_KEY` by HTTP referrer & quota caps in Google Cloud Console (manual owner step).
- **Exit Gate:** CI green on `main`, zero secrets committed, `SEC-M1` & `SEC-M2` tests passing.
- **Rollback:** Revert single PR commit; local backups preserved.

---

### Phase 3: Authentication, Admin Role & Audit Logging Hardening
- **Decision:** **Keep existing native `scrypt` + HMAC/DB-session RBAC** (skip Clerk).
- **Scope:**
  - Additive SQLite upgrade + PostgreSQL migration `0006_admin_audit_and_mfa.sql`:
    - Expand `portal_accounts.role CHECK` to `('staff', 'doctor', 'admin')`.
    - Add append-only `appointment_audit_log` & `clinical_record_audit_log` tables (`kdc_app` `SELECT, INSERT` only — no `UPDATE`/`DELETE`).
    - Default `staff` permission `canRefundPayments: false` (require `admin`/explicit grant for refunds — fixes `SEC-H3`).
  - Gate/replace hard `DELETE /api/desk/appointments/:id` with audited cancellation (fixes `SEC-H2`).
  - Optional: add TOTP MFA (`RFC 6238`) + recovery codes + multi-user staff management UI under `/admin` (`SEC-M4`).
- **Exit Gate:** Full RBAC isolation tests (`staff` cannot refund/edit clinical notes; `doctor` clinical edits create revision logs; `admin` manages users & views audit logs), migration idempotency verified on isolated PG18.
- **Rollback:** Additive columns/tables remain backward-compatible; restore previous app build if needed without dropping audit tables.

---

### Phase 4: Transactional Email & Patient Notifications (Resend)
- **Scope:**
  - Configure verified clinic domain DNS records (`SPF`, `DKIM`, `DMARC`) in Cloudflare for Resend.
  - Remove unroutable `'appointments@krishnadentalclinic.local'` fallback in production (`SEC-M3`).
  - Extend `POST /api/appointments` and `/slip/:code/cancel` to send **optional confirmation/cancellation emails** to `stored.patientEmail` when provided (**zero clinical notes** in email body — date/time/clinic address/slip link only).
  - Add clean HTML + plain-text email templates matching clinic branding (`Dr. Saravan Kumar Vemula, BDS`), plus retry/timeout logging with redacted recipient PII.
- **Exit Gate:** Verified email delivery in staging sandbox to clinic desk + test patient email; booking still succeeds `201` if Resend is unreachable or unconfigured.
- **Rollback:** Disable via env flag (`RESEND_API_KEY` unset) — `wa.me` manual links continue working seamlessly.

---

### Phase 5: Managed Infrastructure, Domain & Production Cutover
- **Target Stack (Recommended Scenario B — ~₹3,708/mo India est.):**
  - Domain: Namecheap `.in` (`$11.98/yr` renewal) or Cloudflare Registrar `.com` (`$11.17/yr`).
  - Edge: **Cloudflare Free** (DNS, Universal SSL **Full Strict**, CDN static caching, bypass cache on `/api/*`, `/slip/*`, `/desk*`, `/staff*`, `/doctor*`, `/portals*`, explicit `TRUST_PROXY`).
  - App Host: **Render Starter (Singapore, $7/mo)** *or* **DigitalOcean Basic Droplet (Bangalore, $6–$12/mo)** running Node `>=22.13`.
  - Database: **Supabase Pro (`ap-south-1`, Mumbai, $25/mo)** — apply `0001`–`0006` migrations, keep `kdc_app` `NOBYPASSRLS`, pin `SUPABASE_DB_CA_CERT`, disable unused public table access.
  - Redis: **Upstash Redis Free (`ap-south-1`, Mumbai, $0/mo)** — `rediss://`, `REDIS_KEY_PREFIX`, `RATE_LIMIT_FAIL_CLOSED=true`.
- **Zero-Downtime Migration Drill:**
  1. Rehearse `validateSqliteSource.ts` → `migrateSqliteToPostgres.ts` → 12-point `reconcileDatabases.ts` against staging Supabase DB.
  2. Run all 10 skipped live-PG tests against staging/test DB.
  3. Rehearse full `pg_dump` backup + restore into clean temporary DB.
  4. Schedule short maintenance window for final delta sync + DNS cutover (`PUBLIC_APP_URL` set BEFORE `npm run build` so `assertBuiltHtmlMatchesRuntimeUrl` passes).
  5. Keep read-only snapshot of SQLite backup off-host for 30 days.
- **Exit Gate:** `/healthz` green, booking + slip + PDF + cancel + staff + doctor + Redis fail-closed `503` recovery all verified over HTTPS behind Cloudflare.
- **Rollback:** Repoint Cloudflare DNS/app host back to previous SQLite-backed service (before new writes diverge) or restore verified `pg_dump`.

---

### Phase 6: Online Payments *(OPTIONAL — Defer Unless Clinic Approves)*
- **Decision:** **Skip Stripe India** (invite-only for new merchants). Adopt **Razorpay** only if Dr. Saravan Kumar Vemula requests online advance booking deposits.
- **Scope (if approved):**
  - Razorpay order creation + hosted checkout (`UPI`, cards, netbanking) + server-side HMAC webhook signature verification + idempotent insert into existing `payments` ledger + refund sync + CSP allowlist update.
- **Exit Gate:** Sandbox payment, webhook replay idempotency, partial/full refund, and signature-tamper rejection all pass automated tests.
- **Rollback:** Feature flag disables online checkout; in-clinic Cash/UPI/Card recording stays fully intact.

---

### Phase 7: Monitoring, Privacy-Safe Analytics & DPDP Notice
- **Scope:**
  - Integrate **Sentry Developer (Free)** (`@sentry/node` + `@sentry/react`) with:
    - `sendDefaultPii: false`, zero replay on portals/forms.
    - Tested `beforeSend` / `beforeBreadcrumb` scrubber stripping `patientName`, `patientPhone`, `patientEmail`, `chiefComplaint`, `clinicalNotes`, `/slip/:code`, `Authorization`, and cookies.
    - Narrow CSP `connect-src` update + 1 free `/healthz` uptime monitor.
  - Add **Cloudflare Web Analytics** (free, cookieless) *instead of* PostHog initially; only add PostHog later if custom public booking-funnel events are requested (never on portals!).
  - Add standalone DPDP Act 2023 plain-language privacy notice + link on booking form (`SEC-L3`) and document breach-response runbook (72-hour notification workflow).
- **Exit Gate:** Synthetic error triggers Sentry alert with **zero PII fields** verified in payload test; CSP blocks unauthorized origins cleanly.
- **Rollback:** Remove DSN env var cleanly to disable telemetry with zero app disruption.

---

### Phase 8: Clinical Workflow Enhancements & Performance Optimization
- **Scope (prioritize with clinic staff/doctor):**
  - **Receptionist:** Add check-in/waiting-queue status (`checked_in`, `in_consultation`, `no_show`), server-side pagination + search on `/api/portal/appointments`, deduplicate redundant mount API calls in `StaffDashboardPage.tsx` & `DoctorDashboardPage.tsx`, and add printable receipt PDF + daily cash-drawer closing summary.
  - **Doctor:** Additive migrations for `patient_medical_profiles` (allergies, conditions, meds), `prescriptions` + `prescription_items` (printable Rx PDF), structured `follow_ups` table, and optional private X-ray/OPG object storage (Supabase Storage signed URLs + upload validation).
  - **Performance:** Code-split heavy portal routes (`React.lazy`), audit bundle size via Vite build report, verify Lighthouse/CWV on mobile 390px.
- **Exit Gate:** Full workflow regression pass + Lighthouse mobile/desktop review + zero horizontal overflow across Light & Dark themes.

---

### Phase 9: Pre-Launch Production Testing & Go-Live Checklist
- **Mandatory Full Verification:**
  - `npm run lint`, full `tsx --test` suite (including live PG18 tests), `npm run build`.
  - End-to-end Playwright / browser verification across:
    - Patient booking (with & without email), slot conflict `409`, slip view/PDF download, cancel frees slot.
    - Staff login, walk-in booking, payment collection, duplicate `409`, partial refund (enforced by RBAC), CSV export.
    - Doctor login, clinical note save & revision log, read-only payment view (`DOCTOR_PAYMENT_WRITE_ENABLED=false`).
    - Cross-role `403` isolation, mobile `390px` + tablet `768px` + desktop `1440px`, Light Clinical Teal + Dark Obsidian.
  - Verify SSL Full (Strict), HSTS, CSP headers, `robots` `noindex` on `/desk`, `/staff`, `/doctor`, `/portals`, and verified `pg_dump` restore.
- **Exit Gate:** Zero Critical/High defects; clinic owner signs off go-live checklist.

---

### Phase 10: Documentation, Training & Handover
- **Scope:**
  - Update `docs/PRODUCTION_DEPLOYMENT_RUNBOOK.md` with exact live Render/DO + Supabase Mumbai + Upstash + Cloudflare + Resend + Sentry recovery steps.
  - Produce 1-page receptionist & doctor quick-reference sheets (no credentials inside repo).
  - Confirm secret rotation calendar (90–180 days), backup restore drill schedule, and domain/billing auto-renew alerts.
- **Exit Gate:** Owner confirms access to GitHub, registrar, Cloudflare, host, Supabase, Upstash, Resend, and Sentry under clinic-owned accounts with 2FA enabled.
