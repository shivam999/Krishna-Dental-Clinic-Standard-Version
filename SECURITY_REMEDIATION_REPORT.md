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

1. **TOTP MFA (`RFC 6238`) — Not Yet Implemented (Phase 4):** Encrypted TOTP secret storage, single-use hashed recovery codes, replay prevention, rate-limited challenge verification, and admin enforcement.
2. **Private GitHub Remote & Branch Protection — Pending (Phase 2):** `.git` initialized locally with 0 commits; no remote, push protection, or CI execution on PRs yet.
3. **Resend `.local` Sender Fallback & Patient Email Minimization — Pending Wiring (Phase 5):** Remove unroutable `.local` sender fallback in `server.ts` production path and wire `server/emailNotifications.ts` with zero clinical data.
4. **Sentry PII Scrubbing — Pending (Phase 8):** Strict `beforeSend` / `beforeBreadcrumb` stripping request bodies, cookies, `Authorization`, phone/email/clinical notes, and `/slip/:code` tokens.
5. **Isolated PostgreSQL `0006` Security Audit — Pending (Phase 6):** Verify `kdc_app` grants (`SELECT, INSERT` only on audit tables) and RLS policies against live PostgreSQL.
