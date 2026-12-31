# Krishna Dental Clinic — Comprehensive Website Audit Report (Phase 2)

**Audit Scope:** Full read-only technical, functional, clinical-accuracy, UX, dual-theme, accessibility, SEO, performance, and backend/security audit of the Krishna Dental Clinic web application (`c:\Users\sivas\Documents\Workspace-AntiGravity-IDE`).  
**Constraints Respected:** Zero application source files, styles, configs, dependencies, or SQLite database records were modified. Zero patient personally identifiable information (PII) is included.  
**Verification Baseline:** `npm run lint` (`tsc --noEmit`), `npm run build` (`vite v8.4.2`), full source review across `server.ts`, `server/bookingsDb.ts`, `src/`, `src/skins/light/`, `public/`, and live read-only Chromium browser inspection at `1440×900`, `1280×720`, `768×1024`, and `390×844` across both Dark Obsidian and Light Clinical Teal skins.

---

## 1. Executive Summary

The Krishna Dental Clinic website is a well-structured React 19 + TypeScript + Tailwind CSS v4 + Express application backed by Node’s built-in `node:sqlite` (`DatabaseSync`), offering an editorial **Dark Obsidian** (`#030303`) skin and an independent **Light Clinical Teal** (`#087E83` / `#F7F8F5`) skin, an integrated appointment booking workflow with HMAC-signed PDF/HTML slips, Google Maps directions (`@vis.gl/react-google-maps`), and a passcode-protected `/desk` staff portal.

However, the Phase 2 audit uncovered **several concrete defects and policy discrepancies** that should be resolved before production launch:

| Dimension (Impeccable Rubric) | Score (/4) | Summary of Observed State |
|---|---:|---|
| **Accessibility** | 2.5 | Good landmarks, skip links, `:focus-visible`, ARIA labels, and modal trap in `QuickBookingModal`; fails on Light-mode `"Dark"` button hover contrast (`#1B1B22` on `#1B1B22`), missing focus trap/restore on `AwardsPage` certificate modal, mobile (`390px`) hero text clipping, and `370ms` click interception latency. |
| **Performance** | 2.0 | Fast CSS animations and code-split routes/skins, but `src/data/clinic.ts` still pulls a **5.26 MB** (`5,387.43 kB`) `dental_particles_molar.png` asset into `dist/assets/`, `vite.config.ts` copies all `src/assets/` unbundled into `dist/src/assets/`, `jsPDF` pulls an unused **199.22 kB** `html2canvas` chunk, and `globalButtonPress.ts` injects a **370 ms** synthetic delay before navigation/clicks. |
| **Theming & Visual Consistency** | 3.0 | Clean dual-skin CSS token separation in `src/index.css` and code-split `dark`/`light` bundles, but suffers from a CSS hover specificity conflict in Light `Header.tsx`, skin drift (`QuickBookingModal` close press vs Dark), and `public/theme-init.js` defaulting to `'light'` when OS preference is unset despite Obsidian being the documented default. |
| **Responsive Design** | 3.0 | Zero document-level `scrollWidth` overflow across `1440px`, `1280px`, `768px`, and `390px`; tablet/desktop grids and booking popovers fit cleanly, **except** the `390px` Home hero hours line (`whitespace-nowrap`) visibly clips mid-character at the card’s right edge (concealed from `scrollWidth` by `overflow-hidden` / `overflow-x: clip`). |
| **Implementation Integrity, Security & Clinical Governance** | 2.5 | `tsc --noEmit` and `vite build` pass cleanly (`0` runtime/4xx errors in browser QA), but critical logic/governance issues exist: broken `/#book` slip rebook link (`server.ts:450`), session-vs-30-min-slot UX mismatch, `app.set('trust proxy', 1)` IP rate-limit bypass risk, unapproved `₹300` fee bar & `"Pain-free care"` copy on Home (`AGENTS.md` rule breach), empty `#shoutout` wall with no empty state, and dead `TechnologyShowcase.tsx` / root archive files. |
| **Total Health Score** | **13.0 / 20** | Functional core with targeted `P0`/`P1` defects requiring remediation prior to public release. |

### Automated Check Results (Executed Cleanly)
- `npm run lint` (`tsc --noEmit`): **Passed (exit code `0`, `0` errors)**
- `npm run build` (`cross-env NODE_ENV=production vite build`, Vite `v8.4.2`): **Passed (exit code `0`, `4.64s`, 1,945 modules transformed)** — emits a `configLoader: 'native'` warning for `__dirname` at `vite.config.ts:44:40`.
- **Live Browser QA (`http://localhost:3000/`, Dark & Light skins across `390×844`, `768×1024`, `1280×720`, `1440×900`):** **`0` failed HTTP requests (`>= 400`)**, **`0` React/Canvas2D runtime errors**, persistent dev-mode CSP warning blocking Vite HMR `ws://localhost:24678/`, plus two live visual bugs (`#home` `390px` hours clipping and Light header `"Dark"` hover contrast).

---

## 2. Existing Architecture

