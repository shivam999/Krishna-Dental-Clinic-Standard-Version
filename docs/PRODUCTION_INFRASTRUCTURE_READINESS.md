# Production Infrastructure Readiness Assessment

**Project:** Krishna Dental Clinic  
**Audit Date:** 2026-12-11  
**Mode:** Read-Only Audit (no application files modified, no provider selected, no deployment performed)  
**Target Topologies Evaluated:** Render (Web Service + Disk), Railway (Service + Volume), or Managed Linux VPS (Nginx/Caddy + systemd/PM2)  
**Architecture Preserved:** React 19 + Vite 8 + TypeScript + Tailwind CSS v4 + Express (`server.ts`) + Embedded SQLite WAL (`server/bookingsDb.ts`)

---

## 1. Executive Summary

The application already enforces strong security defaults for clinical data (`PUBLIC_APP_URL` HTTPS origin enforcement, `TRUST_PROXY=false` default, `>= 32`-char `PDF_SIGNING_SECRET` / `DESK_SESSION_SECRET`, SQLite-backed `HttpOnly; SameSite=Lax; Secure` Desk sessions, `noindex,nofollow` on `/desk`, immutable hashed `/assets/*` caching, and `no-store` HTML/API/slip responses).

However, **6 infrastructure-readiness gaps** were identified during read-only inspection that must be addressed—either via targeted approved code hardening or target-host configuration—before production go-live:

1. **Runtime Runner Dependencies in `devDependencies` (`package.json:10-12, 36-38`):** `"cross-env"` and `"tsx"` are installed in `devDependencies` rather than `dependencies`. Any Render/Railway/VPS pipeline that prunes `devDependencies` (`npm ci --omit=dev` or `npm prune --production`) after `npm run build` will crash `npm start`.
2. **Missing Health-Check Endpoint (`server.ts`):** No dedicated `/healthz` or `/api/health` route exists to verify lightweight Express + SQLite readiness without rendering full HTML or hitting Desk auth status.
3. **Missing Graceful Shutdown & SQLite WAL Checkpoint (`server.ts:1882-1886`, `server/bookingsDb.ts`):** `app.listen(...)` does not wire `SIGTERM` / `SIGINT` listeners to drain in-flight HTTP requests, and `server/bookingsDb.ts` exports no `close()` / `PRAGMA wal_checkpoint(TRUNCATE)` routine before process exit.
4. **Git Repository Not Initialized + Root Archive Bloat:** Workspace has no `.git` repository yet, and root holds `~20.74 MB` of non-gitignored binary backups/assets (`krishna-dental-clinic-clean.zip`, `krishna-dental-clinic-updated-clean.zip`, `dental-3d-particles-4k.png`).
5. **`HOST=127.0.0.1` Default vs PaaS Binding (`server.ts:53-73`):** Intentional safe default for VPS behind local Nginx/Caddy, but **Render and Railway require `HOST=0.0.0.0`** so platform edge routers can reach `$PORT`.
6. **Single-Instance SQLite Volume Constraint (`server/bookingsDb.ts:55-61, 134-138`):** WAL mode requires persistent local block storage (`BOOKINGS_DB_PATH`) mounted on a **single active instance (`1` replica)** and online WAL-safe backups (`.backup` / `VACUUM INTO`).

---

## 2. Detailed 17-Point Infrastructure Audit

### 1. Production Build & Start Commands (`package.json`, `vite.config.ts`)
- **Verified configuration:**
  - `engines.node`: `">=22.13"` (`node:sqlite` requires Node 22.13+; verified host Node `v26.14.0`).
  - `npm run lint`: `tsc --noEmit`
  - `npm run build`: `cross-env NODE_ENV=production vite build` -> outputs `dist/`.
  - `npm start`: `cross-env NODE_ENV=production tsx server.ts`.
  - If `PUBLIC_APP_URL` is exported during `npm run build`, `vite.config.ts:5-31` pre-substitutes `__PUBLIC_APP_URL__` into `dist/index.html`; `server.ts:1829-1838` also substitutes it at runtime. `VITE_GOOGLE_MAPS_API_KEY` **must** be present at `npm run build` time because Vite statically inlines `import.meta.env.VITE_*` into the client JS bundle (`ClinicDirectionsMap.tsx:717`).
