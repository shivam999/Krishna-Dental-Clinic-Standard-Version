# Production Deployment & Operations Runbook — Krishna Dental Clinic

> [!NOTE]
> **Multi-Engine Update (Stage 5–7.2):** Sections 1–7 below document the embedded SQLite single-instance baseline. For managed **PostgreSQL (Supavisor `:6543`) + TLS Redis (`rediss://`)** multi-instance staging and cutover, use [STAGE_6_CUTOVER_AND_ROLLBACK_PLAN.md](./STAGE_6_CUTOVER_AND_ROLLBACK_PLAN.md), [STAGE_7_MANAGED_CONNECTIVITY_PLAN.md](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md), and [STAGE_7_STAGING_CUTOVER_READINESS.md](./STAGE_7_STAGING_CUTOVER_READINESS.md). Note that in `NODE_ENV=production`, `REDIS_URL` is required (and Redis outages fail closed with HTTP `503 RATE_LIMIT_UNAVAILABLE` + `[RATE LIMITER]` alerting) unless **both** `RATE_LIMIT_ALLOW_MEMORY=true` and `DEPLOYMENT_TOPOLOGY=single-instance` are explicitly configured for an approved single-instance SQLite deployment (rejected whenever `DEPLOYMENT_TOPOLOGY=multi-instance` or replica/worker counts exceed `1`).

**Reference Assessment:** [PRODUCTION_INFRASTRUCTURE_READINESS.md](./PRODUCTION_INFRASTRUCTURE_READINESS.md)  
**Target Stack:** React + Vite + Express + Dual SQLite WAL / PostgreSQL (`NODE_ENV=production`)  
**Status:** Updated operational runbook (`tsx`/`cross-env` promoted, `/healthz`, `SIGTERM` drain, and error sanitization implemented; production deployment still awaits staging sign-off).

---

## 1. Pre-Deployment Preparation (Git, Hygiene & Secret Generation)

### 1.1 Archive & Git Readiness Checklist
1. Confirm `.env`, `.env.*` (except `.env.example`), `dist/`, `node_modules/`, `/data/`, and `*.sqlite*` are excluded by [.gitignore](../.gitignore).
2. Move or exclude large non-runtime archives currently in the project root before running `git init` / first push so repository clones remain lightweight:
   - `krishna-dental-clinic-clean.zip`
   - `krishna-dental-clinic-updated-clean.zip`
   - `dental-3d-particles-4k.png`
3. Verify zero credentials exist in source control before committing (`git grep` / inspect `.env*` — only empty `.env.example` should exist).
4. Run clean local verification prior to tagging a release commit:
   ```bash
   npm ci
   npm run lint
   npm run build
   npx tsx --test tests/deskAuth.test.ts
   ```

### 1.2 Generate Required Production Secrets
Run locally inside a secure terminal (never paste outputs into source files or chat logs):
```bash
# Generate independent 32-byte (64-hex-char) signing secrets:
openssl rand -hex 32   # -> PDF_SIGNING_SECRET
openssl rand -hex 32   # -> DESK_SESSION_SECRET
openssl rand -hex 32   # -> PORTAL_SESSION_SECRET (optional; derives from DESK_SESSION_SECRET if omitted)
openssl rand -hex 32   # -> IP_HASH_SECRET (recommended for PostgreSQL v2 HMAC IP quotas)

# Generate a strong Clinic Desk passcode and Staff/Doctor portal passwords:
openssl rand -base64 18 # -> CLINIC_DESK_PASSCODE
openssl rand -base64 18 # -> STAFF_PORTAL_PASSWORD
openssl rand -base64 18 # -> DOCTOR_PORTAL_PASSWORD
```

---

## 2. Deployment Topologies (Choose One When Ready)

> **Shared Constraint Across All Providers:** Because the booking database uses embedded SQLite WAL (`server/bookingsDb.ts`), **run strictly `1` instance / replica (`maxInstances = 1`)** attached to persistent local disk storage. Never scale horizontally across multiple ephemeral containers or shared NFS/SMB mounts.

---

