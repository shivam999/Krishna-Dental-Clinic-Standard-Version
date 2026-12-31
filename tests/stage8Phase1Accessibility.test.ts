import assert from 'node:assert/strict';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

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

const { AppointmentBookingForm: DarkBookingForm } = await import(
  '../src/components/AppointmentBookingForm.tsx'
);
const { AppointmentBookingForm: LightBookingForm } = await import(
  '../src/skins/light/components/AppointmentBookingForm.tsx'
);
const { UpwardSelect: DarkUpwardSelect } = await import('../src/components/UpwardSelect.tsx');
const { UpwardSelect: LightUpwardSelect } = await import(
  '../src/skins/light/components/UpwardSelect.tsx'
);

function channel(c: number): number {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const normalized = hex.replace('#', '');
  const r = parseInt(normalized.slice(0, 2), 16);
  const g = parseInt(normalized.slice(2, 4), 16);
  const b = parseInt(normalized.slice(4, 6), 16);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(fg: string, bg: string): number {
  const la = luminance(fg);
  const lb = luminance(bg);
  const [hi, lo] = la >= lb ? [la, lb] : [lb, la];
  return (hi + 0.05) / (lo + 0.05);
}

function extractTagAttributes(html: string, tagName: string): Array<Record<string, string>> {
  const results: Array<Record<string, string>> = [];
  const tagRegex = new RegExp(`<${tagName}\\b([^>]*)>`, 'gi');
  for (const match of html.matchAll(tagRegex)) {
    const rawAttrs = match[1] || '';
    const attrs: Record<string, string> = {};
    for (const attrMatch of rawAttrs.matchAll(/([a-zA-Z0-9:-]+)="([^"]*)"/g)) {
      attrs[attrMatch[1].toLowerCase()] = attrMatch[2];
    }
    results.push(attrs);
  }
  return results;
}