### Stack & Runtime Entry Points
- **Frontend:** React `^19.0.1`, TypeScript (`typescript ^7.0.2`), Vite `^8.3.0` (`v8.4.2` installed), Tailwind CSS v4 (`@tailwindcss/vite ^4.3.3`), `lucide-react ^0.546.0`, `jspdf ^4.2.1`, `@vis.gl/react-google-maps ^1.10.2`.
- **Backend (`server.ts`, 1,514 lines):** Express `^4.21.2` HTTP server executed via `tsx server.ts` (`npm run dev`), serving Vite dev middleware when `NODE_ENV !== 'production'` and static `dist/` when `NODE_ENV === 'production'`.
- **Database (`server/bookingsDb.ts`):** Synchronous SQLite persistence via Node.js native `node:sqlite` (`DatabaseSync`), storing `appointments`, `ip_daily_bookings`, and `desk_config` tables with a partial unique index enforcing active 30-minute slot exclusivity.
- **No automated test suite (`vitest`/`jest`/`playwright`)** exists in `package.json` (`scripts` contains only `dev`, `build`, `preview`, `lint`).

### Routing & Dual-Skin Loading Architecture
- **Client Router (`src/App.tsx:19-37`):** Supports `pathname === '/desk'` (`'desk'`) plus hash routes `#home`, `#treatments`, `#awards`, `#vision`, `#shoutout`, `#booking`, and `#desk`. Unrecognized hashes or unknown paths silently fall back to `'home'` (no dedicated 404/Not Found route).
- **Theme State & Lazy Skin Loader:**
  - Pre-paint theme initialization runs via `public/theme-init.js` (`<script src="/theme-init.js">` in `index.html:8`) to satisfy CSP `'self'`.
  - `src/context/ThemeContext.tsx` persists user selection under `localStorage` key `krishna_dental_theme` and sets `document.documentElement.dataset.theme` (`'dark' | 'light'`), defaulting based on `matchMedia('(prefers-color-scheme: dark)')` (`'light'` fallback when dark preference is false).
  - `src/skins/loader.ts` code-splits skins into separate chunks via `import('./dark')` (`dist/assets/dark-CZw6oHFR.js`, `51.88 kB`) and `import('./light')` (`dist/assets/light-SgzUUDSl.js`, `52.99 kB`), lazy-loading secondary routes (`Awards`, `Booking`, `ClinicDesk`, `ShoutOut`, `Treatments`, `Vision`).
- **Motion & Interaction Primitives:** `SmoothScrollRoot`, `ScrollReveal`, and `ParallaxVisual` (`src/components/MotionPrimitives.tsx`), `InteractiveMolarParticles.tsx` (Canvas2D particle simulation), CSS utility classes in `src/index.css`, and `installGlobalButtonPressEffect()` (`src/utils/globalButtonPress.ts`).

### Duplicated, Unused, or Leftover Workspace Artifacts
1. **Unreferenced Dead Components:** `src/components/TechnologyShowcase.tsx` (70 lines) and `src/skins/light/components/TechnologyShowcase.tsx` (70 lines) are exported but never imported anywhere in the application (`HomePage` no longer renders Clinical Standards sections).
2. **Extensive Skin Code Duplication (~22 mirrored files):** Identical/near-identical business logic and markup are duplicated verbatim between `src/{components,pages}/` and `src/skins/light/{components,pages}/` — including 1,860-line `AppointmentBookingForm.tsx`, 830-line `ClinicDirectionsMap.tsx`, 678-line `ClinicDeskPage.tsx`, `BookingPage.tsx`, `ShoutOutPage.tsx`, `TreatmentsPage.tsx`, `UpwardSelect.tsx`, `DropdownSearchBar.tsx`, and `SocialLinks.tsx`. Only a few styling/press differences actually warrant skin divergence, making future bugfixes twice as error-prone.
3. **Unused Root & Media Artifacts:**
   - Workspace root contains temporary archive/media files: `krishna-dental-clinic-clean.zip` (`6,799,813` bytes), `krishna-dental-clinic-updated-clean.zip` (`8,550,600` bytes), and `dental-3d-particles-4k.png` (`5,387,439` bytes).
   - `src/assets/images/` contains three high-KB JPGs (`dr_sarvan_happy_patients_1796559595139.jpg` `658.1 KB`, `dr_sarvan_compassion_patients_1796559462454.jpg` `613.8 KB`, `dr_sarvan_ready_serve_1796560384349.jpg` `581.6 KB`) that are superseded by `.webp` imports in `src/data/clinic.ts` but **still copied into production `dist/src/assets/`** by `copy-unbundled-src-assets` in `vite.config.ts:38-50`.
4. **Unused Schema/Copy Data (`src/data/clinic.ts:510-532`):** `CLINIC_IMAGES.dentalParticles` still references the 5.26 MB `dental_particles_molar.png` even though `VisionPage.tsx` uses the Canvas2D `InteractiveMolarParticles` component (`34.64 kB` 760px JPG source).

---

## 3. Page-by-Page Findings

