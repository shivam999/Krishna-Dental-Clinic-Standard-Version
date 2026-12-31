# Krishna Dental Clinic — Stage 7.3B: Environment Variable Matrix

**Status:** Verified Directly Against Current TypeScript Source Post–Stage 7.3A  
**Security Rule:** Every value in this document uses non-secret placeholders only (`<placeholder>`). Never commit `.env` files or paste live secrets into documentation, client builds, or logs.

---

## 1. Server, Reverse Proxy & Graceful Shutdown

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | Enables production CSP, HSTS, secret minimums, `PUBLIC_APP_URL` & fail-closed checks | **Required** | `production` | Non-secret | Build & Runtime | `npm run build`/`start` set `production` via `cross-env`; any other value drops production hardening |
| `HOST` | TCP interface bind address | **Required** (containers) | `0.0.0.0` | Non-secret | Runtime (also dev Vite) | Defaults to `127.0.0.1`; throws `[CONFIG] Invalid HOST value` if invalid IP/hostname |
| `PORT` | HTTP listener port | Optional | `3000` | Non-secret | Runtime | Defaults to `3000` when unset or invalid |
| `PUBLIC_APP_URL` | Authoritative HTTPS origin for same-origin CSRF, canonical/OG/JSON-LD SEO, sitemap & slips | **Required** (Runtime); Optional (Build) | `https://staging.example.invalid` | Non-secret | Build & Runtime | **Note:** No `ALLOWED_ORIGINS` var exists. Missing in prod throws `[SECURITY]`; rejects non-`https://` in prod runtime, creds, paths, queries, fragments, or build/runtime origin mismatch (`AUD71-07`) |
| `TRUST_PROXY` | Proxy IP/CIDR allowlist for client IP extraction (`req.ip`) | **Required** behind LB/CDN | `<verified-proxy-cidr-or-preset>` (e.g. `uniquelocal` or `<alb-cidr>,<cdn-cidrs>`) | Non-secret | Runtime | Defaults to `false` (direct socket peer); `'true'` and hop-count integers are rejected with `[SECURITY] Invalid TRUST_PROXY entry`. In multi-hop CDN+ALB, include **both** ALB and CDN CIDRs + block non-CDN origin bypass |
| `SHUTDOWN_DRAIN_TIMEOUT_MS` | HTTP drain budget share (ms) | Optional | `6500` | Non-secret | Runtime | Defaults `6500`; clamped `250..9500`; combined sum with `PG_SHUTDOWN_DRAIN_MS` `> 9500` logs warning & clamps deadline to `9500ms` |
| `PG_SHUTDOWN_DRAIN_MS` | Concurrent Redis + DB teardown budget share (ms) | Optional | `2500` | Non-secret | Runtime | Defaults `2500`; clamped `250..9500`; shares unified `<= 9500ms` overall shutdown budget |
| `DISABLE_HMR` | Disables Vite HMR file watcher in dev middleware (`NODE_ENV !== 'production'`) | Optional (Dev only; omit in staging) | `true` | Non-secret | Dev Runtime | Ignored in `NODE_ENV=production` (`dist/` static serving) |

---

