import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { sanitizeLogMessage } from './securityLogging.ts';

export type RateLimiterProvider = 'memory' | 'redis';
export type DeploymentTopology = 'single-instance' | 'multi-instance';

export class RateLimiterServiceUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'RATE_LIMIT_UNAVAILABLE';

  constructor(
    message = 'Rate-limiting service is temporarily unavailable. Please try again shortly.',
  ) {
    super(message);
    this.name = 'RateLimiterServiceUnavailableError';
  }
}

export interface RateLimiter {
  readonly provider: RateLimiterProvider;
  isRateLimited(bucketKey: string, windowMs: number, maxRequests: number): Promise<boolean>;
  close(): Promise<void>;
}

export interface RedisClientLike {
  eval(
    script: string,
    keys: string[],
    args: Array<string | number>,
  ): Promise<unknown>;
  setNxPx(key: string, value: string, ttlMs: number): Promise<boolean>;
  ping?(): Promise<string>;
  time?(): Promise<number>;
  del?(...keys: string[]): Promise<number>;
  close(): Promise<void>;
}

export function parseRedisTimeResponse(raw: unknown): number {
  if (!Array.isArray(raw) || raw.length < 2) {
    throw new Error('Malformed Redis TIME response: expected [seconds, microseconds] array.');
  }
  const seconds = Number(raw[0]);
  const microseconds = Number(raw[1]);
  if (
    !Number.isFinite(seconds) ||
    !Number.isFinite(microseconds) ||
    seconds < 0 ||
    microseconds < 0 ||
    microseconds >= 1_000_000
  ) {
    throw new Error('Malformed Redis TIME response: invalid epoch components.');
  }
  return Math.floor(seconds * 1000 + microseconds / 1000);
}

/**
 * Atomic Redis sliding-window limiter using Redis server-side `TIME` by default
 * (`ARGV[4]` empty) so distributed nodes never depend on container clock skew,
 * with zero extra round trips per request.
 * Only deterministic unit tests may pass an explicit numeric override in `ARGV[4]`.
 */
export const SLIDING_WINDOW_LUA_SCRIPT = `
local key = KEYS[1]
local window = tonumber(ARGV[1])
local max_requests = tonumber(ARGV[2])
local request_id = ARGV[3]
local override_now = tonumber(ARGV[4])
local now = override_now
if not now then
  local time_parts = redis.call('TIME')
  now = tonumber(time_parts[1]) * 1000 + math.floor(tonumber(time_parts[2]) / 1000)
end
local member = tostring(now) .. ':' .. request_id
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local current = redis.call('ZCARD', key)
if current >= max_requests then
  redis.call('PEXPIRE', key, window)
  return 1
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return 0
`.trim();

export class MemoryRateLimiter implements RateLimiter {
  readonly provider = 'memory' as const;
  private readonly buckets = new Map<string, number[]>();
  private readonly nowFn: () => number;
  private readonly maxTrackedBuckets: number;

  constructor(options: { nowFn?: () => number; maxTrackedBuckets?: number } = {}) {
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.maxTrackedBuckets = options.maxTrackedBuckets ?? 5000;
  }

  get bucketCount(): number {
    return this.buckets.size;
  }

  async isRateLimited(
    bucketKey: string,
    windowMs: number,
    maxRequests: number,
  ): Promise<boolean> {
    if (maxRequests <= 0) return true;
    const now = this.nowFn();
    const cutoff = now - windowMs;

    if (this.buckets.size > this.maxTrackedBuckets) {
      for (const [key, timestamps] of this.buckets.entries()) {
        const active = timestamps.filter((t) => t > cutoff);
        if (active.length === 0) {
          this.buckets.delete(key);
        } else {
          this.buckets.set(key, active);
        }
      }
    }

    const recent = (this.buckets.get(bucketKey) || []).filter((t) => t > cutoff);
    if (recent.length >= maxRequests) {
      this.buckets.set(bucketKey, recent);
      return true;
    }

    recent.push(now);
    this.buckets.set(bucketKey, recent);
    return false;
  }

  async close(): Promise<void> {
    this.buckets.clear();
  }
}

export interface ParsedRedisConfig {
  host: string;
  port: number;
  useTls: boolean;
  username?: string;
  password?: string;
  db: number;
  keyPrefix: string;
  tlsCaCert?: string;
  maxConnections: number;
  sanitizedTarget: string;
}

function clampPoolInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const num = Number(raw?.trim());
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(num)));
}

function loadAndValidateRedisCaPem(env: Record<string, string | undefined>): string | undefined {
  const inlineCa = env.REDIS_TLS_CA_CERT?.trim();
  const caPath = env.REDIS_TLS_CA_PATH?.trim();

  if (!inlineCa && !caPath) {
    return undefined;
  }

  let rawPem = '';
  if (inlineCa) {
    rawPem = inlineCa.replace(/\\n/g, '\n');
  } else if (caPath) {
    const resolvedPath = path.resolve(caPath);
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(
        `[CONFIG] REDIS_TLS_CA_PATH points to a missing certificate file (${path.basename(resolvedPath)}).`,
      );
    }
    rawPem = fs.readFileSync(resolvedPath, 'utf8');
  }

  const trimmedPem = rawPem.trim();
  const blockPattern = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;
  const certBlocks = trimmedPem.match(blockPattern);
  if (!certBlocks || certBlocks.length === 0) {
    throw new Error('[CONFIG] Configured Redis TLS CA is not a valid PEM certificate block.');
  }

  const remainder = trimmedPem.replace(blockPattern, '');
  if (/-----BEGIN|-----END/i.test(remainder)) {
    throw new Error(
      '[CONFIG] Configured Redis TLS CA contains malformed or unclosed PEM certificate blocks.',
    );
  }

  try {
    for (const block of certBlocks) {
      new crypto.X509Certificate(block);
    }
  } catch {
    throw new Error('[CONFIG] Configured Redis TLS CA failed X.509 certificate validation.');
  }

  return trimmedPem;
}

export function parseRedisConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): ParsedRedisConfig | null {
  const rawUrl = env.REDIS_URL?.trim();
  if (!rawUrl) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('[CONFIG] Invalid REDIS_URL format. Expected redis:// or rediss:// URL.');
  }

  if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
    throw new Error('[CONFIG] REDIS_URL must use redis:// or rediss:// protocol.');
  }

  if (!parsed.hostname) {
    throw new Error('[CONFIG] REDIS_URL must include a hostname.');
  }

  const port = parsed.port ? Number(parsed.port) : 6379;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('[CONFIG] REDIS_URL contains an invalid TCP port.');
  }

  let db = 0;
  const dbSegment = parsed.pathname.replace(/^\/+/, '');
  if (dbSegment) {
    if (!/^\d+$/.test(dbSegment)) {
      throw new Error('[CONFIG] REDIS_URL database index must be a non-negative integer.');
    }
    db = Number(dbSegment);
  }

  const useTls = parsed.protocol === 'rediss:';
  const keyPrefixRaw = env.REDIS_KEY_PREFIX?.trim();
  const keyPrefix = keyPrefixRaw || 'kdc:';
  if (!/^[a-zA-Z0-9:._-]{1,64}$/.test(keyPrefix)) {
    throw new Error('[CONFIG] REDIS_KEY_PREFIX contains unsupported characters.');
  }

  const tlsCaCert = loadAndValidateRedisCaPem(env);
  if (tlsCaCert && !useTls) {
    throw new Error(
      '[CONFIG] REDIS_TLS_CA_CERT / REDIS_TLS_CA_PATH requires a TLS rediss:// REDIS_URL.',
    );
  }

  const maxConnections = clampPoolInt(env.REDIS_POOL_MAX, 8, 1, 32);

  return {
    host: parsed.hostname,
    port,
    useTls,
    username: parsed.username ? decodeURIComponent(parsed.username) : undefined,
    password: parsed.password ? decodeURIComponent(parsed.password) : undefined,
    db,
    keyPrefix,
    tlsCaCert,
    maxConnections,
    sanitizedTarget: `${useTls ? 'rediss' : 'redis'}://${parsed.hostname}:${port}/${db}`,
  };
}

interface RespParseSuccess {
  value: unknown;
  nextOffset: number;
}

function findCrlf(buf: Buffer, start: number): number {
  for (let i = start; i + 1 < buf.length; i++) {
    if (buf[i] === 13 && buf[i + 1] === 10) {
      return i;
    }
  }
  return -1;
}

