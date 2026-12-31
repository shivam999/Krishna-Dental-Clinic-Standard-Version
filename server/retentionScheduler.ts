import crypto from 'node:crypto';
import type { RedisClientLike } from './rateLimiter.ts';
import { sanitizeLogMessage } from './securityLogging.ts';

export type RetentionTickOutcome =
  | 'executed'
  | 'skipped_in_flight'
  | 'skipped_leased'
  | 'skipped_cooldown'
  | 'disabled'
  | 'failed';

export interface RetentionTickResult {
  status: RetentionTickOutcome;
  purgedCount?: number;
}

export interface RetentionLease {
  acquireStatus: 'acquired' | 'busy' | 'cooldown';
  complete(): Promise<void>;
  abort(): Promise<void>;
}

export interface RetentionLeaseCoordinator {
  tryAcquire(executionTtlMs: number, cooldownTtlMs: number): Promise<RetentionLease>;
}

const ACQUIRE_RETENTION_LEASE_LUA = `
if redis.call('EXISTS', KEYS[2]) == 1 then
  return -1
end
local ok = redis.call('SET', KEYS[1], ARGV[1], 'PX', tonumber(ARGV[2]), 'NX')
if ok then
  return 1
end
return 0
`.trim();

const COMPLETE_RETENTION_LEASE_LUA = `
local cooldown = tonumber(ARGV[2])
if redis.call('GET', KEYS[1]) == ARGV[1] then
  if cooldown > 0 then
    redis.call('SET', KEYS[2], ARGV[1], 'PX', cooldown)
  end
  redis.call('DEL', KEYS[1])
  return 1
end
if cooldown > 0 then
  redis.call('SET', KEYS[2], ARGV[1], 'PX', cooldown, 'NX')
end
return 0
`.trim();

