import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FAQ_ITEMS, PRIVACY_SECTIONS, TERMS_SECTIONS } from '../src/data/clinicPages.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

async function requestJson(options: {
  port: number;
  method: string;
  reqPath: string;
  body?: unknown;
}): Promise<{ status: number; json: Record<string, unknown> }> {
  const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: options.port,
        path: options.reqPath,
        method: options.method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(payload)),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(text) as Record<string, unknown>;
          } catch {
            json = { raw: text };
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function waitForHealth(port: number, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Server exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await requestJson({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('Timed out waiting for server /healthz');
}

function stopProcess(proc: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    if (proc.exitCode !== null) {
      resolve();
      return;
    }
    proc.once('exit', () => resolve());
    proc.kill('SIGTERM');
    setTimeout(() => {
      if (proc.exitCode === null) proc.kill('SIGKILL');
      resolve();
    }, 3000);
  });
}

test('Stage 9: dual-skin exports match and public guide pages omit treatment fees', () => {
  const darkSource = fs.readFileSync(path.resolve(process.cwd(), 'src/skins/dark/index.ts'), 'utf8');
  const lightSource = fs.readFileSync(path.resolve(process.cwd(), 'src/skins/light/index.ts'), 'utf8');
  for (const pageName of ['ContactPage', 'FaqPage', 'PrivacyPage', 'TermsPage']) {
    assert.ok(darkSource.includes(`${pageName}:`), `darkSkin missing ${pageName}`);
    assert.ok(lightSource.includes(`${pageName}:`), `lightSkin missing ${pageName}`);
  }

  assert.ok(FAQ_ITEMS.length >= 6);
  assert.ok(PRIVACY_SECTIONS.length >= 3);
  assert.ok(TERMS_SECTIONS.length >= 3);

  const combinedText = JSON.stringify({ FAQ_ITEMS, PRIVACY_SECTIONS, TERMS_SECTIONS });
  assert.equal(/[₹]|\bRs\.?\s*\d/i.test(combinedText), false);

  const clinicTsSource = fs.readFileSync(path.resolve(process.cwd(), 'src/data/clinic.ts'), 'utf8');
  assert.equal(clinicTsSource.includes('consultationFee'), false);

  const appSource = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
  for (const pathname of ['/contact', '/faq', '/privacy', '/terms', '/treatments', '/booking']) {
    assert.ok(appSource.includes(`'${pathname}':`), `App.tsx missing ${pathname} route mapping`);
  }

  const darkHeader = fs.readFileSync(path.resolve(process.cwd(), 'src/components/Header.tsx'), 'utf8');
  const lightHeader = fs.readFileSync(
    path.resolve(process.cwd(), 'src/skins/light/components/Header.tsx'),
    'utf8',
  );
  assert.ok(darkHeader.includes('Contact & Directions'));
  assert.ok(lightHeader.includes('Contact & Directions'));
  assert.ok(darkHeader.includes('Patient FAQ'));
  assert.ok(lightHeader.includes('Patient FAQ'));
});

test('Stage 9: POST /api/contact validates input, returns referenceId, and logs zero PII', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-stage9-contact-'));
  const dbPath = path.join(tmpDir, 'bookings.sqlite');
  const port = 43200 + Math.floor(Math.random() * 500);
  const logs: string[] = [];

  const proc = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      BOOKINGS_DB_PATH: dbPath,
      RETENTION_ENABLED: 'false',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));

  try {
    await waitForHealth(port, proc);

    const badPhone = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Synthetic Patient',
        phone: '12345',
        subject: 'Clinic timings',
        message: 'Could you share Sunday timings?',
      },
    });
    assert.equal(badPhone.status, 400);

    const badEmail = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Synthetic Patient',
        phone: '9876543210',
        email: 'not-an-email',
        subject: 'Clinic timings',
        message: 'Could you share Sunday timings?',
      },
    });
    assert.equal(badEmail.status, 400);

    const valid = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Synthetic Inquiry Tester',
        phone: '9876543210',
        email: 'synthetic.tester@example.com',
        subject: 'Directions near Kalyana Mandapam',
        message: 'Checking ground-floor wheelchair access for a morning visit.',
      },
    });
    assert.equal(valid.status, 201);
    assert.equal(valid.json.ok, true);
    assert.equal(valid.json.notified, false);
    assert.match(String(valid.json.referenceId), /^KDC-INQ-[0-9A-F]{6}$/);

    const combinedLogs = logs.join('\n');
    assert.ok(combinedLogs.includes(`[CONTACT INQUIRY] received (${String(valid.json.referenceId)}`));
    assert.equal(combinedLogs.includes('Synthetic Inquiry Tester'), false);
    assert.equal(combinedLogs.includes('9876543210'), false);
    assert.equal(combinedLogs.includes('synthetic.tester@example.com'), false);
    assert.equal(combinedLogs.includes('wheelchair access'), false);
  } finally {
    await stopProcess(proc);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Stage 11.2: POST /api/contact handles Resend 200, HTTP 500, and network failures without leaking PII', async () => {
  let mockMode: 'ok' | 'http500' | 'network_error' = 'ok';
  const capturedSubjects: string[] = [];

  const mockResend = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    req.on('end', () => {
      if (mockMode === 'network_error') {
        req.socket.destroy();
        return;
      }
      if (mockMode === 'http500') {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ message: 'Synthetic provider 500' }));
        return;
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { subject?: string };
        if (body.subject) capturedSubjects.push(body.subject);
      } catch {
        // ignore parse errors
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: 're_mock_contact_001' }));
    });
  });

  await new Promise<void>((resolve) => mockResend.listen(0, '127.0.0.1', resolve));
  const resendAddr = mockResend.address();
  const resendPort = typeof resendAddr === 'object' && resendAddr ? resendAddr.port : 0;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-stage11-2-contact-'));
  const dbPath = path.join(tmpDir, 'bookings.sqlite');
  const port = 43700 + Math.floor(Math.random() * 400);
  const logs: string[] = [];

  const proc = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(port),
      HOST: '127.0.0.1',
      BOOKINGS_DB_PATH: dbPath,
      RETENTION_ENABLED: 'false',
      RESEND_API_KEY: 're_synthetic_stage11_2_test_key',
      RESEND_API_BASE_URL: `http://127.0.0.1:${resendPort}`,
      CLINIC_NOTIFY_EMAIL: 'desk.synthetic@krishnadental.example',
      CLINIC_NOTIFY_FROM_EMAIL: 'appointments@krishnadental.example',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));

  try {
    await waitForHealth(port, proc);

    // A. Successful delivery (HTTP 200 from Resend)
    mockMode = 'ok';
    const okRes = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Mock Success Patient',
        phone: '9876543211',
        email: 'mock.ok@example.com',
        subject: 'Morning visit inquiry',
        message: 'Checking morning slot availability for checkup.',
      },
    });
    assert.equal(okRes.status, 201);
    assert.equal(okRes.json.ok, true);
    assert.equal(okRes.json.notified, true);
    assert.equal(capturedSubjects.length, 1);
    assert.ok(capturedSubjects[0].includes('Morning visit inquiry'));

    // B. Provider failure (HTTP 500 from Resend)
    mockMode = 'http500';
    const failRes = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Mock Fail Patient',
        phone: '9876543212',
        email: 'mock.fail@example.com',
        subject: 'Sunday hours inquiry',
        message: 'Checking Sunday clinic hours before visiting.',
      },
    });
    assert.equal(failRes.status, 201);
    assert.equal(failRes.json.ok, true);
    assert.equal(failRes.json.notified, false);

    // C. Network failure (socket destroyed)
    mockMode = 'network_error';
    const netRes = await requestJson({
      port,
      method: 'POST',
      reqPath: '/api/contact',
      body: {
        name: 'Mock Network Patient',
        phone: '9876543213',
        email: 'mock.net@example.com',
        subject: 'Wheelchair access',
        message: 'Confirming ground floor entry for elderly patient.',
      },
    });
    assert.equal(netRes.status, 201);
    assert.equal(netRes.json.ok, true);
    assert.equal(netRes.json.notified, false);

    // E. Privacy: zero patient PII in server logs across all scenarios
    const combinedLogs = logs.join('\n');
    for (const pii of [
      'Mock Success Patient',
      'Mock Fail Patient',
      'Mock Network Patient',
      '9876543211',
      '9876543212',
      '9876543213',
      'mock.ok@example.com',
      'mock.fail@example.com',
      'mock.net@example.com',
      'Checking morning slot availability',
      'Checking Sunday clinic hours',
      'Confirming ground floor entry',
    ]) {
      assert.equal(combinedLogs.includes(pii), false, `Server logs leaked PII: ${pii}`);
    }
  } finally {
    await stopProcess(proc);
    await new Promise<void>((resolve) => mockResend.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
