import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { closeBookingsDb, getSharedSqliteDb, initBookingsDb } from '../server/bookingsDb.ts';
import { initializeDatabaseRuntime } from '../server/db/index.ts';
import { PostgresDatabaseRuntime } from '../server/db/postgres/PostgresDatabaseRuntime.ts';
import { parseMigrationPgConfig } from '../server/migration/migrateSqliteToPostgres.ts';
import {
  createManagedPgPool,
  executePgQuery,
  parsePgConnectionConfigFromEnv,
  type PgClientLike,
  type PgPoolLike,
} from '../server/pgConnection.ts';
import {
  REQUIRED_CLINIC_TABLES,
  REQUIRED_COLUMN_TYPES,
  type PgQueryResultRow,
} from '../server/pgSchemaVerify.ts';
import {
  createRateLimiterFromEnv,
  parseRedisConfigFromEnv,
  RedisRateLimiter,
  RespRedisClient,
} from '../server/rateLimiter.ts';
import {
  isRetentionEnabledFromEnv,
  RedisRetentionLeaseCoordinator,
  RetentionScheduler,
} from '../server/retentionScheduler.ts';

const TEST_DESK_PASSCODE = 'stage7-desk-pass-2026';
const TEST_DESK_SECRET = 'd'.repeat(48);
const TEST_PDF_SECRET = 'p'.repeat(48);
const TEST_PORTAL_SECRET = 'k'.repeat(48);

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function findOpenSslBinary(): string | null {
  const candidates = [
    'openssl',
    'C:\\Program Files\\Git\\usr\\bin\\openssl.exe',
    'C:\\Program Files\\PostgreSQL\\18\\bin\\openssl.exe',
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore' });
      return bin;
    } catch {
      // Try next binary location
    }
  }
  return null;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Could not obtain free port')));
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
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers: options.headers,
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
      throw new Error(`Child exited early (${child.exitCode}). Logs:\n${logsRef.join('')}`);
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) return;
    } catch {
      // Server still starting
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for /healthz on ${port}.\nLogs:\n${logsRef.join('')}`);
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
 * Lightweight configurable RESP2 server (TCP or TLS) supporting `AUTH`, `PING`, `QUIT`,
 * `SET ... PX ... NX`, `DEL`, retention Lua scripts, optional per-command delay (for concurrency tests),
 * and optional cluster `-MOVED` simulation.
 */
async function startMockResp2Redis(options: {
  password?: string;
  nowFn?: () => number;
  tlsOptions?: tls.TlsOptions;
  delayOnEvalMs?: number;
  movedRedirectOnEval?: boolean;
} = {}): Promise<{
  port: number;
  kvEntries: () => Map<string, { value: string; expiresAt: number }>;
  close: () => Promise<void>;
}> {
  const nowFn = options.nowFn ?? (() => Date.now());
  const kv = new Map<string, { value: string; expiresAt: number }>();
  const zsets = new Map<string, Map<string, number>>();
  const zsetExpiry = new Map<string, number>();

  function pruneExpired(key: string): void {
    const now = nowFn();
    const entry = kv.get(key);
    if (entry && entry.expiresAt <= now) {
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

  const sockets = new Set<net.Socket>();
  const handleSocket = (socket: net.Socket) => {
    sockets.add(socket);
    let authed = !options.password;
    let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

    socket.on('error', () => sockets.delete(socket));
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      void (async () => {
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
            if (options.delayOnEvalMs) {
              await new Promise((r) => setTimeout(r, options.delayOnEvalMs));
            }
            if (socket.destroyed) return;
            if (options.movedRedirectOnEval) {
              socket.write('-MOVED 3999 127.0.0.1:6380\r\n');
              continue;
            }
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
            if (script.includes('EXISTS')) {
              const [lockKey, cooldownKey] = keys;
              const [ownerToken, ttlStr] = args;
              pruneExpired(cooldownKey);
              if (kv.has(cooldownKey)) {
                socket.write(':-1\r\n');
                continue;
              }
              pruneExpired(lockKey);
              if (!kv.has(lockKey)) {
                kv.set(lockKey, { value: ownerToken, expiresAt: nowFn() + Number(ttlStr) });
                socket.write(':1\r\n');
              } else {
                socket.write(':0\r\n');
              }
              continue;
            }
            if (script.includes('cooldown')) {
              const [lockKey, cooldownKey] = keys;
              const [ownerToken, cdStr] = args;
              const cooldownMs = Number(cdStr);
              pruneExpired(lockKey);
              if (kv.get(lockKey)?.value === ownerToken) {
                if (cooldownMs > 0) {
                  kv.set(cooldownKey, { value: ownerToken, expiresAt: nowFn() + cooldownMs });
                }
                kv.delete(lockKey);
                socket.write(':1\r\n');
              } else {
                if (cooldownMs > 0 && !kv.has(cooldownKey)) {
                  kv.set(cooldownKey, { value: ownerToken, expiresAt: nowFn() + cooldownMs });
                }
                socket.write(':0\r\n');
              }
              continue;
            }
            if (script.includes("redis.call('DEL'")) {
              const [lockKey] = keys;
              const [ownerToken] = args;
              pruneExpired(lockKey);
              if (kv.get(lockKey)?.value === ownerToken) {
                kv.delete(lockKey);
                socket.write(':1\r\n');
              } else {
                socket.write(':0\r\n');
              }
              continue;
            }
          }
          socket.write(`-ERR unsupported command ${cmd}\r\n`);
        }
      })();
    });
  };

  const server = options.tlsOptions
    ? tls.createServer(options.tlsOptions, handleSocket)
    : net.createServer(handleSocket);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;

  return {
    port,
    kvEntries: () => kv,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function generateTestPki(opensslBin: string, outDir: string): {
  caCertPath: string;
  caCertPem: string;
  otherCaCertPem: string;
  serverKeyPem: string;
  serverCertPem: string;
  wrongHostKeyPem: string;
  wrongHostCertPem: string;
} {
  const childSslEnv = { ...process.env };
  delete childSslEnv.OPENSSL_CONF;
  const runSsl = (args: string[]) =>
    execFileSync(opensslBin, args, {
      cwd: outDir,
      env: childSslEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

  const caCfg = path.join(outDir, 'ca.cnf');
  fs.writeFileSync(
    caCfg,
    '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = v3_ca\n[dn]\nCN = KDC Stage7 Test CA\n[v3_ca]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
    'utf8',
  );
  const otherCaCfg = path.join(outDir, 'other-ca.cnf');
  fs.writeFileSync(
    otherCaCfg,
    '[req]\nprompt = no\ndistinguished_name = dn\nx509_extensions = v3_ca\n[dn]\nCN = KDC Unrelated CA\n[v3_ca]\nbasicConstraints = critical,CA:TRUE\nkeyUsage = critical,keyCertSign,cRLSign\nsubjectKeyIdentifier = hash\n',
    'utf8',
  );

  const caKeyPath = path.join(outDir, 'ca.key');
  const caCertPath = path.join(outDir, 'ca.crt');
  const otherCaKeyPath = path.join(outDir, 'other-ca.key');
  const otherCaCertPath = path.join(outDir, 'other-ca.crt');

  runSsl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-config', caCfg, '-keyout', caKeyPath, '-out', caCertPath,
    '-days', '2',
  ]);
  runSsl([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-config', otherCaCfg, '-keyout', otherCaKeyPath, '-out', otherCaCertPath,
    '-days', '2',
  ]);

  const sanCfg = path.join(outDir, 'san.cnf');
  fs.writeFileSync(
    sanCfg,
    '[req]\nprompt = no\ndistinguished_name = dn\nreq_extensions = ext\n[dn]\nCN = localhost\n[ext]\nsubjectAltName = IP:127.0.0.1,DNS:localhost\n',
    'utf8',
  );
  const srvKeyPath = path.join(outDir, 'server.key');
  const srvCsrPath = path.join(outDir, 'server.csr');
  const srvCrtPath = path.join(outDir, 'server.crt');
  runSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', srvKeyPath, '-out', srvCsrPath, '-config', sanCfg]);
  runSsl([
    'x509', '-req', '-in', srvCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath,
    '-CAcreateserial', '-out', srvCrtPath, '-days', '2', '-extensions', 'ext', '-extfile', sanCfg,
  ]);

  const wrongCfg = path.join(outDir, 'wrong.cnf');
  fs.writeFileSync(
    wrongCfg,
    '[req]\nprompt = no\ndistinguished_name = dn\nreq_extensions = ext\n[dn]\nCN = wrong-host.example\n[ext]\nsubjectAltName = DNS:wrong-host.example\n',
    'utf8',
  );
  const wrongKeyPath = path.join(outDir, 'wrong.key');
  const wrongCsrPath = path.join(outDir, 'wrong.csr');
  const wrongCrtPath = path.join(outDir, 'wrong.crt');
  runSsl(['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', wrongKeyPath, '-out', wrongCsrPath, '-config', wrongCfg]);
  runSsl([
    'x509', '-req', '-in', wrongCsrPath, '-CA', caCertPath, '-CAkey', caKeyPath,
    '-CAcreateserial', '-out', wrongCrtPath, '-days', '2', '-extensions', 'ext', '-extfile', wrongCfg,
  ]);

  return {
    caCertPath,
    caCertPem: fs.readFileSync(caCertPath, 'utf8'),
    otherCaCertPem: fs.readFileSync(otherCaCertPath, 'utf8'),
    serverKeyPem: fs.readFileSync(srvKeyPath, 'utf8'),
    serverCertPem: fs.readFileSync(srvCrtPath, 'utf8'),
    wrongHostKeyPem: fs.readFileSync(wrongKeyPath, 'utf8'),
    wrongHostCertPem: fs.readFileSync(wrongCrtPath, 'utf8'),
  };
}

// ---------------------------------------------------------------------------
// Phase 1 — Retention correctness (STG-AUD-01, STG-AUD-02)
// ---------------------------------------------------------------------------

test('Phase 1: RETENTION_ENABLED=false disables startup purge in SqliteDatabaseRuntime and PostgresDatabaseRuntime', async () => {
  assert.equal(isRetentionEnabledFromEnv({ RETENTION_ENABLED: 'false' }), false);
  assert.equal(isRetentionEnabledFromEnv({ RETENTION_ENABLED: '0' }), false);
  assert.equal(isRetentionEnabledFromEnv({ RETENTION_ENABLED: 'off' }), false);
  assert.equal(isRetentionEnabledFromEnv({}), true);

  // 1. SQLite runtime with pre-seeded expired appointment
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s7-ret-sqlite-'));
  const dbPath = path.join(tmpDir, 'retention.sqlite');
  try {
    process.env.BOOKINGS_DB_PATH = dbPath;
    initBookingsDb({ runRetentionPurge: false });
    const rawDb = getSharedSqliteDb();
    rawDb
      .prepare(
        `INSERT INTO appointments (
           id, status, patient_name, patient_phone, visit_reason, visit_date,
           time_slot, slot_start_minutes, notes, slip_code, slip_expires_at,
           created_at, updated_at
         ) VALUES (?, 'confirmed', 'Old Unpaid', '9876543210', 'Checkup', '2020-01-01',
                   '9:30 AM – 10:00 AM', 570, '', 's7_old_slip', ?, ?, ?)`,
      )
      .run('kdc-s7-old-1', Date.now() + 86_400_000, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');
    closeBookingsDb();

    // Initialize with RETENTION_ENABLED=false -> must NOT purge
    const disabledInit = await initializeDatabaseRuntime({
      env: {
        NODE_ENV: 'test',
        DATABASE_PROVIDER: 'sqlite',
        BOOKINGS_DB_PATH: dbPath,
        BOOKING_RETENTION_DAYS: '90',
        RETENTION_ENABLED: 'false',
      },
    });
    assert.equal(disabledInit.summary.purgedCount, 0);
    const preserved = await disabledInit.runtime.bookings.listAppointments({
      scope: 'all',
      date: '2026-12-14',
    });
    assert.equal(preserved.some((a) => a.id === 'kdc-s7-old-1'), true);
    await disabledInit.runtime.close();

    // Initialize with RETENTION_ENABLED=true -> purges the expired unpaid appointment
    const enabledInit = await initializeDatabaseRuntime({
      env: {
        NODE_ENV: 'test',
        DATABASE_PROVIDER: 'sqlite',
        BOOKINGS_DB_PATH: dbPath,
        BOOKING_RETENTION_DAYS: '90',
        RETENTION_ENABLED: 'true',
      },
    });
    assert.equal(enabledInit.summary.purgedCount, 1);
    const remaining = await enabledInit.runtime.bookings.listAppointments({
      scope: 'all',
      date: '2026-12-14',
    });
    assert.equal(remaining.some((a) => a.id === 'kdc-s7-old-1'), false);
    await enabledInit.runtime.close();

    // 2. PostgresDatabaseRuntime mock verifying runStartupPurge / RETENTION_ENABLED=false + advisory lock
    const executedSql: string[] = [];
    class MockPgPool implements PgPoolLike {
      on(): this {
        return this;
      }
      async end(): Promise<void> {}
      async query(sql: string | { text: string }) {
        const text = typeof sql === 'string' ? sql : sql.text;
        executedSql.push(text);
        return { rows: [] };
      }
      async connect(): Promise<PgClientLike> {
        return {
          query: async (sql: string | { text: string }) => {
            const text = typeof sql === 'string' ? sql : sql.text;
            executedSql.push(text);
            if (text.includes('information_schema.tables')) {
              return {
                rows: REQUIRED_CLINIC_TABLES.map((table_name) => ({ table_name })),
              };
            }
            if (text.includes('information_schema.columns')) {
              const rows: PgQueryResultRow[] = [];
              for (const [table, cols] of Object.entries(REQUIRED_COLUMN_TYPES)) {
                for (const [col, types] of Object.entries(cols)) {
                  rows.push({ table_name: table, column_name: col, data_type: types[0] });
                }
              }
              return { rows };
            }
            if (text.includes('pg_class c')) {
              return {
                rows: REQUIRED_CLINIC_TABLES.map((table_name) => ({
                  table_name,
                  rls_enabled: true,
                  owner_name: 'postgres',
                })),
              };
            }
            if (text.includes('pg_indexes')) {
              return {
                rows: [
                  {
                    indexname: 'idx_appointments_active_slot',
                    indexdef:
                      "CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes) WHERE (status = 'confirmed'::text)",
                  },
                ],
              };
            }
            if (text.includes('pg_try_advisory_xact_lock')) {
              return { rows: [{ acquired: true }] };
            }
            if (text.includes('DELETE FROM public.appointments')) {
              return { rows: [{ id: 'purged-1' }] };
            }
            return { rows: [] };
          },
          release: () => {},
        };
      }
    }

    const validCa = tls.rootCertificates[0];
    const pgDisabled = new PostgresDatabaseRuntime({
      env: {
        DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        SUPABASE_DB_CA_CERT: validCa,
        RETENTION_ENABLED: 'false',
      },
      enforceLeastPrivilege: false,
      verifyPortalTables: false,
      PoolConstructor: MockPgPool as unknown as new (cfg: Record<string, unknown>) => PgPoolLike,
    });
    const pgDisabledSummary = await pgDisabled.init();
    assert.equal(pgDisabledSummary.purgedCount, 0);
    assert.equal(
      executedSql.some((q) => q.includes('DELETE FROM public.appointments') || q.includes('pg_try_advisory_xact_lock')),
      false,
      'Postgres init must not run retention queries when RETENTION_ENABLED=false',
    );
    await pgDisabled.close();

    executedSql.length = 0;
    const pgDeferred = new PostgresDatabaseRuntime({
      env: {
        DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        SUPABASE_DB_CA_CERT: validCa,
        RETENTION_ENABLED: 'true',
      },
      enforceLeastPrivilege: false,
      verifyPortalTables: false,
      PoolConstructor: MockPgPool as unknown as new (cfg: Record<string, unknown>) => PgPoolLike,
    });
    const pgDeferredSummary = await pgDeferred.init({ runStartupPurge: false });
    assert.equal(pgDeferredSummary.purgedCount, 0);
    assert.equal(
      executedSql.some((q) => q.includes('DELETE FROM public.appointments')),
      false,
      'Postgres init({ runStartupPurge: false }) must defer purging to RetentionScheduler',
    );
    const explicitPurged = await pgDeferred.purgeExpiredRecords();
    assert.equal(explicitPurged, 1);
    assert.ok(executedSql.some((q) => q.includes('pg_try_advisory_xact_lock(4, 194827361)')));
    assert.ok(
      executedSql.some(
        (q) =>
          q.includes('DELETE FROM public.appointments') &&
          q.includes('SELECT 1 FROM public.payments'),
      ),
    );
    await pgDeferred.close();
  } finally {
    delete process.env.BOOKINGS_DB_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Phase 1: Rolling restarts share Redis cooldown, recover after failed purge, and expire cleanly', async () => {
  let fakeNow = 1_700_000_000_000;
  const redisSrv = await startMockResp2Redis({
    password: 's7-redis-password',
    nowFn: () => fakeNow,
  });
  const redisClient = new RespRedisClient(
    {
      host: '127.0.0.1',
      port: redisSrv.port,
      useTls: false,
      db: 0,
      password: 's7-redis-password',
      username: 'default',
      keyPrefix: 'kdc_s7_test:',
      maxConnections: 4,
      sanitizedTarget: `127.0.0.1:${redisSrv.port}/0`,
    },
    { commandTimeoutMs: 1500 },
  );

  try {
    let purgeCalls = 0;
    let shouldFailNext = true;

    // 1. First instance fails -> must abort lock and NOT set cooldown
    const coordinator = new RedisRetentionLeaseCoordinator(redisClient, 'kdc_s7_test:');
    const schedA = new RetentionScheduler({
      enabled: true,
      cooldownMs: 5000,
      leaseCoordinator: coordinator,
      onError: () => {},
      purgeFn: async () => {
        purgeCalls += 1;
        if (shouldFailNext) {
          shouldFailNext = false;
          throw new Error('Transient purge failure');
        }
        return 2;
      },
    });
    const failedRes = await schedA.runOnce();
    assert.equal(failedRes.status, 'failed');
    assert.equal(purgeCalls, 1);

    // 2. Immediate retry succeeds and sets cooldown
    const retryRes = await schedA.runOnce();
    assert.deepEqual(retryRes, { status: 'executed', purgedCount: 2 });
    assert.equal(purgeCalls, 2);

    // 3. Simulated rolling restart (brand new scheduler instance B) skips due to cooldown
    const schedB = new RetentionScheduler({
      enabled: true,
      cooldownMs: 5000,
      leaseCoordinator: new RedisRetentionLeaseCoordinator(redisClient, 'kdc_s7_test:'),
      onError: () => {},
      purgeFn: async () => {
        purgeCalls += 1;
        return 1;
      },
    });
    const rollingRestartRes = await schedB.runOnce();
    assert.deepEqual(rollingRestartRes, { status: 'skipped_cooldown' });
    assert.equal(purgeCalls, 2, 'Rolling restart must not re-run purge within Redis cooldown window');

    // 4. Disabled scheduler ignores runOnce
    const schedDisabled = new RetentionScheduler({
      enabled: false,
      cooldownMs: 5000,
      leaseCoordinator: coordinator,
      purgeFn: async () => {
        purgeCalls += 1;
        return 99;
      },
    });
    assert.deepEqual(await schedDisabled.runOnce(), { status: 'disabled' });
    assert.equal(purgeCalls, 2);

    // 5. After cooldown expires, instance C executes again
    fakeNow += 5500;
    const schedC = new RetentionScheduler({
      enabled: true,
      cooldownMs: 5000,
      leaseCoordinator: new RedisRetentionLeaseCoordinator(redisClient, 'kdc_s7_test:'),
      purgeFn: async () => {
        purgeCalls += 1;
        return 3;
      },
    });
    const expiredRes = await schedC.runOnce();
    assert.deepEqual(expiredRes, { status: 'executed', purgedCount: 3 });
    assert.equal(purgeCalls, 3);
  } finally {
    await redisClient.close();
    await redisSrv.close();
  }
});

test('Phase 1 (live server.ts): RETENTION_ENABLED=false preserves records and rolling restarts obey Redis cooldown', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s7-live-ret-'));
  const dbPath = path.join(tmpDir, 'live-retention.sqlite');
  const redisSrv = await startMockResp2Redis({ password: 'live-redis-secret' });

  const seedExpiredRow = (id: string, slip: string) => {
    const db = new DatabaseSync(dbPath);
    db.prepare(
      `INSERT INTO appointments (
         id, status, patient_name, patient_phone, visit_reason, visit_date,
         time_slot, slot_start_minutes, notes, slip_code, slip_expires_at,
         created_at, updated_at
       ) VALUES (?, 'confirmed', 'Live Retention', '9876543210', 'Checkup', '2020-01-01',
                 '9:30 AM – 10:00 AM', 570, '', ?, ?, ?, ?)`,
    ).run(id, slip, Date.now() + 86_400_000, '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z');
    db.close();
  };

  try {
    // Prepare schema first via initBookingsDb then reopen with server.ts
    process.env.BOOKINGS_DB_PATH = dbPath;
    initBookingsDb({ runRetentionPurge: false });
    closeBookingsDb();
    delete process.env.BOOKINGS_DB_PATH;
    seedExpiredRow('kdc-live-s7-1', 'slip_s7_1');

    const baseEnv = {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PUBLIC_APP_URL: 'https://clinic.example',
      BOOKINGS_DB_PATH: dbPath,
      BOOKING_RETENTION_DAYS: '90',
      REDIS_URL: `redis://:${encodeURIComponent('live-redis-secret')}@127.0.0.1:${redisSrv.port}`,
      CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
      DESK_SESSION_SECRET: TEST_DESK_SECRET,
      PDF_SIGNING_SECRET: TEST_PDF_SECRET,
      PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
      MFA_ENCRYPTION_KEY: 'stage7-mfa-key-12345678901234567890123',
    };

    // Boot 1: RETENTION_ENABLED=false -> must NOT purge
    const p1 = await getFreePort();
    const logs1: string[] = [];
    const c1 = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: { ...baseEnv, PORT: String(p1), RETENTION_ENABLED: 'false' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    c1.stdout.on('data', (d) => logs1.push(d.toString()));
    c1.stderr.on('data', (d) => logs1.push(d.toString()));
    try {
      await waitForHealthz(p1, c1, logs1);
    } finally {
      await stopChildGracefully(c1);
    }
    assert.ok(logs1.join('').includes('purged 0 expired records, retention=disabled'));

    // Confirm row still present
    let verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    let countRow = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM appointments WHERE id = ?').get('kdc-live-s7-1') as { cnt: number };
    verifyDb.close();
    assert.equal(countRow.cnt, 1);

    // Boot 2: RETENTION_ENABLED=true -> purges kdc-live-s7-1 and establishes Redis cooldown
    const p2 = await getFreePort();
    const logs2: string[] = [];
    const c2 = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: { ...baseEnv, PORT: String(p2), RETENTION_ENABLED: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    c2.stdout.on('data', (d) => logs2.push(d.toString()));
    c2.stderr.on('data', (d) => logs2.push(d.toString()));
    try {
      await waitForHealthz(p2, c2, logs2);
    } finally {
      await stopChildGracefully(c2);
    }
    assert.ok(logs2.join('').includes('purged 1 expired records, retention=executed'));

    // Seed another old row then do Boot 3 (rolling restart) -> must see retention=skipped_cooldown!
    seedExpiredRow('kdc-live-s7-2', 'slip_s7_2');
    const p3 = await getFreePort();
    const logs3: string[] = [];
    const c3 = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: { ...baseEnv, PORT: String(p3), RETENTION_ENABLED: 'true' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    c3.stdout.on('data', (d) => logs3.push(d.toString()));
    c3.stderr.on('data', (d) => logs3.push(d.toString()));
    try {
      await waitForHealthz(p3, c3, logs3);
    } finally {
      await stopChildGracefully(c3);
    }
    assert.ok(logs3.join('').includes('purged 0 expired records, retention=skipped_cooldown'));

    verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    countRow = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM appointments WHERE id = ?').get('kdc-live-s7-2') as { cnt: number };
    verifyDb.close();
    assert.equal(countRow.cnt, 1, 'Rolling restart within Redis cooldown must skip startup purge');
  } finally {
    delete process.env.BOOKINGS_DB_PATH;
    await redisSrv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Phase 2 — SQLite WAL shutdown correctness (STG-AUD-03)
// ---------------------------------------------------------------------------

test('Phase 2: SQLite closeBookingsDb checks busy/log/checkpointed and WAL bytes accurately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s7-wal-'));
  const cleanDbPath = path.join(tmpDir, 'clean.sqlite');
  const busyDbPath = path.join(tmpDir, 'busy.sqlite');
  const damagedDbPath = path.join(tmpDir, 'damaged.sqlite');

  try {
    // 1. Clean truncation without readers
    process.env.BOOKINGS_DB_PATH = cleanDbPath;
    initBookingsDb({ runRetentionPurge: false });
    getSharedSqliteDb()
      .prepare('INSERT INTO desk_config (key, value, updated_at) VALUES (?, ?, ?)')
      .run('wal_test', 'ok', new Date().toISOString());
    const cleanRes = closeBookingsDb();
    assert.equal(cleanRes.closed, true);
    assert.equal(cleanRes.walBusy, false);
    assert.equal(cleanRes.checkpointed, true);
    assert.equal(cleanRes.walRemainingBytes, 0);

    // 2. External reader holding a snapshot lock while a write creates WAL frames -> busy=true, checkpointed=false
    process.env.BOOKINGS_DB_PATH = busyDbPath;
    initBookingsDb({ runRetentionPurge: false });
    const extReader = new DatabaseSync(busyDbPath);
    try {
      extReader.exec('BEGIN; SELECT COUNT(*) FROM appointments;');
      // Write after reader opened snapshot -> new WAL frames cannot be truncated past reader mark
      getSharedSqliteDb()
        .prepare('INSERT INTO desk_config (key, value, updated_at) VALUES (?, ?, ?)')
        .run('wal_busy_write', '1', new Date().toISOString());
      const busyRes = closeBookingsDb();
      assert.equal(busyRes.closed, true);
      assert.equal(busyRes.walBusy, true);
      assert.equal(busyRes.checkpointed, false);
    } finally {
      try {
        extReader.exec('COMMIT;');
      } catch {
        // ignore
      }
      extReader.close();
    }

    // 3. Shutdown failure when handle is already closed / inaccessible
    process.env.BOOKINGS_DB_PATH = damagedDbPath;
    initBookingsDb({ runRetentionPurge: false });
    getSharedSqliteDb().close();
    const damagedRes = closeBookingsDb();
    assert.equal(damagedRes.closed, false);
    assert.equal(damagedRes.checkpointed, false);

    // 4. Full server.ts SIGTERM path logs truthful walCheckpointed=false when external reader blocks truncation
    const sigDbPath = path.join(tmpDir, 'sigterm-busy.sqlite');
    process.env.BOOKINGS_DB_PATH = sigDbPath;
    initBookingsDb({ runRetentionPurge: false });
    closeBookingsDb();
    delete process.env.BOOKINGS_DB_PATH;

    const sigReader = new DatabaseSync(sigDbPath);
    try {
      sigReader.exec('BEGIN; SELECT COUNT(*) FROM appointments;');
      // Write a frame before shutdown or let portal startup/config write frames; write explicitly here to guarantee >0 frames after reader BEGIN
      const port = await getFreePort();
      const logs: string[] = [];
      const sigScript = `
        import { startServer } from './server.ts';
        import { getSharedSqliteDb } from './server/bookingsDb.ts';
        await startServer();
        getSharedSqliteDb().prepare('INSERT INTO desk_config (key, value, updated_at) VALUES (?, ?, ?)').run('after_reader', '1', new Date().toISOString());
        process.emit('SIGTERM');
      `;
      const exitCode = await new Promise<number | null>((resolve) => {
        const child = spawn(
          process.execPath,
          [getTsxCliPath(), '--input-type=module', '-e', sigScript],
          {
            env: {
              ...process.env,
              NODE_ENV: 'production',
              HOST: '127.0.0.1',
              PORT: String(port),
              PUBLIC_APP_URL: 'https://clinic.example',
              BOOKINGS_DB_PATH: sigDbPath,
              RATE_LIMIT_ALLOW_MEMORY: 'true',
              DEPLOYMENT_TOPOLOGY: 'single-instance',
              CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
              DESK_SESSION_SECRET: TEST_DESK_SECRET,
              PDF_SIGNING_SECRET: TEST_PDF_SECRET,
              PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
              MFA_ENCRYPTION_KEY: 'stage7-mfa-key-12345678901234567890123',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
          },
        );
        child.stdout.on('data', (d) => logs.push(d.toString()));
        child.stderr.on('data', (d) => logs.push(d.toString()));
        child.once('exit', resolve);
      });
      const out = logs.join('');
      assert.equal(exitCode, 0, `Logs:\n${out}`);
      assert.ok(out.includes('walCheckpointed=false'), `Expected truthful walCheckpointed=false. Logs:\n${out}`);
      assert.ok(out.includes('walBusy=true'), `Expected walBusy=true. Logs:\n${out}`);
      assert.ok(out.includes('dbClosed=true'), `Expected dbClosed=true. Logs:\n${out}`);
      assert.ok(out.includes('[SHUTDOWN WARNING] SQLite WAL truncation could not be verified'));
    } finally {
      try {
        sigReader.exec('COMMIT;');
      } catch {
        // ignore
      }
      sigReader.close();
    }
  } finally {
    delete process.env.BOOKINGS_DB_PATH;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Phase 3 — Redis TLS, Pooled Concurrency & Production Policy (STG-AUD-04/05)
// ---------------------------------------------------------------------------

test('Phase 3: Redis TLS validates CA certs, hostname identity, pool concurrency isolation, and Cluster rejection', async (t) => {
  const opensslBin = findOpenSslBinary();
  const pkiDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s7-redis-tls-'));

  try {
    // 1. Env validation errors (missing CA file, malformed PEM, CA paired with non-TLS redis://)
    assert.throws(
      () =>
        parseRedisConfigFromEnv({
          REDIS_URL: 'redis://127.0.0.1:6379',
          REDIS_TLS_CA_CERT: tls.rootCertificates[0],
        }),
      /requires a TLS rediss:\/\/ REDIS_URL/,
    );
    assert.throws(
      () =>
        parseRedisConfigFromEnv({
          REDIS_URL: 'rediss://127.0.0.1:6380',
          REDIS_TLS_CA_PATH: path.join(pkiDir, 'missing.crt'),
        }),
      /missing certificate file/,
    );
    assert.throws(
      () =>
        parseRedisConfigFromEnv({
          REDIS_URL: 'rediss://127.0.0.1:6380',
          REDIS_TLS_CA_CERT: '-----BEGIN CERTIFICATE-----\nnot-valid-base64\n-----END CERTIFICATE-----',
        }),
      /X\.509 certificate validation/,
    );

    // 2. Pooled RESP2 timeout isolation & -MOVED cluster error (no OpenSSL needed)
    const slowSrv = await startMockResp2Redis({
      password: 'pool-secret',
      delayOnEvalMs: 320,
    });
    const slowClient = new RespRedisClient(
      {
        host: '127.0.0.1',
        port: slowSrv.port,
        useTls: false,
        db: 0,
        password: 'pool-secret',
        username: 'default',
        keyPrefix: 'kdc:',
        maxConnections: 4,
        sanitizedTarget: `127.0.0.1:${slowSrv.port}/0`,
      },
      { commandTimeoutMs: 120, maxConnections: 4 },
    );
    try {
      const slowEvalPromise = slowClient.eval("return redis.call('GET', KEYS[1])", ['k1'], ['a1']);
      const fastPing1 = slowClient.ping();
      const fastPing2 = slowClient.ping();

      await assert.rejects(() => slowEvalPromise, /timed out/);
      assert.equal(await fastPing1, 'PONG');
      assert.equal(await fastPing2, 'PONG');
    } finally {
      await slowClient.close();
      await slowSrv.close();
    }

    const clusterSrv = await startMockResp2Redis({ movedRedirectOnEval: true });
    const clusterClient = new RespRedisClient({
      host: '127.0.0.1',
      port: clusterSrv.port,
      useTls: false,
      db: 0,
      username: 'default',
      keyPrefix: 'kdc:',
      maxConnections: 4,
      sanitizedTarget: `127.0.0.1:${clusterSrv.port}/0`,
    });
    try {
      await assert.rejects(
        () => clusterClient.eval('return 1', ['k'], ['a']),
        /Redis Cluster redirects \(MOVED\/ASK\) are not supported/,
      );
    } finally {
      await clusterClient.close();
      await clusterSrv.close();
    }

    // 3. Full TLS + CA + RFC 6125 hostname verification (when OpenSSL binary is available)
    if (!opensslBin) {
      t.diagnostic('OpenSSL binary not found; skipping live TLS server handshake subtest');
      return;
    }

    const pki = generateTestPki(opensslBin, pkiDir);
    const tlsSrv = await startMockResp2Redis({
      password: 'tls-redis-password',
      tlsOptions: {
        key: pki.serverKeyPem,
        cert: pki.serverCertPem,
        minVersion: 'TLSv1.2',
      },
    });
    try {
      // Valid CA via REDIS_TLS_CA_PATH over IP SAN 127.0.0.1
      const pathCfg = parseRedisConfigFromEnv({
        REDIS_URL: `rediss://:${encodeURIComponent('tls-redis-password')}@127.0.0.1:${tlsSrv.port}`,
        REDIS_TLS_CA_PATH: pki.caCertPath,
      });
      const validClientA = new RespRedisClient(pathCfg!);
      try {
        assert.equal(await validClientA.ping(), 'PONG');
      } finally {
        await validClientA.close();
      }

      // Valid inline escaped CA via REDIS_TLS_CA_CERT over DNS SAN localhost
      const inlineCfg = parseRedisConfigFromEnv({
        REDIS_URL: `rediss://:${encodeURIComponent('tls-redis-password')}@localhost:${tlsSrv.port}`,
        REDIS_TLS_CA_CERT: pki.caCertPem.replace(/\r?\n/g, '\\n'),
      });
      const validClientB = new RespRedisClient(inlineCfg!);
      try {
        assert.equal(await validClientB.ping(), 'PONG');
      } finally {
        await validClientB.close();
      }

      // Untrusted / wrong CA must fail strict TLS validation
      const wrongCaCfg = parseRedisConfigFromEnv({
        REDIS_URL: `rediss://:${encodeURIComponent('tls-redis-password')}@127.0.0.1:${tlsSrv.port}`,
        REDIS_TLS_CA_CERT: pki.otherCaCertPem,
      });
      const wrongCaClient = new RespRedisClient(wrongCaCfg!);
      try {
        await assert.rejects(() => wrongCaClient.ping());
      } finally {
        await wrongCaClient.close();
      }
    } finally {
      await tlsSrv.close();
    }

    // Wrong hostname SAN presented by server must fail checkServerIdentity even under trusted CA
    const mismatchSrv = await startMockResp2Redis({
      password: 'tls-redis-password',
      tlsOptions: {
        key: pki.wrongHostKeyPem,
        cert: pki.wrongHostCertPem,
        minVersion: 'TLSv1.2',
      },
    });
    try {
      const mismatchCfg = parseRedisConfigFromEnv({
        REDIS_URL: `rediss://:${encodeURIComponent('tls-redis-password')}@127.0.0.1:${mismatchSrv.port}`,
        REDIS_TLS_CA_PATH: pki.caCertPath,
      });
      const mismatchClient = new RespRedisClient(mismatchCfg!);
      try {
        await assert.rejects(() => mismatchClient.ping(), /Hostname\/IP|does not match|ERR_TLS_CERT_ALTNAME_INVALID/);
      } finally {
        await mismatchClient.close();
      }
    } finally {
      await mismatchSrv.close();
    }
  } finally {
    fs.rmSync(pkiDir, { recursive: true, force: true });
  }
});

test('Phase 3: Production fail-closed Redis policy, startup PING enforcement, and preserved rate-limit thresholds', async () => {
  // 1. Direct factory fail-closed policy & threshold preservation
  assert.throws(
    () => createRateLimiterFromEnv({}, { isProduction: true }),
    /REDIS_URL is required in production/,
  );
  assert.throws(
    () => createRateLimiterFromEnv({ RATE_LIMIT_ALLOW_MEMORY: 'true' }, { isProduction: true }),
    /DEPLOYMENT_TOPOLOGY=single-instance/,
  );

  const warnings: string[] = [];
  const optedIn = createRateLimiterFromEnv(
    { RATE_LIMIT_ALLOW_MEMORY: 'true', DEPLOYMENT_TOPOLOGY: 'single-instance' },
    { isProduction: true, onWarning: (msg) => warnings.push(msg) },
  );
  assert.ok(warnings.some((w) => w.includes('[SECURITY WARNING]')));
  await optedIn.verifyConnectivity();
  // Verify 12/15m booking limit threshold is preserved cleanly
  for (let i = 1; i <= 12; i++) {
    const blocked = await optedIn.rateLimiter.isRateLimited('booking:test-ip', 15 * 60 * 1000, 12);
    assert.equal(blocked, false, `Request ${i}/12 should not be rate-limited`);
  }
  const over12 = await optedIn.rateLimiter.isRateLimited('booking:test-ip', 15 * 60 * 1000, 12);
  assert.equal(over12, true);
  await optedIn.rateLimiter.close();

  const devRedisCfg = parseRedisConfigFromEnv({ REDIS_URL: 'redis://127.0.0.1:6379' });
  assert.ok(devRedisCfg);
  const redisLim = new RedisRateLimiter({
    client: new RespRedisClient(devRedisCfg),
    keyPrefix: devRedisCfg.keyPrefix,
  });
  assert.ok(redisLim);
  await redisLim.close();

  // 2. Live server.ts in production without REDIS_URL and without RATE_LIMIT_ALLOW_MEMORY exits before binding
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-s7-prod-redis-'));
  try {
    const portA = await getFreePort();
    const logsA: string[] = [];
    const exitA = await new Promise<number | null>((resolve) => {
      const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
        env: {
          ...process.env,
          NODE_ENV: 'production',
          HOST: '127.0.0.1',
          PORT: String(portA),
          PUBLIC_APP_URL: 'https://clinic.example',
          BOOKINGS_DB_PATH: path.join(tmpDir, 'fail-closed.sqlite'),
          REDIS_URL: '',
          RATE_LIMIT_ALLOW_MEMORY: 'false',
          CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
          DESK_SESSION_SECRET: TEST_DESK_SECRET,
          PDF_SIGNING_SECRET: TEST_PDF_SECRET,
          PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
          MFA_ENCRYPTION_KEY: 'stage7-mfa-key-12345678901234567890123',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout.on('data', (d) => logsA.push(d.toString()));
      child.stderr.on('data', (d) => logsA.push(d.toString()));
      child.once('exit', resolve);
    });
    assert.notEqual(exitA, 0);
    assert.ok(logsA.join('').includes('[CONFIG] REDIS_URL is required in production'));

    // 3. Live server.ts in production with wrong Redis password fails startup PING & never logs password
    const redisSrv = await startMockResp2Redis({ password: 'actual-redis-password' });
    const badRedisSecret = 'wrong-redis-secret-do-not-log';
    try {
      const portB = await getFreePort();
      const logsB: string[] = [];
      const exitB = await new Promise<number | null>((resolve) => {
        const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
          env: {
            ...process.env,
            NODE_ENV: 'production',
            HOST: '127.0.0.1',
            PORT: String(portB),
            PUBLIC_APP_URL: 'https://clinic.example',
            BOOKINGS_DB_PATH: path.join(tmpDir, 'ping-fail.sqlite'),
            REDIS_URL: `redis://:${encodeURIComponent(badRedisSecret)}@127.0.0.1:${redisSrv.port}`,
            CLINIC_DESK_PASSCODE: TEST_DESK_PASSCODE,
            DESK_SESSION_SECRET: TEST_DESK_SECRET,
            PDF_SIGNING_SECRET: TEST_PDF_SECRET,
            PORTAL_SESSION_SECRET: TEST_PORTAL_SECRET,
            MFA_ENCRYPTION_KEY: 'stage7-mfa-key-12345678901234567890123',
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.stdout.on('data', (d) => logsB.push(d.toString()));
        child.stderr.on('data', (d) => logsB.push(d.toString()));
        child.once('exit', resolve);
      });
      const outB = logsB.join('');
      assert.notEqual(exitB, 0);
      assert.ok(!outB.includes(badRedisSecret), 'Startup failure must never log Redis password');
      assert.ok(!outB.includes('listening on'));
    } finally {
      await redisSrv.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Phase 4 — Migration Query Timeout & Live PostgreSQL Checks (STG-AUD-06/07)
// ---------------------------------------------------------------------------

test('Phase 4: parseMigrationPgConfig defaults PG_QUERY_TIMEOUT_MS to 30000 separately from runtime DATABASE_URL', () => {
  const validCa = tls.rootCertificates[0];
  const cfg = parseMigrationPgConfig({
    MIGRATION_DATABASE_URL: 'postgresql://postgres:secret@db.example:5432/postgres',
    SUPABASE_DB_CA_CERT: validCa,
    DATABASE_URL: 'postgresql://kdc_app:other@pooler.example:6543/postgres',
  });
  assert.equal(cfg.query_timeout, 30_000);
  assert.equal(cfg.sanitizedTarget, 'db.example:5432/postgres');
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim() || '';
const liveTestCaPath = process.env.SUPABASE_DB_CA_PATH?.trim() || '';
const liveTestCaCert = process.env.SUPABASE_DB_CA_CERT?.trim() || '';

test(
  'Phase 4 (Live PG18 kdc_app): RETENTION_ENABLED=false preserves expired rows and verifies Supavisor role timeouts',
  { skip: !liveTestDbUrl || (!liveTestCaPath && !liveTestCaCert) },
  async () => {
    const testId = `kdc-s7-livepg-${Date.now()}`;
    const initEnabled = await initializeDatabaseRuntime({
      env: {
        ...process.env,
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveTestDbUrl,
        RETENTION_ENABLED: 'false',
      },
      initOptions: { runStartupPurge: false },
    });

    try {
      await initEnabled.runtime.bookings.createAppointmentWithQuotas({
        appointment: {
          id: testId,
          patientName: 'PG Retention Check',
          patientPhone: '9876543210',
          visitReason: 'Checkup',
          visitDate: '2020-01-01',
          timeSlot: '9:30 AM – 10:00 AM',
          slotStartMinutes: 570,
          notes: '',
          slipTtlMs: 86_400_000,
        },
        clientIp: '198.51.100.77',
        istToday: '2026-12-14',
        istMinutesNow: 480,
        maxDailyPerIp: 50,
        maxActivePerPhone: 10,
      });

      const retained = await initEnabled.runtime.bookings.listAppointments({
        scope: 'all',
        date: '2026-12-14',
      });
      assert.equal(retained.some((a) => a.id === testId), true);
      await initEnabled.runtime.close();

      // Re-open with RETENTION_ENABLED=false -> expired unpaid row must stay intact
      const reopenedDisabled = await initializeDatabaseRuntime({
        env: {
          ...process.env,
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: liveTestDbUrl,
          RETENTION_ENABLED: 'false',
        },
      });
      try {
        assert.equal(reopenedDisabled.summary.purgedCount, 0);
        const stillThere = await reopenedDisabled.runtime.bookings.listAppointments({
          scope: 'all',
          date: '2026-12-14',
        });
        assert.equal(stillThere.some((a) => a.id === testId), true);
      } finally {
        await reopenedDisabled.runtime.close();
      }

      // Verify kdc_app role-level transaction-mode timeouts
      const pgCfg = parsePgConnectionConfigFromEnv({
        ...process.env,
        DATABASE_URL: liveTestDbUrl,
      });
      const managedPool = createManagedPgPool(pgCfg);
      try {
        const timeoutRows = await executePgQuery<{ st: string; lt: string; it: string }>(
          managedPool.pool,
          `SELECT
             current_setting('statement_timeout') AS st,
             current_setting('lock_timeout') AS lt,
             current_setting('idle_in_transaction_session_timeout') AS it`,
        );
        assert.equal(timeoutRows[0]?.st, '5s');
        assert.equal(timeoutRows[0]?.lt, '3s');
        assert.equal(timeoutRows[0]?.it, '10s');
      } finally {
        await managedPool.pool.end();
      }

      // Now run concurrent multi-instance purge with RETENTION_ENABLED=true -> row is purged once cleanly
      const reopenedEnabledA = await initializeDatabaseRuntime({
        env: {
          ...process.env,
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: liveTestDbUrl,
          RETENTION_ENABLED: 'true',
          BOOKING_RETENTION_DAYS: '90',
        },
        initOptions: { runStartupPurge: false },
      });
      const reopenedEnabledB = await initializeDatabaseRuntime({
        env: {
          ...process.env,
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: liveTestDbUrl,
          RETENTION_ENABLED: 'true',
          BOOKING_RETENTION_DAYS: '90',
        },
        initOptions: { runStartupPurge: false },
      });
      try {
        const [purgedA, purgedB] = await Promise.all([
          reopenedEnabledA.runtime.purgeExpiredRecords(),
          reopenedEnabledB.runtime.purgeExpiredRecords(),
        ]);
        assert.ok(purgedA + purgedB >= 1);
        const afterPurge = await reopenedEnabledA.runtime.bookings.listAppointments({
          scope: 'all',
          date: '2026-12-14',
        });
        assert.equal(afterPurge.some((a) => a.id === testId), false);
      } finally {
        await reopenedEnabledA.runtime.close();
        await reopenedEnabledB.runtime.close();
      }
    } catch (err) {
      await initEnabled.runtime.close().catch(() => {});
      throw err;
    }
  },
);
