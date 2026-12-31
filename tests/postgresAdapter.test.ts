import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import tls from 'node:tls';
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
  SlotConflictError,
  UniqueConstraintError,
} from '../server/db/index.ts';
import { createPostgresDatabaseRuntime } from '../server/db/postgres/PostgresDatabaseRuntime.ts';
import { computeIpHashCandidates } from '../server/db/postgres/postgresCryptoHelpers.ts';
import { mapPostgresError } from '../server/db/postgres/postgresErrorMapper.ts';
import {
  closePgPool,
  createManagedPgPool,
  executePgQuery,
  NamedPreparedStatementForbiddenError,
  parsePgConnectionConfigFromEnv,
  PgConfigurationError,
  type PgClientLike,
  type PgPoolLike,
} from '../server/pgConnection.ts';
import {
  PgSchemaVerificationError,
  REQUIRED_ACTIVE_SLOT_INDEX,
  REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES,
  REQUIRED_COLUMN_TYPES,
  REQUIRED_PORTAL_COLUMN_TYPES,
  verifyPgSchemaAndPrivileges,
  type PgQueryResultRow,
  type PgQueryable,
} from '../server/pgSchemaVerify.ts';

const VALID_TEST_PEM = tls.rootCertificates[0];

function buildTwelveTableSchemaMock(overrides: {
  missingTable?: string;
  wrongColumnType?: { table: string; column: string; dataType: string };
  kdcHasPaymentsDelete?: boolean;
  kdcHasAuditMut?: boolean;
  missingAuditPolicy?: string;
} = {}): PgQueryable {
  const allColumns = { ...REQUIRED_COLUMN_TYPES, ...REQUIRED_PORTAL_COLUMN_TYPES };

  return {
    async query(textOrConfig): Promise<{ rows: PgQueryResultRow[] }> {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;

      if (text.includes('FROM information_schema.tables')) {
        const tables = REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.filter(
          (t) => t !== overrides.missingTable,
        );
        return { rows: tables.map((table_name) => ({ table_name })) };
      }

      if (text.includes('FROM information_schema.columns')) {
        const rows: PgQueryResultRow[] = [];
        for (const [table, cols] of Object.entries(allColumns)) {
          for (const [col, types] of Object.entries(cols)) {
            let dataType = types[0];
            if (
              overrides.wrongColumnType &&
              overrides.wrongColumnType.table === table &&
              overrides.wrongColumnType.column === col
            ) {
              dataType = overrides.wrongColumnType.dataType;
            }
            rows.push({ table_name: table, column_name: col, data_type: dataType });
          }
        }
        return { rows };
      }

      if (text.includes('FROM pg_indexes')) {
        return {
          rows: [
            {
              indexname: REQUIRED_ACTIVE_SLOT_INDEX,
              indexdef:
                "CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes) WHERE (status = 'confirmed'::text)",
            },
          ],
        };
      }

      if (text.includes('FROM pg_class c')) {
        return {
          rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((tableName) => ({
            table_name: tableName,
            rls_enabled: true,
            owner_name: 'postgres',
          })),
        };
      }

      if (text.includes('SELECT rolname FROM pg_roles WHERE rolname = ANY')) {
        return { rows: [{ rolname: 'anon' }, { rolname: 'authenticated' }] };
      }

      if (text.includes('has_any_privilege')) {
        return { rows: [] };
      }

      if (text.includes('FROM pg_policies')) {
        const policies: PgQueryResultRow[] = [
          ...REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((t) => ({
            tablename: t,
            policyname: `kdc_app_${t}_rw`,
            cmd: 'ALL',
            policy_roles: ['kdc_app'],
          })),
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
        ];
        return {
          rows: policies.filter((row) => row.policyname !== overrides.missingAuditPolicy),
        };
      }

      if (text.includes('has_dangerous_priv')) {
        return {
          rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((tableName) => ({
            table_name: tableName,
            has_dangerous_priv: false,
            has_desk_config_mut: false,
            has_payments_delete: Boolean(
              overrides.kdcHasPaymentsDelete && tableName === 'payments',
            ),
            has_audit_mut: Boolean(
              overrides.kdcHasAuditMut && tableName === 'payment_audit_log',
            ),
          })),
        };
      }

      if (text.includes('FROM pg_roles r')) {
        return {
          rows: [
            {
              current_user: 'kdc_app',
              rolsuper: false,
              rolbypassrls: false,
              rolcreatedb: false,
              rolcreaterole: false,
              has_public_create: false,
            },
          ],
        };
      }

      return { rows: [] };
    },
  };
}

test('pgSchemaVerify enforces all 12 clinic & portal tables plus payment/audit policies when verifyPortalTables is enabled', async () => {
  const okRes = await verifyPgSchemaAndPrivileges(buildTwelveTableSchemaMock(), {
    verifyPortalTables: true,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.verifiedTables.length, 12);
  assert.equal(okRes.verifiedRlsTables.length, 12);

  await assert.rejects(
    () => verifyPgSchemaAndPrivileges(
      buildTwelveTableSchemaMock({ missingAuditPolicy: 'kdc_app_appointment_audit_insert' }),
      { verifyPortalTables: true },
    ),
    (err: unknown) => err instanceof PgSchemaVerificationError &&
      err.details.some((detail) => detail.includes('kdc_app_appointment_audit_insert')),
  );

  await assert.rejects(
    () =>
      verifyPgSchemaAndPrivileges(buildTwelveTableSchemaMock({ missingTable: 'payments' }), {
        verifyPortalTables: true,
      }),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('public.payments')),
  );

  await assert.rejects(
    () =>
      verifyPgSchemaAndPrivileges(
        buildTwelveTableSchemaMock({
          wrongColumnType: { table: 'payments', column: 'total_bill_paise', dataType: 'numeric' },
        }),
        { verifyPortalTables: true },
      ),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('payments.total_bill_paise')),
  );

  await assert.rejects(
    () =>
      verifyPgSchemaAndPrivileges(buildTwelveTableSchemaMock({ kdcHasPaymentsDelete: true }), {
        verifyPortalTables: true,
      }),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('DELETE on public.payments')),
  );

  await assert.rejects(
    () =>
      verifyPgSchemaAndPrivileges(buildTwelveTableSchemaMock({ kdcHasAuditMut: true }), {
        verifyPortalTables: true,
      }),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('UPDATE or DELETE on public.payment_audit_log')),
  );
});

