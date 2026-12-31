import {
  shouldDestroyPgClientOnError,
  withPgTransaction,
  type PgClientLike,
  type PgPoolLike,
} from '../../pgConnection.ts';
import type { PgQueryable } from '../../pgSchemaVerify.ts';
import { DatabaseTransactionError } from '../errors/DatabaseErrors.ts';
import type { BookingRepository } from '../interfaces/BookingRepository.ts';
import type { PortalRepository } from '../interfaces/PortalRepository.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import { mapPostgresError } from './postgresErrorMapper.ts';

const pgTxClientRegistry = new WeakMap<TransactionContext, PgClientLike>();

export function resolvePgExecutor(pool: PgPoolLike, tx?: TransactionContext): PgQueryable {
  if (tx === undefined) {
    return pool;
  }
  if (!tx.isActive) {
    throw new DatabaseTransactionError('PostgreSQL transaction context is no longer active.');
  }
  const client = pgTxClientRegistry.get(tx);
  if (!client) {
    throw new DatabaseTransactionError(
      'Provided transaction context is not bound to an active PostgreSQL client.',
    );
  }
  return client;
}

export async function runWithPgExecutor<T>(
  pool: PgPoolLike,
  tx: TransactionContext | undefined,
  fn: (executor: PgQueryable, inTransaction: boolean) => Promise<T>,
): Promise<T> {
  if (tx !== undefined) {
    const client = resolvePgExecutor(pool, tx);
    return fn(client, true);
  }
  return withPgTransaction(pool, (client) => fn(client, true));
}

export async function beginPostgresTransaction(
  pool: PgPoolLike,
  createBookings: (tx: TransactionContext) => BookingRepository,
  createPortals: (tx: TransactionContext) => PortalRepository,
): Promise<PostgresTransactionContext> {
  let client: PgClientLike;
  try {
    client = await pool.connect();
  } catch (err) {
    mapPostgresError(err);
  }

  try {
    await client.query('BEGIN');
  } catch (err) {
    client.release(shouldDestroyPgClientOnError(err));
    mapPostgresError(err);
  }

  return new PostgresTransactionContext(client, createBookings, createPortals);
}

/**
 * Pool-checked-out PostgreSQL transaction context implementing Stage 2 `TransactionContext`
 * without exposing `PgClientLike` across repository interfaces.
 */
export class PostgresTransactionContext implements TransactionContext {
  private active = true;
  private released = false;
  readonly bookings: BookingRepository;
  readonly portals: PortalRepository;

  constructor(
    private readonly client: PgClientLike,
    createBookings: (tx: TransactionContext) => BookingRepository,
    createPortals: (tx: TransactionContext) => PortalRepository,
  ) {
    pgTxClientRegistry.set(this, client);
    this.bookings = createBookings(this);
    this.portals = createPortals(this);
  }

  get isActive(): boolean {
    return this.active;
  }

  private releaseOnce(destroyErr?: Error | boolean): void {
    if (this.released) return;
    this.released = true;
    pgTxClientRegistry.delete(this);
    this.client.release(destroyErr);
  }

  async commit(): Promise<void> {
    if (!this.active) {
      throw new DatabaseTransactionError('Cannot commit an inactive PostgreSQL transaction.');
    }
    try {
      await this.client.query('COMMIT');
      this.active = false;
      this.releaseOnce();
    } catch (err) {
      const destroy = shouldDestroyPgClientOnError(err);
      await this.client.query('ROLLBACK').catch(() => {});
      this.active = false;
      this.releaseOnce(destroy ? (err instanceof Error ? err : true) : undefined);
      mapPostgresError(err);
    }
  }

  async rollback(): Promise<void> {
    if (!this.active) {
      return;
    }
    this.active = false;
    let destroyErr: Error | undefined;
    try {
      await this.client.query('ROLLBACK');
    } catch (err) {
      if (shouldDestroyPgClientOnError(err)) {
        destroyErr = err instanceof Error ? err : new Error('Broken PostgreSQL rollback client');
      }
      mapPostgresError(err);
    } finally {
      this.releaseOnce(destroyErr);
    }
  }
}
