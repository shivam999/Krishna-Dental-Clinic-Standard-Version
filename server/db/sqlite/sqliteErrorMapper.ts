import {
  DuplicatePaymentError as LegacyDuplicatePaymentError,
  PaymentValidationError as LegacyPaymentValidationError,
} from '../../portalDb.ts';
import { SlotConflictError as LegacySlotConflictError } from '../../bookingsDb.ts';
import {
  AppointmentInUseError,
  DatabaseError,
  DatabaseTransactionError,
  DatabaseUnavailableError,
  DuplicatePaymentError,
  PaymentValidationError,
  SlotConflictError,
  UniqueConstraintError,
  type PaymentValidationErrorCode,
} from '../errors/DatabaseErrors.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';

const PAYMENT_ERROR_CODES = new Set<string>([
  'PAYMENT_VALIDATION_ERROR',
  'PAYMENT_NOT_CONFIRMED',
  'OVERPAYMENT_BLOCKED',
  'BILL_MISMATCH',
  'SENSITIVE_DATA_BLOCKED',
  'APPOINTMENT_NOT_FOUND',
]);

export function mapSqliteError(err: unknown): never {
  if (err instanceof DatabaseError) {
    throw err;
  }

  if (err instanceof LegacySlotConflictError) {
    throw new SlotConflictError(err.message, err);
  }

  if (err instanceof LegacyDuplicatePaymentError) {
    throw new DuplicatePaymentError(err.existingReceiptNumber, err.existingPayment, err);
  }

  if (err instanceof LegacyPaymentValidationError) {
    const code: PaymentValidationErrorCode = PAYMENT_ERROR_CODES.has(err.code)
      ? (err.code as PaymentValidationErrorCode)
      : 'PAYMENT_VALIDATION_ERROR';
    throw new PaymentValidationError(err.message, code, err.existingReceiptNumber, err);
  }

  const msg = err instanceof Error ? err.message : String(err);

  if (
    msg.includes('database connection has been closed') ||
    msg.includes('not open') ||
    msg.includes('SQLITE_CANTOPEN')
  ) {
    throw new DatabaseUnavailableError('SQLite database connection is closed or unavailable.', err);
  }

  if (msg.includes('FOREIGN KEY constraint failed')) {
    throw new AppointmentInUseError(undefined, err);
  }

  if (msg.includes('UNIQUE constraint failed')) {
    if (msg.includes('appointments.visit_date') || msg.includes('idx_appointments_active_slot')) {
      throw new SlotConflictError(undefined, err);
    }
    const colMatch = msg.match(/UNIQUE constraint failed:\s*([^\s]+)/i);
    throw new UniqueConstraintError('Record violates a unique constraint.', colMatch?.[1], err);
  }

  if (
    msg.includes('SQLITE_BUSY') ||
    msg.includes('database is locked') ||
    msg.includes('SQLITE_BUSY_SNAPSHOT') ||
    msg.includes('SQLITE_BUSY_RECOVERY')
  ) {
    throw new DatabaseTransactionError(
      'SQLite transaction encountered transient lock contention (SQLITE_BUSY).',
      err,
      true,
    );
  }

  if (msg.includes('cannot start a transaction') || msg.includes('cannot commit')) {
    throw new DatabaseTransactionError(
      'SQLite transaction failed to acquire or commit a consistent lock.',
      err,
      false,
    );
  }

  throw err;
}

export function assertActiveSqliteTx(tx?: TransactionContext): void {
  if (tx === undefined) return;
  if (!tx.isActive) {
    throw new DatabaseTransactionError('SQLite transaction context is no longer active.');
  }
}