### 3.1 Home (`#home` — `src/pages/HomePage.tsx` & `src/skins/light/pages/HomePage.tsx`)
- **Visual Hierarchy & Above-the-Fold Composition:** On `1440×900` and `1280×720` in both themes, the sticky header, `₹300 / visit` banner, 3-column hero (`CHILAKALURIPET, AP` H1 + CTAs / full-height Dr. Saravan Kumar Vemula portrait `368×416` with animated SVG aura / `Meet Your Dentist` profile card), and clinic directions/map compose cleanly without overlap.
- **Clinical & Rule Governance Breaches (`AGENTS.md` / `DESIGN.md`):**
  1. **Unapproved Fee Bar (`HomePage.tsx:84-119`):** Displays `"₹300 / visit · Consultation & Dental Checkup Fee"` across both Dark and Light skins, directly conflicting with `AGENTS.md` (“Do not introduce treatment prices or consultation fees unless explicitly approved”) and `DESIGN.md`.
  2. **Unsubstantiated Claim & Typo (`HomePage.tsx:132-134`):** Headline states `"Pain-free care and lasting results —your smile upgrade starts here."` Using `"Pain-free"` violates `AGENTS.md`’s clinical accuracy rule against guarantees like `"pain-free"`, and there is a missing space after the em dash (`—your`).
- **Mobile Responsive Clipping (`390×844` Dark & Light):**
  - Observed live (`final_step_309.png` and `step_301_shot_1/2.png`): Inside `<section className="... overflow-hidden">`, the hours line (`HomePage.tsx:163-171`) wraps each segment in `whitespace-nowrap`, forcing `"Open Mon–Sat: 9:00 AM – 8:00 PM · Sun: 10:30 AM – 3:00 PM"` onto one line that **clips mid-`"AM"` at the right edge of the hero card** (`"– 3:00 PM"` is cut off).
- **Phone vs WhatsApp Behavior (`HomePage.tsx:38-64, 152-160`):** `"Call to book"` routes desktop/tablet users to WhatsApp (`whatsappHref`) and phone users (`minScreenDim < 600` UA sniff) to `tel:+919948604141`. Labeling a WhatsApp web link `"Call to book"` can surprise desktop users expecting a telephone action or dialer prompt.

### 3.2 Treatments & Services (`#treatments` — `src/pages/TreatmentsPage.tsx`)
- **Structure & UX:** Features a clean asymmetric hero, photo of Dr. Saravan treating a patient, dental model figure, category filter pills (`All`, etc. with `aria-pressed`), and scannable 12-column editorial rows with direct `"Book consultation"` deep-linking that pre-selects the matching `bookingReason` on `#booking`.
- **Findings:**
  - Works reliably at `1440px`, `768px`, and `390px` with zero horizontal overflow in both skins.
  - Line `230` applies `-mx-2 px-2` hover padding cleanly inside `px-gutter-md`. Disclaimer text at line 257 (`"Availability and suitability vary by individual diagnosis..."`) maintains appropriate clinical caution.

### 3.3 Awards & Certifications (`#awards` — `src/pages/AwardsPage.tsx`)
- **Structure & UX:** Displays Dr. Saravan Kumar Vemula’s 9 verified training/membership certificates with `All recognitions`, `Training & Education`, and `Memberships` tabs, plus a full-detail certificate modal.
- **Browser QA Verification:** Certificate modal now centers properly within the viewport across `1440×900` (`512×735` Dark / `512×720.67` Light) and `390×844` (`350.67×712.11` Dark / `350.67×691.59` Light) via `fixed inset-0 ... flex items-center justify-center` (`AwardsPage.tsx:285-290`), resolving the earlier bottom-aligned zoom issue.
- **Accessibility Defect (`AwardsPage.tsx:35-49, 281-368`):** Unlike `QuickBookingModal`, the Awards modal handles `Escape` and `body.style.overflow = 'hidden'`, **but lacks keyboard focus movement into the modal on open, `Tab` focus trapping inside `[role="dialog"]`, and focus restoration back to the invoking card on close**.
- **Loading Behavior (`390px`):** `ScrollReveal` cards render transparently (`opacity: 0`) until scrolled into view; visually clean during scroll, though deep-linked users jumping past sections must wait for IntersectionObserver trigger.

### 3.4 Vision & Philosophy (`#vision` — `src/pages/VisionPage.tsx` & `InteractiveMolarParticles.tsx`)
- **Typography & Art Direction:** Appropriately showcases `Fraunces` italic accents (`"crown to root"`, lead headline) paired with the four frosted core-pillar aura cards and dark obsidian molar chamber (`InteractiveMolarParticles`), maintaining high contrast across both Light and Dark page themes.
- **Canvas2D Verification:** Browser QA verified `<canvas>` renders at `655.33×420` (Dark) and `571.33×420` (Light) at `1440×900` with zero WebGL/Canvas errors and proper `prefers-reduced-motion` static fallback (`InteractiveMolarParticles.tsx`).
- **Minor Semantic / Code Hygiene Note:** `InteractiveMolarParticles.tsx:468` labels the Canvas2D point-cloud visual as `"Interactive 3D particle simulation..."` in `aria-label`, though implementation is pure Canvas2D particle sampling from a 2D molar image (`dental_particles_molar-760.jpg`). Also `src/skins/light/pages/VisionPage.tsx` differs by 4 lines from dark `VisionPage.tsx` (minor stylistic/class drift).

