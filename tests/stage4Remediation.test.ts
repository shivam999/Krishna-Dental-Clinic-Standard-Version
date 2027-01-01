import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DatabaseTransactionError,
  isTransientRetryableDbError,
  SlotConflictError,
} from '../server/db/errors/DatabaseErrors.ts';
import { mapPostgresError } from '../server/db/postgres/postgresErrorMapper.ts';
import { runWithPgExecutor } from '../server/db/postgres/PostgresTransactionContext.ts';
import { mapSqliteError } from '../server/db/sqlite/sqliteErrorMapper.ts';
import type { PgClientLike, PgPoolLike } from '../server/pgConnection.ts';
import { getSafeLogPath } from '../server/securityLogging.ts';
import {
  computeTotpCode,
  getTotpTimeStep,
  isAdminMfaEnrollmentRequired,
  resolveMfaEncryptionKey,
} from '../server/totpMfa.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function getSetCookies(headers: http.IncomingHttpHeaders): string[] {
  const raw = headers['set-cookie'];
  if (!raw) return [];
  return Array.isArray(raw) ? raw : [raw];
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
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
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

async function waitForServer(port: number, proc: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`Server exited prematurely with code ${proc.exitCode}`);
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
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

test('S3-SEC-2: resolveMfaEncryptionKey enforces dedicated 32+ char key in production', () => {
  assert.throws(
    () =>
      resolveMfaEncryptionKey({
        isProduction: true,
        env: { PORTAL_SESSION_SECRET: 'p'.repeat(40) },
        fallbackSecret: 'p'.repeat(40),
      }),
    /MFA_ENCRYPTION_KEY is required in production/,
  );

  assert.throws(
    () =>
      resolveMfaEncryptionKey({
        isProduction: true,
        env: {
          MFA_ENCRYPTION_KEY: 'short-key',
          PORTAL_SESSION_SECRET: 'session-secret-12345678901234567890',
        },
      }),
    /at least 32/,
  );

  assert.throws(
    () =>
      resolveMfaEncryptionKey({
        isProduction: true,
        env: {
          MFA_ENCRYPTION_KEY: 'same-secret-value-123456789012345678',
          PORTAL_SESSION_SECRET: 'same-secret-value-123456789012345678',
        },
      }),
    /distinct from PORTAL_SESSION_SECRET/,
  );

  const validProd = resolveMfaEncryptionKey({
    isProduction: true,
    env: {
      MFA_ENCRYPTION_KEY: 'prod-mfa-key-unique-1234567890abcdef',
      PORTAL_SESSION_SECRET: 'prod-session-key-unique-1234567890ab',
    },
  });
  assert.equal(validProd, 'prod-mfa-key-unique-1234567890abcdef');

  const devFallback = resolveMfaEncryptionKey({
    isProduction: false,
    env: {},
    fallbackSecret: 'dev-portal-fallback-secret-12345',
  });
  assert.equal(devFallback, 'dev-portal-fallback-secret-12345');

  assert.equal(isAdminMfaEnrollmentRequired({ isProduction: true, env: {} }), true);
  assert.equal(isAdminMfaEnrollmentRequired({ isProduction: false, env: {} }), false);
  assert.equal(
    isAdminMfaEnrollmentRequired({ isProduction: false, env: { ADMIN_MFA_REQUIRED: 'true' } }),
    true,
  );
});

test('S3-SEC-2: production server fails fast when MFA_ENCRYPTION_KEY is missing', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s4-prod-fail-'));
  const dbPath = path.join(tempDir, 'bookings.sqlite');
  const port = 34511;
  const stderrChunks: string[] = [];

  const proc = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_APP_URL: 'https://clinic.example.in',
      BOOKINGS_DB_PATH: dbPath,
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      DESK_SESSION_SECRET: 'desk-secret-123456789012345678901234',
      PDF_SIGNING_SECRET: 'pdf-secret-1234567890123456789012345',
      PORTAL_SESSION_SECRET: 'portal-secret-1234567890123456789012',
      MFA_ENCRYPTION_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  proc.stderr.on('data', (d) => stderrChunks.push(String(d)));
  const exitCode: number | null = await new Promise((resolve) => {
    proc.once('exit', (code) => resolve(code));
    setTimeout(() => {
      proc.kill('SIGKILL');
      resolve(1);
    }, 8000);
  });

  fs.rmSync(tempDir, { recursive: true, force: true });
  assert.notEqual(exitCode, 0);
  assert.match(stderrChunks.join(''), /MFA_ENCRYPTION_KEY is required in production/);
});

