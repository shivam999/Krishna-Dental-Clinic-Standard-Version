import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import {
  getDbFilePath,
  getDefaultWorkspaceDbFilePath,
  initBookingsDb,
} from '../server/bookingsDb.ts';
import {
  createDatabaseRuntime,
  DatabaseConfigurationError,
  DatabaseError,
  initializeDatabaseRuntime,
  resolveDatabaseProvider,
  validateDatabaseEnvironment,
} from '../server/db/index.ts';
import type { PgClientLike, PgPoolLike } from '../server/pgConnection.ts';
import {
  REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES,
  REQUIRED_COLUMN_TYPES,
  REQUIRED_PORTAL_COLUMN_TYPES,
  type PgQueryResultRow,
} from '../server/pgSchemaVerify.ts';

const VALID_TEST_PEM = tls.rootCertificates[0];

function createMockTwelveTablePool(hooks: {
  onEnd?: () => void;
  onQuery?: (text: string) => void;
  initDelayMs?: number;
} = {}): new (cfg: Record<string, unknown>) => PgPoolLike {
  const allCols = { ...REQUIRED_COLUMN_TYPES, ...REQUIRED_PORTAL_COLUMN_TYPES };

  return class MockFactoryPool implements PgPoolLike {
    on() {
      return this;
    }

    async end() {
      hooks.onEnd?.();
    }

    async connect(): Promise<PgClientLike> {
      return {
        query: (textOrConfig, values) => this.query(textOrConfig, values),
        release() {},
      };
    }

    async query(
      textOrConfig: string | { text: string; values?: unknown[] },
      values?: unknown[],
    ): Promise<{ rows: PgQueryResultRow[] }> {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      hooks.onQuery?.(text);

      if (text.includes('SELECT current_user') && hooks.initDelayMs) {
        await new Promise((r) => setTimeout(r, hooks.initDelayMs));
      }

      if (text === 'SELECT 1 AS ok') return { rows: [{ ok: 1 }] };
      if (text.startsWith('BEGIN') || text === 'COMMIT' || text === 'ROLLBACK') return { rows: [] };

      if (text.includes('FROM information_schema.tables')) {
        return {
          rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((table_name) => ({ table_name })),
        };
      }
      if (text.includes('FROM information_schema.columns')) {
        const rows: PgQueryResultRow[] = [];
        for (const [table_name, cols] of Object.entries(allCols)) {
          for (const [column_name, types] of Object.entries(cols)) {
            rows.push({ table_name, column_name, data_type: types[0] });
          }
        }
        return { rows };
      }
      if (text.includes('FROM pg_indexes')) {
        return {
          rows: [
            {
              indexname: 'idx_appointments_active_slot',
              indexdef:
                "CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes) WHERE (status = 'confirmed'::text)",
            },
          ],
        };
      }
      if (text.includes('FROM pg_class c')) {
        return {
          rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((table_name) => ({
            table_name,
            rls_enabled: true,
            owner_name: 'postgres',
          })),
        };
      }
      if (text.includes('SELECT rolname FROM pg_roles')) {
        return { rows: [] };
      }
      if (text.includes('FROM pg_policies')) {
        return { rows: [
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
        ] };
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
      if (text.includes('has_dangerous_priv')) {
        return {
          rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((table_name) => ({
            table_name,
            has_dangerous_priv: false,
            has_desk_config_mut: false,
            has_payments_delete: false,
            has_audit_mut: false,
          })),
        };
      }
      if (text.includes('FROM pg_namespace n') || text.includes('FROM pg_auth_members m')) {
        return { rows: [] };
      }
      if (text.includes('DELETE FROM public.appointments a')) {
        return { rows: [] };
      }
      if (values && text.includes('SELECT 1')) {
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
}

test('resolveDatabaseProvider defaults strictly to sqlite and rejects unknown providers without fallback', () => {
  assert.equal(resolveDatabaseProvider({}), 'sqlite');
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: '' }), 'sqlite');
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: '   ' }), 'sqlite');
  // Even when DATABASE_URL is present, Postgres is selected ONLY when DATABASE_PROVIDER=postgres
  assert.equal(
    resolveDatabaseProvider({
      DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
    }),
    'sqlite',
  );
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: 'sqlite' }), 'sqlite');
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: 'SQLite' }), 'sqlite');
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: 'postgres' }), 'postgres');
  assert.equal(resolveDatabaseProvider({ DATABASE_PROVIDER: ' POSTGRES ' }), 'postgres');

  for (const invalid of ['mysql', 'pg', 'postgresql', 'mariadb', 'auto']) {
    assert.throws(
      () => resolveDatabaseProvider({ DATABASE_PROVIDER: invalid }),
      (err) => err instanceof DatabaseConfigurationError,
    );
    assert.throws(
      () => createDatabaseRuntime({ env: { DATABASE_PROVIDER: invalid } }),
      (err) => err instanceof DatabaseConfigurationError,
    );
  }
});

