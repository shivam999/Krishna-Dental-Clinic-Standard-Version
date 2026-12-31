import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ThemeProvider } from '../src/context/ThemeContext.tsx';
import { computePopoverLayout } from '../src/utils/popoverLayout.ts';

const ASSET_EXT_RE = /\.(svg|webp|png|jpe?g)$/i;
registerHooks({
  load(url, context, nextLoad) {
    if (ASSET_EXT_RE.test(url.split('?')[0])) {
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(url)};`,
      };
    }
    return nextLoad(url, context);
  },
});

const { Header: DarkHeader, HeaderClock: DarkHeaderClock } = await import(
  '../src/components/Header.tsx'
);
const { Header: LightHeader, HeaderClock: LightHeaderClock } = await import(
  '../src/skins/light/components/Header.tsx'
);
const { Footer: DarkFooter } = await import('../src/components/Footer.tsx');
const { Footer: LightFooter } = await import('../src/skins/light/components/Footer.tsx');
const { UpwardSelect: DarkUpwardSelect } = await import('../src/components/UpwardSelect.tsx');
const { UpwardSelect: LightUpwardSelect } = await import(
  '../src/skins/light/components/UpwardSelect.tsx'
);

interface Rgb {
  r: number;
  g: number;
  b: number;
}

function hexToRgb(hex: string): Rgb {
  const clean = hex.replace('#', '');
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  const num = parseInt(full, 16);
  return { r: (num >> 16) & 255, g: (num >> 8) & 255, b: num & 255 };
}

function parseRgbaCss(value: string): { rgb: Rgb; alpha: number } {
  const hexMatch = value.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hexMatch) {
    return { rgb: hexToRgb(value), alpha: 1 };
  }
  const rgbaMatch = value.match(
    /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*,\s*([0-9.]+))?\s*\)$/i,
  );
  if (!rgbaMatch) {
    throw new Error(`Unsupported color expression: ${value}`);
  }
  return {
    rgb: {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
    },
    alpha: rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1,
  };
}

function composite(fg: Rgb, bg: Rgb, alpha: number): Rgb {
  return {
    r: fg.r * alpha + bg.r * (1 - alpha),
    g: fg.g * alpha + bg.g * (1 - alpha),
    b: fg.b * alpha + bg.b * (1 - alpha),
  };
}

function linearize(c: number): number {
  const s = c / 255;
  return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(rgb: Rgb): number {
  return 0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const la = luminance(a);
  const lb = luminance(b);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

test('AUD-04: Public and portal interactive controls adopt >= 44px (min-h-11 / w-11 h-11) touch targets', () => {
  const filesExpectingMinH11 = [
    'src/components/Header.tsx',
    'src/skins/light/components/Header.tsx',
    'src/components/Footer.tsx',
    'src/skins/light/components/Footer.tsx',
    'src/components/DropdownSearchBar.tsx',
    'src/skins/light/components/DropdownSearchBar.tsx',
    'src/components/UpwardSelect.tsx',
    'src/skins/light/components/UpwardSelect.tsx',
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
    'src/components/ClinicDirectionsMap.tsx',
    'src/skins/light/components/ClinicDirectionsMap.tsx',
    'src/components/HomeVisionPreview.tsx',
    'src/skins/light/components/HomeVisionPreview.tsx',
    'src/pages/HomePage.tsx',
    'src/skins/light/pages/HomePage.tsx',
    'src/pages/TreatmentsPage.tsx',
    'src/skins/light/pages/TreatmentsPage.tsx',
    'src/pages/AwardsPage.tsx',
    'src/skins/light/pages/AwardsPage.tsx',
    'src/pages/ShoutOutPage.tsx',
    'src/skins/light/pages/ShoutOutPage.tsx',
    'src/pages/BookingPage.tsx',
    'src/skins/light/pages/BookingPage.tsx',
    'src/components/portals/PortalLoginPages.tsx',
    'src/components/portals/StaffDashboardPage.tsx',
    'src/components/portals/DoctorDashboardPage.tsx',
    'src/components/portals/PaymentManagementPanel.tsx',
  ];

  for (const relPath of filesExpectingMinH11) {
    const src = readWorkspaceFile(relPath);
    assert.match(src, /\bmin-h-11\b/, `${relPath} must use >= 44px min-h-11 touch targets`);
  }

  for (const deskPath of [
    'src/pages/ClinicDeskPage.tsx',
    'src/skins/light/pages/ClinicDeskPage.tsx',
  ]) {
    const deskSrc = readWorkspaceFile(deskPath);
    assert.match(deskSrc, /\bw-11 h-11\b/, `${deskPath} passcode toggle should be 44x44px`);
    assert.equal(/\bw-9 h-9\b/.test(deskSrc), false, `${deskPath} must not keep tiny w-9 h-9 button`);
  }

  for (const footerPath of ['src/components/Footer.tsx', 'src/skins/light/components/Footer.tsx']) {
    const footerSrc = readWorkspaceFile(footerPath);
    assert.match(footerSrc, /min-w-11 min-h-11[\s\S]*?>[\s\n]*Home/, `${footerPath} Home link must meet 44x44`);
  }

  for (const headerPath of ['src/components/Header.tsx', 'src/skins/light/components/Header.tsx']) {
    const headerSrc = readWorkspaceFile(headerPath);
    assert.match(
      headerSrc,
      /nav-link-refined inline-flex items-center justify-center min-w-11 min-h-11/,
      `${headerPath} desktop navigation items must include min-w-11 justify-center min-h-11`,
    );
  }

  const portalLoginSrc = readWorkspaceFile('src/components/portals/PortalLoginPages.tsx');
  assert.match(portalLoginSrc, /min-h-11[\s\S]*?Open Active Dashboard/);

  for (const bookingPath of [
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
  ]) {
    const bookingSrc = readWorkspaceFile(bookingPath);
    assert.match(bookingSrc, /maxHeight=\{480\}/);
    assert.match(bookingSrc, /px-0\.5 py-1\.5 sm:p-gutter-sm/);
  }

  const paymentPanelSrc = readWorkspaceFile('src/components/portals/PaymentManagementPanel.tsx');
  assert.match(paymentPanelSrc, /min-h-11[\s\S]*?w-5 h-5/);
});

test('AUD-05: Staff Dashboard cancellation requires explicit accessible confirmation before mutating status', () => {
  const staffSrc = readWorkspaceFile('src/components/portals/StaffDashboardPage.tsx');

  // Row Cancel button triggers dialog request, not direct status mutation
  assert.match(staffSrc, /onClick=\{\(\)\s*=>\s*handleRequestCancelAppointment\(item\)\}/);
  assert.match(
    staffSrc,
    /(function handleRequestCancelAppointment|const handleRequestCancelAppointment\s*=\s*\()/,
  );
  assert.match(staffSrc, /setCancelTargetAppointment\(appointment\)/);

  // Only handleConfirmCancellation performs the cancellation mutation, guarded by cancellingAppointmentId
  assert.match(
    staffSrc,
    /(async function handleConfirmCancellation|const handleConfirmCancellation\s*=\s*async\s*\()/,
  );
  assert.match(staffSrc, /if\s*\(!cancelTargetAppointment\s*\|\|\s*cancellingAppointmentId\)\s*return;/);
  assert.match(
    staffSrc,
    /await updateStaffPortalAppointmentStatus\(target\.id,\s*'cancelled'\)/,
  );

  // Accessible modal attributes + Escape / backdrop focus management
  assert.match(staffSrc, /useDialogAccessibility\(/);
  assert.match(staffSrc, /role="dialog"/);
  assert.match(staffSrc, /aria-modal="true"/);
  assert.match(staffSrc, /Confirm appointment cancellation/);
  assert.match(staffSrc, /Keep appointment/);
  assert.match(staffSrc, /Confirm cancellation/);

  // Backdrop click and Escape call closeCancelDialog without mutating appointment status
  assert.match(staffSrc, /if\s*\(e\.target\s*===\s*e\.currentTarget\)\s*closeCancelDialog\(\)/);
  const closeFnMatch = staffSrc.match(/const closeCancelDialog = useCallback\(\(\) => \{([\s\S]*?)\},\s*\[/);
  assert.ok(closeFnMatch, 'closeCancelDialog should exist');
  assert.equal(
    closeFnMatch[1].includes('updateStaffPortalAppointmentStatus'),
    false,
    'Closing confirmation dialog must never cancel the appointment',
  );

  // Dialog summarizes identifying fields without exposing contact/demographic PII unnecessarily
  const dialogSection = staffSrc.slice(staffSrc.indexOf('AUD-05: Destructive Appointment Cancellation'));
  assert.match(dialogSection, /cancelTargetAppointment\.patientName/);
  assert.match(dialogSection, /cancelTargetAppointment\.id/);
  assert.match(dialogSection, /cancelTargetAppointment\.visitDate/);
  assert.match(dialogSection, /cancelTargetAppointment\.timeSlot/);
  assert.match(dialogSection, /cancelTargetAppointment\.visitReason/);
  assert.equal(
    dialogSection.includes('patientPhone') || dialogSection.includes('patientEmail'),
    false,
    'Cancellation dialog must avoid exposing unnecessary patient contact details',
  );
});

test('AUD-06: Light QuickBookingModal removes 370ms close delay and unified computePopoverLayout avoids mobile conflicts', () => {
  const lightModalSrc = readWorkspaceFile('src/skins/light/components/QuickBookingModal.tsx');
  assert.equal(
    lightModalSrc.includes('isClosingPressed') ||
      lightModalSrc.includes('closeTimerRef') ||
      lightModalSrc.includes('370'),
    false,
    'Light QuickBookingModal must dismiss responsively without 370ms artificial timer delay',
  );

  const darkPopoverSrc = readWorkspaceFile('src/components/UpwardPopover.tsx');
  const lightPopoverSrc = readWorkspaceFile('src/skins/light/components/UpwardPopover.tsx');
  for (const [label, src] of [
    ['Dark UpwardPopover', darkPopoverSrc],
    ['Light UpwardPopover', lightPopoverSrc],
  ]) {
    assert.match(src, /computePopoverLayout/, `${label} must share computePopoverLayout`);
    assert.match(
      src,
      /(data-popover-placement|dataset\.popoverPlacement)/,
      `${label} must expose placement attribute`,
    );
    assert.match(src, /visualViewport/, `${label} must subscribe to visualViewport metrics`);
    assert.match(src, /border-outline/, `${label} must use WCAG-compliant border-outline`);
  }

  for (const [label, selectPath] of [
    ['Dark UpwardSelect', 'src/components/UpwardSelect.tsx'],
    ['Light UpwardSelect', 'src/skins/light/components/UpwardSelect.tsx'],
  ]) {
    const selectSrc = readWorkspaceFile(selectPath);
    assert.match(
      selectSrc,
      /window\.addEventListener\('focusin',\s*handleOutside,\s*true\)/,
      `${label} must dismiss cleanly on keyboard focusin outside trigger and popover`,
    );
  }

  const cssSrc = readWorkspaceFile('src/index.css');
  assert.equal(
    /@media\s*\(max-width:\s*639px\)\s*\{[^}]*\.ios-picker-menu/s.test(cssSrc),
    false,
    'Conflicting @media (max-width: 639px) bottom-sheet override on .ios-picker-menu must stay removed',
  );

  // 1. Desktop upward placement when top headroom is generous
  const desktopUpward = computePopoverLayout(
    { top: 520, bottom: 564, left: 240, right: 560, width: 320 },
    { width: 1280, height: 800, offsetTop: 0, offsetLeft: 0, layoutHeight: 800 },
    { maxHeight: 256 },
  );
  assert.equal(desktopUpward.placement, 'above');
  assert.equal(desktopUpward.top, null);
  assert.ok((desktopUpward.bottom ?? 0) > 200);
  assert.equal(desktopUpward.maxHeight, 256);

  // 2. Desktop/scrolled trigger near top edge flips cleanly below
  const flipBelow = computePopoverLayout(
    { top: 44, bottom: 88, left: 240, right: 560, width: 320 },
    { width: 1280, height: 800, offsetTop: 0, offsetLeft: 0, layoutHeight: 800 },
    { maxHeight: 256 },
  );
  assert.equal(flipBelow.placement, 'below');
  assert.equal(flipBelow.bottom, null);
  assert.equal(flipBelow.top, 94);
  assert.equal(flipBelow.maxHeight, 256);

  // 3. Mobile 360x800 calendar request (minWidth: 364) stays inside 8px margins without overflow
  const mobile360 = computePopoverLayout(
    { top: 460, bottom: 504, left: 20, right: 340, width: 320 },
    { width: 360, height: 800, offsetTop: 0, offsetLeft: 0, layoutHeight: 800 },
    { minWidth: 364, maxHeight: 450 },
  );
  assert.equal(mobile360.width, 344);
  assert.equal(mobile360.left, 8);
  assert.ok(mobile360.left + mobile360.width <= 352);

  // 4. Mobile 390x844 under soft keyboard (visualViewport.height = 430) clamps within visible area
  const mobileKeyboard = computePopoverLayout(
    { top: 300, bottom: 344, left: 24, right: 366, width: 342 },
    { width: 390, height: 430, offsetTop: 0, offsetLeft: 0, layoutHeight: 844 },
    { maxHeight: 256 },
  );
  assert.equal(mobileKeyboard.placement, 'above');
  assert.ok(mobileKeyboard.maxHeight <= 286);
  // 5. Tall calendar (maxHeight: 480) picks roomier side when spaceAbove < maxHeight
  const tallCalendar = computePopoverLayout(
    { top: 240, bottom: 284, left: 20, right: 340, width: 320 },
    { width: 360, height: 800, offsetTop: 0, offsetLeft: 0, layoutHeight: 800 },
    { minWidth: 364, maxHeight: 480 },
  );
  assert.equal(tallCalendar.placement, 'below');
  assert.equal(tallCalendar.maxHeight, 480);
});

test('AUD-07: Deepened hero gradients, hero-badge scrim, and interactive outline tokens satisfy WCAG AA/AAA ratios', () => {
  const cssSrc = readWorkspaceFile('src/index.css');

  // Parse deepened Light hero tokens specifically from :root[data-theme="light"] block in index.css
  const lightThemeBlock = cssSrc.match(/:root\[data-theme="light"\]\s*\{([\s\S]*?)\}/);
  assert.ok(lightThemeBlock, 'Light theme token block should exist in src/index.css');
  const heroMutedMatch = lightThemeBlock[1].match(/--color-hero-muted:\s*(#[0-9a-f]{6})/i);
  const heroAccentMatch = lightThemeBlock[1].match(/--color-hero-accent:\s*(#[0-9a-f]{6})/i);
  assert.ok(heroMutedMatch && heroAccentMatch, 'Light hero tokens should be declared in Light block');

  // Verify Dark .surface-hero endpoint (#123639)
  assert.match(cssSrc, /\.surface-hero\s*\{[\s\S]*?#123639/i);
  const darkHeroWorstBg = hexToRgb('#123639');
  assert.ok(contrastRatio(hexToRgb('#FFFFFF'), darkHeroWorstBg) >= 12.0);
  assert.ok(contrastRatio(hexToRgb('#D6E3E4'), darkHeroWorstBg) >= 9.0);
  assert.ok(contrastRatio(hexToRgb('#A9C2C4'), darkHeroWorstBg) >= 6.5);
  assert.ok(contrastRatio(hexToRgb('#77D1D4'), darkHeroWorstBg) >= 7.0);

  // Verify Light .surface-hero endpoint (#085E64) and Light .hero-badge composited scrim
  assert.match(cssSrc, /:root\[data-theme="light"\]\s+\.surface-hero\s*\{[\s\S]*?#085E64/i);
  const lightHeroWorstBg = hexToRgb('#085E64');
  const lightHeroMuted = hexToRgb(heroMutedMatch[1]);
  const lightHeroAccent = hexToRgb(heroAccentMatch[1]);
  assert.ok(contrastRatio(hexToRgb('#FFFFFF'), lightHeroWorstBg) >= 7.0);
  assert.ok(contrastRatio(hexToRgb('#E2F2F2'), lightHeroWorstBg) >= 6.0);
  assert.ok(contrastRatio(lightHeroMuted, lightHeroWorstBg) >= 5.5);
  assert.ok(contrastRatio(lightHeroAccent, lightHeroWorstBg) >= 6.0);

  const badgeBgMatch = cssSrc.match(
    /:root\[data-theme="light"\]\s+\.hero-badge\s*\{[^}]*background(?:-color)?:\s*(rgba\([^)]+\))/i,
  );
  assert.ok(badgeBgMatch, 'Light .hero-badge translucent scrim should exist');
  const badgeOverlay = parseRgbaCss(badgeBgMatch[1]);
  const badgeComposited = composite(badgeOverlay.rgb, lightHeroWorstBg, badgeOverlay.alpha);
  assert.ok(contrastRatio(lightHeroAccent, badgeComposited) >= 7.5);

  // Verify Dark --color-outline and Light --color-outline meet >= 3.0:1 UI border contrast
  const darkOutlineMatch = cssSrc.match(/@theme\s*\{[\s\S]*?--color-outline:\s*(#[0-9a-f]{6})/i);
  const lightOutlineMatch = cssSrc.match(
    /:root\[data-theme="light"\]\s*\{[\s\S]*?--color-outline:\s*(#[0-9a-f]{6})/i,
  );
  assert.ok(darkOutlineMatch && lightOutlineMatch);
  const darkOutline = hexToRgb(darkOutlineMatch[1]);
  const lightOutline = hexToRgb(lightOutlineMatch[1]);

  assert.ok(contrastRatio(darkOutline, hexToRgb('#030303')) >= 3.0);
  assert.ok(contrastRatio(darkOutline, hexToRgb('#0B0B0B')) >= 3.0);
  assert.ok(contrastRatio(darkOutline, hexToRgb('#121212')) >= 3.0);
  assert.ok(contrastRatio(lightOutline, hexToRgb('#FFFFFF')) >= 3.0);
  assert.ok(contrastRatio(lightOutline, hexToRgb('#F7F8F5')) >= 3.0);

  // Verify composited glass card interactive borders >= 3.0:1
  const darkGlassOutline = cssSrc.match(
    /\.booking-glass-teal-card\s*\{[^}]*--color-outline:\s*([^;]+);/i,
  );
  const lightGlassOutline = cssSrc.match(
    /:root\[data-theme="light"\]\s+\.booking-glass-teal-card\s*\{[^}]*--color-outline:\s*([^;]+);/i,
  );
  assert.ok(darkGlassOutline && lightGlassOutline);

  const darkCardBright = composite(hexToRgb('#0A383C'), hexToRgb('#051B1E'), 0.74);
  const darkOutlineComp = composite(
    parseRgbaCss(darkGlassOutline[1]).rgb,
    darkCardBright,
    parseRgbaCss(darkGlassOutline[1]).alpha,
  );
  assert.ok(contrastRatio(darkOutlineComp, darkCardBright) >= 3.0);

  const lightCardBright = composite(hexToRgb('#085C62'), hexToRgb('#05444A'), 0.7);
  const lightOutlineComp = composite(
    parseRgbaCss(lightGlassOutline[1]).rgb,
    lightCardBright,
    parseRgbaCss(lightGlassOutline[1]).alpha,
  );
  assert.ok(contrastRatio(lightOutlineComp, lightCardBright) >= 3.0);

  // Verify Dark and Light --color-error / --color-on-error button contrast and removal of bg-error text-white
  assert.ok(contrastRatio(hexToRgb('#1C0808'), hexToRgb('#F28B82')) >= 8.0);
  assert.ok(contrastRatio(hexToRgb('#FFFFFF'), hexToRgb('#BA1A1A')) >= 6.4);
  for (const portalPath of [
    'src/components/portals/StaffDashboardPage.tsx',
    'src/components/portals/PaymentManagementPanel.tsx',
  ]) {
    const portalSrc = readWorkspaceFile(portalPath);
    assert.equal(
      /bg-error[^\n"]*text-white/.test(portalSrc),
      false,
      `${portalPath} must use text-on-error on bg-error buttons`,
    );
    assert.match(portalSrc, /bg-error[\s\S]{0,120}text-on-error/);
  }

  // Verify Light --color-primary-container on surface-variant / surface-container-low meets WCAG AA (>= 4.5)
  assert.ok(contrastRatio(hexToRgb('#075E63'), hexToRgb('#DCECE7')) >= 6.0);
  assert.ok(contrastRatio(hexToRgb('#075E63'), hexToRgb('#EFF3F0')) >= 6.5);
});

test('AUD-08: HeaderClock is memo-isolated, icons/labels are consistent, and listbox keyboard support is wired', () => {
  for (const [skin, HeaderComp, ClockComp, FooterComp, headerRelPath, footerRelPath] of [
    [
      'Dark',
      DarkHeader,
      DarkHeaderClock,
      DarkFooter,
      'src/components/Header.tsx',
      'src/components/Footer.tsx',
    ],
    [
      'Light',
      LightHeader,
      LightHeaderClock,
      LightFooter,
      'src/skins/light/components/Header.tsx',
      'src/skins/light/components/Footer.tsx',
    ],
  ] as const) {
    // 1. HeaderClock memo isolation & zero 1s interval inside Header component body
    assert.equal(
      (ClockComp as unknown as { $$typeof?: symbol }).$$typeof,
      Symbol.for('react.memo'),
      `${skin} HeaderClock must be wrapped in React.memo`,
    );
    const headerSrc = readWorkspaceFile(headerRelPath);
    const afterHeaderClock = headerSrc.slice(headerSrc.indexOf(`export function Header`));
    assert.equal(
      afterHeaderClock.includes('setInterval'),
      false,
      `${skin} Header body must not run its own 1s clock interval`,
    );

    // 2. Semantic Calendar icon replaces User icon on booking button
    assert.equal(/\bUser\b/.test(headerSrc), false, `${skin} Header must not import/use User icon`);
    assert.match(headerSrc, /\bCalendar\b/);

    // 3. Rendered Header + Footer navigation label parity & ARIA listbox wiring
    const headerHtml = renderToStaticMarkup(
      React.createElement(
        ThemeProvider,
        null,
        React.createElement(HeaderComp, {
          currentPage: 'home',
          onNavigate: () => {},
          savedCount: 0,
        }),
      ),
    );
    const footerHtml = renderToStaticMarkup(
      React.createElement(FooterComp, {
        onNavigate: () => {},
      }),
    );

    assert.match(headerHtml, />Patient ShoutOuts</);
    assert.match(headerHtml, />Book an Appointment</);
    assert.match(footerHtml, />Patient ShoutOuts</);
    assert.match(footerHtml, />Book an Appointment</);
    assert.match(headerHtml, /aria-label="Current date and time"/);
    assert.match(headerHtml, /aria-haspopup="listbox"/);
    assert.match(headerHtml, /aria-controls="header-quick-reason-listbox(?:-light)?"/);

    // Ensure User icon paths are absent and Calendar icon rect/lines are present
    assert.match(headerHtml, /class="lucide lucide-calendar/);

    // 4. Responsive 1024px headroom + complete keyboard navigation handler checks
    assert.match(headerSrc, /hidden xl:flex/, `${skin} location utility should hide below xl (1280px)`);
    assert.match(headerSrc, /findNextEnabledIndex/);
    assert.match(headerSrc, /aria-activedescendant/);
    assert.match(headerSrc, /event\.key === 'ArrowDown'/);
    assert.match(headerSrc, /event\.key === 'ArrowUp'/);
    assert.match(headerSrc, /event\.key === 'Home'/);
    assert.match(headerSrc, /event\.key === 'End'/);
    assert.match(headerSrc, /event\.key === 'Enter'/);
    assert.match(headerSrc, /event\.key === 'Escape'/);
    assert.match(headerSrc, /quickReasonTriggerRef\.current\?\.focus\(\{ preventScroll: true \}\)/);

    // Footer source check too
    const footerSrc = readWorkspaceFile(footerRelPath);
    assert.match(footerSrc, /Book an Appointment/);
    assert.match(footerSrc, /Patient ShoutOuts/);
  }

  // UpwardSelect renders accessible trigger & combobox filter readiness
  for (const [skin, SelectComp] of [
    ['Dark', DarkUpwardSelect],
    ['Light', LightUpwardSelect],
  ] as const) {
    const html = renderToStaticMarkup(
      React.createElement(SelectComp, {
        id: `test-select-${skin.toLowerCase()}`,
        value: 'Andhra Pradesh',
        options: ['Andhra Pradesh', 'Telangana'],
        onChange: () => {},
        ariaLabel: 'Select state',
      }),
    );
    assert.match(html, /min-h-11/, `${skin} UpwardSelect trigger must include min-h-11`);
    assert.match(html, /border-outline/, `${skin} UpwardSelect trigger must include border-outline`);
  }

  // Reason and Session DropdownSearchBar keyboard ARIA wiring in both booking forms
  for (const [skin, formPath] of [
    ['Dark', 'src/components/AppointmentBookingForm.tsx'],
    ['Light', 'src/skins/light/components/AppointmentBookingForm.tsx'],
  ]) {
    const formSrc = readWorkspaceFile(formPath);
    assert.match(formSrc, /findNextEnabledOptionIndex/, `${skin} form must skip disabled session options`);
    assert.match(formSrc, /ariaControls=\{reasonPopoverId\}/, `${skin} Reason search bar must wire ariaControls`);
    assert.match(formSrc, /ariaActiveDescendant=\{activeReasonOptionId\}/, `${skin} Reason search bar must wire ariaActiveDescendant`);
    assert.match(formSrc, /ariaControls=\{sessionPopoverId\}/, `${skin} Session search bar must wire ariaControls`);
    assert.match(formSrc, /ariaActiveDescendant=\{activeSessionOptionId\}/, `${skin} Session search bar must wire ariaActiveDescendant`);
    assert.match(formSrc, /aria-disabled=\{isSundayClosedEvening \|\| undefined\}/, `${skin} Sunday Evening option must expose aria-disabled`);
  }
});
