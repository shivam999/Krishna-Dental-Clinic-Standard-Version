# Krishna Dental Clinic — AI Handoff Export (2026-12-29)

Complete, up-to-date, runnable source export of the **Krishna Dental Clinic** web application, packaged for importing into another AI assistant or development environment.

> **Clinic Identity (Authoritative — Do Not Alter):**  
> **Krishna Dental Clinic** — **Dr. Saravan Kumar Vemula, BDS** (~10 years experience, ~22,000 patients treated)  
> Location: Chilakaluripet, Palnadu, Andhra Pradesh, India

---

## 1. Read These First (Governance & Latest State)

1. `AGENTS.md` — Authoritative project rules, dual-theme preservation, clinical accuracy rules, and motion constraints.
2. `DESIGN.md` — Visual design tokens and dual-theme specification (**Light Clinical Teal** default + **Dark Obsidian** alternative).
3. `.agents/rules/krishna-dental-clinic.md` — Workspace guidelines.
4. `reports/STARTUP_TOOLKIT_ARCHITECTURE_AUDIT.md` — Most recent architecture & 4-portal workflow audit (2026-12-27).
5. `reports/STARTUP_TOOLKIT_SECURITY_AUDIT.md` — Severity-rated security audit (`0 Critical`, `3 High`, `5 Medium`, `4 Low`).
6. `reports/STARTUP_TOOLKIT_INTEGRATION_MATRIX.md` — 11-tool Startup Toolkit recommendation matrix.
7. `reports/STARTUP_TOOLKIT_COST_ANALYSIS.md` — Verified 2026 India/INR infrastructure budget estimates.
8. `reports/STARTUP_TOOLKIT_IMPLEMENTATION_ROADMAP.md` — 10-phase gated production readiness roadmap.
9. `reports/STAGE_8B_PHASE_1_FINAL_VERIFICATION_REPORT.md` & `reports/STAGE_8B_PHASE_2_FINAL_CLOSURE_REPORT.md` — Completed accessibility/UI remediation & closure.
10. `reports/OPTIONAL_EMAIL_BOOKING_IMPLEMENTATION_REPORT.md` — Optional `patient_email` booking feature (migration `0005`).
11. `docs/PUBLIC_API_REVIEW.md` — Clinic external API inventory and WhatsApp Graph API version review.

---

## 2. Tech Stack & Architecture

- **Frontend:** React / React DOM `19.3.1`, TypeScript `7.1.2`, Vite `8.4.6`, `@vitejs/plugin-react` `6.4.0`, Tailwind CSS `4.3.5` (`@tailwindcss/vite`), lucide-react `1.97.0`, `@vis.gl/react-google-maps`, `jspdf`.
- **Backend:** Express `4.22.3`, dotenv `18.0.10`, Node.js `>=22.13` (`.node-version`: `22.13`), `tsx` `4.23.18` & `cross-env` in `dependencies`, `pg` `8.23.1`, Node built-in `node:sqlite`, `node:crypto`, `node:net`, `node:tls`.
- **Database Layer (`server/db/`):** Dual-backend async repository architecture — **SQLite WAL** default (`data/clinic-bookings.sqlite`, created automatically when run locally outside tests) and **PostgreSQL 18.4 / Supabase** opt-in via `DATABASE_PROVIDER=postgres` (no silent fallback).
- **Migrations (`supabase/migrations/`):** `0001_initial_schema.sql` through `0006_audit_retention_and_staff_refund_policy.sql` (least-privilege `kdc_app` role with `NOBYPASSRLS`, RLS enabled, append-only audit histories, audit SELECT/INSERT policies, `ON DELETE RESTRICT` FK protection, optional `patient_email`).
- **Security & Ops:** Custom zero-dep Redis TLS sliding-window rate limiter (`server/rateLimiter.ts`, fail-closed `503`), distributed retention lease (`server/retentionScheduler.ts`), bounded `SIGTERM`/`SIGINT` shutdown (`server/shutdownCoordinator.ts`), strict CSP headers (`server.ts`), redacted logging (`server/securityLogging.ts`), CSV formula-injection neutralization (`src/utils/csvExport.ts`).
- **Dual Themes:** **Light Clinical Teal** default (`:root[data-theme="light"]`, `src/skins/light/`) and **Dark Obsidian** (`src/`). Keep Fraunces, Inter / Plus Jakarta Sans / DM Sans, and IBM Plex Mono typography. **Do not add GSAP, Lenis, or Three.js without explicit user approval.**