test('createDatabaseRuntime validates required PostgreSQL env vars synchronously and never falls back to sqlite', () => {
  // Missing DATABASE_URL
  assert.throws(
    () =>
      createDatabaseRuntime({
        env: {
          DATABASE_PROVIDER: 'postgres',
          SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
        },
      }),
    (err) => err instanceof DatabaseConfigurationError && /DATABASE_URL/i.test(err.message),
  );

  // Missing CA cert
  assert.throws(
    () =>
      createDatabaseRuntime({
        env: {
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        },
      }),
    (err) => err instanceof DatabaseConfigurationError && /CA|certificate/i.test(err.message),
  );

  // Invalid numeric / boolean / role overrides
  assert.throws(
    () =>
      validateDatabaseEnvironment('postgres', {
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
        PG_POOL_MAX: 'abc',
      }),
    (err) => err instanceof DatabaseConfigurationError,
  );

  assert.throws(
    () =>
      validateDatabaseEnvironment('postgres', {
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
        PG_ENFORCE_LEAST_PRIVILEGE: 'sometimes',
      }),
    (err) => err instanceof DatabaseConfigurationError,
  );

  assert.throws(
    () =>
      validateDatabaseEnvironment('postgres', {
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
        SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
        PG_EXPECTED_ROLE: 'bad;role',
      }),
    (err) => err instanceof DatabaseConfigurationError,
  );

  assert.throws(
    () =>
      validateDatabaseEnvironment('sqlite', {
        BOOKING_RETENTION_DAYS: 'not-a-number',
      }),
    (err) => err instanceof DatabaseConfigurationError,
  );
});

test('initializeDatabaseRuntime creates isolated sqlite and cleans up without fallback on postgres init failures', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-factory-sqlite-'));
  const sqlitePath = path.join(tmpDir, 'factory.sqlite');

  try {
    const { runtime, summary } = await initializeDatabaseRuntime({
      env: { BOOKINGS_DB_PATH: sqlitePath },
    });
    assert.equal(runtime.provider, 'sqlite');
    assert.equal(summary.provider, 'sqlite');
    assert.equal(summary.sanitizedTarget, 'factory.sqlite');
    assert.equal(fs.existsSync(sqlitePath), true);
    const health = await runtime.checkHealth();
    assert.equal(health.ok, true);
    const closed = await runtime.close();
    assert.equal(closed.closed, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }

  // PostgreSQL startup failure cleans up pool cleanly and never falls back to SQLite
  let poolEndedOnPurgeFailure = false;
  const BasePool = createMockTwelveTablePool({
    onEnd: () => {
      poolEndedOnPurgeFailure = true;
    },
  });
  class FailingPurgePool extends BasePool {
    override async query(
      textOrConfig: string | { text: string; values?: unknown[] },
      values?: unknown[],
    ) {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      if (text.includes('DELETE FROM public.appointments a')) {
        throw Object.assign(new Error('permission denied for table appointments'), { code: '42501' });
      }
      return super.query(textOrConfig, values);
    }
  }

  await assert.rejects(
    () =>
      initializeDatabaseRuntime({
        env: {
          DATABASE_PROVIDER: 'postgres',
          DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
          SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
        },
        postgres: {
          PoolConstructor: FailingPurgePool,
          maxAttempts: 1,
          retryDelayMs: 0,
        },
      }),
    (err) => err instanceof DatabaseError,
  );
  assert.equal(poolEndedOnPurgeFailure, true);
});

