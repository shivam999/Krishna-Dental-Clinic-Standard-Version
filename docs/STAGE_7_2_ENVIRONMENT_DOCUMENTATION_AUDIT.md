# Krishna Dental Clinic — Stage 7.2 Environment & Documentation Consistency Audit (`AUD71-03`)

**Covered Scope:** `LOC-03` (`.env.example` + deployment runbooks) and `LOC-04` (all 7 `docs/STAGE_7_*.md` reports).

---

## 1. Environment Variables Reconciled Against Source Code

Every documented environment variable in [`.env.example`](../.env.example), [`PRODUCTION_DEPLOYMENT_RUNBOOK.md`](./PRODUCTION_DEPLOYMENT_RUNBOOK.md), and [`RENDER_DEPLOYMENT_RUNBOOK.md`](./RENDER_DEPLOYMENT_RUNBOOK.md) was verified directly against TypeScript implementation:

| Variable | Verified Source Contract | Documentation Correction Applied |
| :--- | :--- | :--- |
| `REDIS_POOL_MAX` | Clamped integer `1..32`, default `8` ([`server/rateLimiter.ts:255`](../server/rateLimiter.ts#L255)) | Corrected stale `1..16`, default `4` references across `.env.example`, `STAGE_7_REMEDIATION_REPORT.md`, and runbooks to `1..32`, default `8`. |
| `RATE_LIMIT_ALLOW_MEMORY` | Production opt-in requires BOTH `RATE_LIMIT_ALLOW_MEMORY=true` AND `DEPLOYMENT_TOPOLOGY=single-instance` (rejected if `WEB_CONCURRENCY`/`REPLICAS`/`INSTANCE_COUNT`/`RENDER_INSTANCE_COUNT` > 1) | Documented paired single-instance attestation rule and multi-instance prohibition in `.env.example` & both runbooks. |
| `DEPLOYMENT_TOPOLOGY` | Optional `single-instance` or `multi-instance` ([`server/rateLimiter.ts:918-929`](../server/rateLimiter.ts#L918-L929)) | Added to `.env.example`, both runbooks, and Stage 7 security docs. |
| `RATE_LIMIT_FAIL_CLOSED` | Defaults `true`; `false` forbidden in production and multi-instance ([`server/rateLimiter.ts:1030-1042`](../server/rateLimiter.ts#L1030-L1042)) | Added to `.env.example` and documented `HTTP 503 RATE_LIMIT_UNAVAILABLE` alerting & recovery behavior. |
| `WHATSAPP_API_VERSION` | Defaults to `'v21.0'` in WhatsApp Cloud API requests (`server.ts`) | Added `WHATSAPP_API_VERSION=v21.0` to `.env.example` and WhatsApp configuration tables. |
| `IP_HASH_SECRET` | Dedicated HMAC secret for versioned `v2:` IP quota hashes; optional fallback derives HKDF key from `DESK_SESSION_SECRET` | Added to `.env.example` and runbook secrets checklist. |
| `STAFF_PORTAL_*` & `DOCTOR_PORTAL_*` | `USERNAME`, `PASSWORD`, `EMAIL`, `DISPLAY_NAME`, `PORTAL_SESSION_SECRET`, `DOCTOR_PAYMENT_WRITE_ENABLED` | Added all 8 variables consistently to `.env.example` and deployment checklists. |
| Shutdown budgets | `SHUTDOWN_DRAIN_TIMEOUT_MS` (default `6500`), `PG_SHUTDOWN_drain_MS` / `PG_SHUTDOWN_DRAIN_MS` (default `2500`), combined unified cap `9500ms` | Documented single bounded overall shutdown budget (<10s container stop grace window) across runbooks and Stage 7 docs. |

---

## 2. Reconciled Documents Checklist

| Document | Reconciliations Completed | Status |
| :--- | :--- | :---: |
| [`.env.example`](../.env.example) | Added `IP_HASH_SECRET`, `DEPLOYMENT_TOPOLOGY`, `RATE_LIMIT_FAIL_CLOSED`, `WHATSAPP_API_VERSION=v21.0`, full `STAFF_PORTAL_*`/`DOCTOR_PORTAL_*` & `PORTAL_SESSION_SECRET` entries; clarified `RATE_LIMIT_ALLOW_MEMORY` + `REDIS_POOL_MAX` (`1..32`, default `8`). | **Reconciled** |
| [`docs/PRODUCTION_DEPLOYMENT_RUNBOOK.md`](./PRODUCTION_DEPLOYMENT_RUNBOOK.md) | Documented PostgreSQL `18` staging/production targets cleanly (replacing stale "Pending Approval" text), `DEPLOYMENT_TOPOLOGY`, `RATE_LIMIT_FAIL_CLOSED` HTTP `503` alerting, build/runtime `PUBLIC_APP_URL` consistency, ACL requirements (`EVAL`/`TIME`/`ZREMRANGEBYSCORE`/`ZCARD`/`ZADD`/`PEXPIRE`/`DEL`), and unified `9.5s` shutdown budget. | **Reconciled** |
| [`docs/RENDER_DEPLOYMENT_RUNBOOK.md`](./RENDER_DEPLOYMENT_RUNBOOK.md) | Updated Render multi-instance Redis policy (`DEPLOYMENT_TOPOLOGY=multi-instance` vs `single-instance`), build/runtime `PUBLIC_APP_URL` rule, unified shutdown cap inside Render's `10s` `SIGTERM` window, `REDIS_POOL_MAX` (`1..32`, default `8`), and portal/IP env vars. | **Reconciled** |
| [`docs/STAGE_7_REMEDIATION_REPORT.md`](./STAGE_7_REMEDIATION_REPORT.md) | Fixed `REDIS_POOL_MAX` (`1..16, default 4` -> `1..32, default 8`) and noted Stage 7.2 follow-up hardening (`AUD71-01`..`AUD71-07`). | **Reconciled** |
| [`docs/STAGE_7_MANAGED_CONNECTIVITY_PLAN.md`](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md) | Documented multi-PEM X.509 bundle validation (`AUD71-02`), Redis ACL capability probe (`AUD71-01`), and actual `REDIS_POOL_MAX` bounds (`1..32`, default `8`). | **Reconciled** |
| [`docs/STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md`](./STAGE_7_SECURITY_AND_RUNTIME_VALIDATION.md) | Documented Stage 7.2 security controls: HTTP `503 RATE_LIMIT_UNAVAILABLE` fail-closed mode, Redis server `TIME` script, multi-cert PEM checks, unified shutdown cap, and build/runtime `PUBLIC_APP_URL` mismatch enforcement. | **Reconciled** |
| [`docs/STAGE_7_STAGING_CUTOVER_READINESS.md`](./STAGE_7_STAGING_CUTOVER_READINESS.md) | Removed Stage 7.1 "STOP / NO-GO" contradictions by adding explicit Stage 7.2 local resolution gate (`npm run build` + `tests/*.test.ts` + PG `18.4` rehearsal) while keeping Staging/Production Stop Gate active until user provisioning authorization. | **Reconciled** |
| [`docs/STAGE_7_ARCHITECTURE_AUDIT.md`](./STAGE_7_ARCHITECTURE_AUDIT.md) | Appended Stage 7.2 resolution status updating initial audit baseline items (`REDIS_POOL_MAX`, fail-closed `503` handler, Redis `TIME`, multi-PEM, unified shutdown, env DI, `PUBLIC_APP_URL` consistency). | **Reconciled** |