- **Missing requirement / risk:** `cross-env` (`^10.1.0`) and `tsx` (`^4.21.0`) reside in `devDependencies`. Production hosts that omit or prune `devDependencies` cannot execute `npm start` without either keeping devDependencies installed, moving `tsx`/`cross-env` to `dependencies`, or compiling server code cleanly. Also `.nvmrc` / `.node-version` is absent (only `package.json` `engines.node` declares `>=22.13`).

### 2. `HOST` and `PORT` Handling (`server.ts:51-73, 1882-1885`)
- **Verified configuration:** `PORT = Number(process.env.PORT) || 3000`. `HOST = resolveBindHost(process.env.HOST)` defaults to `'127.0.0.1'`, validates IPv4/IPv6/hostname literals cleanly, and allows `'0.0.0.0'` only when explicitly set.
- **Provider behavior:**
  - **Render / Railway:** Platform proxy connects over container interface; **`HOST=0.0.0.0` is mandatory** in environment variables (keep platform-assigned `PORT`).
  - **VPS:** Keep `HOST=127.0.0.1` (default) when Nginx/Caddy terminates TLS on the same VM (`proxy_pass http://127.0.0.1:3000`), blocking direct external port 3000 exposure.

### 3. `PUBLIC_APP_URL` Validation (`server.ts:147-203, 550-608, 835-839`)
- **Verified configuration:** Required when `NODE_ENV=production`; crashes startup cleanly on missing, non-HTTPS, credential-bearing, query/hash-bearing, or subpath URLs. Governs `<link rel="canonical">`, Open Graph/Twitter tags, JSON-LD, `/robots.txt`, `/sitemap.xml`, HTML/PDF slip links, WhatsApp booking links, and `isSameOriginPost()` CSRF origin validation.
- **Requirement:** Must exactly match the public HTTPS scheme + canonical hostname used by patients and staff browsers (e.g., `https://clinic-domain.example` with no trailing slash).

### 4. `TRUST_PROXY` Configuration (`server.ts:98-145, 199, 1298`)
- **Verified configuration:** Defaults to `false`. Rejects unsafe `'true'` or integer hop counts; accepts only `'false'`, `'loopback'`, `'linklocal'`, `'uniquelocal'`, or explicit IPv4/IPv6/CIDR lists.
- **Operational requirement:** Left `false` safely prior to provider selection. Because booking rate limits (`MAX_DAILY_BOOKINGS_PER_IP = 3` / day and `20` requests / 10 min) and Desk auth throttling (`12` attempts / 15 min) key off `getClientIp(req)` (`server.ts:538-548`), **deploying behind any reverse proxy with `TRUST_PROXY=false` collapses every patient globally into one shared IP limit**. Must set the verified provider proxy setting upon host selection (`loopback` for same-host VPS Nginx/Caddy with `X-Forwarded-For $remote_addr`; verified subnet/`uniquelocal` or vendor IP list for Render/Railway once edge header rewriting is confirmed).

### 5. SQLite Database Path & Persistent Volume Compatibility (`server/bookingsDb.ts:55-61, 125-138`)
- **Verified configuration:** Uses built-in `node:sqlite` (`DatabaseSync`). Defaults to `<cwd>/data/clinic-bookings.sqlite` unless `BOOKINGS_DB_PATH` is set. Automatically creates parent directory (`mode: 0o700`).
- **Missing requirement / risk:** Without `BOOKINGS_DB_PATH` pointing to an attached persistent disk/volume on Render or Railway, every redeploy resets all appointments, slot locks, daily IP counters, and staff sessions. Must run strictly with **1 application instance/replica** (`min=1, max=1`, no horizontal scaling or NFS/SMB network mounts).

