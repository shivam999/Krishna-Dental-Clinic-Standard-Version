import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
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

async function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.reqPath,
        method: options.method,
        headers: {
          ...(payload
            ? {
                'Content-Type': 'application/json',
                'Content-Length': String(Buffer.byteLength(payload)),
              }
            : {}),
          ...(options.headers ?? {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function startAdminTestServer(options: {
  port: number;
  dbPath: string;
  adminUser: string;
  adminPass: string;
  staffUser: string;
  staffPass: string;
  doctorUser: string;
  doctorPass: string;
}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(options.port),
      PUBLIC_APP_URL: 'https://krishnadental.example',
      BOOKINGS_DB_PATH: options.dbPath,
      DESK_SESSION_SECRET: 'phase3-desk-secret-at-least-32-characters-long',
      PORTAL_SESSION_SECRET: 'phase3-portal-secret-at-least-32-characters',
      MFA_ENCRYPTION_KEY: 'phase3-mfa-enc-key-at-least-32-characters-long',
      ADMIN_MFA_REQUIRED: 'false',
      PDF_SIGNING_SECRET: 'phase3-pdf-secret-at-least-32-characters-long',
      CLINIC_DESK_PASSCODE: 'DeskPhase3Pass!99',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      ADMIN_PORTAL_USERNAME: options.adminUser,
      ADMIN_PORTAL_PASSWORD: options.adminPass,
      ADMIN_PORTAL_DISPLAY_NAME: 'Clinic Admin',
      STAFF_PORTAL_USERNAME: options.staffUser,
      STAFF_PORTAL_PASSWORD: options.staffPass,
      DOCTOR_PORTAL_USERNAME: options.doctorUser,
      DOCTOR_PORTAL_PASSWORD: options.doctorPass,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Phase 3 test server. stderr=${stderr}`));
    }, 15000);

    child.stdout?.on('data', (chunk) => {
      if (chunk.toString().includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Phase 3 test server exited early (${code}). stderr=${stderr}`));
    });
  });

  return child;
}

async function stopServer(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve();
    }, 5000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

