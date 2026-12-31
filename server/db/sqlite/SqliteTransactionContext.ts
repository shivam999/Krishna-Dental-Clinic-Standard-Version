import { getSharedSqliteDb } from '../../bookingsDb.ts';
import { DatabaseTransactionError } from '../errors/DatabaseErrors.ts';
import type { BookingRepository } from '../interfaces/BookingRepository.ts';
import type { PortalRepository } from '../interfaces/PortalRepository.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import { mapSqliteError } from './sqliteErrorMapper.ts';

/**
 * Synchronous-backed SQLite transaction owning a single top-level `BEGIN IMMEDIATE` lock.
 * Lock order invariant: parent `appointments` rows before child `payments` / `payment_audit_log`.
 */
export class SqliteTransactionContext implements TransactionContext {
  private active = false;
  readonly bookings: BookingRepository;
  readonly portals: PortalRepository;

  constructor(bookings: BookingRepository, portals: PortalRepository) {
    this.bookings = bookings;
    this.portals = portals;

    const db = getSharedSqliteDb();
    if (db.isTransaction) {
      throw new DatabaseTransactionError('Nested top-level transactions are not supported.');
    }
    try {
      db.exec('BEGIN IMMEDIATE;');
      this.active = true;
    } catch (err) {
      mapSqliteError(err);
    }
  }

  get isActive(): boolean {
    return this.active;
  }

  async commit(): Promise<void> {
    if (!this.active) {
      throw new DatabaseTransactionError('Cannot commit an inactive SQLite transaction.');
    }
    try {
      getSharedSqliteDb().exec('COMMIT;');
      this.active = false;
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async rollback(): Promise<void> {
    if (!this.active) {
      return;
    }
    this.active = false;
    try {
      const db = getSharedSqliteDb();
      if (db.isTransaction) {
        db.exec('ROLLBACK;');
      }
    } catch (err) {
      mapSqliteError(err);
    }
  }
}
