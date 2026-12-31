# STARTUP_TOOLKIT_SECURITY_AUDIT.md — Krishna Dental Clinic

> **Audit Date:** 2026-12-27  
> **Mode:** Strict Read-Only Security Review (zero edits, zero live probing, zero local `:5432` access)  
> **Method:** Static inspection of `server.ts`, `server/*.ts`, `supabase/migrations/0001–0005`, `src/utils/*`, `src/components/ClinicDirectionsMap.tsx`, `.env.example`, `.gitignore`, `.dockerignore`, and execution of 95 automated tests (`85` pass, `0` fail, `10` live-PG skipped).

---

## 1. Executive Security Summary

| Severity | Count | Summary |
| --- | :---: | --- |
| **Critical** | **0** | No active RCE, SQL injection, auth bypass, hardcoded secret, or exposed patient PII in `localStorage` found. |
| **High** | **3** | Missing Git/CI & unverified off-host backup/restore (`SEC-H1`); Legacy `/desk` `DELETE` lacks audit log & RBAC separation (`SEC-H2`); Staff default role grants `canRefundPayments: true` without dual-approval or `admin` separation (`SEC-H3`). |
| **Medium** | **5** | Cookie CSRF guard allows missing `Origin`+`Referer`+`Sec-Fetch-Site` (`SEC-M1`); Login JSON responses still emit raw session `token` alongside `HttpOnly` cookie (`SEC-M2`); Resend sender defaults to `.local` & patient email confirmation unimplemented (`SEC-M3`); No MFA/TOTP or account lockout across distributed accounts (`SEC-M4`); Clinical note overwrites lack immutable revision audit log (`SEC-M5`). |
| **Low** | **4** | No automated `npm audit` / Dependabot / ESLint (`SEC-L1`); Root workspace contains delivery ZIP backups (`SEC-L2`); No DPDP Act 2023 standalone privacy notice / breach runbook (`SEC-L3`); Future third-party SDKs (Sentry/PostHog/Razorpay) require CSP & PII-scrubbing guardrails (`SEC-L4`). |
| **Informational** | **3** | Verified strong controls: SQL injection / parameterized queries, RLS + `kdc_app` `NOBYPASSRLS`, CSV neutralization, paise math, PAN/CVV rejection, redacted logging, fail-closed Redis Lua limiter, and strict TLS CA pinning. |

---

## 2. Findings With Concrete Evidence

### HIGH Findings

#### `SEC-H1` — No Source Control, Secret Scanning, Automated CI, or Off-Host Encrypted Backup Verification
- **Severity:** **High** (Operational Security & Recovery)
- **Evidence:** `Test-Path '.git'` returned `False`; `Test-Path '.github'` returned `False`. Active local DB `data/clinic-bookings.sqlite` (SHA-256 `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`) has no automated off-host encrypted backup/restore schedule verified in the repository.
- **Risk:** Accidental secret exposure, unrecoverable data loss on disk failure, and inability to audit or roll back production changes.
- **Remediation:** Clean root archives → verify `.gitignore` → initialize **private GitHub repo** with Push Protection/Secret Scanning → add CI workflow (`tsc --noEmit`, isolated `tsx --test`, `vite build`) → move production DB to **Supabase Pro (Mumbai)** + schedule weekly encrypted off-host `pg_dump` with quarterly restore drills.

#### `SEC-H2` — Legacy `/desk` `DELETE /api/desk/appointments/:id` Permits Unaudited Deletion
- **Severity:** **High** (Auditability & Authorization Boundary)
- **Evidence:** `server.ts:2084-2111` allows any holder of the shared `CLINIC_DESK_PASSCODE` to delete appointments lacking linked `payments`/`clinical_records` rows, with **no `appointment_audit_log` entry** and **no named staff actor attribution** (unlike `/api/portal/*` sessions).
- **Mitigation Already Present:** Linked payment/clinical records return `409 Conflict` (`ON DELETE RESTRICT`, migration `0004`).
- **Risk:** Shared passcode makes receptionist actions non-attributable; accidental or malicious deletion of unpaid confirmed appointments destroys booking history.
- **Remediation:** Add `appointment_audit_log` recording actor/timestamp/before-after JSON; require soft cancellation (`status = 'cancelled'`) instead of hard delete in production; plan deprecation of legacy `/desk` once `/staff/dashboard` is adopted exclusively.

#### `SEC-H3` — Over-Privileged Default Staff Permissions & Missing `admin` Separation
- **Severity:** **High** (RBAC / Least Privilege)
- **Evidence:** `server/db/portalSeedConfig.ts:14-21` grants `staff` `canRecordPayments: true`, `canEditPayments: true`, AND **`canRefundPayments: true`** by default. `portal_accounts` `CHECK (role IN ('staff', 'doctor'))` (`server/portalDb.ts:176`, `0003`) provides no `'admin'` role to oversee refunds, user lifecycle, or audit logs.
- **Risk:** A single compromised front-desk credential can both collect and refund cash/UPI/card entries without independent supervisor approval (even though `payment_audit_log` records the event).
- **Remediation:** Introduce `'admin'` role in migration `0006+`, default front-desk `canRefundPayments: false` (require admin/doctor approval for refunds above threshold or all refunds), and allow per-account permissions management.