test('postgresErrorMapper translates SQLSTATEs and driver errors into domain errors without leaking credentials', () => {
  assert.throws(
    () => mapPostgresError({ code: '23505', constraint: 'idx_appointments_active_slot' }),
    (err) => err instanceof SlotConflictError,
  );
  assert.throws(
    () => mapPostgresError({ code: '23505', constraint: 'appointments_slip_code_key' }),
    (err) => err instanceof UniqueConstraintError && err.field === 'appointments_slip_code_key',
  );
  assert.throws(
    () => mapPostgresError({ code: '23001', table: 'payments', constraint: 'payments_appointment_id_fkey' }),
    (err) => err instanceof AppointmentInUseError,
  );
  assert.throws(
    () => mapPostgresError({ code: '42501', message: 'permission denied for table payments' }),
    (err) => err instanceof InsufficientPermissionsError,
  );
  assert.throws(
    () => mapPostgresError({ code: '40P01', message: 'deadlock detected' }),
    (err) => err instanceof DatabaseTransactionError,
  );
  assert.throws(
    () => mapPostgresError(new NamedPreparedStatementForbiddenError()),
    (err) => err instanceof DatabaseTransactionError,
  );
  assert.throws(
    () => mapPostgresError(new PgConfigurationError('Invalid DATABASE_URL')),
    (err) => err instanceof DatabaseConfigurationError,
  );
  assert.throws(
    () => mapPostgresError(new PgSchemaVerificationError('Missing table', ['public.payments'])),
    (err) => err instanceof DatabaseConfigurationError,
  );
  assert.throws(
    () => mapPostgresError({ code: '08006', message: 'connection failure' }),
    (err) => err instanceof DatabaseConnectionError,
  );
  assert.throws(
    () => mapPostgresError({ code: '57P01', message: 'terminating connection due to admin command' }),
    (err) => err instanceof DatabaseUnavailableError,
  );
  assert.throws(
    () => mapPostgresError(new Error('Cannot use a pool after calling end')),
    (err) => err instanceof DatabaseUnavailableError,
  );
});

test('computeIpHashCandidates normalizes IPv6 cleanly and enables v2+v1 dual-read when HMAC secret is configured', () => {
  const prevSecret = process.env.IP_HASH_SECRET;
  const prevDeskSecret = process.env.DESK_SESSION_SECRET;

  try {
    delete process.env.IP_HASH_SECRET;
    delete process.env.DESK_SESSION_SECRET;
    const noSecret = computeIpHashCandidates(' 2001:0DB8:0000:0000:0000:0000:0000:0001 ');
    const expectedV1 = crypto.createHash('sha256').update('kdc-ip:2001:db8::1').digest('hex');
    assert.equal(noSecret.writeHash, expectedV1);
    assert.deepEqual(noSecret.readHashes, [expectedV1]);

    process.env.IP_HASH_SECRET = 'stage4-test-ip-secret';
    const withSecret = computeIpHashCandidates('198.51.100.7');
    assert.ok(withSecret.writeHash.startsWith('v2:'));
    assert.equal(withSecret.readHashes.length, 2);
    assert.equal(
      withSecret.readHashes[1],
      crypto.createHash('sha256').update('kdc-ip:198.51.100.7').digest('hex'),
    );
  } finally {
    if (prevSecret === undefined) delete process.env.IP_HASH_SECRET;
    else process.env.IP_HASH_SECRET = prevSecret;
    if (prevDeskSecret === undefined) delete process.env.DESK_SESSION_SECRET;
    else process.env.DESK_SESSION_SECRET = prevDeskSecret;
  }
});

