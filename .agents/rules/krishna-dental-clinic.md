# Krishna Dental Clinic — Workspace Guidelines

When modifying the Krishna Dental Clinic website, follow these constraints:

- **Preserve Art Direction**:
  - Obsidian dark surfaces (`#030303`, `#040404`, `#070707`), cyan accent (`#77D1D4`), deep teal (`#295E60`), restrained green (`#75B685`) and violet (`#8C75D2`), and the parallel clinical teal light skin (`src/skins/light/`).
  - `Inter` primary typography (`Plus Jakarta Sans` / `DM Sans` in light skin), `IBM Plex Mono` for tabular/dates/times, `Fraunces` italic accents only on the Vision page highlights.
- **Preserve Architecture & Functionality**:
  - Keep all routes (`home`, `treatments`, `awards`, `vision`, `shoutout`, `booking`, `desk`), Clinic Desk auth, server APIs (`server.ts`, `server/bookingsDb.ts`), PDF slip generation, WhatsApp/phone links, and Google Maps directions intact.
  - Maintain static ES imports for doctor/clinic images, zero patient PII in `localStorage`, and never misrepresent local dismissal as server-side cancellation.
- **Dependencies & Motion**:
  - Reuse `src/components/MotionPrimitives.tsx`, `src/hooks/usePrefersReducedMotion.ts`, `src/utils/globalButtonPress.ts`, and `src/index.css`. Do not install GSAP, Lenis, Locomotive Scroll, Three.js, or shader packages without explicit user approval.
  - Respect `prefers-reduced-motion: reduce`, keyboard navigation, visible focus rings, and touch targets.
- **Honest Clinic Media & Copy**:
  - Use only verified clinic details (`CLINIC_INFO`) and supplied photography/certificates. Never invent patient testimonials, ratings, awards, or partnerships.