test('PostgresDatabaseRuntime supports idempotent init() and safe concurrent close()', async () => {
  let poolEndCount = 0;
  let schemaAuditCalls = 0;
  const MockPool = createMockTwelveTablePool({
    onEnd: () => {
      poolEndCount += 1;
    },
    onQuery: (text) => {
      if (text.includes('FROM information_schema.tables')) {
        schemaAuditCalls += 1;
      }
    },
  });

  const runtime = createDatabaseRuntime({
    env: {
      DATABASE_PROVIDER: 'postgres',
      DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
      SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
    },
    postgres: {
      PoolConstructor: MockPool,
      maxAttempts: 1,
      retryDelayMs: 0,
    },
  });

  assert.equal(runtime.provider, 'postgres');

  // Concurrent init() calls share one initialization lifecycle safely
  const [sum1, sum2] = await Promise.all([runtime.init(), runtime.init()]);
  assert.equal(sum1.provider, 'postgres');
  assert.equal(sum2.provider, 'postgres');
  assert.equal(schemaAuditCalls, 1);

  // Concurrent / repeated close() calls drain once idempotently
  const [close1, close2] = await Promise.all([runtime.close(), runtime.close()]);
  assert.equal(close1.closed, true);
  assert.equal(close2.closed, true);
  assert.equal(poolEndCount, 1);
});

test('AUD73F-01: test context refuses opening workspace data/clinic-bookings.sqlite while preserving production default fallback', async () => {
  const workspaceDb = getDefaultWorkspaceDbFilePath();

  // 1. Missing BOOKINGS_DB_PATH inside node:test fails loudly without touching workspace DB
  assert.throws(
    () => getDbFilePath({}),
    (err) => err instanceof DatabaseConfigurationError && /BOOKINGS_DB_PATH/i.test(err.message),
  );
  assert.throws(
    () => initBookingsDb({ runRetentionPurge: false, env: {} }),
    (err) => err instanceof DatabaseConfigurationError && /clinic-bookings\.sqlite/i.test(err.message),
  );
  await assert.rejects(
    () => initializeDatabaseRuntime({ env: {} }),
    (err) => err instanceof DatabaseConfigurationError && /clinic-bookings\.sqlite/i.test(err.message),
  );

  // 2. Explicit workspace DB path (absolute or relative) inside node:test is also rejected
  assert.throws(
    () => getDbFilePath({ BOOKINGS_DB_PATH: workspaceDb }),
    (err) => err instanceof DatabaseConfigurationError && /protected workspace/i.test(err.message),
  );
  assert.throws(
    () => getDbFilePath({ BOOKINGS_DB_PATH: path.join('data', 'clinic-bookings.sqlite') }),
    (err) => err instanceof DatabaseConfigurationError && /protected workspace/i.test(err.message),
  );
  await assert.rejects(
    () => initializeDatabaseRuntime({ env: { BOOKINGS_DB_PATH: workspaceDb } }),
    (err) => err instanceof DatabaseConfigurationError && /protected workspace/i.test(err.message),
  );

  // 3. Outside test context (production/dev), unset BOOKINGS_DB_PATH preserves default data/clinic-bookings.sqlite resolution
  const tmpProdCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-prod-default-cwd-'));
  try {
    const resolvedDefault = getDbFilePath({}, { cwd: tmpProdCwd, testContext: false });
    assert.equal(resolvedDefault, path.join(tmpProdCwd, 'data', 'clinic-bookings.sqlite'));

    const explicitCustom = getDbFilePath(
      { BOOKINGS_DB_PATH: path.join(tmpProdCwd, 'custom.sqlite') },
      { cwd: tmpProdCwd, testContext: false },
    );
    assert.equal(explicitCustom, path.join(tmpProdCwd, 'custom.sqlite'));
  } finally {
    fs.rmSync(tmpProdCwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  'Live PostgreSQL Stage 5A: initializeDatabaseRuntime selects postgres cleanly, checks health, and closes safely',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const { runtime, summary } = await initializeDatabaseRuntime({
      env: {
        ...process.env,
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveTestDbUrl,
      },
    });
    try {
      assert.equal(runtime.provider, 'postgres');
      assert.equal(summary.provider, 'postgres');
      const health = await runtime.checkHealth(2000);
      assert.equal(health.ok, true);
      assert.equal(health.provider, 'postgres');
    } finally {
      const closed = await runtime.close(2000);
      assert.equal(closed.closed, true);
    }
  },
);
