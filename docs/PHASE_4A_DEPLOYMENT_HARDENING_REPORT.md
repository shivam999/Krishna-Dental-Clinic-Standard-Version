# Phase 4A — Render Deployment Hardening Report

**Implementation Date:** 2026-12-11  
**Baseline References:** [AGENTS.md](../AGENTS.md), [DESIGN.md](../DESIGN.md), [RENDER_DEPLOYMENT_READINESS.md](./RENDER_DEPLOYMENT_READINESS.md), [RENDER_DEPLOYMENT_RUNBOOK.md](./RENDER_DEPLOYMENT_RUNBOOK.md)  
**Architecture Preserved:** React + Vite + Express + SQLite WAL (`NODE_ENV=production`), existing booking validation, authentication, PDF generation, self-cancellation, session security, and local dev workflow (`npm run dev`).  
**Deployment Status:** **NOT DEPLOYED** — No Git repository initialized, no production secrets generated or committed, and no Render service created.

---

## 1. Files Changed

| File | Summary of Change |
| :--- | :--- |
| [package.json](../package.json) | Moved `"cross-env"` (`^10.1.0`) and `"tsx"` (`^4.21.0`) from `devDependencies` to `dependencies`. Kept `scripts` and `"engines": { "node": ">=22.13" }` unchanged. |
| [package-lock.json](../package-lock.json) | Ran `npm install --package-lock-only` to align lockfile metadata so `npm ci --omit=dev` retains `cross-env` and `tsx` without altering package versions. |
| [.node-version](../.node-version) | Added `.node-version` specifying `22.13`. |
| [server/bookingsDb.ts](../server/bookingsDb.ts) | Added shutdown closure guard (`dbClosedForShutdown`), `checkBookingsDbHealth()` (`SELECT 1 AS ok`), and `closeBookingsDb()` (`PRAGMA wal_checkpoint(TRUNCATE)` + `db.close()`). |
| [server.ts](../server.ts) | Added unauthenticated `GET /healthz` (`200`/`503`, `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`), `asyncHandler` wrapper on async routes, centralized Express error-handling middleware, captured `http.Server` with idempotent `SIGTERM`/`SIGINT` connection draining (`8000 ms` bound timeout + `closeIdleConnections()`/`closeAllConnections()` -> `closeBookingsDb()`), and safe `unhandledRejection` / `uncaughtException` logging. |
| [docs/PHASE_4A_DEPLOYMENT_HARDENING_REPORT.md](./PHASE_4A_DEPLOYMENT_HARDENING_REPORT.md) | This implementation and verification report. |

---

## 2. Exact Implementation Details

