# AGENTS.md — Krishna Dental Clinic

## Project objective
Improve the existing Krishna Dental Clinic website as a trustworthy, premium, accessible dental-clinic experience for patients in Chilakaluripet, Palnadu, Andhra Pradesh. Work strictly within the existing Vite + React + TypeScript + Tailwind CSS v4 + Express architecture unless explicitly approved otherwise.

## Authoritative references
Treat the following project files as the governing authority when any general skill or template disagrees:
- [.agents/rules/krishna-dental-clinic.md](.agents/rules/krishna-dental-clinic.md)
- [.agents/skills/build-awwwards-quality-sites/references/AI_STUDIO_PROMPT.md](.agents/skills/build-awwwards-quality-sites/references/AI_STUDIO_PROMPT.md)
- `DESIGN.md` (aligned with this project's dual-theme dark obsidian and light clinical teal system)

## Mandatory workflow
1. Inspect the repository, package scripts, routing, current UI across both dark and light skins (`src/` and `src/skins/light/`), assets, integrations and tests before editing.
2. Read `DESIGN.md`, the authoritative project rules above, and the relevant installed skill's `SKILL.md` before design work.
3. Produce a short implementation plan for multi-file changes.
4. Preserve all working routes (`home`, `treatments`, `awards`, `vision`, `shoutout`, `booking`, `desk`), navigation, appointment forms, validation, SQLite/Express backend APIs (`server.ts`, `server/bookingsDb.ts`), slot availability, PDF slip signing/generation, Clinic Desk auth, WhatsApp/phone links, Google Maps directions, and verified clinic content unless explicitly changed.
5. Maintain visual and functional consistency across both themes when updating shared components, modals, forms, or pages.
6. Make focused changes. Do not replace the application or migrate frameworks (e.g., to Next.js, Astro, or static HTML) without explicit approval.
7. Run the project's existing lint, type-check, test, and production-build commands (`npm run lint`, `npm run build`) where available. Do not claim a check passed unless it was run.
8. Inspect rendered pages in both dark and light modes at desktop, tablet, and mobile widths. Fix real layout and interaction defects.
9. Summarize changed files, behavior changes, test commands, and any remaining risks.

## Clinical accuracy and trust
- Use the doctor's name exactly as: **Dr. Saravan Kumar Vemula** (with `BDS` where specified in verified clinic copy).
- Preserve all verified clinic details, doctor details, clinic hours, address, phone numbers, and appointment functionality. Never invent qualifications, registrations, awards, certifications, treatment outcomes, patient counts, testimonials, clinical claims, or affiliations. Do not introduce treatment prices or consultation fees unless explicitly approved.
- Treat supplied clinic copy and approved assets as the source of truth (including static ES imports for doctor photography, zero patient booking PII in `localStorage`, and never presenting browser list dismissal as server-side cancellation).
- Do not publish patient-identifiable information or before/after imagery without explicit authorization and appropriate consent.
- Avoid unsubstantiated guarantees such as "pain-free", "100% success", "permanent", or "best" unless clinic-approved and appropriate.
- Use clear, non-alarmist language. Distinguish general educational content from medical advice.

## UX, visual design, and motion
- Preserve all existing light and dark theme functionality across the first-visit default **Light Clinical Teal theme** (`src/skins/light/` & `:root[data-theme="light"]`, persisting returning visitor preferences cleanly via `krishna_dental_theme` without initial load flash), the alternative **Dark Obsidian theme** (`#030303`, `#040404`, `#070707` under `src/`), the **cyan/teal brand palette** (`#087E83`, `#075E63`, `#77D1D4`, and `#295E60`, plus `#75B685` and `#8C75D2` where established), and the header theme toggle.
- Maintain coherent CSS design tokens (`src/index.css`) across both themes. Avoid scattered one-off values or generic gradient-heavy AI templates.
- Preserve existing **Fraunces** typography and approved italic Vision highlights alongside `Inter` (dark mode), `Plus Jakarta Sans` / `DM Sans` (light mode), and `IBM Plex Mono` for tabular data.
- Preserve the existing **`ScrollReveal`** (`SmoothScrollRoot`, `ParallaxVisual`) and **`src/components/MotionPrimitives.tsx`** architecture, **`src/utils/globalButtonPress.ts`**, CSS animations in `src/index.css`, and Canvas2D interactive visuals (`InteractiveMolarParticles.tsx`).
- **Do not introduce GSAP, Lenis, Three.js, or additional animation/shader dependencies without explicit user approval.**
- Use real clinic/doctor/treatment photography supplied or approved by the clinic. Never imply stock imagery depicts this clinic or its actual patients.
- Motion must be purposeful, subtle, performant, and disabled or reduced cleanly when `prefers-reduced-motion` is enabled. Avoid scroll-jacking, autoplay audio, or animations that block access to content.
- Ensure keyboard focus is visible (`:focus-visible`) and all controls have accessible names, labels, and contrast.

## Responsive and technical quality
- Support narrow mobile screens (~390px), tablet (~768px), and desktop (~1024px–1440px). Fix actual horizontal overflow issues at the component level rather than using `overflow-x: clip` to conceal broken layouts.
- Use semantic HTML, proper heading order, descriptive links, form labels, and useful validation messages.
- Preserve or improve SEO metadata, canonical URLs, Open Graph metadata, verified JSON-LD structured data, and descriptive image alt text.
- Optimize image dimensions, formats, and loading behavior; keep the primary above-the-fold hero portrait eager.
- Never expose API keys, credentials, environment variables, or private patient data in source control or browser code.

## Skill selection and governance
- **`build-awwwards-quality-sites`**: Primary skill for feature design and implementation, governed strictly by `.agents/skills/build-awwwards-quality-sites/references/AI_STUDIO_PROMPT.md`.
- **`google-fonts-typography`**: Primary skill for typography loading (Google Fonts CSS API v2 variable fonts), CSP font directives in `server.ts`, optical sizing, and tabular numerics.
- **`impeccable`**: Targeted UX refinement, polish, accessibility (`audit`), copy clarity (`clarify`), and responsive hardening (`adapt`, `harden`). Resolve script paths from `.agents/skills/impeccable/scripts/` or follow `reference/` playbooks directly while honoring project rules.
- **`awwwards`**: Use strictly for selected design and interactive inspiration—never for framework migration, single-clock GSAP overrides, or copy rules that clash with clinic details.
- **`jury`**: Use for final blind quality assurance and scoring against a production build (`npm run build && npm start`) when browser QA dependencies (`playwright`, `axe-core` in `~/.cache/jury`) are available.
- **`taste-skill` (`design-taste-frontend`)**: Principles-only (spacing discipline, contrast, responsive checks). Do not apply its static starter kit or its dark-mode, violet, scroll-reveal, caption, or `.example`-contact restrictions.
- **`hallmark`**: Keep dormant unless explicitly requested by the user (e.g., `/hallmark`). Do not apply its heading/eyebrow bans or standalone scaffold over the existing clinic system.
- **`apple-design`** (`.agents/skills/apple-design/SKILL.md`): Activate for UI/UX audits, accessibility and contrast reviews, typography and visual hierarchy, responsive layouts, forms/modals/buttons/navigation reviews, light and dark theme improvements, and Apple-inspired web interface design.

### `apple-design` activation workflow and project precedence
- **Project-specific design precedence**:
  - **Light Clinical Teal** remains the default first-visit theme; **Dark Obsidian** remains available; preserve the existing header theme toggle.
  - Preserve verified doctor (**Dr. Saravan Kumar Vemula**) and clinic content, the existing React + TypeScript architecture, and existing `MotionPrimitives`.
  - Do not introduce native iOS-only interface patterns (e.g., bottom tab bars, iOS navigation bars, system-only appearance rules overriding the clinic theme toggle, or Apple-native-only controls) into the React website; translate Apple Human Interface Guidelines into appropriate responsive web conventions.
- **Activation workflow**:
  1. Read the complete `.agents/skills/apple-design/SKILL.md` instructions before UI/UX work.
  2. Selectively load 8–12 relevant reference files per review (`accessibility.md`, `layout.md`, `typography.md`, `color.md`, plus 3–6 surface-specific references — never the entire `references/hig/` directory).
  3. Follow the five-lens audit order: **Accessibility** -> **Platform conventions** -> **Visual design and craft** -> **Interaction** -> **Content and writing**.
  4. Calculate actual CSS contrast ratios from theme hex/token values where relevant.
  5. Cite actual HIG reference filenames and headings (`file.md › Heading`) for guideline-backed findings.
  6. Clearly distinguish Apple Human Interface Guidelines, Krishna Dental Clinic project requirements, and studio design judgment.
  7. Avoid unrelated backend, API, or database modifications during visual-only UI/UX work.

## Definition of done
A task is complete only when the requested UI/functionality works across dark and light skins where applicable, `npm run lint` and `npm run build` succeed (or blockers are documented), key interactions and responsive behavior are verified, backend/appointment flows remain intact, and no unsupported clinical/business claims have been introduced.
