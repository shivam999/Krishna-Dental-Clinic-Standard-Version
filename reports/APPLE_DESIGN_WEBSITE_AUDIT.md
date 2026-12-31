# Apple Design UI/UX Audit — Krishna Dental Clinic

**Audit Date:** December 15, 2026  
**Scope:** Read-only UI/UX, accessibility, visual craft, interaction, and content audit of the Krishna Dental Clinic web application across **Light Clinical Teal** (first-visit default) and **Dark Obsidian** themes.  
**Authoritative Governance:** [`.agents/skills/apple-design/SKILL.md`](.agents/skills/apple-design/SKILL.md), [`AGENTS.md`](AGENTS.md), [`DESIGN.md`](DESIGN.md), and [`.agents/rules/krishna-dental-clinic.md`](.agents/rules/krishna-dental-clinic.md).

> [!NOTE]
> **Audit-Only Verification:** No application source files, styles, routes, backend modules, database files, or migrations were altered during this audit. All contrast ratios were computed programmatically using WCAG 2.x relative luminance and alpha compositing from the exact token values in [`src/index.css`](src/index.css) via the skill's [`contrast.mjs`](.agents/skills/apple-design/scripts/contrast.mjs) math.

---

## 1. Executive Summary & Audit Framework

Krishna Dental Clinic's dual-theme web application already demonstrates strong foundational engineering: dedicated static ES imports for doctor photography, `16px` mobile input floor to prevent iOS Safari auto-zoom, safe-area inset padding, tabular numerals (`font-variant-numeric: tabular-nums`), non-blocking `prefers-reduced-motion` guards, accessible dialog focus restoration in the booking modal, and zero patient PII persistence in `localStorage`.

Evaluating both **Light Clinical Teal** (`src/skins/light/` + `:root[data-theme="light"]`) and **Dark Obsidian** (`src/` + `@theme`) through Apple's five-lens review order reveals **15 actionable findings** (**3 Critical**, **5 High**, **5 Medium**, **2 Low**):

| Severity | Count | Key Themes |
| :--- | :---: | :--- |
| **Critical** | 3 | Glass card `--color-muted` contrast collapse (`2.60:1`) and Light `.bg-surface-container-lowest:hover` black-pill CSS override; missing `<label htmlFor>` / broken modal `aria-describedby`; Light terracotta focus outline failing contrast (`1.11:1`–`2.25:1`) on teal bands |
| **High** | 5 | Sub-`44×44` px touch / `< 28` px inline hit targets; unconfirmed destructive `Cancel` appointment button in Staff Dashboard; 370 ms artificial close delay + `.ios-picker-menu` light/dark mobile sheet conflict; Dark hero gradient & border token contrast (`1.12:1`–`2.98:1`); Header density, 1s live-clock re-renders, misleading `User` icon CTA, & inaccessible quick-reason listbox |
| **Medium** | 5 | Content-layer `backdrop-filter` glass misuse & missing `prefers-reduced-transparency` fallbacks; shared Portal typography/token drift & `text-error` alerts; conflicting Light active transforms & dead CSS classes; ambiguous/inconsistent button copy; continuous ambient logo/aura animations |
| **Low** | 2 | Dark vs Light token/border/radius drift across parallel skin trees; static-only verification boundary requiring rendered visual inspection of 390px modal confirmation wrapping |

### Authority Separation (Guidelines vs. Project Rules vs. Studio Judgment)

Throughout this report, recommendations explicitly separate:
- **Apple Human Interface Guidelines (Apple HIG):** Evidence-backed guidance cited verbatim (`< 15` words) from the 11 HIG files (`accessibility.md`, `buttons.md`, `color.md`, `dark-mode.md`, `entering-data.md`, `layout.md`, `liquid-glass.md`, `modality.md`, `text-fields.md`, `typography.md`, `writing.md`) and [`cross-platform.md`](.agents/skills/apple-design/references/cross-platform.md), translated into responsive React + Tailwind CSS web conventions without native iOS-only patterns (such as bottom tab bars).
- **Krishna Dental Clinic Project Requirements:** Mandatory constraints in [`AGENTS.md`](AGENTS.md) and [`DESIGN.md`](DESIGN.md) — preserving Light Clinical Teal default, Dark Obsidian toggle, **Dr. Saravan Kumar Vemula** (`BDS`), verified Chilakaluripet copy, `MotionPrimitives`, `ScrollReveal`, `InteractiveMolarParticles`, and existing routes/backends.
- **Studio Judgment:** Web engineering and clinical ergonomics trade-offs (e.g., consolidating duplicated Light/Dark page logic, timer state isolation, and portal density refinement).

---

## 2. Quantitative CSS Contrast Audit

