# Clinic Desk Authentication Persistence Report

## 1. Root Cause
Previously, `ClinicDeskPage` (in both Dark and Light skins) held the staff bearer token solely in in-memory React state (`useState<string | null>(null)`), while `server.ts` returned `{ token, expiresAt }` only in JSON responses from `POST /api/desk/login` and `POST /api/desk/setup` without setting a persistent browser cookie or recording server-side sessions:
- Any normal browser reload (`F5` / hard refresh) reset React state cleanly, dropping `token` to `null` and forcing staff back to the `"Clinic Desk Sign In"` prompt.
- `GET /api/desk/auth-status` only reported passcode setup mode and did not report active session authentication.
- `"Lock Desk"` (`setToken(null)`) only cleared client state without revoking the session token on the server.

---

## 2. Files Changed

| File | Purpose of Change |
|---|---|
| [server/bookingsDb.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server/bookingsDb.ts) | Added SQLite `desk_sessions` table (`session_id_hash`, `expires_at`, `created_at` + expiry index), `createDeskSessionRecord`, `hasActiveDeskSession`, `revokeDeskSessionRecord`, and expired-session cleanup inside `purgeExpiredRecords()`. |
| [server.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/server.ts) | Added cookie parsing (`parseRequestCookies`), `HttpOnly`/`SameSite=Lax`/`Path=/api/desk` cookie setters/clearers (enforcing `Secure` in production / HTTPS and omitting it only on plain HTTP localhost dev), SQLite-backed `issueDeskToken()` / `verifyDeskToken()`, `extractDeskAuth()` (supporting both `HttpOnly` cookie and `Authorization: Bearer` for API compatibility), CSRF origin verification on cookie mutations, `authenticated` flag on `GET /api/desk/auth-status`, and `POST /api/desk/logout` session revocation. |
| [src/utils/bookingsApi.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/utils/bookingsApi.ts) | Added `authenticated` to `DeskAuthStatus`, switched Desk API calls to `credentials: 'same-origin'` with optional `token`, and added `logoutDesk()` calling `POST /api/desk/logout`. |
| [src/pages/ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/pages/ClinicDeskPage.tsx) | Replaced in-memory `token` state with server-backed `isAuthenticated` state hydrated from `/api/desk/auth-status`, added initial session-check loading state to avoid login flicker on refresh, wired `"Lock Desk"` to `logoutDesk()`, and cleared in-memory appointment rows on logout or `401` expiry. |
| [src/skins/light/pages/ClinicDeskPage.tsx](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/src/skins/light/pages/ClinicDeskPage.tsx) | Mirrored identical cookie-session authentication, refresh hydration, session-check loading state, and `Lock Desk` server logout behavior in the Light skin. |
| [tests/deskAuth.test.ts](file:///c:/Users/sivas/Documents/Workspace-AntiGravity-IDE/tests/deskAuth.test.ts) | Added automated end-to-end integration tests covering unauthenticated rejection (`401`), wrong passcode (`401`), cookie login + attributes, refresh & server-restart persistence, tampered/wrong-secret cookies, expired SQLite sessions, logout revocation for both cookie & bearer tokens, cross-origin CSRF rejection (`403`), and production `Secure` cookie flag enforcement. |

---

## 3. Security Decisions
1. **`HttpOnly` Cookie + Server-Side Session Storage (Zero Web Storage):** Authentication state uses `HttpOnly` cookie `kdc_desk_session` backed by SHA-256-hashed session IDs (`desk_sessions`) in SQLite plus HMAC-SHA256 (`DESK_SESSION_SECRET`) signatures. Zero passcodes or tokens are written to `localStorage`, `sessionStorage`, or React state (`ClinicDeskPage` tracks only `isAuthenticated` boolean).
2. **Least-Privilege Cookie Attributes:**
   - `HttpOnly` blocks client-side JavaScript (`document.cookie`) access.
   - `SameSite=Lax` mitigates cross-site request forgery while preserving same-origin navigation/refresh flows.
   - `Path=/api/desk` scopes the cookie strictly to Desk endpoints so public/patient endpoints never receive it.
   - `Secure` is always enabled when `NODE_ENV === 'production'` or `req.secure` is true, and omitted on non-HTTPS localhost development so `http://127.0.0.1:3000` / `http://localhost:3000` refreshes work reliably.
3. **True Server-Side Logout & Expiry:** `POST /api/desk/logout` verifies token ownership before deleting the session record from SQLite `desk_sessions` and issues `Max-Age=0` cookie deletion, immediately invalidating both cookie and legacy Bearer access. Expired sessions (`24h` TTL) are rejected even before SQLite pruning and cleaned automatically.
4. **CSRF & Proxy Protections Preserved:** Existing `trust proxy` hardening, `PUBLIC_APP_URL` checks, rate limits (`DESK_AUTH_MAX_ATTEMPTS = 12` / 15 min), scrypt password hashing, and production `'locked'` enforcement remain unchanged; cookie-authenticated `POST`/`PATCH`/`DELETE` requests also validate same-origin headers when `Origin`/`Referer` are present.

---

## 4. Test & Build Verification Results

- **`npm run lint` (`tsc --noEmit`):** Passed (`exit code 0`, `0` errors).
- **`npm run build` (`vite v8.4.2`):** Passed (`6.22s`, `exit code 0`, `1,946` modules transformed).
- **`npx tsx --test tests/deskAuth.test.ts`:** **Passed (`2/2` test suites, `0` failures, `9.18s`):**
  - Unauthenticated `GET`/`PATCH`/`DELETE /api/desk/appointments` -> `401`
  - Incorrect passcode on `/api/desk/login` -> `401`, no `Set-Cookie`
  - Valid passcode -> `200`, `HttpOnly`, `SameSite=Lax`, `Path=/api/desk`, `Max-Age=86400` (`Secure` omitted in dev, strictly present in `NODE_ENV=production`)
  - Refresh persistence via `Cookie` only & Express server restart persistence against same SQLite DB -> `authenticated: true`, `200` on protected APIs
  - Tampered / wrong-secret cookies -> `authenticated: false`, `401`, `Max-Age=0` cookie clear
  - Expired SQLite session -> rejected (`401`) and removed from `desk_sessions`
  - Logout (`POST /api/desk/logout`) -> invalidates SQLite session and rejects both old `Cookie` and old `Bearer` token (`401`)
  - Cross-origin cookie mutation (`Origin: https://evil.attacker`) -> `403` blocked
- **Static Web Storage Check (`Select-String` across `src/`):** Only `ThemeContext.tsx` references `localStorage` (`krishna_dental_theme`); zero auth tokens or passcodes exist in web storage.
- **Live Browser Verification (`http://127.0.0.1:3215/desk` on isolated scratch DB):** Confirmed sign-in error on wrong passcode (`401`), unlock dashboard (`200`), hard `page.reload()` persistence in both Dark and Light skins with `Sign In` hidden and zero `Authorization` headers, `"Lock Desk"` returning cleanly to `"Clinic Desk Sign In"`, and post-logout reload staying signed out with `/api/desk/appointments` returning `401` ([final_step_368.png](file:///C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/browser_evidence/7ff5fe2b-8b47-4c14-a8f4-306120615320/final_step_368.png)).

---

## 5. Remaining Limitations & Operational Notes
- **Server restart required for live instance:** If an older `npm run dev` instance was already running prior to these edits (e.g. on `http://127.0.0.1:3000`), restart it cleanly once so the running Express process loads the updated session routes and `desk_sessions` table.
- **Ephemeral `DESK_SESSION_SECRET` in local dev:** When `DESK_SESSION_SECRET` is omitted from `.env` in development, `server.ts` generates a fresh random HMAC secret per process start, so sessions do not survive full server restarts in unconfigured dev mode (though browser refreshes while running work cleanly, and setting `DESK_SESSION_SECRET` preserves sessions across restarts as verified in tests).
- **Fixed 24-hour session lifetime:** Sessions expire after `DESK_TOKEN_TTL_MS` (`24` hours) without sliding renewal; staff simply re-enter the passcode after 24 hours.