### 6. SQLite WAL & Backup Consistency (`server/bookingsDb.ts:135-138`)
- **Verified configuration:** `PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;`. Stores sidecar `-wal` and `-shm` files alongside main database file.
- **Requirement:** Standard file copies (`cp`/`rsync`/`tar`) while the server runs can miss buffered WAL frames or corrupt point-in-time snapshots. Backups must use SQLite's online backup API (`sqlite3 "$BOOKINGS_DB_PATH" ".backup '...'"` or `VACUUM INTO`) or stop the service cleanly first.

### 7. Session Persistence Across Restarts (`server/bookingsDb.ts:187-194, 528-557`, `server.ts:1165-1260`)
- **Verified configuration:** Active Desk sessions (`24h` TTL) store SHA-256-hashed session IDs (`desk_sessions`) in SQLite and verify HMAC-SHA256 signatures with `DESK_SESSION_SECRET`.
- **Requirement:** Sessions persist seamlessly across deploys/restarts **only** when both `DESK_SESSION_SECRET` stays constant and `BOOKINGS_DB_PATH` resides on persistent storage.

### 8. Production `Secure` Cookie Behavior (`server.ts:1132-1155`)
- **Verified configuration:** `shouldUseSecureCookie(req)` enforces `Secure` unconditionally when `NODE_ENV=production` (or `req.secure`), paired with `HttpOnly; SameSite=Lax; Path=/api/desk; Max-Age=86400`.
- **Requirement:** Public traffic must arrive over valid HTTPS; otherwise real non-loopback browsers refuse to store or send the `Secure` session cookie on `/api/desk/*`.

### 9. `PDF_SIGNING_SECRET` & `DESK_SESSION_SECRET` (`server.ts:77-96, 205-206`)
- **Verified configuration:** Both mandatory (`>= 32` characters) when `NODE_ENV=production`; startup throws `[SECURITY]` immediately if missing or too short.
- **Guidance:** Generate independent 32+ byte random secrets (`openssl rand -hex 32`). Never commit them or rotate unnecessarily: rotating `DESK_SESSION_SECRET` signs out active staff immediately; rotating `PDF_SIGNING_SECRET` invalidates legacy signed `/api/appointments/slip.pdf?token=...` URLs (DB-backed `/slip/:code/pdf` remains valid for 30 days via `slip_expires_at`).

### 10. `CLINIC_DESK_PASSCODE` Handling (`server.ts:1099-1121, 1262-1297, 1590-1656`)
- **Verified configuration:** In `NODE_ENV=production`, `/api/desk/setup` returns `404` and DB-claimed passcodes are ignored; omitting `CLINIC_DESK_PASSCODE` puts `/api/desk/*` into `'locked'` (`503`) with a startup `[SECURITY WARNING]`. Verified via SHA-256 + `crypto.timingSafeEqual`.
- **Requirement:** Must be set to a strong clinic-only passcode in production secrets prior to launch.

### 11. Health-Check Endpoint Suitability (`server.ts`)
- **Gap identified:** No `/healthz` or `/api/health` route exists.
  - `GET /` renders full HTML + SPA links (does not probe SQLite).
  - `GET /api/desk/auth-status` returns JSON (`200`), sets `no-store`, and `X-Robots-Tag: noindex`, but does not verify SQLite connectivity (`SELECT 1`).
- **Recommendation (awaiting approval):** Add an unauthenticated, cache-disabled `GET /healthz` returning `200 { ok: true, db: "ok" }` (or `503` on SQLite failure) without exposing PII or config secrets.

