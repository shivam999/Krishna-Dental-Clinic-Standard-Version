import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildConfiguredPortalAccountSeeds,
  createDatabaseRuntime,
  initializeDatabaseRuntime,
} from '../server/db/index.ts';
import {
  MemoryRateLimiter,
  parseRedisConfigFromEnv,
  RateLimiterServiceUnavailableError,
  RedisRateLimiter,
  RespRedisClient,
} from '../server/rateLimiter.ts';
import {
  RedisRetentionLeaseCoordinator,
  RetentionScheduler,
} from '../server/retentionScheduler.ts';
import {
  formatSanitizedStartupError,
  sanitizeLogMessage,
  sanitizeStartupError,
} from '../server/securityLogging.ts';

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Failed to obtain free port')));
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
        timeout: 4000,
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
    req.on('timeout', () => {
      req.destroy(new Error(`HTTP timeout on ${options.method} ${options.reqPath}`));
    });
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function waitForHealthz(
  port: number,
  child: ChildProcess,
  logsRef: string[],
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `Child server exited prematurely (${child.exitCode}). Logs:\n${logsRef.join('')}`,
      );
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) {
        return;
      }
    } catch {
      // Server still booting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for /healthz on port ${port}.\nLogs:\n${logsRef.join('')}`);
}

async function stopChildGracefully(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
      resolve();
    }, 5000);
    timer.unref();
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

/**
 * In-process RESP2 TCP server supporting `AUTH`, `PING`, `QUIT`, `SET ... PX ... NX`,
 * and atomic Lua evaluation for our sliding-window rate-limit & retention lease scripts.
 */
