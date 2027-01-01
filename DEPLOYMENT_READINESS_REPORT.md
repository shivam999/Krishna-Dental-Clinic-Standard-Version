# DEPLOYMENT_READINESS_REPORT.md — Krishna Dental Clinic

**Last Updated:** 2026-12-31 (Phase 0 Baseline)  
**Overall Release Status:** **NO-GO (Awaiting Phases 2–8 Completion & Staging Gates)**

---

## 1. Approved Target Production Architecture

| Component | Approved Target | Readiness Status |
| --- | --- | --- |
| **Source Control & CI** | Private GitHub Repository + Actions + Secret Scanning | **NOT READY** — local `.git` has 0 commits, no remote, ownership mismatch (`CodexSandboxOnline` vs `sivas`) |
| **App Runtime** | **Render Starter (Singapore)**, Node `>=22.13`, Express + built `dist/` | **CODE READY / NOT PROVISIONED** — `/healthz` + `SIGTERM` drain implemented; `PUBLIC_APP_URL` must match build & runtime |
| **Domain & Edge** | **`.in` domain** + **Cloudflare** (DNS, Full Strict SSL, CDN, WAF; bypass `/api/*`, `/slip/*`, `/desk*`, `/staff*`, `/doctor*`, `/portals*`) | **NOT PROVISIONED** — domain not yet purchased/delegated |
| **Database** | **Supabase Pro (Mumbai `ap-south-1`)**, `kdc_app` `NOBYPASSRLS`, RLS, `0001`–`0007` | **SCHEMA & PG18 VERIFIED / NOT PROVISIONED** — `0001`–`0007` & all live PG tests pass (`102/102`, `0` skips) on disposable PG18 |
| **Rate Limiting & Leases** | **Upstash Redis (Mumbai `ap-south-1`)**, TLS + `RATE_LIMIT_FAIL_CLOSED=true` | **CLIENT READY / NOT PROVISIONED** — `RespRedisClient` verified; live endpoint pending |
| **Email** | **Resend** (verified `.in` DNS: SPF, DKIM, DMARC) | **PARTIAL** — `server/emailNotifications.ts` not yet wired into `server.ts`; `.local` fallback still present |
| **Error Monitoring** | **Sentry** with strict PII scrubbing (`beforeSend` / `beforeBreadcrumb`) | **NOT IMPLEMENTED** — pending Phase 8 |
| **Excluded Scope** | Razorpay / online payments, Patient login portal | **EXCLUDED** per approved plan |

---

## 2. Mandatory Pre-Launch Gates Remaining

1. **Source-of-Truth & Workspace Cleanup (Phase 2):** Align root workspace vs `Export-20261229`, back up `data/clinic-bookings.sqlite` off-host, remove archival ZIPs, push private GitHub repo, verify CI green.
2. **Security Completion (Phases 3–4):** Complete locally (`admin` role, refund separation, `WRONG_PORTAL` fix, TOTP MFA + recovery codes + replay/brute-force defense); isolated PostgreSQL `0006`–`0007` verification pending Phase 6.
3. **Patient Email Wiring (Phase 5):** Wire `server/emailNotifications.ts` into `server.ts` booking & cancel flows, remove `.local` fallback in prod, verify sandbox delivery.
4. **Zero-Skip PostgreSQL & Backup Drills (Phases 6–7):** Run all 96 tests (`0` skips) on isolated PG18 with `0006`, rehearse SQLite→PG migration on a backup copy, verify `pg_dump` restore.
5. **Staging & Production Cutover (Phases 8–9):** Provision Render + Supabase Pro Mumbai + Upstash Mumbai + Cloudflare + Sentry, run responsive/dual-theme QA, obtain owner launch sign-off.
