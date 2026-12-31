# Render Deployment Readiness Assessment — Krishna Dental Clinic

**Audit Date:** 2026-12-11  
**Mode:** Read-Only Audit (no application files modified, no packages added, no Render deployment or domain purchase executed)  
**Target Hosting Spec:**
- **Provider:** Render (Web Service + Persistent Disk)
- **Instance:** Starter (`0.5 CPU` / `512 MB RAM`)
- **Persistent Disk:** `1 GB` initial SSD mount (`/var/data`)
- **Domain:** Deferred (temporary `https://<service-name>.onrender.com` origin)
- **Monthly Budget:** `< ₹1,500 INR`
- **Database:** Embedded SQLite WAL (`server/bookingsDb.ts`, single instance)

---

## 1. Executive Verdict

The existing React + Vite + Express + SQLite application is **architecturally compatible** with a Render Starter (`0.5 CPU / 512 MB RAM`) Web Service + `1 GB` Persistent Disk and fits comfortably under the **₹1,500/month** budget (**`$7.25/month` base ≈ `₹673/month`**). Measured runtime memory under production traffic peaked at **`117.1 MB` RSS** (`108.6 MB` idle -> `117.1 MB` post-PDF generation), leaving ~`395 MB` headroom inside `512 MB RAM`.

However, **deploying as-is without resolving 5 verified blockers/gaps below will cause startup/routing failures, shared IP booking lockouts, or unclean SQLite WAL restarts:**

1. **Missing `HOST=0.0.0.0` Default for Render (`server.ts:53-73`):** `server.ts` defaults to `127.0.0.1`. On Render, you **must** set `HOST=0.0.0.0` in Render Environment Variables or Render's edge proxy and port scan cannot reach `$PORT`.
2. **Reverse Proxy & `TRUST_PROXY` Calibration (`server.ts:98-145`):** Render routes traffic through Cloudflare + Render's reverse proxy, populating `X-Forwarded-For`. However, `server.ts` rejects numeric hop counts (`'1'`) and `'true'`, accepting only `'false'`, `'loopback'`, `'linklocal'`, `'uniquelocal'`, or explicit CIDRs. Leaving `TRUST_PROXY=false` puts **all clinic patients globally in one `MAX_DAILY_BOOKINGS_PER_IP = 3` bucket**! Verified inspection of Render's live peer socket IP (`req.socket.remoteAddress`) is required upon first staging/smoke boot to configure the exact safe `TRUST_PROXY` subnet (or approve an explicit multi-hop/header policy).
3. **`tsx` / `cross-env` in `devDependencies` (`package.json:10-12, 36-38`):** Both runtime tools used by `npm run start` live in `devDependencies`. Never set `NPM_CONFIG_PRODUCTION=true` / `SKIP_INSTALL_DEV=true` on Render unless these packages are promoted to `dependencies` (recommended code fix).
4. **No Graceful `SIGTERM` Drain or SQLite WAL Checkpoint (`server.ts:1882-1886`, `server/bookingsDb.ts`):** Because Render stops the existing container completely before remounting a Persistent Disk to the replacement container during deploys, omitting `SIGTERM` handling + `PRAGMA wal_checkpoint(TRUNCATE)` risks dropping in-flight booking requests or leaving un-checkpointed WAL frames across swaps.
5. **No Dedicated Health-Check Route (`server.ts`):** No lightweight `/healthz` endpoint exists to check Express + SQLite readiness (`SELECT 1`) cleanly on Render's `healthCheckPath`.

---

## 2. 15-Point Render Readiness Verification

