/**
 * Phase 2A — PostgreSQL Connection Pool, Strict TLS Validation, Health Check, and Transaction Helper
 *
 * Incorporates Phase 1.3 technical sign-off conditions:
 *   - VAL-02: Strict TLS with explicit Root CA (`rejectUnauthorized: true`) & URL sslmode stripping
 *   - SIG-01: Health check query timeout with socket destruction on timeout & orphan connect cleanup
 *   - SIG-03: Guarded ROLLBACK + broken-client eviction via `client.release(err)`
 *   - SIG-04: Transaction-mode safe pool configuration (no session/startup `statement_timeout`, no named prepared queries)
 *   - SIG-07: Bounded startup retry backoff + idempotent pool shutdown
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import {
  verifyPgSchemaAndPrivileges,
  type PgQueryable,
  type PgQueryResultRow,
  type PgUnnamedQueryConfig,
  type SchemaVerificationOptions,
  type SchemaVerificationResult,
} from './pgSchemaVerify.ts';

const { Pool } = pg;

export interface PgClientLike extends PgQueryable {
  release(err?: Error | boolean): void;
}

export interface PgPoolLike extends PgQueryable {
  connect(): Promise<PgClientLike>;
  end(): Promise<void>;
  on(event: 'error', listener: (err: Error) => void): this;
}

export interface ParsedPgConnectionConfig {
  connectionString: string;
  ssl: {
    ca: string;
    rejectUnauthorized: true;
  };
  max: number;
  connectionTimeoutMillis: number;
  idleTimeoutMillis: number;
  query_timeout: number;
  sanitizedTarget: string;
}

export class PgConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PgConfigurationError';
  }
}

export class NamedPreparedStatementForbiddenError extends Error {
  constructor() {
    super(
      'Named prepared statements (`name` property) are forbidden for Supavisor Transaction Mode (:6543) compatibility.',
    );
    this.name = 'NamedPreparedStatementForbiddenError';
  }
}

const CONFLICTING_SSL_URL_PARAMS = [
  'sslmode',
  'sslcert',
  'sslkey',
  'sslrootcert',
  'sslcrl',
  'ssl',
] as const;

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const num = Number(raw?.trim());
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

function loadAndValidateCaPem(env: Record<string, string | undefined>): string {
  const inlineCa = env.SUPABASE_DB_CA_CERT?.trim();
  const caPath = env.SUPABASE_DB_CA_PATH?.trim();

  let rawPem = '';
  if (inlineCa) {
    rawPem = inlineCa.replace(/\\n/g, '\n');
  } else if (caPath) {
    const resolvedPath = path.resolve(caPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new PgConfigurationError(
        `SUPABASE_DB_CA_PATH points to a missing certificate file (${path.basename(resolvedPath)}).`,
      );
    }
    rawPem = fs.readFileSync(resolvedPath, 'utf8');
  } else {
    throw new PgConfigurationError(
      'Strict TLS requires either SUPABASE_DB_CA_PATH or SUPABASE_DB_CA_CERT containing the Supabase Root CA PEM certificate.',
    );
  }

  const trimmedPem = rawPem.trim();
  const blockPattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
  const certBlocks = trimmedPem.match(blockPattern);
  if (!certBlocks || certBlocks.length === 0) {
    throw new PgConfigurationError(
      'Configured Supabase Root CA is not a valid PEM certificate block.',
    );
  }

  const remainder = trimmedPem.replace(blockPattern, '');
  if (/-----BEGIN|-----END/i.test(remainder)) {
    throw new PgConfigurationError(
      'Configured Supabase Root CA contains malformed or unclosed PEM certificate blocks.',
    );
  }

  try {
    // Validate EVERY certificate block in the CA bundle via Node's native X509Certificate parser (AUD71-02)
    for (const block of certBlocks) {
      new crypto.X509Certificate(block);
    }
  } catch {
    throw new PgConfigurationError(
      'Configured Supabase Root CA failed X.509 certificate validation.',
    );
  }

  return trimmedPem;
}

export function parsePgConnectionConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ParsedPgConnectionConfig {
  const rawUrl = env.DATABASE_URL?.trim() ?? '';
  if (!rawUrl) {
    throw new PgConfigurationError('Required environment variable DATABASE_URL is missing.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new PgConfigurationError('DATABASE_URL is malformed and cannot be parsed.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new PgConfigurationError('DATABASE_URL must use postgres:// or postgresql:// scheme.');
  }

  if (!parsed.hostname) {
    throw new PgConfigurationError('DATABASE_URL must include a database hostname.');
  }

  const dbName = parsed.pathname.replace(/^\/+/, '');
  if (!dbName) {
    throw new PgConfigurationError('DATABASE_URL must specify a target database name.');
  }

  // Strip URL-level SSL query flags because node-postgres `ssl` object overrides query parsing (VAL-02)
  for (const param of CONFLICTING_SSL_URL_PARAMS) {
    parsed.searchParams.delete(param);
  }

  const ca = loadAndValidateCaPem(env);
  const portPart = parsed.port ? `:${parsed.port}` : '';
  const sanitizedTarget = `${parsed.hostname}${portPart}/${dbName}`;

  return {
    connectionString: parsed.toString(),
    ssl: {
      ca,
      rejectUnauthorized: true,
    },
    max: clampInt(env.PG_POOL_MAX, 5, 1, 20),
    connectionTimeoutMillis: clampInt(env.PG_CONNECTION_TIMEOUT_MS, 5000, 1000, 30000),
    idleTimeoutMillis: clampInt(env.PG_IDLE_TIMEOUT_MS, 30000, 5000, 120000),
    query_timeout: clampInt(env.PG_QUERY_TIMEOUT_MS, 5000, 1000, 30000),
    sanitizedTarget,
  };
}

/** Ensures queries executed against Supavisor Transaction Mode never pass named prepared statements. */
export function assertUnnamedPgQuery(
  queryConfig: string | { name?: unknown; text: string },
): void {
  if (
    typeof queryConfig === 'object' &&
    queryConfig !== null &&
    'name' in queryConfig &&
    queryConfig.name !== undefined
  ) {
    throw new NamedPreparedStatementForbiddenError();
  }
}