### 3.5 Patient ShoutOuts (`#shoutout` — `src/pages/ShoutOutPage.tsx` & `src/data/clinic.ts`)
- **Empty State UX Defect (`ShoutOutPage.tsx:241-304` & `clinic.ts:529-532`):** Because `INITIAL_SHOUTOUTS` is intentionally `[]` (awaiting consented, verified patient testimonials), when a patient opens `#shoutout`, `visibleShoutouts` is empty and **no empty-state card or explanatory message is rendered**—just a blank gap between the `"All (0)"` category tabs and `"Share your own shoutout"`.
- **Ephemeral Submission Misleading Copy (`ShoutOutPage.tsx:324, 438` & `App.tsx:188-215`):** Submitted shoutouts only update local React state (`useState`) and vanish immediately on page reload, yet the form copy states `"Appears immediately in the shoutouts wall above"` and `"It is now live on the wall above"`. Visitors may assume their review was saved to the clinic database when no `/api/shoutouts` endpoint exists.
- **Card Verification Badge Integrity (Positive):** When entries are added in-session, `verified: false` renders `"Not yet verified by the clinic"`, upholding clinical authenticity rules.

### 3.6 Book Appointment (`#booking` & `QuickBookingModal`)
- **Validation & Responsiveness:** Empty submit triggers clear `[role="alert"]` (`"Please enter the patient full name."`), phone/age/date validation gives helpful inline feedback, and upward popovers (`UpwardPopover`) fit inside `390×844` without horizontal overflow.
- **Critical Slot/UX Discrepancy & Link Bugs:** Covered in detail under Section 5 below (UI selects Session only while backend/slips/WhatsApp assign and state a specific 30-minute time slot; `server.ts:450` slip page links to `/#book` instead of `/#booking`).
- **Navigation / Scroll-to-Form UX (`BookingPage.tsx:35-52` & `globalButtonPress.ts:163-170`):** Clicking `"Schedule"` in Header or `"Book consultation"` in Treatments delays execution by `370ms` via `globalButtonPress.ts`, then triggers `scrollIntoView`. Client state `"Submitted this session"` properly clears only from browser list UI (`App.tsx`) with explicit disclosure (`BookingPage.tsx:199-209`) that dismissing does not cancel server bookings.

### 3.7 Clinic Desk (`/desk` — `src/pages/ClinicDeskPage.tsx`)
- Audited in full in **Section 6** below.

---

## 4. Dark / Light Theme Findings

| Check Area | Dark Obsidian (`data-theme="dark"`) | Light Clinical Teal (`data-theme="light"`) | Parity / Defect Notes |
|---|---|---|---|
| **Theme Switcher Hover Contrast (Live Bug)** | Works properly; `"Light"` pill stays readable on hover. | **Fails contrast (`WCAG AA`) on desktop hover/focus:** `"Switch to dark mode"` pill turns `#1B1B22` on hover (`src/index.css:1861-1869`) while inner `<span class="text-on-surface">Dark</span>` remains `#1B1B22` (`src/skins/light/components/Header.tsx:305`), rendering `"Dark"` virtually invisible next to the white Moon icon. | Root cause: `:is(button, a):is(.bg-surface-container-lowest, .bg-white):hover` overrides button text/SVG to `#FFFFFF`, but child `text-on-surface` overrides inheritance. Also observed on the mobile menu toggle button when focus/hover persists (`final_step_309.png`). |
| **First-Visit Theme Default Mismatch** | Loads if OS `prefers-color-scheme: dark` matches or `localStorage` is `'dark'`. | `public/theme-init.js:4` & `ThemeContext.tsx` fall back to `'light'` when OS dark mode is not detected. | `AGENTS.md` describes dark obsidian as the default theme; browsers without `prefers-color-scheme: dark` receive the Light skin first instead. |
| **QuickBookingModal Close Button Press** | Uses global press handler (`REPLAY_DELAY_MS = 370ms`), no `isClosingPressed` / custom ring animation. | `src/skins/light/components/QuickBookingModal.tsx:52-64, 198-200` uses `data-custom-press="true"`, `isClosingPressed`, and `modal-close-btn-pressing` CSS class. | Implementation drift (`+24 lines` in Light modal). Dark users get generic button press vs tailored close animation in Light. |
| **Header Styling Drift** | Uses `bg-surface-container`, `hover:border-primary/50`, centered pill styling (`509` lines). | Uses `bg-surface-container-lowest`, `hover:bg-primary-container`, explicit `text-on-surface` on `"Dark"` label (`533` lines). | Cause of the hover contrast bug above; `Header.tsx` has `+24` lines difference between skins. |
| **Footer & Vision Drift** | `Footer.tsx` (`183` lines) / `VisionPage.tsx` (`180` lines). | `light/Footer.tsx` (`179` lines) / `light/VisionPage.tsx` (`176` lines). | Minor class/attribute divergence that should stay synchronized cleanly. |
| **Shared Modals, Forms & Surfaces** | Crisp obsidian cards, cyan `#77D1D4` accents, readable modal contrast (`#awards`, `#booking`). | Crisp white/teal cards, `#075E63`/`#087E83` accents, readable modal contrast (`#awards`, `#booking`). | Live QA confirmed both Dark and Light render cards, forms, session dropdowns, and `/desk` cleanly without broken surfaces. |

