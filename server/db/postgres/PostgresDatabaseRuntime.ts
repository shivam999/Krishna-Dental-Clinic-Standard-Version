import { AsyncLocalStorage } from 'node:async_hooks';
import {
  checkPgHealth,
  executePgQuery,
  initPgPoolWithRetry,
  parsePgConnectionConfigFromEnv,
  withPgTransaction,
  type InitializedPgRuntime,
  type ParsedPgConnectionConfig,
  type PgPoolLike,
} from '../../pgConnection.ts';
import {
  DatabaseTransactionError,
  DatabaseUnavailableError,
} from '../errors/DatabaseErrors.ts';
import type { DatabaseRuntime } from '../interfaces/DatabaseRuntime.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import type {
  DatabaseCloseResult,
  DatabaseHealthStatus,
  DatabaseInitOptions,
  DatabaseInitSummary,
} from '../types/database.types.ts';
import { isRetentionEnabledFromEnv } from '../../retentionScheduler.ts';
import { PostgresBookingRepository } from './PostgresBookingRepository.ts';
import { PostgresPortalRepository } from './PostgresPortalRepository.ts';
import { beginPostgresTransaction } from './PostgresTransactionContext.ts';
import { getRetentionDays } from './postgresCryptoHelpers.ts';
import { mapPostgresError } from './postgresErrorMapper.ts';

export interface PostgresDatabaseRuntimeOptions {
  config?: ParsedPgConnectionConfig;
  env?: Record<string, string | undefined>;
  enforceLeastPrivilege?: boolean;
  expectedRuntimeRole?: string;
  verifyPortalTables?: boolean;
  maxAttempts?: number;
  retryDelayMs?: number;
  PoolConstructor?: new (cfg: Record<string, unknown>) => PgPoolLike;
  onIdleError?: (safeCode: string) => void;
  delayFn?: (ms: number) => Promise<void>;
}

