# Phase 3D — Production Readiness, Performance Benchmarking & UX Quality Audit

**Project:** Krishna Dental Clinic (`Workspace-AntiGravity-IDE`)  
**Audit Date:** 2026-12-11  
**Mode:** Read-Only Verification (`NODE_ENV=production` build + live production server benchmark)  
**Scope:** Vite 6 + React 19 + TypeScript + Tailwind CSS v4 + Express (`server.ts`) + SQLite (`server/bookingsDb.ts`) across **Dark Obsidian** (`src/`) and **Light Clinical Teal** (`src/skins/light/`) skins.  

---

## 1. Executive Summary

The application builds cleanly (`2.58 MB` `dist/`, zero `tsc --noEmit` errors, zero Vite warnings after Phase 3C) and demonstrates strong baseline Core Web Vitals, clean security headers, functional booking validation, PDF slip generation, and cookie-backed Desk session persistence across browser refreshes.

However, live production verification (`NODE_ENV=production` via `npm run start` against an isolated SQLite database and real headless Chromium + Playwright runs) identified **specific production deployment blockers and UX/functional issues** that must be reviewed and approved before production launch:

- **Critical / Blocker (Deployment & Session Sign-Out Bug):** Strict same-origin enforcement (`isSameOriginPost()` in `server.ts:550-585`) compares the browser `Origin`/`Referer` strictly against `PUBLIC_APP_URL`. While appropriate for enforcing a single canonical HTTPS origin, **`POST /api/desk/logout` silently fails on non-2xx in `logoutDesk()` (`src/utils/bookingsApi.ts:243-250`) and `handleLockDesk()` (`src/pages/ClinicDeskPage.tsx:152-160` & `src/skins/light/pages/ClinicDeskPage.tsx:152-160`) immediately re-polls `loadAuthStatus()`, which reverts the UI back to unlocked (`authenticated: true`) whenever `POST /api/desk/logout` returns `403`.** Any staging URL, preview host, local `npm run start` check, or dual-hostname setup (`apex` + `www`) where `Origin` differs from `PUBLIC_APP_URL` leaves staff unable to lock the Desk cleanly and blocks `PATCH`/`DELETE` Desk actions and `POST /slip/:code/cancel` with HTTP `403`.
- **High (Operational Deployment Blockers):**
  1. Missing mandatory production cache headers (`max-age=0` on hashed `/assets/*` via `express.static(distDir, { index: false })` at `server.ts:1798`).
  2. Default `TRUST_PROXY=false` (`server.ts:100-145, 1265`): if deployed behind Nginx, Cloudflare, Load Balancer, or PaaS without confirming proxy CIDRs in `TRUST_PROXY`, all visitors share the proxy socket IP and hit `MAX_DAILY_BOOKINGS_PER_IP = 3` (`server.ts:212, 1341-1343`) clinic-wide.
  3. Default theme mismatch between documentation (`AGENTS.md`, `DESIGN.md` specify Dark Obsidian `#030303` as default) and `public/theme-init.js:3-12` (defaults to `'light'` unless OS prefers dark).
- **Medium / Low:** 360px Mobile Session label truncation on `#booking` (`Morning Session`), `370 ms` artificial navigation delay from `globalButtonPress.ts` (`REPLAY_DELAY_MS = 370`), hash-fragment routing limiting SEO indexing to `/` in `/sitemap.xml`, `#shoutout` empty wall with session-only state claiming `"live on the wall above"`, missing password visibility toggle in Clinic Desk auth, and minimal text `<Suspense>` loading fallback (`src/App.tsx:266-275`).

---

## 2. Benchmark Environment & Lighthouse Availability Status

### 2.1 Why 0–100 Numeric Lighthouse Scores Are Not Reported
Neither `lighthouse` CLI nor `~/.cache/jury` (`playwright` / `axe-core`) is installed in the local workspace or global Node toolchain (`package.json` contains no Lighthouse or automated test scripts). Consistent with Phase 3D constraints (*"Do not modify files during the initial audit. Do not add dependencies."*), no packages were installed and **synthetic or estimated Lighthouse 0–100 scores are intentionally omitted**.

