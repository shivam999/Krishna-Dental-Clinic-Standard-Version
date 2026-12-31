import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  AppointmentInUseError,
  DatabaseConfigurationError,
  DatabaseConnectionError,
  DatabaseError,
  DatabaseTransactionError,
  DatabaseUnavailableError,
  DuplicatePaymentError,
  InsufficientPermissionsError,
  PaymentValidationError,
  RecordNotFoundError,
  SlotConflictError,
  UniqueConstraintError,
  inrToPaise,
  paiseToInr,
  toIsoTimestampString,
  toSafeEpochMillis,
  type BookingRepository,
  type DatabaseRuntime,
  type PortalRepository,
  type TransactionContext,
} from '../server/db/index.ts';

test('domain error hierarchy exposes typed codes without leaking driver SQLSTATE details', () => {
  const errs: DatabaseError[] = [
    new DatabaseConfigurationError('bad config'),
    new DatabaseConnectionError('conn failed'),
    new DatabaseUnavailableError('down'),
    new DatabaseTransactionError('tx aborted'),
    new UniqueConstraintError('duplicate key', 'slip_code'),
    new SlotConflictError(),
    new InsufficientPermissionsError('denied', 'canRefundPayments'),
    new RecordNotFoundError('Appointment', 'kdc-123'),
    new AppointmentInUseError(),
    new PaymentValidationError('bad amount', 'OVERPAYMENT_BLOCKED'),
    new DuplicatePaymentError('KDC-RCP-20261211-1234ABCD', { id: 'pay-1' }),
  ];

  for (const err of errs) {
    assert.ok(err instanceof Error);
    assert.ok(err instanceof DatabaseError);
    assert.ok(typeof err.code === 'string' && err.code.length > 0);
    assert.doesNotMatch(err.code, /^\d{2}[A-Z0-9]{3}$/);
  }
});

test('toSafeEpochMillis safely parses PG BIGINT strings and rejects precision overflow', () => {
  assert.equal(toSafeEpochMillis(1796999999000, 'expires_at'), 1796999999000);
  assert.equal(toSafeEpochMillis('1796999999000', 'expires_at'), 1796999999000);
  assert.equal(toSafeEpochMillis(1796999999000n, 'expires_at'), 1796999999000);
  assert.equal(toSafeEpochMillis(Number.MAX_SAFE_INTEGER, 'expires_at'), Number.MAX_SAFE_INTEGER);

  assert.throws(() => toSafeEpochMillis(-1, 'expires_at'), DatabaseError);
  assert.throws(() => toSafeEpochMillis(12.34, 'expires_at'), DatabaseError);
  assert.throws(() => toSafeEpochMillis('not-a-number', 'expires_at'), DatabaseError);
  assert.throws(
    () => toSafeEpochMillis(BigInt(Number.MAX_SAFE_INTEGER) + 1n, 'expires_at'),
    DatabaseError,
  );
  assert.throws(() => toSafeEpochMillis('9007199254740992', 'expires_at'), DatabaseError);
});

test('toIsoTimestampString normalizes Date and ISO strings consistently', () => {
  const d = new Date('2026-12-11T08:15:30.000Z');
  assert.equal(toIsoTimestampString(d), '2026-12-11T08:15:30.000Z');
  assert.equal(toIsoTimestampString('2026-12-11T13:45:30+05:30'), '2026-12-11T08:15:30.000Z');
  assert.throws(() => toIsoTimestampString(new Date('invalid')), DatabaseError);
  assert.throws(() => toIsoTimestampString('invalid-date'), DatabaseError);
});

test('integer paise conversion helpers avoid floating-point drift and reject out-of-range amounts', () => {
  assert.equal(inrToPaise(19.99), 1999);
  assert.equal(paiseToInr(1999), 19.99);
  assert.equal(inrToPaise(0), 0);
  assert.equal(inrToPaise(-1), null);
  assert.equal(inrToPaise(Number.NaN), null);
  assert.equal(inrToPaise('100'), null);
  assert.equal(inrToPaise(10_000_001), null);
});

test('shared repository interfaces remain strictly asynchronous and free of sqlite/pg driver imports', () => {
  const dbDir = path.resolve(process.cwd(), 'server', 'db');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) files.push(full);
    }
  };
  walk(dbDir);

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:sqlite['"]/, `${file} must not import node:sqlite`);
    assert.doesNotMatch(src, /from\s+['"]pg['"]/, `${file} must not import pg`);
    assert.doesNotMatch(
      src,
      /(?:[:<|&\[]|\bas)\s*any\b/,
      `${file} must avoid unsafe any types`,
    );
  }

  // Compile-time structural type check verifying async contract shapes exist cleanly
  type AssertAsync<T extends (...args: never[]) => unknown> =
    ReturnType<T> extends Promise<unknown> ? true : never;
  const bookingCreateAsync: AssertAsync<BookingRepository['createAppointmentWithQuotas']> = true;
  const portalPayAsync: AssertAsync<PortalRepository['createPaymentRecord']> = true;
  const portalRefundAsync: AssertAsync<PortalRepository['processPaymentRefund']> = true;
  const runtimeInitAsync: AssertAsync<DatabaseRuntime['init']> = true;
  const txCommitAsync: AssertAsync<TransactionContext['commit']> = true;
  assert.equal(
    bookingCreateAsync && portalPayAsync && portalRefundAsync && runtimeInitAsync && txCommitAsync,
    true,
  );
});
