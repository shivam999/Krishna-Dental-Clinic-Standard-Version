import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createCentralizedErrorHandler, getSafeLogPath } from '../server/securityLogging.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

test('getSafeLogPath prefers req.route.path and strips query/tokens on fallback paths', () => {
  assert.equal(
    getSafeLogPath({
      baseUrl: '',
      path: '/slip/RealCapabilityToken_ABC123/pdf',
      route: { path: '/slip/:code/pdf' },
    }),
    '/slip/:code/pdf',
  );

  assert.equal(
    getSafeLogPath({
      baseUrl: '/api/desk',
      path: '/api/desk/appointments/kdc-999-secret',
      route: { path: '/appointments/:id' },
    }),
    '/api/desk/appointments/:id',
  );

  assert.equal(
    getSafeLogPath({
      baseUrl: '',
      path: '/slip/FallbackSecretToken_XYZ/cancel',
      route: undefined,
    }),
    '/slip/:code/cancel',
  );

  assert.equal(
    getSafeLogPath({
      baseUrl: '',
      path: '/slip/FallbackSecretToken_XYZ/extra/leak',
      route: undefined,
    }),
    '/slip/:code',
  );

  assert.equal(
    getSafeLogPath({
      baseUrl: '',
      path: '/api/desk/appointments/kdc-unmatched-id-777',
      route: undefined,
    }),
    '/api/desk/appointments/:id',
  );

  assert.equal(
    getSafeLogPath({
      baseUrl: '',
      path: '/api/appointments/slip.pdf?token=SECRET_HMAC_QUERY_999',
      route: undefined,
    }),
    '/api/appointments/slip.pdf',
  );
});