Instead, full production benchmarking was executed directly against a running production server (`NODE_ENV=production`, `HOST=127.0.0.1`, `PORT=4400`, `PUBLIC_APP_URL=https://clinic.example`, `CLINIC_DESK_PASSCODE=phase3d-audit-passcode`, isolated scratch SQLite DB) using:
1. **Headless Chrome + CDP Performance/Web Vitals Harness (`cdp-benchmark.cjs`):** Cold desktop (`1440×900`), throttled 4x-CPU mobile (`390×844`), DOM overflow/clipping, image integrity, accessibility labels, heading hierarchy, and interaction timing (`PerformanceEventTiming`).
2. **Interactive Chromium Playwright QA (`Viewport Layout Verifier`):** Live form submission, validation alerts, PDF download verification, Clinic Desk unlock/reload/lock cycle, and visual inspection across `360px`, `390px`, `768px`, and `1440px` in Dark & Light themes.
3. **Production HTTP Header & Route Verification:** Response status codes, `Content-Security-Policy`, `HSTS`, `Cache-Control`, `/robots.txt`, `/sitemap.xml`, `/desk`, and API endpoints.

### 2.2 Baseline Build & Typecheck Status
- `npm run lint` (`tsc --noEmit`): **0 errors** (verified in Phase 3C prior to read-only Phase 3D run).
- `npm run build` (`vite build`): **2.58 MB** `dist/`, **0** Vite `__dirname` warnings (verified in Phase 3C; static assets verified on disk during Phase 3D).

---

## 3. Core Web Vitals & Performance Benchmarks (Measured Chrome CDP)

| Metric | Desktop Cold (`1440×900`) | Mobile (`390×844`, 4x CPU Throttle) | Target Threshold | Status |
| :--- | :--- | :--- | :--- | :--- |
| **TTFB** | `157 ms` | — | ≤ `800 ms` | Pass |
| **FCP** | `1368 ms` | `1204 ms` | ≤ `1800 ms` | Pass |
| **LCP** | `1848 ms` (`<img>` `dr_sarvan_hero_teal_1796552787942-DoSBTIvq.webp`, `149,898` size metric) | `1588 ms` (`<H1>`) | ≤ `2500 ms` | Pass |
| **CLS** | `0.0014` | `0` | ≤ `0.10` | Pass |
| **DOM Content Loaded / Load** | `698 ms` / `698 ms` | `domComplete: 593 ms` | — | Pass |
| **Long Tasks Count** | `3` | `3` | — | Acceptable (initial hydration/chunk parse) |
| **Initial Cold Transfer** | `498.9 KB` (`12` resources) | — | — | Good |
| **Loaded Font Faces** | `46` | — | Minimize unused weights | Watch (Google Fonts variable subsets) |
| **Raw Input Event Latency** | `24 ms` (`click`) – `48 ms` (`pointerdown`/`mouseover`) | — | ≤ `200 ms` (INP) | Pass |
| **End-to-End Nav Click Latency (`clickNavMs`)** | **`667 ms`** (`globalButtonPress.ts` `370 ms` replay delay + lazy chunk) | — | ≤ `200 ms` perceived response | **Needs Improvement (UX Delay)** |

### Key Performance Observations
1. **Perceived Interaction Lag (`667 ms`):** While browser-level `PerformanceEventTiming` duration on click is `24 ms` (`48 ms` pointerdown), `src/utils/globalButtonPress.ts:3` sets `REPLAY_DELAY_MS = 370`, canceling the original click and replaying `.click()` `370 ms` later (`triggerDelayedNavigation()`, lines 94–110) before the lazy route chunk is even requested. Combined with lazy chunk fetch + `<Suspense>` fallback (`src/App.tsx:266-275`), route transitions take ~`667 ms` on localhost (longer on mobile 3G/4G networks).
2. **Zero HTTP Caching on Immutable Hashed Bundles:** `server.ts:1798` uses `app.use(express.static(distDir, { index: false }))` with Express defaults (`max-age=0`). Repeat visitors re-validate hashed JS/CSS/WebP assets on every session instead of caching `/assets/*` with long `max-age` + `immutable`.

---

## 4. Visual Evidence (Host-Verified Production Capture)

Browser subagent (`Viewport Layout Verifier`) tested `http://127.0.0.1:4400/` across `360×800`, `390×844`, `768×1024`, and `1440×900` in Dark and Light modes with **zero console errors**, **zero broken images**, and **zero horizontal document overflow** (`360px` Home `bodyWidth = 344.67px <= 360px`; `390px` Home `bodyWidth = 374.67px <= 390px`; `768px` Light `/desk` `docSw = 753px <= 768px`).

