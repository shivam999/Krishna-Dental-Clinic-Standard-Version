# Render Deployment Runbook — Krishna Dental Clinic

> [!NOTE]
> **Dual-Runtime Note (Stage 5–7.2):** This runbook covers the single-instance SQLite Persistent Disk baseline on Render. When omitting `REDIS_URL` in `NODE_ENV=production`, **both** `RATE_LIMIT_ALLOW_MEMORY=true` and `DEPLOYMENT_TOPOLOGY=single-instance` must be set explicitly (and instance/concurrency scaling vars must remain `1`). For multi-instance PostgreSQL (Supavisor `:6543`) + managed TLS Redis (`rediss://`), see [STAGE_7_MANAGED_CONNECTIVITY_PLAN.md](./STAGE_7_MANAGED_CONNECTIVITY_PLAN.md) and [STAGE_7_STAGING_CUTOVER_READINESS.md](./STAGE_7_STAGING_CUTOVER_READINESS.md). Graceful shutdown uses a single unified `9000ms` default deadline (capped `<= 9500ms`) so HTTP drain, Redis teardown, and DB/WAL close complete safely under Render's `10s` `SIGTERM` window.

**Reference Assessment:** [RENDER_DEPLOYMENT_READINESS.md](./RENDER_DEPLOYMENT_READINESS.md)  
**Target Environment:** Render **Starter** (`0.5 CPU`, `512 MB RAM`) + **`1 GB` Persistent Disk** (`< ₹1,500 / month`), deferred custom domain (`https://<service-name>.onrender.com`), React + Vite + Express + SQLite WAL / PostgreSQL.  
**Status:** Updated pre-deployment runbook (`tsx`/`cross-env` promoted, `/healthz`, `SIGTERM` drain, and error sanitization already implemented; staging cutover & live deploy remain pending).

---

## 1. Pre-Deployment Preparation (Before Connecting Render)

