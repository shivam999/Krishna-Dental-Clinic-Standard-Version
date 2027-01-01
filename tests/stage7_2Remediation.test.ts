import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import {
  closeBookingsDb,
  getRetentionDays,
  initBookingsDb,
  purgeExpiredRecords,
} from '../server/bookingsDb.ts';
import { createDatabaseRuntime } from '../server/db/index.ts';
import { PostgresBookingRepository } from '../server/db/postgres/PostgresBookingRepository.ts';
import { PostgresDatabaseRuntime } from '../server/db/postgres/PostgresDatabaseRuntime.ts';
import { PostgresPortalRepository } from '../server/db/postgres/PostgresPortalRepository.ts';
import {
  computeIpHashCandidates,
  getRetentionDays as getPgRetentionDays,
  hashPasswordScrypt,
} from '../server/db/postgres/postgresCryptoHelpers.ts';
import { SqliteDatabaseRuntime } from '../server/db/sqlite/SqliteDatabaseRuntime.ts';
import {
  parsePgConnectionConfigFromEnv,
  PgConfigurationError,
  type PgPoolLike,
} from '../server/pgConnection.ts';
import {
  assertBuiltHtmlMatchesRuntimeUrl,
  injectBuildPublicUrlIntoHtml,
  inspectHtmlBuiltOrigin,
  validatePublicAppUrl,
} from '../server/publicAppUrl.ts';
import {
  createRateLimiterFromEnv,
  parseRedisConfigFromEnv,
  parseRedisTimeResponse,
  RateLimiterServiceUnavailableError,
  RedisRateLimiter,
  RespRedisClient,
  SLIDING_WINDOW_LUA_SCRIPT,
  verifyRedisRateLimiterCapabilities,
} from '../server/rateLimiter.ts';
import {
  executeGracefulShutdown,
  MAX_CONTAINER_SHUTDOWN_BUDGET_MS,
  resolveShutdownBudget,
} from '../server/shutdownCoordinator.ts';