---

## 3. Folder Contents

| Path | Contents |
| --- | --- |
| `src/` | React frontend (pages, dark & light skins, booking forms, `/desk`, `/staff/dashboard`, `/doctor/dashboard`, `PaymentManagementPanel`, utilities, assets) |
| `public/` | Favicons, logos, `theme-init.js`, `robots.txt`, `sitemap.xml` |
| `server.ts` & `server/` | Express server, RBAC auth, booking/payment APIs, slip HTML/PDF/cancel routes, SQLite & PostgreSQL repositories, migration/reconciliation tools |
| `supabase/migrations/` | Ordered SQL migrations `0001`–`0005` |
| `tests/` | 18 automated test suites (`node:test` + `tsx`) |
| `docs/` | Project design, migration, deployment, and stage documentation |
| `reports/` | Latest 2026-12-27 Startup Toolkit audits + Stage 7.3H / 8B / Optional Email closure reports |
| `.agents/rules/` | Project-level `krishna-dental-clinic.md` rule |
| `.agents/skills/` | Project-scoped `public-api-review` skill |
| Root configs | `package.json`, `package-lock.json`, `tsconfig.json`, `vite.config.ts`, `index.html`, `metadata.json`, `.env.example`, `.gitignore`, `.dockerignore`, `.node-version`, `README.md`, `AGENTS.md`, `DESIGN.md` |

---

## 4. Local Setup & Verification Commands

```bash
# 1. Install dependencies (Node >= 22.13 required)
npm ci

# 2. Copy env template (never commit real secrets)
cp .env.example .env

# 3. Development server (Vite middleware + Express + SQLite)
npm run dev

# 4. TypeScript type-check (note: ESLint is not configured)
npm run lint

# 5. Automated test suite (uses isolated temp DBs; blocks touching data/clinic-bookings.sqlite)
#    PowerShell:
#      $env:KDC_FORBID_DEFAULT_SQLITE_PATH='true'; npx tsx --test --test-concurrency=1 tests/*.test.ts
#    macOS / Linux:
KDC_FORBID_DEFAULT_SQLITE_PATH='true' npx tsx --test --test-concurrency=1 tests/*.test.ts

# 6. Production build & start
npm run build
npm start
```

> **Last Verified Baseline (2026-12-29):**  
> - `npm run lint` (`tsc --noEmit`): **PASS** (exit `0`)  
> - `npm test`: **96 tests — 86 passed, 0 failed, 10 skipped** (live-PG tests skipped when `TEST_DATABASE_URL` / `TEST_MIGRATION_DATABASE_URL` are unset)
> - `npm audit`: **0 vulnerabilities** across production and development dependencies; dependency updates and major-version decisions are recorded in `docs/DEPENDENCY_AUDIT_REPORT.md`.

---

## 5. Intentionally Excluded From This Export

For patient privacy, security, and size hygiene, the following were **not** copied:
- `data/` (local SQLite patient booking database)
- `.env` / `.env.*` real secrets (`.env.example` is included)
- `node_modules/` and `dist/` (regenerate with `npm ci` and `npm run build`)
- Old delivery backups (`client-delivery-*`, `FINAL-CLIENT-DELIVERY-*`, `*.zip`) and unreferenced `dental-3d-particles-4k.png`
- Third-party imported skill libraries under `.agents/skills/` and skill-migration inventories (`ANTHROPIC_*`, `MENGTO_*`, `antigravity-skills-inventory.json`, `ANTIGRAVITY_SKILLS_MASTER_INDEX.md`)