function tryParseRespValue(buf: Buffer, offset = 0): RespParseSuccess | null {
  if (offset >= buf.length) return null;
  const prefix = buf[offset];

  if (prefix === 43 || prefix === 45 || prefix === 58) {
    // '+' Simple String, '-' Error, ':' Integer
    const lineEnd = findCrlf(buf, offset + 1);
    if (lineEnd === -1) return null;
    const line = buf.subarray(offset + 1, lineEnd).toString('utf8');
    if (prefix === 43) {
      return { value: line, nextOffset: lineEnd + 2 };
    }
    if (prefix === 45) {
      if (/^(?:MOVED|ASK)\s+/i.test(line)) {
        return {
          value: new Error(
            'Redis Cluster redirects (MOVED/ASK) are not supported; configure a standalone or fixed-proxy Redis endpoint.',
          ),
          nextOffset: lineEnd + 2,
        };
      }
      return {
        value: new Error(sanitizeLogMessage(line)),
        nextOffset: lineEnd + 2,
      };
    }
    const intVal = Number(line);
    return {
      value: Number.isSafeInteger(intVal) ? intVal : line,
      nextOffset: lineEnd + 2,
    };
  }

  if (prefix === 36) {
    // '$' Bulk String
    const lineEnd = findCrlf(buf, offset + 1);
    if (lineEnd === -1) return null;
    const len = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (!Number.isInteger(len)) {
      throw new Error('Malformed RESP2 bulk string length');
    }
    if (len < 0) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const payloadStart = lineEnd + 2;
    const payloadEnd = payloadStart + len;
    if (buf.length < payloadEnd + 2) {
      return null;
    }
    const value = buf.subarray(payloadStart, payloadEnd).toString('utf8');
    return { value, nextOffset: payloadEnd + 2 };
  }

  if (prefix === 42) {
    // '*' Array
    const lineEnd = findCrlf(buf, offset + 1);
    if (lineEnd === -1) return null;
    const count = Number(buf.subarray(offset + 1, lineEnd).toString('utf8'));
    if (!Number.isInteger(count)) {
      throw new Error('Malformed RESP2 array length');
    }
    if (count < 0) {
      return { value: null, nextOffset: lineEnd + 2 };
    }
    const items: unknown[] = [];
    let cursor = lineEnd + 2;
    for (let i = 0; i < count; i++) {
      const parsedItem = tryParseRespValue(buf, cursor);
      if (!parsedItem) return null;
      items.push(parsedItem.value);
      cursor = parsedItem.nextOffset;
    }
    return { value: items, nextOffset: cursor };
  }

  throw new Error(`Unsupported RESP2 frame prefix byte: ${prefix}`);
}

function encodeRespCommand(parts: Array<string | number>): Buffer {
  const chunks: Buffer[] = [Buffer.from(`*${parts.length}\r\n`, 'utf8')];
  for (const part of parts) {
    const str = String(part);
    const byteLen = Buffer.byteLength(str, 'utf8');
    chunks.push(Buffer.from(`$${byteLen}\r\n${str}\r\n`, 'utf8'));
  }
  return Buffer.concat(chunks);
}

interface PoolWaiter {
  resolve: (sock: net.Socket | tls.TLSSocket) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Minimal zero-dependency pooled RESP2 client over Node.js `node:net` / `node:tls`.
 *
 * Architecture & Compatibility Notes:
 * - Each checked-out socket executes at most ONE in-flight command at a time (`executeOnSocket`),
 *   so one timed-out or stalled operation only destroys its own leased socket and NEVER invalidates
 *   unrelated concurrent commands.
 * - Enforces strict TLS CA & RFC 6125 hostname verification (`rejectUnauthorized: true`,
 *   `tls.checkServerIdentity`, TLS 1.2+) when using `rediss://`.
 * - Supports standalone or single-endpoint proxy Redis servers (Redis 5/6/7+ `PING`, `AUTH`,
 *   `SELECT`, `EVAL`, `SET ... PX ... NX`) on `/0` (or `/db` on multi-DB servers).
 * - Redis Cluster (`-MOVED`/`-ASK`) and Redis Sentinel topology discovery are NOT supported.
 */
export class RespRedisClient implements RedisClientLike {
  private readonly idleSockets: Array<net.Socket | tls.TLSSocket> = [];
  private readonly idleCleanupMap = new WeakMap<net.Socket | tls.TLSSocket, () => void>();
  private readonly inFlightSockets = new Set<net.Socket | tls.TLSSocket>();
  private readonly waiters: PoolWaiter[] = [];
  private activeCount = 0;
  private closed = false;
  private readonly commandTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly maxConnections: number;