---

### MEDIUM Findings

#### `SEC-M1` — Cookie CSRF Defense Relies on `SameSite=Lax` When `Origin`/`Referer`/`Sec-Fetch-Site` Are All Absent
- **Severity:** **Medium** (Defense-in-Depth CSRF)
- **Evidence:** `server.ts:593-608` (`hasCrossOriginCookieCsrfRisk`): returns `true` if `Sec-Fetch-Site === 'cross-site'`, and checks `isSameOriginPost(req)` if `Origin` or `Referer` is present—but returns **`false` (allows)** when all three headers are omitted on cookie-authenticated mutations (`POST`/`PATCH`/`PUT`/`DELETE`).
- **Mitigating Factor:** Cookies set `SameSite=Lax; HttpOnly` (and `Secure` over HTTPS), blocking cross-site cookie attachment on modern browsers for non-navigation POST/PATCH/DELETE.
- **Remediation:** For API mutations authenticated via cookie, require either `Origin` matching `PUBLIC_APP_URL` or `Sec-Fetch-Site: same-origin` (or a double-submit CSRF token) in production, while keeping Bearer/API tests explicitly handled.

#### `SEC-M2` — Raw Session Token Returned in JSON Response Body Alongside `HttpOnly` Cookie
- **Severity:** **Medium** (Token Exposure Surface)
- **Evidence:** `server.ts:2001-2006` (`/api/desk/login`) and `server.ts:2295-2302` (`/api/portal/*/login`) both set an `HttpOnly` cookie **and** return `{ token: session.token, expiresAt }` in JSON.
- **Mitigating Factor:** Current frontend (`src/utils/portalApi.ts` and `src/utils/bookingsApi.ts` passing `null` token) uses cookies only and stores zero tokens in `localStorage`/`sessionStorage`.
- **Remediation:** Stop returning `token` in JSON body for browser logins (or gate behind an explicit non-browser API header) so future UI edits cannot accidentally persist bearer tokens in JS-accessible storage. Update corresponding unit tests if removing JSON `token`.

#### `SEC-M3` — Resend Email Fallback Uses Unroutable `.local` Domain & Omits Patient Confirmation
- **Severity:** **Medium** (Operational Reliability & Notification Gap)
- **Evidence:** `server.ts:1032`: `process.env.CLINIC_NOTIFY_FROM_EMAIL?.trim() || 'appointments@krishnadentalclinic.local'`. Resend rejects unverified `.local` domains in production. Also `server.ts:1833` only notifies `CLINIC_NOTIFY_EMAIL`, never `stored.patientEmail`.
- **Remediation:** Fail fast (or warn + disable cleanly) in `NODE_ENV=production` when `RESEND_API_KEY` is set without a verified `CLINIC_NOTIFY_FROM_EMAIL` domain; add optional patient confirmation email containing date/time/slip link only (zero clinical data).

#### `SEC-M4` — Missing MFA / TOTP for Staff & Doctor Accounts and Shared Env-Account Model
- **Severity:** **Medium** (Authentication Strength)
- **Evidence:** `server/db/portalSeedConfig.ts:7` defines single env-managed accounts `acct-env-staff` and `acct-env-doctor` with username + password only (no TOTP/MFA, no password rotation audit, no per-user disablement without env change + restart).
- **Mitigating Factor:** Strong `scrypt` per-account hashing (`portalDb.ts:146-150`) and fail-closed rate limiting (`DESK_AUTH_MAX_ATTEMPTS`) protect online brute-forcing.
- **Remediation:** Add TOTP MFA (`RFC 6238`) + recovery codes + DB-managed multi-user accounts (no need to pay for Clerk Enterprise just to get MFA).

#### `SEC-M5` — Clinical Notes Overwrite In Place Without Revision History Table
- **Severity:** **Medium** (Clinical Integrity & Medico-Legal Audit)
- **Evidence:** `server.ts:2510-2548` (`PUT /api/portal/doctor/clinical-records/:appointmentId`) updates the single `clinical_records` row (`UNIQUE(appointment_id)`). Prior note contents are overwritten with no `clinical_record_audit_log`.
- **Remediation:** Add append-only `clinical_record_audit_log` (recording `previous_snapshot`, `new_snapshot`, `actor_id`, `updated_at`, `reason`) inside the same DB transaction on every clinical update.

---

### LOW Findings

#### `SEC-L1` — Missing ESLint, Security Linting, and Automated Dependency Scanning
- **Severity:** **Low**
- **Evidence:** `package.json` lacks ESLint, `eslint-plugin-security`, or CI `npm audit` gates.
- **Remediation:** Add GitHub Actions `npm audit --omit=dev --audit-level=high`, Dependabot alerts, and optional ESLint setup in a post-approval phase.

