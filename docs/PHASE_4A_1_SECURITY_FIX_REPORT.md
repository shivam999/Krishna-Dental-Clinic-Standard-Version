# Phase 4A.1 — Security Logging & Startup Cleanup Report

**Implementation Date:** 2026-12-11  
**Baseline Security Review:** [PHASE_4A_SECURITY_REVIEW.md](./PHASE_4A_SECURITY_REVIEW.md)  
**Scope:** Implemented `SEC-4A-01` and `SEC-4A-02`, reviewed/documented `SEC-4A-03`, and added automated regression coverage without changing booking rules, authentication, session logic, PDF slips, or self-cancellation behavior.  
**Deployment Status:** **NOT DEPLOYED** — No secrets generated, no Git repository initialized, and no Render service created.

---

## 1. Files Created & Modified

| File | Change |
| :--- | :--- |
| [server/securityLogging.ts](../server/securityLogging.ts) *(new)* | Added `getSafeLogPath(req)` and `createCentralizedErrorHandler(logError)` ensuring error logs output safe route templates cleanly without capability tokens, record IDs, query params, or stack traces. |
| [server.ts](../server.ts) | Replaced inline raw `req.path` error middleware with `createCentralizedErrorHandler()` (`SEC-4A-01`), and added `try/catch` startup failure cleanup closing `bookingsDb` & clearing `retentionTimer` cleanly while rethrowing the original error (`SEC-4A-02`). |
| [tests/securityLogging.test.ts](../tests/securityLogging.test.ts) *(new)* | Added 3 integration/unit tests covering all 8 required logging redaction and startup DB cleanup cases. |
| [docs/PHASE_4A_1_SECURITY_FIX_REPORT.md](./PHASE_4A_1_SECURITY_FIX_REPORT.md) *(this report)* | Implementation details, policy rationale, and full test results. |

---

## 2. Exact Implementation Details

### 2.1 `SEC-4A-01`: Safe Route Logging (`server/securityLogging.ts` & `server.ts`)
- **`getSafeLogPath(req)`:**
  1. Never accesses `req.originalUrl`, `req.url`, or `req.query`.
  2. When Express matches a route (`typeof req.route?.path === 'string'`), returns `${req.baseUrl || ''}${req.route.path}` (e.g., `/slip/:code/pdf`, `/slip/:code/cancel`, `/api/desk/appointments/:id`, `/api/appointments/slip.pdf`) with any `?`/`#` suffix stripped.
  3. When route metadata is unavailable (errors in pre-route middleware, `express.json()` parse/payload errors, or unmatched paths), strips `[?#].*$`, normalizes duplicate slashes, redacts `/slip/<token>` (preserving only fixed `/pdf` or `/cancel` suffixes and stripping any extra segments), and redacts `/api/desk/appointments/<id>` -> `/api/desk/appointments/:id`.
- **`createCentralizedErrorHandler()`:** Logs only `[HTTP ERROR] ${req.method} ${safePath} (${errTypeOrName})` with `Cache-Control: no-store` JSON (`400`/`413`/`500`) or plain text (`500`), zero stack traces or request payloads.

### 2.2 `SEC-4A-02`: Startup Failure SQLite Cleanup (`server.ts`)
- Wrapped `startServer()` body in `try / catch`, tracking `dbInitialized = false` -> `true` immediately after `initBookingsDb()`, plus `retentionTimer`.
- Wrapped `app.listen(PORT, HOST, ...)` in a startup promise listening once on `'error'` (such as `EADDRINUSE` / `EACCES` bind failure) so bind errors reject into `startServer()`'s `catch` block instead of bypassing cleanup.
- On any failure after `initBookingsDb()` succeeds, `catch` clears `retentionTimer`, invokes idempotent `closeBookingsDb()` (`PRAGMA wal_checkpoint(TRUNCATE)` + synchronous `instance.close()`, guarded by `dbClosedForShutdown`), logs `[STARTUP CLEANUP] Database closed after startup failure (walCheckpointed=..., dbClosed=...)`, and rethrows the original startup error to `startServer().catch(...)` (`process.exit(1)`).