### Option A: Render (Web Service + Persistent Disk)
1. **Service Configuration:**
   - **Runtime:** Node `>= 22.13`
   - **Instances:** `1` (Starter or higher — Persistent Disk is not supported on Free tier)
   - **Persistent Disk:** Attach at `/var/data` (1 GB minimum)
   - **Build Command:** `npm ci && npm run build` *(keep `devDependencies` installed unless `tsx`/`cross-env` are promoted to `dependencies`)*
   - **Start Command:** `npm run start`
2. **Environment Variables (Render Dashboard -> Environment):**
   - `NODE_ENV=production`
   - `HOST=0.0.0.0` *(required so Render router reaches `$PORT`)*
   - `PUBLIC_APP_URL=https://<your-canonical-domain>` *(exact pure HTTPS origin; keep unset during `vite build` for dynamic injection or export identical origin at both build and runtime)*
   - `DEPLOYMENT_TOPOLOGY=single-instance` *(required with `RATE_LIMIT_ALLOW_MEMORY=true` when `REDIS_URL` is omitted)*
   - `RATE_LIMIT_ALLOW_MEMORY=true` *(for single-instance SQLite without Redis; otherwise configure `REDIS_URL=rediss://.../0` + `RATE_LIMIT_FAIL_CLOSED=true`)*
   - `BOOKINGS_DB_PATH=/var/data/clinic-bookings.sqlite`
   - `PDF_SIGNING_SECRET=<64-hex-secret-1>`
   - `DESK_SESSION_SECRET=<64-hex-secret-2>`
   - `PORTAL_SESSION_SECRET=<64-hex-secret-3>` *(optional in SQLite/PG; recommended standalone secret)*
   - `IP_HASH_SECRET=<64-hex-secret-4>` *(optional in SQLite, recommended for PG HMAC quotas)*
   - `CLINIC_DESK_PASSCODE=<staff-passcode>`
   - `STAFF_PORTAL_USERNAME`, `STAFF_PORTAL_PASSWORD`, `DOCTOR_PORTAL_USERNAME`, `DOCTOR_PORTAL_PASSWORD` *(plus optional `*_DISPLAY_NAME`, `*_EMAIL`, `DOCTOR_PAYMENT_WRITE_ENABLED=false`)*
   - `VITE_GOOGLE_MAPS_API_KEY=<referrer-restricted-key>` *(build-time client variable: changing it requires rebuilding `dist/`)*
   - *(Optional WhatsApp API version if using Cloud API alerts)*: `WHATSAPP_API_VERSION=v27.0`
   - `TRUST_PROXY=<verified-render-proxy-setting>` *(verify edge proxy header stripping & subnet first, e.g., `uniquelocal` if confirmed; start at `false` only until verified)*
3. **Custom Domain & Redirects:** Add canonical domain + `www.` redirect (`301`) to `PUBLIC_APP_URL` and confirm TLS certificate issuance.

---

### Option B: Railway (Single-Replica Service + Volume)
1. **Service & Volume Configuration:**
   - Ensure Node version `>= 22.13` (honoring `package.json` `engines.node`).
   - Attach a **Railway Volume** mounted at `/data`.
   - Keep **Replicas = 1**.
   - **Build Command:** `npm ci && npm run build` *(ensure production pruning does not strip `tsx` / `cross-env` before `npm start`)*
   - **Start Command:** `npm run start`
2. **Environment Variables:**
   - `NODE_ENV=production`
   - `HOST=0.0.0.0`
   - `PUBLIC_APP_URL=https://<your-canonical-domain>`
   - `DEPLOYMENT_TOPOLOGY=single-instance`
   - `RATE_LIMIT_ALLOW_MEMORY=true` *(required alongside `DEPLOYMENT_TOPOLOGY=single-instance` if `REDIS_URL` is omitted)*
   - `BOOKINGS_DB_PATH=/data/clinic-bookings.sqlite`
   - `PDF_SIGNING_SECRET=<64-hex-secret-1>`
   - `DESK_SESSION_SECRET=<64-hex-secret-2>`
   - `PORTAL_SESSION_SECRET=<64-hex-secret-3>`
   - `IP_HASH_SECRET=<64-hex-secret-4>`
   - `CLINIC_DESK_PASSCODE=<staff-passcode>`
   - `STAFF_PORTAL_USERNAME`, `STAFF_PORTAL_PASSWORD`, `DOCTOR_PORTAL_USERNAME`, `DOCTOR_PORTAL_PASSWORD`
   - `VITE_GOOGLE_MAPS_API_KEY=<referrer-restricted-key>`
   - `TRUST_PROXY=<verified-railway-proxy-setting>` *(confirm edge proxy behavior before trusting forwarded headers)*