### 12. Graceful Shutdown & SQLite Connection Closure (`server.ts:1882-1886`, `server/bookingsDb.ts`)
- **Gap identified:** `server.ts` does not capture the `http.Server` returned by `app.listen()` or listen for `SIGTERM` / `SIGINT`; `server/bookingsDb.ts` never checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) or closes `DatabaseSync`.
- **Recommendation (awaiting approval):** Handle `SIGTERM` and `SIGINT` to stop accepting new connections (`server.close()`), run `PRAGMA wal_checkpoint(TRUNCATE)` and close `dbInstance.close()`, and exit cleanly within a safety timeout (`10s`).

### 13. HTTPS & Canonical-Origin Requirements (`server.ts:494-497, 550-608`)
- **Verified configuration:** Sends `Strict-Transport-Security: max-age=31536000; includeSubDomains` and `X-Frame-Options: DENY` in `NODE_ENV=production`. Rejects cookie mutations/cancellations whose browser `Origin` mismatches `PUBLIC_APP_URL`.
- **Requirement:** Edge reverse proxy must enforce HTTP -> HTTPS and canonical hostname (`www.` <-> apex) `301`/`308` redirects matching `PUBLIC_APP_URL`, and Google Maps API key HTTP referrer restrictions must whitelist `${PUBLIC_APP_URL}/*`.

### 14. Logging, Error Handling & Monitoring
- **Verified state:** Logs startup URL, DB retention init, WhatsApp/Twilio/Resend HTTP errors, and DB persistence exceptions (`console.log` / `console.warn` / `console.error`). No PII is logged on failure paths. Missing structured request logging, global Express error middleware `(err, req, res, next)`, and `unhandledRejection`/`uncaughtException` handlers. Note: Node 22+ emits informational `ExperimentalWarning` on stderr for `node:sqlite`.
- **Requirement:** Configure platform log retention + uptime monitor on health endpoint; never log request bodies containing `patientPhone`, `notes`, or `passcode`.

### 15. Database Backup & Restoration Procedures
- **Verified requirement:** No automated backup cron/script ships in repo yet. Must schedule periodic WAL-safe SQLite backups (`.backup` or `VACUUM INTO`), encrypt backups off-host (data contains patient PII: names, mobile numbers, ages, locations, clinical notes), retain aligned with clinic policy (`BOOKING_RETENTION_DAYS=90`), and test restoration before launch.

### 16. Git Readiness & Accidental Secret Exposure
- **Verified findings:**
  - **No `.git` directory exists** in `Workspace-AntiGravity-IDE`.
  - `.gitignore` excludes `.env`, `.env.*` (`!.env.example`), `node_modules/`, `dist/`, `/data/`, `*.sqlite*`, `*.db*`.
  - `.env.example` contains empty variable keys only; no `.env` file exists on disk.
  - **Workspace Bloat Warning:** Root contains `dental-3d-particles-4k.png` (`5.39 MB`), `krishna-dental-clinic-clean.zip` (`6.80 MB`), and `krishna-dental-clinic-updated-clean.zip` (`8.55 MB`), plus untracked legacy patterns (`metadata.json` / root zips) that would bloat a fresh Git push (~`20.7 MB`) unless moved out of the workspace or excluded prior to `git init`.

### 17. Deployment Rollback Strategy
- **Verified properties:** Content-hashed `/assets/*` bundles + `Cache-Control: no-store` on HTML ensure browsers fetch new/reverted frontend assets cleanly across deploys without stale cached chunks. Schema initialization uses `CREATE TABLE IF NOT EXISTS` (additive-safe).
- **Constraint:** If secrets (`PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`) stay stable, rolling back application code preserves all existing appointments and staff sessions on the persistent SQLite disk. Schema-breaking updates require pairing code rollback with a pre-deploy SQLite backup restore.

---

## 3. Provider Compatibility Matrix