---

## 5. Booking & Backend Findings

### Endpoints & Architecture Inspected
- `GET /api/appointments/availability?date=YYYY-MM-DD` (`server.ts:1089-1114`)
- `POST /api/appointments` (`server.ts:1116-1235`)
- `GET /slip/:code`, `GET /slip/:code/pdf`, `GET|POST /slip/:code/cancel` (`server.ts:1374-1451`)
- `GET /api/appointments/slip.pdf?token=...` (`server.ts:1453-1463`)
- `server/bookingsDb.ts`, `src/utils/bookingsApi.ts`, `src/utils/appointmentPdf.ts`, `src/utils/appointmentPdfDoc.ts`, `src/components/AppointmentBookingForm.tsx`, `src/components/ClinicDirectionsMap.tsx`

### Functional, Logic & UX Findings
1. **UI-to-Backend Session vs 30-Minute Slot Mismatch (P1):**
   - Per User Request #16, the `"Available time (30-min intervals)"` dropdown was removed from `AppointmentBookingForm.tsx`. The UI now lets patients select only a **Session** (`Morning Session 9:00 AM – 1:00 PM`, `Afternoon Session 2:00 PM – 5:00 PM`, or `Evening Session 5:00 PM – 8:00 PM`).
   - Behind the scenes (`AppointmentBookingForm.tsx:707-752`), the client silently selects the **first open 30-minute interval** inside that session (e.g. `9:00 AM – 9:30 AM`) and submits it to `POST /api/appointments`, where SQLite enforces `UNIQUE INDEX idx_appointments_active_slot ON appointments (visit_date, slot_start_minutes) WHERE status = 'confirmed'`.
   - **Resulting UX contradiction:** Immediately after booking, the confirmation screen, client/server PDF (`"Preferred Time: 9:00 AM – 9:30 AM"`, `"Please arrive 10 minutes before your scheduled slot"`, `appointmentPdfDoc.ts:140, 204`), `/slip/:code` HTML (`server.ts:432, 524, 533`), and `/desk` all tell the patient they booked a **specific 30-minute slot** they never chose—and two patients picking the `"Morning Session"` receive sequentially staggered 30-minute times (`9:00–9:30`, `9:30–10:00`) without advance warning before submission.
   - **Sunday Lunch-Break Subtlety:** `AppointmentBookingForm.tsx:1664` unconditionally displays `"Afternoon lunch break: 1:00 PM – 2:00 PM"` even for Sunday (`10:30 AM – 1:00 PM` morning, `2:00 PM – 3:00 PM` afternoon, closing at 3 PM—accurate for hours, though evening session correctly shows `"Closed on Sundays"` inside the dropdown).
2. **Broken Re-booking Hash Link on HTML Appointment Slip (`server.ts:450`) (P1):**
   - `renderAppointmentSlipHtml` outputs `<a href="/#book" class="btn btn-secondary">Book Another Appointment</a>`.
   - `src/App.tsx:25-37` only recognizes `#booking`, **not** `#book`, so patients clicking `"Book Another Appointment"` from their `/slip/:code` page are routed to `#home` instead of the booking form.
3. **PDF Generation Bloat (`src/utils/appointmentPdfDoc.ts:48`):**
   - `buildAppointmentPdfDoc` dynamically imports `jspdf` (`398.52 kB`), drawing text/lines purely via jsPDF primitives (`doc.text`, `doc.roundedRect`, `doc.addImage`). However, `jspdf` pulls `html2canvas` (`199.22 kB` chunk) into the build graph even though HTML-to-canvas rendering is never called.
4. **WhatsApp, Telephone & Google Maps Integrations:**
   - **Telephone & WhatsApp (`clinic.ts`, `AppointmentBookingForm.tsx`, `server.ts`):** `tel:+919948604141`, alternate `tel:+919393988929`, and `https://wa.me/...` links are properly formatted with `rel="noopener noreferrer"` and safe scheme guards (`isSafeWhatsAppUrl` in `bookingsApi.ts:39`). Automated WhatsApp confirmation degrades cleanly to a manual `wa.me` button when Twilio/Meta env vars are absent.
   - **Google Maps (`ClinicDirectionsMap.tsx:730-830`):** Cleanly handles missing `VITE_GOOGLE_MAPS_API_KEY` or `gmp-quota-exceeded` with an accessible address + `"Open Google Maps"` fallback card. When active, uses `Place.searchByText` and `Route.computeRoutes` with `mapId="DEMO_MAP_ID"` (fine for dev/demo, though a clinic-owned styled Map ID is advisable for production).

### Security & Privacy Findings
1. **Unconditional `trust proxy = 1` Rate-Limit & Daily Booking Cap Bypass (`server.ts:1000`) (P1):**
   - Express sets `app.set('trust proxy', 1)` unconditionally. If deployed without a trusted reverse proxy stripping incoming headers (or accessible directly), any caller can spoof `X-Forwarded-For` to bypass:
     - `POST /api/appointments` burst rate limit (`20` requests / 10 min)
     - SQLite `ip_daily_bookings` anti-spam limit (`3` bookings / IP / day)
     - `POST /api/desk/login` & `/api/desk/setup` brute-force rate limits (`12` attempts / 15 min).