const ABORT_RETENTION_LEASE_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`.trim();

export class RedisRetentionLeaseCoordinator implements RetentionLeaseCoordinator {
  private readonly lockKey: string;
  private readonly cooldownKey: string;

  constructor(
    private readonly redis: RedisClientLike,
    keyPrefix = 'kdc:',
  ) {
    this.lockKey = `${keyPrefix}retention:lock`;
    this.cooldownKey = `${keyPrefix}retention:cooldown`;
  }

  async tryAcquire(executionTtlMs: number, cooldownTtlMs: number): Promise<RetentionLease> {
    const ownerToken = crypto.randomUUID();
    const res = await this.redis.eval(
      ACQUIRE_RETENTION_LEASE_LUA,
      [this.lockKey, this.cooldownKey],
      [ownerToken, Math.max(500, Math.trunc(executionTtlMs))],
    );
    const code = Number(res);
    if (code === -1) {
      return {
        acquireStatus: 'cooldown',
        complete: async () => {},
        abort: async () => {},
      };
    }
    if (code !== 1) {
      return {
        acquireStatus: 'busy',
        complete: async () => {},
        abort: async () => {},
      };
    }

    let settled = false;
    return {
      acquireStatus: 'acquired',
      complete: async () => {
        if (settled) return;
        settled = true;
        await this.redis.eval(
          COMPLETE_RETENTION_LEASE_LUA,
          [this.lockKey, this.cooldownKey],
          [ownerToken, Math.max(0, Math.trunc(cooldownTtlMs))],
        );
      },
      abort: async () => {
        if (settled) return;
        settled = true;
        await this.redis.eval(ABORT_RETENTION_LEASE_LUA, [this.lockKey], [ownerToken]);
      },
    };
  }
}

export interface RetentionSchedulerOptions {
  purgeFn: () => Promise<number>;
  enabled?: boolean;
  intervalMs?: number;
  jitterMs?: number;
  executionLeaseMs?: number;
  cooldownMs?: number;
  leaseCoordinator?: RetentionLeaseCoordinator | null;
  onError?: (safeMessage: string) => void;
}

const DEFAULT_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_RETENTION_JITTER_MS = 60 * 1000;
const DEFAULT_EXECUTION_LEASE_MS = 120 * 1000;

export class RetentionScheduler {
  private readonly enabled: boolean;
  private readonly intervalMs: number;
  private readonly jitterMs: number;
  private readonly executionLeaseMs: number;
  private readonly cooldownMs: number;
  private readonly onError: (safeMessage: string) => void;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private inFlight: Promise<RetentionTickResult> | null = null;

  constructor(private readonly options: RetentionSchedulerOptions) {
    this.enabled = options.enabled ?? true;
    this.intervalMs = Math.max(50, options.intervalMs ?? DEFAULT_RETENTION_INTERVAL_MS);
    this.jitterMs = Math.max(0, options.jitterMs ?? DEFAULT_RETENTION_JITTER_MS);
    this.executionLeaseMs = Math.max(
      250,
      options.executionLeaseMs ?? DEFAULT_EXECUTION_LEASE_MS,
    );
    const defaultCooldown = Math.max(0, Math.floor(this.intervalMs * 0.85));
    this.cooldownMs = Math.max(0, options.cooldownMs ?? defaultCooldown);
    this.onError =
      options.onError ??
      ((safeMessage: string) => {
        console.error(`[RETENTION] ${safeMessage}`);
      });
  }

  start(): void {
    if (!this.enabled || this.stopped || this.timer) {
      return;
    }
    this.scheduleNextTick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private scheduleNextTick(): void {
    if (this.stopped || !this.enabled) {
      return;
    }
    const jitter = this.jitterMs > 0 ? Math.floor(Math.random() * this.jitterMs) : 0;
    const delayMs = this.intervalMs + jitter;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.runOnce().finally(() => {
        if (!this.stopped) {
          this.scheduleNextTick();
        }
      });
    }, delayMs);
    this.timer.unref();
  }

  async runOnce(): Promise<RetentionTickResult> {
    if (!this.enabled || this.stopped) {
      return { status: 'disabled' };
    }
    if (this.inFlight) {
      return { status: 'skipped_in_flight' };
    }

    const execution = (async (): Promise<RetentionTickResult> => {
      let lease: RetentionLease | null = null;
      if (this.options.leaseCoordinator) {
        try {
          lease = await this.options.leaseCoordinator.tryAcquire(
            this.executionLeaseMs,
            this.cooldownMs,
          );
          if (lease.acquireStatus === 'cooldown') {
            return { status: 'skipped_cooldown' };
          }
          if (lease.acquireStatus === 'busy') {
            return { status: 'skipped_leased' };
          }
        } catch (leaseErr) {
          const safeMsg =
            leaseErr instanceof Error ? leaseErr.message : 'Distributed lease error';
          this.onError(
            `Distributed retention lease check failed (${sanitizeLogMessage(safeMsg)}); falling back to DB coordination.`,
          );
          lease = null;
        }
      }

      try {
        const purgedCount = await this.options.purgeFn();
        if (lease) {
          await lease.complete().catch((completeErr) => {
            const safeMsg =
              completeErr instanceof Error
                ? completeErr.message
                : 'Failed to finalize retention cooldown lease';
            this.onError(sanitizeLogMessage(safeMsg));
          });
        }
        return { status: 'executed', purgedCount };
      } catch (purgeErr) {
        if (lease) {
          await lease.abort().catch(() => {
            // Lock TTL ensures recovery even if Redis abort fails
          });
        }
        const safeMsg =
          purgeErr instanceof Error ? purgeErr.message : 'Retention purge failed';
        this.onError(sanitizeLogMessage(safeMsg));
        return { status: 'failed' };
      }
    })();

    this.inFlight = execution;
    try {
      return await execution;
    } finally {
      if (this.inFlight === execution) {
        this.inFlight = null;
      }
    }
  }
}

export function isRetentionEnabledFromEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.RETENTION_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off';
}