| # | Area | Verified Current State | Render Starter Suitability / Gap |
| :--- | :--- | :--- | :--- |
| **1** | **`npm run build` & `npm run start`** | `package.json`: `"build": "cross-env NODE_ENV=production vite build"`, `"start": "cross-env NODE_ENV=production tsx server.ts"`, `"engines.node": ">=22.13"`. Tested `build` (`7.38s`, `0` errors) and `start` locally on Node `v26.14.0`. | **Action needed:** `tsx` and `cross-env` are in `devDependencies`. Render Hobby/Starter installs devDependencies by default unless `NPM_CONFIG_PRODUCTION=true` is set; promoting them to `dependencies` + adding `.node-version` (`22.13`) eliminates fragile build assumptions. |
| **2** | **`PORT` & `HOST` Compatibility** | `PORT = Number(process.env.PORT) || 3000`; `HOST = resolveBindHost(process.env.HOST)` defaults to `'127.0.0.1'` (`server.ts:51-73`). | **Config required:** Render injects `PORT` (default `10000`) and routes over container eth0, so **`HOST=0.0.0.0` must be configured in Render env vars**. |
| **3** | **Express Static-File Serving** | Serves built `dist/` (`2,707,430` bytes / `2.58 MB`). Content-hashed `dist/assets/*` gets `public, max-age=31536000, immutable`; unhashed files (`favicon.png`, `theme-init.js`) get `max-age=3600, must-revalidate`; HTML/API/slips get `no-store`. | **Ready.** Immutable asset caching keeps repeat visits fast and protects Render's `5 GB/mo` Hobby outbound bandwidth allowance. |
| **4** | **SQLite Persistent Path** | `server/bookingsDb.ts:55-61, 131` honors `BOOKINGS_DB_PATH` and auto-creates directory (`mode: 0o700`), falling back to `<cwd>/data/clinic-bookings.sqlite`. | **Config required:** Must set `BOOKINGS_DB_PATH=/var/data/clinic-bookings.sqlite` matching the mounted Render Persistent Disk at `/var/data`. Do not mount disk over `/opt/render/project/src`. |
| **5** | **WAL Mode & Backup Consistency** | `server/bookingsDb.ts:135-138` enables `WAL`, `busy_timeout = 5000`, `foreign_keys = ON`. | **Operational rule:** Render takes encrypted daily Persistent Disk snapshots at rest, plus logical WAL backups must use SQLite's `.backup` / `VACUUM INTO` (not naive `cp`) because active writes sit in `-wal`. |
| **6** | **SQLite Graceful Shutdown** | **Missing.** `server.ts:1882` discards the `http.Server` reference and registers zero `SIGTERM`/`SIGINT` hooks; `bookingsDb.ts` has no `close()` or `PRAGMA wal_checkpoint(TRUNCATE)`. | **Gap (awaiting approval):** Add `SIGTERM`/`SIGINT` listener draining active requests (`server.close()`) and calling `PRAGMA wal_checkpoint(TRUNCATE)` + `db.close()` cleanly before Render swaps disks. |
| **7** | **Render Reverse Proxy & `TRUST_PROXY`** | `server.ts:98-145, 199` defaults `TRUST_PROXY=false` and only permits `'false'`, `'loopback'`, `'linklocal'`, `'uniquelocal'`, or IP/CIDR literals (`'1'` and `'true'` throw startup errors). | **Blocker / Verification needed:** Leaving `false` behind Render's proxy merges all patients globally into 3 bookings/day (`MAX_DAILY_BOOKINGS_PER_IP`). Upon first Render deploy, inspect `req.socket.remoteAddress` / proxy headers to configure the verified Render proxy CIDR (or confirm if `'uniquelocal'` covers the internal hop safely vs Cloudflare edge). |
| **8** | **`PUBLIC_APP_URL` (Temp Hostname)** | `server.ts:147-203, 550-608` mandates HTTPS root origin in `NODE_ENV=production` and uses it for SEO canonical tags, slips, WhatsApp links, and CSRF origin checks. | **Ready with deferred domain:** Set `PUBLIC_APP_URL=https://<your-service>.onrender.com` (no trailing slash). **Caveat:** Google SEO indexing and Clinic Desk `isSameOriginPost()` will bind to that `*.onrender.com` URL until swapped to a custom domain later, and Maps API key referrer must whitelist `https://<your-service>.onrender.com/*`. |
| **9** | **HTTPS `Secure` Cookie Behavior** | `kdc_desk_session` uses `HttpOnly; SameSite=Lax; Path=/api/desk; Max-Age=86400; Secure` whenever `IS_PRODUCTION || req.secure` (`server.ts:1132-1155`). | **Ready.** `https://*.onrender.com` provides managed HTTPS TLS termination so browsers persist `Secure` cookies across reloads seamlessly. |
| **10** | **All Required Production Secrets** | `PDF_SIGNING_SECRET` (`>= 32` chars), `DESK_SESSION_SECRET` (`>= 32` chars), `CLINIC_DESK_PASSCODE` (non-empty), `PUBLIC_APP_URL` (`https://...`). | **Ready (provisioning needed):** Missing signing secret or URL crashes startup (`[SECURITY]`); missing `CLINIC_DESK_PASSCODE` locks `/desk` (`503`). Keep signing secrets unchanged across deploys. |
| **11** | **Memory Consumption & 512 MB Suitability** | **Measured locally (`NODE_ENV=production`, `tsx server.ts`):** Idle **`108.6 MB` RSS** -> Home HTML **`108.9 MB`** -> Booking `POST` **`110.7 MB`** -> PDF generation (`/slip/:code/pdf`) **`117.1 MB` RSS**. | **Suitable (`~395 MB` headroom).** Note: Monitor Render's build memory during `vite build` (`1,944` modules + Tailwind v4), and consider capping `NODE_OPTIONS=--max-old-space-size=384` if heavy concurrent PDF downloads occur. |
| **12** | **Health-Check Endpoint** | **Missing.** No `/healthz` or `/api/health` route exists; only `/` (full HTML) or `/api/desk/auth-status` (doesn't check SQLite). | **Gap (awaiting approval):** Add unauthenticated, cache-disabled `GET /healthz` returning `200 { ok: true, db: 'ok' }` (`SELECT 1` probe) and configure Render `healthCheckPath: /healthz`. |
| **13** | **Persistent Disk Mount Config** | App reads `BOOKINGS_DB_PATH` (`server/bookingsDb.ts:55-61`). `.dockerignore` and `.gitignore` keep local `/data/` out of bundles. | **Render behavior caveat:** Mounting a Persistent Disk at `/var/data` limits instances strictly to **`1`** and **disables zero-downtime rolling deploys** on Render (causing ~10–45s restart swap downtime per deploy). |
| **14** | **Database Backup & Restore** | No automated backup script in repo. WAL creates `-wal` + `-shm` files alongside `clinic-bookings.sqlite`. | **Operational requirement:** Rely on Render's automatic daily encrypted Disk snapshots **plus** periodic logical WAL-safe `.backup` downloads (via SSH/Render Shell) synced encrypted off-Render for HIPAA/PII resilience. |
| **15** | **Deployment Rollback & Recovery** | Hashed JS/CSS + `no-store` HTML prevent client cache skew on rollback; schema is additive (`CREATE TABLE IF NOT EXISTS`). | **Operational caveat:** Rolling back a commit via Render Dashboard keeps the Persistent Disk data intact (unless a future schema breaking change occurred, in which case a pre-deploy snapshot/backup restore is also needed). |

---

## 3. Expected Monthly Operating Costs (Render Starter + 1 GB Disk)

All figures verified against current Render pricing documentation (`~₹92.78 / USD` reference mid-market exchange rate):

| Cost Component | Render Tier / Plan Detail | Monthly USD | Approx. Monthly INR | Notes |
| :--- | :--- | ---: | ---: | :--- |
| **Compute (Web Service)** | **Starter** (`0.5 CPU`, `512 MB RAM`, always-on) | `$7.00` | `~₹649` | Required tier to attach Persistent Disks |
| **Storage (Persistent Disk)** | **`1 GB` SSD Block Storage** (`$0.25 / GB / month`) | `$0.25` | `~₹23` | Holds SQLite DB + WAL + daily snapshots at rest |
| **Workspace Plan & Bandwidth** | **Hobby Plan** (`$0/mo`, includes `5 GB/mo` outbound traffic) | `$0.00` | `₹0` | Overages billed at `$0.15 / GB`; `2.58 MB` dist + immutable caching keeps usage low |
| **Total Estimated Base** | **Starter + 1 GB Disk + Hobby** | **`$7.25 / mo`** | **`~₹673 / mo`** | **Well under the ₹1,500/mo budget** *(allow ~₹795–₹820/mo total if 18% Indian GST / bank FX charges apply)* |

*(Note: Do **not** upgrade Workspace to Render Pro `$25/mo` or add Render Managed Postgres if you want to stay within the `< ₹1,500/month` budget.)*

---

## 4. Security Risks & Mitigations Specific to Render

1. **Global IP Rate-Limit Collapse (`TRUST_PROXY` Risk):** If `TRUST_PROXY` remains `false` or uses an unverified value that doesn't match Render's internal LB hop, `getClientIp()` resolves every clinic patient to Render's proxy IP, locking out all online bookings after `3` total submissions/day (`MAX_DAILY_BOOKINGS_PER_IP = 3`). Conversely, recklessly trusting untrusted `X-Forwarded-For` headers allows spoofed bypasses. **Mitigation:** Verify live proxy hop IP during initial staging validation before finalizing `TRUST_PROXY`.
2. **Temporary `*.onrender.com` Transition:** Switching later from `https://<service>.onrender.com` to a custom clinic domain changes `PUBLIC_APP_URL` cleanly—update **both** `PUBLIC_APP_URL`, custom domain DNS redirects (`onrender.com` -> custom domain `301` so staff don't split visits across two origins and hit `403` CSRF blocks), and Google Maps API key referrer allowlist simultaneously.
3. **Unauthenticated Health Probe / PII Isolation:** Ensure `/healthz` (when added) exposes zero environment info, DB paths, or booking counts—only `{ ok: true }`.
4. **Deferred Git / Archive Cleanup:** Initialize Git cleanly only **after** moving root backup zips (`krishna-dental-clinic-clean.zip`, `krishna-dental-clinic-updated-clean.zip`) and `dental-3d-particles-4k.png` (`~20.74 MB` combined) outside the repo so Render pulls & builds stay fast and clean.
5. **Render Restart Swaps Without Graceful Close:** Add `SIGTERM` handling + WAL checkpointing before production launch so deploys/restarts never sever active `POST /api/appointments` writes or leave unmerged WAL frames.
