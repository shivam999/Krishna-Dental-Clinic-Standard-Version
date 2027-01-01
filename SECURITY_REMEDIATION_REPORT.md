# SECURITY_REMEDIATION_REPORT.md — Krishna Dental Clinic

**Last Updated:** 2026-12-31 (Phase 0 Baseline)  
**Target Codebase:** `Krishna-Dental-Clinic-Export-20261229`

---

## 1. Existing Security Controls Verified

| Control | Current Implementation Status | Evidence |
| --- | --- | --- |
| **Password Hashing** | Per-account random 16-byte salt + `crypto.scryptSync` (64 bytes) | `server/portalDb.ts` |
| **Session Management** | `HttpOnly; SameSite=Lax` (`Secure` over HTTPS) + HMAC-SHA256 tokens + DB-backed session revocation (`desk_sessions`, `portal_sessions`) | `server.ts` |
| **SEC-M1 (Cookie CSRF)** | Rejects cookie-authenticated mutations lacking matching `Origin`/`Referer` or `Sec-Fetch-Site: same-origin`; blocks `cross-site` | `server.ts` (`hasCrossOriginCookieCsrfRisk`) |
| **SEC-M2 (Token Exposure)** | Desk & portal login JSON responses omit raw session `token` (cookie-only for browser UI; Bearer header still supported for API clients) | `server.ts`, `tests/deskAuth.test.ts`, `tests/portalPayments.test.ts` |
| **RBAC & Admin Separation** | Strict `staff` / `doctor` / `admin` server-side enforcement; `staff` defaults to `canRefundPayments: false`; `admin` manages accounts/permissions & reads audit logs without clinical write access | `server.ts:2356-2560`, `server/db/portalSeedConfig.ts`, `0006` |
| **SQL Injection & RLS** | Parameterized queries everywhere; named prepared statements blocked for Supavisor; `kdc_app` `NOBYPASSRLS`; default-deny RLS policies | `server/pgConnection.ts`, `supabase/migrations/0001–0006` |
| **Financial & Clinical Integrity** | Integer paise math, `idempotency_key`, PAN/CVV/PIN regex rejection, `DELETE /api/portal/payments/:id` blocked `403`, `ON DELETE RESTRICT` FKs, append-only `appointment_audit_log`, `clinical_record_audit_log`, `portal_account_audit_log` | `server/portalDb.ts`, `0004`, `0006` |
| **Rate Limiting & TLS** | Custom zero-dep Redis TLS sliding-window Lua (`TIME`), fail-closed `503 RATE_LIMIT_UNAVAILABLE`, multi-PEM X.509 CA validation | `server/rateLimiter.ts`, `server/pgConnection.ts` |
| **Headers, XSS & CSV** | Strict CSP (`frame-ancestors 'none'` in prod), `HSTS`, `nosniff`, `private, no-store` on portals/slips, `escapeHtml`, CSV formula neutralization | `server.ts`, `src/utils/csvExport.ts` |
| **Secrets & Dependencies** | `.env` excluded in `.gitignore`/`.dockerignore`; `npm audit` reports `0` vulnerabilities | `.gitignore`, `.dockerignore`, `docs/DEPENDENCY_AUDIT_REPORT.md` |

---

## 2. Phase 4 MFA Security Architecture & Operational Controls

1. **Encryption-Key Rotation Behavior:**
   - `server/totpMfa.ts` derives two independent 32-byte HKDF-SHA256 keys (`encKey` for AES-256-GCM TOTP secrets; `recoveryMacKey` for HMAC-SHA256 recovery code hashes) from `MFA_ENCRYPTION_KEY` (or `PORTAL_SESSION_SECRET` fallback).
   - **Rotation Warning:** Rotating `MFA_ENCRYPTION_KEY` directly without re-encrypting `totp_secret_enc` makes existing encrypted TOTP secrets unreadable and invalidates stored recovery-code HMACs. Planned key rotation must either re-encrypt active rows offline under the new key or force `mfa_reset` + re-enrollment.
2. **Recovery-Code Invalidation During MFA Reset:**
   - Both self-disable (`/api/portal/mfa/disable`) and admin reset (`/api/portal/admin/accounts/:id/mfa/reset`) call `disablePortalAccountMfa()`, atomically setting `totp_enabled = false`, `totp_secret_enc = NULL`, `totp_last_step = -1`, `mfa_recovery_hashes_json = '[]'`, and `mfa_pending_secret_enc = NULL`, so **all prior recovery codes are permanently invalidated**.
3. **MFA Reset Authorization & Audit Logging:**
   - Only authenticated `admin` accounts may call `POST /api/portal/admin/accounts/:id/mfa/reset`, and targets are restricted to non-`admin`, non-self managed `staff`/`doctor` accounts.
   - Reset executes inside a transaction that revokes all active sessions for the target account (`revokeAllPortalSessionsForAccount`) and appends an immutable `mfa_reset` row to `portal_account_audit_log`.
4. **Staff / Doctor MFA Enrollment Policy:**
   - Staff and doctor accounts use opt-in self-service enrollment (`/api/portal/mfa/setup` -> `/api/portal/mfa/confirm`) once signed in; once enabled, the two-step `kdc_portal_mfa_challenge` cookie flow is strictly enforced on every login.
5. **Mandatory MFA Enforcement for Privileged Accounts (`admin`):**
   - `admin` accounts have full self-service TOTP enrollment/disable UI in `AdminDashboardPage.tsx`. Because bootstrap admin credentials come from environment variables without interactive first-login onboarding, MFA starts disabled on fresh bootstrap and **must be enrolled immediately after first production admin sign-in** (future policy flag `ADMIN_MFA_REQUIRED=true` can block un-enrolled admin actions after initial setup).

---

## 3. Phase 5 Email Security & Remaining Items

1. **Patient Confirmation & Cancellation Emails — Implemented (Synthetic/Test Verified):**
   - `server/emailNotifications.ts` wired into `POST /api/appointments` (booking confirmation) and `POST /slip/:code/cancel` (cancellation only when transitioning `confirmed -> cancelled`).
   - `.local` sender fallback removed in `IS_PRODUCTION`; `validateProductionEmailConfig` fails startup if `RESEND_API_KEY` is set without a valid non-`.local` `CLINIC_NOTIFY_FROM_EMAIL`.
   - `Idempotency-Key` headers + in-memory dedup registry prevent duplicate sends across retries (`5xx`/`429`/network retried, `4xx` not retried).
   - Email bodies exclude clinical notes, treatment reasons, demographics, and `/slip/:code/cancel` direct cancel URLs.
2. **Private GitHub Remote & Branch Protection — Deferred by Owner.**
3. **Sentry PII Scrubbing — Pending Phase 8 Approval.**
4. **Isolated PostgreSQL `0006` & `0007` Security Audit — Pending Phase 6 Approval.**