#### `SEC-L2` — Root Workspace Backup Archives Increase Accidental Data/Source Leakage Risk
- **Severity:** **Low**
- **Evidence:** Workspace root contains `client-delivery-20261211-*`, `FINAL-CLIENT-DELIVERY-20261211-142654`, `krishna-dental-clinic-clean.zip` (6.8 MB), `krishna-dental-clinic-updated-clean.zip` (8.55 MB), and `dental-3d-particles-4k.png` (5.39 MB).
- **Remediation:** Move archival ZIPs outside the Git working tree (or confirm `.gitignore` blocks them completely) before `git init`.

#### `SEC-L3` — DPDP Act 2023 Consent Notice & Incident Runbook Not Yet Formalized
- **Severity:** **Low** (Rising to High by mid-2027 enforcement)
- **Evidence:** Booking form collects patient name, age, gender, phone, optional email, city/state, and visit reason without a linked standalone DPDP privacy notice/consent acknowledgment, retention disclosure, or 72-hour breach-notification runbook.
- **Remediation:** Add concise plain-language privacy notice link on booking/portal forms (no bundled marketing consent) and document Data Processor agreements (Supabase, Upstash, Resend, Sentry) + breach response steps.

#### `SEC-L4` — Strict CSP Needs Planned Allowlist & PII Redaction Before Adding Sentry / PostHog / Razorpay
- **Severity:** **Low** (Future Integration Guardrail)
- **Evidence:** `server.ts:428-451` (`buildSecurityCspHeader()`) restricts `script-src`, `connect-src`, and `frame-src` to `'self'`, Google Maps, and Google Fonts only.
- **Risk:** Adding Sentry/PostHog carelessly can weaken CSP or leak patient phone/notes/slip URLs.
- **Remediation:** Update CSP narrowly per approved vendor, disable session replay on portals/forms permanently, and enforce automated unit tests verifying `beforeSend` strips PII.

---

### INFORMATIONAL (Verified Strong Security Controls)

1. **All 16 Domain Checklist Status:**
   - **SQL Injection Protection:** **Strong** — parameterized queries throughout SQLite (`node:sqlite`) and PostgreSQL (`pg` `$1..$n` wrappers; named prepared statements blocked for Supavisor safety).
   - **XSS & CSV Injection:** **Strong** — React auto-escaping, HTML `escapeHtml()` in `/slip/:code` SSR (`server.ts:421-427`), and `sanitizeCsvCellValue()` in `src/utils/csvExport.ts`.
   - **Rate Limiting:** **Strong** — `RespRedisClient` TLS sliding-window Lua (`server/rateLimiter.ts`), fail-closed `503 RATE_LIMIT_UNAVAILABLE` in production, Redis ACL startup probe.
   - **Input Validation & Payment Safety:** **Strong** — paise integer math, strict ISO date/slot checks, `idempotency_key`, 10s duplicate guard, PAN/CVV/PIN regex rejection, and `DELETE /api/portal/payments/:id` hard-blocked `403`.
   - **Database Least Privilege & RLS:** **Strong** — `kdc_app` `NOBYPASSRLS`, default-deny RLS policies, `ON DELETE RESTRICT` protecting `payments` and `clinical_records`, custom X.509 multi-PEM CA validation (`rejectUnauthorized: true`).
   - **Security Headers & CORS:** **Strong** — strict CSP (`frame-ancestors 'none'` in prod), `X-Frame-Options: DENY`, `HSTS` (1 yr + subdomains), `Referrer-Policy: strict-origin-when-cross-origin`, `nosniff`, `private, no-store` on all portal/slip responses, **no permissive wildcard CORS**.
   - **Environment / Secret Hygiene:** **Strong** — `.env` absent in root, `.env.*` excluded in `.gitignore` and `.dockerignore`, redacted error/startup logging (`server/securityLogging.ts`), zero booking PII in `localStorage`, `VITE_GOOGLE_MAPS_API_KEY` only exposed client-side (restrict by HTTP referrer in GCP Console).
   - **File Upload Security:** **N/A today** — no file upload endpoint exists yet. When X-rays/OPGs are added later, enforce magic-byte MIME validation, size caps, randomized keys, private bucket + short-lived signed URLs, and virus scanning.
   - **Graceful Shutdown & WAL Hygiene:** **Strong** — `SIGTERM`/`SIGINT` bounded 9.5s drain + SQLite `wal_checkpoint(TRUNCATE)`.

2. **Verified Untouched Workspace DB:**
   - Pre-audit & post-audit SHA-256 of `data/clinic-bookings.sqlite`: `BEFB7194C18D6F265BD3C90FA2C53222F8BE4457003F6F6FFA9C93EFA006811A`.

3. **Security Test Coverage Verified:**
   - Automated tests in `deskAuth.test.ts`, `securityLogging.test.ts`, `securityRemediation.test.ts`, `portalPayments.test.ts`, `stage7Remediation.test.ts`, and `stage8Phase0.test.ts` all passed (`85/85` runnable tests passed).
