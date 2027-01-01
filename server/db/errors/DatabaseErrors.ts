export type DatabaseErrorCode =
  | 'UNIQUE_CONSTRAINT_CONFLICT'
  | 'SLOT_CONFLICT'
  | 'INSUFFICIENT_PERMISSIONS'
  | 'RECORD_NOT_FOUND'
  | 'APPOINTMENT_IN_USE'
  | 'DATABASE_CONFIGURATION_ERROR'
  | 'DATABASE_CONNECTION_ERROR'
  | 'DATABASE_TRANSACTION_ERROR'
  | 'DATABASE_UNAVAILABLE'
  | 'PAYMENT_VALIDATION_ERROR'
  | 'PAYMENT_NOT_CONFIRMED'
  | 'OVERPAYMENT_BLOCKED'
  | 'BILL_MISMATCH'
  | 'SENSITIVE_DATA_BLOCKED'
  | 'APPOINTMENT_NOT_FOUND'
  | 'DUPLICATE_PAYMENT';

export class DatabaseError extends Error {
  readonly code: DatabaseErrorCode;
  readonly cause?: unknown;

  constructor(code: DatabaseErrorCode, message: string, cause?: unknown) {
    super(message);
    this.name = 'DatabaseError';
    this.code = code;
    if (cause !== undefined) {
      this.cause = cause;
    }
  }
}

export class DatabaseConfigurationError extends DatabaseError {
  constructor(message: string, cause?: unknown) {
    super('DATABASE_CONFIGURATION_ERROR', message, cause);
    this.name = 'DatabaseConfigurationError';
  }
}

export class DatabaseConnectionError extends DatabaseError {
  constructor(message = 'Unable to connect to the configured database.', cause?: unknown) {
    super('DATABASE_CONNECTION_ERROR', message, cause);
    this.name = 'DatabaseConnectionError';
  }
}

export class DatabaseUnavailableError extends DatabaseError {
  constructor(message = 'Database service is unavailable.', cause?: unknown) {
    super('DATABASE_UNAVAILABLE', message, cause);
    this.name = 'DatabaseUnavailableError';
  }
}

export class DatabaseTransactionError extends DatabaseError {
  readonly retryable: boolean;

  constructor(
    message = 'Database transaction failed and could not be committed.',
    cause?: unknown,
    retryable = false,
  ) {
    super('DATABASE_TRANSACTION_ERROR', message, cause);
    this.name = 'DatabaseTransactionError';
    this.retryable = retryable;
  }
}

export function isTransientRetryableDbError(err: unknown): boolean {
  return err instanceof DatabaseTransactionError && err.retryable === true;
}

export class UniqueConstraintError extends DatabaseError {
  readonly field?: string;

  constructor(message = 'Record violates a unique constraint.', field?: string, cause?: unknown) {
    super('UNIQUE_CONSTRAINT_CONFLICT', message, cause);
    this.name = 'UniqueConstraintError';
    this.field = field;
  }
}

export class SlotConflictError extends DatabaseError {
  constructor(message = 'This 30-minute appointment slot has already been booked.', cause?: unknown) {
    super('SLOT_CONFLICT', message, cause);
    this.name = 'SlotConflictError';
  }
}

export class InsufficientPermissionsError extends DatabaseError {
  readonly requiredPermission?: string;

  constructor(
    message = 'Account lacks sufficient permissions for this operation.',
    requiredPermission?: string,
    cause?: unknown,
  ) {
    super('INSUFFICIENT_PERMISSIONS', message, cause);
    this.name = 'InsufficientPermissionsError';
    this.requiredPermission = requiredPermission;
  }
}

export class RecordNotFoundError extends DatabaseError {
  readonly entity: string;
  readonly identifier?: string;

  constructor(entity: string, identifier?: string, cause?: unknown) {
    super(
      'RECORD_NOT_FOUND',
      identifier ? `${entity} (${identifier}) was not found.` : `${entity} was not found.`,
      cause,
    );
    this.name = 'RecordNotFoundError';
    this.entity = entity;
    this.identifier = identifier;
  }
}

export class AppointmentInUseError extends DatabaseError {
  constructor(
    message = 'This appointment has linked payment or clinical records and cannot be deleted.',
    cause?: unknown,
  ) {
    super('APPOINTMENT_IN_USE', message, cause);
    this.name = 'AppointmentInUseError';
  }
}

export type PaymentValidationErrorCode =
  | 'PAYMENT_VALIDATION_ERROR'
  | 'PAYMENT_NOT_CONFIRMED'
  | 'OVERPAYMENT_BLOCKED'
  | 'BILL_MISMATCH'
  | 'SENSITIVE_DATA_BLOCKED'
  | 'APPOINTMENT_NOT_FOUND';

export class PaymentValidationError extends DatabaseError {
  readonly existingReceiptNumber?: string;

  constructor(
    message: string,
    code: PaymentValidationErrorCode = 'PAYMENT_VALIDATION_ERROR',
    existingReceiptNumber?: string,
    cause?: unknown,
  ) {
    super(code, message, cause);
    this.name = 'PaymentValidationError';
    this.existingReceiptNumber = existingReceiptNumber;
  }
}

export class DuplicatePaymentError<TPayment = unknown> extends DatabaseError {
  readonly existingReceiptNumber: string;
  readonly existingPayment: TPayment;

  constructor(existingReceiptNumber: string, existingPayment: TPayment, cause?: unknown) {
    super(
      'DUPLICATE_PAYMENT',
      `Duplicate payment submission blocked. Receipt ${existingReceiptNumber} already recorded this transaction.`,
      cause,
    );
    this.name = 'DuplicatePaymentError';
    this.existingReceiptNumber = existingReceiptNumber;
    this.existingPayment = existingPayment;
  }
}