## 2. Cryptographic Signing, Session & Desk Access

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DESK_SESSION_SECRET` | Signs `/api/desk` sessions (& derives fallback portal/IP keys) | **Required** | `<64-hex-placeholder>` | **Secret** | Runtime | Missing or `< 32` chars in prod throws `[SECURITY] ... DESK_SESSION_SECRET ...`; ephemeral random in non-prod |
| `PDF_SIGNING_SECRET` | HMAC key for `/api/appointments/slip.pdf` & cancel tokens | **Required** | `<64-hex-placeholder>` | **Secret** | Runtime | Missing or `< 32` chars in prod throws `[SECURITY] ... PDF_SIGNING_SECRET ...` |
| `PORTAL_SESSION_SECRET` | Signs Staff/Doctor portal session tokens & cookies | Optional (**Recommended**) | `<64-hex-placeholder>` | **Secret** | Runtime | If set in prod with `< 32` chars throws `[SECURITY]`; if omitted, derives deterministically via **HMAC-SHA256** from `DESK_SESSION_SECRET` (`server.ts:180-183`) |
| `IP_HASH_SECRET` | HMAC key for PG `v2` daily IP quota hashes (`ip_daily_bookings`) | Optional (**Recommended**) | `<64-hex-placeholder>` | **Secret** | Runtime | If omitted, derives via HKDF-SHA256 (`kdc-ip-quota` / `v2`) from `DESK_SESSION_SECRET` (or `v1` SHA-256 if neither set); dual-reads `v1` |
| `CLINIC_DESK_PASSCODE` | Passcode unlocking `/desk` & `/api/desk/*` | **Required** (unless locked) | `<strong-passcode-placeholder>` | **Secret** | Runtime | If unset in prod, logs `[SECURITY WARNING]` and locks `/desk` (`503` setup disabled) |

---

## 3. Database Provider, Retention & Managed PostgreSQL

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DATABASE_PROVIDER` | Selects storage engine (`postgres` or `sqlite`) | **Required** (`postgres` in staging) | `postgres` | Non-secret | Runtime | Defaults to `sqlite` when unset; unknown strings throw `DatabaseConfigurationError` (no fallback) |
| `BOOKINGS_DB_PATH` | SQLite database file path (`DATABASE_PROVIDER=sqlite` only) | Omit in PG staging | `/var/data/clinic-bookings.sqlite` | Non-secret | Runtime | Defaults to `data/clinic-bookings.sqlite`; whitespace-only value throws `DatabaseConfigurationError` |
| `BOOKING_RETENTION_DAYS` | Retention age in days for non-clinical, unpaid expired records | Optional | `90` | Non-secret | Runtime | Defaults `90`; non-integer or outside `7..3650` throws `DatabaseConfigurationError` |
| `RETENTION_ENABLED` | Controls startup sweep & 6h scheduled retention ticks | Optional | `true` (`false` to pause) | Non-secret | Runtime | Defaults `true`; `'false'`/`'0'`/`'no'`/`'off'` disables both startup and scheduled purging |
| `DATABASE_URL` | Runtime Supavisor `:6543` PostgreSQL DSN for `kdc_app` | **Required** (`postgres`) | `postgresql://kdc_app.<ref>:<pw>@<pooler>:6543/postgres` | **Secret** | Runtime | Missing/invalid protocol/missing DB throws `PgConfigurationError` (no SQLite fallback); strips `sslmode`/`ssl`/cert URL query params |
| `MIGRATION_DATABASE_URL` | Out-of-band `:5432` DBA DSN for DDL (`0001` through `0006`) & Stage 6 migration CLI | **Out-of-Band CLI Only** (**Omit from app runtime**) | `postgresql://postgres.<ref>:<pw>@<host>:5432/postgres` | **Secret** | Out-of-band CLI | Required only by `server/migration/cli.ts`; missing throws `[CONFIG] MIGRATION_DATABASE_URL is required` |
| `SUPABASE_DB_CA_PATH` | Filesystem path to PostgreSQL Root CA PEM bundle | **Required** (`postgres`, unless `_CERT` set) | `/etc/secrets/supabase-ca.crt` | Non-secret | Runtime & Migration | Missing file or any invalid/unclosed X.509 cert block in multi-PEM bundle throws `PgConfigurationError` |
| `SUPABASE_DB_CA_CERT` | Inline PostgreSQL Root CA PEM bundle (`\n` supported) | **Required** (`postgres`, unless `_PATH` set) | `-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----` | Non-secret | Runtime & Migration | Rejects invalid/partial multi-PEM blocks (`new crypto.X509Certificate`) |
| `PG_POOL_MAX` | Max `pg.Pool` connections per app replica (`1..20`) | Optional | `5` | Non-secret | Runtime | Runtime factory throws `DatabaseConfigurationError` if outside `1..20` (`createDatabaseRuntime.ts:129`); migration CLI clamps `1..20` (`pgConnection.ts:175`) |
| `PG_CONNECTION_TIMEOUT_MS` | PostgreSQL connect timeout (`1000..30000` ms) | Optional | `5000` | Non-secret | Runtime | Runtime factory throws `DatabaseConfigurationError` if outside `1000..30000`; migration CLI clamps |
| `PG_IDLE_TIMEOUT_MS` | Idle client release timeout (`5000..120000` ms) | Optional | `30000` | Non-secret | Runtime | Runtime factory throws `DatabaseConfigurationError` if outside `5000..120000`; migration CLI clamps |
| `PG_QUERY_TIMEOUT_MS` | Client query timeout (`1000..30000` ms) | Optional | `5000` (runtime) / `30000` (migration) | Non-secret | Runtime & Migration | Runtime defaults `5000` (strictly validated `1000..30000`); `parseMigrationPgConfig()` defaults **`30000`** (clamped `1000..30000`) |
| `PG_ENFORCE_LEAST_PRIVILEGE` | Enables startup `verifyPgSchemaAndPrivileges()` role & RLS check | Optional (`true` **Mandatory** in staging) | `true` | Non-secret | Runtime | Defaults `true`; non-boolean throws `DatabaseConfigurationError`; privilege drift fails boot |
| `PG_VERIFY_PORTAL_TABLES` | Extends boot schema audit to all 12 clinic, portal, ledger, and Phase 3 audit tables and verifies their runtime RLS policies/grants | Optional (`true` **Mandatory** in staging) | `true` | Non-secret | Runtime | Defaults `true`; non-boolean throws `DatabaseConfigurationError`; missing table, policy, or grant fails boot |
| `PG_EXPECTED_ROLE` | Expected PostgreSQL `current_user` role identifier | Optional | `kdc_app` | Non-secret | Runtime | Defaults `'kdc_app'`; invalid SQL identifier throws `DatabaseConfigurationError` |

---

## 4. Redis TLS, ACL Rate Limiting & Topology Guards

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DEPLOYMENT_TOPOLOGY` | Explicit deployment topology attestation (`multi-instance` or `single-instance`) | **Required** (`multi-instance` in staging) | `multi-instance` | Non-secret | Runtime | Invalid value throws `[CONFIG]`; `'single-instance'` + `RATE_LIMIT_ALLOW_MEMORY=true` required to allow memory limiter without `REDIS_URL` |
| `REDIS_URL` | Standalone or fixed single-endpoint RESP2 Redis TLS URL on `/0` | **Required** (Staging & Prod default) | `rediss://<acl_user>:<pw>@<host>:<port>/0` | **Secret** | Runtime | Cluster (`-MOVED`/`-ASK`) & Sentinel unsupported. Missing in prod/multi-instance throws unless single-instance memory exception holds; rejects invalid scheme/DB index |
| `REDIS_KEY_PREFIX` | Namespaces staging rate-limit, probe & retention keys | **Required** for env isolation | `kdc:staging:` *(include trailing `:`)* | Non-secret | Runtime | Defaults `'kdc:'`; outside `[a-zA-Z0-9:._-]{1,64}` throws `[CONFIG]`. Trailing `:` is **not** auto-appended; set `kdc:staging:` verbatim so all keys match `kdc:staging:*` |
| `REDIS_POOL_MAX` | Pooled RESP2 sockets per process (`1..32`) | Optional | `8` | Non-secret | Runtime | Defaults `8`; numeric values outside `1..32` clamp to `1..32` |
| `REDIS_TLS_CA_PATH` | Filesystem path to private/custom Redis CA PEM bundle | Optional | `/etc/secrets/redis-ca.crt` | Non-secret | Runtime | Rejects missing file, non-`rediss://` URL, or invalid X.509 PEM block (`AUD71-02`) |
| `REDIS_TLS_CA_CERT` | Inline private/custom Redis CA PEM bundle | Optional | `-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----` | Non-secret | Runtime | Rejects non-`rediss://` URL or invalid multi-PEM block (`AUD71-02`) |
| `RATE_LIMIT_FAIL_CLOSED` | Controls Redis outage posture (`true` $\rightarrow$ HTTP `503` + `[RATE LIMITER]` alert) | Optional (`true` enforced in prod/multi-instance) | `true` | Non-secret | Runtime | Defaults `true`; invalid boolean throws; `'false'` throws in `NODE_ENV=production` or `DEPLOYMENT_TOPOLOGY=multi-instance` |
| `RATE_LIMIT_ALLOW_MEMORY` | Permits in-memory fallback ONLY on explicitly single-instance SQLite | **Do NOT set `true`** in PG/multi-instance staging | `false` | Non-secret | Runtime | Rejected if `'true'` when `DEPLOYMENT_TOPOLOGY=multi-instance` or unset, or when replica/worker env vars `> 1` |
| `WEB_CONCURRENCY`, `INSTANCE_COUNT`, `REPLICAS`, `RENDER_INSTANCE_COUNT` | Platform-supplied replica/worker count hints inspected by topology guard | Platform-injected / Optional | `2` (or unset) | Non-secret | Runtime | Any value `> 1` blocks `RATE_LIMIT_ALLOW_MEMORY=true` even if `DEPLOYMENT_TOPOLOGY=single-instance` (`AUD71-01`) |

---

## 5. Staff & Doctor Portal Credentials (`server/portalSeedConfig.ts`, `server/portalDb.ts`)

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `STAFF_PORTAL_USERNAME` | Env-managed staff username (`acct-env-staff`) | **Required** (to enable Staff portal) | `staging.staff` | Non-secret | Runtime | Paired with `STAFF_PORTAL_PASSWORD`; if either missing in prod, `acct-env-staff` stays inactive/locked |
| `STAFF_PORTAL_PASSWORD` | Env-managed staff password (`scrypt`-hashed) | **Required** (to enable Staff portal) | `<strong-password-placeholder>` | **Secret** | Runtime | Paired with `STAFF_PORTAL_USERNAME` |
| `STAFF_PORTAL_DISPLAY_NAME` | UI display name for env-managed staff account | Optional | `Front Desk Staff (Staging)` | Non-secret | Runtime | Defaults to `'Front Desk Staff'` |
| `STAFF_PORTAL_EMAIL` | Optional email login identifier for staff account | Optional | `staff-staging@example.invalid` | Non-secret | Runtime | `undefined` when unset |
| `DOCTOR_PORTAL_USERNAME` | Env-managed doctor username (`acct-env-doctor`) | **Required** (to enable Doctor portal) | `dr.saravan.staging` | Non-secret | Runtime | Paired with `DOCTOR_PORTAL_PASSWORD`; if either missing in prod, `acct-env-doctor` stays inactive/locked |
| `DOCTOR_PORTAL_PASSWORD` | Env-managed doctor password (`scrypt`-hashed) | **Required** (to enable Doctor portal) | `<strong-password-placeholder>` | **Secret** | Runtime | Paired with `DOCTOR_PORTAL_USERNAME` |
| `DOCTOR_PORTAL_DISPLAY_NAME` | UI display name for env-managed doctor account | Optional | `Dr. Saravan Kumar Vemula, BDS` | Non-secret | Runtime | Defaults to `'Dr. Saravan Kumar Vemula, BDS'` |
| `DOCTOR_PORTAL_EMAIL` | Optional email login identifier for doctor account | Optional | `doctor-staging@example.invalid` | Non-secret | Runtime | `undefined` when unset |
| `DOCTOR_PAYMENT_WRITE_ENABLED` | Grants doctor accounts default payment create/edit/refund permissions | Optional (`false` recommended) | `false` | Non-secret | Runtime | Strict `.toLowerCase() === 'true'` check; defaults `false` (`AUD71-05` + Stage 7.3A injected consistently in both SQLite & PG) |

---

## 6. Client Maps & Notification Integrations

| Variable Name | Purpose | Required / Optional (Staging) | Placeholder Format | Classification | Build vs Runtime | Validation / Fallback Behavior |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `VITE_GOOGLE_MAPS_API_KEY` | Client browser Maps JS/Places embed key (HTTP referrer-restricted) | Optional | `<referrer-restricted-maps-key>` | **Client-Public Key** (Never put server secrets in `VITE_*`) | **Build Time** | Baked into `dist/` by Vite; fallback directions button renders if unset |
| `CLINIC_WHATSAPP_NUMBER` | Clinic WhatsApp target digits | Optional | `919999999999` | Non-secret | Runtime | Defaults to clinic number (`919948604141`) if unset or invalid length (`< 10` or `> 15` digits) |
| `WHATSAPP_PHONE_NUMBER_ID` | Meta WhatsApp Cloud API phone ID | Optional (**Omit in staging**) | `<meta-phone-id>` | Non-secret | Runtime | Skips Meta Cloud notification if missing or token missing |
| `WHATSAPP_ACCESS_TOKEN` | Meta WhatsApp Cloud API bearer token | Optional (**Omit in staging**) | `<meta-token-placeholder>` | **Secret** | Runtime | Skips Meta Cloud notification when unset |
| `WHATSAPP_API_VERSION` | Meta Graph API version | Optional | `v27.0` | Non-secret | Runtime | Defaults `'v27.0'`; sanitized to `[a-zA-Z0-9._-]` |
| `TWILIO_ACCOUNT_SID` | Twilio fallback WhatsApp SID | Optional (**Omit in staging**) | `<twilio-sid-placeholder>` | Non-secret / Sensitive | Runtime | Skips Twilio delivery if SID, token, or From number missing |
| `TWILIO_AUTH_TOKEN` | Twilio fallback auth token | Optional (**Omit in staging**) | `<twilio-token-placeholder>` | **Secret** | Runtime | Skips Twilio delivery when unset |
| `TWILIO_WHATSAPP_FROM` | Twilio WhatsApp sender (`whatsapp:+...`) | Optional (**Omit in staging**) | `whatsapp:+14155238886` | Non-secret | Runtime | Auto-prepends `whatsapp:` if omitted |
| `RESEND_API_KEY` | Resend email API key for clinic alerts | Optional (**Omit in staging**) | `<resend-key-placeholder>` | **Secret** | Runtime | Skips Resend email alerts when missing or `CLINIC_NOTIFY_EMAIL` unset |
| `CLINIC_NOTIFY_EMAIL` | Destination email for booking alerts | Optional (**Omit or sandbox in staging**) | `staging-alerts@example.invalid` | Non-secret | Runtime | Skips clinic email alerts when unset |
| `CLINIC_NOTIFY_FROM_EMAIL` | Sender address for Resend alerts | Optional | `appointments@example.invalid` | Non-secret | Runtime | Defaults to `'appointments@krishnadentalclinic.local'` |