function invokeGuardedQuery(
  target: PgQueryable,
  textOrConfig: string | PgUnnamedQueryConfig,
  values?: unknown[],
): Promise<{ rows: PgQueryResultRow[] }> {
  assertUnnamedPgQuery(textOrConfig as string | { name?: unknown; text: string });
  if (typeof textOrConfig === 'string') {
    return values !== undefined ? target.query(textOrConfig, values) : target.query(textOrConfig);
  }
  return target.query({ text: textOrConfig.text, values: textOrConfig.values ?? values });
}

/**
 * Wraps a checked-out PgClientLike so every `.query()` enforces unnamed parameterized SQL
 * before touching PostgreSQL / Supavisor Transaction Mode (:6543).
 */
export function wrapPgClient(rawClient: PgClientLike): PgClientLike {
  return {
    query(textOrConfig: string | PgUnnamedQueryConfig, values?: unknown[]) {
      return Promise.resolve().then(() => invokeGuardedQuery(rawClient, textOrConfig, values));
    },
    release(err?: Error | boolean) {
      rawClient.release(err);
    },
  };
}

/**
 * Wraps a PgPoolLike so both pool-level `.query()` and every checked-out `.connect()` client
 * automatically enforce unnamed parameterized queries.
 */
export function wrapPgPool(rawPool: PgPoolLike): PgPoolLike {
  const wrapped: PgPoolLike = {
    query(textOrConfig: string | PgUnnamedQueryConfig, values?: unknown[]) {
      return Promise.resolve().then(() => invokeGuardedQuery(rawPool, textOrConfig, values));
    },
    async connect(): Promise<PgClientLike> {
      const rawClient = await rawPool.connect();
      return wrapPgClient(rawClient);
    },
    end() {
      return rawPool.end();
    },
    on(event: 'error', listener: (err: Error) => void) {
      rawPool.on(event, listener);
      return wrapped;
    },
  };
  return wrapped;
}

/**
 * Centralized parameterized query executor enforcing positional `$1..$n` SQL and unnamed execution.
 */
export async function executePgQuery<T extends PgQueryResultRow = PgQueryResultRow>(
  executor: PgQueryable,
  sqlText: string,
  values: unknown[] = [],
): Promise<T[]> {
  if (typeof sqlText !== 'string' || !sqlText.trim()) {
    throw new TypeError('SQL query text must be a non-empty string.');
  }
  assertUnnamedPgQuery(sqlText);
  const res = await executor.query(sqlText, values);
  return res.rows as T[];
}

export interface ManagedPgPool {
  pool: PgPoolLike;
  sanitizedTarget: string;
  getIdleErrorCount(): number;
}