test('PostgresDatabaseRuntime repositories enforce advisory locks, parent->child FOR UPDATE ordering, BIGINT/TIMESTAMPTZ normalization, and tx boundaries', async () => {
  interface RecordedQuery {
    scope: 'pool' | 'client';
    text: string;
    values: unknown[];
  }

  const schemaMock = buildTwelveTableSchemaMock();
  const recorded: RecordedQuery[] = [];
  let poolEnded = false;
  let simulateIpCount = 0;
  let simulatePhoneCount = 0;
  let simulateSlotConflict = false;
  let simulateReceiptCollisionOnce = false;
  let simulateHugeSlipEpoch = false;
  let simulateIdemConflict = false;
  let simulateFkRestrict = false;

  const baseDate = new Date('2026-12-12T10:00:00.000Z');
  const storedPaymentRow: PgQueryResultRow = {
    id: 'pay-pg-1',
    receipt_number: 'KDC-RCP-20261212-AABBCCDD',
    appointment_id: 'kdc-pg-1',
    patient_name: 'PG Patient',
    appointment_date: '2026-12-15',
    treatment_description: 'Root Canal',
    total_bill_paise: 200000,
    amount_paid_paise: 100000,
    outstanding_balance_paise: 100000,
    payment_mode: 'UPI',
    payment_status: 'Partially Paid',
    transaction_ref: 'UTR999',
    confirmed_received: true,
    payment_at: baseDate,
    recorded_by_account_id: 'acct-staff',
    recorded_by_name: 'Staff One',
    recorded_by_role: 'staff',
    refunded_paise: 0,
    idempotency_key: 'idem-pg-1',
    created_at: baseDate,
    updated_at: baseDate,
  };

  async function dispatchQuery(
    scope: 'pool' | 'client',
    textOrConfig: string | { text: string; values?: unknown[] },
    values?: unknown[],
  ): Promise<{ rows: PgQueryResultRow[] }> {
    if (poolEnded) {
      throw new Error('Cannot use a pool after calling end');
    }
    const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
    const norm = text.trim().replace(/\s+/g, ' ');
    const vals = (typeof textOrConfig === 'string' ? values : textOrConfig.values) ?? [];
    recorded.push({ scope, text: norm, values: vals });

    // Delegate schema/health catalog introspection queries cleanly
    if (
      norm.includes('information_schema') ||
      norm.includes('pg_indexes') ||
      norm.includes('pg_class') ||
      norm.includes('pg_roles') ||
      norm.includes('pg_policies') ||
      norm.includes('has_any_privilege') ||
      norm.includes('has_dangerous_priv') ||
      norm.includes('pg_namespace') ||
      norm.includes('pg_auth_members')
    ) {
      return schemaMock.query(textOrConfig, vals);
    }

    if (
      norm === 'SELECT 1 AS ok' ||
      norm.startsWith('BEGIN') ||
      norm === 'COMMIT' ||
      norm === 'ROLLBACK' ||
      norm.startsWith('SET LOCAL') ||
      norm.includes('SAVEPOINT') ||
      norm.includes('pg_advisory_xact_lock')
    ) {
      return { rows: norm === 'SELECT 1 AS ok' ? [{ ok: 1 }] : [] };
    }

    if (norm.includes('DELETE FROM public.appointments a')) {
      return { rows: [{ id: 'purged-1' }, { id: 'purged-2' }] };
    }

    if (norm.includes('FROM public.ip_daily_bookings')) {
      return { rows: [{ total: simulateIpCount }] };
    }

    if (norm.includes('SELECT COUNT(*)::int AS total FROM public.appointments')) {
      return { rows: [{ total: simulatePhoneCount }] };
    }

    if (norm.includes('INSERT INTO public.appointments')) {
      if (simulateSlotConflict) {
        const err = new Error('duplicate key value violates unique constraint') as Error & {
          code: string;
          constraint: string;
        };
        err.code = '23505';
        err.constraint = 'idx_appointments_active_slot';
        throw err;
      }
      return {
        rows: [
          {
            id: vals[0],
            status: 'confirmed',
            patient_name: vals[1],
            patient_age: vals[2],
            patient_gender: vals[3],
            patient_phone: vals[4],
            patient_email: vals[14] ?? null,
            patient_city: vals[5],
            patient_state: vals[6],
            visit_reason: vals[7],
            visit_date: vals[8],
            time_slot: vals[9],
            slot_start_minutes: vals[10],
            notes: vals[11],
            slip_code: vals[12],
            // PostgreSQL BIGINT comes back as decimal string from node-postgres
            slip_expires_at: simulateHugeSlipEpoch
              ? '9007199254740993'
              : String(vals[13]),
            clinic_notified: false,
            clinic_notify_channels: '',
            patient_notified: false,
            created_at: baseDate,
            updated_at: baseDate,
          },
        ],
      };
    }

    if (norm.includes('SELECT * FROM public.appointments WHERE id = $1')) {
      return {
        rows: [
          {
            id: vals[0],
            status: 'confirmed',
            patient_name: 'PG Patient',
            patient_age: null,
            patient_gender: null,
            patient_phone: '9876543210',
            patient_email: null,
            patient_city: null,
            patient_state: null,
            visit_reason: 'Checkup',
            visit_date: '2026-12-15',
            time_slot: '9:00 AM – 9:30 AM',
            slot_start_minutes: 540,
            notes: '',
            slip_code: 'ABCDEFGHIJKLMNOPQRSTUV',
            slip_expires_at: String(Date.now() + 60_000),
            clinic_notified: false,
            clinic_notify_channels: '',
            patient_notified: false,
            created_at: baseDate,
            updated_at: baseDate,
          },
        ],
      };
    }

    if (norm.includes('SELECT * FROM public.payments WHERE idempotency_key = $1')) {
      return { rows: simulateIdemConflict ? [{ ...storedPaymentRow }] : [] };
    }

    if (norm.includes('SELECT * FROM public.payments WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ ...storedPaymentRow }] };
    }

    if (norm.includes('UPDATE public.payments SET payment_mode')) {
      return {
        rows: [
          {
            ...storedPaymentRow,
            payment_mode: vals[0],
            transaction_ref: vals[1],
            treatment_description: vals[2],
          },
        ],
      };
    }

    if (norm.includes('DELETE FROM public.appointments WHERE id = $1')) {
      if (simulateFkRestrict) {
        const err = new Error('update or delete on table "appointments" violates restrict constraint') as Error & {
          code: string;
          table: string;
          constraint: string;
        };
        err.code = '23001';
        err.table = 'payments';
        err.constraint = 'payments_appointment_id_fkey';
        throw err;
      }
      return { rows: [{ id: vals[0] }] };
    }

    if (norm.includes('SELECT id, patient_name, visit_date FROM public.appointments WHERE id = $1 FOR UPDATE')) {
      return {
        rows: [{ id: vals[0], patient_name: 'PG Patient', visit_date: '2026-12-15' }],
      };
    }

    if (norm.includes('AND created_at >= $5::timestamptz')) {
      return { rows: [] };
    }

    if (
      norm.includes('SELECT total_bill_paise, amount_paid_paise') &&
      norm.includes('FROM public.payments')
    ) {
      return { rows: [] };
    }

    if (norm.includes('INSERT INTO public.payments')) {
      if (simulateReceiptCollisionOnce) {
        simulateReceiptCollisionOnce = false;
        const err = new Error('duplicate receipt number') as Error & {
          code: string;
          constraint: string;
        };
        err.code = '23505';
        err.constraint = 'payments_receipt_number_key';
        throw err;
      }
      return {
        rows: [
          {
            ...storedPaymentRow,
            id: vals[0],
            receipt_number: vals[1],
            amount_paid_paise: vals[7],
            outstanding_balance_paise: vals[8],
          },
        ],
      };
    }

    if (norm.includes('INSERT INTO public.payment_audit_log')) {
      return {
        rows: [
          {
            id: vals[0],
            payment_id: vals[1],
            action: norm.includes("'refunded'")
              ? 'refunded'
              : norm.includes("'corrected'")
                ? 'corrected'
                : 'created',
            actor_account_id: vals[2],
            actor_username: vals[3],
            actor_role: vals[4],
            details_json: vals[5],
            created_at: baseDate,
          },
        ],
      };
    }

    if (norm.includes('SELECT appointment_id FROM public.payments WHERE id = $1')) {
      return { rows: [{ appointment_id: 'kdc-pg-1' }] };
    }

    if (norm.includes('SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE')) {
      return { rows: [{ id: 'kdc-pg-1' }] };
    }

    if (norm.includes('FROM public.payments WHERE appointment_id = $1 ORDER BY created_at ASC FOR UPDATE')) {
      return { rows: [{ ...storedPaymentRow }] };
    }

    if (norm.includes('UPDATE public.payments SET refunded_paise')) {
      return {
        rows: [
          {
            ...storedPaymentRow,
            refunded_paise: vals[0],
            payment_status: vals[1],
            outstanding_balance_paise: vals[2],
          },
        ],
      };
    }

    if (norm.includes('FROM public.payments WHERE payment_at >=')) {
      return { rows: [{ ...storedPaymentRow }] };
    }

    return { rows: [] };
  }

  class MockPgPool implements PgPoolLike {
    on() {
      return this;
    }
    async end() {
      poolEnded = true;
    }
    query(textOrConfig: string | { text: string; values?: unknown[] }, values?: unknown[]) {
      return dispatchQuery('pool', textOrConfig, values);
    }
    async connect(): Promise<PgClientLike> {
      return {
        query(textOrConfig, values) {
          return dispatchQuery('client', textOrConfig, values);
        },
        release() {},
      };
    }
  }

  const runtime = createPostgresDatabaseRuntime({
    env: {
      DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
      SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
      BOOKING_RETENTION_DAYS: '90',
    },
    PoolConstructor: MockPgPool,
    maxAttempts: 1,
    retryDelayMs: 0,
  });

  // 1. Init checks 12 tables + runs initial purge
  const summary = await runtime.init();
  assert.equal(summary.provider, 'postgres');
  assert.equal(summary.purgedCount, 2);
  assert.equal(summary.sanitizedTarget, 'localhost:6543/postgres');

  // 2. Atomic booking enforces deterministic advisory lock order (namespace 1 BEFORE 2)
  recorded.length = 0;
  const createdRes = await runtime.bookings.createAppointmentWithQuotas({
    appointment: {
      id: 'kdc-pg-1',
      patientName: 'PG Patient',
      patientPhone: '9876543210',
      visitReason: 'Checkup',
      visitDate: '2026-12-15',
      timeSlot: '9:00 AM – 9:30 AM',
      slotStartMinutes: 540,
      notes: '',
      slipTtlMs: 86_400_000,
    },
    clientIp: '198.51.100.55',
    istToday: '2026-12-13',
    istMinutesNow: 480,
    maxDailyPerIp: 2,
    maxActivePerPhone: 2,
  });
  assert.equal(createdRes.outcome, 'created');
  if (createdRes.outcome === 'created') {
    assert.equal(typeof createdRes.appointment.slipExpiresAt, 'number');
    assert.equal(createdRes.appointment.createdAt, '2026-12-12T10:00:00.000Z');
  }

  const lock1Idx = recorded.findIndex((q) => q.text.includes('pg_advisory_xact_lock(1,'));
  const lock2Idx = recorded.findIndex((q) => q.text.includes('pg_advisory_xact_lock(2,'));
  const insertIdx = recorded.findIndex((q) => q.text.includes('INSERT INTO public.appointments'));
  const ipIncIdx = recorded.findIndex((q) => q.text.includes('INSERT INTO public.ip_daily_bookings'));
  assert.ok(lock1Idx > 0 && lock2Idx > lock1Idx && insertIdx > lock2Idx && ipIncIdx > insertIdx);

  // Quota short-circuits & SlotConflict rollback
  simulateIpCount = 2;
  const ipBlocked = await runtime.bookings.createAppointmentWithQuotas({
    appointment: {
      id: 'kdc-pg-2',
      patientName: 'PG Patient',
      patientPhone: '9876543210',
      visitReason: 'Checkup',
      visitDate: '2026-12-15',
      timeSlot: '9:30 AM – 10:00 AM',
      slotStartMinutes: 570,
      notes: '',
      slipTtlMs: 86_400_000,
    },
    clientIp: '198.51.100.55',
    istToday: '2026-12-13',
    istMinutesNow: 480,
    maxDailyPerIp: 2,
    maxActivePerPhone: 2,
  });
  assert.deepEqual(ipBlocked, { outcome: 'ip_limit_reached', dailyIpCount: 2 });

  simulateIpCount = 0;
  simulateSlotConflict = true;
  recorded.length = 0;
  await assert.rejects(
    () =>
      runtime.bookings.createAppointmentWithQuotas({
        appointment: {
          id: 'kdc-pg-conflict',
          patientName: 'PG Patient',
          patientPhone: '9876543210',
          visitReason: 'Checkup',
          visitDate: '2026-12-15',
          timeSlot: '9:00 AM – 9:30 AM',
          slotStartMinutes: 540,
          notes: '',
          slipTtlMs: 86_400_000,
        },
        clientIp: '198.51.100.55',
        istToday: '2026-12-13',
        istMinutesNow: 480,
        maxDailyPerIp: 2,
        maxActivePerPhone: 2,
      }),
    (err) => err instanceof SlotConflictError,
  );
  assert.ok(
    recorded.some((q) => q.text === 'ROLLBACK'),
    'SlotConflictError must roll back transaction cleanly',
  );
  assert.equal(
    recorded.some((q) => q.text.includes('INSERT INTO public.ip_daily_bookings')),
    false,
  );
  simulateSlotConflict = false;

  // BIGINT precision overflow guard on PostgreSQL int8 strings
  simulateHugeSlipEpoch = true;
  await assert.rejects(
    () =>
      runtime.bookings.createAppointmentRecord({
        id: 'kdc-pg-bigint',
        patientName: 'Overflow',
        patientPhone: '9876543210',
        visitReason: 'Checkup',
        visitDate: '2026-12-15',
        timeSlot: '10:00 AM – 10:30 AM',
        slotStartMinutes: 600,
        notes: '',
        slipTtlMs: 86_400_000,
      }),
    (err) =>
      err instanceof DatabaseError &&
      err.code === 'DATABASE_TRANSACTION_ERROR' &&
      /MAX_SAFE_INTEGER/.test(err.message),
  );
  simulateHugeSlipEpoch = false;

  // 3. Nested withTransaction protection rolls back cleanly
  recorded.length = 0;
  await assert.rejects(
    () =>
      runtime.withTransaction(async () => {
        await runtime.withTransaction(async () => {});
      }),
    (err) => err instanceof DatabaseTransactionError && /Nested/.test(err.message),
  );
  assert.ok(recorded.some((q) => q.text === 'ROLLBACK'));

  // 4. Payments: SAVEPOINT receipt retry, parent->child FOR UPDATE lock ordering, refund math, UTC date filtering
  const staffActor = {
    id: 'acct-staff',
    role: 'staff' as const,
    username: 'staff.user',
    displayName: 'Front Desk Staff',
    permissions: {
      canRecordPayments: true,
      canEditPayments: true,
      canRefundPayments: true,
      canManageAppointments: true,
      canEditClinicalNotes: false,
    },
  };

  simulateReceiptCollisionOnce = true;
  recorded.length = 0;
  const payRes = await runtime.portals.createPaymentRecord({
    appointmentId: 'kdc-pg-1',
    treatmentDescription: 'Root Canal',
    totalBill: 2000,
    amountPaid: 1000,
    paymentMode: 'UPI',
    transactionRef: 'UTR999',
    paymentConfirmed: true,
    idempotencyKey: 'idem-pg-1',
    actor: staffActor,
  });
  assert.equal(payRes.payment.paymentStatus, 'Partially Paid');
  assert.equal(payRes.payment.outstandingBalance, 1000);
  assert.ok(
    recorded.some((q) => q.text === 'ROLLBACK TO SAVEPOINT kdc_pay_insert; RELEASE SAVEPOINT kdc_pay_insert'),
    'Receipt collision must recover via savepoint retry without aborting transaction',
  );

  // Verify strict parent appointments lock BEFORE child payments lock during correction & refund
  recorded.length = 0;
  const corrRes = await runtime.portals.correctPaymentRecord({
    paymentId: 'pay-pg-1',
    transactionRef: 'UTR999-FIX',
    reason: 'Corrected reference tag',
    actor: staffActor,
  });
  assert.equal(corrRes?.payment.transactionRef, 'UTR999-FIX');
  const corrApptIdx = recorded.findIndex((q) =>
    q.text.includes('SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE'),
  );
  const corrPayIdx = recorded.findIndex((q) =>
    q.text.includes('SELECT * FROM public.payments WHERE id = $1 FOR UPDATE'),
  );
  assert.ok(corrApptIdx > 0 && corrPayIdx > corrApptIdx);

  recorded.length = 0;
  const refRes = await runtime.portals.processPaymentRefund({
    paymentId: 'pay-pg-1',
    refundAmount: 250.5,
    reason: 'Partial fee reversal',
    actor: staffActor,
  });
  assert.equal(refRes?.payment.refundedAmount, 250.5);
  assert.equal(refRes?.payment.outstandingBalance, 1250.5);

  const apptLockIdx = recorded.findIndex((q) =>
    q.text.includes('SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE'),
  );
  const payLockIdx = recorded.findIndex((q) =>
    q.text.includes('FROM public.payments WHERE appointment_id = $1 ORDER BY created_at ASC FOR UPDATE'),
  );
  assert.ok(
    apptLockIdx > 0 && payLockIdx > apptLockIdx,
    'Refunds must lock parent appointments row strictly before child payments rows',
  );

  // Verify validation still catches unconfirmed non-pending payments
  await assert.rejects(
    () =>
      runtime.portals.createPaymentRecord({
        appointmentId: 'kdc-pg-1',
        treatmentDescription: 'Checkup',
        totalBill: 500,
        amountPaid: 500,
        paymentMode: 'Cash',
        paymentConfirmed: false,
        actor: staffActor,
      }),
    (err) => err instanceof PaymentValidationError && err.code === 'PAYMENT_NOT_CONFIRMED',
  );

  // Verify idempotency duplicate raises DuplicatePaymentError and FK restrict raises AppointmentInUseError
  simulateIdemConflict = true;
  await assert.rejects(
    () =>
      runtime.portals.createPaymentRecord({
        appointmentId: 'kdc-pg-1',
        treatmentDescription: 'Root Canal',
        totalBill: 2000,
        amountPaid: 1000,
        paymentMode: 'UPI',
        paymentConfirmed: true,
        idempotencyKey: 'idem-pg-1',
        actor: staffActor,
      }),
    (err) =>
      err instanceof DuplicatePaymentError &&
      err.existingReceiptNumber === storedPaymentRow.receipt_number,
  );
  simulateIdemConflict = false;

  simulateFkRestrict = true;
  await assert.rejects(
    () => runtime.bookings.deleteAppointmentRecord('kdc-pg-1'),
    (err) => err instanceof AppointmentInUseError,
  );
  simulateFkRestrict = false;

  // Verify UTC date range bounds on payment_at match ISO calendar bounds
  recorded.length = 0;
  const filtered = await runtime.portals.listPaymentRecords({
    dateFrom: '2026-12-11',
    dateTo: '2026-12-12',
    mode: 'UPI',
  });
  assert.equal(filtered.length, 1);
  const rangeQuery = recorded.find((q) => q.text.includes('FROM public.payments WHERE'));
  assert.ok(rangeQuery);
  assert.equal(rangeQuery.values[0], '2026-12-11T00:00:00.000Z');
  assert.equal(rangeQuery.values[1], '2026-12-13T00:00:00.000Z');

  // 5. Health & close lifecycle
  const healthOk = await runtime.checkHealth(1500);
  assert.equal(healthOk.ok, true);
  assert.equal(healthOk.provider, 'postgres');

  const closed = await runtime.close(1000);
  assert.equal(closed.closed, true);

  const healthClosed = await runtime.checkHealth(1500);
  assert.equal(healthClosed.ok, false);
  assert.equal(healthClosed.errorTag, 'POSTGRES_CLOSED');

  await assert.rejects(
    () => runtime.bookings.getAppointmentById('kdc-pg-1'),
    (err) => err instanceof DatabaseUnavailableError,
  );
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  'Live PostgreSQL Stage 4: transactions, concurrency advisory locks, RLS, payment ledger & audit immutability',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const liveEnv = {
      ...process.env,
      DATABASE_URL: liveTestDbUrl,
    };
    const runtime = createPostgresDatabaseRuntime({
      env: liveEnv,
      enforceLeastPrivilege: true,
      verifyPortalTables: true,
    });

    const initSummary = await runtime.init();
    assert.equal(initSummary.provider, 'postgres');

    const checkManaged = createManagedPgPool(parsePgConnectionConfigFromEnv(liveEnv));
    const runTag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const offsetDays = crypto.randomInt(1, 3650);
    const visitDt = new Date(Date.UTC(2085, 0, 1 + offsetDays));
    const istTodayDt = new Date(visitDt.getTime() - 24 * 60 * 60 * 1000);
    const visitDate = visitDt.toISOString().slice(0, 10);
    const istToday = istTodayDt.toISOString().slice(0, 10);
    const apptId = `kdc-live-s4-${runTag}`;
    const raceApptA = `kdc-live-race-a-${runTag}`;
    const raceApptB = `kdc-live-race-b-${runTag}`;
    const quotaApptA = `kdc-live-quota-a-${runTag}`;
    const quotaApptB = `kdc-live-quota-b-${runTag}`;
    const rollbackApptId = `kdc-live-rb-${runTag}`;
    const staffUsername = `s4.staff.${runTag}`;
    const doctorUsername = `s4.doctor.${runTag}`;
    const staffId = `acct-live-staff-${runTag}`;
    const doctorId = `acct-live-doc-${runTag}`;

    try {
      // 1. Live RLS & kdc_app privilege checks across all 12 tables
      const rlsRows = await executePgQuery<{ tablename: string; rowsecurity: boolean }>(
        checkManaged.pool,
        `SELECT c.relname AS tablename, c.relrowsecurity AS rowsecurity
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind = 'r'
         ORDER BY c.relname`,
      );
      const rlsMap = new Map(rlsRows.map((r) => [r.tablename, r.rowsecurity]));
      for (const tbl of REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES) {
        assert.equal(rlsMap.get(tbl), true, `RLS must be enabled on public.${tbl}`);
      }

      const bypassRows = await executePgQuery<{ rolbypassrls: boolean }>(
        checkManaged.pool,
        `SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user`,
      );
      assert.equal(bypassRows[0]?.rolbypassrls, false, 'kdc_app must have NOBYPASSRLS');

      await assert.rejects(
        () => executePgQuery(checkManaged.pool, 'DELETE FROM public.payments WHERE id = $1', ['nonexistent']),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () =>
          executePgQuery(
            checkManaged.pool,
            'UPDATE public.payment_audit_log SET action = $1 WHERE id = $2',
            ['tampered', 'nonexistent'],
          ),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () =>
          executePgQuery(checkManaged.pool, 'DELETE FROM public.payment_audit_log WHERE id = $1', [
            'nonexistent',
          ]),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );

      // 2. Explicit transaction rollback & nested transaction rejection
      const rollbackIp = `198.51.100.${Math.floor(Math.random() * 200) + 10}`;
      await assert.rejects(
        () =>
          runtime.withTransaction(async (tx) => {
            await tx.bookings.createAppointmentWithQuotas({
              appointment: {
                id: rollbackApptId,
                patientName: 'Rollback Patient',
                patientPhone: '9876599900',
                visitReason: 'Checkup',
                visitDate,
                timeSlot: '9:00 AM – 9:30 AM',
                slotStartMinutes: 540,
                notes: '',
                slipTtlMs: 86_400_000,
              },
              clientIp: rollbackIp,
              istToday,
              istMinutesNow: 480,
              maxDailyPerIp: 3,
              maxActivePerPhone: 3,
            });
            throw new Error('Intentional live rollback trigger');
          }),
        /Intentional live rollback trigger/,
      );
      assert.equal(await runtime.bookings.getAppointmentById(rollbackApptId), null);
      assert.equal(await runtime.bookings.getDailyIpBookingCount(rollbackIp, istToday), 0);

      await assert.rejects(
        () =>
          runtime.withTransaction(async () => {
            await runtime.withTransaction(async () => 'nested');
          }),
        (err) => err instanceof DatabaseTransactionError,
      );

      // 3. Concurrency test A: simultaneous slot collision -> strictly 1 created, 1 SlotConflictError
      const slotRaceSettled = await Promise.allSettled([
        runtime.bookings.createAppointmentWithQuotas({
          appointment: {
            id: raceApptA,
            patientName: 'Race Patient A',
            patientPhone: '9876500001',
            visitReason: 'Cleaning',
            visitDate,
            timeSlot: '10:00 AM – 10:30 AM',
            slotStartMinutes: 600,
            notes: '',
            slipTtlMs: 86_400_000,
          },
          clientIp: '198.51.100.11',
          istToday,
          istMinutesNow: 480,
          maxDailyPerIp: 5,
          maxActivePerPhone: 5,
        }),
        runtime.bookings.createAppointmentWithQuotas({
          appointment: {
            id: raceApptB,
            patientName: 'Race Patient B',
            patientPhone: '9876500002',
            visitReason: 'Checkup',
            visitDate,
            timeSlot: '10:00 AM – 10:30 AM',
            slotStartMinutes: 600,
            notes: '',
            slipTtlMs: 86_400_000,
          },
          clientIp: '198.51.100.12',
          istToday,
          istMinutesNow: 480,
          maxDailyPerIp: 5,
          maxActivePerPhone: 5,
        }),
      ]);
      const raceWins = slotRaceSettled.filter(
        (r) => r.status === 'fulfilled' && r.value.outcome === 'created',
      );
      const raceConflicts = slotRaceSettled.filter(
        (r) => r.status === 'rejected' && r.reason instanceof SlotConflictError,
      );
      assert.equal(raceWins.length, 1, 'Exactly one concurrent slot booking should win');
      assert.equal(raceConflicts.length, 1, 'Competing concurrent booking must hit SlotConflictError');

      // 4. Concurrency test B: advisory lock serializes same-IP daily quota (maxDailyPerIp = 1)
      const sharedIp = `198.51.100.${Math.floor(Math.random() * 40) + 210}`;
      const quotaRace = await Promise.all([
        runtime.bookings.createAppointmentWithQuotas({
          appointment: {
            id: quotaApptA,
            patientName: 'Quota Patient A',
            patientPhone: '9876500003',
            visitReason: 'Checkup',
            visitDate,
            timeSlot: '11:00 AM – 11:30 AM',
            slotStartMinutes: 660,
            notes: '',
            slipTtlMs: 86_400_000,
          },
          clientIp: sharedIp,
          istToday,
          istMinutesNow: 480,
          maxDailyPerIp: 1,
          maxActivePerPhone: 5,
        }),
        runtime.bookings.createAppointmentWithQuotas({
          appointment: {
            id: quotaApptB,
            patientName: 'Quota Patient B',
            patientPhone: '9876500004',
            visitReason: 'Checkup',
            visitDate,
            timeSlot: '11:30 AM – 12:00 PM',
            slotStartMinutes: 690,
            notes: '',
            slipTtlMs: 86_400_000,
          },
          clientIp: sharedIp,
          istToday,
          istMinutesNow: 480,
          maxDailyPerIp: 1,
          maxActivePerPhone: 5,
        }),
      ]);
      assert.equal(quotaRace.filter((r) => r.outcome === 'created').length, 1);
      assert.equal(quotaRace.filter((r) => r.outcome === 'ip_limit_reached').length, 1);

      // 5. Portal accounts, clinical notes, payment ledger, corrections, refunds & audit history
      await runtime.portals.syncConfiguredPortalAccounts([
        {
          id: staffId,
          role: 'staff',
          username: staffUsername,
          email: `${staffUsername}@example.local`,
          displayName: 'Live Stage4 Staff',
          password: 'StaffLive#2026',
          permissions: {
            canRecordPayments: true,
            canEditPayments: true,
            canRefundPayments: true,
            canManageAppointments: true,
            canEditClinicalNotes: false,
          },
        },
        {
          id: doctorId,
          role: 'doctor',
          username: doctorUsername,
          email: `${doctorUsername}@example.local`,
          displayName: 'Live Stage4 Doctor',
          password: 'DoctorLive#2026',
          permissions: {
            canRecordPayments: false,
            canEditPayments: false,
            canRefundPayments: false,
            canManageAppointments: true,
            canEditClinicalNotes: true,
          },
        },
      ]);

      const bookingRes = await runtime.bookings.createAppointmentWithQuotas({
        appointment: {
          id: apptId,
          patientName: 'Live Stage4 Patient',
          patientPhone: '9876511122',
          visitReason: 'Checkup',
          visitDate,
          timeSlot: '9:30 AM – 10:00 AM',
          slotStartMinutes: 570,
          notes: '',
          slipTtlMs: 86_400_000,
        },
        clientIp: '198.51.100.77',
        istToday,
        istMinutesNow: 480,
        maxDailyPerIp: 5,
        maxActivePerPhone: 5,
      });
      assert.equal(bookingRes.outcome, 'created');

      const docAuth = await runtime.portals.authenticatePortalAccount('doctor', doctorUsername, 'DoctorLive#2026');
      assert.equal(docAuth.ok, true);
      if (docAuth.ok) {
        const clinical = await runtime.portals.upsertClinicalRecord({
          appointmentId: apptId,
          chiefComplaint: 'Sensitivity in lower molar',
          clinicalNotes: 'Vitality positive; conservative restoration recommended.',
          treatmentPlan: 'Composite filling',
          followUpDate: '2098-11-27',
          actor: docAuth.account,
        });
        assert.ok(clinical);
        assert.equal(clinical.appointmentId, apptId);
        const loadedClinical = await runtime.portals.getClinicalRecordByAppointmentId(apptId);
        assert.equal(loadedClinical?.treatmentPlan, 'Composite filling');
      }

      const staffAuth = await runtime.portals.authenticatePortalAccount('staff', staffUsername, 'StaffLive#2026');
      assert.equal(staffAuth.ok, true);
      if (!staffAuth.ok) throw new Error('Expected staff auth to succeed');

      const pay = await runtime.portals.createPaymentRecord({
        appointmentId: apptId,
        treatmentDescription: 'Consultation & Cleaning',
        totalBill: 1000,
        amountPaid: 400,
        paymentMode: 'Cash',
        paymentConfirmed: true,
        idempotencyKey: `idem-${apptId}`,
        actor: staffAuth.account,
      });
      assert.equal(pay.payment.paymentStatus, 'Partially Paid');
      assert.equal(pay.payment.outstandingBalance, 600);

      await assert.rejects(
        () =>
          runtime.portals.createPaymentRecord({
            appointmentId: apptId,
            treatmentDescription: 'Consultation & Cleaning',
            totalBill: 1000,
            amountPaid: 400,
            paymentMode: 'Cash',
            paymentConfirmed: true,
            idempotencyKey: `idem-${apptId}`,
            actor: staffAuth.account,
          }),
        (err) => err instanceof DuplicatePaymentError,
      );

      const corrected = await runtime.portals.correctPaymentRecord({
        paymentId: pay.payment.id,
        paymentMode: 'UPI',
        transactionRef: 'LIVE-UTR-101',
        reason: 'Patient settled via UPI QR instead of cash',
        actor: staffAuth.account,
      });
      assert.equal(corrected?.payment.paymentMode, 'UPI');
      assert.equal(corrected?.payment.transactionRef, 'LIVE-UTR-101');

      const partialRefund = await runtime.portals.processPaymentRefund({
        paymentId: pay.payment.id,
        refundAmount: 150,
        reason: 'Partial fee adjustment',
        actor: staffAuth.account,
      });
      assert.equal(partialRefund?.payment.refundedAmount, 150);
      assert.equal(partialRefund?.payment.outstandingBalance, 750);
      assert.equal(partialRefund?.payment.paymentStatus, 'Partially Paid');

      await assert.rejects(
        () =>
          runtime.portals.processPaymentRefund({
            paymentId: pay.payment.id,
            refundAmount: 300,
            reason: 'Exceeds refundable net balance',
            actor: staffAuth.account,
          }),
        (err) => err instanceof PaymentValidationError,
      );

      const fullRefund = await runtime.portals.processPaymentRefund({
        paymentId: pay.payment.id,
        refundAmount: 250,
        reason: 'Remaining fee refund',
        actor: staffAuth.account,
      });
      assert.equal(fullRefund?.payment.refundedAmount, 400);
      assert.equal(fullRefund?.payment.outstandingBalance, 1000);
      assert.equal(fullRefund?.payment.paymentStatus, 'Refunded');

      const auditTrail = await runtime.portals.getPaymentAuditTrail(pay.payment.id);
      assert.equal(auditTrail.length, 4);
      const actions = new Set(auditTrail.map((e) => e.action));
      assert.deepEqual(actions, new Set(['created', 'corrected', 'refunded']));

      const snapshot = await runtime.portals.getAppointmentBillingSnapshot(apptId);
      assert.ok(snapshot);
      assert.equal(snapshot.establishedTotalBill, 1000);
      assert.equal(snapshot.totalNetCollected, 0);
      assert.equal(snapshot.remainingOutstanding, 1000);

      await assert.rejects(
        () => runtime.bookings.deleteAppointmentRecord(apptId),
        (err) => err instanceof AppointmentInUseError,
      );

      // Cleanup synthetic non-payment appointments cleanly
      for (const cleanupId of [raceApptA, raceApptB, quotaApptA, quotaApptB]) {
        await runtime.bookings.deleteAppointmentRecord(cleanupId).catch(() => {});
      }
    } finally {
      await closePgPool(checkManaged.pool);
      await runtime.close();
    }
  },
);
