# Antigravity prompts — Krishna Dental Clinic

Use these in order. Keep each phase separate and review the result before proceeding.

## Prompt 01 — Repository and capability audit

Inspect the complete existing Krishna Dental Clinic React + TypeScript repository. Read `AGENTS.md`, `DESIGN.md`, and the relevant installed skill instructions before doing any work.

Map the existing routes, pages, components, styling system, assets, package scripts, appointment/contact flows, integrations and tests. Identify broken behavior, responsive defects, accessibility gaps, SEO gaps, performance risks and design inconsistencies.

Return:
1. A concise architecture map.
2. A prioritized issue list (critical/high/medium/low).
3. A proposed implementation sequence with affected files.
4. A list of commands available for validation.

Do not edit files in this phase. Do not invent clinic facts or doctor credentials.

## Prompt 02 — Design system proposal

Using `DESIGN.md` and Taste Skill, inspect the current logo, colors, typography and existing page patterns. Propose a coherent token system and component standards for the clinic. Preserve existing brand identity unless a redesign is explicitly approved.

Specify color tokens, typography, spacing, content widths, buttons, navigation, cards, form states, image rules, responsive behavior, motion and accessibility. Explain which current components need adaptation. Do not modify source files until the proposal is reviewed.

## Prompt 03 — Homepage refinement

Refine the homepage only. Preserve routing and all working integrations. Improve the hero, clinic introduction, doctor profile entry point, key treatments, trust signals, appointment/contact CTA and footer hierarchy.

Use real approved assets where available. Do not create fake testimonials, awards, patient counts or medical claims. Implement responsive behavior and meaningful keyboard/focus states. Test the homepage at mobile, tablet and desktop widths and report the commands/results.

## Prompt 04 — Doctor profile and services

Improve the doctor profile and treatments/services pages. The doctor's correct name is Dr. Saravan Kumar Vemula. Use only verified facts already in the project or explicitly supplied by the clinic owner. Organize services so patients can understand what each treatment is and when to ask the clinic for an assessment. Do not diagnose users, promise outcomes or invent credentials, fees or clinical claims.

Preserve existing navigation and approved content. Test all relevant links and responsive layouts.

## Prompt 05 — Awards, certifications and clinic vision

Improve the Awards & Certifications and Clinic Vision pages. Display only genuine, supplied and verifiable awards/certificates. Do not fabricate logos, dates, institutions or certificate names. Present the clinic's vision in clear, credible language. Keep page structure consistent with `DESIGN.md`.

## Prompt 06 — Appointment/contact flow audit

Review every appointment/contact interaction end to end. Verify labels, validation, error/success states, keyboard operation, mobile usability, destination/integration behavior and privacy-sensitive fields. Do not change backend contracts or provider integrations without documenting the impact and asking first. Never expose secrets in frontend code or logs.

## Prompt 07 — React Bits component selection

Browse React Bits and identify at most three components that solve specific problems in the current clinic site. For each, explain the benefit, bundle/dependency cost, accessibility and reduced-motion behavior. Do not install the entire library. Implement only approved components and keep a graceful fallback.

## Prompt 08 — Final quality gate

Run the project's available lint, type-check, tests and production build. Inspect the production-rendered website at mobile, tablet and desktop sizes. Use Impeccable to critique/audit the relevant pages and Jury for an independent visual review where its prerequisites are met.

Fix verified issues. Report:
- files changed,
- features and behavior tested,
- commands executed and actual results,
- accessibility/responsive/performance findings,
- known issues and any required owner-provided assets or approvals.

Do not claim checks passed unless they were actually run.