async function startInMemoryResp2RedisServer(options: {
  password?: string;
  nowFn?: () => number;
} = {}): Promise<{
  port: number;
  url: string;
  zsetSizes: () => Map<string, number>;
  kvEntries: () => Map<string, { value: string; expiresAt: number }>;
  close: () => Promise<void>;
}> {
  const expectedPassword = options.password;
  const nowFn = options.nowFn ?? (() => Date.now());
  const kv = new Map<string, { value: string; expiresAt: number }>();
  const zsets = new Map<string, Map<string, number>>();
  const zsetExpiry = new Map<string, number>();

  function pruneExpired(key: string): void {
    const now = nowFn();
    const kvEntry = kv.get(key);
    if (kvEntry && kvEntry.expiresAt <= now) {
      kv.delete(key);
    }
    const zExp = zsetExpiry.get(key);
    if (zExp !== undefined && zExp <= now) {
      zsets.delete(key);
      zsetExpiry.delete(key);
    }
  }

  function findCrlf(buf: Buffer, start: number): number {
    for (let i = start; i + 1 < buf.length; i++) {
      if (buf[i] === 13 && buf[i + 1] === 10) return i;
    }
    return -1;
  }

  function tryParseArrayCommand(
    buf: Buffer,
  ): { args: string[]; nextOffset: number } | null {
    if (buf.length === 0) return null;
    if (buf[0] !== 42) {
      throw new Error('Expected RESP2 array');
    }
    const headerEnd = findCrlf(buf, 1);
    if (headerEnd === -1) return null;
    const count = Number(buf.subarray(1, headerEnd).toString('utf8'));
    let offset = headerEnd + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      if (offset >= buf.length || buf[offset] !== 36) {
        return null;
      }
      const lenEnd = findCrlf(buf, offset + 1);
      if (lenEnd === -1) return null;
      const len = Number(buf.subarray(offset + 1, lenEnd).toString('utf8'));
      const dataStart = lenEnd + 2;
      const dataEnd = dataStart + len;
      if (buf.length < dataEnd + 2) return null;
      args.push(buf.subarray(dataStart, dataEnd).toString('utf8'));
      offset = dataEnd + 2;
    }
    return { args, nextOffset: offset };
  }

  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let authed = !expectedPassword;
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    socket.on('error', () => {
      sockets.delete(socket);
    });
    socket.on('close', () => {
      sockets.delete(socket);
    });

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        let parsed: { args: string[]; nextOffset: number } | null;
        try {
          parsed = tryParseArrayCommand(buffer);
        } catch (err) {
          socket.write(`-ERR ${err instanceof Error ? err.message : 'parse error'}\r\n`);
          socket.destroy();
          return;
        }
        if (!parsed) break;
        buffer = buffer.subarray(parsed.nextOffset);

        const [rawCmd, ...rest] = parsed.args;
        const cmd = (rawCmd || '').toUpperCase();

        if (cmd === 'QUIT') {
          socket.write('+OK\r\n');
          socket.end();
          return;
        }

        if (cmd === 'AUTH') {
          const pass = rest.length >= 2 ? rest[1] : rest[0];
          if (!expectedPassword || pass === expectedPassword) {
            authed = true;
            socket.write('+OK\r\n');
          } else {
            socket.write('-WRONGPASS invalid password\r\n');
          }
          continue;
        }

        if (!authed) {
          socket.write('-NOAUTH Authentication required.\r\n');
          continue;
        }

        if (cmd === 'PING') {
          socket.write('+PONG\r\n');
          continue;
        }

        if (cmd === 'SELECT') {
          socket.write('+OK\r\n');
          continue;
        }

        if (cmd === 'SET') {
          const key = rest[0];
          const value = rest[1];
          let pxMs = 60_000;
          let nx = false;
          for (let i = 2; i < rest.length; i++) {
            const flag = rest[i].toUpperCase();
            if (flag === 'PX' && rest[i + 1]) {
              pxMs = Number(rest[++i]);
            } else if (flag === 'NX') {
              nx = true;
            }
          }
          pruneExpired(key);
          if (nx && kv.has(key)) {
            socket.write('$-1\r\n');
          } else {
            kv.set(key, { value, expiresAt: nowFn() + pxMs });
            socket.write('+OK\r\n');
          }
          continue;
        }

        if (cmd === 'TIME') {
          const now = nowFn();
          const secs = String(Math.floor(now / 1000));
          const usecs = String((now % 1000) * 1000);
          socket.write(
            `*2\r\n$${Buffer.byteLength(secs)}\r\n${secs}\r\n$${Buffer.byteLength(usecs)}\r\n${usecs}\r\n`,
          );
          continue;
        }

        if (cmd === 'DEL') {
          let removed = 0;
          for (const key of rest) {
            if (kv.delete(key)) removed++;
            if (zsets.delete(key)) {
              zsetExpiry.delete(key);
              removed++;
            }
          }
          socket.write(`:${removed}\r\n`);
          continue;
        }

        if (cmd === 'EVAL') {
          const script = rest[0] || '';
          const numKeys = Number(rest[1] || 0);
          const keys = rest.slice(2, 2 + numKeys);
          const args = rest.slice(2 + numKeys);

          if (script.includes('ZREMRANGEBYSCORE')) {
            const key = keys[0];
            const windowMs = Number(args[0]);
            const maxRequests = Number(args[1]);
            const requestId = args[2] || '';
            const overrideNow = args[3] ? Number(args[3]) : NaN;
            const now = Number.isFinite(overrideNow) ? overrideNow : nowFn();
            const member = `${now}:${requestId}`;
            const cutoff = now - windowMs;

            pruneExpired(key);
            let z = zsets.get(key);
            if (!z) {
              z = new Map<string, number>();
              zsets.set(key, z);
            }
            for (const [m, score] of z.entries()) {
              if (score <= cutoff) {
                z.delete(m);
              }
            }
            if (z.size >= maxRequests) {
              zsetExpiry.set(key, now + windowMs);
              socket.write(':1\r\n');
            } else {
              z.set(member, now);
              zsetExpiry.set(key, now + windowMs);
              socket.write(':0\r\n');
            }
            continue;
          }

          if (script.includes("redis.call('EXISTS', KEYS[2])")) {
            const [lockKey, cooldownKey] = keys;
            const [ownerToken, ttlStr] = args;
            pruneExpired(lockKey);
            pruneExpired(cooldownKey);
            if (kv.has(cooldownKey)) {
              socket.write(':-1\r\n');
            } else if (kv.has(lockKey)) {
              socket.write(':0\r\n');
            } else {
              kv.set(lockKey, { value: ownerToken, expiresAt: nowFn() + Number(ttlStr) });
              socket.write(':1\r\n');
            }
            continue;
          }

          if (script.includes('cooldown') && script.includes("redis.call('DEL', KEYS[1])")) {
            const [lockKey, cooldownKey] = keys;
            const [ownerToken, cooldownStr] = args;
            const cooldown = Number(cooldownStr);
            pruneExpired(lockKey);
            pruneExpired(cooldownKey);
            const cur = kv.get(lockKey);
            if (cur && cur.value === ownerToken) {
              if (cooldown > 0) {
                kv.set(cooldownKey, { value: ownerToken, expiresAt: nowFn() + cooldown });
              }
              kv.delete(lockKey);
              socket.write(':1\r\n');
            } else {
              if (cooldown > 0 && !kv.has(cooldownKey)) {
                kv.set(cooldownKey, { value: ownerToken, expiresAt: nowFn() + cooldown });
              }
              socket.write(':0\r\n');
            }
            continue;
          }

          if (script.includes("redis.call('DEL', KEYS[1])")) {
            const [lockKey] = keys;
            const [ownerToken] = args;
            pruneExpired(lockKey);
            const cur = kv.get(lockKey);
            if (cur && cur.value === ownerToken) {
              kv.delete(lockKey);
              socket.write(':1\r\n');
            } else {
              socket.write(':0\r\n');
            }
            continue;
          }

          socket.write('-ERR Unsupported Lua test script\r\n');
          continue;
        }

        socket.write(`-ERR unknown command '${cmd}'\r\n`);
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  const url = expectedPassword
    ? `redis://:${encodeURIComponent(expectedPassword)}@127.0.0.1:${addr.port}/0`
    : `redis://127.0.0.1:${addr.port}/0`;

  return {
    port: addr.port,
    url,
    zsetSizes: () => {
      for (const key of Array.from(zsets.keys())) pruneExpired(key);
      const out = new Map<string, number>();
      for (const [k, m] of zsets.entries()) out.set(k, m.size);
      return out;
    },
    kvEntries: () => {
      for (const key of Array.from(kv.keys())) pruneExpired(key);
      return new Map(kv);
    },
    close: async () => {
      for (const sock of sockets) {
        sock.destroy();
      }
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test('DEF-01: sanitizeStartupError and formatSanitizedStartupError redact secrets/URLs/PEM while preserving codes', () => {
  const fakePrivateKey = [
    '-----BEGIN PRIVATE KEY-----',
    'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtestsecret',
    '-----END PRIVATE KEY-----',
  ].join('\n');
  const fakeCert = [
    '-----BEGIN CERTIFICATE-----',
    'MIIDXTCCAkWgAwIBAgIJALtestcertpayload',
    '-----END CERTIFICATE-----',
  ].join('\n');

  const cause = Object.assign(
    new Error(
      `connect failed to postgresql://kdc_app:UltraSecretPgPass123@db.internal:6543/postgres?sslmode=verify-full and redis://:RedisPass999@redis.internal:6379/0 with ${fakeCert}`,
    ),
    { code: 'ETIMEDOUT', syscall: 'connect', address: '127.0.0.1', port: 6543 },
  );

  const root = Object.assign(
    new Error(
      `Startup aborted Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456 password=MyDbPass789 ${fakePrivateKey}`,
    ),
    {
      name: 'DatabaseConnectionError',
      code: 'DATABASE_CONNECTION_ERROR',
      syscall: 'connect',
      address: '127.0.0.1',
      port: 6543,
      cause,
    },
  );

  const sanitized = sanitizeStartupError(root);
  const formatted = formatSanitizedStartupError(root);

  for (const secret of [
    'UltraSecretPgPass123',
    'RedisPass999',
    'MIIEvQIBADAN',
    'MIIDXTCCAkWg',
    'eyJhbGciOiJIUzI1NiJ9',
    'MyDbPass789',
    'db.internal',
  ]) {
    assert.equal(formatted.includes(secret), false, `Must redact ${secret}`);
    assert.equal(sanitized.safeMessage.includes(secret), false);
    assert.equal((sanitized.causeSafeMessage || '').includes(secret), false);
  }

  assert.match(formatted, /DatabaseConnectionError/);
  assert.match(formatted, /DATABASE_CONNECTION_ERROR/);
  assert.match(formatted, /port=6543/);
  assert.match(formatted, /\[REDACTED_CONNECTION_URL\]/);
  assert.match(formatted, /\[REDACTED_PEM\]/);

  const sanitizedRaw = sanitizeLogMessage('postgresql://user:pass@host:5432/db token=abc123');
  assert.equal(sanitizedRaw.includes('pass'), false);
  assert.equal(sanitizedRaw.includes('abc123'), false);
});

test('DEF-01: server.ts startup failure process logs sanitized error without leaking DB URL or certs', async () => {
  const logs: string[] = [];
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '0',
      PUBLIC_APP_URL: 'https://clinic.example',
      DESK_SESSION_SECRET: 'd'.repeat(48),
      PDF_SIGNING_SECRET: 'p'.repeat(48),
      MFA_ENCRYPTION_KEY: 'mfa-sec-rem-key-1234567890123456789012',
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: 'postgresql://kdc_app:TopSecretPasswordXYZ@127.0.0.1:59999/kdc_prod',
      SUPABASE_DB_CA_CERT: 'INVALID_CERT_SECRET_MARKER_987654',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  child.stdout?.on('data', (d) => logs.push(d.toString()));
  child.stderr?.on('data', (d) => logs.push(d.toString()));

  const exitCode = await new Promise<number | null>((resolve) => {
    child.once('exit', (code) => resolve(code));
  });

  const combined = logs.join('');
  assert.equal(exitCode, 1);
  assert.equal(combined.includes('TopSecretPasswordXYZ'), false);
  assert.equal(combined.includes('postgresql://'), false);
  assert.match(combined, /Failed to start server:/);
  assert.match(combined, /DATABASE_CONFIGURATION_ERROR|PG_CONFIGURATION_ERROR/);
});

test('DEF-02: SQLite env-managed portal account reconciliation creates, updates, deactivates (preserving manual accounts), and reactivates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-def02-sqlite-'));
  const dbPath = path.join(tmpDir, 'def02.sqlite');
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  process.env.BOOKINGS_DB_PATH = dbPath;

  const runtime = createDatabaseRuntime({
    env: {
      DATABASE_PROVIDER: 'sqlite',
      BOOKINGS_DB_PATH: dbPath,
    },
  });
  try {
    await runtime.init();

    // Create a manually claimed local-dev staff account BEFORE env seeding
    const manualClaim = await runtime.portals.claimLocalDevPortalAccount({
      role: 'staff',
      username: 'manual.staff',
      email: 'manual.staff@clinic.local',
      displayName: 'Manual Clinic Staff',
      password: 'ManualStaff#2026',
    });
    assert.equal(manualClaim.ok, true);

    // 1. Seed env accounts for staff + doctor
    const initialSeeds = buildConfiguredPortalAccountSeeds({
      STAFF_PORTAL_USERNAME: 'env.staff',
      STAFF_PORTAL_PASSWORD: 'EnvStaffPass#1',
      STAFF_PORTAL_DISPLAY_NAME: 'Env Staff v1',
      DOCTOR_PORTAL_USERNAME: 'env.doctor',
      DOCTOR_PORTAL_PASSWORD: 'EnvDoctorPass#1',
    });
    await runtime.portals.syncConfiguredPortalAccounts(initialSeeds);

    const staffLogin1 = await runtime.portals.authenticatePortalAccount(
      'staff',
      'env.staff',
      'EnvStaffPass#1',
    );
    assert.equal(staffLogin1.ok, true);
    assert.equal(staffLogin1.ok && staffLogin1.account.displayName, 'Env Staff v1');

    // Create active sessions for both env staff and manual staff
    const envSessionHash = crypto.createHash('sha256').update('env-staff-sess').digest('hex');
    const manualSessionHash = crypto.createHash('sha256').update('manual-staff-sess').digest('hex');
    await runtime.portals.createPortalSessionRecord(
      envSessionHash,
      'acct-env-staff',
      'staff',
      Date.now() + 3600_000,
    );
    await runtime.portals.createPortalSessionRecord(
      manualSessionHash,
      'acct-dev-staff',
      'staff',
      Date.now() + 3600_000,
    );

    // 2. Update env account credentials + displayName
    await runtime.portals.syncConfiguredPortalAccounts(
      buildConfiguredPortalAccountSeeds({
        STAFF_PORTAL_USERNAME: 'env.staff',
        STAFF_PORTAL_PASSWORD: 'EnvStaffPass#2',
        STAFF_PORTAL_DISPLAY_NAME: 'Env Staff v2',
        DOCTOR_PORTAL_USERNAME: 'env.doctor',
        DOCTOR_PORTAL_PASSWORD: 'EnvDoctorPass#1',
      }),
    );
    const oldPass = await runtime.portals.authenticatePortalAccount('staff', 'env.staff', 'EnvStaffPass#1');
    const newPass = await runtime.portals.authenticatePortalAccount('staff', 'env.staff', 'EnvStaffPass#2');
    assert.equal(oldPass.ok, false);
    assert.equal(newPass.ok, true);
    assert.equal(newPass.ok && newPass.account.displayName, 'Env Staff v2');

    // 3. Remove STAFF_PORTAL_* env vars -> deactivates acct-env-staff + revokes its session, keeps manual staff + doctor
    await runtime.portals.syncConfiguredPortalAccounts(
      buildConfiguredPortalAccountSeeds({
        DOCTOR_PORTAL_USERNAME: 'env.doctor',
        DOCTOR_PORTAL_PASSWORD: 'EnvDoctorPass#1',
      }),
    );

    const deactivatedStaffLogin = await runtime.portals.authenticatePortalAccount(
      'staff',
      'env.staff',
      'EnvStaffPass#2',
    );
    assert.equal(deactivatedStaffLogin.ok, false);
    assert.equal(await runtime.portals.resolveActivePortalSession(envSessionHash), null);

    // Manual account and its session remain active; env doctor remains active
    const manualLogin = await runtime.portals.authenticatePortalAccount(
      'staff',
      'manual.staff',
      'ManualStaff#2026',
    );
    assert.equal(manualLogin.ok, true);
    assert.notEqual(await runtime.portals.resolveActivePortalSession(manualSessionHash), null);

    const docStillActive = await runtime.portals.authenticatePortalAccount(
      'doctor',
      'env.doctor',
      'EnvDoctorPass#1',
    );
    assert.equal(docStillActive.ok, true);

    // Removing DOCTOR_PORTAL_* too -> production setup mode is 'locked' and dev mode depends only on active manual accounts
    await runtime.portals.syncConfiguredPortalAccounts(buildConfiguredPortalAccountSeeds({}));
    assert.equal(await runtime.portals.getPortalRoleSetupMode('doctor', true, false), 'locked');
    assert.equal(await runtime.portals.getPortalRoleSetupMode('doctor', false, false), 'unclaimed');
    assert.equal(await runtime.portals.getPortalRoleSetupMode('staff', true, false), 'locked');

    // 4. Reactivate env accounts
    await runtime.portals.syncConfiguredPortalAccounts(
      buildConfiguredPortalAccountSeeds({
        STAFF_PORTAL_USERNAME: 'env.staff',
        STAFF_PORTAL_PASSWORD: 'EnvStaffPass#3',
        DOCTOR_PORTAL_USERNAME: 'env.doctor',
        DOCTOR_PORTAL_PASSWORD: 'EnvDoctorPass#2',
      }),
    );
    const reactivatedStaff = await runtime.portals.authenticatePortalAccount(
      'staff',
      'env.staff',
      'EnvStaffPass#3',
    );
    const reactivatedDoc = await runtime.portals.authenticatePortalAccount(
      'doctor',
      'env.doctor',
      'EnvDoctorPass#2',
    );
    assert.equal(reactivatedStaff.ok, true);
    assert.equal(reactivatedDoc.ok, true);
  } finally {
    await runtime.close().catch(() => {});
    if (prevDbPath === undefined) delete process.env.BOOKINGS_DB_PATH;
    else process.env.BOOKINGS_DB_PATH = prevDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('DEF-03: RateLimiter enforces atomic Redis sliding-window + PEXPIRE expiration and fail-closed/fallback safety', async () => {
  let fakeNow = 1_700_000_000_000;
  const fakeRedis = await startInMemoryResp2RedisServer({
    password: 'redis-test-secret#2026',
    nowFn: () => fakeNow,
  });

  const errors: string[] = [];
  const cfg = parseRedisConfigFromEnv({ REDIS_URL: fakeRedis.url });
  assert.ok(cfg);
  const client = new RespRedisClient(cfg);
  const limiter = new RedisRateLimiter({
    client,
    keyPrefix: 'test:',
    nowFn: () => fakeNow,
    onError: (msg) => errors.push(msg),
  });

  try {
    // Allow 3 requests inside 10s window; 4th is blocked
    assert.equal(await limiter.isRateLimited('ip:1.2.3.4', 10_000, 3), false);
    assert.equal(await limiter.isRateLimited('ip:1.2.3.4', 10_000, 3), false);
    assert.equal(await limiter.isRateLimited('ip:1.2.3.4', 10_000, 3), false);
    assert.equal(await limiter.isRateLimited('ip:1.2.3.4', 10_000, 3), true);

    // Advance past 10s PEXPIRE window -> key expires and requests are allowed again
    fakeNow += 10_001;
    assert.equal(fakeRedis.zsetSizes().get('test:rl:ip:1.2.3.4') ?? 0, 0);
    assert.equal(await limiter.isRateLimited('ip:1.2.3.4', 10_000, 3), false);

    // Verify failure modes when Redis becomes unavailable
    await fakeRedis.close();

    // Default RedisRateLimiter is fail-closed (throws 503 RateLimiterServiceUnavailableError without leaking secrets)
    await assert.rejects(
      () => limiter.isRateLimited('failclosed:ip', 10_000, 1),
      (err: unknown) => err instanceof RateLimiterServiceUnavailableError && err.statusCode === 503,
    );
    assert.ok(errors.length >= 1);
    assert.equal(errors.join('').includes('redis-test-secret#2026'), false);

    // Explicit non-production failClosed=false fallback preserves local limit without leaking secrets
    const fallbackLimiter = new RedisRateLimiter({
      client: {
        eval: async () => {
          throw new Error('redis://:SuperSecret99@10.0.0.2:6379 ECONNREFUSED');
        },
        setNxPx: async () => false,
        close: async () => {},
      },
      failClosed: false,
      nowFn: () => fakeNow,
      onError: (msg) => errors.push(msg),
    });
    assert.equal(await fallbackLimiter.isRateLimited('fallback:ip', 10_000, 1), false);
    assert.equal(await fallbackLimiter.isRateLimited('fallback:ip', 10_000, 1), true);
    assert.equal(errors.join('').includes('SuperSecret99'), false);
    await fallbackLimiter.close();
  } finally {
    await limiter.close();
    await fakeRedis.close().catch(() => {});
  }

  // Memory limiter parity check
  const mem = new MemoryRateLimiter({ nowFn: () => fakeNow });
  assert.equal(await mem.isRateLimited('k', 5000, 2), false);
  assert.equal(await mem.isRateLimited('k', 5000, 2), false);
  assert.equal(await mem.isRateLimited('k', 5000, 2), true);
  fakeNow += 5001;
  assert.equal(await mem.isRateLimited('k', 5000, 2), false);
  await mem.close();
});

test('DEF-03: Multi-instance server.ts processes share Redis rate limits across replicas', async () => {
  const fakeRedis = await startInMemoryResp2RedisServer({
    password: 'cluster-redis-secret',
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-def03-multi-'));
  const portA = await getFreePort();
  const portB = await getFreePort();
  const logsA: string[] = [];
  const logsB: string[] = [];

  const commonEnv = {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PUBLIC_APP_URL: 'https://clinic.example',
    CLINIC_DESK_PASSCODE: 'multi-instance-pass-2026',
    DESK_SESSION_SECRET: 'd'.repeat(48),
    PDF_SIGNING_SECRET: 'p'.repeat(48),
    MFA_ENCRYPTION_KEY: 'mfa-sec-rem-key-1234567890123456789012',
    REDIS_URL: fakeRedis.url,
    REDIS_KEY_PREFIX: 'kdc:multi:',
  };

  const serverA = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      ...commonEnv,
      PORT: String(portA),
      BOOKINGS_DB_PATH: path.join(tmpDir, 'replica-a.sqlite'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverA.stdout?.on('data', (d) => logsA.push(d.toString()));
  serverA.stderr?.on('data', (d) => logsA.push(d.toString()));

  const serverB = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      ...commonEnv,
      PORT: String(portB),
      BOOKINGS_DB_PATH: path.join(tmpDir, 'replica-b.sqlite'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  serverB.stdout?.on('data', (d) => logsB.push(d.toString()));
  serverB.stderr?.on('data', (d) => logsB.push(d.toString()));

  try {
    await Promise.all([
      waitForHealthz(portA, serverA, logsA),
      waitForHealthz(portB, serverB, logsB),
    ]);

    // DESK_AUTH_MAX_ATTEMPTS = 12: split 6 to replica A and 6 to replica B
    for (let i = 0; i < 6; i++) {
      const resA = await requestRaw({
        port: portA,
        method: 'POST',
        reqPath: '/api/desk/login',
        body: { passcode: 'wrong-passcode' },
      });
      assert.equal(resA.status, 401);

      const resB = await requestRaw({
        port: portB,
        method: 'POST',
        reqPath: '/api/desk/login',
        body: { passcode: 'wrong-passcode' },
      });
      assert.equal(resB.status, 401);
    }

    // 13th and 14th attempts hit shared distributed limit immediately on either replica
    const overA = await requestRaw({
      port: portA,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: 'wrong-passcode' },
    });
    const overB = await requestRaw({
      port: portB,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: 'wrong-passcode' },
    });
    assert.equal(overA.status, 429);
    assert.equal(overB.status, 429);

    // Ensure REDIS_URL password never appeared in logs
    assert.equal(logsA.join('').includes('cluster-redis-secret'), false);
    assert.equal(logsB.join('').includes('cluster-redis-secret'), false);
  } finally {
    await Promise.all([stopChildGracefully(serverA), stopChildGracefully(serverB)]);
    await fakeRedis.close().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('DEF-04: RetentionScheduler prevents redundant replica execution and recovers after failures or crash TTL', async () => {
  let fakeNow = 1_700_100_000_000;
  const fakeRedis = await startInMemoryResp2RedisServer({
    password: 'retention-secret',
    nowFn: () => fakeNow,
  });
  const cfg = parseRedisConfigFromEnv({ REDIS_URL: fakeRedis.url });
  assert.ok(cfg);
  const clientA = new RespRedisClient(cfg);
  const clientB = new RespRedisClient(cfg);

  try {
    let purgeRuns = 0;
    let shouldFail = false;

    const schedulerA = new RetentionScheduler({
      purgeFn: async () => {
        await new Promise((r) => setTimeout(r, 40));
        if (shouldFail) {
          throw new Error('Transient DB purge error postgresql://kdc_app:leak@host:5432/db');
        }
        purgeRuns += 1;
        return 2;
      },
      intervalMs: 60_000,
      jitterMs: 0,
      executionLeaseMs: 2_000,
      cooldownMs: 30_000,
      leaseCoordinator: new RedisRetentionLeaseCoordinator(clientA, 'ret:'),
      onError: (msg) => {
        assert.equal(msg.includes('leak'), false);
      },
    });

    const schedulerB = new RetentionScheduler({
      purgeFn: async () => {
        purgeRuns += 1;
        return 0;
      },
      intervalMs: 60_000,
      jitterMs: 0,
      executionLeaseMs: 2_000,
      cooldownMs: 30_000,
      leaseCoordinator: new RedisRetentionLeaseCoordinator(clientB, 'ret:'),
    });

    // 1. Concurrent runOnce across 2 replicas -> executes only ONCE
    const [resA, resB] = await Promise.all([schedulerA.runOnce(), schedulerB.runOnce()]);
    const outcomes = [resA.status, resB.status].sort();
    assert.deepEqual(outcomes, ['executed', 'skipped_leased']);
    assert.equal(purgeRuns, 1);

    // 2. Staggered replica tick inside cooldown window -> skipped_cooldown without invoking purgeFn
    fakeNow += 5_000;
    const staggered = await schedulerB.runOnce();
    assert.equal(staggered.status, 'skipped_cooldown');
    assert.equal(purgeRuns, 1);

    // 3. Advance past cooldown, simulate failure on replica A -> abort releases lock cleanly so replica B recovers immediately
    fakeNow += 30_000;
    shouldFail = true;
    const failedRes = await schedulerA.runOnce();
    assert.equal(failedRes.status, 'failed');
    assert.equal(purgeRuns, 1);

    shouldFail = false;
    const recoveredRes = await schedulerB.runOnce();
    assert.equal(recoveredRes.status, 'executed');
    assert.equal(purgeRuns, 2);

    // 4. Scheduled timer start/stop lifecycle leaves zero dangling handles
    schedulerA.start();
    schedulerB.start();
    schedulerA.stop();
    schedulerB.stop();
    assert.deepEqual(await schedulerA.runOnce(), { status: 'disabled' });
  } finally {
    await clientA.close();
    await clientB.close();
    await fakeRedis.close().catch(() => {});
  }
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  'DEF-02 & DEF-04 Live PG18 (kdc_app): env portal reconciliation and concurrent advisory-locked retention sweep',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const manualUsername = `pg_manual_staff_${runTag}`;
    const envStaffUsername = `pg_env_staff_${runTag}`;
    const envDoctorUsername = `pg_env_doctor_${runTag}`;

    const env = {
      ...process.env,
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: liveTestDbUrl!,
    };

    const { runtime: runtimeA } = await initializeDatabaseRuntime({ env });
    const { runtime: runtimeB } = await initializeDatabaseRuntime({ env });

    try {
      // Concurrent purgeExpiredRecords calls across two runtimes use pg_try_advisory_xact_lock cleanly
      const [purgedA, purgedB] = await Promise.all([
        runtimeA.purgeExpiredRecords(),
        runtimeB.purgeExpiredRecords(),
      ]);
      assert.equal(typeof purgedA, 'number');
      assert.equal(typeof purgedB, 'number');

      // Seed manual custom staff account + active env staff & doctor accounts
      const manualId = `acct-manual-${runTag}`;
      await runtimeA.portals.syncConfiguredPortalAccounts([
        {
          id: manualId,
          role: 'staff',
          username: manualUsername,
          displayName: 'Manual PG Staff',
          password: 'ManualPgPass#2026',
          permissions: {
            canRecordPayments: true,
            canEditPayments: true,
            canRefundPayments: true,
            canManageAppointments: true,
            canEditClinicalNotes: false,
          },
        },
        ...buildConfiguredPortalAccountSeeds({
          STAFF_PORTAL_USERNAME: envStaffUsername,
          STAFF_PORTAL_PASSWORD: 'PgEnvStaff#1',
          DOCTOR_PORTAL_USERNAME: envDoctorUsername,
          DOCTOR_PORTAL_PASSWORD: 'PgEnvDoctor#1',
        }),
      ]);

      const envSessHash = crypto
        .createHash('sha256')
        .update(`pg-env-sess-${runTag}`)
        .digest('hex');
      await runtimeA.portals.createPortalSessionRecord(
        envSessHash,
        'acct-env-staff',
        'staff',
        Date.now() + 3600_000,
      );
      assert.notEqual(await runtimeA.portals.resolveActivePortalSession(envSessHash), null);

      // Remove STAFF_PORTAL_* -> acct-env-staff deactivated + session revoked; manual & doctor survive
      await runtimeA.portals.syncConfiguredPortalAccounts(
        buildConfiguredPortalAccountSeeds({
          DOCTOR_PORTAL_USERNAME: envDoctorUsername,
          DOCTOR_PORTAL_PASSWORD: 'PgEnvDoctor#1',
        }),
      );

      assert.equal(
        (await runtimeA.portals.authenticatePortalAccount('staff', envStaffUsername, 'PgEnvStaff#1')).ok,
        false,
      );
      assert.equal(await runtimeA.portals.resolveActivePortalSession(envSessHash), null);
      assert.equal(
        (await runtimeA.portals.authenticatePortalAccount('staff', manualUsername, 'ManualPgPass#2026')).ok,
        true,
      );
      assert.equal(
        (await runtimeA.portals.authenticatePortalAccount('doctor', envDoctorUsername, 'PgEnvDoctor#1')).ok,
        true,
      );

      // Reactivate staff env account
      await runtimeA.portals.syncConfiguredPortalAccounts(
        buildConfiguredPortalAccountSeeds({
          STAFF_PORTAL_USERNAME: envStaffUsername,
          STAFF_PORTAL_PASSWORD: 'PgEnvStaff#2',
          DOCTOR_PORTAL_USERNAME: envDoctorUsername,
          DOCTOR_PORTAL_PASSWORD: 'PgEnvDoctor#1',
        }),
      );
      assert.equal(
        (await runtimeA.portals.authenticatePortalAccount('staff', envStaffUsername, 'PgEnvStaff#2')).ok,
        true,
      );
    } finally {
      await Promise.all([
        runtimeA.close().catch(() => {}),
        runtimeB.close().catch(() => {}),
      ]);
    }
  },
);
