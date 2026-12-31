# Phase 4A — Read-Only Security Review

**Review Date:** 2026-12-11  
**Mode:** Read-Only Audit (no source files modified, no secrets generated, no Git initialized, no deployment performed)  
**Target Files Inspected:** [server.ts](../server.ts), [server/bookingsDb.ts](../server/bookingsDb.ts)  
**Priority Scope:** Capability token exposure in centralized HTTP error logs, request/PII/credential logging hygiene, graceful shutdown races (`SIGTERM`/`SIGINT`), and process-level exception handlers.

---

## 1. Executive Verdict

**One HIGH-severity capability-token logging defect** was identified in the Phase 4A centralized Express error middleware (`server.ts:1922`), plus three **LOW** operational/lifecycle edge cases. Zero cookies, `Authorization` headers, request bodies, staff passcodes, session tokens, `?token=` query parameters, or direct patient PII fields are logged anywhere in [server.ts](../server.ts) or [server/bookingsDb.ts](../server/bookingsDb.ts).

---

## 2. Detailed Findings & Exact File References

### Finding 1 — **HIGH:** Booking Slip Capability Tokens (`:code`) Exposed via `req.path` in Centralized Error Logger
- **Locations:**
  - `server.ts:1908-1922` (Centralized Express error middleware)
  - `server.ts:1778-1835` (`/slip/:code`, `/slip/:code/pdf`, `/slip/:code/cancel` routes — specifically async `/slip/:code/pdf` at `1792-1802` wrapped by `asyncHandler`)
  - `server/bookingsDb.ts:335-337, 415-446` (`generateSlipCode()`, `getAppointmentBySlipCode()`)
- **Verified Behavior:**
  - `slip_code` is a 16-byte random base64url bearer capability token (`generateSlipCode()`). Anyone holding `/slip/:code`, `/slip/:code/pdf`, or `/slip/:code/cancel` can view full patient PII (`patientName`, `patientPhone`, `patientAge`, `patientGender`, `patientCity`, `patientState`, `visitReason`, `notes`), download the appointment PDF, or submit a self-cancellation.
  - When an exception occurs on `/slip/:code/pdf` (for instance, during PDF generation in `sendAppointmentSlipPdf`) or any middleware/route error handling path and forwards to centralized error middleware, `server.ts:1922` executes:
    ```ts
    console.error(`[HTTP ERROR] ${req.method} ${req.path} (${safeName})`);
    ```
  - Express sets `req.path` to the **resolved raw URL path containing the live capability token** (e.g., `/slip/<live-slipCode>/pdf`), writing an active bearer slip link straight into container/Render log streams.
  - *(Note: The query-string signed slip endpoint `GET /api/appointments/slip.pdf?token=...` at `server.ts:1837-1847` is **not** exposed by `req.path` because Express omits query strings from `req.path`, and `req.originalUrl` is never logged anywhere—`req.originalUrl` is only passed to `vite.transformIndexHtml()` in non-production dev mode at `server.ts:1875`.)*
- **Note on Record IDs (`/api/desk/appointments/:id`):**
  - `PATCH` (`1736`) and `DELETE` (`1761`) under `/api/desk/appointments/:id` also echo concrete `:id` values into `req.path` on errors; while authenticated and not unauthenticated bearer secrets, logging parameterized route templates avoids unnecessary ID correlation too.
- **Recommended Minimal Correction (Awaiting Approval):**
  Add a small helper in `server.ts` used exclusively by `server.ts:1922`:
  ```ts
  function getSafeLogPath(req: Request): string {
    if (typeof req.route?.path === 'string') {
      return `${req.baseUrl || ''}${req.route.path}`;
    }
    return req.path
      .replace(/^\/slip\/[^/]+(\/.*)?$/, '/slip/:code$1')
      .replace(/^\/api\/desk\/appointments\/[^/]+$/, '/api/desk/appointments/:id');
  }
  ```
  Replace `${req.path}` at `server.ts:1922` with `${getSafeLogPath(req)}`. Using `req.route?.path` emits `/slip/:code/pdf`, `/slip/:code/cancel`, and `/api/desk/appointments/:id`, while the fallback regex redacts capability tokens cleanly even when an error fires in pre-route middleware before `req.route` is populated.

---

### Finding 2 — **INFO (Verified Clean):** Cookies, Auth Headers, Request Bodies, Passcodes, Session Tokens & Patient PII Logging Check
Verified across every `console.*` call in `server.ts` and `server/bookingsDb.ts`:
- `server/bookingsDb.ts`: **0** `console.*` calls anywhere in file.
- `server.ts:1007-1009`, `1048-1050`, `1090-1095` (WhatsApp Cloud API, Twilio, Resend notification helpers): log only external HTTP status code or `err.message`; recipient phone numbers, clinic messages, slip URLs, tokens, and API credentials are never logged.
- `server.ts:1485` (`POST /api/appointments`): logs `err.message` on unexpected DB persistence errors (schema/SQLite messages), never `req.body` or patient fields.
- `server.ts:1908-1922` (Centralized HTTP error handler): never inspects or logs `req.headers`, `req.headers.cookie`, `authorization`, `req.body`, `passcode`, `kdc_desk_session`, or `err.stack` / `err.message`.
- `server.ts:1628`, `1669`: Passcode comparisons (`POST /api/desk/setup`, `POST /api/desk/login`) never log request payloads or passcodes.
- **Summary:** No cookies, session tokens, passcodes, `Authorization` headers, request bodies, or patient PII are logged. (Aside from `req.path` on `/slip/:code/*` addressed in Finding 1.)

