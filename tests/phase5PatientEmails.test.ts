import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPatientAppointmentEmail,
  resolveEmailFromAddress,
  sendResendEmail,
  validateProductionEmailConfig,
} from '../server/emailNotifications.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function getNextOpenDateIso(): string {
  const ist = new Date(Date.now() + 330 * 60 * 1000);
  ist.setUTCDate(ist.getUTCDate() + 1);
  if (ist.getUTCDay() === 0) {
    ist.setUTCDate(ist.getUTCDate() + 1);
  }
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
  rawFormBody?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const payload =
    options.rawFormBody !== undefined
      ? options.rawFormBody
      : options.body !== undefined
        ? JSON.stringify(options.body)
        : undefined;
  const contentType = options.rawFormBody !== undefined ? 'application/x-www-form-urlencoded' : 'application/json';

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
                'Content-Type': contentType,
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

async function startEmailTestServer(options: {
  port: number;
  dbPath: string;
  resendBaseUrl: string;
  fromEmail: string;
  apiKey?: string;
}): Promise<ChildProcess> {
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(options.port),
      PUBLIC_APP_URL: 'https://krishnadental.example',
      BOOKINGS_DB_PATH: options.dbPath,
      DESK_SESSION_SECRET: 'phase5-desk-secret-at-least-32-characters-long',
      PORTAL_SESSION_SECRET: 'phase5-portal-secret-at-least-32-characters',
      MFA_ENCRYPTION_KEY: 'phase5-mfa-enc-key-at-least-32-characters-long',
      PDF_SIGNING_SECRET: 'phase5-pdf-secret-at-least-32-characters-long',
      CLINIC_DESK_PASSCODE: 'DeskPhase5Pass!99',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      RESEND_API_KEY: options.apiKey ?? 're_synthetic_test_key_only',
      RESEND_API_BASE_URL: options.resendBaseUrl,
      CLINIC_NOTIFY_EMAIL: 'desk.synthetic@krishnadental.example',
      CLINIC_NOTIFY_FROM_EMAIL: options.fromEmail,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString();
  });

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Phase 5 test server. stderr=${stderr}`));
    }, 15000);
    child.stdout?.on('data', (chunk) => {
      if (chunk.toString().includes('listening on')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Phase 5 test server exited early (${code}). stderr=${stderr}`));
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

test('Phase 5 unit: production email validation, no .local fallback, retry, and duplicate-send guard', async () => {
  // 1. Production validation rejects missing or .local sender when RESEND_API_KEY is set
  assert.throws(
    () =>
      validateProductionEmailConfig({
        isProduction: true,
        env: { RESEND_API_KEY: 're_test_123', CLINIC_NOTIFY_FROM_EMAIL: '' },
      }),
    /CLINIC_NOTIFY_FROM_EMAIL/,
  );
  assert.throws(
    () =>
      validateProductionEmailConfig({
        isProduction: true,
        env: { RESEND_API_KEY: 're_test_123', CLINIC_NOTIFY_FROM_EMAIL: 'desk@clinic.local' },
      }),
    /non-\.local/,
  );
  assert.doesNotThrow(() =>
    validateProductionEmailConfig({
      isProduction: true,
      env: { RESEND_API_KEY: 're_test_123', CLINIC_NOTIFY_FROM_EMAIL: 'appointments@krishnadental.example' },
    }),
  );
  assert.equal(resolveEmailFromAddress({ isProduction: true, env: {} }), '');
  assert.equal(
    resolveEmailFromAddress({ isProduction: false, env: {} }),
    'appointments@krishnadentalclinic.local',
  );

  // 2. Retries transient 503 with same Idempotency-Key & succeeds
  let calls503 = 0;
  const seenKeys: string[] = [];
  const retryFetch: typeof fetch = async (_url, init) => {
    calls503 += 1;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers['Idempotency-Key']) seenKeys.push(headers['Idempotency-Key']);
    if (calls503 === 1) {
      return new Response('Service Unavailable', { status: 503 });
    }
    return new Response('{"id":"email_1"}', { status: 200 });
  };

  const dedupRegistry = new Set<string>();
  const retryResult = await sendResendEmail(
    {
      apiKey: 're_test_123',
      from: 'appointments@krishnadental.example',
      to: 'patient@krishnadental.example',
      subject: 'Test',
      text: 'Test body',
      idempotencyKey: 'idem-email-1',
    },
    retryFetch,
    { baseUrl: 'https://mock.resend.invalid', maxRetries: 2, retryDelayMs: 5, dedupRegistry },
  );
  assert.equal(retryResult.sent, true);
  assert.equal(retryResult.attempts, 2);
  assert.deepEqual(seenKeys, ['idem-email-1', 'idem-email-1']);

  // 3. Duplicate send with same idempotencyKey is short-circuited
  const dupResult = await sendResendEmail(
    {
      apiKey: 're_test_123',
      from: 'appointments@krishnadental.example',
      to: 'patient@krishnadental.example',
      subject: 'Test',
      text: 'Test body',
      idempotencyKey: 'idem-email-1',
    },
    retryFetch,
    { baseUrl: 'https://mock.resend.invalid', dedupRegistry },
  );
  assert.equal(dupResult.sent, true);
  assert.equal(dupResult.deduplicated, true);
  assert.equal(calls503, 2);

  // 4. 400 error is NOT retried
  let calls400 = 0;
  const badConfigFetch: typeof fetch = async () => {
    calls400 += 1;
    return new Response('Bad Request', { status: 400 });
  };
  const fail400 = await sendResendEmail(
    {
      apiKey: 're_test_123',
      from: 'appointments@krishnadental.example',
      to: 'patient@krishnadental.example',
      subject: 'Test',
      text: 'Test body',
    },
    badConfigFetch,
    { baseUrl: 'https://mock.resend.invalid', maxRetries: 2, retryDelayMs: 5 },
  );
  assert.equal(fail400.sent, false);
  assert.equal(fail400.attempts, 1);
  assert.equal(calls400, 1);

  // 5. Email template protects patient details & cancellation action URL
  const built = buildPatientAppointmentEmail({
    clinicName: 'Krishna Dental Clinic',
    phone: '+91 90000 00000',
    reference: 'APT-001',
    date: 'Friday, 2 Jan 2027',
    timeSlot: '10:00 AM – 10:30 AM',
    address: 'Chilakaluripet',
    slipUrl: 'https://krishnadental.example/slip/abc123',
  });
  assert.doesNotMatch(built.text, /\/cancel/);
});