2. **`Host` / `X-Forwarded-Host` Header Reflection Fallback (`server.ts:599`):**
   - When `PUBLIC_APP_URL` is unset, `resolvePublicBaseUrl(req)` trusts `req.get('x-forwarded-host') || req.get('host')` and embeds it into `<link rel="canonical">`, Open Graph URLs, `/robots.txt`, `/sitemap.xml`, and generated PDF/WhatsApp slip URLs. Setting `PUBLIC_APP_URL` in production prevents host-header poisoning.
3. **Positive Privacy & Input Guards Observed:**
   - `App.tsx:75-81` actively purges legacy `krishna_dental_bookings_v1` and shoutout keys from `localStorage`, ensuring zero patient booking PII persists in browser storage.
   - Server validates strict 10-digit Indian phone numbers, ISO dates within `[todayIst, maxBookDateIst]`, enforces per-phone active limit (max 2 upcoming bookings per phone) & duplicate same-day checks, sets `Cache-Control: private, no-store` on slips/Desk JSON, applies `isSameOriginPost` CSRF check on `/slip/:code/cancel`, and signs slip URLs with HMAC tokens (`slip_code` / `verifySignedSlipToken`).

---

## 6. Clinic Desk Findings (`/desk`)

- **Route & Indexing Protection (`server.ts:1472-1477`, `App.tsx:123`, `public/robots.txt`):**
  - SSR rewrites `<meta name="robots">` to `noindex,nofollow` on `/desk` and `/desk/*` **before JS loads** (verified live on `/desk`), `public/robots.txt` includes `Disallow: /desk`, `Disallow: /api/`, `Disallow: /slip/`, and client navigation on `#desk` updates `<meta name="robots">` cleanly. *(Note: navigating via `/#desk` instead of `/desk` receives `index,follow` in the raw HTML before React updates it.)*
- **Authentication & Session Behavior (`ClinicDeskPage.tsx` & `server.ts:1257-1350`):**
  - Three explicit server modes: `'locked'` (production without `CLINIC_DESK_PASSCODE` or DB passcode), `'unclaimed'` (non-production only: `/api/desk/setup` disabled with `404` when `IS_PRODUCTION` is true), and `'configured'`.
  - Bearer token is stored strictly in React component state (`const [token, setToken] = useState<string | null>(null)` at `ClinicDeskPage.tsx:41`), preventing `localStorage`/`sessionStorage` token theft on XSS. **Trade-off:** Hard-refreshing `/desk` signs staff out immediately.
  - **Minor UX Gap (`ClinicDeskPage.tsx:322-350`):** Passcode `<input type="password">` provides no show/hide toggle, which can slow mobile staff logins, and relies on `trust proxy = 1` for brute-force IP throttling (see Section 5 security finding).
- **Schedule Visibility, Actions & Mobile Usability (`ClinicDeskPage.tsx:384-674`):**
  - Supports `Selected Day`, `Upcoming`, and `All` scopes, date picker filter, live summary KPI cards (`Confirmed`, `Completed`, `Cancelled`, `Data Retention`), `Mark Completed`, `Cancel & Free Slot`, `Re-confirm Slot`, two-step `Delete` confirmation, direct `tel:+91...` patient links, PDF slip download links, and CSV export (`escapeCsvCell`).
  - Live QA at `390×844` and `768×1024` confirmed zero horizontal overflow (`293.33px` auth card form width on mobile), clean wrapping controls, and readable dark/light status badges.
  - Staff see exact booked `timeSlot` (e.g. `9:00 AM – 9:30 AM`) and patient notes/age/location when authenticated, matching SQLite records accurately.

---

## 7. Accessibility Findings

1. **[P1] Light Mode Header Hover Contrast Failure (`src/index.css:1861-1869`, `src/skins/light/components/Header.tsx:302-306`):** Hovering/focusing the `"Switch to dark mode"` button in Light mode turns the background `#1B1B22` while leaving `"Dark"` text `#1B1B22`, failing WCAG 1.4.3 Contrast (1:1).
2. **[P1] Awards Certificate Modal Missing Focus Trap & Focus Return (`src/pages/AwardsPage.tsx:35-49, 281-368`):** While `Escape` closing and `aria-modal="true"` are present, opening a certificate modal does not move focus inside the dialog, `Tab` escapes into background page links behind the backdrop, and closing does not return focus to the triggering award card. (`QuickBookingModal.tsx` implements focus trap + return properly and can serve as the pattern.)
3. **[P1] Mobile Hero Hours Text Clipping (`src/pages/HomePage.tsx:163-171`):** `whitespace-nowrap` causes clinic hours on `#home` (`390×844`) to clip off-screen (`"– 3:00 PM"` cut off), hiding Sunday closing time on narrow phones.
4. **[P2] Synthetic 370 ms Click Delay (`src/utils/globalButtonPress.ts:3, 156-170`):** `installGlobalClickPress()` intercepts every native click on buttons, links, and `[role="button"]` (excluding dropdown triggers/options), calls `event.preventDefault()`, waits `370ms` to play CSS press keyframes, and replays `.click()`. This directly degrades **Interaction to Next Paint (INP)** above Google’s `200ms` "Good" threshold on every button tap, can disrupt native form/anchor activation semantics across browsers/assistive tech, and suppresses quick taps via `data-site-pressing="1"`.
5. **Positive Accessibility Highlights:** Semantic `<header>`, `<nav>`, `<main>`, `<footer>`, `skip-link`, clear `focus-visible` outlines, accessible `aria-label`s, live `[role="alert"]`/`[role="status"]` regions on `#booking` & `/desk`, iOS 16px input zoom protection in mobile CSS, and comprehensive `prefers-reduced-motion` support (`MotionPrimitives.tsx`, `InteractiveMolarParticles.tsx`, `src/index.css`).