test('Centralized Express error handler redacts slip tokens, appointment IDs & query tokens across matched and pre-route errors', async () => {
  const capturedLogs: string[] = [];
  const app = express();

  // Pre-route throwing middleware simulating errors before route matching (req.route is undefined)
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.headers['x-force-preroute-error'] === '1') {
      next(new Error('Simulated pre-route failure'));
      return;
    }
    next();
  });

  app.use(express.json({ limit: '16kb' }));

  app.get('/slip/:code/pdf', (_req: Request, _res: Response, next: NextFunction) => {
    next(new Error('Simulated PDF rendering failure'));
  });

  app.post('/slip/:code/cancel', (_req: Request, _res: Response, next: NextFunction) => {
    next(new Error('Simulated cancel failure'));
  });

  app.patch('/api/desk/appointments/:id', (_req: Request, _res: Response, next: NextFunction) => {
    next(new Error('Simulated desk update failure'));
  });

  app.get('/api/appointments/slip.pdf', (_req: Request, _res: Response, next: NextFunction) => {
    next(new Error('Simulated token PDF failure'));
  });

  app.use(createCentralizedErrorHandler((msg) => capturedLogs.push(msg)));

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  try {
    // 1 & 2. Error on /slip/:code/pdf -> real token absent, /slip/:code/pdf logged
    const slipPdfToken = 'SECRET_CAPABILITY_PDF_TOKEN_111';
    const r1 = await fetch(`${baseUrl}/slip/${slipPdfToken}/pdf`);
    assert.equal(r1.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] GET /slip/:code/pdf (Error)');

    // 3. Error on /slip/:code/cancel (route matched) -> token absent
    const slipCancelToken = 'SECRET_CAPABILITY_CANCEL_222';
    const r2 = await fetch(`${baseUrl}/slip/${slipCancelToken}/cancel`, { method: 'POST' });
    assert.equal(r2.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] POST /slip/:code/cancel (Error)');

    // 4. Fallback redaction when route metadata is unavailable (pre-route error)
    const unmatchedSlipToken = 'SECRET_UNMATCHED_SLIP_333';
    const r3 = await fetch(`${baseUrl}/slip/${unmatchedSlipToken}/pdf`, {
      headers: { 'x-force-preroute-error': '1' },
    });
    assert.equal(r3.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] GET /slip/:code/pdf (Error)');

    const unmatchedBodyParseToken = 'SECRET_BODY_PARSE_444';
    const r4 = await fetch(`${baseUrl}/slip/${unmatchedBodyParseToken}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad": ',
    });
    assert.equal(r4.status, 400);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] POST /slip/:code/cancel (entity.parse.failed)');

    // 5. Appointment IDs redacted (both matched and pre-route unmatched)
    const secretApptId = 'kdc-1799999999999-secretid';
    const r5 = await fetch(`${baseUrl}/api/desk/appointments/${secretApptId}`, {
      method: 'PATCH',
    });
    assert.equal(r5.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] PATCH /api/desk/appointments/:id (Error)');

    const r6 = await fetch(`${baseUrl}/api/desk/appointments/${secretApptId}`, {
      method: 'PATCH',
      headers: { 'x-force-preroute-error': '1' },
    });
    assert.equal(r6.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] PATCH /api/desk/appointments/:id (Error)');

    // 6. Query-string tokens never logged (matched + unmatched)
    const secretQueryToken = 'HMAC_QUERY_TOKEN_SECRET_888';
    const r7 = await fetch(`${baseUrl}/api/appointments/slip.pdf?token=${secretQueryToken}`);
    assert.equal(r7.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] GET /api/appointments/slip.pdf (Error)');

    const r8 = await fetch(`${baseUrl}/api/appointments/slip.pdf?token=${secretQueryToken}`, {
      headers: { 'x-force-preroute-error': '1' },
    });
    assert.equal(r8.status, 500);
    assert.equal(capturedLogs.at(-1), '[HTTP ERROR] GET /api/appointments/slip.pdf (Error)');

    const allLogs = capturedLogs.join('\n');
    for (const secret of [
      slipPdfToken,
      slipCancelToken,
      unmatchedSlipToken,
      unmatchedBodyParseToken,
      secretApptId,
      secretQueryToken,
      'token=',
    ]) {
      assert.ok(!allLogs.includes(secret), `Logs must never contain ${secret}`);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('Live server.ts redacts unmatched capability paths in logs and closes SQLite cleanly when startup fails', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-sec-log-'));
  const dbPathFail = path.join(tmpDir, 'startup-fail.sqlite');
  const dbPathLive = path.join(tmpDir, 'live-log.sqlite');

  // Test A: Live server.ts startup failure AFTER initBookingsDb() (port conflict EADDRINUSE) closes DB cleanly
  const blocker = net.createServer();
  const busyPort = await new Promise<number>((resolve) => {
    blocker.listen(0, '127.0.0.1', () => {
      const a = blocker.address();
      assert.ok(a && typeof a === 'object');
      resolve(a.port);
    });
  });

  try {
    const failLogs: string[] = [];
    const failExit = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          HOST: '127.0.0.1',
          PORT: String(busyPort),
          BOOKINGS_DB_PATH: dbPathFail,
          PDF_SIGNING_SECRET: 'p'.repeat(48),
          DESK_SESSION_SECRET: 'd'.repeat(48),
          MFA_ENCRYPTION_KEY: 'mfa-sec-log-key-1234567890123456789012',
          PUBLIC_APP_URL: 'https://clinic.example',
          CLINIC_DESK_PASSCODE: 'sec-log-pass',
          RATE_LIMIT_ALLOW_MEMORY: 'true',
          DEPLOYMENT_TOPOLOGY: 'single-instance',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => failLogs.push(d.toString()));
      child.stderr.on('data', (d) => failLogs.push(d.toString()));
      child.on('exit', resolve);
    });

    const joined = failLogs.join('');
    assert.equal(failExit, 1);
    assert.ok(joined.includes('Bookings database initialized'));
    assert.ok(joined.includes('[STARTUP CLEANUP] Database closed after startup failure (walCheckpointed=true, dbClosed=true)'));
    assert.ok(joined.includes('Failed to start server:') && joined.includes('EADDRINUSE'));
    const walPath = `${dbPathFail}-wal`;
    assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => resolve()));
  }

  // Test B: Live server.ts malformed JSON against /slip/:code/cancel never logs real token
  const livePort = 4445;
  const liveLogs: string[] = [];
  const srv = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(livePort),
      BOOKINGS_DB_PATH: dbPathLive,
      PDF_SIGNING_SECRET: 'p'.repeat(48),
      DESK_SESSION_SECRET: 'd'.repeat(48),
      MFA_ENCRYPTION_KEY: 'mfa-sec-log-key-1234567890123456789012',
      PUBLIC_APP_URL: 'https://clinic.example',
      CLINIC_DESK_PASSCODE: 'sec-log-pass',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  srv.stdout.on('data', (d) => liveLogs.push(d.toString()));
  srv.stderr.on('data', (d) => liveLogs.push(d.toString()));

  try {
    for (let i = 0; i < 40; i++) {
      try {
        const hz = await fetch(`http://127.0.0.1:${livePort}/healthz`);
        if (hz.status === 200) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }

    const liveSecretToken = 'LIVE_SECRET_SLIP_CAP_TOKEN_987';
    const badRes = await fetch(`http://127.0.0.1:${livePort}/slip/${liveSecretToken}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"bad": ',
    });
    assert.equal(badRes.status, 400);
    await new Promise((r) => setTimeout(r, 100));

    const joinedLive = liveLogs.join('');
    assert.ok(!joinedLive.includes(liveSecretToken), 'Live logs must never include real slip token');
    assert.ok(joinedLive.includes('[HTTP ERROR] POST /slip/:code/cancel (entity.parse.failed)'));
  } finally {
    srv.kill();
    await new Promise((r) => srv.once('exit', r));
    await new Promise((r) => setTimeout(r, 200));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
});
