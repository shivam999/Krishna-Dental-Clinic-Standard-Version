import path from 'node:path';
import {
  checkBookingsDbHealth,
  closeBookingsDb,
  getSharedSqliteDb,
  initBookingsDb,
  purgeExpiredRecords as sqlitePurgeExpiredRecords,
} from '../../bookingsDb.ts';
import { initPortalTables } from '../../portalDb.ts';
import { isRetentionEnabledFromEnv } from '../../retentionScheduler.ts';
import type { DatabaseRuntime } from '../interfaces/DatabaseRuntime.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import type {
  DatabaseCloseResult,
  DatabaseHealthStatus,
  DatabaseInitOptions,
  DatabaseInitSummary,
} from '../types/database.types.ts';
import { SqliteBookingRepository } from './SqliteBookingRepository.ts';
import { SqlitePortalRepository } from './SqlitePortalRepository.ts';
import { SqliteTransactionContext } from './SqliteTransactionContext.ts';
import { mapSqliteError } from './sqliteErrorMapper.ts';

export interface SqliteDatabaseRuntimeOptions {
  env?: Record<string, string | undefined>;
}

export class SqliteDatabaseRuntime implements DatabaseRuntime {
  readonly provider = 'sqlite' as const;
  readonly bookings = new SqliteBookingRepository();
  readonly portals: SqlitePortalRepository;

  constructor(private readonly options: SqliteDatabaseRuntimeOptions = {}) {
    this.portals = new SqlitePortalRepository(this.env);
  }

  private get env(): Record<string, string | undefined> {
    return this.options.env ?? process.env;
  }

  async init(initOptions: DatabaseInitOptions = {}): Promise<DatabaseInitSummary> {
    try {
      const env = this.env;
      const shouldPurge = initOptions.runStartupPurge ?? isRetentionEnabledFromEnv(env);
      const meta = initBookingsDb({ runRetentionPurge: false, env });
      initPortalTables(getSharedSqliteDb());
      const purgedCount = shouldPurge ? sqlitePurgeExpiredRecords({ env }) : 0;
      return {
        provider: 'sqlite',
        retentionDays: meta.retentionDays,
        purgedCount,
        sanitizedTarget: path.basename(meta.dbPath),
      };
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async withTransaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    const tx = new SqliteTransactionContext(this.bookings, this.portals);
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
          // Preserve root exception across secondary rollback failures
        }
      }
      throw err;
    }
  }

  async purgeExpiredRecords(nowMs?: number): Promise<number> {
    try {
      return sqlitePurgeExpiredRecords({ nowMs, env: this.env });
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async checkHealth(_timeoutMs?: number): Promise<DatabaseHealthStatus> {
    const startedAt = Date.now();
    const health = checkBookingsDbHealth();
    return {
      ok: health.ok,
      provider: 'sqlite',
      latencyMs: Date.now() - startedAt,
      ...(health.ok ? {} : { errorTag: 'SQLITE_UNHEALTHY' }),
    };
  }

  async close(_drainTimeoutMs?: number): Promise<DatabaseCloseResult> {
    const res = closeBookingsDb();
    return {
      closed: res.closed,
      checkpointed: res.checkpointed,
      walBusy: res.walBusy,
      ...(res.walFrames !== undefined ? { walFrames: res.walFrames } : {}),
      ...(res.walCheckpointedFrames !== undefined
        ? { walCheckpointedFrames: res.walCheckpointedFrames }
        : {}),
      ...(res.walRemainingBytes !== undefined ? { walRemainingBytes: res.walRemainingBytes } : {}),
      timedOut: false,
    };
  }
}

export function createSqliteDatabaseRuntime(
  options: SqliteDatabaseRuntimeOptions = {},
): DatabaseRuntime {
  return new SqliteDatabaseRuntime(options);
}