- **Host-Verified Screenshot (`final_step_413.png` — Light Theme Clinic Desk, `768×1024` Tablet):**  
  Path: `C:/Users/sivas/.gemini/antigravity/brain/4a28f77a-a57d-4087-b02b-d4ff6c7959c2/browser_evidence/7ff5fe2b-8b47-4c14-a8f4-306120615320/final_step_413.png`  
  **Verified visual elements:** Top clinic hours bar renders cleanly on one row; mobile hamburger button, doctor emblem, brand title (`Krishna Dental Clinic`), theme icon button, phone pill (`099486 04141`), and staff portal button align without clipping; staff hero (`Clinic Desk Bookings`), view filters (`Selected Day | Upcoming | All`), date input (`11 - 12 - 2026`), action buttons (`Refresh`, `Export CSV`, `Lock Desk`), and the 2×2 KPI summary grid (`CONFIRMED`, `COMPLETED`, `CANCELLED`, `DATA RETENTION 90 days`) render cleanly with crisp contrast.

---

## 5. Multi-Viewport, Theme & Functional Verification Summary

### 5.1 Responsive Layouts (`360px`, `390px`, `768px`, `1440px`)
- **Document Overflow:** `docOverflow: false` across all tested routes (`#home`, `#vision`, `#awards`, `#booking`, `#shoutout`, `/desk`) at `360px`, `390px`, `768px`, and `1440px`.
- **360px Mobile Defect — Booking Session Selector Truncation:** At `360×800` in both Light and Dark themes on `#booking`, the Session `<button>` (`Morning Session 9:00 AM – 1:00 PM`) clips the session title (`"Morning Session"`, `scrollWidth: 123px > clientWidth: 111px`) in `src/components/AppointmentBookingForm.tsx:1494` and `src/skins/light/components/AppointmentBookingForm.tsx:1494` because `.hoursLabel` carries `shrink-0` on the same horizontal row.
- **768px Tablet Note — Awards Card Author Label Clipped by 5px:** At `768×1024` on `#awards`, `Dr. Saravan Kumar Vemula` span measured `scrollWidth: 156px > clientWidth: 151px` (`8` card instances in CDP DOM scan). Does not break card grid or cause page overflow, but merits `text-wrap`/flex refinement.
- **Default Theme Resolved on Cold First Visit:** Cold Chromium load (fresh profile, OS light mode) resolved `"theme": "light"` via `public/theme-init.js:4-12`, whereas `AGENTS.md` and `DESIGN.md` document Dark Obsidian (`#030303`) as the default theme unless intentionally changed.

### 5.2 Appointment Booking Flow & Validation (`#booking`)
- **Client Validation:** Submitting empty `#booking` form displays accessible `[role="alert"]` (`"Please enter the patient full name."`).
- **Live E2E Booking (`POST /api/bookings`):** Synthetic booking (`Phase3D QA Patient`, `9876543299`, `12/12/2026`, `Morning Session`) succeeded with **HTTP `201`**, assigned slot `9:00 AM – 9:30 AM`.
- **PDF Appointment Slip:** Triggering PDF export downloaded valid PDF `Krishna-Dental-Appointment-2026-12-12.pdf` (`23,752` bytes, `application/pdf`).

### 5.3 Clinic Desk Authentication & Session Handling (`/desk`)
- **Reload Persistence (`PASS`):** Unlocking `/desk` with `CLINIC_DESK_PASSCODE` returned `200`, set `HttpOnly; SameSite=Lax; Secure` cookie, and survived full `page.reload()` (`authenticated: true` in `/api/desk/auth-status`, Desk remained unlocked).
- **Lock Desk / Cross-Origin Mismatch (`FAIL IN NON-MATCHING ORIGIN`):** Clicking `"Lock Desk"` triggered `POST http://127.0.0.1:4400/api/desk/logout` (with `origin: "http://127.0.0.1:4400"`, `sec-fetch-site: "same-origin"`), which returned **HTTP `403`** (`{"error":"Cross-origin logout requests are not allowed."}`) because `PUBLIC_APP_URL` was `https://clinic.example`. `logoutDesk()` ignored the `403`, and `handleLockDesk()` immediately called `loadAuthStatus()`, which snapped the UI back into unlocked Desk state while leaving the session active.