3. **Networking & Domain:** Attach canonical HTTPS domain and configure redirect from alternate subdomains cleanly to `PUBLIC_APP_URL`.

---

### Option C: Linux VPS (Ubuntu/Debian + Caddy or Nginx + systemd)
Recommended for maximum SQLite WAL control, instant cron backups, and zero platform disk swap downtime.

1. **System Prerequisites:**
   - Install Node `>= 22.13` LTS, `sqlite3` CLI (`apt install sqlite3`), firewall (`ufw allow 22,80,443/tcp`), and Caddy or Nginx + Certbot.
   - Create dedicated system user (`krishnadental`) and data directory:
     ```bash
     sudo mkdir -p /opt/krishna-dental /var/lib/krishna-dental /var/backups/krishna-dental
     sudo chown -R krishnadental:krishnadental /var/lib/krishna-dental /var/backups/krishna-dental
     sudo chmod 700 /var/lib/krishna-dental /var/backups/krishna-dental
     ```
2. **Environment File (`/etc/krishna-dental/app.env`, `chmod 600`):**
   ```ini
   NODE_ENV=production
   HOST=127.0.0.1
   PORT=3000
   PUBLIC_APP_URL=https://your-canonical-domain.example
   DEPLOYMENT_TOPOLOGY=single-instance
   RATE_LIMIT_ALLOW_MEMORY=true
   BOOKINGS_DB_PATH=/var/lib/krishna-dental/clinic-bookings.sqlite
   BOOKING_RETENTION_DAYS=90
   TRUST_PROXY=loopback
   PDF_SIGNING_SECRET=<64-hex-secret-1>
   DESK_SESSION_SECRET=<64-hex-secret-2>
   PORTAL_SESSION_SECRET=<64-hex-secret-3>
   IP_HASH_SECRET=<64-hex-secret-4>
   CLINIC_DESK_PASSCODE=<staff-passcode>
   STAFF_PORTAL_USERNAME=<staff-username>
   STAFF_PORTAL_PASSWORD=<staff-password>
   DOCTOR_PORTAL_USERNAME=<doctor-username>
   DOCTOR_PORTAL_PASSWORD=<doctor-password>
   DOCTOR_PAYMENT_WRITE_ENABLED=false
   WHATSAPP_API_VERSION=v27.0
   VITE_GOOGLE_MAPS_API_KEY=<referrer-restricted-key>
   ```
3. **Build & Systemd Unit (`/etc/systemd/system/krishna-dental.service`):**
   - Run `npm ci && npm run build` inside `/opt/krishna-dental` (leave `PUBLIC_APP_URL` unset during `vite build` for dynamic request-time injection, or ensure build and runtime `PUBLIC_APP_URL` match identically so startup `assertBuiltHtmlMatchesRuntimeUrl()` passes; export `VITE_GOOGLE_MAPS_API_KEY` at build time).
   - Manage process with `systemd` (`EnvironmentFile=/etc/krishna-dental/app.env`, `ExecStart=/usr/bin/npm run start`, `Restart=on-failure`, `User=krishnadental`).
4. **Reverse Proxy (`Nginx` or `Caddy`):**
   - Terminate HTTPS (`TLS 1.2+` / `1.3`) on port `443`, redirect `http://` and secondary hostnames (`www.`) `301` -> `PUBLIC_APP_URL`.
   - Forward to `http://127.0.0.1:3000` with explicit client IP header overwriting (`proxy_set_header X-Forwarded-For $remote_addr;` on Nginx so `TRUST_PROXY=loopback` receives the true client IP cleanly without spoofing).