  constructor(
    private readonly config: ParsedRedisConfig,
    options: { commandTimeoutMs?: number; connectTimeoutMs?: number; maxConnections?: number } = {},
  ) {
    this.commandTimeoutMs = options.commandTimeoutMs ?? 2000;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 3000;
    this.maxConnections = Math.max(1, options.maxConnections ?? config.maxConnections ?? 8);
  }

  get idlePoolSize(): number {
    return this.idleSockets.length;
  }

  get activeSocketCount(): number {
    return this.activeCount;
  }

  private detachIdleListeners(sock: net.Socket | tls.TLSSocket): void {
    const cleanup = this.idleCleanupMap.get(sock);
    if (cleanup) {
      cleanup();
      this.idleCleanupMap.delete(sock);
    }
  }

  private attachIdleListeners(sock: net.Socket | tls.TLSSocket): void {
    this.detachIdleListeners(sock);
    const removeFromIdle = () => {
      const idx = this.idleSockets.indexOf(sock);
      if (idx >= 0) {
        this.idleSockets.splice(idx, 1);
      }
      this.detachIdleListeners(sock);
      this.pumpWaiters();
    };
    const onError = () => {
      if (!sock.destroyed) sock.destroy();
      removeFromIdle();
    };
    const onClose = () => {
      removeFromIdle();
    };
    sock.on('error', onError);
    sock.on('close', onClose);
    this.idleCleanupMap.set(sock, () => {
      sock.removeListener('error', onError);
      sock.removeListener('close', onClose);
    });
  }

  private async executeSingleCommandOnSocket(
    sock: net.Socket | tls.TLSSocket,
    parts: Array<string | number>,
    timeoutMs: number,
  ): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (sock.destroyed || !sock.writable) {
        reject(new Error('Redis connection closed before command dispatch.'));
        return;
      }

      let settled = false;
      let readBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);