### 5.4 Accessibility & Keyboard Navigation
- Skip link (`#main-content`), heading order on checked public routes (`headingJump: false` on Home, Vision, Awards, Booking), `unlabeledBtns: 0`, and `brokenImgs: []` all passed in Chrome CDP checks.
- Note from code inspection (`src/pages/ClinicDeskPage.tsx:346-356`): `ClinicDeskPage` (`type="password"`) lacks a show/hide passcode toggle button for touchscreen/tablet staff typing passcodes.
- Note from code inspection (`src/pages/ShoutOutPage.tsx:241-325, 438`): `INITIAL_SHOUTOUTS` is empty (no pre-populated or backend-persisted database backing yet), renders an empty card grid without an empty-state callout, and states `"Thank you for your shoutout! It is now live on the wall above"` even though submissions are session-only React state that disappear on refresh.

### 5.5 SEO Metadata, Sitemap & Structured Data
Verified via direct HTTP inspection against `http://127.0.0.1:4400`:
- `GET / -> 200`: `<meta name="robots" content="index,follow" />`, `<link rel="canonical" href="https://clinic.example/" />`, valid JSON-LD (`jsonLdValid: true`).
- `GET /desk -> 200`: `X-Robots-Tag: noindex, nofollow`, HTML contains `<meta name="robots" content="noindex,nofollow" />`. Note: `/desk` HTML still injects `<link rel="canonical" href="https://clinic.example/" />` (minor; `noindex,nofollow` overrides indexing).
- `GET /robots.txt -> 200`: `Allow: /`, `Disallow: /desk`, `Disallow: /api/`, `Disallow: /slip/`, `Sitemap: https://clinic.example/sitemap.xml`.
- `GET /sitemap.xml -> 200`: Contains single entry `<loc>https://clinic.example/</loc>` because public sub-views (`#treatments`, `#awards`, `#vision`, `#shoutout`, `#booking`) are hash routes rather than crawlable path URLs.

### 5.6 Production Security & Deployment Configuration
Verified HTTP response headers on `GET /`:
- `Content-Security-Policy`: `default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; script-src 'self' https://maps.googleapis.com https://maps.gstatic.com; ...` (`'unsafe-inline'` removed from `script-src` in production).
- `Strict-Transport-Security`: `max-age=31536000; includeSubDomains`
- `X-Frame-Options`: `DENY`
- `X-Content-Type-Options`: `nosniff`
- `Referrer-Policy`: `strict-origin-when-cross-origin`
- `/api/desk/auth-status`: `Cache-Control: no-store`, `X-Robots-Tag: noindex, nofollow`.

---

## 6. Prioritized Issues & Exact File References

### Critical
1. **Silent `logoutDesk()` failure + `handleLockDesk()` UI snap-back when `POST /api/desk/logout` returns `403` (or non-2xx)**
   - **Files:** `src/utils/bookingsApi.ts:243-250`, `src/pages/ClinicDeskPage.tsx:152-160`, `src/skins/light/pages/ClinicDeskPage.tsx:152-160`, `server.ts:550-585, 1603-1624`.
   - **Evidence:** When browser `Origin` (`http://127.0.0.1:4400`) differs from `PUBLIC_APP_URL` (`https://clinic.example`), `POST /api/desk/logout` rejects cookie-authenticated logout with HTTP `403`. `logoutDesk()` swallows the error (`void`), and `handleLockDesk()` immediately calls `loadAuthStatus()`, which sees `authenticated: true` and keeps Desk unlocked—even though the staff member explicitly clicked **Lock Desk**. Furthermore, any real deployment accessible by two hostnames (e.g., `www.` + apex) or behind an unaligned staging domain hits `403` on logout, `PATCH`/`DELETE /api/desk/appointments/:id`, and `POST /slip/:code/cancel`.
   - **Recommended Fix:**
     1. Never block a staff user from clearing their own session or surface a silent failure: have `logoutDesk()` return `{ ok, status, error }` and display an explicit error if logout fails rather than silently reverting Desk back to unlocked.
     2. Ensure `PUBLIC_APP_URL` in production strictly matches the canonical served hostname (and configure HTTP 301 redirect from alternate hostnames such as `www.` to `PUBLIC_APP_URL` at edge/proxy), OR support an explicit `ADDITIONAL_ALLOWED_ORIGINS` allowlist / CSRF token pattern if multiple origins are ever required. Even more safely: if cookie auth + `Sec-Fetch-Site: same-origin` / exact origin check is kept, always redirect all secondary hostnames to `PUBLIC_APP_URL`.

