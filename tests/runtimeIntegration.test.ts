import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import {
  DatabaseTransactionError,
  initializeDatabaseRuntime,
} from '../server/db/index.ts';

const TEST_DESK_PASSCODE = 'stage5b-desk-pass-2026';
const TEST_DESK_SECRET = 'd'.repeat(48);
const TEST_PDF_SECRET = 'p'.repeat(48);
const TEST_PORTAL_SECRET = 'k'.repeat(48);

const STAFF_USER = 'stage5b.staff';
const STAFF_EMAIL = 'stage5b.staff@krishnadental.local';
const STAFF_PASS = 'Stage5bStaff#2026';

const DOCTOR_USER = 'stage5b.doctor';
const DOCTOR_EMAIL = 'stage5b.doctor@krishnadental.local';
const DOCTOR_PASS = 'Stage5bDoctor#2026';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function getSessionTokenFromCookie(headers: http.IncomingHttpHeaders, cookieName: string): string {
  const setCookie = headers['set-cookie'];
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = values.find((value) => value.startsWith(`${cookieName}=`));
  assert.ok(cookie, `Expected ${cookieName} session cookie`);
  const encodedValue = cookie.split(';', 1)[0].slice(cookieName.length + 1);
  return decodeURIComponent(encodedValue);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Could not resolve ephemeral port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
  rawBody?: string;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; buffer: Buffer }> {
  return new Promise((resolve, reject) => {
    const payload =
      options.rawBody !== undefined
        ? options.rawBody
        : options.body !== undefined
          ? JSON.stringify(options.body)
          : undefined;
    const reqHeaders: Record<string, string> = { ...(options.headers || {}) };
    if (payload !== undefined) {
      if (!reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }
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
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: buffer.toString('utf8'),
            buffer,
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

async function waitForServerHealth(
  port: number,
  child: ChildProcess,
  logsRef: string[],
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Server exited prematurely with code ${child.exitCode}. Logs:\n${logsRef.join('')}`,
      );
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) {
        return;
      }
    } catch {
      // Server still binding
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for /healthz on port ${port}. Logs:\n${logsRef.join('')}`);
}

async function runFailingServerStart(
  envOverrides: Record<string, string | undefined>,
): Promise<{ exitCode: number | null; logs: string }> {
  const port = await getFreePort();
  const logs: string[] = [];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_APP_URL: 'https://clinic.example',
    CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
    DESK_SESSION_SECRET: TEST_DESK_SECRET,
    PDF_SIGNING_SECRET: TEST_PDF_SECRET,
    PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
    MFA_ENCRYPTION_KEY: 'runtime-integ-mfa-key-1234567890123456',
    STAFF_PORTAL_USERNAME: STAFF_USER,
    STAFF_PORTAL_EMAIL: STAFF_EMAIL,
    STAFF_PORTAL_PASSWORD: STAFF_PASS,
    DOCTOR_PORTAL_USERNAME: DOCTOR_USER,
    DOCTOR_PORTAL_EMAIL: DOCTOR_EMAIL,
    DOCTOR_PORTAL_PASSWORD: DOCTOR_PASS,
    RATE_LIMIT_ALLOW_MEMORY: 'true',
    DEPLOYMENT_TOPOLOGY: 'single-instance',
    ...envOverrides,
  };

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Server unexpectedly stayed alive instead of failing startup. Logs:\n${logs.join('')}`));
    }, 15_000);
    child.stdout.on('data', (d) => logs.push(d.toString()));
    child.stderr.on('data', (d) => logs.push(d.toString()));
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });

  return { exitCode, logs: logs.join('') };
}

function randomTestMobile(): string {
  return `9${crypto.randomInt(100_000_000, 999_999_999)}`;
}

function getCandidateFutureDates(): string[] {
  const dates: string[] = [];
  for (let offset = 2; offset <= 25; offset++) {
    const dt = new Date(Date.now() + (330 + offset * 24 * 60) * 60 * 1000);
    if (dt.getUTCDay() === 0) continue; // Skip Sunday for standard weekday slot matrix
    const y = dt.getUTCFullYear();
    const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const d = String(dt.getUTCDate()).padStart(2, '0');
    dates.push(`${y}-${m}-${d}`);
  }
  return dates;
}

const WEEKDAY_TEST_SLOTS: Array<{ label: string; startMinutes: number }> = [
  { label: '9:30 AM – 10:00 AM', startMinutes: 570 },
  { label: '10:00 AM – 10:30 AM', startMinutes: 600 },
  { label: '10:30 AM – 11:00 AM', startMinutes: 630 },
  { label: '11:00 AM – 11:30 AM', startMinutes: 660 },
  { label: '11:30 AM – 12:00 PM', startMinutes: 690 },
  { label: '12:00 PM – 12:30 PM', startMinutes: 720 },
  { label: '2:00 PM – 2:30 PM', startMinutes: 840 },
  { label: '2:30 PM – 3:00 PM', startMinutes: 870 },
  { label: '3:00 PM – 3:30 PM', startMinutes: 900 },
  { label: '3:30 PM – 4:00 PM', startMinutes: 930 },
  { label: '4:00 PM – 4:30 PM', startMinutes: 960 },
  { label: '4:30 PM – 5:00 PM', startMinutes: 990 },
];

test('Stage 5B SQLite runtime enforces transaction propagation, rollback, nested tx rejection, and clean close', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s5b-tx-'));
  const dbPath = path.join(tmpDir, 'tx-check.sqlite');

  const { runtime, summary } = await initializeDatabaseRuntime({
    env: {
      NODE_ENV: 'test',
      BOOKINGS_DB_PATH: dbPath,
      BOOKING_RETENTION_DAYS: '90',
    },
  });
  assert.equal(summary.provider, 'sqlite');

  try {
    // Nested top-level transactions must reject cleanly
    await assert.rejects(
      () =>
        runtime.withTransaction(async () => {
          await runtime.withTransaction(async () => 'nested');
        }),
      (err) => err instanceof DatabaseTransactionError,
    );

    // Explicit rollback reverts both booking + IP counter cleanly
    const rollbackDate = getCandidateFutureDates()[0];
    await assert.rejects(
      () =>
        runtime.withTransaction(async (tx) => {
          await tx.bookings.createAppointmentWithQuotas({
            appointment: {
              id: 'kdc-s5b-rb-1',
              patientName: 'Rollback Check',
              patientPhone: '9876543210',
              visitReason: 'Checkup',
              visitDate: rollbackDate,
              timeSlot: '9:30 AM – 10:00 AM',
              slotStartMinutes: 570,
              notes: '',
              slipTtlMs: 86_400_000,
            },
            clientIp: '198.51.100.41',
            istToday: rollbackDate,
            istMinutesNow: 480,
            maxDailyPerIp: 3,
            maxActivePerPhone: 3,
          });
          throw new Error('Abort Stage 5B tx');
        }),
      /Abort Stage 5B tx/,
    );

    assert.equal(await runtime.bookings.getAppointmentById('kdc-s5b-rb-1'), null);
    assert.equal(
      await runtime.bookings.getDailyIpBookingCount('198.51.100.41', rollbackDate),
      0,
    );
  } finally {
    const closeRes = await runtime.close();
    assert.equal(closeRes.closed, true);
    assert.equal(closeRes.checkpointed, true);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup race on Windows
    }
  }
});

test('server.ts defaults DATABASE_PROVIDER to sqlite, accepts sqlite explicitly, and rejects invalid/incomplete configs without fallback', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s5b-srv-sql-'));
  const sqliteDefaultPath = path.join(tmpDir, 'default.sqlite');
  const sqliteExplicitPath = path.join(tmpDir, 'explicit.sqlite');

  try {
    // 1. Invalid DATABASE_PROVIDER fails before binding and never falls back to SQLite
    const badProvider = await runFailingServerStart({
      DATABASE_PROVIDER: 'mysql',
      BOOKINGS_DB_PATH: path.join(tmpDir, 'never-created-1.sqlite'),
    });
    assert.equal(badProvider.exitCode, 1);
    assert.match(badProvider.logs, /Unsupported DATABASE_PROVIDER/);
    assert.ok(!badProvider.logs.includes('Bookings database initialized'));
    assert.equal(fs.existsSync(path.join(tmpDir, 'never-created-1.sqlite')), false);

    // 2. DATABASE_PROVIDER=postgres without SUPABASE_DB_CA_CERT / SUPABASE_DB_CA_PATH fails loudly without falling back to SQLite
    const missingCa = await runFailingServerStart({
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: 'postgresql://kdc_app:supersecret@127.0.0.1:55433/kdc_test',
      SUPABASE_DB_CA_CERT: '',
      SUPABASE_DB_CA_PATH: '',
      BOOKINGS_DB_PATH: path.join(tmpDir, 'never-created-2.sqlite'),
    });
    assert.equal(missingCa.exitCode, 1);
    assert.match(missingCa.logs, /SUPABASE_DB_CA_CERT/);
    assert.ok(!missingCa.logs.includes('supersecret'), 'Logs must never leak DB password');
    assert.ok(!missingCa.logs.includes('Bookings database initialized'));
    assert.equal(fs.existsSync(path.join(tmpDir, 'never-created-2.sqlite')), false);

    // 3. DATABASE_PROVIDER unset & explicit "sqlite" both boot SQLite and shut down gracefully
    for (const [label, providerEnv, dbPath] of [
      ['unset', undefined, sqliteDefaultPath],
      ['sqlite', 'sqlite', sqliteExplicitPath],
    ] as const) {
      const port = await getFreePort();
      const logs: string[] = [];
      const childEnv: NodeJS.ProcessEnv = {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(port),
        PUBLIC_APP_URL: 'https://clinic.example',
        BOOKINGS_DB_PATH: dbPath,
        CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
        DESK_SESSION_SECRET: TEST_DESK_SECRET,
        PDF_SIGNING_SECRET: TEST_PDF_SECRET,
        PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
        MFA_ENCRYPTION_KEY: 'runtime-integ-mfa-key-1234567890123456',
        RATE_LIMIT_ALLOW_MEMORY: 'true',
        DEPLOYMENT_TOPOLOGY: 'single-instance',
      };
      if (providerEnv === undefined) {
        delete childEnv.DATABASE_PROVIDER;
      } else {
        childEnv.DATABASE_PROVIDER = providerEnv;
      }

      const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => logs.push(d.toString()));
      child.stderr.on('data', (d) => logs.push(d.toString()));

      try {
        await waitForServerHealth(port, child, logs);
        const hz = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
        assert.equal(hz.status, 200);
        assert.deepEqual(JSON.parse(hz.body), { ok: true });
      } finally {
        const exitInfo = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
          (resolve) => {
            child.once('exit', (code, signal) => resolve({ code, signal }));
            child.kill('SIGTERM');
          },
        );
        const output = logs.join('');
        assert.ok(output.includes('Bookings database initialized'));
        if (process.platform !== 'win32') {
          assert.equal(
            exitInfo.code,
            0,
            `Expected clean SIGTERM exit for provider=${label}. Logs:\n${output}`,
          );
          assert.ok(
            output.includes('[SHUTDOWN] Complete (forced=false, walCheckpointed=true, dbClosed=true)'),
          );
        } else {
          assert.ok(
            exitInfo.code === 0 || exitInfo.signal === 'SIGTERM',
            `Expected clean termination for provider=${label}. Got code=${exitInfo.code} signal=${exitInfo.signal}`,
          );
        }
      }
    }

    // 4. Deterministic graceful SIGTERM signal test on Windows & POSIX via process.emit('SIGTERM')
    const sigSqlitePath = path.join(tmpDir, 'sigterm-sqlite.sqlite');
    const sigPort = await getFreePort();
    const sigLogs: string[] = [];
    const sigScript = `
      import { startServer } from './server.ts';
      await startServer();
      const res = await fetch('http://127.0.0.1:${sigPort}/healthz');
      if (res.status !== 200) throw new Error('Expected 200 from /healthz');
      process.emit('SIGTERM');
    `;
    const sigExit = await new Promise<number | null>((resolve) => {
      const child = spawn(
        process.execPath,
        [getTsxCliPath(), '--input-type=module', '-e', sigScript],
        {
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(sigPort),
            PUBLIC_APP_URL: 'https://clinic.example',
            BOOKINGS_DB_PATH: sigSqlitePath,
            CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
            DESK_SESSION_SECRET: TEST_DESK_SECRET,
            PDF_SIGNING_SECRET: TEST_PDF_SECRET,
            PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
            MFA_ENCRYPTION_KEY: 'runtime-integ-mfa-key-1234567890123456',
            RATE_LIMIT_ALLOW_MEMORY: 'true',
            DEPLOYMENT_TOPOLOGY: 'single-instance',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      child.stdout.on('data', (d) => sigLogs.push(d.toString()));
      child.stderr.on('data', (d) => sigLogs.push(d.toString()));
      child.once('exit', resolve);
    });
    const sigOut = sigLogs.join('');
    assert.equal(sigExit, 0, `Expected graceful SIGTERM exit 0. Logs:\n${sigOut}`);
    assert.ok(sigOut.includes('[SHUTDOWN] Received SIGTERM. Draining active HTTP requests...'));
    assert.ok(sigOut.includes('[SHUTDOWN] Complete (forced=false, walCheckpointed=true, dbClosed=true)'));
    const walPath = `${sigSqlitePath}-wal`;
    assert.equal(fs.existsSync(walPath) ? fs.statSync(walPath).size : 0, 0);
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore Windows cleanup race
    }
  }
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  'Live PostgreSQL Stage 5B: server.ts rejects untrusted TLS CA cert loudly without fallback',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const parsed = new URL(liveTestDbUrl!);
    const secretPassword = decodeURIComponent(parsed.password);
    const wrongRootCa = tls.rootCertificates[0];

    const res = await runFailingServerStart({
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: liveTestDbUrl,
      SUPABASE_DB_CA_CERT: wrongRootCa,
      PG_CONNECT_RETRY_DELAY_MS: '50',
    });

    assert.equal(res.exitCode, 1);
    assert.ok(!res.logs.includes('Bookings database initialized'));
    assert.ok(!res.logs.includes('PostgreSQL database runtime initialized'));
    if (secretPassword) {
      assert.ok(!res.logs.includes(secretPassword), 'Password must never appear in TLS failure logs');
    }
    assert.ok(!res.logs.includes('BEGIN CERTIFICATE'), 'CA PEM must never appear in logs');
  },
);

test(
  'Live PostgreSQL Stage 5B: full server.ts HTTP E2E across bookings, concurrency, quotas, desk, portals, payments, clinical notes, and SIGTERM shutdown',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const port = await getFreePort();
    const logs: string[] = [];
    const clientIp = `198.51.100.${crypto.randomInt(10, 240)}`;
    const parsed = new URL(liveTestDbUrl!);
    const dbPassword = decodeURIComponent(parsed.password);
    const tmpUnusedSqlite = path.join(os.tmpdir(), `kdc-unused-${Date.now()}.sqlite`);

    const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        HOST: '127.0.0.1',
        PORT: String(port),
        TRUST_PROXY: 'loopback',
        PUBLIC_APP_URL: 'https://clinic.example',
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveTestDbUrl,
        BOOKINGS_DB_PATH: tmpUnusedSqlite,
        CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
        DESK_SESSION_SECRET: TEST_DESK_SECRET,
        PDF_SIGNING_SECRET: TEST_PDF_SECRET,
        PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
        MFA_ENCRYPTION_KEY: 'runtime-integ-mfa-key-1234567890123456',
        STAFF_PORTAL_USERNAME: STAFF_USER,
        STAFF_PORTAL_EMAIL: STAFF_EMAIL,
        STAFF_PORTAL_PASSWORD: STAFF_PASS,
        DOCTOR_PORTAL_USERNAME: DOCTOR_USER,
        DOCTOR_PORTAL_EMAIL: DOCTOR_EMAIL,
        DOCTOR_PORTAL_PASSWORD: DOCTOR_PASS,
        RATE_LIMIT_ALLOW_MEMORY: 'true',
        DEPLOYMENT_TOPOLOGY: 'single-instance',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => logs.push(d.toString()));
    child.stderr.on('data', (d) => logs.push(d.toString()));

    const cleanupIds: string[] = [];
    let deskToken = '';

    try {
      await waitForServerHealth(port, child, logs, 25_000);
      assert.equal(fs.existsSync(tmpUnusedSqlite), false, 'SQLite file must not be created in postgres mode');

      const hz = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      assert.equal(hz.status, 200);
      assert.deepEqual(JSON.parse(hz.body), { ok: true });

      // Pick a candidate date that has at least 4 free slots
      let chosenDate = '';
      let freeSlots: Array<{ label: string; startMinutes: number }> = [];
      for (const candidate of getCandidateFutureDates()) {
        const availRes = await requestRaw({
          port,
          method: 'GET',
          reqPath: `/api/appointments/availability?date=${candidate}`,
        });
        assert.equal(availRes.status, 200);
        const parsedAvail = JSON.parse(availRes.body) as { bookedSlotMinutes: number[] };
        const open = WEEKDAY_TEST_SLOTS.filter(
          (s) => !parsedAvail.bookedSlotMinutes.includes(s.startMinutes),
        );
        if (open.length >= 4) {
          chosenDate = candidate;
          freeSlots = open;
          break;
        }
      }
      assert.ok(chosenDate && freeSlots.length >= 4, 'Expected at least 4 open test slots on a future weekday');

      const [slotRace, slotTwo, slotThree, slotFour] = freeSlots;
      const runTag = `${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
      const raceIdA = `kdc-s5b-race-a-${runTag}`;
      const raceIdB = `kdc-s5b-race-b-${runTag}`;

      // 1. Concurrent slot collision via HTTP -> strictly 1 created (201) + 1 conflict (409 SLOT_CONFLICT)
      const [raceResA, raceResB] = await Promise.all([
        requestRaw({
          port,
          method: 'POST',
          reqPath: '/api/appointments',
          headers: { 'X-Forwarded-For': `198.51.100.${crypto.randomInt(10, 240)}` },
          body: {
            id: raceIdA,
            patientName: 'PG Concurrent Patient A',
            patientPhone: randomTestMobile(),
            visitReason: 'Dental Checkup',
            visitDate: chosenDate,
            timeSlot: slotRace.label,
            notes: 'Concurrent test A',
          },
        }),
        requestRaw({
          port,
          method: 'POST',
          reqPath: '/api/appointments',
          headers: { 'X-Forwarded-For': `198.51.100.${crypto.randomInt(10, 240)}` },
          body: {
            id: raceIdB,
            patientName: 'PG Concurrent Patient B',
            patientPhone: randomTestMobile(),
            visitReason: 'Dental Checkup',
            visitDate: chosenDate,
            timeSlot: slotRace.label,
            notes: 'Concurrent test B',
          },
        }),
      ]);
      const statuses = [raceResA.status, raceResB.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);
      const winnerRes = raceResA.status === 201 ? raceResA : raceResB;
      const loserRes = raceResA.status === 409 ? raceResA : raceResB;
      assert.equal(JSON.parse(loserRes.body).code, 'SLOT_CONFLICT');
      const winnerPayload = JSON.parse(winnerRes.body) as {
        booking: { id: string };
        patientConfirmation: { slipPageUrl: string };
      };
      const paidApptId = winnerPayload.booking.id;
      const winnerSlipCode = winnerPayload.patientConfirmation.slipPageUrl.split('/slip/')[1];
      assert.ok(winnerSlipCode);

      // Verify slip HTML + PDF download over Postgres
      const slipHtmlRes = await requestRaw({ port, method: 'GET', reqPath: `/slip/${winnerSlipCode}` });
      assert.equal(slipHtmlRes.status, 200);
      assert.ok(slipHtmlRes.body.includes('PG Concurrent Patient'));

      const slipPdfRes = await requestRaw({ port, method: 'GET', reqPath: `/slip/${winnerSlipCode}/pdf` });
      assert.equal(slipPdfRes.status, 200);
      assert.equal(slipPdfRes.headers['content-type'], 'application/pdf');
      assert.ok(slipPdfRes.buffer.subarray(0, 5).toString('ascii') === '%PDF-');

      // 2. IP daily quota enforcement over Postgres (`MAX_DAILY_BOOKINGS_PER_IP = 3`)
      const quotaSlips: string[] = [];
      for (const [idx, s] of [slotTwo, slotThree, slotFour].entries()) {
        const qId = `kdc-s5b-quota-${idx}-${runTag}`;
        const qRes = await requestRaw({
          port,
          method: 'POST',
          reqPath: '/api/appointments',
          headers: { 'X-Forwarded-For': clientIp },
          body: {
            id: qId,
            patientName: `Quota Patient ${idx}`,
            patientPhone: randomTestMobile(),
            visitReason: 'Tooth Cleaning',
            visitDate: chosenDate,
            timeSlot: s.label,
          },
        });
        assert.equal(qRes.status, 201, `Unexpected quota booking status: ${qRes.body}`);
        cleanupIds.push(qId);
        const body = JSON.parse(qRes.body) as { patientConfirmation: { slipPageUrl: string } };
        quotaSlips.push(body.patientConfirmation.slipPageUrl.split('/slip/')[1]);
      }

      const fourthRes = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/appointments',
        headers: { 'X-Forwarded-For': clientIp },
        body: {
          patientName: 'Quota Overflow',
          patientPhone: randomTestMobile(),
          visitReason: 'Tooth Cleaning',
          visitDate: chosenDate,
          timeSlot: '5:00 PM – 5:30 PM',
        },
      });
      assert.equal(fourthRes.status, 429);
      assert.equal(JSON.parse(fourthRes.body).code, 'IP_DAILY_LIMIT');

      // Patient self-cancel via slip frees the slot cleanly
      const cancelPostRes = await requestRaw({
        port,
        method: 'POST',
        reqPath: `/slip/${quotaSlips[0]}/cancel`,
        headers: { Origin: 'https://clinic.example' },
      });
      assert.equal(cancelPostRes.status, 303);

      // 3. Clinic Desk auth + appointment management over Postgres
      const deskStatus = await requestRaw({ port, method: 'GET', reqPath: '/api/desk/auth-status' });
      assert.equal(deskStatus.status, 200);
      assert.equal(JSON.parse(deskStatus.body).mode, 'env');

      const deskLogin = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/desk/login',
        body: { passcode: TEST_DESK_PASSCODE },
      });
      assert.equal(deskLogin.status, 200);
      assert.equal('token' in JSON.parse(deskLogin.body), false);
      deskToken = getSessionTokenFromCookie(deskLogin.headers, 'kdc_desk_session');

      const deskPatch = await requestRaw({
        port,
        method: 'PATCH',
        reqPath: `/api/desk/appointments/${paidApptId}`,
        headers: { Authorization: `Bearer ${deskToken}` },
        body: { status: 'completed' },
      });
      assert.equal(deskPatch.status, 200);
      assert.equal(JSON.parse(deskPatch.body).appointment.status, 'completed');

      // 4. Staff & Doctor Portal workflows, RBAC & Payment Ledger over Postgres
      const portalStatus = await requestRaw({ port, method: 'GET', reqPath: '/api/portal/auth-status' });
      assert.equal(portalStatus.status, 200);
      const parsedPortalStatus = JSON.parse(portalStatus.body);
      assert.equal(parsedPortalStatus.staffMode, 'configured');
      assert.equal(parsedPortalStatus.doctorMode, 'configured');

      // Wrong-portal enforcement
      const wrongPortal = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/staff/login',
        body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
      });
      assert.equal(wrongPortal.status, 403);
      assert.equal(JSON.parse(wrongPortal.body).code, 'WRONG_PORTAL');

      // Staff login & payment workflow
      const staffLogin = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/staff/login',
        body: { identifier: STAFF_USER, password: STAFF_PASS },
      });
      assert.equal(staffLogin.status, 200);
      assert.equal('token' in JSON.parse(staffLogin.body), false);
      const staffToken = getSessionTokenFromCookie(staffLogin.headers, 'kdc_portal_session');

      const idemKey = `s5b-idem-${runTag}`;
      const shortRef = crypto.randomBytes(4).toString('hex').toUpperCase();
      const payCreate = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/payments',
        headers: { Authorization: `Bearer ${staffToken}` },
        body: {
          appointmentId: paidApptId,
          treatmentDescription: 'Root Canal Stage 1',
          totalBill: 2500,
          amountPaid: 1500,
          paymentMode: 'UPI',
          transactionRef: `UTR-${shortRef}`,
          paymentConfirmed: true,
          idempotencyKey: idemKey,
        },
      });
      assert.equal(payCreate.status, 201, `Unexpected /api/portal/payments status: ${payCreate.body}`);
      const createdPay = JSON.parse(payCreate.body) as {
        payment: { id: string; receiptNumber: string; outstandingBalance: number; paymentStatus: string };
      };
      assert.equal(createdPay.payment.outstandingBalance, 1000);
      assert.equal(createdPay.payment.paymentStatus, 'Partially Paid');

      // Idempotency duplicate guard
      const payDup = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/payments',
        headers: { Authorization: `Bearer ${staffToken}` },
        body: {
          appointmentId: paidApptId,
          treatmentDescription: 'Root Canal Stage 1',
          totalBill: 2500,
          amountPaid: 1500,
          paymentMode: 'UPI',
          transactionRef: `UTR-${shortRef}`,
          paymentConfirmed: true,
          idempotencyKey: idemKey,
        },
      });
      assert.equal(payDup.status, 409);
      assert.equal(JSON.parse(payDup.body).code, 'DUPLICATE_PAYMENT');

      // Linked-payment appointment DELETE soft-cancels the appointment while preserving the payment record
      const deleteProtected = await requestRaw({
        port,
        method: 'DELETE',
        reqPath: `/api/desk/appointments/${paidApptId}`,
        headers: { Authorization: `Bearer ${deskToken}` },
      });
      assert.equal(deleteProtected.status, 200);
      assert.equal(JSON.parse(deleteProtected.body).cancelled, true);

      // Correction + Refund + Immutable Audit Trail + Delete Block
      const payCorrect = await requestRaw({
        port,
        method: 'PATCH',
        reqPath: `/api/portal/payments/${createdPay.payment.id}`,
        headers: { Authorization: `Bearer ${staffToken}` },
        body: {
          paymentMode: 'Card',
          transactionRef: `POS-${shortRef}`,
          reason: 'Settled via clinic POS terminal',
        },
      });
      assert.equal(payCorrect.status, 200);
      assert.equal(JSON.parse(payCorrect.body).payment.paymentMode, 'Card');

      // Staff refunds are denied by default (403) until explicitly granted
      const payRefundDenied = await requestRaw({
        port,
        method: 'POST',
        reqPath: `/api/portal/payments/${createdPay.payment.id}/refund`,
        headers: { Authorization: `Bearer ${staffToken}` },
        body: { refundAmount: 500, reason: 'Default staff refund must be denied' },
      });
      assert.equal(payRefundDenied.status, 403);
      assert.equal(JSON.parse(payRefundDenied.body).code, 'PAYMENT_REFUND_FORBIDDEN');

      const { createDatabaseRuntime } = await import('../server/db/index.ts');
      const permRuntime = createDatabaseRuntime({
        env: { ...process.env, DATABASE_PROVIDER: 'postgres', DATABASE_URL: liveTestDbUrl },
      });
      try {
        await permRuntime.init();
        await permRuntime.portals.updatePortalAccountPermissions('acct-env-staff', {
          canRefundPayments: true,
        });
      } finally {
        await permRuntime.close(2000);
      }

      const payRefund = await requestRaw({
        port,
        method: 'POST',
        reqPath: `/api/portal/payments/${createdPay.payment.id}/refund`,
        headers: { Authorization: `Bearer ${staffToken}` },
        body: { refundAmount: 500, reason: 'Treatment plan adjusted' },
      });
      assert.equal(payRefund.status, 200);
      assert.equal(JSON.parse(payRefund.body).payment.refundedAmount, 500);

      const auditRes = await requestRaw({
        port,
        method: 'GET',
        reqPath: `/api/portal/payments/${createdPay.payment.id}/audit`,
        headers: { Authorization: `Bearer ${staffToken}` },
      });
      assert.equal(auditRes.status, 200);
      const auditActions = new Set(
        (JSON.parse(auditRes.body).audit as Array<{ action: string }>).map((e) => e.action),
      );
      assert.deepEqual(auditActions, new Set(['created', 'corrected', 'refunded']));

      const deletePaymentBlocked = await requestRaw({
        port,
        method: 'DELETE',
        reqPath: `/api/portal/payments/${createdPay.payment.id}`,
        headers: { Authorization: `Bearer ${staffToken}` },
      });
      assert.equal(deletePaymentBlocked.status, 403);
      assert.equal(JSON.parse(deletePaymentBlocked.body).code, 'PAYMENT_DELETE_FORBIDDEN');

      // Doctor login, RBAC write denial on payments, & Clinical Record upsert
      const docLogin = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/doctor/login',
        body: { identifier: DOCTOR_USER, password: DOCTOR_PASS },
      });
      assert.equal(docLogin.status, 200);
      assert.equal('token' in JSON.parse(docLogin.body), false);
      const docToken = getSessionTokenFromCookie(docLogin.headers, 'kdc_portal_session');

      const docPaymentBlocked = await requestRaw({
        port,
        method: 'POST',
        reqPath: '/api/portal/payments',
        headers: { Authorization: `Bearer ${docToken}` },
        body: {
          appointmentId: paidApptId,
          treatmentDescription: 'Blocked write',
          totalBill: 500,
          amountPaid: 500,
          paymentMode: 'Cash',
          paymentConfirmed: true,
        },
      });
      assert.equal(docPaymentBlocked.status, 403);
      assert.equal(JSON.parse(docPaymentBlocked.body).code, 'PAYMENT_WRITE_FORBIDDEN');

      const docClinical = await requestRaw({
        port,
        method: 'PUT',
        reqPath: `/api/portal/doctor/clinical-records/${paidApptId}`,
        headers: { Authorization: `Bearer ${docToken}` },
        body: {
          chiefComplaint: 'Post-restoration sensitivity check',
          clinicalNotes: 'Vitality intact; occlusion adjusted cleanly.',
          treatmentPlan: 'Follow up in 14 days',
          followUpDate: chosenDate,
        },
      });
      assert.equal(docClinical.status, 200);
      assert.equal(JSON.parse(docClinical.body).record.appointmentId, paidApptId);

      const docAppts = await requestRaw({
        port,
        method: 'GET',
        reqPath: '/api/portal/appointments?scope=all',
        headers: { Authorization: `Bearer ${docToken}` },
      });
      assert.equal(docAppts.status, 200);
      const docRow = (
        JSON.parse(docAppts.body).appointments as Array<{
          id: string;
          clinicalRecord?: { treatmentPlan: string } | null;
          billing?: { totalNetCollected: number } | null;
        }>
      ).find((a) => a.id === paidApptId);
      assert.ok(docRow?.clinicalRecord);
      assert.equal(docRow?.billing?.totalNetCollected, 1000);

      // Clean up unpaid synthetic appointments cleanly
      for (const id of cleanupIds) {
        await requestRaw({
          port,
          method: 'DELETE',
          reqPath: `/api/desk/appointments/${id}`,
          headers: { Authorization: `Bearer ${deskToken}` },
        }).catch(() => {});
      }
    } finally {
      const exitInfo =
        child.exitCode === null
          ? await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
              child.once('exit', (code, signal) => resolve({ code, signal }));
              child.kill('SIGTERM');
            })
          : { code: child.exitCode, signal: null };
      const joinedLogs = logs.join('');
      assert.ok(joinedLogs.includes('PostgreSQL database runtime initialized'));
      assert.ok(!joinedLogs.includes('Bookings database initialized'));
      if (process.platform !== 'win32') {
        assert.equal(exitInfo.code, 0, `Expected clean SIGTERM exit. Logs:\n${joinedLogs}`);
        assert.ok(
          joinedLogs.includes('[SHUTDOWN] Complete (forced=false, provider=postgres, dbClosed=true, timedOut=false)'),
        );
      } else {
        assert.ok(exitInfo.code === 0 || exitInfo.signal === 'SIGTERM');
      }
      if (dbPassword) {
        assert.ok(!joinedLogs.includes(dbPassword), 'Database password must never appear in server logs');
      }
    }

    // Deterministic graceful SIGTERM shutdown verification on live PostgreSQL runtime (Windows & POSIX)
    const pgSigPort = await getFreePort();
    const pgSigLogs: string[] = [];
    const pgSigScript = `
      import { startServer } from './server.ts';
      const handle = await startServer();
      const res = await fetch('http://127.0.0.1:${pgSigPort}/healthz');
      if (res.status !== 200) throw new Error('Expected 200 from /healthz');
      process.emit('SIGTERM');
      // Verify runtime becomes closed cleanly via signal path
      void handle;
    `;
    const pgSigExit = await new Promise<number | null>((resolve) => {
      const sigChild = spawn(
        process.execPath,
        [getTsxCliPath(), '--input-type=module', '-e', pgSigScript],
        {
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(pgSigPort),
            PUBLIC_APP_URL: 'https://clinic.example',
            DATABASE_PROVIDER: 'postgres',
            DATABASE_URL: liveTestDbUrl,
            CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
            DESK_SESSION_SECRET: TEST_DESK_SECRET,
            PDF_SIGNING_SECRET: TEST_PDF_SECRET,
            PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
            MFA_ENCRYPTION_KEY: 'runtime-integ-mfa-key-1234567890123456',
            RATE_LIMIT_ALLOW_MEMORY: 'true',
            DEPLOYMENT_TOPOLOGY: 'single-instance',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      sigChild.stdout.on('data', (d) => pgSigLogs.push(d.toString()));
      sigChild.stderr.on('data', (d) => pgSigLogs.push(d.toString()));
      sigChild.once('exit', resolve);
    });
    const pgSigOut = pgSigLogs.join('');
    assert.equal(pgSigExit, 0, `Expected graceful Postgres SIGTERM exit 0. Logs:\n${pgSigOut}`);
    assert.ok(pgSigOut.includes('[SHUTDOWN] Received SIGTERM. Draining active HTTP requests...'));
    assert.ok(
      pgSigOut.includes('[SHUTDOWN] Complete (forced=false, provider=postgres, dbClosed=true, timedOut=false)'),
    );
    if (dbPassword) {
      assert.ok(!pgSigOut.includes(dbPassword));
    }
  },
);