### 2.1 Dependency Relocation & Node Version
- **`package.json` & `package-lock.json`:** Moved `"cross-env": "^10.1.0"` and `"tsx": "^4.21.0"` from `devDependencies` to `dependencies` so Render or `npm ci --omit=dev` environments keep both runtime tools required by `npm start` (`cross-env NODE_ENV=production tsx server.ts`).
- **`.node-version`:** Created with `22.13` to match `package.json` `engines.node` (`>=22.13` required for Node's built-in `node:sqlite`).

### 2.2 Health Endpoint (`GET /healthz` in `server.ts` & `server/bookingsDb.ts`)
- Registered unauthenticated `GET /healthz` returning `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`.
- Returns **HTTP `200`** (`{ "ok": true }`) only when `isShuttingDown === false` and `checkBookingsDbHealth()` confirms `SELECT 1 AS ok` succeeds against the active SQLite connection.
- Returns **HTTP `503`** (`{ "ok": false }`) during server shutdown draining or when SQLite fails/is closed. Exposes zero DB file paths, patient PII, credentials, stack traces, or internal configuration.

### 2.3 Graceful Shutdown & SQLite Lifecycle (`server.ts` & `server/bookingsDb.ts`)
- Captured `const server = app.listen(PORT, HOST, ...)` and registered `SIGTERM` and `SIGINT` handlers calling idempotent `shutdownGracefully(signal, exitCode)`.
- Shutdown sequence:
  1. Guards via `shutdownPromise` so duplicate signals reuse the single active shutdown promise.
  2. Sets `isShuttingDown = true` (flipping `GET /healthz` to `503`) and clears background `retentionTimer`.
  3. Stops accepting new TCP connections (`server.close(...)`) and closes idle keep-alive sockets (`server.closeIdleConnections()`), allowing active in-flight requests to finish normally before closing the database.
  4. Runs a bounded `8000 ms` fallback timer calling `server.closeAllConnections()` so hung clients cannot prevent exit indefinitely.
  5. Inside the post-drain completion callback, executes `closeBookingsDb()` (`PRAGMA wal_checkpoint(TRUNCATE)` followed by `instance.close()`, setting `dbClosedForShutdown = true`) before exiting cleanly.

### 2.4 Centralized Production Error Handling (`server.ts`)
- Added `asyncHandler` around `POST /api/appointments`, `GET /slip/:code/pdf`, and `GET /api/appointments/slip.pdf` so asynchronous rejections propagate to centralized Express error middleware.
- Added final Express error middleware `(err, req, res, _next)`:
  - Handles malformed JSON (`entity.parse.failed` -> `400`, `Cache-Control: no-store`) and oversized bodies (`entity.too.large` -> `413`, `Cache-Control: no-store`).
  - Logs only `[HTTP ERROR] <METHOD> <PATH> (<ErrorName>)` — never request bodies, headers, cookies, passcodes, tokens, or patient PII — and returns `{ error: "Internal server error." }` (or plain text outside `/api` / `/healthz`) with zero stack traces.
- Added `process.on('unhandledRejection')` and `process.on('uncaughtException')` handlers logging only the exception name and triggering bounded `shutdownGracefully('uncaughtException', 1)` on uncaught errors.

---

## 3. Verification Executed & Actual Results

All checks below ran **after** the final code edits using isolated temporary databases/directories and non-production test values:

### 3.1 Lint, Production Build & Desk Auth Integration Suite
- **`npm run lint` (`tsc --noEmit`):** **PASS** (exit code `0`).
- **`npm run build` (`vite build`):** **PASS** (exit code `0`, `6.57s`, `1,944` modules transformed).
- **`npx tsx --test tests/deskAuth.test.ts`:** **PASS** (`2/2` test suites, `0` failures, `12.11s`).

### 3.2 Phase 4A Runtime, Health, Signal, Persistence & Omit-Dev Suite (`verify-phase4a.cjs`)
- **Exit code:** `0` (`ok: true`)
- **`GET /healthz` Healthy:** HTTP `200`, `Cache-Control: no-store`, body `{"ok":true}`.
- **Centralized Error Middleware on Live `server.ts`:** Malformed JSON `POST /api/appointments` returned HTTP `400` (`Cache-Control: no-store`, zero stack trace); oversized payload (`20 KB`) returned HTTP `413`.
- **Booking, PDF, Self-Cancel & Clinic Desk Lifecycle:**
  - `POST /api/appointments` (`2026-12-12`, `10:00 AM – 10:30 AM`) -> HTTP `201` (`id: kdc-1796956756564-1381`).
  - `GET /slip/:code/pdf` -> HTTP `200`, valid `%PDF` (`24,039` bytes).
  - Clinic Desk login (`200`), appointment list (`200`, contains booked record), logout (`200`), post-logout `GET /api/desk/appointments` -> HTTP `401`.
  - Self-cancel (`POST /slip/:code/cancel` for `10:30 AM – 11:00 AM` test booking) -> HTTP `303`.
- **SQLite Restart Persistence:** Restarted production `server.ts` against the exact same `BOOKINGS_DB_PATH` -> `GET /api/appointments/availability?date=2026-12-12` retained confirmed slot `600` (`10:00 AM`) and kept cancelled slot `630` (`10:30 AM`) free.
- **`GET /healthz` `503` on DB Failure, Active Request Drain & WAL Checkpoint (`test-signal-drain.ts`):**
  - Simulated unhandled route throw returned HTTP `500` without leaking embedded test string or stack trace.
  - Triggered duplicate shutdown calls while a `450 ms` DB-backed request was active: `idempotentShutdownRuns === 1`, active request completed with `200` (`healthDuringActive.ok === true`) before `closeBookingsDb()` ran.
  - Post-closure `GET /healthz` returned HTTP **`503`** (`Cache-Control: no-store`, `{"ok":false}`), and `-wal` file measured **`0` bytes** after `PRAGMA wal_checkpoint(TRUNCATE)`.
- **`SIGTERM` & `SIGINT` Handlers on Live `server.ts`:** Pre-signal `/healthz` returned `200`; triggering `SIGTERM` and `SIGINT` cleanly logged `[SHUTDOWN] Received SIGTERM` / `[SHUTDOWN] Received SIGINT`, completed drain (`forced=false, walCheckpointed=true, dbClosed=true`), and exited with code `0`.
- **Production-Only `npm start` (`npm ci --omit=dev`):** Executed in isolated directory with `package.json`, `package-lock.json`, `dist/`, `server.ts`, `server/`, `public/`, `.node-version`, `src/utils/`, and `src/data/`: confirmed `typescript` & `autoprefixer` were absent while `tsx` & `cross-env` were installed, and `npm start` served `GET /` (`200`) and `GET /healthz` (`200`).

### 3.3 Notes on Test Conditions (Honest Constraints)
1. **Windows vs Linux Signal Delivery:** Because this workstation runs Windows (where cross-process `SIGTERM` terminates immediately via Win32 `TerminateProcess` without running JS handlers), `server.ts`'s `SIGTERM` and `SIGINT` handlers were invoked directly inside live `server.ts` test processes via `process.emit('SIGTERM')` and `process.emit('SIGINT')`; kernel-dispatched `SIGTERM` timing on Linux containers (Render) should be verified on initial staging deploy.
2. **Error Handler Coverage:** Malformed JSON (`400`) and oversized payloads (`413`) ran against the live `server.ts` middleware; generic uncaught `500` masking was verified against an isolated Express harness matching `server.ts`'s error handler rather than mutating a live clinic route to throw.

---

## 4. Remaining Render-Specific Configuration Tasks

No Git initialization or Render deployment was performed. Before going live on Render (`Starter`, `0.5 CPU / 512 MB RAM` + `1 GB` Persistent Disk):
1. Move root archive `.zip` files and `dental-3d-particles-4k.png` out of the Git working tree, then initialize Git cleanly and push to your remote repository.
2. Create the Render Web Service (`Starter`, `Instances = 1`, `Build Command: npm ci && npm run build`, `Start Command: npm run start`, `Health Check Path: /healthz`) with a `1 GB` Persistent Disk mounted at `/var/data`.
3. Provision production environment variables in Render Dashboard: `NODE_ENV=production`, `HOST=0.0.0.0`, `PUBLIC_APP_URL=https://<service>.onrender.com`, `BOOKINGS_DB_PATH=/var/data/clinic-bookings.sqlite`, `BOOKING_RETENTION_DAYS=90`, independent 32+ byte `PDF_SIGNING_SECRET` & `DESK_SESSION_SECRET`, strong `CLINIC_DESK_PASSCODE`, optional `VITE_GOOGLE_MAPS_API_KEY` (restricted to `https://<service>.onrender.com/*`), and initial `TRUST_PROXY=false`.
4. After initial Render boot, inspect Render's live ingress socket peer IP and `X-Forwarded-For` format, then configure and test the verified `TRUST_PROXY` setting before opening bookings to patients.

---

## 5. Explicit Confirmation

- **No Git repository was initialized.**
- **No Render service was created and no deployment occurred.**
- **No production secrets were generated, committed, or exposed.**
- **All backup `.zip` archives and existing assets remain untouched.**
