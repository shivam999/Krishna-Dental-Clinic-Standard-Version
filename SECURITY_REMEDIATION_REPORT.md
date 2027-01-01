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

## 2. Outstanding Security Items (Approved Scope)

1. **TOTP MFA (`RFC 6238`) — Implemented Locally (PG `0007` Pending Live Validation):**
   - `server/totpMfa.ts`: RFC 6238 TOTP (`30s` step, `±1` step clock drift, constant-time compare, replay rejection via `totp_last_step`).
   - Secrets encrypted at rest via AES-256-GCM (`MFA_ENCRYPTION_KEY` / HKDF from `PORTAL_SESSION_SECRET`); 8 single-use recovery codes stored strictly as HMAC-SHA256 hashes.
   - `kdc_portal_mfa_challenge` `HttpOnly; SameSite=Lax` (`Path=/api/portal/mfa`, 5-min TTL) cannot access `/api/portal/*` session routes; `/api/portal/mfa/verify` enforces `5` attempts / `15` min rate limit and audits `mfa_failed` / `mfa_recovery_used`.
   - `/api/portal/mfa/disable` requires current password + valid code re-authentication and revokes other active sessions; `/api/portal/admin/accounts/:id/mfa/reset` revokes all target sessions and audits `mfa_reset`.
2. **Private GitHub Remote & Branch Protection — Deferred by Owner (Local `main` Ready):** Local `.git` committed cleanly with `0` secrets; remote push awaits explicit approval.
3. **Resend `.local` Sender Fallback & Patient Email Minimization — Pending Phase 5 Approval:** `server/emailNotifications.ts` remains unwired until Phase 5 is approved.
4. **Sentry PII Scrubbing — Pending Phase 8 Approval.**
5. **Isolated PostgreSQL `0006` & `0007` Security Audit — Pending Phase 6 Approval.**
