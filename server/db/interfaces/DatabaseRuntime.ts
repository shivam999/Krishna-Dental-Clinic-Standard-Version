import type {
  DatabaseCloseResult,
  DatabaseHealthStatus,
  DatabaseInitOptions,
  DatabaseInitSummary,
  DatabaseProvider,
} from '../types/database.types.ts';
import type { BookingRepository } from './BookingRepository.ts';
import type { PortalRepository } from './PortalRepository.ts';
import type { TransactionContext } from './TransactionContext.ts';

/**
 * Provider-agnostic runtime lifecycle contract implemented by SQLite and PostgreSQL adapters.
 */
export interface DatabaseRuntime {
  readonly provider: DatabaseProvider;
  readonly bookings: BookingRepository;
  readonly portals: PortalRepository;

  /** Initializes connection/schema checks and optional startup retention maintenance. */
  init(options?: DatabaseInitOptions): Promise<DatabaseInitSummary>;

  /**
   * Runs `fn` inside a top-level ACID transaction owned by this runtime.
   * Commits on resolve, rolls back cleanly on any rejection, and releases driver handles.
   */
  withTransaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T>;

  /** Removes expired sessions, old IP quota rows, and eligible expired appointments. */
  purgeExpiredRecords(nowMs?: number): Promise<number>;

  /** Executes a lightweight database readiness probe suitable for `/healthz`. */
  checkHealth(timeoutMs?: number): Promise<DatabaseHealthStatus>;

  /** Drains/checkpoints and closes underlying database resources idempotently. */
  close(drainTimeoutMs?: number): Promise<DatabaseCloseResult>;
}