### High
2. **Missing Long-Lived Immutable Cache Headers for Production Hashed Assets**
   - **Files:** `server.ts:1796-1798`
   - **Evidence:** `app.use(express.static(distDir, { index: false }))` serves `/assets/*.js`, `/assets/*.css`, and `/assets/*.webp` with default `max-age=0` rather than long cache lifetimes, forcing repeat re-validation and wasting bandwidth on repeat patient visits.
   - **Recommended Fix:** Configure separate static handling for Vite's content-hashed `dist/assets` directory (`maxAge: '365d', immutable: true`) while keeping `index.html`, `/desk`, and API/slip responses at `no-store` / `no-cache`.

3. **Proxy Trust / IP Rate-Limit Shared Bucket Risk Behind Hosting Proxy**
   - **Files:** `server.ts:100-145, 212, 1265, 1341-1343`
   - **Evidence:** Safe default `TRUST_PROXY=false` treats socket `req.ip` as client IP. If deployed behind a reverse proxy (Cloudflare, Nginx, AWS ALB, Cloud Run, Render) without explicitly setting `TRUST_PROXY` to the verified proxy CIDR/hop configuration, every booking uses the proxy IP and **3 total bookings per day across the entire clinic** will trigger `429` `MAX_DAILY_BOOKINGS_PER_IP` lockouts.
   - **Recommended Fix:** Keep `TRUST_PROXY=false` in code, and treat verifying and setting `TRUST_PROXY` (plus proxy header stripping) as a mandatory pre-launch DevOps checklist item once hosting is chosen.

4. **Default Theme Discrepancy (`theme-init.js` vs `AGENTS.md` / `DESIGN.md`)**
   - **Files:** `public/theme-init.js:3-12`, `AGENTS.md`, `DESIGN.md`
   - **Evidence:** `AGENTS.md` and `DESIGN.md` specify the **dark obsidian theme** (`#030303`) as the default clinic aesthetic, whereas `public/theme-init.js:4` initializes `var theme = 'light'` unless `prefers-color-scheme: dark` is matched (verified in CDP: `"theme": "light"` on first cold load).
   - **Recommended Fix:** Align `public/theme-init.js` (and `index.html` fallback styles) to `'dark'` if Dark Obsidian is intended as the first-paint default, OR explicitly document `'light'` as first-paint default in `AGENTS.md` and `DESIGN.md` after product owner confirmation.

### Medium
5. **360px Mobile Booking Session Button Truncation (`Morning Session`)**
   - **Files:** `src/components/AppointmentBookingForm.tsx:1493-1501`, `src/skins/light/components/AppointmentBookingForm.tsx:1493-1501`
   - **Evidence:** Measured in Chrome CDP at `360×800` on `#booking`: `<span className="font-medium truncate">Morning Session</span>` clipped horizontally (`scrollWidth: 123px > clientWidth: 111px`) in both Dark and Light skins because hours `9:00 AM – 1:00 PM` uses `shrink-0` inline.
   - **Recommended Fix:** Allow graceful `flex-wrap` inside the button trigger on narrow viewports (`< 380px`) or tighten gap/font-size slightly below `sm:` so both `"Morning Session"` and `"9:00 AM – 1:00 PM"` remain legible untruncated.

6. **Global `370 ms` Navigation Delay from `globalButtonPress.ts`**
   - **Files:** `src/utils/globalButtonPress.ts:1-3, 94-110`
   - **Evidence:** `REPLAY_DELAY_MS = 370` pauses every internal navigation and external link click for `370 ms` before dispatching `.click()`, pushing measured desktop route navigation latency (`clickNavMs`) to `667 ms` despite `24 ms` input responsiveness.
   - **Recommended Fix:** Shorten `REPLAY_DELAY_MS` (e.g., `140–180 ms` paired with faster CSS press feedback, or instant SPA state transition accompanied by non-blocking release animation) so interactions retain tactile press feel without sluggish navigation.

7. **Hash-Based Routing Limits Multi-Page SEO Indexing**
   - **Files:** `server.ts:1275-1305`, `src/App.tsx` (hash routing)
   - **Evidence:** `/sitemap.xml` lists only the root URL (`/`), meaning Treatments, Vision, Awards, and Booking pages are not independently indexed by search engines.
   - **Recommended Fix (Optional / Future):** Keep hash routing for stability in this release, or schedule future migration to History API routes (`/treatments`, `/booking`, etc.) with SSR/head updates when SEO expansion is prioritized.