      const cleanup = () => {
        clearTimeout(timer);
        sock.removeListener('data', onData);
        sock.removeListener('error', onError);
        sock.removeListener('close', onClose);
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finishResolve = (val: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      };

      const timer = setTimeout(() => {
        if (!sock.destroyed) {
          sock.destroy();
        }
        finishReject(new Error('Redis command timed out.'));
      }, timeoutMs);
      timer.unref();

      const onData = (chunk: Buffer) => {
        readBuffer = readBuffer.length === 0 ? chunk : Buffer.concat([readBuffer, chunk]);
        let parsed: RespParseSuccess | null;
        try {
          parsed = tryParseRespValue(readBuffer, 0);
        } catch (parseErr) {
          if (!sock.destroyed) sock.destroy();
          const msg =
            parseErr instanceof Error ? parseErr.message : 'RESP2 protocol parse error';
          finishReject(new Error(sanitizeLogMessage(msg)));
          return;
        }
        if (!parsed) return;

        if (parsed.nextOffset < readBuffer.length) {
          // Unexpected trailing pipelined bytes on single-command socket: close socket cleanly
          if (!sock.destroyed) sock.destroy();
          finishReject(new Error('Unexpected trailing RESP2 payload on socket.'));
          return;
        }

        if (parsed.value instanceof Error) {
          finishReject(parsed.value);
        } else {
          finishResolve(parsed.value);
        }
      };

      const onError = (err: Error) => {
        if (!sock.destroyed) sock.destroy();
        finishReject(new Error(sanitizeLogMessage(err.message || 'Redis socket error')));
      };

      const onClose = () => {
        finishReject(new Error('Redis connection closed.'));
      };

      sock.on('data', onData);
      sock.on('error', onError);
      sock.on('close', onClose);

      sock.write(encodeRespCommand(parts), (writeErr) => {
        if (writeErr) {
          if (!sock.destroyed) sock.destroy();
          finishReject(new Error(sanitizeLogMessage(writeErr.message)));
        }
      });
    });
  }

  private async dialAuthenticatedSocket(): Promise<net.Socket | tls.TLSSocket> {
    const rawSocket = await new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`Redis TCP connect timed out (${this.config.sanitizedTarget}).`));
      }, this.connectTimeoutMs);
      timer.unref();

      const socket = this.config.useTls
        ? tls.connect({
            host: this.config.host,
            port: this.config.port,
            servername: net.isIP(this.config.host) === 0 ? this.config.host : undefined,
            rejectUnauthorized: true,
            minVersion: 'TLSv1.2',
            checkServerIdentity: (hostname, cert) => tls.checkServerIdentity(hostname, cert),
            ...(this.config.tlsCaCert ? { ca: this.config.tlsCaCert } : {}),
          })
        : net.createConnection({
            host: this.config.host,
            port: this.config.port,
          });

      socket.setNoDelay(true);

      const readyEvent = this.config.useTls ? 'secureConnect' : 'connect';
      socket.once(readyEvent, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(socket);
      });

      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(new Error(sanitizeLogMessage(err.message)));
      });
    });

    try {
      if (this.config.password || this.config.username) {
        if (this.config.username) {
          await this.executeSingleCommandOnSocket(
            rawSocket,
            ['AUTH', this.config.username, this.config.password ?? ''],
            this.connectTimeoutMs,
          );
        } else if (this.config.password) {
          await this.executeSingleCommandOnSocket(
            rawSocket,
            ['AUTH', this.config.password],
            this.connectTimeoutMs,
          );
        }
      }
      if (this.config.db > 0) {
        await this.executeSingleCommandOnSocket(
          rawSocket,
          ['SELECT', this.config.db],
          this.connectTimeoutMs,
        );
      }
      return rawSocket;
    } catch (handshakeErr) {
      if (!rawSocket.destroyed) rawSocket.destroy();
      throw handshakeErr;
    }
  }

  private pumpWaiters(): void {
    while (this.waiters.length > 0 && !this.closed) {
      let handedOff = false;
      while (this.idleSockets.length > 0) {
        const sock = this.idleSockets.pop()!;
        this.detachIdleListeners(sock);
        if (!sock.destroyed && sock.writable) {
          const waiter = this.waiters.shift()!;
          clearTimeout(waiter.timer);
          this.activeCount += 1;
          this.inFlightSockets.add(sock);
          waiter.resolve(sock);
          handedOff = true;
          break;
        }
        if (!sock.destroyed) sock.destroy();
      }
      if (handedOff) {
        continue;
      }

      if (this.idleSockets.length + this.activeCount < this.maxConnections) {
        const waiter = this.waiters.shift()!;
        clearTimeout(waiter.timer);
        this.activeCount += 1;
        this.dialAuthenticatedSocket()
          .then((sock) => {
            if (this.closed) {
              if (!sock.destroyed) sock.destroy();
              this.activeCount -= 1;
              waiter.reject(new Error('Redis client closed.'));
              return;
            }
            this.inFlightSockets.add(sock);
            waiter.resolve(sock);
          })
          .catch((err) => {
            this.activeCount -= 1;
            waiter.reject(err instanceof Error ? err : new Error('Redis connect failure.'));
            this.pumpWaiters();
          });
        continue;
      }

      break;
    }
  }

  private async acquireSocket(): Promise<net.Socket | tls.TLSSocket> {
    if (this.closed) {
      throw new Error('Redis client is closed.');
    }

    while (this.idleSockets.length > 0) {
      const sock = this.idleSockets.pop()!;
      this.detachIdleListeners(sock);
      if (!sock.destroyed && sock.writable) {
        this.activeCount += 1;
        this.inFlightSockets.add(sock);
        return sock;
      }
      if (!sock.destroyed) sock.destroy();
    }

    if (this.idleSockets.length + this.activeCount < this.maxConnections) {
      this.activeCount += 1;
      try {
        const sock = await this.dialAuthenticatedSocket();
        if (this.closed) {
          if (!sock.destroyed) sock.destroy();
          throw new Error('Redis client closed.');
        }
        this.inFlightSockets.add(sock);
        return sock;
      } catch (err) {
        this.activeCount -= 1;
        this.pumpWaiters();
        throw err;
      }
    }

    return new Promise<net.Socket | tls.TLSSocket>((resolve, reject) => {
      const waiter: PoolWaiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          reject(new Error(`Redis connection pool exhausted (${this.config.sanitizedTarget}).`));
        }, this.connectTimeoutMs),
      };
      waiter.timer.unref();
      this.waiters.push(waiter);
    });
  }

  private releaseSocket(sock: net.Socket | tls.TLSSocket, healthy: boolean): void {
    this.inFlightSockets.delete(sock);
    this.activeCount = Math.max(0, this.activeCount - 1);

    if (!healthy || this.closed || sock.destroyed || !sock.writable) {
      if (!sock.destroyed) sock.destroy();
      this.pumpWaiters();
      return;
    }

    this.idleSockets.push(sock);
    this.attachIdleListeners(sock);
    this.pumpWaiters();
  }

  async command(parts: Array<string | number>): Promise<unknown> {
    const sock = await this.acquireSocket();
    let healthy = false;
    try {
      const res = await this.executeSingleCommandOnSocket(sock, parts, this.commandTimeoutMs);
      healthy = !sock.destroyed && sock.writable && !this.closed;
      return res;
    } finally {
      this.releaseSocket(sock, healthy);
    }
  }

  async ping(): Promise<string> {
    const res = await this.command(['PING']);
    return typeof res === 'string' ? res : String(res ?? 'PONG');
  }

  async time(): Promise<number> {
    const res = await this.command(['TIME']);
    return parseRedisTimeResponse(res);
  }

  async del(...keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const res = await this.command(['DEL', ...keys]);
    return Number(res ?? 0);
  }

  async eval(
    script: string,
    keys: string[],
    args: Array<string | number>,
  ): Promise<unknown> {
    return this.command(['EVAL', script, keys.length, ...keys, ...args]);
  }

  async setNxPx(key: string, value: string, ttlMs: number): Promise<boolean> {
    const result = await this.command(['SET', key, value, 'PX', Math.max(1, Math.trunc(ttlMs)), 'NX']);
    return result === 'OK';
  }

  async close(): Promise<void> {
    this.closed = true;

    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      clearTimeout(waiter.timer);
      waiter.reject(new Error('Redis client closed.'));
    }

    while (this.idleSockets.length > 0) {
      const sock = this.idleSockets.pop()!;
      this.detachIdleListeners(sock);
      if (!sock.destroyed) {
        try {
          sock.write(encodeRespCommand(['QUIT']));
        } catch {
          // Best-effort QUIT on teardown
        }
        sock.destroy();
      }
    }

    for (const sock of Array.from(this.inFlightSockets)) {
      if (!sock.destroyed) {
        sock.destroy();
      }
    }
    this.inFlightSockets.clear();
  }
}