const TEST_DESK_PASSCODE = 'stage72-desk-pass-2026';
const TEST_DESK_SECRET = 'd'.repeat(48);
const TEST_PDF_SECRET = 'p'.repeat(48);
const TEST_PORTAL_SECRET = 'k'.repeat(48);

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
        srv.close(() => reject(new Error('Failed to acquire free port')));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealthz(
  port: number,
  child: ReturnType<typeof spawn>,
  logs: string[],
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}). Logs:\n${logs.join('')}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (res.status === 200) return;
    } catch {
      // booting
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Server did not become healthy within ${timeoutMs}ms. Logs:\n${logs.join('')}`);
}

async function stopChildGracefully(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
      resolve();
    }, 6_000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

interface ControllableRedis {
  port: number;
  url: string;
  setOutage: (down: boolean) => void;
  setAclDeny: (commands: string[]) => void;
  setServerTimeMs: (ms: number | null) => void;
  seenDelKeys: string[];
  close: () => Promise<void>;
}

async function startControllableResp2Redis(options: {
  password?: string;
} = {}): Promise<ControllableRedis> {
  let outage = false;
  let aclDeniedCommands = new Set<string>();
  let fixedTimeMs: number | null = null;
  const seenDelKeys: string[] = [];
  const zsets = new Map<string, Map<string, number>>();
  const zsetExpiry = new Map<string, number>();

  const currentNow = () => fixedTimeMs ?? Date.now();
  const sockets = new Set<net.Socket>();

  function pruneExpired(key: string): void {
    const exp = zsetExpiry.get(key);
    if (exp !== undefined && exp <= currentNow()) {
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
    if (buf[0] !== 42) throw new Error('Expected RESP2 array');
    const headerEnd = findCrlf(buf, 1);
    if (headerEnd === -1) return null;
    const count = Number(buf.subarray(1, headerEnd).toString('utf8'));
    let offset = headerEnd + 2;
    const args: string[] = [];
    for (let i = 0; i < count; i++) {
      if (offset >= buf.length || buf[offset] !== 36) return null;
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

  const server = net.createServer((socket) => {
    if (outage) {
      socket.destroy();
      return;
    }
    sockets.add(socket);
    let authed = !options.password;
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    socket.on('error', () => sockets.delete(socket));
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk: Buffer) => {
      if (outage) {
        socket.write('-ERR simulated Redis outage\r\n');
        return;
      }
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (buffer.length > 0) {
        const parsed = tryParseArrayCommand(buffer);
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
          if (!options.password || pass === options.password) {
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
        if (aclDeniedCommands.has(cmd)) {
          socket.write(`-NOPERM User default has no permissions to run '${cmd.toLowerCase()}' command\r\n`);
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
        if (cmd === 'TIME') {
          const now = currentNow();
          const sec = String(Math.floor(now / 1000));
          const usec = String((now % 1000) * 1000);
          socket.write(`*2\r\n$${Buffer.byteLength(sec)}\r\n${sec}\r\n$${Buffer.byteLength(usec)}\r\n${usec}\r\n`);
          continue;
        }
        if (cmd === 'DEL') {
          let removed = 0;
          for (const key of rest) {
            seenDelKeys.push(key);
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
            if (aclDeniedCommands.has('TIME') && !args[3]) {
              socket.write("-ERR Error running script: NOPERM this user has no permissions to run 'time'\r\n");
              continue;
            }
            for (const subCmd of ['ZREMRANGEBYSCORE', 'ZCARD', 'ZADD', 'PEXPIRE']) {
              if (aclDeniedCommands.has(subCmd)) {
                socket.write(
                  `-ERR Error running script: NOPERM this user has no permissions to run '${subCmd.toLowerCase()}'\r\n`,
                );
                break;
              }
            }
            if (
              ['ZREMRANGEBYSCORE', 'ZCARD', 'ZADD', 'PEXPIRE'].some((c) => aclDeniedCommands.has(c))
            ) {
              continue;
            }

            const key = keys[0];
            const windowMs = Number(args[0]);
            const maxRequests = Number(args[1]);
            const requestId = args[2] || '';
            const overrideNow = args[3] ? Number(args[3]) : NaN;
            const now = Number.isFinite(overrideNow) ? overrideNow : currentNow();
            const cutoff = now - windowMs;
            const member = `${now}:${requestId}`;

            pruneExpired(key);
            let z = zsets.get(key);
            if (!z) {
              z = new Map<string, number>();
              zsets.set(key, z);
            }
            for (const [m, score] of z.entries()) {
              if (score <= cutoff) z.delete(m);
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
        }
        socket.write(`-ERR unsupported command ${cmd}\r\n`);
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;

  return {
    port: addr.port,
    url: options.password
      ? `redis://:${encodeURIComponent(options.password)}@127.0.0.1:${addr.port}/0`
      : `redis://127.0.0.1:${addr.port}/0`,
    setOutage(down: boolean) {
      outage = down;
      if (down) {
        for (const s of sockets) s.destroy();
      }
    },
    setAclDeny(commands: string[]) {
      aclDeniedCommands = new Set(commands.map((c) => c.toUpperCase()));
    },
    setServerTimeMs(ms: number | null) {
      fixedTimeMs = ms;
    },
    seenDelKeys,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

// ---------------------------------------------------------------------------
// AUD71-01 & AUD71-06 — Fail-closed production rate limiting + ACL + Redis TIME
// ---------------------------------------------------------------------------

test('AUD71-01: createRateLimiterFromEnv enforces explicit single-instance attestation & forbids failClosed=false in prod/multi-instance', () => {
  // Missing REDIS_URL in prod -> rejected
  assert.throws(
    () => createRateLimiterFromEnv({}, { isProduction: true }),
    /REDIS_URL is required in production/,
  );

  // RATE_LIMIT_ALLOW_MEMORY=true alone without DEPLOYMENT_TOPOLOGY=single-instance -> rejected
  assert.throws(
    () => createRateLimiterFromEnv({ RATE_LIMIT_ALLOW_MEMORY: 'true' }, { isProduction: true }),
    /requires explicit DEPLOYMENT_TOPOLOGY=single-instance/,
  );

  // Multi-instance topology overrides RATE_LIMIT_ALLOW_MEMORY=true
  assert.throws(
    () =>
      createRateLimiterFromEnv(
        { RATE_LIMIT_ALLOW_MEMORY: 'true', DEPLOYMENT_TOPOLOGY: 'multi-instance' },
        { isProduction: true },
      ),
    /REDIS_URL is required for multi-instance deployments/,
  );

  // Multi-instance runtime worker indicator overrides DEPLOYMENT_TOPOLOGY=single-instance
  for (const indicator of ['WEB_CONCURRENCY', 'INSTANCE_COUNT', 'REPLICAS', 'RENDER_INSTANCE_COUNT']) {
    assert.throws(
      () =>
        createRateLimiterFromEnv(
          {
            RATE_LIMIT_ALLOW_MEMORY: 'true',
            DEPLOYMENT_TOPOLOGY: 'single-instance',
            [indicator]: '2',
          },
          { isProduction: true },
        ),
      /REDIS_URL is required for multi-instance deployments/,
    );
  }

  // Invalid DEPLOYMENT_TOPOLOGY -> rejected
  assert.throws(
    () => createRateLimiterFromEnv({ DEPLOYMENT_TOPOLOGY: 'cluster-ish' }, { isProduction: false }),
    /Invalid DEPLOYMENT_TOPOLOGY value/,
  );

  // RATE_LIMIT_FAIL_CLOSED=false is forbidden in production even with REDIS_URL set
  assert.throws(
    () =>
      createRateLimiterFromEnv(
        { REDIS_URL: 'redis://127.0.0.1:6379', RATE_LIMIT_FAIL_CLOSED: 'false' },
        { isProduction: true },
      ),
    /RATE_LIMIT_FAIL_CLOSED=false is forbidden in production/,
  );

  // RATE_LIMIT_FAIL_CLOSED=false is forbidden in non-prod multi-instance too
  assert.throws(
    () =>
      createRateLimiterFromEnv(
        {
          REDIS_URL: 'redis://127.0.0.1:6379',
          RATE_LIMIT_FAIL_CLOSED: 'false',
          DEPLOYMENT_TOPOLOGY: 'multi-instance',
        },
        { isProduction: false },
      ),
    /RATE_LIMIT_FAIL_CLOSED=false is forbidden/,
  );

  // Valid explicit single-instance memory exception succeeds with warning
  const warnings: string[] = [];
  const mem = createRateLimiterFromEnv(
    { RATE_LIMIT_ALLOW_MEMORY: 'true', DEPLOYMENT_TOPOLOGY: 'single-instance' },
    { isProduction: true, onWarning: (m) => warnings.push(m) },
  );
  assert.equal(mem.rateLimiter.provider, 'memory');
  assert.equal(mem.deploymentTopology, 'single-instance');
  assert.ok(warnings.some((w) => w.includes('[SECURITY WARNING]')));
});

test('AUD71-01: startup capability probe verifies ACL permissions and cleans up probe key', async () => {
  const redis = await startControllableResp2Redis({ password: 'acl-probe-secret#2026' });
  try {
    const rt = createRateLimiterFromEnv(
      { REDIS_URL: redis.url, REDIS_KEY_PREFIX: 'kdc:probe:' },
      { isProduction: true },
    );
    try {
      await rt.verifyConnectivity();
      assert.ok(
        redis.seenDelKeys.some((k) => k.startsWith('kdc:probe:__startup_probe:')),
        'Startup probe must clean up its disposable probe key',
      );

      for (const denied of ['EVAL', 'ZADD', 'ZREMRANGEBYSCORE', 'TIME', 'DEL']) {
        redis.setAclDeny([denied]);
        await assert.rejects(
          () => verifyRedisRateLimiterCapabilities(rt.redisClient!, 'kdc:probe:'),
          /Redis startup ACL (capability|cleanup) probe failed/,
        );
      }
      redis.setAclDeny([]);
    } finally {
      await rt.rateLimiter.close();
    }
  } finally {
    await redis.close();
  }
});

test('AUD71-01: live server.ts returns HTTP 503 RATE_LIMIT_UNAVAILABLE during Redis outage and recovers automatically when Redis returns', async () => {
  const redis = await startControllableResp2Redis({ password: 'live-outage-secret#2026' });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-aud71-outage-'));
  const port = await getFreePort();
  const logs: string[] = [];

  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_APP_URL: 'https://clinic.example',
      BOOKINGS_DB_PATH: path.join(tmpDir, 'outage.sqlite'),
      REDIS_URL: redis.url,
      REDIS_KEY_PREFIX: 'kdc:outage:',
      CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
      DESK_SESSION_SECRET: TEST_DESK_SECRET,
      PDF_SIGNING_SECRET: TEST_PDF_SECRET,
      PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
      MFA_ENCRYPTION_KEY: 'stage72-mfa-key-1234567890123456789012',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (d) => logs.push(d.toString()));
  child.stderr?.on('data', (d) => logs.push(d.toString()));

  try {
    await waitForHealthz(port, child, logs);

    // 1. Healthy baseline
    const healthyLogin = await fetch(`http://127.0.0.1:${port}/api/desk/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: TEST_DESK_PASSCODE }),
    });
    assert.equal(healthyLogin.status, 200);

    // 2. Simulate Redis runtime outage -> rate-limited endpoints must fail-closed with 503 + Retry-After, /healthz stays 200
    redis.setOutage(true);
    const deskOutage = await fetch(`http://127.0.0.1:${port}/api/desk/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: TEST_DESK_PASSCODE }),
    });
    assert.equal(deskOutage.status, 503);
    assert.equal(deskOutage.headers.get('retry-after'), '5');
    const deskBody = (await deskOutage.json()) as { code?: string };
    assert.equal(deskBody.code, 'RATE_LIMIT_UNAVAILABLE');

    const apptOutage = await fetch(`http://127.0.0.1:${port}/api/appointments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        patientName: 'Test',
        patientPhone: '9876543210',
        visitReason: 'Checkup',
        visitDate: '2099-01-01',
        timeSlot: '9:30 AM – 10:00 AM',
      }),
    });
    assert.equal(apptOutage.status, 503);
    assert.equal(((await apptOutage.json()) as { code?: string }).code, 'RATE_LIMIT_UNAVAILABLE');

    const portalOutage = await fetch(`http://127.0.0.1:${port}/api/portal/staff/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: 'staff', password: 'wrong' }),
    });
    assert.equal(portalOutage.status, 503);

    const hzDuringOutage = await fetch(`http://127.0.0.1:${port}/healthz`);
    assert.equal(hzDuringOutage.status, 200);

    // 3. Restore Redis -> recovers cleanly on next request without restart
    redis.setOutage(false);
    const recoveredLogin = await fetch(`http://127.0.0.1:${port}/api/desk/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passcode: TEST_DESK_PASSCODE }),
    });
    assert.equal(recoveredLogin.status, 200);

    const joinedLogs = logs.join('');
    assert.ok(joinedLogs.includes('mode=fail-closed-503'));
    assert.equal(joinedLogs.includes('live-outage-secret#2026'), false);
  } finally {
    await stopChildGracefully(child);
    await redis.close();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('AUD71-06: SLIDING_WINDOW_LUA_SCRIPT uses Redis server TIME cleanly under local clock skew (0 extra round trips)', async () => {
  assert.ok(SLIDING_WINDOW_LUA_SCRIPT.includes("redis.call('TIME')"));
  assert.equal(parseRedisTimeResponse(['1700000000', '250000']), 1_700_000_000_250);
  assert.throws(() => parseRedisTimeResponse(['bad']), /Malformed Redis TIME response/);

  const redis = await startControllableResp2Redis();
  redis.setServerTimeMs(1_750_000_000_000);
  const cfg = parseRedisConfigFromEnv({ REDIS_URL: redis.url })!;
  const clientA = new RespRedisClient(cfg);
  const clientB = new RespRedisClient(cfg);

  // Neither limiter passes custom nowFn -> both rely solely on Redis server TIME
  const origDateNow = Date.now;
  try {
    const limiterA = new RedisRateLimiter({ client: clientA, keyPrefix: 'kdc:skew:', closeClientOnClose: false });
    const limiterB = new RedisRateLimiter({ client: clientB, keyPrefix: 'kdc:skew:', closeClientOnClose: false });

    // Container A thinks clock is 10 minutes behind; container B thinks clock is 10 minutes ahead
    Date.now = () => 1_750_000_000_000 - 600_000;
    assert.equal(await limiterA.isRateLimited('patient-ip', 10_000, 2), false);

    Date.now = () => 1_750_000_000_000 + 600_000;
    assert.equal(await limiterB.isRateLimited('patient-ip', 10_000, 2), false);

    // 3rd request blocked despite huge client clock skew because Redis server TIME is authoritative
    assert.equal(await limiterA.isRateLimited('patient-ip', 10_000, 2), true);

    // Advance Redis server TIME past window -> both allow again
    redis.setServerTimeMs(1_750_000_010_001);
    assert.equal(await limiterB.isRateLimited('patient-ip', 10_000, 2), false);
    await limiterA.close();
    await limiterB.close();
  } finally {
    Date.now = origDateNow;
    await clientA.close();
    await clientB.close();
    await redis.close();
  }
});

// ---------------------------------------------------------------------------
// AUD71-02 (LOC-01) — Strict multi-certificate PEM CA bundle validation
// ---------------------------------------------------------------------------

test('AUD71-02 (LOC-01): validates EVERY X.509 cert block in multi-PEM PG & Redis CA bundles', () => {
  const validBundle = `${tls.rootCertificates[0]}\n${tls.rootCertificates[1]}`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-aud71-pem-'));

  try {
    const caBundlePath = path.join(tmpDir, 'bundle.crt');
    fs.writeFileSync(caBundlePath, validBundle, 'utf8');

    const pgValid = parsePgConnectionConfigFromEnv({
      DATABASE_URL: 'postgresql://kdc_app:pw@db.example:6543/postgres',
      SUPABASE_DB_CA_PATH: caBundlePath,
    });
    assert.equal(pgValid.ssl.rejectUnauthorized, true);
    assert.equal((pgValid.ssl.ca.match(/BEGIN CERTIFICATE/g) ?? []).length, 2);

    const redisValid = parseRedisConfigFromEnv({
      REDIS_URL: 'rediss://:pw@redis.example:6380/0',
      REDIS_TLS_CA_CERT: validBundle.replace(/\r?\n/g, '\\n'),
    });
    assert.ok(redisValid?.tlsCaCert);

    // Cert #1 valid, Cert #2 malformed -> MUST reject (previous single-cert code silently passed!)
    const validPlusCorrupt = `${tls.rootCertificates[0]}\n-----BEGIN CERTIFICATE-----\nINVALID==\n-----END CERTIFICATE-----`;
    assert.throws(
      () =>
        parsePgConnectionConfigFromEnv({
          DATABASE_URL: 'postgresql://kdc_app:pw@db.example:6543/postgres',
          SUPABASE_DB_CA_CERT: validPlusCorrupt,
        }),
      (err: unknown) => err instanceof PgConfigurationError && /X\.509/.test(err.message),
    );
    assert.throws(
      () =>
        parseRedisConfigFromEnv({
          REDIS_URL: 'rediss://:pw@redis.example:6380/0',
          REDIS_TLS_CA_CERT: validPlusCorrupt,
        }),
      /X\.509 certificate validation/,
    );

    // Trailing truncated BEGIN marker -> rejected
    const danglingMarker = `${tls.rootCertificates[0]}\n-----BEGIN CERTIFICATE-----\ntruncated`;
    assert.throws(
      () =>
        parsePgConnectionConfigFromEnv({
          DATABASE_URL: 'postgresql://kdc_app:pw@db.example:6543/postgres',
          SUPABASE_DB_CA_CERT: danglingMarker,
        }),
      /malformed or unclosed PEM/,
    );
    assert.throws(
      () =>
        parseRedisConfigFromEnv({
          REDIS_URL: 'rediss://:pw@redis.example:6380/0',
          REDIS_TLS_CA_CERT: danglingMarker,
        }),
      /malformed or unclosed PEM/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AUD71-04 — Single unified shutdown deadline & honest timeout reporting
// ---------------------------------------------------------------------------

test('AUD71-04: resolveShutdownBudget & executeGracefulShutdown enforce single bounded deadline without false success', async () => {
  const warnings: string[] = [];
  const defaultBudget = resolveShutdownBudget({});
  assert.equal(defaultBudget.clampedToContainerLimit, false);
  assert.ok(defaultBudget.overallDeadlineMs <= MAX_CONTAINER_SHUTDOWN_BUDGET_MS);

  const clampedBudget = resolveShutdownBudget(
    { SHUTDOWN_DRAIN_TIMEOUT_MS: '25000', PG_SHUTDOWN_DRAIN_MS: '10000' },
    { onWarning: (m) => warnings.push(m) },
  );
  assert.equal(clampedBudget.clampedToContainerLimit, true);
  assert.equal(clampedBudget.overallDeadlineMs, MAX_CONTAINER_SHUTDOWN_BUDGET_MS);
  assert.ok(warnings.some((w) => w.includes('[CONFIG WARNING]')));

  // Simulate BOTH stalled Redis close and stalled DB close under a tight 120ms unified budget
  const logs: string[] = [];
  const warnMsgs: string[] = [];
  const startMs = Date.now();
  const report = await executeGracefulShutdown({
    budget: {
      overallDeadlineMs: 120,
      httpDrainTimeoutMs: 50,
      reservedTeardownMs: 70,
      clampedToContainerLimit: false,
    },
    provider: 'postgres',
    closeHttpServer: (cb) => setTimeout(cb, 10),
    closeRateLimiter: () => new Promise<void>(() => {}),
    closeDatabase: () => new Promise(() => {}),
    onLog: (m) => logs.push(m),
    onWarn: (m) => warnMsgs.push(m),
  });
  const elapsed = Date.now() - startMs;

  // Single deadline prevents serial stacking (finishes near 120ms, never 2x/3x)
  assert.ok(elapsed < 400, `Expected unified timeout near 120ms, got ${elapsed}ms`);
  assert.equal(report.dbClosed, false);
  assert.equal(report.redisClosed, false);
  assert.equal(report.redisTimedOut, true);
  assert.equal(report.dbTimedOut, true);
  assert.ok(logs.some((l) => l.includes('dbClosed=false') && l.includes('timedOut=true')));
  assert.ok(warnMsgs.some((w) => w.includes('[SHUTDOWN WARNING]')));

  // SQLite stalled checkpoint must never emit walCheckpointed=true
  const sqliteLogs: string[] = [];
  const sqliteReport = await executeGracefulShutdown({
    budget: {
      overallDeadlineMs: 90,
      httpDrainTimeoutMs: 30,
      reservedTeardownMs: 60,
      clampedToContainerLimit: false,
    },
    provider: 'sqlite',
    closeHttpServer: (cb) => cb(),
    closeDatabase: () => new Promise(() => {}),
    onLog: (m) => sqliteLogs.push(m),
    onWarn: (m) => warnMsgs.push(m),
  });
  assert.equal(sqliteReport.walCheckpointed, false);
  assert.equal(sqliteReport.dbClosed, false);
  assert.ok(sqliteLogs.some((l) => l.includes('walCheckpointed=false') && l.includes('timedOut=true')));
});

// ---------------------------------------------------------------------------
// AUD71-05 — Explicit env dependency injection & purgeExpiredRecords(nowMs)
// ---------------------------------------------------------------------------

test('AUD71-05: env injection & nowMs overrides operate independently of process.env mutations', async () => {
  const prevDays = process.env.BOOKING_RETENTION_DAYS;
  const prevIpSecret = process.env.IP_HASH_SECRET;
  const prevDocWrite = process.env.DOCTOR_PAYMENT_WRITE_ENABLED;

  process.env.BOOKING_RETENTION_DAYS = '365';
  process.env.IP_HASH_SECRET = 'process-global-secret';
  process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'false';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-aud71-di-'));
  const sqliteA = path.join(tmpDir, 'a.sqlite');
  const sqliteB = path.join(tmpDir, 'b.sqlite');

  try {
    // 1. Custom env isolated from process.env
    assert.equal(getRetentionDays({ BOOKING_RETENTION_DAYS: '14' }), 14);
    assert.equal(getPgRetentionDays({ BOOKING_RETENTION_DAYS: '30' }), 30);

    const hashA = computeIpHashCandidates('203.0.113.5', { IP_HASH_SECRET: 'tenant-secret-A' });
    const hashGlobal = computeIpHashCandidates('203.0.113.5');
    assert.notEqual(hashA.writeHash, hashGlobal.writeHash);

    // 2. SqliteDatabaseRuntime honors injected env + explicit nowMs cutoff
    const rtA = new SqliteDatabaseRuntime({
      env: {
        BOOKINGS_DB_PATH: sqliteA,
        BOOKING_RETENTION_DAYS: '10',
        IP_HASH_SECRET: 'sqlite-a-ip-secret',
      },
    });
    try {
      const initSummary = await rtA.init({ runStartupPurge: false });
      assert.equal(initSummary.retentionDays, 10);
      assert.equal(initSummary.sanitizedTarget, 'a.sqlite');
      const futureCutoff = Date.UTC(2030, 0, 1);
      assert.equal(await rtA.purgeExpiredRecords(futureCutoff), 0);
      await rtA.close();

      const metaB = initBookingsDb({
        env: { BOOKINGS_DB_PATH: sqliteB, BOOKING_RETENTION_DAYS: '7' },
        runRetentionPurge: false,
      });
      assert.equal(metaB.dbPath, path.resolve(sqliteB));
      const purgedDirect = purgeExpiredRecords({
        nowMs: futureCutoff,
        env: { BOOKINGS_DB_PATH: sqliteB, BOOKING_RETENTION_DAYS: '7' },
      });
      assert.equal(purgedDirect, 0);
      closeBookingsDb();
    } finally {
      await rtA.close();
    }

    // 3. PostgresPortalRepository honors injected DOCTOR_PAYMENT_WRITE_ENABLED env cleanly
    const doctorPassHash = hashPasswordScrypt('DocPass#2026');
    const mockPool: PgPoolLike = {
      on() {
        return this;
      },
      async query(textOrConfig) {
        const sql = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
        if (sql.includes('FROM public.portal_accounts')) {
          return {
            rows: [
              {
                id: 'acct-doc-di',
                role: 'doctor',
                username: 'dr.saravan',
                email: null,
                display_name: 'Dr. Saravan',
                password_hash: doctorPassHash,
                permissions_json: '{}',
                active: true,
                created_at: '2026-01-01T00:00:00Z',
                updated_at: '2026-01-01T00:00:00Z',
              },
            ],
          };
        }
        return { rows: [] };
      },
      async connect() {
        throw new Error('not used');
      },
      async end() {},
    };

    const docRepoEnabled = new PostgresPortalRepository(() => mockPool, undefined, {
      DOCTOR_PAYMENT_WRITE_ENABLED: 'true',
    });
    const docRepoDisabled = new PostgresPortalRepository(() => mockPool, undefined, {
      DOCTOR_PAYMENT_WRITE_ENABLED: 'false',
    });
    const enabledAuth = await docRepoEnabled.authenticatePortalAccount('doctor', 'dr.saravan', 'DocPass#2026');
    const disabledAuth = await docRepoDisabled.authenticatePortalAccount('doctor', 'dr.saravan', 'DocPass#2026');
    assert.equal(enabledAuth.ok, true);
    assert.equal(disabledAuth.ok, true);
    assert.equal(enabledAuth.ok && enabledAuth.account.permissions.canRecordPayments, true);
    assert.equal(disabledAuth.ok && disabledAuth.account.permissions.canRecordPayments, false);

    // 4. PostgresBookingRepository & PostgresDatabaseRuntime constructor injection compiles and uses env
    const bookingRepo = new PostgresBookingRepository(() => mockPool, undefined, {
      IP_HASH_SECRET: 'custom-pg-ip-key',
    });
    assert.ok(bookingRepo);
    const pgRuntime = new PostgresDatabaseRuntime({
      env: {
        DATABASE_URL: 'postgresql://kdc_app:pw@127.0.0.1:6543/postgres',
        SUPABASE_DB_CA_CERT: tls.rootCertificates[0],
      },
    });
    assert.ok(pgRuntime);
  } finally {
    closeBookingsDb();
    if (prevDays === undefined) delete process.env.BOOKING_RETENTION_DAYS;
    else process.env.BOOKING_RETENTION_DAYS = prevDays;
    if (prevIpSecret === undefined) delete process.env.IP_HASH_SECRET;
    else process.env.IP_HASH_SECRET = prevIpSecret;
    if (prevDocWrite === undefined) delete process.env.DOCTOR_PAYMENT_WRITE_ENABLED;
    else process.env.DOCTOR_PAYMENT_WRITE_ENABLED = prevDocWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// AUD71-07 — Build-time vs runtime PUBLIC_APP_URL canonical origin enforcement
// ---------------------------------------------------------------------------

test('AUD71-07: detects and rejects build/runtime PUBLIC_APP_URL canonical origin mismatch while preserving runtime template injection', () => {
  const sourceIndex = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');
  assert.ok(sourceIndex.includes('__PUBLIC_APP_URL__'));

  // Build without PUBLIC_APP_URL leaves runtime placeholder intact
  const runtimeTemplateHtml = injectBuildPublicUrlIntoHtml(
    sourceIndex,
    validatePublicAppUrl(undefined, { context: 'build', isProduction: true }),
  );
  assert.equal(inspectHtmlBuiltOrigin(runtimeTemplateHtml).hasRuntimePlaceholder, true);
  assert.doesNotThrow(() =>
    assertBuiltHtmlMatchesRuntimeUrl(runtimeTemplateHtml, {
      runtimePublicAppUrl: 'https://clinic.example',
      isProduction: true,
    }),
  );

  // Build WITH PUBLIC_APP_URL embeds origin + meta marker
  const bakedOrigin = validatePublicAppUrl('https://staging.clinic.example/', { context: 'build' });
  assert.equal(bakedOrigin, 'https://staging.clinic.example');
  const bakedHtml = injectBuildPublicUrlIntoHtml(sourceIndex, bakedOrigin);
  assert.equal(inspectHtmlBuiltOrigin(bakedHtml).metaOrigin, 'https://staging.clinic.example');
  assert.equal(inspectHtmlBuiltOrigin(bakedHtml).canonicalOrigin, 'https://staging.clinic.example');

  // Matching runtime URL succeeds
  assert.doesNotThrow(() =>
    assertBuiltHtmlMatchesRuntimeUrl(bakedHtml, {
      runtimePublicAppUrl: 'https://staging.clinic.example',
      isProduction: true,
    }),
  );

  // Mismatched runtime URL fails loudly!
  assert.throws(
    () =>
      assertBuiltHtmlMatchesRuntimeUrl(bakedHtml, {
        runtimePublicAppUrl: 'https://prod.clinic.example',
        isProduction: true,
      }),
    /does not match runtime PUBLIC_APP_URL/,
  );

  // Malformed build URL fails loudly instead of silently passing
  assert.throws(
    () => validatePublicAppUrl('not a url', { context: 'build' }),
    /malformed/,
  );
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim() || '';
const liveTestCaPath = process.env.SUPABASE_DB_CA_PATH?.trim() || '';
const liveTestCaCert = process.env.SUPABASE_DB_CA_CERT?.trim() || '';

test(
  'AUD71-01/05 (Live PG18 kdc_app): PostgresDatabaseRuntime with injected env + Redis ACL probe operates end-to-end',
  { skip: !liveTestDbUrl || (!liveTestCaPath && !liveTestCaCert) },
  async () => {
    const redis = await startControllableResp2Redis({ password: 'pg-redis-live#2026' });
    const runtimeInit = createDatabaseRuntime({
      env: {
        ...process.env,
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveTestDbUrl,
        BOOKING_RETENTION_DAYS: '90',
        RETENTION_ENABLED: 'false',
      },
    });
    const rl = createRateLimiterFromEnv(
      { REDIS_URL: redis.url, REDIS_KEY_PREFIX: 'kdc:livepg:' },
      { isProduction: true },
    );

    try {
      await runtimeInit.init({ runStartupPurge: false });
      await rl.verifyConnectivity();
      assert.equal(await rl.rateLimiter.isRateLimited('live-pg-check', 10_000, 3), false);
      const hc = await runtimeInit.checkHealth();
      assert.equal(hc.ok, true);
    } finally {
      await rl.rateLimiter.close();
      await runtimeInit.close();
      await redis.close();
    }
  },
);
