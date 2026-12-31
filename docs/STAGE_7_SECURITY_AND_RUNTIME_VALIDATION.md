# Krishna Dental Clinic — Stage 7: Security & Runtime Validation Strategy

> [!NOTE]
> **Updated Stage 7.2 Validation Strategy:** Defines the test matrix and expected runtime behaviors for validating security controls, multi-instance Redis coordination (fail-closed HTTP `503 RATE_LIMIT_UNAVAILABLE`, startup ACL probes, server-side `TIME`), retention coordination (`STG-AUD-01`/`02`), bounded shutdown deadlines (`AUD71-04`), and `PUBLIC_APP_URL` parity (`AUD71-07`) in staging **after** external staging infrastructure is authorized.

---

## 1. Security Baseline & Header / Auth Verification Plan

### 1.1 Production Startup Guardrails (`NODE_ENV=production`)
- **Verified Facts (`server.ts`, `server/publicAppUrl.ts`, `server/rateLimiter.ts`):**
  - `PUBLIC_APP_URL` must be a valid `https://` root origin with zero path, query, hash, or embedded credentials, and must match any origin baked into `dist/index.html` (`assertBuiltHtmlMatchesRuntimeUrl`).
  - `DESK_SESSION_SECRET` and `PDF_SIGNING_SECRET` must be `>= 32` characters; `PORTAL_SESSION_SECRET` must also be `>= 32` chars if specified (else HMAC-derived from `DESK_SESSION_SECRET`).
  - When `REDIS_URL` is configured, startup verifies `PING` plus atomic ACL execution (`EVAL`, `TIME`, `ZREMRANGEBYSCORE`, `ZCARD`, `ZADD`, `PEXPIRE`, `DEL`); omitting `REDIS_URL` in production fails boot unless **both** `RATE_LIMIT_ALLOW_MEMORY=true` and `DEPLOYMENT_TOPOLOGY=single-instance` are set without multi-replica env flags (`AUD71-01`). `RATE_LIMIT_FAIL_CLOSED=false` is rejected in production/multi-instance.
  - Missing `CLINIC_DESK_PASSCODE` keeps Desk locked (`503`) rather than allowing open setup; `/api/desk/setup` and `/api/portal/dev-setup` remain disabled in production.
  - Missing `STAFF_PORTAL_USERNAME/PASSWORD` or `DOCTOR_PORTAL_USERNAME/PASSWORD` keeps the respective env seed inactive; previously seeded `acct-env-*` accounts whose env vars are removed are deactivated automatically by `syncConfiguredPortalAccounts()` while manually created accounts are preserved.
  - `IP_HASH_SECRET` (if set) keys `v2` HMAC IP quotas while preserving `v1` dual-read parity (`postgresCryptoHelpers.ts`).
  - `formatSanitizedStartupError()` (`server/securityLogging.ts`) strips database URLs, credentials, bearer tokens, and PEM keys from startup failure logs.

### 1.2 HTTP Headers, Cookies, CSRF & Crawler Isolation Checks