test('S3-SEC-1, S3-SEC-2 (Admin MFA enforcement), and S3-SEC-6 (Slip rate limiting)', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s4-e2e-'));
  const dbPath = path.join(tempDir, 'bookings.sqlite');
  const port = 34512;

  const proc = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      DISABLE_HMR: 'true',
      HOST: '127.0.0.1',
      PORT: String(port),
      BOOKINGS_DB_PATH: dbPath,
      DESK_SESSION_SECRET: 'desk-secret-123456789012345678901234',
      PDF_SIGNING_SECRET: 'pdf-secret-1234567890123456789012345',
      PORTAL_SESSION_SECRET: 'portal-secret-1234567890123456789012',
      MFA_ENCRYPTION_KEY: 'mfa-secret-1234567890123456789012345',
      ADMIN_MFA_REQUIRED: 'true',
      ADMIN_PORTAL_USERNAME: 'admin.stage4',
      ADMIN_PORTAL_PASSWORD: 'AdminPassword!2027',
      ADMIN_PORTAL_DISPLAY_NAME: 'Stage 4 Admin',
      SLIP_READ_MAX_REQUESTS: '3',
      SLIP_CANCEL_MAX_REQUESTS: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(port, proc);

    // 1. S3-SEC-1: /admin gets noindex header & meta, while / remains index,follow
    const adminHtml = await requestRaw({ port, method: 'GET', reqPath: '/admin/dashboard' });
    assert.equal(adminHtml.status, 200);
    assert.equal(adminHtml.headers['x-robots-tag'], 'noindex, nofollow');
    assert.match(adminHtml.body, /<meta\s+name="robots"\s+content="noindex,nofollow"\s*\/?>/i);

    const homeHtml = await requestRaw({ port, method: 'GET', reqPath: '/' });
    assert.equal(homeHtml.status, 200);
    assert.equal(homeHtml.headers['x-robots-tag'], undefined);
    assert.match(homeHtml.body, /<meta\s+name="robots"\s+content="index,follow"\s*\/?>/i);

    // 2. S3-SEC-2: Admin MFA enforcement blocks /api/portal/admin/* until MFA enrolled
    const loginRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/admin/login',
      headers: { Origin: `http://127.0.0.1:${port}` },
      body: { identifier: 'admin.stage4', password: 'AdminPassword!2027' },
    });
    assert.equal(loginRes.status, 200);
    const adminCookie = getSetCookies(loginRes.headers).map((c) => c.split(';')[0]).join('; ');

    const blockedAccounts = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: adminCookie },
    });
    assert.equal(blockedAccounts.status, 403);
    assert.equal(JSON.parse(blockedAccounts.body).code, 'ADMIN_MFA_ENROLLMENT_REQUIRED');

    // Enroll MFA while gated
    const setupRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/setup',
      headers: { Cookie: adminCookie, Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(setupRes.status, 200);
    const { secretBase32 } = JSON.parse(setupRes.body) as { secretBase32: string };
    const code = computeTotpCode(secretBase32, getTotpTimeStep());

    const confirmRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/confirm',
      headers: { Cookie: adminCookie, Origin: `http://127.0.0.1:${port}` },
      body: { code },
    });
    assert.equal(confirmRes.status, 200);

    const allowedAccounts = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/admin/accounts',
      headers: { Cookie: adminCookie },
    });
    assert.equal(allowedAccounts.status, 200);

    // Disabling admin MFA while ADMIN_MFA_REQUIRED=true is blocked
    const disableRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/mfa/disable',
      headers: { Cookie: adminCookie, Origin: `http://127.0.0.1:${port}` },
      body: { currentPassword: 'AdminPassword!2027', code },
    });
    assert.equal(disableRes.status, 403);
    assert.equal(JSON.parse(disableRes.body).code, 'ADMIN_MFA_ENROLLMENT_REQUIRED');

    // 3. S3-SEC-6: Slip endpoints rate-limit at 429 regardless of token validity & redact logs
    const fakeCode = 'AbCdEf1234567890';
    assert.equal(getSafeLogPath({ path: `/slip/${fakeCode}`, baseUrl: '', route: undefined }), '/slip/:code');
    for (let i = 0; i < 3; i += 1) {
      const r = await requestRaw({ port, method: 'GET', reqPath: `/slip/${fakeCode}` });
      assert.equal(r.status, 404);
    }
    const limitedRead = await requestRaw({ port, method: 'GET', reqPath: `/slip/${fakeCode}` });
    assert.equal(limitedRead.status, 429);

    for (let i = 0; i < 2; i += 1) {
      const r = await requestRaw({
        port,
        method: 'POST',
        reqPath: `/slip/${fakeCode}/cancel`,
        headers: { Origin: `http://127.0.0.1:${port}` },
      });
      assert.equal(r.status, 404);
    }
    const limitedCancel = await requestRaw({
      port,
      method: 'POST',
      reqPath: `/slip/${fakeCode}/cancel`,
      headers: { Origin: `http://127.0.0.1:${port}` },
    });
    assert.equal(limitedCancel.status, 429);
  } finally {
    await stopProcess(proc);
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('P4: transient retry classification separates 40001/40P01/55P03/SQLITE_BUSY from 22P02/23502/23503/23505/23514', async () => {
  // Retryable PostgreSQL codes
  for (const pgCode of ['40001', '40P01', '55P03']) {
    assert.throws(
      () => mapPostgresError({ code: pgCode, message: `pg-${pgCode}` }),
      (err: unknown) => err instanceof DatabaseTransactionError && isTransientRetryableDbError(err),
    );
  }

  // Non-retryable PostgreSQL codes
  for (const pgCode of ['22P02', '23502', '23503', '23514', '57014', '25P02']) {
    assert.throws(
      () => mapPostgresError({ code: pgCode, message: `pg-${pgCode}` }),
      (err: unknown) => !isTransientRetryableDbError(err),
    );
  }

  // 23505 preserves SlotConflictError (never retried)
  assert.throws(
    () =>
      mapPostgresError({
        code: '23505',
        constraint: 'idx_appointments_active_slot',
        message: 'duplicate key value violates unique constraint "idx_appointments_active_slot"',
      }),
    (err: unknown) => err instanceof SlotConflictError && !isTransientRetryableDbError(err),
  );

  // SQLITE_BUSY is retryable
  assert.throws(
    () => mapSqliteError(new Error('SQLITE_BUSY: database is locked')),
    (err: unknown) => err instanceof DatabaseTransactionError && isTransientRetryableDbError(err),
  );

  // Non-busy SQLite constraint/tx errors are not retryable
  assert.throws(
    () => mapSqliteError(new Error('UNIQUE constraint failed: appointments.visit_date')),
    (err: unknown) => err instanceof SlotConflictError && !isTransientRetryableDbError(err),
  );

  // Bounded retry + rollback/release verification on mock PG pool (40001 on attempt 1 -> success on attempt 2)
  let connectCount = 0;
  let releaseCalls = 0;
  const queries: string[] = [];
  const fakePool: PgPoolLike = {
    async connect(): Promise<PgClientLike> {
      connectCount += 1;
      const attemptNo = connectCount;
      return {
        async query(sqlOrConfig: string | { text: string }) {
          const text = typeof sqlOrConfig === 'string' ? sqlOrConfig : sqlOrConfig.text;
          queries.push(text);
          if (attemptNo === 1 && text === 'INSERT_APPT') {
            throw { code: '40001', message: 'could not serialize access due to concurrent update' };
          }
          return { rows: [], rowCount: 1 };
        },
        release() {
          releaseCalls += 1;
        },
      };
    },
    async query() {
      return { rows: [], rowCount: 0 };
    },
    async end() {},
    on() {
      return this;
    },
  };

  let attempts = 0;
  let createdCount = 0;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    attempts += 1;
    try {
      await runWithPgExecutor(fakePool, undefined, async (client) => {
        try {
          await client.query('INSERT_APPT');
          createdCount += 1;
        } catch (err) {
          mapPostgresError(err);
        }
      });
      break;
    } catch (err) {
      if (isTransientRetryableDbError(err) && attempt < 3) {
        continue;
      }
      throw err;
    }
  }

  assert.equal(attempts, 2);
  assert.equal(createdCount, 1);
  assert.equal(connectCount, 2);
  assert.equal(releaseCalls, 2);
  assert.ok(queries.includes('ROLLBACK'));
  assert.ok(queries.includes('COMMIT'));

  // Exhaustion after 3 transient failures rethrows DatabaseTransactionError
  let exhaustedAttempts = 0;
  await assert.rejects(
    async () => {
      for (let attempt = 1; attempt <= 3; attempt += 1) {
        exhaustedAttempts += 1;
        try {
          mapPostgresError({ code: '40001', message: 'serialization_failure' });
        } catch (err) {
          if (isTransientRetryableDbError(err) && attempt < 3) {
            continue;
          }
          throw err;
        }
      }
    },
    (err: unknown) => err instanceof DatabaseTransactionError && isTransientRetryableDbError(err),
  );
  assert.equal(exhaustedAttempts, 3);
});