export interface RedisRateLimiterOptions {
  client: RedisClientLike;
  keyPrefix?: string;
  failClosed?: boolean;
  fallbackLimiter?: RateLimiter;
  nowFn?: () => number;
  onError?: (safeMessage: string) => void;
  closeClientOnClose?: boolean;
}

export class RedisRateLimiter implements RateLimiter {
  readonly provider = 'redis' as const;
  private readonly keyPrefix: string;
  private readonly failClosed: boolean;
  private readonly fallbackLimiter: RateLimiter;
  private readonly customNowFn: (() => number) | null;
  private readonly onError: (safeMessage: string) => void;
  private readonly closeClientOnClose: boolean;
  private lastErrorLogMs = 0;

  constructor(private readonly options: RedisRateLimiterOptions) {
    this.keyPrefix = options.keyPrefix ?? 'kdc:';
    this.failClosed = options.failClosed ?? true;
    this.fallbackLimiter =
      options.fallbackLimiter ?? new MemoryRateLimiter({ nowFn: options.nowFn });
    this.customNowFn = options.nowFn ?? null;
    this.closeClientOnClose = options.closeClientOnClose ?? true;
    this.onError =
      options.onError ??
      ((safeMessage: string) => {
        console.error(`[RATE LIMITER] ${safeMessage}`);
      });
  }

