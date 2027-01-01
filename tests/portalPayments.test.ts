import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { getSafeLogPath } from '../server/securityLogging.ts';

const TEST_DESK_PASSCODE = 'clinic-test-passcode-2026';
const TEST_DESK_SECRET = 'd'.repeat(48);
const TEST_PDF_SECRET = 'p'.repeat(48);
const TEST_PORTAL_SECRET = 'k'.repeat(48);

const STAFF_USER = 'frontdesk.staff';
const STAFF_EMAIL = 'staff@krishnadental.local';
const STAFF_PASS = 'StaffPortal#2026';

const DOCTOR_USER = 'dr.saravan';
const DOCTOR_EMAIL = 'doctor@krishnadental.local';
const DOCTOR_PASS = 'DoctorPortal#2026';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = { ...(options.headers || {}) };
    if (payload !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers: reqHeaders,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

function getSetCookies(headers: http.IncomingHttpHeaders): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
}

function extractCookiePair(setCookieHeader: string): string {
  return setCookieHeader.split(';')[0].trim();
}

function getIstTodayIso(): string {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, '0');
  const d = String(ist.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function getTomorrowIso(): string {
  const istTomorrow = new Date(Date.now() + (330 + 24 * 60) * 60 * 1000);
  const y = istTomorrow.getUTCFullYear();
  const m = String(istTomorrow.getUTCMonth() + 1).padStart(2, '0');
  const d = String(istTomorrow.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function startPortalTestServer(options: {
  port: number;
  dbPath: string;
  nodeEnv: 'development' | 'production';
  publicAppUrl?: string;
  includePortalEnvAccounts?: boolean;
}): Promise<ChildProcess> {
  const env: Record<string, string | undefined> = {
    ...process.env,
    NODE_ENV: options.nodeEnv,
    HOST: '127.0.0.1',
    PORT: String(options.port),
    BOOKINGS_DB_PATH: options.dbPath,
    CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
    DESK_SESSION_SECRET: TEST_DESK_SECRET,
    PDF_SIGNING_SECRET: TEST_PDF_SECRET,
    PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
    MFA_ENCRYPTION_KEY: 'portal-pay-test-mfa-key-123456789012345',
    RATE_LIMIT_ALLOW_MEMORY: 'true',
    DEPLOYMENT_TOPOLOGY: 'single-instance',
    ...(options.publicAppUrl ? { PUBLIC_APP_URL: options.publicAppUrl } : {}),
  };

  if (options.includePortalEnvAccounts !== false) {
    env.STAFF_PORTAL_USERNAME = STAFF_USER;
    env.STAFF_PORTAL_EMAIL = STAFF_EMAIL;
    env.STAFF_PORTAL_PASSWORD = STAFF_PASS;
    env.DOCTOR_PORTAL_USERNAME = DOCTOR_USER;
    env.DOCTOR_PORTAL_EMAIL = DOCTOR_EMAIL;
    env.DOCTOR_PORTAL_PASSWORD = DOCTOR_PASS;
  } else {
    delete env.STAFF_PORTAL_USERNAME;
    delete env.STAFF_PORTAL_PASSWORD;
    delete env.STAFF_PORTAL_EMAIL;
    delete env.DOCTOR_PORTAL_USERNAME;
    delete env.DOCTOR_PORTAL_PASSWORD;
    delete env.DOCTOR_PORTAL_EMAIL;
  }

  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Test server exited early (${child.exitCode}): ${stderr}`);
    }
    try {
      const res = await requestRaw({
        port: options.port,
        method: 'GET',
        reqPath: '/healthz',
      });
      if (res.status === 200) {
        return child;
      }
    } catch {
      // Wait until listener binds
    }
    await new Promise((r) => setTimeout(r, 150));
  }

  child.kill('SIGTERM');
  throw new Error(`Timed out waiting for portal test server on port ${options.port}: ${stderr}`);
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test('logging helper redacts portal payment, appointment, and clinical IDs', () => {
  assert.equal(
    getSafeLogPath({ path: '/api/portal/payments/pay-abc123/refund', baseUrl: '', route: undefined }),
    '/api/portal/payments/:id/refund',
  );
  assert.equal(
    getSafeLogPath({ path: '/api/portal/payments/pay-abc123/audit', baseUrl: '', route: undefined }),
    '/api/portal/payments/:id/audit',
  );
  assert.equal(
    getSafeLogPath({ path: '/api/portal/payments/pay-abc123', baseUrl: '', route: undefined }),
    '/api/portal/payments/:id',
  );
  assert.equal(
    getSafeLogPath({
      path: '/api/portal/doctor/clinical-records/KDC-9988',
      baseUrl: '',
      route: undefined,
    }),
    '/api/portal/doctor/clinical-records/:appointmentId',
  );
});

test('0003_portals_and_payments.sql parity migration enforces transaction boundaries, RLS, and ledger immutability', () => {
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase', 'migrations', '0003_portals_and_payments.sql'),
    'utf8',
  );
  assert.match(migrationSql, /^\s*--[\s\S]*\bBEGIN;/m);
  assert.match(migrationSql, /\bCOMMIT;\s*$/);
  for (const tbl of ['portal_accounts', 'portal_sessions', 'clinical_records', 'payments', 'payment_audit_log']) {
    assert.ok(migrationSql.includes(`public.${tbl}`), `Missing table ${tbl}`);
    assert.ok(
      migrationSql.includes(`ALTER TABLE public.${tbl} ENABLE ROW LEVEL SECURITY;`),
      `Missing RLS on ${tbl}`,
    );
  }
  assert.match(migrationSql, /GRANT SELECT, INSERT, UPDATE ON public\.payments TO kdc_app;/);
  assert.doesNotMatch(migrationSql, /GRANT[^;]*DELETE[^;]*ON public\.payments TO kdc_app/i);
  assert.match(migrationSql, /GRANT SELECT, INSERT ON public\.payment_audit_log TO kdc_app;/);
  assert.doesNotMatch(migrationSql, /GRANT[^;]*(UPDATE|DELETE)[^;]*ON public\.payment_audit_log TO kdc_app/i);
});

test('Dev portal setup claims once per role, and blocks public self-registration once claimed', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-portal-devsetup-'));
  const dbPath = path.join(tempDir, 'bookings.db');
  const port = 3421;
  const server = await startPortalTestServer({
    port,
    dbPath,
    nodeEnv: 'development',
    includePortalEnvAccounts: false,
  });

  try {
    const initialStatus = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/auth-status',
    });
    assert.equal(initialStatus.status, 200);
    const parsedInit = JSON.parse(initialStatus.body) as {
      staffMode: string;
      doctorMode: string;
    };
    assert.equal(parsedInit.staffMode, 'unclaimed');
    assert.equal(parsedInit.doctorMode, 'unclaimed');

    // Claim local staff account
    const claimStaff = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/dev-setup',
      body: {
        role: 'staff',
        username: 'dev.staff',
        password: 'DevStaffPassword#1',
        displayName: 'Local Staff User',
      },
    });
    assert.equal(claimStaff.status, 201);
    assert.equal('token' in JSON.parse(claimStaff.body), false, 'setup must not return a bearer token');

    // Second registration attempt for same role must be blocked (409)
    const secondStaffClaim = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/dev-setup',
      body: {
        role: 'staff',
        username: 'attacker.staff',
        password: 'AttackerPassword#1',
      },
    });
    assert.equal(secondStaffClaim.status, 409);
  } finally {
    await stopServer(server);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});

test('Production Staff/Doctor Portals: RBAC isolation, Payment workflows, Receipt uniqueness, Refunds & Audit trail', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-portal-prod-'));
  const dbPath = path.join(tempDir, 'bookings.db');
  const port = 3422;
  const origin = `http://127.0.0.1:${port}`;
  const server = await startPortalTestServer({
    port,
    dbPath,
    nodeEnv: 'production',
    publicAppUrl: 'https://krishnadental.example',
    includePortalEnvAccounts: true,
  });

  try {
    // 1. SEO noindex & robots.txt Disallow checks for all portal routes
    for (const p of ['/portals', '/staff/login', '/doctor/login', '/staff/dashboard', '/doctor/dashboard']) {
      const pageRes = await requestRaw({ port, method: 'GET', reqPath: p });
      assert.equal(pageRes.status, 200, `${p} should serve SPA HTML`);
      assert.match(pageRes.body, /noindex,nofollow/i, `${p} HTML must contain noindex,nofollow`);
      assert.match(
        String(pageRes.headers['x-robots-tag'] || ''),
        /noindex,\s*nofollow/i,
        `${p} X-Robots-Tag header must be set`,
      );
    }
    const robotsRes = await requestRaw({ port, method: 'GET', reqPath: '/robots.txt' });
    assert.match(robotsRes.body, /Disallow: \/portals/);
    assert.match(robotsRes.body, /Disallow: \/staff\//);
    assert.match(robotsRes.body, /Disallow: \/doctor\//);

    // 2. Production blocks /api/portal/dev-setup with 404
    const devSetupBlocked = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/dev-setup',
      body: { role: 'staff', username: 'hack', password: 'Password123' },
    });
    assert.equal(devSetupBlocked.status, 404);

    // 3. Unauthenticated portal API access rejected with 401
    const unauthAppts = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments',
    });
    assert.equal(unauthAppts.status, 401);

    // 4. Cross-role portal login isolation (staff creds on doctor login -> 403 WRONG_PORTAL)
    const staffOnDoctorLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/doctor/login',
      body: { identifier: STAFF_USER, password: STAFF_PASS },
    });
    assert.equal(staffOnDoctorLogin.status, 403);
    assert.equal(JSON.parse(staffOnDoctorLogin.body).code, 'WRONG_PORTAL');

    const doctorOnStaffLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: DOCTOR_EMAIL, password: DOCTOR_PASS },
    });
    assert.equal(doctorOnStaffLogin.status, 403);
    assert.equal(JSON.parse(doctorOnStaffLogin.body).code, 'WRONG_PORTAL');

    // Bad password rejected with 401
    const badLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: STAFF_USER, password: 'wrong-password' },
    });
    assert.equal(badLogin.status, 401);

    // 5. Successful Staff Login (via email) + HttpOnly cookie + Same-Origin CSRF check
    const staffLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: STAFF_EMAIL, password: STAFF_PASS },
    });
    assert.equal(staffLogin.status, 200);
    assert.equal('token' in JSON.parse(staffLogin.body), false, 'login must not return a bearer token');
    const staffCookies = getSetCookies(staffLogin.headers);
    assert.ok(staffCookies.length >= 1);
    assert.match(staffCookies[0], /HttpOnly/i);
    assert.match(staffCookies[0], /SameSite=Lax/i);
    assert.match(staffCookies[0], /Path=\/api\/portal/i);
    const staffCookie = extractCookiePair(staffCookies[0]);

    // Model an explicit admin grant of refund-only permission while keeping doctor payment writes disabled by default.
    const permissionsDb = new DatabaseSync(dbPath);
    permissionsDb.prepare('UPDATE portal_accounts SET permissions_json = ? WHERE id = ?').run(
      JSON.stringify({
        canRecordPayments: false,
        canEditPayments: false,
        canRefundPayments: true,
        canManageAppointments: true,
        canEditClinicalNotes: true,
      }),
      'acct-env-doctor',
    );
    permissionsDb.close();
    const doctorLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/doctor/login',
      body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
    });
    assert.equal(doctorLogin.status, 200);
    const doctorCookie = extractCookiePair(getSetCookies(doctorLogin.headers)[0]);

    // Refresh persistence check (/api/portal/auth-status with cookie)
    const staffStatus = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/auth-status',
      headers: { Cookie: staffCookie },
    });
    assert.equal(staffStatus.status, 200);
    assert.equal(JSON.parse(staffStatus.body).authenticated, true);
    assert.equal(JSON.parse(staffStatus.body).role, 'staff');

    // 6. Staff cannot access Doctor-only clinical endpoints (403)
    const staffClinicalRead = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/doctor/clinical-records',
      headers: { Cookie: staffCookie },
    });
    assert.equal(staffClinicalRead.status, 403);

    // 7. Staff creates appointment via Staff Portal
    const tomorrowIso = getTomorrowIso();
    const firstVisitSlot = '10:30 AM – 11:00 AM';
    const secondVisitSlot = '11:00 AM – 11:30 AM';

    const createAppt1 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/appointments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        id: 'KDC-PAY-001',
        patientName: 'Sita Devi',
        patientAge: '36',
        patientGender: 'Female',
        patientPhone: '9848012345',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Root Canal Treatment',
        visitDate: tomorrowIso,
        timeSlot: firstVisitSlot,
      },
    });
    assert.equal(createAppt1.status, 201);

    const createAppt2 = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/appointments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        id: 'KDC-PAY-002',
        patientName: 'Ramesh Rao',
        patientAge: '42',
        patientGender: 'Male',
        patientPhone: '9848054321',
        patientCity: 'Narasaraopet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Dental Checkup',
        visitDate: tomorrowIso,
        timeSlot: secondVisitSlot,
      },
    });
    assert.equal(createAppt2.status, 201);

    // Cross-origin CSRF attempt using staff cookie rejected with 403
    const csrfBlocked = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: 'https://evil.example' },
      body: { appointmentId: 'KDC-PAY-001' },
    });
    assert.equal(csrfBlocked.status, 403);

    const csrfEvidenceMissing = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie },
      body: { appointmentId: 'KDC-PAY-001' },
    });
    assert.equal(csrfEvidenceMissing.status, 403);

    // 8. Payment validation guards: unconfirmed UPI, card PAN, negative amount, overpayment
    const unconfirmedUpi = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Phase 1',
        totalBill: 2000,
        amountPaid: 500,
        paymentMode: 'UPI',
        paymentConfirmed: false,
      },
    });
    assert.equal(unconfirmedUpi.status, 400);
    assert.equal(JSON.parse(unconfirmedUpi.body).code, 'PAYMENT_NOT_CONFIRMED');

    const panBlocked = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Phase 1',
        totalBill: 2000,
        amountPaid: 500,
        paymentMode: 'Card',
        paymentConfirmed: true,
        transactionRef: '4111111111111111',
      },
    });
    assert.equal(panBlocked.status, 400);

    const negativeBlocked = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal',
        totalBill: 2000,
        amountPaid: -100,
        paymentMode: 'Cash',
        paymentConfirmed: true,
      },
    });
    assert.equal(negativeBlocked.status, 400);

    // 9. Partial Cash payment ₹500 of ₹2000 bill -> Partially Paid, Balance ₹1500
    const idem1 = 'idem-cash-001';
    const payCash = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Phase 1',
        totalBill: 2000,
        amountPaid: 500,
        paymentMode: 'Cash',
        paymentConfirmed: true,
        paymentAt: `${getIstTodayIso()}T09:30:00.000Z`,
        idempotencyKey: idem1,
      },
    });
    assert.equal(payCash.status, 201);
    const cashBody = JSON.parse(payCash.body) as {
      payment: {
        id: string;
        receiptNumber: string;
        paymentStatus: string;
        outstandingBalance: number;
      };
    };
    assert.equal(cashBody.payment.paymentStatus, 'Partially Paid');
    assert.equal(cashBody.payment.outstandingBalance, 1500);
    assert.match(cashBody.payment.receiptNumber, /^KDC-RCP-\d{8}-[A-F0-9]{8}$/);

    // Duplicate payment submission via same idempotencyKey blocked (409 DUPLICATE_PAYMENT)
    const dupIdem = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Phase 1',
        totalBill: 2000,
        amountPaid: 500,
        paymentMode: 'Cash',
        paymentConfirmed: true,
        idempotencyKey: idem1,
      },
    });
    assert.equal(dupIdem.status, 409);
    assert.equal(JSON.parse(dupIdem.body).code, 'DUPLICATE_PAYMENT');

    // Overpayment > remaining balance ₹1500 rejected
    const overpay = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Overpay',
        totalBill: 2000,
        amountPaid: 1600,
        paymentMode: 'UPI',
        paymentConfirmed: true,
      },
    });
    assert.equal(overpay.status, 400);

    // 10. Partial UPI payment ₹1000 (with UTR) -> Balance ₹500
    const payUpi = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Phase 2',
        totalBill: 2000,
        amountPaid: 1000,
        paymentMode: 'UPI',
        transactionRef: 'UTR9988776655',
        paymentConfirmed: true,
        paymentAt: `${getIstTodayIso()}T10:15:00.000Z`,
        idempotencyKey: 'idem-upi-002',
      },
    });
    assert.equal(payUpi.status, 201);
    const upiBody = JSON.parse(payUpi.body);
    assert.equal(upiBody.payment.paymentStatus, 'Partially Paid');
    assert.equal(upiBody.payment.outstandingBalance, 500);

    // 11. Final Card payment ₹500 -> Paid, Balance ₹0
    const payCard = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-001',
        treatmentDescription: 'Root Canal Final Settlement',
        totalBill: 2000,
        amountPaid: 500,
        paymentMode: 'Card',
        transactionRef: 'POS-AUTH-4219',
        paymentConfirmed: true,
        paymentAt: `${getIstTodayIso()}T11:00:00.000Z`,
        idempotencyKey: 'idem-card-003',
      },
    });
    assert.equal(payCard.status, 201);
    const cardBody = JSON.parse(payCard.body);
    assert.equal(cardBody.payment.paymentStatus, 'Paid');
    assert.equal(cardBody.payment.outstandingBalance, 0);

    // 12. Pending invoice on Appointment 2 (₹0 collected, ₹800 billed)
    const payPending = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-002',
        treatmentDescription: 'Dental Checkup & Scaling Plan',
        totalBill: 800,
        amountPaid: 0,
        paymentMode: 'Cash',
        paymentConfirmed: false,
        markAsPending: true,
        paymentAt: `${getIstTodayIso()}T11:15:00.000Z`,
        idempotencyKey: 'idem-pending-004',
      },
    });
    assert.equal(payPending.status, 201);
    assert.equal(JSON.parse(payPending.body).payment.paymentStatus, 'Pending');

    // Receipt numbers across all 4 payments must be strictly unique
    const allPays = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/payments',
      headers: { Cookie: staffCookie },
    });
    assert.equal(allPays.status, 200);
    const allPaysJson = JSON.parse(allPays.body) as {
      payments: { receiptNumber: string }[];
      summary: {
        totalCashCollected: number;
        totalUpiCollected: number;
        totalCardCollected: number;
        totalCollected: number;
        totalOutstandingBalance: number;
        totalRefunded: number;
      };
    };
    assert.equal(allPaysJson.payments.length, 4);
    assert.equal(new Set(allPaysJson.payments.map((p) => p.receiptNumber)).size, 4);
    assert.equal(allPaysJson.summary.totalCashCollected, 500);
    assert.equal(allPaysJson.summary.totalUpiCollected, 1000);
    assert.equal(allPaysJson.summary.totalCardCollected, 500);
    assert.equal(allPaysJson.summary.totalCollected, 2000);
    assert.equal(allPaysJson.summary.totalOutstandingBalance, 800);

    // Payment filtering (by mode & patient & receiptNumber)
    const filterUpi = await requestRaw({
      port,
      method: 'GET',
      reqPath: `/api/portal/payments?mode=UPI&receiptNumber=${encodeURIComponent(
        upiBody.payment.receiptNumber,
      )}`,
      headers: { Cookie: staffCookie },
    });
    assert.equal(JSON.parse(filterUpi.body).payments.length, 1);

    // Deletion of payment rows is ALWAYS forbidden
    const deletePay = await requestRaw({
      port,
      method: 'DELETE',
      reqPath: `/api/portal/payments/${cashBody.payment.id}`,
      headers: { Cookie: staffCookie, Origin: origin },
    });
    assert.equal(deletePay.status, 403);

    // 13. Correction & Refund + immutable Audit Trail
    const correctRes = await requestRaw({
      port,
      method: 'PATCH',
      reqPath: `/api/portal/payments/${upiBody.payment.id}`,
      headers: { Cookie: staffCookie, Origin: origin },
      body: {
        transactionRef: 'UTR9988776655-VERIFIED',
        reason: 'Appended verified bank suffix',
      },
    });
    assert.equal(correctRes.status, 200);

    // Staff refunds are denied by default, even though staff can view the payment audit trail.
    const staffRefundDenied = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${cardBody.payment.id}/refund`,
      headers: { Cookie: staffCookie, Origin: origin },
      body: { refundAmount: 100, reason: 'Staff must not refund by default' },
    });
    assert.equal(staffRefundDenied.status, 403);

    // The explicitly payment-enabled doctor can refund; excessive refunds are rejected.
    const excessRefund = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${cardBody.payment.id}/refund`,
      headers: { Cookie: doctorCookie, Origin: origin },
      body: { refundAmount: 600, reason: 'Excess test' },
    });
    assert.equal(excessRefund.status, 400);

    // Full ₹500 refund on card receipt succeeds -> status Refunded & summary updated
    const refundRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${cardBody.payment.id}/refund`,
      headers: { Cookie: doctorCookie, Origin: origin },
      body: { refundAmount: 500, reason: 'Overcharged tray impression fee' },
    });
    assert.equal(refundRes.status, 200);
    assert.equal(JSON.parse(refundRes.body).payment.paymentStatus, 'Refunded');

    const resetPermissionsDb = new DatabaseSync(dbPath);
    resetPermissionsDb.prepare('UPDATE portal_accounts SET permissions_json = ? WHERE id = ?').run(
      JSON.stringify({
        canRecordPayments: false,
        canEditPayments: false,
        canRefundPayments: false,
        canManageAppointments: true,
        canEditClinicalNotes: true,
      }),
      'acct-env-doctor',
    );
    resetPermissionsDb.close();

    const cardAudit = await requestRaw({
      port,
      method: 'GET',
      reqPath: `/api/portal/payments/${cardBody.payment.id}/audit`,
      headers: { Cookie: staffCookie },
    });
    assert.equal(cardAudit.status, 200);
    const auditActions = (JSON.parse(cardAudit.body).audit as { action: string }[]).map(
      (a) => a.action,
    );
    assert.ok(auditActions.includes('created'));
    assert.ok(auditActions.includes('refunded'));

    // Summary reflects refunded ₹500 (Card net 0, Total collected 1500, Total refunded 500, Appt 1 balance 500 + Appt 2 balance 800 = 1300)
    const afterRefundSum = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/payments/summary',
      headers: { Cookie: staffCookie },
    });
    const sumJson = JSON.parse(afterRefundSum.body).summary;
    assert.equal(sumJson.totalCardCollected, 0);
    assert.equal(sumJson.totalCollected, 1500);
    assert.equal(sumJson.totalRefunded, 500);
    assert.equal(sumJson.totalOutstandingBalance, 1300);

    // Desk DELETE route cancels the appointment, preserving the linked payment record.
    const deskLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: TEST_DESK_PASSCODE },
    });
    const deskCookie = extractCookiePair(getSetCookies(deskLogin.headers)[0]);
    const deleteApptBlocked = await requestRaw({
      port,
      method: 'DELETE',
      reqPath: '/api/desk/appointments/KDC-PAY-001',
      headers: { Cookie: deskCookie, Origin: origin },
    });
    assert.equal(deleteApptBlocked.status, 200);
    assert.equal(JSON.parse(deleteApptBlocked.body).cancelled, true);

    // 14. Doctor Portal Authentication, Clinical Records, & Read-Only Payment Restriction
    const docLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/doctor/login',
      body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
    });
    assert.equal(docLogin.status, 200);
    const docCookie = extractCookiePair(getSetCookies(docLogin.headers)[0]);

    // Doctor can view payments and collection summaries
    const docPayList = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/payments',
      headers: { Cookie: docCookie },
    });
    assert.equal(docPayList.status, 200);
    assert.equal(JSON.parse(docPayList.body).payments.length, 4);

    // Doctor CANNOT create, edit, or refund payments by default (403)
    const docCreatePay = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: docCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-002',
        treatmentDescription: 'Scaling',
        totalBill: 800,
        amountPaid: 800,
        paymentMode: 'Cash',
        paymentConfirmed: true,
      },
    });
    assert.equal(docCreatePay.status, 403);
    assert.equal(JSON.parse(docCreatePay.body).code, 'PAYMENT_WRITE_FORBIDDEN');

    const docRefundPay = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${cashBody.payment.id}/refund`,
      headers: { Cookie: docCookie, Origin: origin },
      body: { refundAmount: 100, reason: 'Unauthorized attempt' },
    });
    assert.equal(docRefundPay.status, 403);

    // Doctor CAN write clinical consultation notes; Staff CANNOT read them (already verified 403 above)
    const saveClinical = await requestRaw({
      port,
      method: 'PUT',
      reqPath: '/api/portal/doctor/clinical-records/KDC-PAY-001',
      headers: { Cookie: docCookie, Origin: origin },
      body: {
        chiefComplaint: 'Severe cold sensitivity tooth #46',
        clinicalNotes: 'Deep occlusal caries reaching pulp chamber; rotary endodontics initiated.',
        treatmentPlan: 'Obturation & zirconia crown on next visit',
        followUpDate: tomorrowIso,
      },
    });
    assert.equal(saveClinical.status, 200);

    // Explicitly grant payment write permission to Doctor in DB and confirm it takes effect immediately
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `UPDATE portal_accounts SET permissions_json = ? WHERE id = 'acct-env-doctor'`,
    ).run(
      JSON.stringify({
        canRecordPayments: true,
        canEditPayments: true,
        canRefundPayments: true,
        canManageAppointments: true,
        canEditClinicalNotes: true,
      }),
    );
    db.close();

    const docPayGranted = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: docCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-PAY-002',
        treatmentDescription: 'Dental Checkup Settlement',
        totalBill: 800,
        amountPaid: 800,
        paymentMode: 'UPI',
        transactionRef: 'DOC-UTR-7788',
        paymentConfirmed: true,
        idempotencyKey: 'idem-doc-granted-005',
      },
    });
    assert.equal(docPayGranted.status, 201);
    assert.equal(JSON.parse(docPayGranted.body).payment.paymentStatus, 'Paid');

    // 15. Logout revokes portal session on server & subsequent API requests fail (401)
    const docLogout = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/logout',
      headers: { Cookie: docCookie, Origin: origin },
    });
    assert.equal(docLogout.status, 200);

    const postLogoutCall = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/payments',
      headers: { Cookie: docCookie },
    });
    assert.equal(postLogoutCall.status, 401);
  } finally {
    await stopServer(server);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});