### 2.3 `SEC-4A-03`: Process-Level Rejection Policy (Preserved & Documented)
- **Current behavior preserved (`server.ts`):**
  - All Express async route handlers (`POST /api/appointments`, `GET /slip/:code/pdf`, `GET /api/appointments/slip.pdf`) are wrapped by `asyncHandler`, forwarding any thrown/rejected promise into `createCentralizedErrorHandler()` -> safe HTTP `500` while preserving service availability.
  - `process.on('uncaughtException', ...)` logs only `[PROCESS ERROR] Uncaught exception (${safeName}); initiating shutdown.` and invokes `shutdownGracefully('uncaughtException', 1)` (draining active HTTP requests cleanly up to `8000 ms`, checkpointing WAL, closing SQLite, and exiting `1` so Render restarts cleanly from a potentially corrupted V8 state).
  - `process.on('unhandledRejection', ...)` logs `[PROCESS ERROR] Unhandled promise rejection (${safeName})` without calling `process.exit(1)`.
- **Rationale:** Because Express async routes are safely isolated via `asyncHandler` and notification failures inside WhatsApp/Twilio/Resend helpers already settle non-fatally, keeping `unhandledRejection` non-terminating avoids taking down active booking requests on the single Starter instance for an isolated stray background rejection, while genuine fatal synchronous/corrupted-state errors trigger `uncaughtException` graceful drain + Render auto-restart. Notice `err.name` avoids printing PII/tokens in process logs.

---

## 3. Verification Results (Executed After Final Edit)

All commands below were executed sequentially **after** all Phase 4A.1 edits completed:

1. **`npm run lint` (`tsc --noEmit`):** **PASS** (exit code `0`).
2. **`npm run build` (`vite build`):** **PASS** (`5.06s`, `1,944` modules, exit code `0`).
3. **`npx tsx --test tests/deskAuth.test.ts`:** **PASS** (`2/2` suites, `0` failures, `7.97s`).
4. **`npx tsx --test tests/securityLogging.test.ts`:** **PASS** (`3/3` tests, `0` failures, `3.79s`):
   - Verified `/slip/:code/pdf` & `/slip/:code/cancel` errors log `/slip/:code/pdf` & `/slip/:code/cancel` templates while omitting actual capability tokens.
   - Verified fallback redaction when `req.route` is undefined (`pre-route` errors, `express.json()` parse error, extra nested segments under `/slip/...`).
   - Verified `/api/desk/appointments/:id` redaction across both matched and pre-route errors.
   - Verified `?token=...` query strings on `/api/appointments/slip.pdf` and raw `getSafeLogPath` paths never appear in error logs.
   - Verified live `server.ts` malformed JSON against `/slip/<live-token>/cancel` logs `[HTTP ERROR] POST /slip/:code/cancel (entity.parse.failed)` without the live token.
   - Verified live `server.ts` startup failure after `initBookingsDb()` (`EADDRINUSE` port conflict) logs `[STARTUP CLEANUP] Database closed after startup failure (walCheckpointed=true, dbClosed=true)`, preserves `EADDRINUSE` in `Failed to start server:`, exits cleanly with code `1`, and leaves `-wal` at `0` bytes.
5. **Phase 4A Regression Suite (`verify-phase4a.cjs`, exit code `0`):**
   - `GET /healthz`: `200` (`Cache-Control: no-store`, `{"ok":true}`), `503` when DB closed.
   - Malformed JSON (`400`) & oversized payload (`413`) safely handled cleanly.
   - Booking (`201`, `kdc-1796957971109-ab19`), PDF (`200`, `24,039` bytes), Clinic Desk login/list/logout/revocation (`401`), self-cancel (`303`), and restart DB persistence (`600` persisted, cancelled `630` free) all passed.
   - Active `450 ms` request drained before WAL checkpoint (`0` bytes) and `closeBookingsDb()`; live `server.ts` `SIGTERM` and `SIGINT` handlers exited cleanly (`0`); isolated `npm ci --omit=dev` -> `npm start` served `GET /` (`200`) and `GET /healthz` (`200`).

---

## 4. Limitations & Non-Changes Check

- **Signal Delivery on Windows:** Windows host tests invoke `server.ts` signal handlers via `process.emit('SIGTERM')` / `process.emit('SIGINT')` because Win32 cross-process `SIGTERM` terminates processes immediately without invoking JS handlers; POSIX kernel `SIGTERM` timing remains for initial Render Linux staging verification.
- **Strict Non-Changes Confirmed:** No production secrets generated, no Git initialized, no Render service created or deployed, and existing booking rules, auth flows, cancellation, and PDF slip generation remain untouched.