### 1.1 Implemented Production Readiness Hardening & Live Render Ingress Check
The core application hardening items from [RENDER_DEPLOYMENT_READINESS.md](./RENDER_DEPLOYMENT_READINESS.md) are **already implemented** in the codebase:
1. `"tsx"` and `"cross-env"` are included in `dependencies` in `package.json`.
2. Unauthenticated `GET /healthz` returns `200 { ok: true }` (`Cache-Control: no-store`) and flips immediately to `503 { ok: false }` on `SIGTERM`.
3. `server/shutdownCoordinator.ts` coordinates HTTP drain, Redis teardown, and SQLite `PRAGMA wal_checkpoint(TRUNCATE)` / PG `pool.end()` under one bounded deadline (`<= 9500ms`, safely inside Render's `10s` `SIGTERM` $\rightarrow$ `SIGKILL` window).
4. *(Post-Render First-Boot Check)* Confirm Render's exact immediate ingress proxy IP (`req.socket.remoteAddress`) and `X-Forwarded-For` header behavior so `TRUST_PROXY` validates accurately without opening header-spoofing exposure.

### 1.2 Clean Git Initialization & Hygiene
1. Keep `.env`, `.env.*` (`!.env.example`), `dist/`, `node_modules/`, `/data/`, and `*.sqlite*` ignored in [.gitignore](../.gitignore).
2. Move non-runtime backup archives and oversized unused root media out of the working directory before `git init` / first push (`~20.74 MB`):
   - `krishna-dental-clinic-clean.zip`
   - `krishna-dental-clinic-updated-clean.zip`
   - `dental-3d-particles-4k.png`
3. Verify local gates pass cleanly prior to pushing:
   ```bash
   npm ci
   npm run lint
   npm run build
   npx tsx --test tests/deskAuth.test.ts
   ```

### 1.3 Generate Secrets Locally (Outside Source Control)
Run in a private local shell (never commit or paste generated outputs into tracked files):
```bash
openssl rand -hex 32   # -> PDF_SIGNING_SECRET
openssl rand -hex 32   # -> DESK_SESSION_SECRET
openssl rand -hex 32   # -> PORTAL_SESSION_SECRET (optional; derives from DESK_SESSION_SECRET if omitted)
openssl rand -hex 32   # -> IP_HASH_SECRET (recommended for PostgreSQL HMAC IP quotas)
openssl rand -base64 18 # -> CLINIC_DESK_PASSCODE
openssl rand -base64 18 # -> STAFF_PORTAL_PASSWORD
openssl rand -base64 18 # -> DOCTOR_PORTAL_PASSWORD
```

---

## 2. Render Service & Persistent Disk Setup Steps

1. **Create Web Service (Hobby Workspace, Starter Instance):**
   - Connect your clean Git repository (`Node` native environment, **no Docker needed**).
   - **Instance Type:** `Starter` (`0.5 CPU`, `512 MB RAM`, `$7/mo`).
   - **Instances:** Strictly **`1`** (SQLite WAL requires single-instance disk ownership).
   - **Build Command:** `npm ci && npm run build`
   - **Start Command:** `npm run start`
   - **Health Check Path:** `/healthz` *(once added; until then Render uses TCP socket check on `$PORT`)*.
2. **Attach Persistent Disk (`1 GB` SSD, `$0.25/mo`):**
   - **Mount Path:** `/var/data` *(clean empty directory dedicated to runtime SQLite storage; do not mount over source root or `/opt/render/project/src`)*.
   - **Size:** `1 GB` initial (more than sufficient for years of appointments, audit metadata, and WAL files).
   - **Expectation Note:** Enabling a Persistent Disk automatically disables Render zero-downtime deploys—expect ~10–45 seconds of `502`/`503` service swap time during each deploy.
3. **Configure Environment Variables (Render Dashboard -> Environment):**
   - `NODE_ENV=production`
   - `HOST=0.0.0.0` *(Required so Render reaches your Express listener)*
   - `PUBLIC_APP_URL=https://<your-service-name>.onrender.com` *(Exact origin matching your Render service URL, no trailing slash; if left unset during `vite build` it is injected cleanly at runtime, or keep identical at build and runtime)*
   - `DEPLOYMENT_TOPOLOGY=single-instance` *(Required alongside `RATE_LIMIT_ALLOW_MEMORY=true` when `REDIS_URL` is omitted on a 1-instance Starter disk)*
   - `RATE_LIMIT_ALLOW_MEMORY=true` *(Required for single-instance SQLite without `REDIS_URL`; if using Redis instead, set `REDIS_URL=rediss://.../0` + `RATE_LIMIT_FAIL_CLOSED=true`)*
   - `BOOKINGS_DB_PATH=/var/data/clinic-bookings.sqlite`
   - `BOOKING_RETENTION_DAYS=90`
   - `PDF_SIGNING_SECRET=<64-hex-secret-1>`
   - `DESK_SESSION_SECRET=<64-hex-secret-2>`
   - `PORTAL_SESSION_SECRET=<64-hex-secret-3>`
   - `IP_HASH_SECRET=<64-hex-secret-4>`
   - `CLINIC_DESK_PASSCODE=<strong-clinic-passcode>`
   - `STAFF_PORTAL_USERNAME`, `STAFF_PORTAL_PASSWORD`, `DOCTOR_PORTAL_USERNAME`, `DOCTOR_PORTAL_PASSWORD`, `DOCTOR_PAYMENT_WRITE_ENABLED=false`
   - `TRUST_PROXY=false` *(Initial safe boot setting; immediately follow Section 3 Step 2 below to verify Render's proxy subnet and calibrate `TRUST_PROXY` before opening to patients!)*
   - `VITE_GOOGLE_MAPS_API_KEY=<referrer-restricted-key>` *(Optional; must exist during `npm run build` and whitelist `https://<your-service-name>.onrender.com/*` in Google Cloud Console).*
   - *(Optional notifications if used later)*: `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_API_VERSION=v27.0`, `TWILIO_*`, `RESEND_API_KEY`, `CLINIC_NOTIFY_EMAIL`, `CLINIC_NOTIFY_FROM_EMAIL`.
4. **Deploy & Monitor Build Logs:**
   - Trigger **Manual Deploy**. Confirm build completes cleanly (`npm run build`), `Bookings database initialized (90-day retention...)` prints cleanly, and startup logs show `Krishna Dental Clinic server listening on http://0.0.0.0:<PORT>`.

---

## 3. Post-Deploy Verification & Render Proxy Calibration

1. **HTTP Headers, Caching & SEO Check against `https://<service>.onrender.com`:**
   - `GET /` -> `200`, `Cache-Control: no-store`, `Strict-Transport-Security`, `Content-Security-Policy`, `<link rel="canonical" href="https://<service>.onrender.com/" />`.
   - `GET /assets/<index-hash>.js` -> `200`, `Cache-Control: public, max-age=31536000, immutable`.
   - `GET /desk` -> `200`, `X-Robots-Tag: noindex, nofollow`, `Cache-Control: no-store`.
   - `GET /robots.txt` & `/sitemap.xml` -> reference `https://<service>.onrender.com/`.
2. **MANDATORY Pre-Go-Live `TRUST_PROXY` Calibration on Render:**
   - **Why:** If `TRUST_PROXY` stays `false`, every patient shares `1` daily limit (`MAX_DAILY_BOOKINGS_PER_IP = 3`).
   - Using Render Shell / temporary authenticated diagnostic check, verify the exact TCP peer IP (`req.socket.remoteAddress`) and `X-Forwarded-For` format sent by Render's reverse proxy on your live Starter instance.
   - Configure `TRUST_PROXY` in Render Environment cleanly to match only the verified Render proxy subnet (`uniquelocal` if internal RFC1918 and Render strips client-injected `X-Forwarded-For`, or exact CIDR list accepted by `parseTrustProxyConfig` in `server.ts`) and test two requests from two distinct mobile/desktop networks to confirm `ip_daily_bookings` isolates distinct client IPs without allowing `X-Forwarded-For` header spoofing.
3. **End-to-End Smoke Verification:**
   - Verify Light Clinical Teal loads first with zero theme flash, Dark Obsidian toggle persists on reload, `#booking` creates a synthetic appointment (`201`) cleanly persisted onto `/var/data/clinic-bookings.sqlite`, `/slip/:code/pdf` downloads cleanly, `/desk` unlocks with `CLINIC_DESK_PASSCODE`, survives browser refresh AND a **Manual Restart / Deploy** (`DESK_SESSION_SECRET` + `/var/data` persistence test!), cancels/deletes the synthetic test booking, and **Lock Desk** revokes the session (`200`).

---

## 4. Database Backup, Snapshots & Disaster Recovery

### 4.1 Platform Snapshots + Off-Render WAL-Safe Backup
- **Render Automatic Disk Snapshots:** Render takes encrypted daily Persistent Disk snapshots automatically (restorable directly to `/var/data` inside Render Dashboard -> Disks).
- **WAL-Safe Logical Export (Recommended Weekly / Pre-Deploy via Render Shell):**
  Because SQLite runs in WAL mode (`PRAGMA journal_mode = WAL`), never copy `/var/data/clinic-bookings.sqlite` raw while running. Execute an atomic online backup first:
  ```bash
  mkdir -p /var/data/tmp-backups
  sqlite3 /var/data/clinic-bookings.sqlite ".timeout 5000" ".backup '/var/data/tmp-backups/backup.sqlite'"
  sqlite3 /var/data/tmp-backups/backup.sqlite "PRAGMA integrity_check;"
  ```
  *(Or run via a small Node `node:sqlite` `.exec("VACUUM INTO '/var/data/tmp-backups/backup.sqlite'")` command if `sqlite3` CLI is absent in Render's Node image—cleanly remove `/var/data/tmp-backups/` right after downloading/archiving encrypted off-host so disk space stays well within `1 GB`!)*

### 4.2 Restore Procedure on Render
1. **Option 1 — Render Snapshot Restore:** In Render Dashboard -> Service -> Disk (`/var/data`), suspend/stop service or choose Snapshot Restore (stops container, reverts disk safely to selected daily snapshot, restarts service).
2. **Option 2 — Manual Logical DB Restore (via Render Shell):**
   - Upload verified `backup.sqlite` to `/var/data/restore.sqlite`.
   - Ensure the Node process stops/restarts cleanly: in Render Shell, swap cleanly ONLY while writers are paused/stopped or checkpoint WAL, remove stale `-wal` and `-shm` sidecars matching the replaced DB (`rm -f /var/data/clinic-bookings.sqlite-wal /var/data/clinic-bookings.sqlite-shm`), move `restore.sqlite` -> `clinic-bookings.sqlite` (`chmod 600`), and restart service from Render Dashboard.

---

## 5. Security Checklist Before Opening to Patients

- [ ] `NODE_ENV=production`, `HOST=0.0.0.0`, `DEPLOYMENT_TOPOLOGY=single-instance`, `RATE_LIMIT_ALLOW_MEMORY=true` (or `REDIS_URL` + `RATE_LIMIT_FAIL_CLOSED=true`), `BOOKINGS_DB_PATH=/var/data/clinic-bookings.sqlite`.
- [ ] `PUBLIC_APP_URL` matches exact `https://<service>.onrender.com` origin cleanly across runtime (and build if baked).
- [ ] Unique 32+ byte `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, `PORTAL_SESSION_SECRET`, and `IP_HASH_SECRET` configured cleanly in Render Environment (zero secrets in Git).
- [ ] Strong `CLINIC_DESK_PASSCODE` and Staff/Doctor portal env credentials set cleanly (`/api/desk/auth-status` confirms `"mode": "env"`).
- [ ] Verified Render `TRUST_PROXY` configuration tested against spoofed `X-Forwarded-For` headers (`429` limits per real patient IP, not global lockouts).
- [ ] Persistent Disk (`1 GB`) verified across service restart + Desk reload & logout test.
- [ ] Google Maps key HTTP referrer restricted to `https://<service>.onrender.com/*`.
- [ ] Backup/restore procedure tested once before live patient appointments begin.

---

## 6. Deployment Rollback & Future Custom Domain Migration

### 6.1 Rollback on Render
1. **Code Regression (Compatible Schema):** Keep `/var/data` disk untouched and keep `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, and `CLINIC_DESK_PASSCODE` unchanged -> click **Rollback to previous deploy** in Render Dashboard. Expect ~10–45s restart swap; all patient appointments and active Desk sessions survive cleanly.
2. **Bad Data / Schema Issue:** Roll back deploy commit **and** restore the pre-deploy Persistent Disk snapshot (or logical WAL-safe backup) in Render Disks, then verify `/healthz` and `/desk` schedule counts.

### 6.2 Deferred Custom Domain Cutover (When Ready Later)
1. Add the custom domain (`https://clinicdomain.example` + `www.`) in Render Dashboard -> Custom Domains -> wait for managed TLS certificate issuance.
2. Add a redirect rule in Render (`www.` / `*.onrender.com` -> canonical custom domain) so traffic hits a single origin.
3. Update `PUBLIC_APP_URL` in Render Environment **and** Google Maps HTTP referrer allowlist cleanly before announcing the custom domain (triggering a clean rebuild + deploy if `PUBLIC_APP_URL` or `VITE_GOOGLE_MAPS_API_KEY` was baked into `dist/` at build time).