  async isRateLimited(
    bucketKey: string,
    windowMs: number,
    maxRequests: number,
  ): Promise<boolean> {
    if (maxRequests <= 0) return true;
    const namespacedKey = `${this.keyPrefix}rl:${bucketKey}`;
    const requestId = crypto.randomUUID();
    const overrideNow = this.customNowFn ? String(this.customNowFn()) : '';

    try {
      const result = await this.options.client.eval(
        SLIDING_WINDOW_LUA_SCRIPT,
        [namespacedKey],
        [windowMs, maxRequests, requestId, overrideNow],
      );
      return Number(result) === 1;
    } catch (err) {
      const nowLog = Date.now();
      if (nowLog - this.lastErrorLogMs >= 30_000) {
        this.lastErrorLogMs = nowLog;
        const msg = err instanceof Error ? err.message : 'Redis rate-limit evaluation failed';
        this.onError(
          `Redis backend error (${sanitizeLogMessage(msg)}); mode=${
            this.failClosed ? 'fail-closed-503' : 'local-fallback'
          }`,
        );
      }
      if (this.failClosed) {
        throw new RateLimiterServiceUnavailableError();
      }
      return this.fallbackLimiter.isRateLimited(bucketKey, windowMs, maxRequests);
    }
  }

  async close(): Promise<void> {
    await this.fallbackLimiter.close();
    if (this.closeClientOnClose) {
      await this.options.client.close();
    }
  }
}

export interface CreatedRateLimiterRuntime {
  rateLimiter: RateLimiter;
  redisClient: RedisClientLike | null;
  redisKeyPrefix: string;
  sanitizedRedisTarget: string | null;
  deploymentTopology: DeploymentTopology | null;
  failClosed: boolean;
  verifyConnectivity: () => Promise<void>;
}

const MULTI_INSTANCE_ENV_VARS = [
  'WEB_CONCURRENCY',
  'INSTANCE_COUNT',
  'REPLICAS',
  'RENDER_INSTANCE_COUNT',
] as const;

function detectMultiInstanceEnvIndicator(
  env: Record<string, string | undefined>,
): string | null {
  for (const name of MULTI_INSTANCE_ENV_VARS) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 1) {
      return `${name}=${Math.floor(parsed)}`;
    }
  }
  return null;
}

function parseDeploymentTopology(
  env: Record<string, string | undefined>,
): DeploymentTopology | null {
  const raw = env.DEPLOYMENT_TOPOLOGY?.trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'single-instance' || raw === 'multi-instance') {
    return raw;
  }
  throw new Error(
    `[CONFIG] Invalid DEPLOYMENT_TOPOLOGY value "${raw}". Expected "single-instance" or "multi-instance".`,
  );
}

export async function verifyRedisRateLimiterCapabilities(
  client: Pick<RedisClientLike, 'ping' | 'eval' | 'del'>,
  keyPrefix: string,
): Promise<void> {
  try {
    if (typeof client.ping === 'function') {
      const pong = await client.ping();
      if (pong.trim().toUpperCase() !== 'PONG') {
        throw new Error(`Unexpected PING reply (${sanitizeLogMessage(pong)})`);
      }
    }
  } catch (err) {
    const detail = sanitizeLogMessage(err instanceof Error ? err.message : 'PING failed');
    throw new Error(`[CONFIG] Redis startup PING verification failed: ${detail}`);
  }

  const probeKey = `${keyPrefix}__startup_probe:${crypto.randomUUID()}`;
  const probeReqId = crypto.randomUUID();

  try {
    const probeResult = await client.eval(
      SLIDING_WINDOW_LUA_SCRIPT,
      [probeKey],
      [5000, 10, probeReqId, ''],
    );
    if (Number(probeResult) !== 0) {
      throw new Error(`Unexpected probe EVAL return value (${String(probeResult)})`);
    }
  } catch (err) {
    const detail = sanitizeLogMessage(err instanceof Error ? err.message : 'Lua probe failed');
    throw new Error(
      `[CONFIG] Redis startup ACL capability probe failed (EVAL/TIME/ZREMRANGEBYSCORE/ZCARD/ZADD/PEXPIRE on prefix "${keyPrefix}"): ${detail}`,
    );
  }

  if (typeof client.del === 'function') {
    try {
      await client.del(probeKey);
    } catch (err) {
      const detail = sanitizeLogMessage(err instanceof Error ? err.message : 'DEL failed');
      throw new Error(
        `[CONFIG] Redis startup ACL cleanup probe failed (DEL on prefix "${keyPrefix}"): ${detail}`,
      );
    }
  }
}