test('Phase 3: Admin RBAC, WRONG_PORTAL messaging, refund separation, deactivation, and append-only audit logs', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase3-'));
  const dbPath = path.join(tempDir, 'phase3.sqlite');
  const port = 3433;
  const origin = `http://127.0.0.1:${port}`;

  const ADMIN_USER = 'clinic.admin';
  const ADMIN_PASS = 'AdminPhase3Pass!99';
  const STAFF_USER = 'frontdesk.lead';
  const STAFF_PASS = 'StaffPhase3Pass!99';
  const DOCTOR_USER = 'dr.saravan.phase3';
  const DOCTOR_PASS = 'DoctorPhase3Pass!99';

  const server = await startAdminTestServer({
    port,
    dbPath,
    adminUser: ADMIN_USER,
    adminPass: ADMIN_PASS,
    staffUser: STAFF_USER,
    staffPass: STAFF_PASS,
    doctorUser: DOCTOR_USER,
    doctorPass: DOCTOR_PASS,
  });

  try {
    // 1. Create a synthetic appointment through the real public booking endpoint
    const baseDate = new Date(`${getIstTodayIso()}T00:00:00Z`);
    baseDate.setUTCDate(baseDate.getUTCDate() + 1);
    if (baseDate.getUTCDay() === 0) {
      baseDate.setUTCDate(baseDate.getUTCDate() + 1);
    }
    const todayIso = baseDate.toISOString().slice(0, 10);
    const createAppt = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/appointments',
      headers: { Origin: origin },
      body: {
        id: 'KDC-P3-001',
        patientName: 'Synthetic Phase3 Patient',
        patientAge: '32',
        patientGender: 'Female',
        patientPhone: '9876543219',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Dental Consultation',
        visitDate: todayIso,
        timeSlot: '10:00 AM – 10:30 AM',
        notes: 'Phase 3 synthetic test fixture',
      },
    });
    assert.equal(createAppt.status, 201);

    // 2. WRONG_PORTAL error messages accurately identify actual role & route
    const staffOnAdmin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: STAFF_USER, password: STAFF_PASS },
    });
    assert.equal(staffOnAdmin.status, 403);
    const staffOnAdminBody = JSON.parse(staffOnAdmin.body);
    assert.equal(staffOnAdminBody.code, 'WRONG_PORTAL');
    assert.match(staffOnAdminBody.error, /Staff Portal/i);
    assert.match(staffOnAdminBody.error, /\/staff\/login/);

    const doctorOnAdmin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
    });
    assert.equal(doctorOnAdmin.status, 403);
    const doctorOnAdminBody = JSON.parse(doctorOnAdmin.body);
    assert.equal(doctorOnAdminBody.code, 'WRONG_PORTAL');
    assert.match(doctorOnAdminBody.error, /Doctor Portal/i);
    assert.match(doctorOnAdminBody.error, /\/doctor\/login/);

    const adminOnStaff = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: ADMIN_USER, password: ADMIN_PASS },
    });
    assert.equal(adminOnStaff.status, 403);
    const adminOnStaffBody = JSON.parse(adminOnStaff.body);
    assert.equal(adminOnStaffBody.code, 'WRONG_PORTAL');
    assert.match(adminOnStaffBody.error, /Admin Portal/i);
    assert.match(adminOnStaffBody.error, /\/admin\/login/);

    // 3. Admin login succeeds with HttpOnly cookie and no raw token in JSON
    const adminLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      body: { identifier: ADMIN_USER, password: ADMIN_PASS },
    });
    assert.equal(adminLogin.status, 200);
    assert.equal('token' in JSON.parse(adminLogin.body), false);
    const adminCookie = extractCookiePair(getSetCookies(adminLogin.headers)[0]);

    // 4. Admin isolation: blocked from clinical notes, staff appointments, and payment ledger
    const adminClinicalBlocked = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/doctor/clinical-records',
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminClinicalBlocked.status, 403);
    assert.equal(JSON.parse(adminClinicalBlocked.body).code, 'ROLE_FORBIDDEN');

    const adminAppointmentsBlocked = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments',
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminAppointmentsBlocked.status, 403);

    const adminPaymentsBlocked = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/payments',
      headers: { Cookie: adminCookie },
    });
    assert.equal(adminPaymentsBlocked.status, 403);

    // 5. Admin creates a new staff account (defaults canRefundPayments = false)
    const createManagedStaff = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: adminCookie, Origin: origin },
      body: {
        role: 'staff',
        username: 'desk.assistant',
        email: 'desk.assistant@clinic.invalid',
        displayName: 'Desk Assistant',
        password: 'ManagedStaffPass!2027',
      },
    });
    assert.equal(createManagedStaff.status, 201);
    const managedAccount = JSON.parse(createManagedStaff.body).account;
    assert.equal(managedAccount.role, 'staff');
    assert.equal(managedAccount.permissions.canRefundPayments, false);
    assert.equal(managedAccount.permissions.canRecordPayments, true);

    // 6. Managed staff logs in, cannot access admin routes, records payment, but CANNOT refund
    const managedLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'desk.assistant', password: 'ManagedStaffPass!2027' },
    });
    assert.equal(managedLogin.status, 200);
    const managedCookie = extractCookiePair(getSetCookies(managedLogin.headers)[0]);

    const staffAdminBlocked = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: managedCookie },
    });
    assert.equal(staffAdminBlocked.status, 403);

    const recordPay = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/payments',
      headers: { Cookie: managedCookie, Origin: origin },
      body: {
        appointmentId: 'KDC-P3-001',
        treatmentDescription: 'Consultation',
        totalBill: 500,
        amountPaid: 500,
        paymentMode: 'Cash',
        paymentConfirmed: true,
        idempotencyKey: 'p3-idem-1',
      },
    });
    assert.equal(recordPay.status, 201);
    const paymentId = JSON.parse(recordPay.body).payment.id;

    const refundDenied = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${paymentId}/refund`,
      headers: { Cookie: managedCookie, Origin: origin },
      body: { refundAmount: 200, reason: 'Unapproved staff refund attempt' },
    });
    assert.equal(refundDenied.status, 403);
    assert.equal(JSON.parse(refundDenied.body).code, 'PAYMENT_REFUND_FORBIDDEN');

    // 7. Admin grants canRefundPayments=true -> managed staff can refund
    const grantRefund = await requestRaw({
      port,
      method: 'PATCH',
      reqPath: `/api/portal/admin/accounts/${managedAccount.id}/permissions`,
      headers: { Cookie: adminCookie, Origin: origin },
      body: { canRefundPayments: true },
    });
    assert.equal(grantRefund.status, 200);
    assert.equal(JSON.parse(grantRefund.body).account.permissions.canRefundPayments, true);

    const refundAllowed = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/api/portal/payments/${paymentId}/refund`,
      headers: { Cookie: managedCookie, Origin: origin },
      body: { refundAmount: 200, reason: 'Admin-authorized partial refund' },
    });
    assert.equal(refundAllowed.status, 200);

    // 8. Admin protects env-managed accounts from deactivation, and deactivates managed account
    const envDeactivateBlocked = await requestRaw({
      port,
      method: 'PATCH',
      reqPath: '/api/portal/admin/accounts/acct-env-staff/active',
      headers: { Cookie: adminCookie, Origin: origin },
      body: { active: false },
    });
    assert.equal(envDeactivateBlocked.status, 400);

    const deactivateManaged = await requestRaw({
      port,
      method: 'PATCH',
      reqPath: `/api/portal/admin/accounts/${managedAccount.id}/active`,
      headers: { Cookie: adminCookie, Origin: origin },
      body: { active: false },
    });
    assert.equal(deactivateManaged.status, 200);

    const postDeactivateLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'desk.assistant', password: 'ManagedStaffPass!2027' },
    });
    assert.equal(postDeactivateLogin.status, 401);

    // 9. Status change & clinical note updates create append-only audit rows
    const staffEnvLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: STAFF_USER, password: STAFF_PASS },
    });
    const staffEnvCookie = extractCookiePair(getSetCookies(staffEnvLogin.headers)[0]);

    const completeAppt = await requestRaw({
      port,
      method: 'PATCH',
      reqPath: '/api/portal/staff/appointments/KDC-P3-001',
      headers: { Cookie: staffEnvCookie, Origin: origin },
      body: { status: 'completed' },
    });
    assert.equal(completeAppt.status, 200);

    const docLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/doctor/login',
      body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
    });
    const docCookie = extractCookiePair(getSetCookies(docLogin.headers)[0]);

    const noteV1 = await requestRaw({
      port,
      method: 'PUT',
      reqPath: '/api/portal/doctor/clinical-records/KDC-P3-001',
      headers: { Cookie: docCookie, Origin: origin },
      body: {
        chiefComplaint: 'Initial sensitivity check',
        clinicalNotes: 'Revision 1 clinical note.',
        treatmentPlan: 'Observation',
      },
    });
    assert.equal(noteV1.status, 200);

    const noteV2 = await requestRaw({
      port,
      method: 'PUT',
      reqPath: '/api/portal/doctor/clinical-records/KDC-P3-001',
      headers: { Cookie: docCookie, Origin: origin },
      body: {
        chiefComplaint: 'Updated sensitivity check',
        clinicalNotes: 'Revision 2 clinical note with restoration plan.',
        treatmentPlan: 'Composite filling',
      },
    });
    assert.equal(noteV2.status, 200);

    // Verify Admin audit endpoints show created, permissions_updated, deactivated, and appointment status change
    const accountAuditRes = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/audit/accounts',
      headers: { Cookie: adminCookie },
    });
    assert.equal(accountAuditRes.status, 200);
    const accActions = (JSON.parse(accountAuditRes.body).audit as Array<{ action: string }>).map(
      (a) => a.action,
    );
    assert.ok(accActions.includes('created'));
    assert.ok(accActions.includes('permissions_updated'));
    assert.ok(accActions.includes('deactivated'));

    const apptAuditRes = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/audit/appointments',
      headers: { Cookie: adminCookie },
    });
    assert.equal(apptAuditRes.status, 200);
    assert.equal(JSON.parse(apptAuditRes.body).audit.length, 1);

    // Verify SQLite append-only triggers block UPDATE & DELETE on all three audit tables
    const auditDb = new DatabaseSync(dbPath);
    const clinAuditCount = auditDb
      .prepare(`SELECT COUNT(*) AS c FROM clinical_record_audit_log WHERE appointment_id = 'KDC-P3-001'`)
      .get() as { c: number };
    assert.equal(clinAuditCount.c, 2);

    for (const tbl of ['appointment_audit_log', 'clinical_record_audit_log', 'portal_account_audit_log']) {
      assert.throws(() => {
        auditDb.exec(`UPDATE ${tbl} SET id = 'tampered'`);
      });
      assert.throws(() => {
        auditDb.exec(`DELETE FROM ${tbl}`);
      });
    }
    auditDb.close();
  } finally {
    await stopServer(server);
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});