---

## 3. Post-Deployment Live Verification Checklist

Run immediately after the first boot against the live HTTPS domain:
1. **Home & Caching Check:**
   - `curl -sI https://<domain>/` -> `200`, `Cache-Control: no-store`, `Strict-Transport-Security`, `Content-Security-Policy`, `X-Frame-Options: DENY`.
   - Inspect hashed asset `curl -sI https://<domain>/assets/<index-hash>.js` -> `Cache-Control: public, max-age=31536000, immutable`.
2. **SEO & Staff Portal Indexing Check:**
   - `curl -s https://<domain>/robots.txt` -> `Sitemap: https://<domain>/sitemap.xml`, `Disallow: /desk`.
   - `curl -sI https://<domain>/desk` -> `200`, `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`.
3. **Availability & Synthetic E2E Test:**
   - Load site in mobile (`360px`–`390px`) & desktop browser: verify Light Clinical Teal loads cleanly with zero flash, Google Maps interactive/directions load, toggle Dark Obsidian works and persists on reload.
   - Submit one test booking, download the PDF slip, unlock `/desk`, confirm the booking appears, mark cancelled & delete test record in `/desk`, click **Lock Desk**, and reload `/desk` to confirm session revocation.

---

## 4. Database Backup & Disaster Recovery (WAL-Safe)

### 4.1 Scheduled Backup Procedure (Daily + Off-Host Sync)
Never copy `clinic-bookings.sqlite` directly with `cp` while running under WAL mode. Use SQLite's online `.backup` API:

```bash
#!/usr/bin/env bash
set -euo pipefail
DB_PATH="/var/lib/krishna-dental/clinic-bookings.sqlite"
BACKUP_DIR="/var/backups/krishna-dental"
STAMP="$(date -u +%Y%m%d-%H%M%S)"
OUT_FILE="${BACKUP_DIR}/clinic-bookings-${STAMP}.sqlite"

# Safe online WAL snapshot without locking active writes indefinitely
sqlite3 "$DB_PATH" ".timeout 5000" ".backup '$OUT_FILE'"
sqlite3 "$OUT_FILE" "PRAGMA integrity_check;" | grep -qx "ok"

# Encrypt before off-host upload (contains patient PII)
gpg --batch --yes --symmetric --cipher-algo AES256 --passphrase-file /etc/krishna-dental/backup.key "$OUT_FILE"
rm -f "$OUT_FILE"
```
- Sync `${OUT_FILE}.gpg` to an encrypted off-site bucket (S3 / Cloudflare R2 / clinic archive storage) with retention matching clinic policy (`90` days).

### 4.2 Disaster Recovery / Restore Procedure
1. **Stop the application process completely** (`systemctl stop krishna-dental` on VPS, or pause/scale to `0` on Render/Railway) so no active connection holds `-wal` or `-shm` locks.
2. Decrypt and verify backup integrity in `/tmp`:
   ```bash
   gpg --batch --yes --decrypt --passphrase-file /etc/krishna-dental/backup.key clinic-bookings-YYYYMMDD-HHMMSS.sqlite.gpg > /tmp/restore.sqlite
   sqlite3 /tmp/restore.sqlite "PRAGMA integrity_check;"
   ```
3. Move aside existing corrupted/old database files (including sidecars!) cleanly:
   ```bash
   mv /var/lib/krishna-dental/clinic-bookings.sqlite /var/lib/krishna-dental/clinic-bookings.sqlite.corrupt.$(date +%s) 2>/dev/null || true
   rm -f /var/lib/krishna-dental/clinic-bookings.sqlite-wal /var/lib/krishna-dental/clinic-bookings.sqlite-shm
   mv /tmp/restore.sqlite /var/lib/krishna-dental/clinic-bookings.sqlite
   chown krishnadental:krishnadental /var/lib/krishna-dental/clinic-bookings.sqlite
   chmod 600 /var/lib/krishna-dental/clinic-bookings.sqlite
   ```
4. **Restart the application**, check `/api/desk/auth-status` (`200`), log into `/desk`, and verify upcoming appointments match the backup point.