export function createRateLimiterFromEnv(
  env: Record<string, string | undefined> = process.env,
  options: {
    isProduction?: boolean;
    onWarning?: (safeMessage: string) => void;
  } = {},
): CreatedRateLimiterRuntime {
  const isProduction = options.isProduction ?? env.NODE_ENV === 'production';
  const onWarning = options.onWarning ?? ((msg: string) => console.warn(msg));
  const topology = parseDeploymentTopology(env);
  const multiInstanceIndicator = detectMultiInstanceEnvIndicator(env);
  const effectiveMultiInstance = topology === 'multi-instance' || multiInstanceIndicator !== null;
  const redisConfig = parseRedisConfigFromEnv(env);

  if (!redisConfig) {
    if (topology === 'multi-instance' || multiInstanceIndicator !== null) {
      throw new Error(
        `[CONFIG] REDIS_URL is required for multi-instance deployments (${
          multiInstanceIndicator ?? 'DEPLOYMENT_TOPOLOGY=multi-instance'
        }). Process-local MemoryRateLimiter cannot coordinate across workers or replicas.`,
      );
    }

    if (isProduction) {
      const allowMemoryInProd =
        env.RATE_LIMIT_ALLOW_MEMORY?.trim().toLowerCase() === 'true';
      if (!allowMemoryInProd) {
        throw new Error(
          '[CONFIG] REDIS_URL is required in production. Production cannot silently use process-local MemoryRateLimiter. Set REDIS_URL to a standalone/proxy Redis endpoint, or set both RATE_LIMIT_ALLOW_MEMORY=true and DEPLOYMENT_TOPOLOGY=single-instance for an explicitly approved single-instance deployment.',
        );
      }
      if (topology !== 'single-instance') {
        throw new Error(
          '[CONFIG] RATE_LIMIT_ALLOW_MEMORY=true in production requires explicit DEPLOYMENT_TOPOLOGY=single-instance attestation. Process-local memory rate limiting is forbidden without single-instance topology verification.',
        );
      }
      onWarning(
        '[SECURITY WARNING] REDIS_URL is unset in production; using process-local MemoryRateLimiter per explicit RATE_LIMIT_ALLOW_MEMORY=true and DEPLOYMENT_TOPOLOGY=single-instance approval. Do NOT scale above 1 process or replica without REDIS_URL.',
      );
    }

    return {
      rateLimiter: new MemoryRateLimiter(),
      redisClient: null,
      redisKeyPrefix: 'kdc:',
      sanitizedRedisTarget: null,
      deploymentTopology: topology,
      failClosed: false,
      verifyConnectivity: async () => {},
    };
  }

  const rawFailClosed = env.RATE_LIMIT_FAIL_CLOSED?.trim().toLowerCase();
  if (rawFailClosed && rawFailClosed !== 'true' && rawFailClosed !== 'false') {
    throw new Error(
      `[CONFIG] Invalid RATE_LIMIT_FAIL_CLOSED value "${rawFailClosed}". Expected "true" or "false".`,
    );
  }

  const failClosed = rawFailClosed !== 'false';
  if (!failClosed && (isProduction || effectiveMultiInstance)) {
    throw new Error(
      '[CONFIG] RATE_LIMIT_FAIL_CLOSED=false is forbidden in production and multi-instance deployments because Redis outages would downgrade or bypass distributed rate limiting. Remove RATE_LIMIT_FAIL_CLOSED=false so Redis outages return controlled HTTP 503 service errors.',
    );
  }

  const redisClient = new RespRedisClient(redisConfig);
  const rateLimiter = new RedisRateLimiter({
    client: redisClient,
    keyPrefix: redisConfig.keyPrefix,
    failClosed,
    closeClientOnClose: true,
  });

  return {
    rateLimiter,
    redisClient,
    redisKeyPrefix: redisConfig.keyPrefix,
    sanitizedRedisTarget: redisConfig.sanitizedTarget,
    deploymentTopology: topology,
    failClosed,
    verifyConnectivity: async () => {
      await verifyRedisRateLimiterCapabilities(redisClient, redisConfig.keyPrefix);
    },
  };
}