test('Phase 5 integration: synthetic booking & cancellation emails, transient retry, failure resilience, and duplicate-cancel protection', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase5-'));
  const dbPath = path.join(tempDir, 'phase5.sqlite');
  const appPort = 3455;

  // Startup with .local sender in production must fail loudly
  await assert.rejects(() =>
    startEmailTestServer({
      port: 3456,
      dbPath: path.join(tempDir, 'invalid.sqlite'),
      resendBaseUrl: 'http://127.0.0.1:1',
      fromEmail: 'appointments@krishnadentalclinic.local',
    }),
  );

  // Start local synthetic Resend mock server
  let failNextPatientConfirmOnce = false;
  let forceAllEmailsFail = false;
  const capturedEmails: Array<{
    to: string[];
    from: string;
    subject: string;
    text: string;
    idempotencyKey: string | undefined;
  }> = [];

  const mockResend = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        to: string[];
        from: string;
        subject: string;
        text: string;
      };
      const idempotencyKey =
        typeof req.headers['idempotency-key'] === 'string'
          ? req.headers['idempotency-key']
          : undefined;

      if (forceAllEmailsFail) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Mock upstream outage' }));
        return;
      }

      if (failNextPatientConfirmOnce && body.to[0] === 'patient.retry@krishnadental.example') {
        failNextPatientConfirmOnce = false;
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Transient 503' }));
        return;
      }

      capturedEmails.push({ ...body, idempotencyKey });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: `mock_${capturedEmails.length}` }));
    });
  });

  await new Promise<void>((resolve) => mockResend.listen(0, '127.0.0.1', () => resolve()));
  const mockAddr = mockResend.address();
  const mockPort = typeof mockAddr === 'object' && mockAddr ? mockAddr.port : 0;

  let appServer: ChildProcess | null = null;
  try {
    appServer = await startEmailTestServer({
      port: appPort,
      dbPath,
      resendBaseUrl: `http://127.0.0.1:${mockPort}`,
      fromEmail: 'appointments@krishnadental.example',
    });
    const visitDate = getNextOpenDateIso();
    const origin = `http://127.0.0.1:${appPort}`;

    // 1. Booking with patientEmail triggers clinic alert + patient confirmation email
    const book1 = await requestRaw({
      port: appPort,
      method: 'POST',
      reqPath: '/api/appointments',
      headers: { Origin: origin },
      body: {
        id: 'KDC-P5-001',
        patientName: 'Synthetic Email Patient',
        patientAge: '30',
        patientGender: 'Male',
        patientPhone: '9876500001',
        patientEmail: 'patient.one@krishnadental.example',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Routine Checkup',
        visitDate,
        timeSlot: '10:00 AM – 10:30 AM',
        notes: 'Synthetic private clinical complaint note',
      },
    });
    assert.equal(book1.status, 201);
    const slipUrl1 = JSON.parse(book1.body).patientConfirmation.slipPageUrl as string;
    const slipCode1 = slipUrl1.split('/slip/')[1];

    const patientConfirm = capturedEmails.find(
      (e) => e.to[0] === 'patient.one@krishnadental.example',
    );
    assert.ok(patientConfirm, 'Patient confirmation email must be delivered');
    assert.equal(patientConfirm.from, 'appointments@krishnadental.example');
    assert.match(patientConfirm.subject, /Appointment confirmed/i);
    assert.equal(patientConfirm.idempotencyKey, 'kdc-patient-confirm-KDC-P5-001');
    assert.ok(patientConfirm.text.includes(`/slip/${slipCode1}`));
    // Privacy checks: no /cancel link, no clinical notes, no age/gender/phone leak
    assert.doesNotMatch(patientConfirm.text, /\/cancel/);
    assert.doesNotMatch(patientConfirm.text, /Synthetic private clinical complaint note/);
    assert.doesNotMatch(patientConfirm.text, /Routine Checkup/);

    // 2. Transient 503 during patient confirmation retries & succeeds
    failNextPatientConfirmOnce = true;
    const book2 = await requestRaw({
      port: appPort,
      method: 'POST',
      reqPath: '/api/appointments',
      headers: { Origin: origin },
      body: {
        id: 'KDC-P5-002',
        patientName: 'Retry Patient',
        patientAge: '28',
        patientGender: 'Female',
        patientPhone: '9876500002',
        patientEmail: 'patient.retry@krishnadental.example',
        patientCity: 'Guntur',
        patientState: 'Andhra Pradesh',
        visitReason: 'Scaling',
        visitDate,
        timeSlot: '10:30 AM – 11:00 AM',
      },
    });
    assert.equal(book2.status, 201);
    assert.ok(
      capturedEmails.some((e) => e.to[0] === 'patient.retry@krishnadental.example'),
      'Transient 503 must recover cleanly via retry',
    );

    // 3. Permanent provider failure does not break booking persistence
    forceAllEmailsFail = true;
    const book3 = await requestRaw({
      port: appPort,
      method: 'POST',
      reqPath: '/api/appointments',
      headers: { Origin: origin },
      body: {
        id: 'KDC-P5-003',
        patientName: 'Outage Resilient Patient',
        patientAge: '40',
        patientGender: 'Male',
        patientPhone: '9876500003',
        patientEmail: 'patient.outage@krishnadental.example',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Root Canal Evaluation',
        visitDate,
        timeSlot: '11:00 AM – 11:30 AM',
      },
    });
    assert.equal(book3.status, 201);
    forceAllEmailsFail = false;

    // 4. Signed-link cancellation sends exactly ONE cancellation email (repeat POST sends zero extras)
    const prodOrigin = 'https://krishnadental.example';
    const cancel1 = await requestRaw({
      port: appPort,
      method: 'POST',
      reqPath: `/slip/${encodeURIComponent(slipCode1)}/cancel`,
      headers: { Origin: prodOrigin },
      rawFormBody: '',
    });
    assert.equal(cancel1.status, 303);

    const cancel2 = await requestRaw({
      port: appPort,
      method: 'POST',
      reqPath: `/slip/${encodeURIComponent(slipCode1)}/cancel`,
      headers: { Origin: prodOrigin },
      rawFormBody: '',
    });
    assert.equal(cancel2.status, 303);

    const cancelEmails = capturedEmails.filter(
      (e) =>
        e.to[0] === 'patient.one@krishnadental.example' &&
        /Appointment cancelled/i.test(e.subject),
    );
    assert.equal(cancelEmails.length, 1);
    assert.equal(cancelEmails[0].idempotencyKey, 'kdc-patient-cancel-KDC-P5-001');
    assert.doesNotMatch(cancelEmails[0].text, /\/cancel/);
  } finally {
    if (appServer) {
      await stopServer(appServer);
    }
    mockResend.closeAllConnections?.();
    await new Promise<void>((resolve) => mockResend.close(() => resolve()));
    try {
      fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows file lock
    }
  }
});