export function createManagedPgPool(
  config: ParsedPgConnectionConfig,
  options: {
    PoolConstructor?: new (cfg: Record<string, unknown>) => PgPoolLike;
    onIdleError?: (safeCode: string) => void;
  } = {},
): ManagedPgPool {
  const PoolCtor =
    options.PoolConstructor ?? (Pool as unknown as new (cfg: Record<string, unknown>) => PgPoolLike);

  // SIG-04: Do NOT pass startup `statement_timeout` on PoolConfig for Supavisor Transaction Mode (:6543)
  const rawPool = new PoolCtor({
    connectionString: config.connectionString,
    ssl: {
      ca: config.ssl.ca,
      rejectUnauthorized: true,
    },
    max: config.max,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    idleTimeoutMillis: config.idleTimeoutMillis,
    query_timeout: config.query_timeout,
  });

  const pool = wrapPgPool(rawPool);

  let idleErrorCount = 0;
  pool.on('error', (err: Error) => {
    idleErrorCount += 1;
    const pgErr = err as Error & { code?: string };
    const safeCode =
      typeof pgErr.code === 'string' && pgErr.code ? pgErr.code : err.name || 'PoolError';
    if (options.onIdleError) {
      options.onIdleError(safeCode);
    } else {
      console.error(`[DB POOL ERROR] Idle client error (${safeCode})`);
    }
  });

  return {
    pool,
    sanitizedTarget: config.sanitizedTarget,
    getIdleErrorCount: () => idleErrorCount,
  };
}

function getSafeErrorTag(err: unknown): string {
  if (err && typeof err === 'object') {
    const pgErr = err as { code?: unknown; name?: unknown };
    if (typeof pgErr.code === 'string' && pgErr.code) return pgErr.code;
    if (typeof pgErr.name === 'string' && pgErr.name) return pgErr.name;
  }
  return 'PgError';
}

const TRANSIENT_OR_BROKEN_PG_CODES = new Set([
  '08000', // connection_exception
  '08003', // connection_does_not_exist
  '08006', // connection_failure
  '08001', // sqlclient_unable_to_establish_sqlconnection
  '08004', // sqlserver_rejected_establishment_of_sqlconnection
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '57014', // query_canceled / statement_timeout
  '53300', // too_many_connections
]);

const SOCKET_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

export function shouldDestroyPgClientOnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const e = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : '';
  if (TRANSIENT_OR_BROKEN_PG_CODES.has(code) || SOCKET_ERROR_CODES.has(code)) {
    return true;
  }
  // Constraint/validation errors (SQLSTATE class 22/23) leave the connection healthy
  if (/^(22|23)[A-Z0-9]{3}$/.test(code)) {
    return false;
  }
  const msg = typeof e.message === 'string' ? e.message.toLowerCase() : '';
  if (msg.includes('timeout') || msg.includes('connection') || msg.includes('terminat')) {
    return true;
  }
  return false;
}

/**
 * Transaction helper incorporating SIG-03:
 *   - Guards `ROLLBACK` against secondary socket errors so the root error is preserved.
 *   - Passes broken/timed-out errors to `client.release(err)` to evict damaged sockets.
 */
export async function withPgTransaction<T>(
  pool: PgPoolLike,
  fn: (client: PgClientLike) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let failureToDestroy: Error | undefined;

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    if (shouldDestroyPgClientOnError(err)) {
      failureToDestroy = err instanceof Error ? err : new Error('Broken PostgreSQL client');
    }
    await client.query('ROLLBACK').catch(() => {
      // Preserve root failure when socket died mid-transaction (SIG-03)
    });
    throw err;
  } finally {
    client.release(failureToDestroy);
  }
}

export interface PgHealthCheckResult {
  ok: boolean;
  latencyMs: number;
  errorTag?: string;
}

/**
 * Health check incorporating SIG-01:
 *   - Uses `SET LOCAL statement_timeout` inside a read-only transaction (Transaction Mode safe).
 *   - Cleans up orphaned late `pool.connect()` resolutions.
 *   - Destroys stalled clients (`client.release(timeoutErr)`) so hung `/healthz` probes cannot exhaust pool slots.
 */