---

## 8. SEO & Performance Findings

### SEO Findings
- **Strong Core Structured Data (`index.html:13-134`):** Valid JSON-LD (`["Dentist", "LocalBusiness"]`), Chilakaluripet postal address, both phone numbers, opening hours (including lunch break split), Dr. Saravan Kumar Vemula alumni metadata, canonical/OG/Twitter meta tags (dynamically injected with `__PUBLIC_APP_URL__`), and working `/robots.txt` + `/desk` `noindex,nofollow` rewrite.
- **Architectural SEO Limitation — Hash Routing (`src/App.tsx:24-37`, `public/sitemap.xml`):**
  - Pages like `#treatments`, `#awards`, `#vision`, `#shoutout`, and `#booking` use URL hash fragments (`/#treatments`). Search engines do not index hash fragments as distinct landing URLs, and `/sitemap.xml` only advertises `/`. Individual treatment pages and clinic awards cannot rank independently in organic Google search results.

### Performance & Build Findings
1. **[P1] 5.26 MB Unoptimized PNG Bundled in Production (`src/data/clinic.ts:24, 511` & `vite.config.ts:38-50`):**
   - `npm run build` outputs `dist/assets/dental_particles_molar-BJga0rHH.png` at **`5,387.43 kB` (~5.26 MB)** purely because `CLINIC_IMAGES.dentalParticles` exports it—even though `InteractiveMolarParticles.tsx` renders from the `34.64 kB` 760w JPG.
   - Compounded by `copy-unbundled-src-assets` (`vite.config.ts:38-50`), which copies the entire `src/assets/` folder verbatim into `dist/src/assets/`, duplicating that 5.26 MB PNG plus three superseded ~600 KB doctor `.jpg` files (`1.85 MB`) inside every production build artifact.
2. **[P2] Unused `html2canvas` Chunk (`199.22 kB` / `46.48 kB` gzip):** Dynamically imported alongside `jspdf` (`398.52 kB` / `129.45 kB` gzip) even though `appointmentPdfDoc.ts` draws vector PDF elements directly without DOM rasterization.
3. **[P2] Dev CSP Blocking Vite HMR WebSocket (`server.ts:351`):** `connect-src` in `buildSecurityCspHeader()` omits `ws:` during development (`NODE_ENV !== 'production'`), causing repeated CSP console errors (`Connecting to 'ws://localhost:24678/' violates...`) on every page load during local development.
4. **[P2] Vite Config Warning & Dev Watcher Scope (`vite.config.ts:44`, dev logs):**
   - `vite.config.ts:44` triggers Vite 8 `configLoader: 'native'` deprecation warnings for `__dirname` (`dist` / `src/assets` path resolution).
   - Dev server logs show Vite watching `.agents/skills/taste-skill/assets/ui/.../fragment.html` and triggering page reloads on skill asset touches.
5. **Typography Loading (`index.html:135-140`):** Clean single Google Fonts v2 variable stylesheet with preconnects for `DM Sans`, `Fraunces` (with italics), `IBM Plex Mono`, `Inter`, and `Plus Jakarta Sans`, plus `font-display=swap`. Notice minor inefficiency: both Dark (`Inter`) and Light (`Plus Jakarta Sans` + `DM Sans`) font families are requested upfront regardless of active theme, and `index-AFufEKJT.js` is `256.63 kB` (`82.30 kB` gzip).

---

## 9. Critical & Prioritized Defects Register