---

## 5. Production Security Checklist

- [ ] `NODE_ENV=production` enforced at build and start; zero mismatch between built `dist/index.html` canonical origin and runtime `PUBLIC_APP_URL`.
- [ ] `PUBLIC_APP_URL` set to exact HTTPS root origin; edge redirects HTTP and secondary hostnames (`www.`) cleanly to `PUBLIC_APP_URL`.
- [ ] Independent random 32+ byte `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, `PORTAL_SESSION_SECRET`, and `IP_HASH_SECRET` configured (not stored in Git).
- [ ] Strong `CLINIC_DESK_PASSCODE` and Staff/Doctor portal env credentials (`STAFF_PORTAL_*`, `DOCTOR_PORTAL_*`) configured cleanly (`/api/desk/auth-status` reports `"mode": "env"`).
- [ ] Rate limiter explicitly configured: `REDIS_URL=rediss://.../0` with `RATE_LIMIT_FAIL_CLOSED=true` (`[RATE LIMITER]` alerts monitored for any HTTP `503 RATE_LIMIT_UNAVAILABLE`), OR `RATE_LIMIT_ALLOW_MEMORY=true` + `DEPLOYMENT_TOPOLOGY=single-instance` for verified 1-instance SQLite hosts.
- [ ] `TRUST_PROXY` calibrated to verified proxy IP/CIDR (`loopback` on VPS Nginx; confirmed edge range on PaaS) — never set `"true"`.
- [ ] SQLite file permissions restricted (`0700` dir, `0600` DB), stored cleanly outside public static paths on persistent disk.
- [ ] Encrypted WAL-safe daily backup tested with full restore drill.
- [ ] Google Maps API key restricted strictly by HTTP referrer (`${PUBLIC_APP_URL}/*`) and quota alerts enabled.
- [ ] Logs exclude patient phone numbers, clinical notes, slip tokens, and Desk passcodes.

---

## 6. Deployment Rollback SOP

### Scenario 1: Code-Only Regression (No Database Schema Breakage)
1. **Keep existing persistent disk untouched** and keep `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, and `CLINIC_DESK_PASSCODE` unchanged.
2. Revert to the last known-good Git commit / Render release / Railway deployment (`npm ci && npm run build && systemctl restart krishna-dental`).
3. Verify `GET /` (`200`, `Cache-Control: no-store` prevents stale cached `index.html`), `#booking` submission/slot query, and `/desk` login. Existing appointments and active Desk sessions survive cleanly.

### Scenario 2: Bad Write or Future Schema Migration Failure
1. Stop app server immediately to halt further writes.
2. Restore the pre-deploy WAL-safe SQLite snapshot (Section 4.2, ensuring `-wal` and `-shm` sidecars from the failed deploy are removed).
3. Deploy the previous known-good application revision and verify `/desk` appointment records before reopening traffic.

---

## 7. Implemented Production Readiness Baseline & Pre-Cutover Sign-Off

The foundational readiness code items from [PRODUCTION_INFRASTRUCTURE_READINESS.md](./PRODUCTION_INFRASTRUCTURE_READINESS.md) and Stage 7.2 are **already implemented and verified in source**:
1. `"tsx"` and `"cross-env"` promoted to `dependencies` in `package.json`.
2. Unauthenticated `GET /healthz` returning `200 { ok: true }` / `503 { ok: false }` (`Cache-Control: no-store`).
3. Unified `SIGTERM` / `SIGINT` graceful shutdown deadline (`server/shutdownCoordinator.ts`, capped `<= 9500ms` inside `10s` container grace windows) draining HTTP sockets, Redis close, PG pool close, and verified SQLite WAL truncation (`PRAGMA wal_checkpoint(TRUNCATE)`).
4. Centralized redacted Express error handling (`server/securityLogging.ts`) and build/runtime `PUBLIC_APP_URL` canonical consistency verification (`server/publicAppUrl.ts`).

Only environment provisioning, live managed-service credentials/CA bundles, proxy CIDR calibration (`TRUST_PROXY`), and explicit staging/production deployment sign-off remain pending external approvals.