export async function checkPgHealth(
  pool: PgPoolLike,
  options: { timeoutMs?: number } = {},
): Promise<PgHealthCheckResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(250, Math.min(10000, Math.floor(options.timeoutMs ?? 2000)));
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeClient: PgClientLike | null = null;
  let released = false;

  const releaseOnce = (destroyErr?: Error) => {
    if (released || !activeClient) return;
    released = true;
    activeClient.release(destroyErr);
  };

  try {
    const connectPromise = pool.connect().then((client) => {
      if (timedOut) {
        // Destroy late-arriving client so it never leaks from the pool
        client.release(true);
        return null;
      }
      activeClient = client;
      return client;
    });
    // Prevent unhandled rejection if pool.connect() rejects after timeoutPromise already settled
    connectPromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        const timeoutErr = new Error('Health check timeout');
        releaseOnce(timeoutErr);
        reject(timeoutErr);
      }, timeoutMs);
      timer.unref?.();
    });

    const client = await Promise.race([connectPromise, timeoutPromise]);
    if (!client) {
      throw new Error('Health check timed out before client checkout completed');
    }

    const queryFlow = (async () => {
      await client.query('BEGIN READ ONLY');
      await client.query(`SET LOCAL statement_timeout = '${timeoutMs}ms'`);
      const res = await client.query('SELECT 1 AS ok');
      await client.query('COMMIT');
      return res.rows[0]?.ok === 1 || Number(res.rows[0]?.ok) === 1;
    })();
    queryFlow.catch(() => {});

    const isOk = await Promise.race([queryFlow, timeoutPromise]);
    releaseOnce();
    return {
      ok: Boolean(isOk),
      latencyMs: Date.now() - startedAt,
    };
  } catch (err) {
    const destroyErr =
      timedOut || shouldDestroyPgClientOnError(err)
        ? err instanceof Error
          ? err
          : new Error('PostgreSQL health check failure')
        : undefined;
    releaseOnce(destroyErr);
    return {
      ok: false,
      latencyMs: Date.now() - startedAt,
      errorTag: timedOut ? 'HEALTH_TIMEOUT' : getSafeErrorTag(err),
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export async function closePgPool(
  pool: PgPoolLike,
  drainTimeoutMs = 3000,
): Promise<{ closed: boolean; timedOut: boolean }> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  try {
    const endPromise = pool.end();
    endPromise.catch(() => {});
    await Promise.race([
      endPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          resolve();
        }, Math.max(250, drainTimeoutMs));
        timer.unref?.();
      }),
    ]);
    return { closed: !timedOut, timedOut };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

export interface InitPgPoolOptions extends SchemaVerificationOptions {
  config: ParsedPgConnectionConfig;
  maxAttempts?: number;
  retryDelayMs?: number;
  PoolConstructor?: new (cfg: Record<string, unknown>) => PgPoolLike;
  onIdleError?: (safeCode: string) => void;
  delayFn?: (ms: number) => Promise<void>;
}

export interface InitializedPgRuntime {
  pool: PgPoolLike;
  schemaVerification: SchemaVerificationResult;
  sanitizedTarget: string;
  getIdleErrorCount(): number;
  close(drainTimeoutMs?: number): Promise<{ closed: boolean; timedOut: boolean }>;
}

function defaultDelay(ms: number): Promise<void> {
  // Keep timer ref'd during startup retry backoff so Node does not exit 0 mid-retry
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Connects and verifies schema + least-privilege RLS state with bounded retry (SIG-07).
 * On final failure, closes the pool cleanly (SEC-4A-02 parity) before rethrowing.
 */
export async function initPgPoolWithRetry(
  options: InitPgPoolOptions,
): Promise<InitializedPgRuntime> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 3);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 1500);
  const delayFn = options.delayFn ?? defaultDelay;

  const managed = createManagedPgPool(options.config, {
    PoolConstructor: options.PoolConstructor,
    onIdleError: options.onIdleError,
  });

  let closed = false;
  const closeOnce = async (drainTimeoutMs = 3000) => {
    if (closed) return { closed: true, timedOut: false };
    closed = true;
    return closePgPool(managed.pool, drainTimeoutMs);
  };

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let client: PgClientLike | null = null;
    try {
      client = await managed.pool.connect();
      const verification = await verifyPgSchemaAndPrivileges(client, {
        enforceLeastPrivilege: options.enforceLeastPrivilege,
        expectedRuntimeRole: options.expectedRuntimeRole,
        verifyPortalTables: options.verifyPortalTables,
      });
      client.release();
      return {
        pool: managed.pool,
        schemaVerification: verification,
        sanitizedTarget: managed.sanitizedTarget,
        getIdleErrorCount: managed.getIdleErrorCount,
        close: closeOnce,
      };
    } catch (err) {
      lastError = err;
      if (client) {
        client.release(shouldDestroyPgClientOnError(err));
      }
      // Do not retry schema/privilege mismatches (`PgSchemaVerificationError`); only transient connection issues
      if (err?.constructor?.name === 'PgSchemaVerificationError' || attempt >= maxAttempts) {
        await closeOnce();
        throw err;
      }
      await delayFn(retryDelayMs * attempt);
    }
  }

  await closeOnce();
  throw lastError instanceof Error ? lastError : new Error('Failed to initialize PostgreSQL pool.');
}