test('AUD-01: unlayered Light hover override is removed and muted/hover WCAG AA contrast holds', () => {
  const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src', 'index.css'), 'utf8');

  assert.equal(
    /:root\[data-theme="light"\]\s*:is\(button,\s*a\):is\(\.bg-surface-container-lowest,\s*\.bg-white\)[^{]*:hover\s*\{/s.test(
      indexCss,
    ),
    false,
    'Unlayered Light hover override forcing dark charcoal fill on white pills must remain removed',
  );

  // Check scoped --color-muted: #BCE2E4 inside both Dark & Light .booking-glass-teal-card
  const darkGlassMatch = indexCss.match(/\.booking-glass-teal-card\s*\{([^}]*)\}/s);
  assert.ok(darkGlassMatch, 'Dark .booking-glass-teal-card block should exist');
  assert.match(darkGlassMatch[1], /--color-muted:\s*#BCE2E4;/i);

  const lightGlassMatch = indexCss.match(
    /:root\[data-theme="light"\]\s+\.booking-glass-teal-card\s*\{([^}]*)\}/s,
  );
  assert.ok(lightGlassMatch, 'Light .booking-glass-teal-card block should exist');
  assert.match(lightGlassMatch[1], /--color-muted:\s*#BCE2E4;/i);

  // Verify exact WCAG contrast ratios
  assert.ok(
    contrastRatio('#075E63', '#DCECE7') >= 4.5,
    'Light hovered white pill text (#075E63 on #DCECE7) must achieve WCAG AA (>= 4.5:1)',
  );
  assert.ok(
    contrastRatio('#BCE2E4', '#1A6368') >= 4.5,
    'Light glass card muted text (#BCE2E4 on worst-case radial stop #1A6368) must achieve WCAG AA',
  );
  assert.ok(
    contrastRatio('#BCE2E4', '#095D63') >= 4.5,
    'Light glass card muted text (#BCE2E4 on linear stop #095D63) must achieve WCAG AA',
  );
  assert.ok(
    contrastRatio('#BCE2E4', '#0A3539') >= 7.0,
    'Dark glass card muted text (#BCE2E4 on #0A3539) must achieve WCAG AAA',
  );

  // Closure Verification: Light .booking-glass-teal-card primary, error, and placeholder contrast at brightest top-left stop
  assert.match(lightGlassMatch[1], /--color-primary:\s*#A6E8EA;/i);
  assert.match(lightGlassMatch[1], /--color-error:\s*#FFCDC7;/i);
  assert.match(indexCss, /rgba\(216,\s*242,\s*243,\s*0\.8\)/);
  assert.ok(contrastRatio('#A6E8EA', '#1A6368') >= 4.5, 'Light glass card primary link contrast must pass AA');
  assert.ok(contrastRatio('#032629', '#A6E8EA') >= 4.5, 'Light glass card on-primary button contrast must pass AA');
  assert.ok(contrastRatio('#FFCDC7', '#1A6368') >= 4.5, 'Light glass card error text contrast must pass AA');
  assert.ok(contrastRatio('#B2D1D3', '#184D52') >= 4.5, 'Light glass card placeholder contrast must pass AA');

  // Passed session badge must use high-contrast semantic tokens rather than low-contrast text-outline
  for (const relPath of [
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
  ]) {
    const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.equal(
      /text-outline[^>]*>Passed</.test(src),
      false,
      `${relPath} must not render Passed badge with low-contrast text-outline`,
    );
  }
});

test('AUD-02: Light and Dark booking forms produce unique instance IDs and explicit label/error wiring', () => {
  const noopSubmit = async () => ({ ok: false as const, error: 'noop', status: 400 });

  for (const [skinName, FormComponent] of [
    ['Dark', DarkBookingForm],
    ['Light', LightBookingForm],
  ] as const) {
    // Render page + modal concurrently in one React tree to verify useId() prevents ID collisions
    const html = renderToStaticMarkup(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(FormComponent, {
          variant: 'page',
          savedBookings: [],
          onSubmitBooking: noopSubmit,
        }),
        React.createElement(FormComponent, {
          variant: 'modal',
          savedBookings: [],
          onSubmitBooking: noopSubmit,
        }),
      ),
    );

    const allIds = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
    const uniqueIds = new Set(allIds);
    assert.equal(
      allIds.length,
      uniqueIds.size,
      `${skinName} skin had duplicate DOM IDs when page + modal forms rendered concurrently`,
    );

    // Ensure labels use explicit htmlFor pointing to actual control IDs and never wrap <input>/<textarea>
    assert.equal(
      /<label\b[^>]*>(?:(?!<\/label>).)*<(input|textarea)\b/is.test(html),
      false,
      `${skinName} skin should not wrap inputs/textareas inside <label>`,
    );

    const labelFors = new Set(
      extractTagAttributes(html, 'label')
        .map((attrs) => attrs.for)
        .filter(Boolean),
    );
    const inputIds = extractTagAttributes(html, 'input')
      .map((attrs) => attrs.id)
      .filter(Boolean);
    const textareaIds = extractTagAttributes(html, 'textarea')
      .map((attrs) => attrs.id)
      .filter(Boolean);

    assert.equal(inputIds.length, 12, `${skinName} should render 6 inputs x 2 variants = 12 inputs`);
    assert.equal(textareaIds.length, 2, `${skinName} should render 2 notes textareas`);

    for (const controlId of [...inputIds, ...textareaIds]) {
      assert.ok(
        labelFors.has(controlId),
        `${skinName} skin missing explicit <label for="${controlId}">`,
      );
    }

    const emailInputs = extractTagAttributes(html, 'input').filter((attrs) =>
      (attrs.id || '').endsWith('patient-email'),
    );
    assert.equal(emailInputs.length, 2);
    for (const attrs of emailInputs) {
      assert.equal(attrs.type, 'email');
      assert.equal(attrs.inputmode, 'email');
    }
    const pageEmail = emailInputs.find((attrs) => (attrs.id || '').startsWith('page-'));
    assert.ok(pageEmail?.['aria-describedby']?.endsWith('patient-email-hint'));

    // Closure Verification: Gender and State UpwardSelect buttons derive accessible name from <label htmlFor>, not redundant aria-label
    const buttons = extractTagAttributes(html, 'button');
    const genderButtons = buttons.filter((attrs) => (attrs.id || '').endsWith('patient-gender'));
    const stateButtons = buttons.filter((attrs) => (attrs.id || '').endsWith('patient-state'));
    assert.equal(genderButtons.length, 2, `${skinName} should render 2 gender buttons`);
    assert.equal(stateButtons.length, 2, `${skinName} should render 2 state buttons`);
    for (const btn of [...genderButtons, ...stateButtons]) {
      assert.ok(labelFors.has(btn.id), `${skinName} button ${btn.id} missing explicit <label for>`);
      assert.equal(
        btn['aria-label'],
        undefined,
        `${skinName} button ${btn.id} must not override <label> with redundant aria-label`,
      );
    }

    const StandaloneSelect = skinName === 'Dark' ? DarkUpwardSelect : LightUpwardSelect;
    const standaloneHtml = renderToStaticMarkup(
      React.createElement(StandaloneSelect, {
        id: `standalone-${skinName.toLowerCase()}`,
        value: '',
        options: ['Option A'],
        onChange: () => {},
        ariaLabel: 'Standalone selector',
      }),
    );
    const standaloneBtn = extractTagAttributes(standaloneHtml, 'button')[0];
    assert.equal(
      standaloneBtn?.['aria-label'],
      'Standalone selector',
      `${skinName} standalone UpwardSelect must preserve aria-label when no external label is bound`,
    );
  }
});

test('AUD-02: dashboard forms and booking forms enforce explicit htmlFor/id, live errors, and focus-first-invalid', () => {
  for (const relPath of [
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
  ]) {
    const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.match(src, /focusInvalidField/);
    assert.match(src, /aria-live="polite"/);
    assert.match(src, /patient-name-error/);
    assert.match(src, /patient-phone-error/);
    assert.match(src, /patient-email-error/);
    assert.match(src, /patient-age-error/);
    assert.match(src, /patient-gender-error/);
    assert.match(src, /patient-city-error/);
    assert.match(src, /visit-date-error/);
    assert.match(src, /visit-session-error/);
  }

  const staffSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/portals/StaffDashboardPage.tsx'),
    'utf8',
  );
  assert.match(staffSrc, /htmlFor="staff-walkin-name"/);
  assert.match(staffSrc, /id="staff-walkin-name"/);
  assert.match(staffSrc, /htmlFor="staff-walkin-notes"/);
  assert.match(staffSrc, /role="alert"/);
  assert.match(staffSrc, /role="status"/);

  const doctorSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/portals/DoctorDashboardPage.tsx'),
    'utf8',
  );
  assert.match(doctorSrc, /htmlFor="doc-clin-complaint"/);
  assert.match(doctorSrc, /id="doc-clin-complaint"/);
  assert.match(doctorSrc, /htmlFor="doc-clin-followup"/);

  const paymentsSrc = fs.readFileSync(
    path.resolve(process.cwd(), 'src/components/portals/PaymentManagementPanel.tsx'),
    'utf8',
  );
  assert.match(paymentsSrc, /htmlFor="pay-pending-checkbox"/);
  assert.match(paymentsSrc, /htmlFor="pay-confirmed-checkbox"/);
});

test('AUD-03: semantic surface-aware focus ring tokens and non-suppression guardrails hold', () => {
  const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src', 'index.css'), 'utf8');
  assert.match(indexCss, /--color-focus-ring:\s*#77D1D4;/i);
  assert.match(indexCss, /--color-focus-ring:\s*#044C50;/i);
  assert.match(indexCss, /\.glass-modal-panel\s*\{[\s\S]*--color-focus-ring:\s*#77D1D4;/i);
  assert.match(
    indexCss,
    /:root\[data-theme="light"\]\s+\.glass-modal-panel\s*\{[\s\S]*--color-focus-ring:\s*#044C50;/i,
  );
  assert.match(indexCss, /\.booking-glass-teal-card[\s\S]*--color-focus-ring:\s*#FFFFFF;/i);

  // Verify focus ring contrast on every surface exceeds 3:1
  assert.ok(contrastRatio('#044C50', '#FFFFFF') >= 4.5);
  assert.ok(contrastRatio('#77D1D4', '#030303') >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', '#075E63') >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', '#087E83') >= 4.5);
  assert.ok(contrastRatio('#FFFFFF', '#0A3539') >= 4.5);

  // Confirm no interactive component retains focus:outline-none (except tabIndex={-1} modal containers)
  const srcFiles = [
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
    'src/components/UpwardSelect.tsx',
    'src/skins/light/components/UpwardSelect.tsx',
    'src/components/DropdownSearchBar.tsx',
    'src/skins/light/components/DropdownSearchBar.tsx',
    'src/components/ClinicDirectionsMap.tsx',
    'src/skins/light/components/ClinicDirectionsMap.tsx',
    'src/pages/ClinicDeskPage.tsx',
    'src/skins/light/pages/ClinicDeskPage.tsx',
    'src/pages/ShoutOutPage.tsx',
    'src/skins/light/pages/ShoutOutPage.tsx',
    'src/components/portals/PortalLoginPages.tsx',
    'src/components/portals/PaymentManagementPanel.tsx',
  ];

  for (const relPath of srcFiles) {
    const content = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.equal(
      content.includes('focus:outline-none'),
      false,
      `${relPath} must not suppress focus outlines with focus:outline-none`,
    );
    assert.equal(
      content.includes('focus-visible:outline-none'),
      false,
      `${relPath} must not suppress focus-visible outlines`,
    );
  }

  // Closure Verification: Modal Tab containment includes [data-upward-popover] and popover Escape restores trigger focus
  for (const modalPath of [
    'src/components/QuickBookingModal.tsx',
    'src/skins/light/components/QuickBookingModal.tsx',
  ]) {
    const modalSrc = fs.readFileSync(path.resolve(process.cwd(), modalPath), 'utf8');
    assert.match(modalSrc, /const activePopover = activeEl\?\.closest\('\[data-upward-popover\]'\)/);
    assert.match(modalSrc, /const trapContainer = activePopover \?\? dialogEl;/);
  }

  for (const formPath of [
    'src/components/AppointmentBookingForm.tsx',
    'src/skins/light/components/AppointmentBookingForm.tsx',
  ]) {
    const formSrc = fs.readFileSync(path.resolve(process.cwd(), formPath), 'utf8');
    assert.match(formSrc, /reasonButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
    assert.match(formSrc, /sessionButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
    assert.match(formSrc, /calendarButtonRef\.current\?\.focus\(\{ preventScroll: true \}\)/);
  }
});