| Control | Expected Staging Verification Result (`NODE_ENV=production`) |
| :--- | :--- |
| **CSP Header (`buildSecurityCspHeader`)** | Present on HTML and API responses; `script-src` excludes `'unsafe-inline'`; `frame-ancestors 'none'`; `object-src 'none'`. |
| **Transport & Framing Headers** | `Strict-Transport-Security: max-age=31536000; includeSubDomains`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`. |
| **Cookie Attributes** | `kdc_desk_session` (`Path=/api/desk`, `HttpOnly`, `SameSite=Lax`, `Secure`); `kdc_portal_session` (`Path=/api/portal`, `HttpOnly`, `SameSite=Lax`, `Secure`). |
| **Cross-Origin CSRF** | `POST`/`PATCH`/`DELETE` carrying cookie + mismatched `Origin`/`Referer` or `Sec-Fetch-Site: cross-site` returns `403`. |
| **Portal / Desk Indexing Block** | `/desk`, `/portals`, `/staff/*`, `/doctor/*`, `/api/*`, `/slip/*` emit `X-Robots-Tag: noindex, nofollow`; protected HTML pages rewrite `<meta name="robots">` to `noindex,nofollow`; `/robots.txt` disallows `/desk`, `/portals`, `/staff/`, `/doctor/`, `/api/`, `/slip/`. |
| **Supabase Public API Lockdown** | Direct HTTP query to Supabase REST/PostgREST endpoints using `anon` key returns zero clinic rows / permission denied (`REVOKE ALL` + default-deny RLS). |
| **PII & Secret Log Scrubbing** | Forced startup DB auth error, forced bad Redis password error, and forced request validation error emit zero URLs, passwords, tokens, PEM blocks, phone numbers, or patient names to stdout/stderr. |

---

## 2. Multi-Instance Distributed Rate-Limiter Validation

### 2.1 Verified Limits & Endpoints (`server.ts`, `server/rateLimiter.ts`)
- `POST /api/appointments`: `book:<clientIp>`, max `20` per `10 min`.
- `POST /api/desk/login` & `/api/desk/setup`: `desk-auth:<clientIp>` / `desk-setup:<clientIp>`, max `12` per `15 min`.
- `POST /api/portal/:role/login` & `/api/portal/dev-setup`: `portal-auth:<clientIp>` / `portal-dev-setup:<clientIp>`, max `12` per `15 min`.

### 2.2 Staging Multi-Instance Test Protocol
1. **Cross-Replica Counter Convergence:** Launch at least **2 staging replicas** (`Replica A`, `Replica B`) connected to the same Redis (`REDIS_KEY_PREFIX=kdc:staging:`). Send alternating invalid login attempts to `POST /api/desk/login` across `Replica A` (`6` requests) and `Replica B` (`6` requests). Assert attempt `#13` on **either** replica returns HTTP `429` from Redis `ZCARD >= 12`.
2. **TTL Expiry Recovery:** Verify Redis key `${REDIS_KEY_PREFIX}rl:desk-auth:<ip>` carries a positive `PTTL <= 900000` ms and recovers cleanly after window expiration (or test key cleanup).
3. **`RATE_LIMIT_FAIL_CLOSED` & `[RATE LIMITER]` Outage Alerting Verification:**
   - Confirm `RATE_LIMIT_FAIL_CLOSED=false` is **rejected** at startup when `NODE_ENV=production` or `DEPLOYMENT_TOPOLOGY=multi-instance`.
   - Under `RATE_LIMIT_FAIL_CLOSED=true` (production default), temporarily sever/blackhole Redis or inject ACL denial: confirm protected endpoints (`POST /api/appointments`, `/api/desk/*`, `/api/portal/*/login`) fail closed with **HTTP `503`**, `Retry-After: 5`, and `{"code":"RATE_LIMIT_UNAVAILABLE"}` (never silently falling back to `MemoryRateLimiter`), emit sanitized throttled `[RATE LIMITER]` error alerts (at most once per `30s` with zero credential leaks) to alerting sinks, keep `/healthz` and `GET /api/appointments/availability` `200 OK`, and **automatically recover** to normal `200`/`429` operation as soon as Redis becomes reachable again without restarting Node.
4. **Proxy IP Isolation:** Confirm two clients behind the proxy do not collide into one IP bucket (`TRUST_PROXY` accuracy).

---

## 3. Retention Scheduler & `RETENTION_ENABLED=false` Validation

### 3.1 Remediated Behavior (`STG-AUD-01`, `STG-AUD-02` Complete)
- **Scheduler Cooldown Math (`server/retentionScheduler.ts`):**
  - Interval: `6h + 0..60s jitter`.
  - Execution lease (`${prefix}retention:lock`): `120s`.
  - Cooldown (`${prefix}retention:cooldown`): `Math.floor(intervalMs * 0.85) = 18,360,000 ms` (**5.1 hours**).
- **Coordinated Boot Policy (`server.ts`):** `server.ts` passes `{ initOptions: { runStartupPurge: false } }` to `initializeDatabaseRuntime()` and executes startup retention exclusively through `retentionScheduler.runOnce()`. Thus `RETENTION_ENABLED=false` cleanly disables **both** startup and scheduled purges (`status: 'disabled'`), and rolling restarts respect the Redis `retention:cooldown` key.

### 3.2 Validation Cases (Staging)
1. **Retention Disable Smoke Check:** Boot `server.ts` with `RETENTION_ENABLED=false` against a staging dataset containing expired sessions/unpaid fixtures and confirm `0` rows deleted (`retention=disabled`).
2. **Multi-Replica Lease & 5.1h Cooldown Verification:** Against synthetic/test retention timing (or inspecting Redis keys after a controlled tick), verify:
   - Replica A acquires `retention:lock`, completes purge, deletes lock, and writes `retention:cooldown` (`PTTL ~ 18,360,000 ms`).
   - Replica B hitting its tick within `5.1h` receives `skipped_cooldown` without hitting PostgreSQL.
   - If Replica A's Redis check errors (`lease = null`), `PostgresDatabaseRuntime.purgeExpiredRecords()` still prevents overlapping sweeps via `pg_try_advisory_xact_lock(4, 194827361)`.
3. **Linked Record Preservation:** Confirm historical appointments linked to `payments` OR `clinical_records` are never deleted by `purgeExpiredRecords()`.

---

## 4. Graceful `SIGTERM` Shutdown & SQLite WAL Validation

1. **Unified Bounded Shutdown Deadline (`AUD71-04`):** Send `SIGTERM` while an active request is open; confirm `/healthz` immediately returns `503 { ok: false }`, active HTTP drain, Redis `close()` (best-effort `QUIT` + socket teardown), and `PostgresDatabaseRuntime.close()` share ONE combined deadline (`9000ms` default, capped `<= 9500ms`), and clean termination logs `[SHUTDOWN] Complete (forced=false, provider=postgres, dbClosed=true, timedOut=false)` with exit code `0`. If any resource stalls past the deadline, verify `[SHUTDOWN WARNING]` identifies the timed-out component and `dbClosed=false`/`timedOut=true` is emitted instead of false success.
2. **SQLite Pre-Cutover WAL Truncation Check:** When stopping any SQLite staging copy prior to migration, `closeBookingsDb()` inspects `PRAGMA wal_checkpoint(TRUNCATE)` (`busy === 0`, frame parity, `-wal` bytes `=== 0`) (`STG-AUD-03`) — still verify `<db>.sqlite-wal` is absent or `0` bytes on disk before running Stage 6 migration without `--allow-non-empty-wal`.

---

## 5. Non-Destructive Functional Smoke-Test Strategy

Because `kdc_app` has **no `DELETE` privilege on `payments` or `payment_audit_log`** (`0003_portals_and_payments.sql:151-153`) and `appointments` with linked payments reject deletion (`409 AppointmentInUseError`), staging smoke tests must separate **non-mutating / reversible** checks from **ledger-appending** checks:

| Phase | Endpoints / Flows Tested | Data Hygiene & Cleanup Strategy |
| :--- | :--- | :--- |
| **A. Public Read & SEO** | `GET /healthz`, `/`, `/treatments`, `/booking`, `/robots.txt`, `/sitemap.xml`, `/api/appointments/availability?date=<YYYY-MM-DD>` | Read-only (`0` writes). Verify UI loads in Light & Dark themes with zero CSP console errors. |
| **B. Clinic Desk & Portals Auth** | `POST /api/desk/login`, `POST /api/portal/staff/login`, `POST /api/portal/doctor/login`, `GET /api/desk/appointments`, `GET /api/portal/appointments` | Session rows created in `desk_sessions`/`portal_sessions`; **must call `/api/desk/logout` and `/api/portal/logout`** at test end to revoke session records. |
| **C. Reversible Booking Lifecycle** | `POST /api/appointments` (synthetic patient), `GET /slip/:code`, `GET /slip/:code/pdf`, `GET /api/appointments/slip.pdf?token=...`, `POST /slip/:code/cancel` (same-origin) | Cancelling frees the slot immediately; then clean synthetic unpaid booking via Desk delete or SQL cleanup (`MIGRATION_DATABASE_URL`) if needed. |
| **D. RBAC Negative Tests** | Staff token calling Doctor clinical-note write (`403`), Doctor token (with `DOCTOR_PAYMENT_WRITE_ENABLED` false) calling payment record (`403`), unauthenticated requests (`401`). | Zero writes on `401`/`403` denials. |
| **E. Payment & Audit Smoke** | `POST /api/portal/payments` (synthetic appointment), verify `idempotencyKey` replay returns same payment without duplicate ledger charge, verify `payment_audit_log` + receipt view, optional partial refund test. | **Runs only against disposable staging DB** (rows remain in append-only audit ledger until next staging DB reset/reseed). Never run with real clinic notifications enabled (`RESEND_*`, `TWILIO_*`, `WHATSAPP_*` unset). |

---

## 6. Assumptions, Risks & Pending External Dependencies

| Category | Item |
| :--- | :--- |
| **Assumptions** | 1. Staging uses synthetic or PII-anonymized fixtures.<br>2. External email/WhatsApp alert keys (`RESEND_API_KEY`, `TWILIO_*`, `WHATSAPP_*`) remain unset in staging.<br>3. Staging deployment supports issuing `SIGTERM` and capturing stdout/stderr logs cleanly. |
| **Risks** | 1. **Redis Fail-Closed Outages (`HTTP 503`):** Under fail-closed enforcement, Redis outages intentionally return `503 RATE_LIMIT_UNAVAILABLE` rather than degrading to memory; log monitoring must alert on `[RATE LIMITER]`.<br>2. **Vite Build Origin Mismatch Protection:** Building `dist/` with a baked `PUBLIC_APP_URL` that differs from runtime `PUBLIC_APP_URL` causes startup to abort loudly (`AUD71-07`); keep `PUBLIC_APP_URL` unset at Vite build time or export identical origins.<br>3. **Permanent Payment Rows:** Payment smoke tests leave permanent rows under `kdc_app` because `kdc_app` cannot delete financial rows. |
| **Pending External Dependencies** | 1. Staging environment credentials (`DATABASE_URL`, `MIGRATION_DATABASE_URL`, `REDIS_URL`, `PUBLIC_APP_URL`, `IP_HASH_SECRET`, auth passcodes/passwords).<br>2. Confirmation of multi-replica deployment capability (`>=2` containers/processes) to exercise cross-instance Redis rate limits and retention leases.<br>3. Log-alert wiring for `[RATE LIMITER]` (`503 RATE_LIMIT_UNAVAILABLE`) and `[SHUTDOWN WARNING]` events. |