8. **`#shoutout` Empty State & Misleading Persistence Copy**
   - **Files:** `src/pages/ShoutOutPage.tsx:241-325, 438` (and Dark/Light mirror)
   - **Evidence:** `INITIAL_SHOUTOUTS` is empty (`0` items), so visitors see tabs above a completely blank wall and submitting a shoutout claims `"It is now live on the wall above"` when data only persists in transient React memory until refresh.
   - **Recommended Fix:** Render a clean, honest empty-state panel when `visibleShoutouts.length === 0` inviting first submissions/verified clinic stories, and clarify submission copy (`"Added to your view for this session"` until clinic moderation/persistence is enabled) unless database persistence for shoutouts is explicitly approved.

### Low
9. **768px Tablet Awards Subtitle Width Clipped by 5px**
   - **Files:** `src/pages/AwardsPage.tsx`, `src/skins/light/pages/AwardsPage.tsx` (CDP evidence at `tablet-768`)
   - **Evidence:** `"Dr. Saravan Kumar Vemula"` badge span reported `scrollWidth: 156px > clientWidth: 151px` (`8` cards). Allow wrapping or `min-w-0` spacing adjustment on tablet cards.

10. **Clinic Desk Passcode Visibility Toggle & Minimal Route Fallback**
    - **Files:** `src/pages/ClinicDeskPage.tsx:346-356`, `src/skins/light/pages/ClinicDeskPage.tsx:346-356`, `src/App.tsx:266-275`
    - **Evidence:** Desk passcode field has no Eye/EyeOff toggle; lazy route `<Suspense fallback={...}>` renders plain unstyled text `"Loading page…"` while async route chunks load.
    - **Recommended Fix:** Add an accessible show/hide toggle (`aria-label` + `aria-pressed`) on Clinic Desk passcode inputs and style `<Suspense>` fallback with centered surface token padding matching both themes.

---

## 7. Production Deployment Blockers Checklist

Before deploying `npm run start` (`NODE_ENV=production`) to a public environment, **every item below must be confirmed**:

| # | Blocker / Requirement | Verification / Required Action |
| :--- | :--- | :--- |
| **1** | **Required Environment Secrets (`server.ts:78-96, 155, 200`)** | Set `PUBLIC_APP_URL` (`https://exact-public-domain`), `PDF_SIGNING_SECRET` (≥32 chars random), `DESK_SESSION_SECRET` (≥32 chars random), and `CLINIC_DESK_PASSCODE` (strong staff passcode). Server refuses startup or locks `/desk` without them. |
| **2** | **Canonical Single-Origin Enforcement (`PUBLIC_APP_URL`)** | Ensure DNS/edge/reverse proxy redirects all alternate hostnames (e.g., `http://` -> `https://`, `www.` <-> apex) cleanly to `PUBLIC_APP_URL`; fix Desk `logoutDesk()` silent-fail bug first so mismatched preview/staging environments never trap staff in unlocked state. |
| **3** | **Reverse Proxy `TRUST_PROXY` Calibration (`server.ts:100-145, 1265`)** | Once hosting provider/reverse proxy is chosen, configure explicit `TRUST_PROXY` IP/CIDR or keyword (`loopback`/`uniquelocal`) and ensure edge proxy overwrites untrusted `X-Forwarded-For`; otherwise `MAX_DAILY_BOOKINGS_PER_IP = 3` will block legitimate clinic patients across India behind shared proxy IPs. |
| **4** | **Persistent SQLite Volume (`BOOKINGS_DB_PATH`)** | Mount durable storage for SQLite database outside ephemeral container filesystem and set `BOOKINGS_DB_PATH` + scheduled encrypted backups (retains appointments, slot locks, and active `desk_sessions`). |
| **5** | **TLS Termination & HSTS Readiness** | Ensure public traffic arrives exclusively via HTTPS so HSTS (`max-age=31536000; includeSubDomains`) and `Secure` `SameSite=Lax` Desk session cookies function properly in browsers. |
| **6** | **Asset Cache Headers (`server.ts:1798`)** | Apply Phase 3D fix adding immutable long-lived `Cache-Control` for hashed `/assets/*` while keeping HTML (`/` & `/desk`) non-cached so deploy updates propagate immediately. |

---

*Audit completed read-only. No application code, styles, configurations, or database schemas were modified. Awaiting explicit user approval before implementing any Phase 3D fixes.*