function formatUtcDateIso(epochMs: number): string {
  const dt = new Date(epochMs);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(
    dt.getUTCDate(),
  ).padStart(2, '0')}`;
}

export class PostgresDatabaseRuntime implements DatabaseRuntime {
  readonly provider = 'postgres' as const;
  readonly bookings: PostgresBookingRepository;
  readonly portals: PostgresPortalRepository;

  private initialized: InitializedPgRuntime | null = null;
  private initPromise: Promise<DatabaseInitSummary> | null = null;
  private closePromise: Promise<DatabaseCloseResult> | null = null;
  private readonly nestedTxStore = new AsyncLocalStorage<boolean>();

  constructor(private readonly options: PostgresDatabaseRuntimeOptions = {}) {
    const getPool = (): PgPoolLike => {
      if (!this.initialized) {
        throw new DatabaseUnavailableError(
          'PostgreSQL database runtime is not initialized or has been closed.',
        );
      }
      return this.initialized.pool;
    };

    this.bookings = new PostgresBookingRepository(getPool, undefined, this.env);
    this.portals = new PostgresPortalRepository(getPool, undefined, this.env);
  }

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  get idleErrorCount(): number {
    return this.initialized?.getIdleErrorCount() ?? 0;
  }

  async init(initOptions: DatabaseInitOptions = {}): Promise<DatabaseInitSummary> {
    const retentionDays = getRetentionDays(this.env);
    if (this.initialized) {
      return {
        provider: 'postgres',
        retentionDays,
        purgedCount: 0,
        sanitizedTarget: this.initialized.sanitizedTarget,
      };
    }
    if (this.initPromise) {
      return this.initPromise;
    }

    const shouldPurge = initOptions.runStartupPurge ?? isRetentionEnabledFromEnv(this.env);

    this.initPromise = (async () => {
      try {
        const config = this.options.config ?? parsePgConnectionConfigFromEnv(this.env);

        const runtime = await initPgPoolWithRetry({
          config,
          enforceLeastPrivilege: this.options.enforceLeastPrivilege ?? true,
          expectedRuntimeRole: this.options.expectedRuntimeRole ?? 'kdc_app',
          verifyPortalTables: this.options.verifyPortalTables ?? true,
          maxAttempts: this.options.maxAttempts,
          retryDelayMs: this.options.retryDelayMs,
          PoolConstructor: this.options.PoolConstructor,
          onIdleError: this.options.onIdleError,
          delayFn: this.options.delayFn,
        });

        this.initialized = runtime;
        if (!shouldPurge) {
          return {
            provider: 'postgres',
            retentionDays,
            purgedCount: 0,
            sanitizedTarget: runtime.sanitizedTarget,
          };
        }
        try {
          const purgedCount = await this.purgeExpiredRecords();
          return {
            provider: 'postgres',
            retentionDays,
            purgedCount,
            sanitizedTarget: runtime.sanitizedTarget,
          };
        } catch (purgeErr) {
          this.initialized = null;
          await runtime.close().catch(() => {});
          throw purgeErr;
        }
      } catch (err) {
        mapPostgresError(err);
      } finally {
        this.initPromise = null;
      }
    })();

    return this.initPromise;
  }

  async withTransaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    if (this.nestedTxStore.getStore()) {
      throw new DatabaseTransactionError('Nested top-level transactions are not supported.');
    }

    const pool = this.initialized?.pool;
    if (!pool) {
      throw new DatabaseUnavailableError(
        'PostgreSQL database runtime is not initialized or has been closed.',
      );
    }

    const getActivePool = (): PgPoolLike => {
      if (!this.initialized) {
        throw new DatabaseUnavailableError(
          'PostgreSQL database runtime is not initialized or has been closed.',
        );
      }
      return this.initialized.pool;
    };

    const tx = await beginPostgresTransaction(
      pool,
      (boundTx) => new PostgresBookingRepository(getActivePool, boundTx, this.env),
      (boundTx) => new PostgresPortalRepository(getActivePool, boundTx, this.env),
    );

    return this.nestedTxStore.run(true, async () => {
      try {
        const result = await fn(tx);
        if (tx.isActive) {
          await tx.commit();
        }
        return result;
      } catch (err) {
        if (tx.isActive) {
          try {
            await tx.rollback();
          } catch {
            // Preserve root error across secondary rollback failures (SIG-03)
          }
        }
        throw err;
      }
    });
  }

  async purgeExpiredRecords(nowMs = Date.now()): Promise<number> {
    const pool = this.initialized?.pool;
    if (!pool) {
      throw new DatabaseUnavailableError(
        'PostgreSQL database runtime is not initialized or has been closed.',
      );
    }

    const retentionDays = getRetentionDays(this.env);
    const cutoffIso = formatUtcDateIso(nowMs - retentionDays * 24 * 60 * 60 * 1000);
    const ipCutoffIso = formatUtcDateIso(nowMs - 7 * 24 * 60 * 60 * 1000);

    try {
      return await withPgTransaction(pool, async (client) => {
        // Coordinate across replicas with a non-blocking transaction-scoped advisory lock
        // so concurrent startups or staggered ticks do not duplicate full retention sweeps.
        const lockRows = await executePgQuery<{ acquired?: boolean }>(
          client,
          'SELECT pg_try_advisory_xact_lock(4, 194827361) AS acquired',
        );
        if (lockRows.length > 0 && lockRows[0].acquired === false) {
          return 0;
        }

        const deletedAppointments = await executePgQuery<{ id: string }>(
          client,
          `DELETE FROM public.appointments a
           WHERE a.visit_date < $1
             AND NOT EXISTS (
               SELECT 1 FROM public.payments p WHERE p.appointment_id = a.id
             )
             AND NOT EXISTS (
               SELECT 1 FROM public.clinical_records c WHERE c.appointment_id = a.id
             )
           RETURNING a.id`,
          [cutoffIso],
        );

        await executePgQuery(
          client,
          'DELETE FROM public.ip_daily_bookings WHERE booking_date < $1',
          [ipCutoffIso],
        );
        await executePgQuery(
          client,
          'DELETE FROM public.desk_sessions WHERE expires_at <= $1',
          [nowMs],
        );
        await executePgQuery(
          client,
          'DELETE FROM public.portal_sessions WHERE expires_at <= $1',
          [nowMs],
        );

        return deletedAppointments.length;
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async checkHealth(timeoutMs = 2000): Promise<DatabaseHealthStatus> {
    if (!this.initialized) {
      return {
        ok: false,
        provider: 'postgres',
        latencyMs: 0,
        errorTag: 'POSTGRES_CLOSED',
      };
    }

    const res = await checkPgHealth(this.initialized.pool, { timeoutMs });
    return {
      ok: res.ok,
      provider: 'postgres',
      latencyMs: res.latencyMs,
      ...(res.errorTag ? { errorTag: res.errorTag } : {}),
    };
  }

  async close(drainTimeoutMs = 3000): Promise<DatabaseCloseResult> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closePromise = (async () => {
      if (this.initPromise) {
        await this.initPromise.catch(() => {});
      }
      const active = this.initialized;
      if (!active) {
        return { closed: true, timedOut: false };
      }
      this.initialized = null;
      const res = await active.close(drainTimeoutMs);
      return {
        closed: res.closed,
        timedOut: res.timedOut,
      };
    })();

    try {
      return await this.closePromise;
    } finally {
      this.closePromise = null;
    }
  }
}

export function createPostgresDatabaseRuntime(
  options: PostgresDatabaseRuntimeOptions = {},
): DatabaseRuntime {
  return new PostgresDatabaseRuntime(options);
}