Computed from [`src/index.css`](src/index.css#L3-L314) and [`src/index.css`](src/index.css#L1196-L1254) using WCAG 2.x relative luminance (`4.5:1` minimum for normal text `≤ 17 pt`, `3.0:1` for large text `≥ 18 pt` / bold `≥ 14 pt` and UI component borders/focus indicators).

### 2.1 Light Clinical Teal (`:root[data-theme="light"]`)

| Pair / Context | Foreground | Background (Composited) | Ratio | Status |
| :--- | :--- | :--- | :---: | :--- |
| Primary body text on page | `#1B1B22` (`--color-on-surface`) | `#F7F8F5` (`--color-background`) | **16.06:1** | Pass (AAA) |
| Primary text on white cards | `#1B1B22` (`--color-on-surface`) | `#FFFFFF` (`--color-surface-container-lowest`) | **17.12:1** | Pass (AAA) |
| Secondary text on white / page | `#4A4455` (`--color-on-surface-variant`) | `#FFFFFF` / `#F7F8F5` | **9.34:1** / **8.76:1** | Pass (AAA) |
| Muted text on white / page / subnav | `#5A7376` (`--color-muted`) | `#FFFFFF` / `#F7F8F5` / `#EFF3F0` | **5.06:1** / **4.75:1** / **4.52:1** | Pass (AA) |
| Muted text on `surface-container` | `#5A7376` (`--color-muted`) | `#E8EFEB` (`--color-surface-container`) | **4.33:1** | **Fail (< 4.5:1)** |
| **Muted text inside `.booking-glass-teal-card`** | `#5A7376` (`--color-muted` inherited) | `#04363B` (booking card teal) | **2.60:1** | **Critical Fail** |
| Primary CTA white on teal | `#FFFFFF` (`--color-on-primary`) | `#087E83` (`--color-primary`) | **4.86:1** | Pass (AA) |
| Teal link/text on white cards | `#087E83` (`--color-primary`) | `#FFFFFF` (`--color-surface-container-lowest`) | **4.86:1** | Pass (AA) |
| Teal link/text on subnav / surface-variant | `#087E83` (`--color-primary`) | `#EFF3F0` / `#DCECE7` | **4.34:1** / **3.98:1** | **Fail (small text)** |
| Portal `Collect Payment` tinted pill | `#087E83` (`text-primary`) | `rgba(8,126,131,0.15)` on `#FFFFFF` (`#DAF1F2`) | **3.97:1** | **Fail (12px semibold)** |
| **Global Light `:hover` bug w/ `text-primary` span** | `#087E83` (un-overridden child) | `#1B1B22` (`--color-on-surface` forced bg) | **3.52:1** | **Fail (< 4.5:1)** |
| **Global Light `:hover` bug w/ `text-on-surface-variant` child** | `#4A4455` (un-overridden child) | `#1B1B22` (`--color-on-surface` forced bg) | **1.83:1** | **Critical Fail** |
| Error alert `text-error` vs `text-on-error-container` | `#BA1A1A` vs `#93000A` | `#FFDAD6` (`--color-error-container`) | **5.00:1** vs **7.24:1** | Pass (`on-error-container` stronger) |
| Hero badge `hero-accent` on right hero edge | `#F3E8C8` (`--color-hero-accent`) | `rgba(255,255,255,0.14)` on `#0C757C` | **3.40:1** | **Fail (11px uppercase)** |
| Hero muted copy on right hero edge | `#C2E1E2` (`--color-hero-muted`) | `#0C757C` (hero gradient end) | **3.94:1** | **Fail (< 4.5:1)** |
| **Focus outline `--color-secondary` on white** | `#A35524` | `#FFFFFF` | **5.41:1** | Pass |
| **Focus outline `--color-secondary` on teal UI** | `#A35524` | `#087E83` / `#075E63` / `#043C40` | **1.11:1** / **1.39:1** / **2.25:1** | **Critical Fail (< 3:1)** |
| Input border `--color-outline` on white | `#7B7486` | `#FFFFFF` | **4.48:1** | Pass (≥ 3:1 UI) |
| Card/button border `--color-outline-variant` on white | `#C8D7D1` | `#FFFFFF` | **1.49:1** | **Low UI Boundary (< 3:1)** |
| `.booking-glass-teal-card` border on `#04363B` | `rgba(134,224,226,0.34)` | `#04363B` | **2.31:1** | **Fail (< 3:1 UI)** |

### 2.2 Dark Obsidian (`:root` / `@theme`)

| Pair / Context | Foreground | Background (Composited) | Ratio | Status |
| :--- | :--- | :--- | :---: | :--- |
| Primary text on obsidian / card | `#F8F8F8` (`--color-on-surface`) | `#030303` / `#070707` | **19.42:1** / **18.96:1** | Pass (AAA) |
| Secondary text on obsidian / card / container | `#999999` (`--color-on-surface-variant`) | `#030303` / `#070707` / `#0B0B0B` | **7.24:1** / **7.07:1** / **6.91:1** | Pass (AA+) |
| Muted text on obsidian / card / high | `#888888` (`--color-muted`) | `#030303` / `#070707` / `#121212` | **5.82:1** / **5.68:1** / **5.28:1** | Pass (AA) |
| **Muted text inside `.booking-glass-teal-card`** | `#888888` (`--color-muted` inherited) | `#04363B` (booking card teal) | **3.71:1** | **Fail (< 4.5:1)** |
| Primary CTA obsidian on aqua | `#030303` (`--color-on-primary`) | `#77D1D4` (`--color-primary`) | **11.64:1** | Pass (AAA) |
| Portal `Collect Payment` tinted pill | `#77D1D4` (`text-primary`) | `rgba(119,209,212,0.15)` on `#070707` | **8.88:1** | Pass (AAA) |
| Hero accent on right hero edge | `#77D1D4` (`--color-hero-accent`) | `#456F70` (hero gradient end) | **3.15:1** | **Fail (small text)** |
| **Hero muted on right hero edge** | `#A9C2C4` (`--color-hero-muted`) | `#456F70` (hero gradient end) | **2.98:1** | **Fail (< 4.5:1 & < 3:1)** |
| Error `text-error` vs `text-on-error-container` | `#F28B82` vs `#F8B4AE` | `rgba(242,139,130,0.14)` on `#070707` | **7.05:1** vs **9.73:1** | Pass (`on-error-container` stronger) |
| Input border `--color-outline` on `#070707` | `#262626` | `#070707` | **1.33:1** | **Fail (< 3:1 UI)** |
| Card/panel border `--color-outline-variant` / `border-panel` | `#171717` | `#070707` | **1.12:1** | **Fail (< 3:1 UI)** |
| Avatar/portal input border `--color-border-avatar` on `#070707` | `#222222` | `#070707` | **1.27:1** | **Fail (< 3:1 UI)** |

---

## 3. Five-Lens Surface Coverage Matrix

All 7 required surfaces were audited in order across both themes:

1. **Lens 1 — Accessibility:** Contrast failures on `.booking-glass-teal-card` (`text-muted`), Light focus outline (`#A35524` on teal), unassociated `<label>` fields in portals, missing `aria-describedby` in modal forms, and sub-`44px` hit targets (`TreatmentsPage`, calendar cells, portal row pills).
2. **Lens 2 — Platform Conventions:** Misaligned desktop header listbox without keyboard arrow support, dead `.ios-picker-menu` Light CSS vs colliding Dark mobile bottom-sheet CSS, and inconsistent native `<select>`/`<input type="date">` controls in clinic portals vs custom `UpwardSelect` in patient flows.
3. **Lens 3 — Visual Design & Craft:** Unlayered Light `:hover` black-background rule clobbering Tailwind hover classes, Dark Obsidian `#456F70` hero gradient contrast drop, `#262626`/`#171717` border invisibility (`1.12:1`–`1.33:1`), content-layer `backdrop-filter` glass overuse without `prefers-reduced-transparency`, and dark-to-light skin drift in `BookingPage`.
4. **Lens 4 — Interaction:** Immediate unconfirmed `Cancel` action on live appointments (`StaffDashboardPage`), 370 ms artificial dismiss delay on Light modal `×` button (`QuickBookingModal`), conflicting `:active` rules + JS press override, and 1-second `Header` timer re-renders.
5. **Lens 5 — Content & Writing:** Non-action desktop/mobile split label (`"APPOINTMENT DETAILS"` / `"CONSULTATION"`), four conflicting booking verb variations across global chrome (`"Book online"`, `"Schedule"`, `"Book Appointment"`, `"Book an Appointment"`), mixed casing across portal forms, and uninformative `"Invalid"` error gaps.

---

## 4. Detailed Findings (Classified by Severity)

---

### CRITICAL FINDINGS

#### AUD-01 — Light-Mode Unlayered `.bg-surface-container-lowest:hover` Clobber & `.booking-glass-teal-card` `--color-muted` Contrast Collapse
- **Severity:** **Critical**
- **Lens:** 1. Accessibility / 3. Visual Design & Craft
- **Authority Classification:** Apple HIG + Project Requirement (`DESIGN.md` token integrity)
- **Page / Component:**
  - `BookingPage` & `AppointmentBookingForm` ([`src/skins/light/components/AppointmentBookingForm.tsx`](src/skins/light/components/AppointmentBookingForm.tsx#L952-L970), [`#L1778`](src/skins/light/components/AppointmentBookingForm.tsx#L1778), [`#L1925-L1955`](src/skins/light/components/AppointmentBookingForm.tsx#L1925-L1955); [`src/components/AppointmentBookingForm.tsx`](src/components/AppointmentBookingForm.tsx#L872-L1854))
  - `HomePage` ([`src/skins/light/pages/HomePage.tsx`](src/skins/light/pages/HomePage.tsx#L365-L374))
  - `HomeVisionPreview` ([`src/skins/light/components/HomeVisionPreview.tsx`](src/skins/light/components/HomeVisionPreview.tsx#L49))
  - `TreatmentsPage` ([`src/skins/light/pages/TreatmentsPage.tsx`](src/skins/light/pages/TreatmentsPage.tsx#L193))
  - `Footer` ([`src/skins/light/components/Footer.tsx`](src/skins/light/components/Footer.tsx#L176)) & `Header` ([`src/skins/light/components/Header.tsx`](src/skins/light/components/Header.tsx#L383))
  - Global Stylesheet ([`src/index.css`](src/index.css#L1196-L1208), [`#L1860-L1870`](src/index.css#L1860-L1870))
- **Actual Observed Issue:**
  1. In Light mode, an unlayered CSS rule (`src/index.css:1861-1869`) targets `:is(button, a):is(.bg-surface-container-lowest, .bg-white):not(:disabled):not(.ios-picker-trigger):not([role="option"]):hover` and forces `background-color: var(--color-on-surface)` (`#1B1B22`), `border-color: #1B1B22`, and `color: #FFFFFF`. Because unlayered CSS beats Tailwind v4 `@layer utilities`, it overrides explicit Tailwind hover classes (`hover:bg-primary hover:text-on-primary` on `Download PDF`, `hover:bg-surface-variant` on Footer CTA, `hover:border-primary hover:text-primary` on filter pills and `Copy PDF Link`). White clinic buttons unexpectedly flash solid charcoal-black, and any child element carrying `text-primary` (`3.52:1`) or `text-on-surface-variant` (`1.83:1`) drops below readable contrast on `#1B1B22`.
  2. Inside `.booking-glass-teal-card` (`#04363B` deep teal background on `BookingPage`), [`src/index.css`](src/index.css#L1196-L1208) overrides `--color-on-surface` and `--color-on-surface-variant`, **but omits `--color-muted`**. As a result, `text-muted` resolves to `#5A7376` (Light) and `#888888` (Dark) against `#04363B`, failing WCAG AA contrast (`2.60:1` Light, `3.71:1` Dark) on session hours and helper text.
- **Evidence:**
  - [`src/index.css:1860-1870`](src/index.css#L1860-L1870): unlayered `background-color: var(--color-on-surface);` (`#1B1B22`) overriding `@layer utilities`.
  - [`src/skins/light/components/AppointmentBookingForm.tsx:1778`](src/skins/light/components/AppointmentBookingForm.tsx#L1778) (`text-muted` inside `.booking-glass-teal-card`): `#5A7376` on `#04363B` = **`2.60:1`**.
  - [`src/components/AppointmentBookingForm.tsx:1008-1854`](src/components/AppointmentBookingForm.tsx#L1008-L1854) (`text-muted` inside `.booking-glass-teal-card`): `#888888` on `#04363B` = **`3.71:1`**.
  - Child `text-primary` (`#087E83`) on `#1B1B22` = **`3.52:1`**; `text-on-surface-variant` (`#4A4455`) on `#1B1B22` = **`1.83:1`**.
- **Relevant Apple HIG Reference & Heading:**
  - [`accessibility.md › Vision`](.agents/skills/apple-design/references/hig/accessibility.md#L35-L45): *"Strive to meet color contrast minimum standards."* (Table requires `4.5:1` for text up to `17 pt`.)
  - [`color.md › Best practices`](.agents/skills/apple-design/references/hig/color.md#L20): *"Make sure all your app’s colors work well in light, dark, and increased contrast contexts."*
- **Recommended Correction:**
  1. Remove the global unlayered `.bg-surface-container-lowest:hover` override from [`src/index.css`](src/index.css#L1860-L1870) and instead let each button's semantic Light Clinical Teal hover utilities (`hover:bg-surface-variant`, `hover:border-primary`, `hover:text-primary`, or `hover:bg-primary hover:text-on-primary`) govern consistently.
  2. Add `--color-muted: #BCE2E4;` inside `.booking-glass-teal-card` (`#04363B`), lifting helper contrast to **`> 9.5:1`** in both Light and Dark themes.
- **Regression Risk:** Low. Removing an unlayered global `:hover` rule restores the exact `hover:*` Tailwind classes already authored on Light buttons; verify Light button hover styles on `HomePage`, `TreatmentsPage`, `Header` drawer, `HomeVisionPreview`, and `Footer` closing band so all white pills retain clear hover feedback (`hover:bg-surface-variant` + `hover:border-primary`).

---

#### AUD-02 — Missing Programmatic Form Label Associations & Broken Modal `aria-describedby` Error Bindings
- **Severity:** **Critical**
- **Lens:** 1. Accessibility (Vision & Speech / Screen Reader Semantics)
- **Authority Classification:** Apple HIG + Project Requirement (`AGENTS.md` form labels & validation)
- **Page / Component:**
  - `QuickBookingModal` & `AppointmentBookingForm` ([`src/components/AppointmentBookingForm.tsx`](src/components/AppointmentBookingForm.tsx#L1034-L1185), [`#L1543-L1549`](src/components/AppointmentBookingForm.tsx#L1543-L1549); [`src/skins/light/components/AppointmentBookingForm.tsx`](src/skins/light/components/AppointmentBookingForm.tsx#L1034-L1185), [`#L1543-L1549`](src/skins/light/components/AppointmentBookingForm.tsx#L1543-L1549))
  - `StaffDashboardPage` ([`src/components/portals/StaffDashboardPage.tsx`](src/components/portals/StaffDashboardPage.tsx#L404-L534))
  - `DoctorDashboardPage` ([`src/components/portals/DoctorDashboardPage.tsx`](src/components/portals/DoctorDashboardPage.tsx#L447-L527))
- **Actual Observed Issue:**
  1. In `AppointmentBookingForm` (`modal` variant, `isModal === true`), `phoneInputError` and `ageInputError` render error `<span>` elements without an `id`, and `<input>` fields set `aria-describedby={!isModal ? 'patient-phone-hint' : undefined}`, leaving screen readers with **no programmatic link** between invalid fields and their error text inside the booking modal. Furthermore, `genderInputError` (`#L1182`) and `dateInputError` (`#L1543`) lack `id` and `aria-describedby` links in **both** modal and page modes, and failed submissions do not move focus to the first invalid control.
  2. In `StaffDashboardPage` (10 walk-in/desk scheduling inputs/selects) and `DoctorDashboardPage` (4 clinical consultation inputs/selects/textarea), every `<label>` omits `htmlFor` and every control omits a matching `id`, forcing screen readers to guess field labels or announce unlabeled inputs.
- **Evidence:**
  - [`src/skins/light/components/AppointmentBookingForm.tsx:1034-1048`](src/skins/light/components/AppointmentBookingForm.tsx#L1034-L1048): `aria-describedby={!isModal ? 'patient-phone-hint' : undefined}` and `id={!isModal ? 'patient-phone-hint' : undefined}` omit linking in modal mode (same at lines `1136-1145`). Contrast with the properly wired `patient-email` field (`#L1085-L1101`).
  - [`src/components/portals/StaffDashboardPage.tsx:405-533`](src/components/portals/StaffDashboardPage.tsx#L405-L533): `<label className="block text-[11px] text-muted mb-1">` siblings adjacent to un-ID'd `<input>` / `<select>` controls.
  - [`src/components/portals/DoctorDashboardPage.tsx:448-526`](src/components/portals/DoctorDashboardPage.tsx#L448-L526): `<label className="block text-[12px] text-on-surface-variant mb-1">` siblings without `htmlFor`/`id`.
- **Relevant Apple HIG Reference & Heading:**
  - [`accessibility.md › Vision`](.agents/skills/apple-design/references/hig/accessibility.md#L49): *"Describe your app’s interface and content for VoiceOver."*
  - [`writing.md › Best practices`](.agents/skills/apple-design/references/hig/writing.md#L54): *"Show errors right next to the field, and instruct people how to enter the information correctly"*
  - [`cross-platform.md › Vocabulary`](.agents/skills/apple-design/references/cross-platform.md#L24): Maps VoiceOver to *"ARIA, screen reader"*.
- **Recommended Correction:**
  1. Match the pattern already used on `patient-email` across all `AppointmentBookingForm` fields (`phone`, `age`, `gender`, `city`, `state`, `date`, `session`): unconditionally assign `${idPrefix}<field>-error` and `${idPrefix}<field>-hint` `id`s and bind `aria-describedby`, plus `aria-live="polite"` on error messages and focus management to the first invalid control on submit.
  2. Add explicit `htmlFor` + unique `id` pairs (`staff-walkin-*`, `doc-clin-*`) to all form labels/controls in `StaffDashboardPage` and `DoctorDashboardPage`.
- **Regression Risk:** Negligible. Purely additive DOM IDs and ARIA attributes with zero visual or API change.

---

#### AUD-03 — Light-Mode Focus Indicator Fails Contrast (`1.11:1`–`2.25:1`) on Teal Surfaces; `1px` Focus Ring on Inputs
- **Severity:** **Critical**
- **Lens:** 1. Accessibility (Speech & Mobility — Full Keyboard Navigation)
- **Authority Classification:** Apple HIG + Project Requirement (`AGENTS.md` `:focus-visible` visibility & contrast)
- **Page / Component:**
  - Global Light CSS ([`src/index.css`](src/index.css#L1660-L1663), [`#L1820-L1823`](src/index.css#L1820-L1823))
  - `HomePage` hero buttons, `BookingPage` hero CTA, `QuickBookingModal` close `×`, `Header` announcement/nav, `Footer` closing band (`bg-primary-container`)
  - `AppointmentBookingForm` (`#L1005-L1798`), `PortalLoginPages` (`#L466-L619`), `UpwardSelect`
- **Actual Observed Issue:**
  1. Light mode sets global `:focus-visible { outline: 3px solid var(--color-secondary); outline-offset: 3px; }` (`#A35524` terracotta). While `#A35524` passes on crisp `#FFFFFF` (`5.41:1`), **it virtually disappears against teal surfaces**: **`1.11:1`** on primary buttons (`#087E83`), **`1.39:1`** on the footer closing band & modal header (`#075E63`), and **`2.25:1`** on the `#043C40` Light hero banner. Keyboard users tabbing through hero CTAs, modal close button, or footer CTA lose their focus ring.
  2. Conversely, text inputs and `<textarea>` in `AppointmentBookingForm` (`focus:outline-none focus:ring-1`) and `PortalLoginPages` (`focus:outline-none focus:border-primary`) explicitly **strip the browser/global outline** (`focus:outline-none`) and replace it with a `1px` border color change, violating WCAG 2.2 Focus Appearance minimum perimeter/thickness and becoming nearly invisible on Dark Obsidian (`#262626` -> `#77D1D4` hairline) or inside translucent `.booking-glass-teal-card` inputs.
- **Evidence:**
  - [`src/index.css:1660-1663`](src/index.css#L1660-L1663) & [`1820-1823`](src/index.css#L1820-L1823): `outline: 3px solid var(--color-secondary);` (`#A35524`).
  - Computed contrast: `#A35524` vs `#087E83` = **`1.11:1`**; `#A35524` vs `#075E63` = **`1.39:1`**; `#A35524` vs `#043C40` = **`2.25:1`**.
  - [`src/components/AppointmentBookingForm.tsx:1005`](src/components/AppointmentBookingForm.tsx#L1005) & [`src/components/portals/PortalLoginPages.tsx:619`](src/components/portals/PortalLoginPages.tsx#L619): `focus:outline-none` suppressing the `:focus-visible` ring.
- **Relevant Apple HIG Reference & Heading:**
  - [`accessibility.md › Speech`](.agents/skills/apple-design/references/hig/accessibility.md#L95): *"Let people use the keyboard alone to navigate and interact with your app."*
  - [`color.md › Inclusive color`](.agents/skills/apple-design/references/hig/color.md#L34): *"Avoid using colors that make it hard to perceive content in your app."*
- **Recommended Correction:**
  1. Introduce a semantic `--color-focus-ring` token (in Light mode: `#075E63` on light surfaces, `#FFFFFF` + dark inner gap `box-shadow: 0 0 0 2px #043C40, 0 0 0 4px #FFFFFF` inside dark-teal surfaces like `.surface-hero`, `.bg-primary-container`, `.surface-footer-closing`, `.booking-glass-teal-card`, or a universal dual-halo ring `0 0 0 2px var(--color-surface-container-lowest), 0 0 0 4.5px var(--color-on-surface)`). Keep `#77D1D4` / `#FFFFFF` high contrast in Dark Obsidian.
  2. Replace `focus:outline-none focus:ring-1` on all form inputs, textareas, and `UpwardSelect` triggers with `focus-visible:outline-2 focus-visible:outline-offset-2` (or `focus:ring-2`).
- **Regression Risk:** Low. Visual-only focus ring adjustment; test tabbing inside `.booking-glass-teal-card`, modal header close button, and footer closing band.

---

### HIGH FINDINGS

#### AUD-04 — Sub-Minimum Hit Targets (`< 44×44` px Touch / `< 28` px Desktop) Across Navigation, Treatments, Calendar & Portals
- **Severity:** **High**
- **Lens:** 1. Accessibility (Mobility) & 2. Platform Conventions
- **Authority Classification:** Apple HIG
- **Page / Component:**
  - `TreatmentsPage` ([`src/pages/TreatmentsPage.tsx`](src/pages/TreatmentsPage.tsx#L133-L144), [`#L190`](src/pages/TreatmentsPage.tsx#L190), [`#L214-L220`](src/pages/TreatmentsPage.tsx#L214-L220), [`#L240-L248`](src/pages/TreatmentsPage.tsx#L240-L248); identical in [`src/skins/light/pages/TreatmentsPage.tsx`](src/skins/light/pages/TreatmentsPage.tsx#L133-L248))
  - `AppointmentBookingForm` ([`#L1397-L1403`](src/skins/light/components/AppointmentBookingForm.tsx#L1397-L1403), [`#L1501-L1538`](src/skins/light/components/AppointmentBookingForm.tsx#L1501-L1538))
  - `Header` (`#main-nav` desktop [`src/components/Header.tsx#L481`](src/components/Header.tsx#L481), [`src/skins/light/components/Header.tsx#L451`](src/skins/light/components/Header.tsx#L451)) & `Footer` quick links ([`Footer.tsx#L143`](src/skins/light/components/Footer.tsx#L143))
  - `StaffDashboardPage` ([`#L616-L662`](src/components/portals/StaffDashboardPage.tsx#L616-L662)), `PaymentManagementPanel` ([`#L1165-L1203`](src/components/portals/PaymentManagementPanel.tsx#L1165-L1203)), `PortalLoginPages` ([`#L325-L338`](src/components/portals/PortalLoginPages.tsx#L325-L338), [`#L520-L527`](src/components/portals/PortalLoginPages.tsx#L520-L527), [`#L633-L641`](src/components/portals/PortalLoginPages.tsx#L633-L641))
- **Actual Observed Issue:**
  Multiple interactive buttons render at **18–36 px** in height or width, with insufficient surrounding clearance:
  - **Treatments & Services:** `"Schedule"` (`TreatmentsPage.tsx:141`) and `"Book consultation"` (`#L245`) are unpadded text-only `<button>` elements (~20 px height — fail mobile `44×44` px and desktop `28×28` px targets); filter pills (`#L190`) stop at `min-h-[40px]` (< 44 px mobile).
  - **Booking Calendar & Locked Reason:** Calendar date cells use `h-9` (`36px` tall × ~`38px` wide at `288px` popover width), and `"Change"`, `"Today"`, `"Close"` buttons have zero padding (~20 px tall).
  - **Portals:** Password visibility toggle (`PortalLoginPages:524, 637`) uses `p-1.5` around a `16px` icon (`28×28` px inside an input field on mobile touchscreens where `44×44` is required); top back/switch text buttons (`#L328, 335`) have zero padding; `StaffDashboardPage` row actions (`Call`, `PDF Slip`, `Collect Payment`, `Complete`, `Cancel` at `#L618-L657`) use `py-1.5` (~28 px height).
  - **Navigation Chrome:** Desktop `#main-nav` buttons use `py-1` (~24 px dark) / `py-1.5` (~28 px light) — acceptable on desktop if ≥ 20 px, though tablet touch users (`768px–1024px`) at `md:block` get a `< 44px` tall bar; Footer navigation buttons use `py-1` (~28 px), below 44 px on mobile.
- **Evidence:**
  - [`src/skins/light/pages/TreatmentsPage.tsx:141`](src/skins/light/pages/TreatmentsPage.tsx#L141) & [`245`](src/skins/light/pages/TreatmentsPage.tsx#L245): bare `<button className="font-label text-label-lg text-primary hover:underline cursor-pointer">`.
  - [`src/skins/light/components/AppointmentBookingForm.tsx:1507`](src/skins/light/components/AppointmentBookingForm.tsx#L1507): `className="h-9 w-full ..."` (`36px`).
  - [`src/components/portals/StaffDashboardPage.tsx:618-657`](src/components/portals/StaffDashboardPage.tsx#L618-L657): `py-1.5 text-[12px]`.
  - [`src/components/portals/PortalLoginPages.tsx:524`](src/components/portals/PortalLoginPages.tsx#L524) & [`637`](src/components/portals/PortalLoginPages.tsx#L637): `p-1.5` (`28px`).
- **Relevant Apple HIG Reference & Heading:**
  - [`accessibility.md › Mobility`](.agents/skills/apple-design/references/hig/accessibility.md#L72-L79): *"Offer sufficiently sized controls."* (Table: `44x44 pt` default / `28x28 pt` minimum iOS/iPadOS; `28x28 pt` default / `20x20 pt` minimum macOS; *"Consider spacing between controls as important as size."*)
  - [`buttons.md › Best practices`](.agents/skills/apple-design/references/hig/buttons.md#L24): *"a button needs a hit region of at least 44x44 pt"*
- **Recommended Correction:**
  - Add `min-h-11` (`44px`) on mobile (`min-h-11 md:min-h-9`) and horizontal padding (`px-3 py-2`) to `TreatmentsPage` filter pills & action buttons, `Footer` navigation buttons, `PortalLoginPages` password eye toggles (`w-11 h-11`) & header links, `StaffDashboardPage` / `PaymentManagementPanel` row action pills (`min-h-10`–`min-h-11` on `< sm`), and calendar `h-11 w-11` / `min-h-10` footer actions (`Today`, `Close`, `Change`). Give `#main-nav` links `py-2.5` (`~36px–40px` at tablet touch sizes).
- **Regression Risk:** Low-to-Medium. Taller calendar cells slightly increase popover `minWidth` (~`328px`, check `UpwardPopover` viewport clamping on `360px` screens) and slightly taller action rows in `StaffDashboardPage` mobile view.

---

#### AUD-05 — Unconfirmed Immediate Destructive Action (`Cancel` Appointment) in Staff Dashboard
- **Severity:** **High**
- **Lens:** 4. Interaction / 2. Platform Conventions (Button Roles & Safety)
- **Authority Classification:** Apple HIG + Studio Judgment
- **Page / Component:** `StaffDashboardPage` ([`src/components/portals/StaffDashboardPage.tsx`](src/components/portals/StaffDashboardPage.tsx#L653-L662))
- **Actual Observed Issue:**
  In `StaffDashboardPage`'s Appointments tab, each active appointment card renders `Collect Payment`, `Complete`, and `Cancel` buttons side by side with equal `py-1.5` sizing and tight `gap-2` spacing. Clicking **`Cancel`** calls `handleStatusChange(item.id, 'cancelled')` **immediately on a single click/tap** with no confirmation prompt, reason note, or undo bar — unlike `PaymentManagementPanel` (`#L1562-L1656`), which enforces a dedicated confirmation modal before recording refunds or corrections. On mobile/tablet touchscreens at a busy reception desk, one mistap next to `Complete` cancels a real patient appointment on the live database.
- **Evidence:**
  - [`src/components/portals/StaffDashboardPage.tsx:643-662`](src/components/portals/StaffDashboardPage.tsx#L643-L662): `onClick={() => void handleStatusChange(item.id, 'cancelled')}` directly triggers the mutation API call.
- **Relevant Apple HIG Reference & Heading:**
  - [`modality.md › Best practices`](.agents/skills/apple-design/references/hig/modality.md#L25): *"Present content modally only when there’s a clear benefit."* & [`accessibility.md › Cognitive`](.agents/skills/apple-design/references/hig/accessibility.md#L127): *"Always ask for confirmation twice whenever people perform an action that’s difficult to recover from"*
  - [`buttons.md › Role`](.agents/skills/apple-design/references/hig/buttons.md#L61): *"Don’t assign the primary role to a button that performs a destructive action, even if that action is the most likely choice."*
- **Recommended Correction:**
  Gate `Cancel` behind a lightweight inline or modal confirmation (`useDialogAccessibility`) displaying the patient name, date, and slot (`"Cancel appointment for [Patient]?"` with explicit `"Keep Appointment"` default focus and destructive `"Confirm Cancellation"` action). Visually separate destructive `Cancel` from `Complete` and `Collect Payment` with wider gap or overflow/menu grouping on mobile.
- **Regression Risk:** Low. Frontend confirmation step calling the exact same existing status API.

---

#### AUD-06 — Artificial 370 ms Modal Close Delay (Light) & Broken `UpwardPopover` `.ios-picker-menu` Mobile Sheet CSS
- **Severity:** **High**
- **Lens:** 4. Interaction & 2. Platform Conventions (Modality & Responsive Popovers)
- **Authority Classification:** Apple HIG + Studio Judgment
- **Page / Component:**
  - Light `QuickBookingModal` ([`src/skins/light/components/QuickBookingModal.tsx`](src/skins/light/components/QuickBookingModal.tsx#L52-L64))
  - Light `UpwardPopover` ([`src/skins/light/components/UpwardPopover.tsx`](src/skins/light/components/UpwardPopover.tsx#L82)) vs Dark `UpwardPopover` ([`src/components/UpwardPopover.tsx`](src/components/UpwardPopover.tsx#L55-L83))
  - Global CSS ([`src/index.css`](src/index.css#L1256-L1324), [`#L1803-L1857`](src/index.css#L1803-L1857))
- **Actual Observed Issue:**
  1. **Artificial UI Lag:** In Light mode, clicking the `×` button in `QuickBookingModal` triggers `setTimeout(..., 370)` (`#L59-L63`) solely to play a 400 ms `modal-close-btn-pressing` keyframe animation before invoking `onClose()`. Pressing `Escape` or clicking the backdrop closes immediately, while clicking `×` makes the modal feel sluggish (~0.4 s stall), and clicking twice is suppressed (`if (isClosingPressed) return`). Dark `QuickBookingModal` closes cleanly at 0 ms.
  2. **Broken Light/Dark Popover Sheet Divergence:** `src/components/UpwardPopover.tsx:82` (Dark) attaches `.ios-picker-menu`, whereas `src/skins/light/components/UpwardPopover.tsx:82` (Light) **omits `.ios-picker-menu`**, rendering `:root[data-theme="light"] .ios-picker-menu` rules at `src/index.css:1803-1808` and `:1845-1856` **dead CSS** for all `UpwardSelect` and calendar popovers in Light mode! Meanwhile, in Dark mode on mobile (`< 640px`), `.ios-picker-menu` tries to transform the portal into a bottom sheet (`left: 0.75rem; right: 0.75rem; bottom: ...`), but `UpwardPopover`'s `useLayoutEffect` (`#L55-L58`) writes inline `panel.style.left`, `panel.style.bottom`, and `panel.style.width` (e.g., `width: 170px` for a 2-column Age/Gender trigger!), so inline styles override the CSS media query and leave a mis-sized floating box rather than a clean sheet or aligned popover.
- **Evidence:**
  - [`src/skins/light/components/QuickBookingModal.tsx:52-64`](src/skins/light/components/QuickBookingModal.tsx#L52-L64): `window.setTimeout(..., 370)` delaying `onClose()`.
  - [`src/skins/light/components/UpwardPopover.tsx:82`](src/skins/light/components/UpwardPopover.tsx#L82): `ios-picker-menu` missing; present in [`src/components/UpwardPopover.tsx:82`](src/components/UpwardPopover.tsx#L82).
  - [`src/index.css:1310-1323`](src/index.css#L1310-L1323) & [`1844-1857`](src/index.css#L1844-L1857) vs inline JS [`UpwardPopover.tsx:55-58`](src/components/UpwardPopover.tsx#L55-L58).
- **Relevant Apple HIG Reference & Heading:**
  - [`modality.md › Best practices`](.agents/skills/apple-design/references/hig/modality.md#L33): *"Always give people an obvious way to dismiss a modal view."*
  - [`buttons.md › Content`](.agents/skills/apple-design/references/hig/buttons.md#L40) & [`typography.md › Conveying hierarchy`](.agents/skills/apple-design/references/hig/typography.md#L27): Dismiss controls should respond instantaneously rather than deferring completion behind decorative press rebound.
- **Recommended Correction:**
  1. Remove the `370ms` artificial `setTimeout` in Light `QuickBookingModal.tsx:52-64` so clicking `×` invokes `onClose()` immediately (keeping subtle CSS press state during pointerdown).
  2. Unify `UpwardPopover` across both skins: either let `UpwardPopover` switch cleanly in JS to full-width bottom sheet geometry at `< 640px` (`width = vw - 24px`, `left = 12px`, `bottom = env(safe-area-inset-bottom) + 12px`) when appropriate and remove the conflicting unlayered `@media (max-width: 639px) .ios-picker-menu` CSS hacks, OR drop bottom-sheet CSS overrides and rely on `UpwardPopover`'s viewport-clamped positioning consistently.
- **Regression Risk:** Medium. Verify calendar (`minWidth: 288`), Visit Reason (`searchable`), State (`searchable`), and Gender popovers on `360px` and `390px` mobile inside both `BookingPage` and `QuickBookingModal` (above virtual keyboard).

---

#### AUD-07 — Dark Obsidian Hero Gradient (`#456F70`) & UI Border Tokens Below Minimum Contrast
- **Severity:** **High**
- **Lens:** 1. Accessibility (Vision) & 3. Visual Design & Craft (Dark Mode)
- **Authority Classification:** Apple HIG + Project Requirement (`DESIGN.md` dual-theme contrast)
- **Page / Component:**
  - `HomePage` Dark Hero (`surface-hero` / right dentist card) & `TreatmentsPage` / `BookingPage` hero bands ([`src/index.css`](src/index.css#L45-L60), [`#L297-L300`](src/index.css#L297-L300), [`#L451-L458`](src/index.css#L451-L458))
  - Card & input borders across `BookingPage`, `TreatmentsPage`, `PortalLoginPages`, `StaffDashboardPage`, `DoctorDashboardPage`, `PaymentManagementPanel`
- **Actual Observed Issue:**
  1. Dark Obsidian's `.surface-hero` transitions diagonally from `#030303` to **`#456F70`** (`src/index.css:452`). Over the right-most stop (`#456F70`), `--color-hero-muted` (`#A9C2C4`) measures **`2.98:1`** (fails both `4.5:1` text and `3:1` large text) and `--color-hero-accent` (`#77D1D4`) measures **`3.15:1`**. While `.hero-surface-card` adds a translucent `rgba(7,7,7,0.62)` veil behind the "Meet Your Dentist" card, hero elements outside or over bright translucent edges (Light hero badge `rgba(255,255,255,0.14)` over `#0C757C` with `#F3E8C8` text = **`3.40:1`**; Light `hero-muted` on `#0C757C` = **`3.94:1`**) fall below `4.5:1`.
  2. Structural input and container borders fail WCAG 1.4.11 non-text UI boundary contrast (`3:1`) in Dark Obsidian (`--color-outline` `#262626` on `#070707` = **`1.33:1`**; `--color-border-avatar` `#222222` on `#070707` = **`1.27:1`**; `--color-outline-variant` `#171717` on `#070707` = **`1.12:1`**) and on interactive white buttons in Light (`--color-outline-variant` `#C8D7D1` on `#FFFFFF` = **`1.49:1`**) as well as `.booking-glass-teal-card` inputs (`rgba(134,224,226,0.34)` over `#04363B` = **`2.31:1`**).
- **Evidence:**
  - [`src/index.css:451-458`](src/index.css#L451-L458), [`549-553`](src/index.css#L549-L553), [`1202-1222`](src/index.css#L1202-L1222).
  - Measured ratios: Dark hero `#A9C2C4` / `#456F70` = **`2.98:1`**; Light hero badge `#F3E8C8` / `#0C757C` composited = **`3.40:1`**; Dark `--color-outline` `#262626` / `#070707` = **`1.33:1`**; Glass input border = **`2.31:1`**.
- **Relevant Apple HIG Reference & Heading:**
  - [`dark-mode.md › Dark Mode colors`](.agents/skills/apple-design/references/hig/dark-mode.md#L30): *"At a minimum, make sure the contrast ratio between colors is no lower than 4.5:1."*
  - [`accessibility.md › Vision`](.agents/skills/apple-design/references/hig/accessibility.md#L43): *"If your app supports Dark Mode, make sure to check the minimum contrast in both light and dark appearances."*
- **Recommended Correction:**
  1. Deepen the terminal gradient stop of Dark `.surface-hero` from `#456F70` to `#193739` and darken Light `.hero-badge` scrim slightly (`rgba(3, 38, 41, 0.36)`) with brighter `#FAF3DF` (`hero-accent`) and `#EAF6F6` (`hero-muted`), keeping the teal-to-obsidian aesthetic while bringing all hero copy cleanly above `4.5:1`.
  2. Strengthen input/control `--color-outline` borders to meet `≥ 3:1` UI component visibility (`#5A5A62` in Dark, `#737A7B` on Light inputs, and `rgba(148, 236, 238, 0.62)` inside `.booking-glass-teal-card`), while keeping card surface dividers (`--color-outline-variant`) subtle on non-interactive cards and stronger (`--color-outline`) on buttons/inputs.
- **Regression Risk:** Low. Visual border crispness increases noticeably on dark cards and form fields without altering layout dimensions.

---

#### AUD-08 — Header Complexity, 1-Second Full-Header Re-renders, Misleading Desktop Icon, & Unnavigable Header Listbox
- **Severity:** **High**
- **Lens:** 2. Platform Conventions, 4. Interaction, & 1. Accessibility
- **Authority Classification:** Apple HIG + Studio Judgment
- **Page / Component:**
  - `Header` ([`src/components/Header.tsx`](src/components/Header.tsx#L1-L509) and [`src/skins/light/components/Header.tsx`](src/skins/light/components/Header.tsx#L1-L536))
  - `DropdownSearchBar` ([`src/components/DropdownSearchBar.tsx`](src/components/DropdownSearchBar.tsx#L1-L96))
- **Actual Observed Issue:**
  1. **Unnecessary 1-Second State Churn:** `Header` maintains `const [now, setNow] = useState(...)` updated every `1000ms` (`Header.tsx:44-48`), re-rendering the entire navigation header, SVG emblem, quick-schedule form, and dropdown trees 60 times a minute purely to tick seconds in a top nav `<time>` badge.
  2. **Dense Desktop Header Chrome (`1024px`):** At `lg` (`1024px`), `Header` stacks an announcement bar + a sticky bar containing Logo + Clinic Name + a full Quick-Schedule `<form>` (`Reason for visit` + `Chilakaluripet, Palnadu` + `Schedule`) + Theme toggle + Phone pill + User icon badge + a 6-item `#main-nav` row + live date/time clock. Both `#main-nav` and the User icon (`Header.tsx:345-357` Light / `:364-376` Dark) route to booking, yet the `<User />` icon is visually ambiguous (looks like an account/login icon rather than `"Book appointment"`), and desktop labels (`ShoutOut`, `Book Appointment`) disagree with mobile drawer labels (`Patient ShoutOuts`, `Book an Appointment`).
  3. **Incomplete Keyboard Listbox (`HEADER_QUICK_REASONS`):** Unlike `UpwardSelect` (which handles `ArrowDown`/`ArrowUp`/`Home`/`End`), the Header's quick-reason listbox (`Light Header.tsx:203-278`, `Dark Header.tsx:220-294`) renders `role="listbox"` with `DropdownSearchBar`, supporting only `Enter` on the first match with **no Arrow key traversal, no `aria-activedescendant`, and no Escape focus return**.
- **Evidence:**
  - [`src/skins/light/components/Header.tsx:345-357`](src/skins/light/components/Header.tsx#L345-L357): `<button aria-label="Book appointment"><User /></button>`.
  - [`src/skins/light/components/Header.tsx:372-373`](src/skins/light/components/Header.tsx#L372-L373) vs [`503-515`](src/skins/light/components/Header.tsx#L503-L515): copy drift between mobile drawer (`Patient ShoutOuts` / `Book an Appointment`) and desktop nav (`ShoutOut` / `Book Appointment`).
  - [`src/components/Header.tsx:220-294`](src/components/Header.tsx#L220-L294): static `<div role="listbox">` lacking arrow-key navigation.
- **Relevant Apple HIG Reference & Heading:**
  - [`buttons.md › Content`](.agents/skills/apple-design/references/hig/buttons.md#L44): *"Try to associate familiar actions with familiar icons."*
  - [`layout.md › Visual hierarchy`](.agents/skills/apple-design/references/hig/layout.md#L24): *"Use progressive disclosure to make layouts cleaner and easier to interact with."*
  - [`writing.md › Best practices`](.agents/skills/apple-design/references/hig/writing.md#L32): *"Consistency builds familiarity, helping your app feel cohesive, intuitive, and thoughtfully designed."*
- **Recommended Correction:**
  1. Isolate the live clock into a tiny memoized `<ClinicClock />` leaf component (or update once per minute rather than per second with seconds omitted from nav chrome).
  2. Replace the ambiguous `<User />` icon on the desktop booking badge button with `<Calendar />` (matching the mobile booking button on line 336/355) and consider hiding or simplifying the redundant `QuickSchedule` bar on `booking` / narrow `lg` (`1024px`) viewports so navigation breathes.
  3. Reuse `UpwardSelect`'s accessible listbox/combobox keyboard handling for `HEADER_QUICK_REASONS`, and align navigation labels (`Treatments & Services`, `Awards & Certifications`, `Vision & Philosophy`, `Patient ShoutOuts`, `Book Appointment`) identically across desktop and mobile.
- **Regression Risk:** Low-to-Medium. Retest `Header` wrapping at `1024px`, `1280px`, `768px`, and `390px` in both skins.

---

### MEDIUM FINDINGS

#### AUD-09 — Liquid Glass Overuse in Content Layer & Missing `prefers-reduced-transparency` Fallbacks
- **Severity:** **Medium**
- **Lens:** 3. Visual Design & Craft / 1. Accessibility
- **Authority Classification:** Apple HIG
- **Page / Component:**
  - `HomeVisionPreview` ([`src/skins/light/components/HomeVisionPreview.tsx#L64`](src/skins/light/components/HomeVisionPreview.tsx#L64), [`src/components/HomeVisionPreview.tsx#L64`](src/components/HomeVisionPreview.tsx#L64))
  - `HomePage` hours card ([`src/skins/light/pages/HomePage.tsx#L383`](src/skins/light/pages/HomePage.tsx#L383))
  - `BookingPage` sidebar ([`src/pages/BookingPage.tsx#L126`](src/pages/BookingPage.tsx#L126)) & `.booking-glass-teal-card` inputs ([`src/index.css#L1234-L1249`](src/index.css#L1234-L1249))
  - Global Glass CSS ([`src/index.css`](src/index.css#L922-L1250))
- **Actual Observed Issue:**
  1. `glass-surface` (`backdrop-filter: blur(18px)`) is applied to **content-layer cards** (static Vision pillars, Clinic Hours card, Booking summary card) rather than floating controls. Even more critically, on `BookingPage`, `.booking-glass-teal-card` applies `backdrop-filter: blur(26px)` on the form container **and** `backdrop-filter: blur(12px)` inside every `<input>`, `<textarea>`, and `.ios-picker-trigger` inside it — stacking glass on glass.
  2. While `prefers-reduced-motion` is handled thoroughly, [`src/index.css`](src/index.css) provides **no `@media (prefers-reduced-transparency: reduce)` or `@media (prefers-contrast: more)` opaque fallbacks** for `.glass-surface`, `.glass-nav`, `.glass-modal-panel`, `.hero-badge`, or `.booking-glass-teal-card`.
- **Evidence:**
  - [`src/index.css:1219-1245`](src/index.css#L1219-L1245): nested `backdrop-filter: blur(12px)` inside `backdrop-filter: blur(26px)`.
  - [`src/skins/light/pages/HomePage.tsx:383`](src/skins/light/pages/HomePage.tsx#L383) & [`HomeVisionPreview.tsx:64`](src/skins/light/components/HomeVisionPreview.tsx#L64): `.glass-surface` on scrollable content cards.
- **Relevant Apple HIG Reference & Heading:**
  - [`liquid-glass.md › Where the material belongs`](.agents/skills/apple-design/references/hig/liquid-glass.md#L29): *"Don't use Liquid Glass in the content layer."*
  - [`liquid-glass.md › Review checklist`](.agents/skills/apple-design/references/hig/liquid-glass.md#L70-L73): *"Glass stacked on glass blurs the hierarchy"* & *"Reduce Transparency gets an opaque fallback, Increase Contrast gets stronger fills and borders"*
- **Recommended Correction:**
  - Replace `.glass-surface` on static content cards (`HomeVisionPreview` pillars, `HomePage` clinic hours card, `BookingPage` summary sidebar) with crisp opaque/elevated standard surfaces (`bg-surface-container-low border border-outline-variant`), reserving `backdrop-filter` for floating navigation (`.glass-nav`), modals (`.glass-modal-panel`), and popovers (`UpwardPopover`), and remove nested `backdrop-filter: blur(12px)` from inputs inside `.booking-glass-teal-card`.
  - Add `@media (prefers-reduced-transparency: reduce)` and `@media (prefers-contrast: more)` rules switching translucent glass fills to opaque solid surface tokens.
- **Regression Risk:** Low. Visually sharpens card hierarchy and eliminates redundant GPU compositing passes on mobile scroll.

---

#### AUD-10 — Shared Portal Styling Drift, Sub-12px Type, & `text-error` Container Usage
- **Severity:** **Medium**
- **Lens:** 3. Visual Design & Craft / 5. Content & 1. Accessibility
- **Authority Classification:** Apple HIG + Project Requirement (`DESIGN.md` typography & token coherence)
- **Page / Component:** `PortalLoginPages.tsx`, `DoctorDashboardPage.tsx`, `StaffDashboardPage.tsx`, `PaymentManagementPanel.tsx` (`src/components/portals/`)
- **Actual Observed Issue:**
  Both Light and Dark skins import the exact same portal modules (`src/skins/light/index.ts:18-42`), which diverge from the rest of the application's design system:
  1. **Raw `text-[11px]` Micro-Text & Font-Family Mix:** Portal forms and KPI cards hardcode `text-[11px]` (`StaffDashboardPage:405-564`, `DoctorDashboardPage:241-263`, `PaymentManagementPanel:601-1331`) instead of `--text-label-md` (`12px`) or `--text-body-sm` (`14px`), and use **`font-serif` (Fraunces)** on dashboard/login headings (`DoctorDashboardPage:539`, `StaffDashboardPage:677`, `PortalLoginPages:366, 413, 545`) when `AGENTS.md` / `src/index.css:79` reserve Fraunces exclusively for **Vision highlights** while primary headings use `--font-headline` (`Inter` / `Plus Jakarta Sans`).
  2. **Native Unstyled Form Controls vs Skin Controls:** Portals use plain native `<select>` and `<input type="date">` (`StaffDashboardPage:439-520`, `DoctorDashboardPage:451-525`) that ignore `.ios-select` and `UpwardSelect`, producing discordant browser dropdowns in Light and Dark modes.
  3. **Alert Container Foreground Token:** Error banners (`PortalLoginPages:445, 577`, `PaymentManagementPanel:1250`) use `bg-error-container ... text-error` instead of `text-on-error-container` (`AppointmentBookingForm` correctly uses `text-on-error-container`, which increases Light contrast from `5.00:1` to **`7.24:1`** and Dark from `7.05:1` to **`9.73:1`**).
- **Evidence:**
  - [`src/components/portals/PortalLoginPages.tsx:445`](src/components/portals/PortalLoginPages.tsx#L445) & [`577`](src/components/portals/PortalLoginPages.tsx#L577): `bg-error-container ... text-error`.
  - [`src/components/portals/StaffDashboardPage.tsx:405-533`](src/components/portals/StaffDashboardPage.tsx#L405-L533) & [`677`](src/components/portals/StaffDashboardPage.tsx#L677): `text-[11px]` labels and `font-serif`.
- **Relevant Apple HIG Reference & Heading:**
  - [`typography.md › Ensuring legibility`](.agents/skills/apple-design/references/hig/typography.md#L14-L19): *"Follow the recommended default and minimum text sizes"* (17 pt / 11 pt iOS; 13 pt / 10 pt macOS) & [`Conveying hierarchy`](.agents/skills/apple-design/references/hig/typography.md#L29): *"Minimize the number of typefaces you use"*
  - [`color.md › System colors`](.agents/skills/apple-design/references/hig/color.md#L44): *"Avoid redefining the semantic meanings of dynamic system colors."*
- **Recommended Correction:**
  - Migrate portal headings from `font-serif` to `font-headline` (`Plus Jakarta Sans` in Light, `Inter` in Dark), promote `text-[11px]` form labels to `font-label text-label-md` (`12px`) using `text-on-surface-variant`, switch alert text to `text-on-error-container`, and apply `.ios-select` styling to portal `<select>` elements in Light mode (or adopt shared `UpwardSelect` where helpful).
- **Regression Risk:** Low. Visual normalization of internal clinic portals with zero functional impact on auth, billing, or records.

---

#### AUD-11 — Conflicting CSS `:active` Transforms, Dead `.topbar-surface` Rules, & Light `BookingPage` Sidebar Parity Gap
- **Severity:** **Medium**
- **Lens:** 3. Visual Design & Craft / 4. Interaction
- **Authority Classification:** Apple HIG + Project Requirement (`AGENTS.md` dual-theme consistency)
- **Page / Component:**
  - Global CSS ([`src/index.css`](src/index.css#L409-L435), [`#L1762-L1764`](src/index.css#L1762-L1764), [`#L1817-L1819`](src/index.css#L1817-L1819))
  - `Header` ([`src/skins/light/components/Header.tsx#L129`](src/skins/light/components/Header.tsx#L129))
  - `BookingPage` ([`src/skins/light/pages/BookingPage.tsx#L126`](src/skins/light/pages/BookingPage.tsx#L126), [`#L241`](src/skins/light/pages/BookingPage.tsx#L241) vs [`src/pages/BookingPage.tsx#L126`](src/pages/BookingPage.tsx#L126))
- **Actual Observed Issue:**
  1. Light CSS declares `:root[data-theme="light"] button:not(:disabled):not([role="option"]):active { transform: translateY(1px); }` (`#L1762`) and then overrides it 55 lines later with `transform: scale(.975);` (`#L1817`), while JS `installGlobalButtonPressEffect` injects `.site-btn-pressing` (`scale(0.91) -> scale(1.028)`) with `!important` on click, causing dual press systems to fight.
  2. `.topbar-surface` (defined for both Dark and Light in `src/index.css:409-435`) is unused on `Light Header.tsx:129` (`bg-primary text-on-primary`), leaving unused theme rules alongside unused Light `.ios-picker-menu` overrides.
  3. On `BookingPage`, Dark uses `glass-surface rounded-2xl` (`#L126`) for the Clinic Summary sidebar while Light uses `bg-surface-container-low rounded-lg` (`#L126`), inside which `savedBookings` displays `12px` monospaced date text in `text-primary` (`#087E83` on `#EFF3F0` = **`4.34:1`**, just below `4.5:1`).
- **Evidence:**
  - [`src/index.css:1762`](src/index.css#L1762) vs [`1817`](src/index.css#L1817) vs [`2049`](src/index.css#L2049).
  - [`src/skins/light/pages/BookingPage.tsx:241`](src/skins/light/pages/BookingPage.tsx#L241): `text-primary` on `#EFF3F0` = **`4.34:1`**.
- **Relevant Apple HIG Reference & Heading:**
  - [`buttons.md › Best practices`](.agents/skills/apple-design/references/hig/buttons.md#L26): *"Always include a press state for a custom button."* (One predictable tactile state rather than competing transforms.)
  - [`layout.md › Adaptability`](.agents/skills/apple-design/references/hig/layout.md#L44): *"Design a layout that adapts gracefully and consistently."*
- **Recommended Correction:**
  - Remove the redundant `translateY(1px)` rule at `src/index.css:1762`, standardize Light card text contrast in `BookingPage`'s sidebar (`text-primary-container` `#075E63` on `#EFF3F0` -> **`6.76:1`**), and prune dead `.topbar-surface` CSS or adopt it consistently.
- **Regression Risk:** Low. Check active button press transitions across `Header`, `HomePage`, and `BookingPage` in Light mode.

---

#### AUD-12 — Non-Action Responsive CTA Copy (`"CONSULTATION"` / `"APPOINTMENT DETAILS"`) & Booking Terminology Drift
- **Severity:** **Medium**
- **Lens:** 5. Content & Writing
- **Authority Classification:** Apple HIG
- **Page / Component:**
  - `BookingPage` ([`src/pages/BookingPage.tsx`](src/pages/BookingPage.tsx#L85-L88) & [`src/skins/light/pages/BookingPage.tsx`](src/skins/light/pages/BookingPage.tsx#L85-L88))
  - `HomePage` (`"Book online"` / `"Call to book"`), `Header` (`"Schedule"` / `"Book Appointment"` / `"Book an Appointment"`), `TreatmentsPage` (`"Schedule"` / `"Book consultation"`), `PortalLoginPages` / `PaymentManagementPanel` (mixed capitalization)
- **Actual Observed Issue:**
  1. `BookingPage`'s hero scroll-jump button swaps text by breakpoint between **`"APPOINTMENT DETAILS"`** (mobile) and **`"CONSULTATION"`** (desktop). Neither is a verb describing what the button does (scrolling to `#booking-form-section` and focusing the Patient Name field), leaving users unsure whether clicking navigates away, opens documentation, or scrolls.
  2. Across the main site, the same primary action is variously labeled `"Book online"`, `"Schedule"`, `"Book Appointment"`, `"Book an Appointment"`, `"Book consultation"`, and `"Book another"`. Additionally, on desktop (`HomePage.tsx:114-122`), the `"Call to book"` CTA opens WhatsApp (`CLINIC_INFO.whatsappHref`) while displaying a phone icon and `"Call to book"` text (`isMobilePhone` switches it to `tel:`, but desktop/tablet visitors see `"Call to book"` and land on `wa.me`), causing expectation mismatch!
- **Evidence:**
  - [`src/skins/light/pages/BookingPage.tsx:85-88`](src/skins/light/pages/BookingPage.tsx#L85-L88): `<span className="md:hidden">APPOINTMENT DETAILS</span><span className="hidden md:inline">CONSULTATION</span>`.
  - [`src/skins/light/pages/HomePage.tsx:114-122`](src/skins/light/pages/HomePage.tsx#L114-L122): `<a href={isMobilePhone ? CLINIC_INFO.phoneHref : CLINIC_INFO.whatsappHref}>Call to book</a>`.
- **Relevant Apple HIG Reference & Heading:**
  - [`writing.md › Best practices`](.agents/skills/apple-design/references/hig/writing.md#L30): *"When labeling buttons and links, it’s almost always best to use a verb."*
  - [`writing.md › Best practices`](.agents/skills/apple-design/references/hig/writing.md#L32-L34): *"Build language patterns."* & *"Adopt capitalization rules that align with your app’s style, then apply them consistently."*
  - [`buttons.md › Content`](.agents/skills/apple-design/references/hig/buttons.md#L40): *"Ensure that each button clearly communicates its purpose."*
- **Recommended Correction:**
  - Change `BookingPage`'s hero jump button to a clear, breakpoint-consistent verb phrase such as `"Fill booking form"` (matching `"Jump to form"` intent).
  - On `HomePage` (`#L114-L122`), label desktop/tablet link `"WhatsApp to book"` when linking to `whatsappHref` and `"Call to book"` only when linking to `phoneHref` (or offer `"Call clinic"` `tel:` cleanly on all devices with WhatsApp in the quick-actions/confirmed card).
  - Standardize sentence case and booking verb phrasing (`Book appointment` / `Book online`) across header, nav drawer, and treatments directory.
- **Regression Risk:** Low. Copy-only improvement; verify CTA grid fits comfortably at `360px` (`min-[360px]:grid-cols-2`).

---

#### AUD-13 — Continuous Looping Animations on Chrome & Hero SVG (`home-logo-heartbeat` & `doctor-aura-flow`)
- **Severity:** **Medium**
- **Lens:** 4. Interaction / 1. Accessibility (Cognitive)
- **Authority Classification:** Apple HIG + Project Requirement (`AGENTS.md` purposeful motion)
- **Page / Component:**
  - `Header` ([`src/skins/light/components/Header.tsx#L167`](src/skins/light/components/Header.tsx#L167), [`src/components/Header.tsx#L171`](src/components/Header.tsx#L171), [`src/index.css#L1454-L1458`](src/index.css#L1454-L1458), [`#L2076-L2080`](src/index.css#L2076-L2080))
  - `HomePage` hero silhouette SVG ([`src/pages/HomePage.tsx#L244-L251`](src/pages/HomePage.tsx#L244-L251))
- **Actual Observed Issue:**
  Whenever a user visits `Home`, `.home-logo-heartbeat` pulses the top-left header emblem endlessly every `1.5s`, while the center hero portrait overlays a continuously rotating `5.2s` `<animateTransform>` SVG aura behind **Dr. Saravan Kumar Vemula**. Both honor `prefers-reduced-motion: reduce`, which prevents critical harm, yet persistent 1.5s logo pulsing in sticky navigation chrome competes visually with the headline, CTAs, and form focus for users reading or navigating the page.
- **Evidence:**
  - [`src/index.css:2076-2080`](src/index.css#L2076-L2080): `animation: home-logo-heartbeat-v8 1.5s ... infinite;`.
  - [`src/pages/HomePage.tsx:244-251`](src/pages/HomePage.tsx#L244-L251): `<animateTransform ... dur="5.2s" repeatCount="indefinite" />`.
- **Relevant Apple HIG Reference & Heading:**
  - [`accessibility.md › Cognitive`](.agents/skills/apple-design/references/hig/accessibility.md#L113): *"Be cautious with fast-moving and blinking animations."*
- **Recommended Correction:**
  Run `.home-logo-heartbeat` for a gentle one-time entrance pulse (`animation-iteration-count: 2` or on hover/focus) instead of `infinite`, and keep the subtle doctor aura subtle/slow (`12s` or hover/entrance fade) so sticky brand chrome remains calm while preserving clinic warmth.
- **Regression Risk:** Minimal. Pure CSS/SVG iteration adjustment preserving `usePrefersReducedMotion` guards.

---

### LOW FINDINGS

#### AUD-14 — Dark vs. Light Architecture & Token Drift Across Parallel Skin Directories
- **Severity:** **Low**
- **Lens:** 3. Visual Design & Craft / Maintainability
- **Authority Classification:** Studio Judgment + Project Requirement (`AGENTS.md` dual-theme consistency)
- **Page / Component:** `src/pages/*` & `src/components/*` vs `src/skins/light/pages/*` & `src/skins/light/components/*`, [`src/index.css`](src/index.css#L80-L314)
- **Actual Observed Issue:**
  Because Dark (`src/`) and Light (`src/skins/light/`) maintain separate copies of `Header`, `Footer`, `HomePage`, `BookingPage`, `TreatmentsPage`, `AppointmentBookingForm`, and `UpwardPopover`, small token/radius discrepancies accumulate silently: e.g., Dark `BookingPage` uses `rounded-2xl` + `border-white/15` + `glass-surface` while Light uses `rounded-xl` + `border-on-primary/30` + `bg-surface-container-low rounded-lg`; Dark `AppointmentBookingForm` uses `rounded-xl` + `text-muted` placeholders while Light uses `rounded` (`10px`) + `text-on-surface-variant` placeholders; `@theme` sets `--radius-lg: 24px` and light headline weights (`300`) while Light overrides `--radius-lg: 18px` and semibold (`600`).
- **Evidence:**
  - [`src/pages/BookingPage.tsx:92-135`](src/pages/BookingPage.tsx#L92-L135) vs [`src/skins/light/pages/BookingPage.tsx:92-135`](src/skins/light/pages/BookingPage.tsx#L92-L135).
  - [`src/components/AppointmentBookingForm.tsx:1005`](src/components/AppointmentBookingForm.tsx#L1005) (`rounded-xl`) vs [`src/skins/light/components/AppointmentBookingForm.tsx:1005`](src/skins/light/components/AppointmentBookingForm.tsx#L1005) (`rounded`).
- **Relevant Apple HIG Reference & Heading:**
  - [`layout.md › Adaptability`](.agents/skills/apple-design/references/hig/layout.md#L72): *"Keep functionality the same as size classes change, and keep layout changes recognizable"*
- **Recommended Correction:**
  When making edits during remediation, gradually extract shared stateful logic and form field primitives (or tokenize radius/border tokens via CSS variables) so bug fixes such as ARIA bindings and spacing scale across both themes from one place without diverging.
- **Regression Risk:** Low (if done incrementally per shared component; avoid big-bang rewrites).

---

#### AUD-15 — Modal Confirmation Action Row & `390px` Mobile Wrapping Needs Live Rendered QA
- **Severity:** **Low**
- **Lens:** 2. Platform Conventions (Adaptability & Size Classes)
- **Authority Classification:** Apple HIG + Project Requirement (`AGENTS.md` narrow 390px / 768px / 1024px–1440px verification)
- **Page / Component:**
  - `QuickBookingModal` confirmation footer (`src/skins/light/components/AppointmentBookingForm.tsx#L922-L981`)
  - `BookingPage` responsive grid & `TreatmentsPage` directory rows (`390px` & `768px`)
- **Actual Observed Issue:**
  Static inspection shows strong responsive guardrails (`overflow-x: clip`, `env(safe-area-inset-*)`, `16px` mobile input floor, responsive `sm:grid-cols-2` / `lg:grid-cols-12` breakpoints, zero fixed pixel widths on main grids). However, the post-submission confirmation view inside `QuickBookingModal` places up to **5 action controls** (`Download PDF`, `Message Clinic on WhatsApp`, `Copy PDF Link`, `Book another`, `Done`) across `flex-wrap` rows with `whitespace-nowrap` on narrow `360px–390px` mobile screens where dialog horizontal padding leaves ~`320px` content width (`min-w` + `whitespace-nowrap` on long WhatsApp label `'Send Booking to Clinic (WhatsApp)'` can exceed container width or wrap unevenly). Similarly, [`UpwardPopover`](src/components/UpwardPopover.tsx#L45-L53) clamps `availableAbove = Math.max(120, rect.top - gap - margin)` even when a mobile software keyboard shrinks `window.innerHeight` inside `QuickBookingModal`.
- **Evidence:**
  - [`src/skins/light/components/AppointmentBookingForm.tsx:922-981`](src/skins/light/components/AppointmentBookingForm.tsx#L922-L981): 5 buttons in modal confirmation (`whitespace-nowrap` on `Download PDF`, `Copy PDF Link`).
  - [`src/components/UpwardPopover.tsx:51-53`](src/components/UpwardPopover.tsx#L51-L53): `rect.top - gap - margin` assumes upward room above input; near top of modal on mobile `390px` with virtual keyboard open, `availableAbove` may hit the `120px` floor and overlap the top edge.
- **Relevant Apple HIG Reference & Heading:**
  - [`layout.md › Adaptability`](.agents/skills/apple-design/references/hig/layout.md#L52): *"Preview your app on multiple devices, using different size classes, localizations, and text sizes."*
  - [`cross-platform.md › Conventions to check`](.agents/skills/apple-design/references/cross-platform.md#L34): *"keyboard avoidance"*
- **Recommended Correction:**
  - In modal confirmation state, prioritize 2 crisp primary/secondary footer actions (`Done` and `Download PDF`) and group secondary options (`WhatsApp`, `Copy PDF Link`, `Book another`) cleanly with `w-full sm:w-auto` stacking below `420px`.
  - Teach `UpwardPopover` to flip downward when `availableAbove < 180` and `availableBelow > availableAbove` (using `visualViewport` height when present), and verify `390px`, `768px`, and `1440px` renders in both Dark and Light modes after fixes.
- **Regression Risk:** Low. Pure responsive layout improvement.

---

## 5. What Already Works Well (Do Not Regress)

Preserving these strengths is critical during remediation:
- **Zero Patient PII in `localStorage` & Honest Dismissal Copy:** `App.tsx` strips legacy keys and `BookingPage` clearly labels list dismissal as browser-only (`aria-label="... (does not cancel booking)"`).
- **Dual-Theme Persistence & Zero-Flash Hydration:** Light Clinical Teal default (`ThemeContext`) + Dark Obsidian toggle work cleanly with matching `robots` / `document.title` metadata.
- **Doctor Portrait Framing & Clinical Accuracy:** Static ES imports, eager hero loading (`fetchPriority="high"`), verified doctor name (**Dr. Saravan Kumar Vemula**), accurate Chilakaluripet hours, and grounded non-hyped treatment claims (`TreatmentsPage.tsx:257-260`).
- **iOS Auto-Zoom & Safe-Area Guards:** `font-size: 16px` media rules (`src/index.css:364-371, 1646-1652`), `min-h-[100dvh]`, `env(safe-area-inset-*)`, `tabular-nums` on schedules/dates/phones/receipts, and `prefers-reduced-motion` media queries.
- **Booking Validation & Optional Email UX:** Client + server normalization (`emailValidation.ts`), live 30-minute clinic slot calculation with Sunday lunch window notice, and `useDialogAccessibility` focus trapping/restoration in portal modals (`PaymentManagementPanel`) and `QuickBookingModal`.

---

## 6. Prioritized Remediation Roadmap

1. **Phase 1 — Critical Contrast, Hover & Accessibility Semantics (AUD-01, AUD-02, AUD-03):**
   - Remove unlayered Light `.bg-surface-container-lowest:hover` black override; add `--color-muted: #BCE2E4` inside `.booking-glass-teal-card`.
   - Fix Light focus indicator contrast on teal/hero backgrounds and remove `focus:outline-none` on inputs.
   - Add programmatic `htmlFor`/`id` pairs in `StaffDashboardPage` & `DoctorDashboardPage`, and complete `aria-describedby` error links in `AppointmentBookingForm`.
2. **Phase 2 — Interaction Safety, Targets & Responsive Popovers (AUD-04, AUD-05, AUD-06, AUD-07, AUD-08):**
   - Add confirmation modal before `Cancel` appointment in `StaffDashboardPage`.
   - Remove 370 ms artificial close delay in Light `QuickBookingModal`; align `UpwardPopover` mobile sizing/flipping across both skins.
   - Deepen Dark hero right gradient stop (`#456F70` -> `#193739`), strengthen `--color-outline` UI border contrast (`≥ 3:1`), enlarge sub-`44px` hit targets, replace Header `<User />` icon with `<Calendar />`, isolate the live clock, and add arrow-key navigation to Header quick-reason listbox.
3. **Phase 3 — Craft, Portal Polish & Copy Alignment (AUD-09 through AUD-15):**
   - Remove content-layer `.glass-surface` blur and nested input blur; add `@media (prefers-reduced-transparency: reduce)` fallbacks.
   - Align portal typography (`font-headline`, `12px+` labels, `text-on-error-container` alerts), refine copy (`BookingPage` CTA & desktop `WhatsApp`/`Call` distinction), soften infinite logo pulse, and run Playwright visual QA at `390px`, `768px`, and `1440px` across both themes.