---

### Finding 3 — **LOW:** Graceful Shutdown (`SIGTERM` / `SIGINT`) Race & Pre-Listen Window Audit
- **Locations:** `server.ts:1300-1313, 1882-2010`, `server/bookingsDb.ts:205-254`
- **Verified Protections:**
  1. **Idempotency:** `shutdownPromise` (`1942-1947`) guarantees duplicate signals (`SIGTERM` + `SIGINT` + `uncaughtException`) execute connection draining and database closure at most once.
  2. **Ordering (Active Requests Before DB Close):** `isShuttingDown = true` immediately causes `GET /healthz` to return `503` (`1334-1337`), `server.close()` stops accepting new TCP sockets while active requests finish, `server.closeIdleConnections()` evicts idle keep-alive sockets (`1980-1982`), and `closeBookingsDb()` (`PRAGMA wal_checkpoint(TRUNCATE)` + `instance.close()`) runs inside `finish()` **after** active requests finish (`1955-1978`).
  3. **Bounded Forced Exit:** `forceTimer` (`SHUTDOWN_DRAIN_TIMEOUT_MS = 8000`, `.unref()` at `1967-1974`) enforces an 8-second cap (`server.closeAllConnections()`, `finish(true)`, `process.exit(1)`), and a `finalized` boolean prevents race execution between `forceTimer` and `server.close`.
- **Minor Edge Cases Identified (Low Severity):**
  1. **Pre-`listen()` startup window:** `initBookingsDb()` runs at `server.ts:1300`, whereas signal listeners (`1988-2005`) are registered only after `app.listen()` at `1936`. If startup throws (e.g., missing `dist/index.html` at `1860`) or receives `SIGINT` before `app.listen()`, `startServer().catch(...)` (`2008-2010`) exits without calling `closeBookingsDb()`. Minimal fix: register signal/cleanup handler or invoke `closeBookingsDb()` inside `startServer().catch(...)`.
  2. **Timeout interaction with external notification `fetch()`:** Inside `POST /api/appointments` (`1521-1555`), outbound WhatsApp/email alerts use `fetch` without an explicit `AbortSignal.timeout(...)` — wait: slow upstream notification endpoints could stall request completion until hitting the 8-second `forceTimer` during shutdown (note `DatabaseSync` operations themselves already completed synchronously at `1433-1448`, so only in-flight HTTP response writing gets aborted).

---

### Finding 4 — **LOW:** `uncaughtException` & `unhandledRejection` Handler Audit
- **Locations:** `server.ts:1996-2010`
- **Verified Behavior:**
  - `process.on('unhandledRejection', ...)` (`1996-1999`): logs only `[PROCESS ERROR] Unhandled promise rejection (${safeName})` where `safeName` is `reason.name` (avoiding PII or token leakage).
  - `process.on('uncaughtException', ...)` (`2001-2005`): logs `[PROCESS ERROR] Uncaught exception (${safeName}); initiating shutdown.` and invokes `shutdownGracefully('uncaughtException', 1)` safely to drain and checkpoint/close SQLite.
- **Minor Observations (Low Severity):**
  1. **Keep-alive semantics on `unhandledRejection`:** Installing a custom `unhandledRejection` listener overrides Node's default exit-on-unhandled-rejection mode (`throw`). Because `asyncHandler` already routes async Express handler rejections cleanly into `next(err)`, keeping the server running on a stray background rejection avoids downtime, though fatal corrupted-state rejections will log rather than restart the process.
  2. **`startServer().catch()` full error print (`server.ts:2009`):** Prints `err` directly (`console.error('Failed to start server:', err)`). Safe against configured env secret values (never included in startup errors), though formatting `err.name` / `err.message` consistently matches line 2003.

---

## 3. Severity Summary Table

| ID | Severity | Finding | Exact Reference | Action |
| :--- | :---: | :--- | :--- | :--- |
| **SEC-4A-01** | **HIGH** | Error middleware logs unredacted `req.path`, exposing live `/slip/:code` capability tokens on route errors | [server.ts#L1922](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1922), [server.ts#L1792-L1802](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1792-L1802) | Implement `getSafeLogPath(req)` preferring `req.route?.path` + `/slip/:code` & `:id` fallback regex |
| **SEC-4A-02** | **LOW** | `initBookingsDb()` opens before `SIGTERM`/`SIGINT` & startup `.catch()` cleanup runs | [server.ts#L1300](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1300), [server.ts#L2008-L2010](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L2008-L2010) | Call `closeBookingsDb()` in `startServer().catch()` cleanly |
| **SEC-4A-03** | **LOW** | `unhandledRejection` logs only `err.name` and continues running without fail-fast exit | [server.ts#L1996-L1999](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1996-L1999) | Document as intentional or review fail-fast preference |
| **SEC-4A-04** | **INFO** | Cookies, Auth headers, passcodes, session tokens, `?token=` query params, request bodies, and patient PII are not logged | [server.ts#L1908-L1934](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts#L1908-L1934), [bookingsDb.ts](../server/bookingsDb.ts) | Verified clean |

---

*Read-only review complete. No code files, secrets, Git state, or Render configurations were modified or created. Awaiting approval before applying minimal fix `SEC-4A-01` (and optional `SEC-4A-02`).*
