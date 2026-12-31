# DESIGN.md — Krishna Dental Clinic

This is the authoritative design reference for Krishna Dental Clinic (Chilakaluripet, Palnadu, Andhra Pradesh). Always preserve the established dual-theme brand system, real clinical assets, and React + TypeScript architecture unless the clinic owner explicitly approves a redesign.

## Design intent
A refined, metropolitan-standard dental clinic experience with calm authority, clinical credibility, and warm human clarity. The interface should feel like a trusted specialist practice—never a generic SaaS template, hospital portal, or discount marketplace.

## Dual-theme visual direction
- **Default First-Visit Theme — Light Clinical Teal (`src/skins/light/` & `:root[data-theme="light"]` in `src/index.css`)**:
  - Clinical teal (`#087E83`, deep teal container `#075E63` / `#043C40`–`#0C757C` hero & glassy booking surfaces) balanced with crisp neutral surfaces (`#F7F8F5`, `#FFFFFF`, `#EFF3F0`) and warm secondary callouts (`#F8E8D9` / `#A35524`).
  - Applied on `<html data-theme="light">` before first paint (`public/theme-init.js` + `src/context/ThemeContext.tsx`) so first-time visitors see Light Clinical Teal immediately with zero flash while returning visitors keep their saved preference.
- **Alternative Theme — Dark Obsidian (`src/` & `@theme` in `src/index.css`)**:
  - Surfaces: deep obsidian (`#030303`, `#040404`, `#070707`) with restrained layered glass panels (`#0B0B0B` / `rgba(11, 14, 15, 0.68)`).
  - Primary brand accents: luminous clinical cyan (`#77D1D4`) and deep teal (`#295E60`).
  - Secondary/status accents (used selectively where established): green (`#75B685`), muted violet (`#8C75D2`), warm alert amber, and soft error coral (`#F28B82`).
  - Text hierarchy: `#F8F8F8` / `#FFFFFF` primary, `#D6E3E4` editorial hero copy, `#999999` / `#888888` secondary/muted.
- **Parity Across Themes**:
  - Keep layout parity, theme-switching behavior, navigation consistency, and feature completeness synchronized across all existing light and dark theme functionality.
- **Imagery & Surfaces**:
  - Authentic supplied clinic and **Dr. Saravan Kumar Vemula** photography only.
  - Purposeful frosted glass (`glass-surface`, `glass-modal-panel`, `booking-glass-teal-card`), crisp 1px rim borders, and subtle specular sheen (`glass-sheen`)—never decorative AI rainbow blobs or excessive nested boxes.

## Design tokens & CSS architecture
- Use the semantic CSS custom properties defined in [src/index.css](src/index.css) (`@theme` for dark mode and `:root[data-theme="light"]` for light mode).
- Do not scatter arbitrary literal hex colors, ad-hoc font families, or conflicting local token files across components.

## Typography
- Load fonts via [Google Fonts CSS API v2](https://fonts.google.com/) variable axes in [index.html](index.html) (`display=swap`, `font-optical-sizing: auto`, `font-synthesis: none`), governed by the `google-fonts-typography` skill:
  - **Dark Mode**: `Inter` (`--font-display`, `--font-headline`, `--font-title`, `--font-body`, `--font-label`), `IBM Plex Mono` (`--font-mono` with `tabular-nums`), and **Fraunces** italic accents (`--font-serif`) reserved for Vision page editorial highlights.
  - **Light Mode**: `Plus Jakarta Sans` (`--font-display`, `--font-headline`), `DM Sans` (`--font-title`, `--font-body`, `--font-label`), `Fraunces` (`--font-serif`) for editorial headings/quotes, and `IBM Plex Mono` (`--font-mono`) for tabular schedules, dates, and phone numbers.
- Maintain balanced display headings (`text-wrap: balance`), comfortable mobile body legibility (with `>= 16px` mobile form controls), and tabular numeric alignment for clinic hours, dates, and Clinic Desk entries. Do not introduce treatment prices or consultation fees unless explicitly approved.

## Page priorities (recommendations)
1. **Home (`home`)**: Rounded clinical teal/obsidian hero featuring Dr. Saravan Kumar Vemula above the fold, clear value proposition, concise vision preview, Chilakaluripet directions/hours, and clear booking/contact CTAs.
2. **Treatments & Services (`treatments`)**: Clear, non-alarmist procedure explanations with direct treatment-scoped booking links (no unapproved fee claims).
3. **Awards & Certifications (`awards`)**: Verified certificates and credentials only; viewport-centered detail modals are recommended where citation previews are shown.
4. **Vision & Philosophy (`vision`)**: Clinical mission with `Fraunces` italic accents, interactive Canvas2D molar particle visual (`InteractiveMolarParticles.tsx`), Dr. Saravan's poster, and clinical interests.
5. **ShoutOuts (`shoutout`)**: Session feedback structure keeping verified/consented boundary intact.
6. **Appointment Booking (`booking`)**: Preserve the existing Date + Session (`Morning` / `Afternoon` / `Evening`) workflow, backend endpoints (`/api/bookings`, `/api/slots`), SQLite storage, PDF slip signing/generation, and WhatsApp links.
7. **Clinic Desk (`desk`)**: Preserve the protected staff schedule view (`noindex,nofollow`) with passcode authentication.

## Interaction and motion (recommendations & guardrails)
- Reuse `src/components/MotionPrimitives.tsx` (`SmoothScrollRoot`, `ScrollReveal`, `ParallaxVisual`), `src/utils/globalButtonPress.ts` press-and-rebound feedback, CSS transitions in `src/index.css`, and lightweight Canvas2D visuals (`InteractiveMolarParticles.tsx`). Specific interaction patterns (press feedback, specular sheen, modal placement) are design recommendations rather than rigid requirements.
- **Do not install GSAP, Lenis, Three.js, or external shader libraries without explicit approval.**
- Animate composited properties (`transform`, `opacity`) smoothly, provide `prefers-reduced-motion: reduce` fallbacks that keep all content immediately visible, and never make critical navigation or booking actions depend on hover or motion.

## Accessibility & responsive quality
- Target WCAG 2.2 AA contrast across both dark obsidian and light clinical teal surfaces (including `#booking-form-section` frosted glass controls).
- Ensure persistent form labels, clear inline validation and error recovery, visible `:focus-visible` outlines, keyboard-dismissible popovers/modals, and descriptive alt text.
- Test desktop (`1280px`–`1440px`), tablet (`768px`), and mobile (`390px`) widths; fix actual horizontal overflow issues at the component level rather than using `overflow-x: clip` to conceal broken layouts.

## Performance
- Keep above-the-fold hero imagery eager (`loading="eager"`, `fetchPriority="high"`), lazy-load secondary media/routes (`ClinicDirectionsMap`, non-home pages), cap canvas DPR at `2`, and pause canvas loops offscreen or when hidden.