| Capability / Requirement | Render (Web Service + Disk) | Railway (Service + Volume) | Linux VPS (Nginx/Caddy + systemd) |
| :--- | :--- | :--- | :--- |
| **Node `>= 22.13` Runtime** | Set via `engines.node` or `.node-version` | Railpack/Nixpacks respects `engines.node` (verify Node 22+) | Install Node `>= 22.13` LTS via NodeSource/fnm/nvm |
| **Persistent SQLite Disk** | Requires **paid** Persistent Disk (e.g. `/var/data`), **1 instance max** | Requires attached Railway Volume (e.g. `/data`), **1 replica** | Native local SSD (`/var/lib/krishna-dental/`), **1 process** |
| **Required `HOST` Binding** | `HOST=0.0.0.0` (Mandatory) | `HOST=0.0.0.0` (Mandatory) | `HOST=127.0.0.1` (Recommended behind Nginx/Caddy) |
| **`TRUST_PROXY` Calibration** | Confirm private edge subnet (`uniquelocal` / Render edge CIDR) | Confirm Railway edge proxy subnet & header stripping | Set `TRUST_PROXY=loopback` + Nginx `X-Forwarded-For $remote_addr` |
| **Zero-Downtime Rolling Deploy** | **Disabled** when Disk attached (brief swap outage on deploy) | Brief volume detach/attach swap during redeploy | Minimal ~1s restart with `systemd` graceful drain (`SIGTERM`) |
| **TLS / Canonical Redirects** | Managed HTTPS + Custom Domain redirect rules in dashboard | Managed HTTPS + custom domain DNS | Automated Let's Encrypt via Caddy / Certbot Nginx + `301` redirect |
| **WAL-Safe Off-Host Backups** | Cron Job / SSH / backup script dumping via `.backup` -> R2/S3 | Cron service/script dumping via `.backup` -> R2/S3 | Native `systemd.timer` + `sqlite3 .backup` -> encrypted off-site sync |
| **`devDependencies` Warning** | Default build keeps devDependencies unless pruned (`NPM_CONFIG_PRODUCTION=true` breaks `tsx`) | Verify build/start keeps `tsx` & `cross-env` or move to `dependencies` | Keep `tsx` & `cross-env` installed cleanly |

---

## 4. Complete Environment Variable Matrix

All variables below were verified directly in `server.ts`, `server/bookingsDb.ts`, `vite.config.ts`, `.env.example`, and `ClinicDirectionsMap.tsx`:

| Variable | Scope | Prod Required? | Default (if unset) | Validation / Production Constraints |
| :--- | :--- | :--- | :--- | :--- |
| `NODE_ENV` | Runtime + Build | **Yes** | `development` | Must be `production` (set by `npm start` / `npm run build`). |
| `HOST` | Runtime Server | **Yes (PaaS)** | `127.0.0.1` | Set **`0.0.0.0`** on Render/Railway; keep **`127.0.0.1`** behind local VPS Nginx/Caddy. |
| `PORT` | Runtime Server | Platform-set | `3000` | Injected automatically by Render/Railway (`PORT`). |
| `PUBLIC_APP_URL` | Runtime + Optional Build | **Yes** | *(Crashes prod)* | Strict pure HTTPS root origin (`https://domain.example`, no path/query/hash/creds). |
| `PDF_SIGNING_SECRET` | Runtime Auth | **Yes** | *(Crashes prod)* | High-entropy secret `>= 32` chars; keep stable across deploys. |
| `DESK_SESSION_SECRET` | Runtime Auth | **Yes** | *(Crashes prod)* | High-entropy secret `>= 32` chars; keep stable to preserve staff sessions. |
| `CLINIC_DESK_PASSCODE` | Runtime Auth | **Yes** | `locked` (`503`) | Strong staff passcode; Desk stays locked (`503`) if omitted in production. |
| `BOOKINGS_DB_PATH` | Runtime SQLite | **Yes (PaaS/VPS)** | `<cwd>/data/clinic-bookings.sqlite` | Point to persistent volume path (e.g. `/var/data/clinic-bookings.sqlite`). |
| `TRUST_PROXY` | Runtime Security | Recommended (after host picked) | `false` | Set verified `loopback` (VPS Nginx) or provider subnet (`uniquelocal`/CIDR) only after verification. |
| `BOOKING_RETENTION_DAYS` | Runtime SQLite | Optional | `90` | Clamped integer `7`–`3650` days before automatic record purge. |
| `VITE_GOOGLE_MAPS_API_KEY` | **Build-time** Client | Recommended | Fallback Maps link | Must be present during `npm run build`; restrict to `${PUBLIC_APP_URL}/*`. |
| `CLINIC_WHATSAPP_NUMBER` | Runtime Notification | Optional | Verified clinic default | Digits only (`91...`); used for generated click-to-WhatsApp links. |
| `WHATSAPP_PHONE_NUMBER_ID` | Runtime Notification | Optional | Disabled | Meta WhatsApp Cloud API automated clinic alert sender ID. |
| `WHATSAPP_ACCESS_TOKEN` | Runtime Notification | Optional | Disabled | Meta WhatsApp Cloud API bearer token (secret). |
| `WHATSAPP_API_VERSION` | Runtime Notification | Optional | `v27.0` | Sanitized `[A-Za-z0-9._-]+` Graph API version string; confirm current Meta version before deployment. |
| `TWILIO_ACCOUNT_SID` | Runtime Notification | Optional | Disabled | Alternative Twilio WhatsApp alert SID. |
| `TWILIO_AUTH_TOKEN` | Runtime Notification | Optional | Disabled | Alternative Twilio WhatsApp auth token (secret). |
| `TWILIO_WHATSAPP_FROM` | Runtime Notification | Optional | Disabled | Twilio verified WhatsApp sender number. |
| `RESEND_API_KEY` | Runtime Notification | Optional | Disabled | Optional Resend API key for clinic alert emails (secret). |
| `CLINIC_NOTIFY_EMAIL` | Runtime Notification | Optional | Disabled | Destination clinic email for automated booking alerts. |
| `CLINIC_NOTIFY_FROM_EMAIL` | Runtime Notification | Optional | `appointments@krishnadentalclinic.local` | Verified sender email address in Resend. |
| `DISABLE_HMR` | Dev Only | No | `false` | Not used in production (`npm start`). |

---

## 5. Missing Requirements & Deployment Blockers Summary

### Code-Level Gaps Recommended Before First Deploy (Awaiting Approval)
1. **Promote `tsx` and `cross-env` from `devDependencies` to `dependencies`** in `package.json` (so hosts running production dependency pruning do not break `npm start`), and pin `engines.node` cleanly with optional `.node-version`.
2. **Add Lightweight Health Endpoint (`GET /healthz`)** verifying HTTP liveness + SQLite read (`SELECT 1`) with `Cache-Control: no-store`.
3. **Add Graceful Shutdown (`SIGTERM` / `SIGINT`) + `closeBookingsDb()`** draining active Express connections cleanly and running `PRAGMA wal_checkpoint(TRUNCATE)` before closing SQLite.
4. **Add Safe Production Error Handler & Basic Structured Log Wrapper** ensuring uncaught Express errors return JSON/safe 500 without stack leaks or PII exposure.

### Infrastructure & Pre-Launch Blockers
1. **No Hosting Provider or Custom Domain Selected Yet:** Governs whether `HOST=0.0.0.0` vs `127.0.0.1` and exact `TRUST_PROXY` rules apply.
2. **No Persistent Volume & WAL Backup Job Provisioned:** Required before accepting real patient bookings.
3. **Git Initialization & Archive Cleanup:** Initialize clean Git repo after moving root `.zip` backups (`15.35 MB`) and unused `dental-3d-particles-4k.png` (`5.39 MB`) out of repo scope or excluding via `.gitignore` (with user approval).
4. **Secret Provisioning:** Generate production `PDF_SIGNING_SECRET`, `DESK_SESSION_SECRET`, and strong `CLINIC_DESK_PASSCODE` cleanly in host secret manager.
