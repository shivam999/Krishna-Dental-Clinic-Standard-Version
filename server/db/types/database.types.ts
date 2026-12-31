import { DatabaseError } from '../errors/DatabaseErrors.ts';

export type DatabaseProvider = 'sqlite' | 'postgres';

/**
 * Epoch timestamp in milliseconds.
 * PostgreSQL maps this to BIGINT (`int8`), which `node-postgres` returns as string by default.
 * Adapters must use `toSafeEpochMillis` so values exceeding `Number.MAX_SAFE_INTEGER` throw
 * cleanly instead of silently losing precision.
 */
export type EpochMillis = number;

export function toSafeEpochMillis(value: number | string | bigint, fieldName = 'epoch'): EpochMillis {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new DatabaseError(
        'DATABASE_TRANSACTION_ERROR',
        `Invalid non-negative safe integer timestamp for ${fieldName}.`,
      );
    }
    return value;
  }

  if (typeof value === 'bigint') {
    if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new DatabaseError(
        'DATABASE_TRANSACTION_ERROR',
        `BIGINT timestamp for ${fieldName} exceeds JavaScript MAX_SAFE_INTEGER.`,
      );
    }
    return Number(value);
  }

  const trimmed = typeof value === 'string' ? value.trim() : '';
  if (!/^\d+$/.test(trimmed)) {
    throw new DatabaseError(
      'DATABASE_TRANSACTION_ERROR',
      `Malformed integer string for ${fieldName}.`,
    );
  }
  const parsedBigInt = BigInt(trimmed);
  if (parsedBigInt > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new DatabaseError(
      'DATABASE_TRANSACTION_ERROR',
      `BIGINT timestamp string for ${fieldName} exceeds JavaScript MAX_SAFE_INTEGER.`,
    );
  }
  return Number(parsedBigInt);
}

/**
 * Formats SQLite TEXT timestamps or PostgreSQL TIMESTAMPTZ Date/string values into canonical ISO-8601 UTC strings.
 */
export function toIsoTimestampString(value: Date | string, fieldName = 'timestamp'): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new DatabaseError('DATABASE_TRANSACTION_ERROR', `Invalid Date for ${fieldName}.`);
    }
    return value.toISOString();
  }
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) {
    throw new DatabaseError(
      'DATABASE_TRANSACTION_ERROR',
      `Malformed ISO timestamp string for ${fieldName}.`,
    );
  }
  return new Date(parsed).toISOString();
}

export interface DatabaseInitOptions {
  /**
   * Whether `init()` should run `purgeExpiredRecords()` inline during runtime initialization.
   * Defaults to `isRetentionEnabledFromEnv(env)`. `server.ts` passes `false` so startup retention
   * executes through the unified `RetentionScheduler` (obeying `RETENTION_ENABLED=false` and
   * distributed Redis cooldown leases).
   */
  runStartupPurge?: boolean;
}

export interface DatabaseInitSummary {
  provider: DatabaseProvider;
  retentionDays: number;
  purgedCount: number;
  /** Redacted connection target (hostname:port/db) or file identifier; never includes credentials. */
  sanitizedTarget?: string;
}

export interface DatabaseHealthStatus {
  ok: boolean;
  provider: DatabaseProvider;
  latencyMs: number;
  errorTag?: string;
}

export interface DatabaseCloseResult {
  closed: boolean;
  checkpointed?: boolean;
  walBusy?: boolean;
  walFrames?: number;
  walCheckpointedFrames?: number;
  walRemainingBytes?: number;
  timedOut?: boolean;
}
