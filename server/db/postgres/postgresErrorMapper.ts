import {
  NamedPreparedStatementForbiddenError,
  PgConfigurationError,
} from '../../pgConnection.ts';
import { PgSchemaVerificationError } from '../../pgSchemaVerify.ts';
import {
  AppointmentInUseError,
  DatabaseConfigurationError,
  DatabaseConnectionError,
  DatabaseError,
  DatabaseTransactionError,
  DatabaseUnavailableError,
  InsufficientPermissionsError,
  SlotConflictError,
  UniqueConstraintError,
} from '../errors/DatabaseErrors.ts';

interface PgErrorShape {
  code?: unknown;
  constraint?: unknown;
  table?: unknown;
  detail?: unknown;
  message?: unknown;
}

const CONNECTION_FAILURE_PG_CODES = new Set([
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
]);

const SOCKET_CONNECTION_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
]);

const UNAVAILABLE_PG_CODES = new Set([
  '57P01', // admin_shutdown
  '57P02', // crash_shutdown
  '57P03', // cannot_connect_now
  '53300', // too_many_connections
]);

const TRANSIENT_RETRYABLE_PG_CODES = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
  '55P03', // lock_not_available
]);

const NON_RETRYABLE_TRANSACTION_PG_CODES = new Set([
  '57014', // query_canceled / statement_timeout
  '22P02', // invalid_text_representation
  '23502', // not_null_violation
  '23514', // check_violation
  '25P02', // in_failed_sql_transaction
]);

export function mapPostgresError(err: unknown): never {
  if (err instanceof DatabaseError) {
    throw err;
  }

  if (err instanceof PgConfigurationError || err instanceof PgSchemaVerificationError) {
    throw new DatabaseConfigurationError(err.message, err);
  }

  if (err instanceof NamedPreparedStatementForbiddenError) {
    throw new DatabaseTransactionError(err.message, err);
  }

  const pgErr = (err && typeof err === 'object' ? err : {}) as PgErrorShape;
  const code = typeof pgErr.code === 'string' ? pgErr.code : '';
  const constraint = typeof pgErr.constraint === 'string' ? pgErr.constraint : undefined;
  const table = typeof pgErr.table === 'string' ? pgErr.table : '';
  const detail = typeof pgErr.detail === 'string' ? pgErr.detail : '';
  const msg = err instanceof Error ? err.message : String(err);
  const lowerMsg = msg.toLowerCase();

  if (code === '23505') {
    if (
      constraint === 'idx_appointments_active_slot' ||
      lowerMsg.includes('idx_appointments_active_slot')
    ) {
      throw new SlotConflictError(undefined, err);
    }
    throw new UniqueConstraintError('Record violates a unique constraint.', constraint, err);
  }

  if (code === '23001' || code === '23503') {
    if (
      table === 'payments' ||
      table === 'payment_audit_log' ||
      table === 'clinical_records' ||
      (constraint &&
        (constraint.includes('payments_appointment_id') ||
          constraint.includes('clinical_records_appointment_id'))) ||
      detail.includes('payments') ||
      detail.includes('clinical_records')
    ) {
      throw new AppointmentInUseError(undefined, err);
    }
    throw new DatabaseTransactionError(
      'Database referential integrity constraint prevented this operation.',
      err,
    );
  }

  if (code === '42501') {
    throw new InsufficientPermissionsError(
      'Database runtime role lacks required privilege for this operation.',
      undefined,
      err,
    );
  }

  if (TRANSIENT_RETRYABLE_PG_CODES.has(code)) {
    throw new DatabaseTransactionError(
      'PostgreSQL transaction encountered transient lock contention and can be retried.',
      err,
      true,
    );
  }

  if (NON_RETRYABLE_TRANSACTION_PG_CODES.has(code)) {
    throw new DatabaseTransactionError(
      'PostgreSQL transaction failed due to a non-retryable constraint or query error.',
      err,
      false,
    );
  }

  if (UNAVAILABLE_PG_CODES.has(code)) {
    throw new DatabaseUnavailableError(
      'PostgreSQL database service is temporarily unavailable.',
      err,
    );
  }

  if (CONNECTION_FAILURE_PG_CODES.has(code) || SOCKET_CONNECTION_CODES.has(code)) {
    throw new DatabaseConnectionError(
      'Failed to establish or maintain a connection to PostgreSQL.',
      err,
    );
  }

  if (
    lowerMsg.includes('cannot use a pool after calling end') ||
    lowerMsg.includes('pool has ended') ||
    lowerMsg.includes('client was closed') ||
    lowerMsg.includes('connection terminated') ||
    lowerMsg.includes('timeout exceeded when trying to connect')
  ) {
    throw new DatabaseUnavailableError('PostgreSQL connection pool is closed or unavailable.', err);
  }

  throw err;
}