| ID | Sev | Area / Scope | Verified Evidence & Location | Recommended Fix Direction |
|---|---|---|---|---|
| **DEF-01** | **P0** | Booking / Backend (`server.ts`) | `server.ts:450` outputs `<a href="/#book">Book Another Appointment</a>`, which `App.tsx:25-37` does not recognize and silently routes to `#home`. | Change `server.ts:450` link to `/#booking` (or support `#book` alias in `readInitialRoute`). |
| **DEF-02** | **P1** | Home Copy & Policy (`AGENTS.md` compliance) | Both skins render unapproved `₹300 / visit` consultation fee banner (`HomePage.tsx:84-119`) and unsubstantiated `"Pain-free care ... —your"` claim + typo (`HomePage.tsx:133`). | Remove/gate consultation fee bar unless clinic-approved; revise H1 to clinic-approved non-guarantee wording and fix `— your` spacing. |
| **DEF-03** | **P1** | Mobile Responsive / Home (`390px`, Dark & Light) | Hero clinic hours line (`HomePage.tsx:163-171`) uses `whitespace-nowrap`, clipping `"– 3:00 PM"` off the right card edge (`final_step_309.png`). | Allow responsive wrapping or stack weekday/Sunday hours on `< sm` breakpoints (`flex-col sm:flex-row` or drop `whitespace-nowrap`). |
| **DEF-04** | **P1** | Light Theme / Contrast (`Header.tsx`, `index.css`) | In Light mode desktop, `"Switch to dark mode"` (`Header.tsx:302-306`) turns dark `#1B1B22` on `:hover` (`index.css:1861-1869`) while `<span class="text-on-surface">Dark</span>` stays `#1B1B22` (invisible label). | Remove explicit `text-on-surface` override on the child `<span>` (or scope hover text/span color cleanly inside `index.css:1861`). |
| **DEF-05** | **P1** | Booking UX vs Backend Slot Alignment | `AppointmentBookingForm.tsx` lets patients choose only a Session (`Morning`/`Afternoon`/`Evening`) while silently assigning the first open 30-min slot (`707-752`), yet PDF/slip/WhatsApp present that 30-min window as patient-chosen. | Either clarify on confirmation/slip that the 30-min slot is a clinic-assigned window within their chosen session, or restore explicit slot choice if preferred by the clinic. |
| **DEF-06** | **P1** | Backend Security (`server.ts`) | `app.set('trust proxy', 1)` (`server.ts:1000`) & `resolvePublicBaseUrl()` (`server.ts:599`) allow `X-Forwarded-For` IP spoofing (rate-limit/daily-cap bypass) and `Host` header reflection when `PUBLIC_APP_URL` is unset. | Make `trust proxy` configurable via env var for proxied deployments only, and require/validate `PUBLIC_APP_URL` in production. |
| **DEF-07** | **P1** | Accessibility (`AwardsPage.tsx`) | Awards certificate modal (`AwardsPage.tsx:281-368`) lacks initial focus transfer, keyboard `Tab` trap, and focus restoration to trigger on close. | Port the focus-trap and focus-restore `useEffect` pattern from `QuickBookingModal.tsx:66-143` into `AwardsPage.tsx` (both skins). |
| **DEF-08** | **P1** | Performance / Bundle Size | Unused `5,387.43 kB` `dental_particles_molar.png` referenced in `clinic.ts:511` + `vite.config.ts:44-49` copying all `src/assets/` (including 3 obsolete ~600 KB `.jpg`s) into `dist/src/assets/`. | Replace `dental_particles_molar.png` reference with `-1200.jpg`/`-760.jpg` (or WebP), prune unused root zips/JPGs, and remove `copy-unbundled-src-assets` if static ES imports cover all runtime images. |
| **DEF-09** | **P2** | ShoutOuts UX (`ShoutOutPage.tsx`) | Empty `INITIAL_SHOUTOUTS = []` renders an empty grid with no empty-state message (`241-304`), and submission claims reviews go `"live on the wall above"` (`324, 438`) despite being ephemeral React state. | Add an honest empty-state card when `visibleShoutouts.length === 0`, and clarify that submitted notes preview locally until clinic moderation is enabled. |
| **DEF-10** | **P2** | Performance / Interaction (`globalButtonPress.ts`) | `REPLAY_DELAY_MS = 370` delays click execution across buttons and links, adding `370ms` latency to INP metrics. | Keep immediate tactile `:active` / pointerdown visual feedback without calling `preventDefault()` + `setTimeout(370)` on standard navigation/UI triggers, or shorten animation deferral strictly where needed. |
| **DEF-11** | **P2** | Dev DX & Code Hygiene | Dev CSP blocks Vite HMR `ws://localhost:24678/` (`server.ts:351`); `TechnologyShowcase.tsx` is dead code in both skins; `vite.config.ts:44` uses `__dirname`; ~22 files are duplicated across Dark/Light skins. | Allow `ws:` in non-production CSP `connect-src`, delete unused `TechnologyShowcase.tsx` & root archives, switch `__dirname` to `import.meta.dirname`, and consolidate shared non-theme logic (`AppointmentBookingForm`, `ClinicDirectionsMap`, `ClinicDeskPage`). |
| **DEF-12** | **P3** | SEO Architecture | Hash-based routing (`#treatments`, `#vision`, etc.) limits search engine indexability to `/` in `sitemap.xml`; no dedicated 404 fallback route. | Evaluate History API path routes (`/treatments`, `/awards`, `/vision`, `/booking`) if organic per-service search ranking is a priority. |
| **DEF-13** | **P3** | Clinic Desk Polish | Hard refresh on `/desk` signs staff out (token in memory only); password input lacks visibility toggle (`ClinicDeskPage.tsx:322`); `QuickBookingModal` close press differs between Dark & Light skins. | Add an accessible show/hide passcode toggle and optionally match `QuickBookingModal` close choreography in Dark skin. |
