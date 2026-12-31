import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import {
  assertUnnamedPgQuery,
  checkPgHealth,
  closePgPool,
  createManagedPgPool,
  executePgQuery,
  initPgPoolWithRetry,
  NamedPreparedStatementForbiddenError,
  parsePgConnectionConfigFromEnv,
  PgConfigurationError,
  withPgTransaction,
  type PgClientLike,
  type PgPoolLike,
} from '../server/pgConnection.ts';
import {
  PgSchemaVerificationError,
  REQUIRED_ACTIVE_SLOT_INDEX,
  REQUIRED_CLINIC_TABLES,
  REQUIRED_COLUMN_TYPES,
  verifyPgSchemaAndPrivileges,
  type PgQueryResultRow,
  type PgQueryable,
} from '../server/pgSchemaVerify.ts';

const VALID_TEST_PEM = tls.rootCertificates[0];

function buildHealthySchemaMock(overrides: {
  missingTable?: string;
  wrongColumnType?: { table: string; column: string; dataType: string };
  missingIndex?: boolean;
  nonPartialIndex?: boolean;
  rlsDisabledTable?: string;
  anonHasDml?: boolean;
  publicPolicyRole?: string;
  currentUser?: string;
  rolsuper?: boolean;
  rolbypassrls?: boolean;
  rolcreatedb?: boolean;
  rolcreaterole?: boolean;
  hasPublicCreate?: boolean;
  ownedTable?: string;
  kdcHasDangerousPriv?: boolean;
  kdcCanMutateDeskConfig?: boolean;
  authSchemaUsage?: boolean;
  unintendedSchema?: { name: string; hasAccess: boolean };
  restrictedRoleMember?: string;
} = {}): PgQueryable {
  return {
    async query(textOrConfig): Promise<{ rows: PgQueryResultRow[] }> {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      if (text.includes('FROM information_schema.tables')) {
        const tables = REQUIRED_CLINIC_TABLES.filter((t) => t !== overrides.missingTable);
        return { rows: tables.map((table_name) => ({ table_name })) };
      }

      if (text.includes('FROM information_schema.columns')) {
        const rows: PgQueryResultRow[] = [];
        for (const [table, cols] of Object.entries(REQUIRED_COLUMN_TYPES)) {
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
        if (overrides.missingIndex) return { rows: [] };
        return {
          rows: [
            {
              indexname: REQUIRED_ACTIVE_SLOT_INDEX,
              indexdef: overrides.nonPartialIndex
                ? 'CREATE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes)'
                : "CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes) WHERE (status = 'confirmed'::text)",
            },
          ],
        };
      }

      if (text.includes('FROM pg_class c')) {
        return {
          rows: REQUIRED_CLINIC_TABLES.map((tableName) => ({
            table_name: tableName,
            rls_enabled: tableName !== overrides.rlsDisabledTable,
            owner_name: tableName === overrides.ownedTable ? (overrides.currentUser ?? 'kdc_app') : 'postgres',
          })),
        };
      }

      if (text.includes('SELECT rolname FROM pg_roles WHERE rolname = ANY')) {
        return { rows: [{ rolname: 'anon' }, { rolname: 'authenticated' }] };
      }

      if (text.includes('has_any_privilege')) {
        return {
          rows: [
            {
              role_name: 'anon',
              table_name: 'appointments',
              has_any_privilege: Boolean(overrides.anonHasDml),
            },
            {
              role_name: 'authenticated',
              table_name: 'appointments',
              has_any_privilege: false,
            },
          ],
        };
      }

      if (text.includes('FROM pg_policies')) {
        return {
          rows: [
            {
              tablename: 'appointments',
              policyname: 'kdc_app_appointments_rw',
              policy_roles: overrides.publicPolicyRole ? [overrides.publicPolicyRole] : ['kdc_app'],
            },
          ],
        };
      }

      if (text.includes('has_dangerous_priv')) {
        return {
          rows: REQUIRED_CLINIC_TABLES.map((tableName) => ({
            table_name: tableName,
            has_dangerous_priv: Boolean(overrides.kdcHasDangerousPriv && tableName === 'appointments'),
            has_desk_config_mut: Boolean(
              overrides.kdcCanMutateDeskConfig && tableName === 'desk_config',
            ),
          })),
        };
      }

      if (text.includes('FROM pg_roles r')) {
        return {
          rows: [
            {
              current_user: overrides.currentUser ?? 'kdc_app',
              rolsuper: Boolean(overrides.rolsuper),
              rolbypassrls: Boolean(overrides.rolbypassrls),
              rolcreatedb: Boolean(overrides.rolcreatedb),
              rolcreaterole: Boolean(overrides.rolcreaterole),
              has_public_create: Boolean(overrides.hasPublicCreate),
            },
          ],
        };
      }

      if (text.includes('FROM pg_namespace n')) {
        // Optional schemas (`vault`, `supabase_functions`) absent unless simulated via overrides
        const rows: PgQueryResultRow[] = [
          { schema_name: 'auth', has_unintended_access: Boolean(overrides.authSchemaUsage) },
          { schema_name: 'storage', has_unintended_access: false },
          { schema_name: 'realtime', has_unintended_access: false },
          { schema_name: 'extensions', has_unintended_access: false },
        ];
        if (overrides.unintendedSchema) {
          rows.push({
            schema_name: overrides.unintendedSchema.name,
            has_unintended_access: overrides.unintendedSchema.hasAccess,
          });
        }
        return { rows };
      }

      if (text.includes('FROM pg_auth_members')) {
        return {
          rows: overrides.restrictedRoleMember ? [{ granted_role: overrides.restrictedRoleMember }] : [],
        };
      }

      return { rows: [] };
    },
  };
}

test('SQL migrations define all 4 tables, partial unique index, NOBYPASSRLS kdc_app role, and zero hardcoded secrets', () => {
  const schemaSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase', 'migrations', '0001_initial_schema.sql'),
    'utf8',
  );
  const rlsSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase', 'migrations', '0002_rls_and_role.sql'),
    'utf8',
  );

  for (const table of REQUIRED_CLINIC_TABLES) {
    assert.match(schemaSql, new RegExp(`CREATE TABLE IF NOT EXISTS public\\.${table}\\b`));
    assert.match(rlsSql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`));
    assert.match(rlsSql, new RegExp(`TO kdc_app`));
  }

  assert.match(schemaSql, /idx_appointments_active_slot[\s\S]*WHERE status = 'confirmed'/);
  assert.match(schemaSql, /slip_expires_at BIGINT NOT NULL/);
  assert.match(schemaSql, /expires_at BIGINT NOT NULL/);
  assert.match(schemaSql, /clinic_notified BOOLEAN NOT NULL DEFAULT FALSE/);
  assert.match(schemaSql, /created_at TIMESTAMPTZ NOT NULL DEFAULT NOW\(\)/);

  assert.match(schemaSql, /^\s*(?:--.*\r?\n)*\s*BEGIN;/);
  assert.match(schemaSql, /COMMIT;\s*$/);
  assert.match(rlsSql, /^\s*(?:--.*\r?\n)*\s*BEGIN;/);
  assert.match(rlsSql, /COMMIT;\s*$/);
  assert.match(rlsSql, /MUST execute AFTER 0001_initial_schema\.sql/);
  assert.match(rlsSql, /kdc_app\.<project_ref>/);
  assert.match(rlsSql, /REVOKE CREATE ON SCHEMA public FROM PUBLIC;/);
  assert.match(rlsSql, /NOBYPASSRLS/);
  assert.match(rlsSql, /NOSUPERUSER/);
  assert.match(rlsSql, /NOLOGIN/);
  assert.match(rlsSql, /ALTER ROLE kdc_app SET statement_timeout = '5000ms';/);
  assert.match(rlsSql, /ALTER ROLE kdc_app SET lock_timeout = '3000ms';/);
  assert.match(rlsSql, /ALTER ROLE kdc_app SET idle_in_transaction_session_timeout = '10000ms';/);
  // Strip SQL comments before checking that no executable DDL embeds a login password
  const executableRlsSql = rlsSql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
  assert.doesNotMatch(executableRlsSql, /PASSWORD\s+'/i);
});

test('parsePgConnectionConfigFromEnv validates strict TLS CA, strips conflicting URL sslmode flags, and redacts credentials', () => {
  assert.ok(VALID_TEST_PEM.includes('BEGIN CERTIFICATE'), 'Node built-in CA fixture must exist');

  assert.throws(
    () => parsePgConnectionConfigFromEnv({}),
    (err: unknown) => err instanceof PgConfigurationError && /DATABASE_URL is missing/.test(err.message),
  );

  const secretPwd = 'super-secret-password-do-not-leak';
  assert.throws(
    () =>
      parsePgConnectionConfigFromEnv({
        DATABASE_URL: `postgresql://kdc_app:${secretPwd}@example.invalid:6543/postgres?sslmode=disable`,
      }),
    (err: unknown) =>
      err instanceof PgConfigurationError &&
      !err.message.includes(secretPwd) &&
      /SUPABASE_DB_CA_PATH or SUPABASE_DB_CA_CERT/.test(err.message),
  );

  assert.throws(
    () =>
      parsePgConnectionConfigFromEnv({
        DATABASE_URL: 'postgresql://kdc_app:pw@example.invalid:6543/postgres',
        SUPABASE_DB_CA_CERT: 'not-a-valid-pem',
      }),
    (err: unknown) => err instanceof PgConfigurationError,
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-pg-ca-'));
  try {
    const caFile = path.join(tmpDir, 'test-root.crt');
    fs.writeFileSync(caFile, VALID_TEST_PEM, 'utf8');

    const cfgFromFile = parsePgConnectionConfigFromEnv({
      DATABASE_URL: 'postgresql://kdc_app:pw@db.example.com:6543/postgres?sslmode=disable&sslrootcert=/tmp/other',
      SUPABASE_DB_CA_PATH: caFile,
      PG_POOL_MAX: '8',
    });

    assert.equal(cfgFromFile.ssl.rejectUnauthorized, true);
    assert.equal(cfgFromFile.ssl.ca, VALID_TEST_PEM.trim());
    assert.equal(cfgFromFile.max, 8);
    assert.equal(cfgFromFile.query_timeout, 5000);
    assert.equal(cfgFromFile.sanitizedTarget, 'db.example.com:6543/postgres');
    assert.doesNotMatch(cfgFromFile.connectionString, /sslmode|sslrootcert/);

    const escapedInline = VALID_TEST_PEM.replace(/\r?\n/g, '\\n');
    const cfgFromEnv = parsePgConnectionConfigFromEnv({
      DATABASE_URL: 'postgresql://kdc_app:pw@db.example.com:6543/postgres',
      SUPABASE_DB_CA_CERT: escapedInline,
    });
    assert.equal(cfgFromEnv.ssl.rejectUnauthorized, true);
    assert.ok(cfgFromEnv.ssl.ca.includes('\n'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('centralized pool and checked-out client wrappers block named prepared statements across all query paths', async () => {
  assert.doesNotThrow(() => assertUnnamedPgQuery('SELECT 1'));
  assert.doesNotThrow(() => assertUnnamedPgQuery({ text: 'SELECT $1', values: [1] } as { text: string }));
  assert.throws(
    () => assertUnnamedPgQuery({ name: 'get-booking', text: 'SELECT 1' }),
    (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
  );

  const driverCalls: Array<{ text: string; values?: unknown[] }> = [];
  class SpyPool implements PgPoolLike {
    on() {
      return this;
    }
    async end() {}
    async query(textOrConfig: string | { text: string; values?: unknown[] }, values?: unknown[]) {
      const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      driverCalls.push({ text, values: typeof textOrConfig === 'string' ? values : textOrConfig.values });
      return { rows: [{ ok: 1 }] };
    }
    async connect(): Promise<PgClientLike> {
      return {
        async query(textOrConfig, values) {
          const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
          driverCalls.push({ text, values: typeof textOrConfig === 'string' ? values : textOrConfig.values });
          return { rows: [{ ok: 1 }] };
        },
        release() {},
      };
    }
  }

  const config = parsePgConnectionConfigFromEnv({
    DATABASE_URL: 'postgresql://kdc_app:pw@localhost:6543/postgres',
    SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
  });
  const managed = createManagedPgPool(config, { PoolConstructor: SpyPool });

  // 1. Pool-level parameterized query succeeds; named prepared statement is rejected before hitting driver
  const poolRows = await executePgQuery(managed.pool, 'SELECT $1::int AS ok', [1]);
  assert.equal(poolRows[0]?.ok, 1);

  await assert.rejects(
    () =>
      managed.pool.query(
        { name: 'pool-named-stmt', text: 'SELECT 1', values: [] } as unknown as {
          text: string;
          values?: unknown[];
        },
      ),
    (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
  );

  // 2. Checked-out client path (`pool.connect()`) & `withPgTransaction` reject named prepared statements before driver
  const checkedOutClient = await managed.pool.connect();
  try {
    await executePgQuery(checkedOutClient, 'SELECT $1::text AS val', ['ok']);
    await assert.rejects(
      () =>
        checkedOutClient.query(
          { name: 'client-named-stmt', text: 'SELECT 1' } as unknown as { text: string },
        ),
      (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
    );
  } finally {
    checkedOutClient.release();
  }

  await assert.rejects(
    () =>
      withPgTransaction(managed.pool, async (txClient) => {
        return txClient.query(
          { name: 'tx-named-stmt', text: 'SELECT 1' } as unknown as { text: string },
        );
      }),
    (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
  );

  assert.equal(
    driverCalls.some((c) => c.text === 'SELECT 1'),
    false,
    'Named prepared statements must never reach the underlying PostgreSQL driver',
  );
  await managed.pool.end();
});

test('verifyPgSchemaAndPrivileges passes only when tables, types, partial unique index, RLS, public denial, and kdc_app least privilege hold', async () => {
  const okRes = await verifyPgSchemaAndPrivileges(buildHealthySchemaMock());
  assert.equal(okRes.ok, true);
  assert.equal(okRes.currentUser, 'kdc_app');
  assert.equal(okRes.verifiedTables.length, 4);
  assert.equal(okRes.verifiedRlsTables.length, 4);

  await assert.rejects(
    () => verifyPgSchemaAndPrivileges(buildHealthySchemaMock({ missingTable: 'desk_sessions' })),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('public.desk_sessions')),
  );

  await assert.rejects(
    () =>
      verifyPgSchemaAndPrivileges(
        buildHealthySchemaMock({ wrongColumnType: { table: 'desk_sessions', column: 'expires_at', dataType: 'integer' } }),
      ),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('desk_sessions.expires_at')),
  );

  await assert.rejects(
    () => verifyPgSchemaAndPrivileges(buildHealthySchemaMock({ nonPartialIndex: true })),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes(REQUIRED_ACTIVE_SLOT_INDEX)),
  );

  await assert.rejects(
    () => verifyPgSchemaAndPrivileges(buildHealthySchemaMock({ rlsDisabledTable: 'appointments' })),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('Row Level Security is NOT enabled')),
  );

  await assert.rejects(
    () => verifyPgSchemaAndPrivileges(buildHealthySchemaMock({ anonHasDml: true })),
    (err: unknown) =>
      err instanceof PgSchemaVerificationError &&
      err.details.some((d) => d.includes('anon')),
  );

  for (const unsafeOverride of [
    { currentUser: 'postgres', rolbypassrls: true },
    { rolbypassrls: true },
    { rolsuper: true },
    { hasPublicCreate: true },
    { ownedTable: 'appointments' },
    { publicPolicyRole: 'public' },
    { publicPolicyRole: 'anon' },
    { publicPolicyRole: 'authenticated' },
    { kdcHasDangerousPriv: true },
    { kdcCanMutateDeskConfig: true },
    { authSchemaUsage: true },
    { unintendedSchema: { name: 'vault', hasAccess: true } },
    { unintendedSchema: { name: 'extensions', hasAccess: true } },
    { unintendedSchema: { name: 'supabase_functions', hasAccess: true } },
    { restrictedRoleMember: 'pg_read_all_data' },
  ]) {
    await assert.rejects(
      () => verifyPgSchemaAndPrivileges(buildHealthySchemaMock(unsafeOverride)),
      (err: unknown) => err instanceof PgSchemaVerificationError,
    );
  }

  // Optional non-application schema present WITHOUT kdc_app access must still pass
  const withLockedVault = await verifyPgSchemaAndPrivileges(
    buildHealthySchemaMock({ unintendedSchema: { name: 'vault', hasAccess: false } }),
  );
  assert.equal(withLockedVault.ok, true);
});

test('checkPgHealth destroys stalled client sockets on timeout and cleans up late connect resolutions (SIG-01)', async () => {
  const releaseCalls: Array<Error | boolean | undefined> = [];

  // 1. Healthy flow
  const healthyPool: PgPoolLike = {
    on() {
      return this;
    },
    async query() {
      return { rows: [] };
    },
    async end() {},
    async connect(): Promise<PgClientLike> {
      return {
        async query(text: string) {
          if (text === 'SELECT 1 AS ok') return { rows: [{ ok: 1 }] };
          return { rows: [] };
        },
        release(err) {
          releaseCalls.push(err);
        },
      };
    },
  };

  const healthy = await checkPgHealth(healthyPool, { timeoutMs: 500 });
  assert.equal(healthy.ok, true);
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0], undefined);

  // 2. Stalled query destroys client instead of returning it cleanly to the pool
  releaseCalls.length = 0;
  const stalledQueryPool: PgPoolLike = {
    ...healthyPool,
    async connect(): Promise<PgClientLike> {
      return {
        async query(text: string) {
          if (text === 'SELECT 1 AS ok') {
            await new Promise(() => {}); // Never resolves (simulates hung backend socket)
          }
          return { rows: [] };
        },
        release(err) {
          releaseCalls.push(err);
        },
      };
    },
  };

  const timedOutQuery = await checkPgHealth(stalledQueryPool, { timeoutMs: 250 });
  assert.equal(timedOutQuery.ok, false);
  assert.equal(timedOutQuery.errorTag, 'HEALTH_TIMEOUT');
  assert.equal(releaseCalls.length, 1);
  const timedOutErrArg: unknown = releaseCalls[0];
  assert.ok(timedOutErrArg instanceof Error, 'Timed-out query client must be destroyed');

  // 3. Late-settling connect() after timeout destroys late client cleanly
  releaseCalls.length = 0;
  let resolveLateConnect!: (client: PgClientLike) => void;
  const lateConnectPool: PgPoolLike = {
    ...healthyPool,
    connect() {
      return new Promise<PgClientLike>((resolve) => {
        resolveLateConnect = resolve;
      });
    },
  };

  const timedOutConnect = await checkPgHealth(lateConnectPool, { timeoutMs: 250 });
  assert.equal(timedOutConnect.ok, false);
  assert.equal(timedOutConnect.errorTag, 'HEALTH_TIMEOUT');

  resolveLateConnect({
    async query() {
      return { rows: [] };
    },
    release(err) {
      releaseCalls.push(err);
    },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(releaseCalls.length, 1);
  assert.equal(releaseCalls[0], true, 'Late client after timeout must be evicted via release(true)');
});

test('withPgTransaction preserves root socket errors across failed ROLLBACK and destroys broken clients (SIG-03)', async () => {
  const releaseArgs: Array<Error | boolean | undefined> = [];

  const mockPool: PgPoolLike = {
    on() {
      return this;
    },
    async query() {
      return { rows: [] };
    },
    async end() {},
    async connect(): Promise<PgClientLike> {
      return {
        async query(text: string) {
          if (text === 'ROLLBACK') {
            throw new Error('secondary rollback failure on closed socket');
          }
          return { rows: [] };
        },
        release(err) {
          releaseArgs.push(err);
        },
      };
    },
  };

  // Case 1: Constraint conflict (23505) leaves connection healthy (release(undefined))
  const healthyRollbackPool: PgPoolLike = {
    ...mockPool,
    async connect(): Promise<PgClientLike> {
      return {
        async query() {
          return { rows: [] };
        },
        release(err) {
          releaseArgs.push(err);
        },
      };
    },
  };

  await assert.rejects(
    () =>
      withPgTransaction(healthyRollbackPool, async () => {
        const constraintErr = Object.assign(new Error('duplicate key'), { code: '23505' });
        throw constraintErr;
      }),
    (err: unknown) => (err as { code?: string }).code === '23505',
  );
  assert.equal(releaseArgs[0], undefined);

  // Case 2: Socket reset where ROLLBACK also throws preserves root ECONNRESET and passes Error to release()
  releaseArgs.length = 0;
  await assert.rejects(
    () =>
      withPgTransaction(mockPool, async () => {
        const socketErr = Object.assign(new Error('connection terminated unexpectedly'), {
          code: 'ECONNRESET',
        });
        throw socketErr;
      }),
    (err: unknown) => (err as { code?: string }).code === 'ECONNRESET',
  );
  const socketReleaseArg: unknown = releaseArgs[0];
  assert.ok(socketReleaseArg instanceof Error);
});

test('initPgPoolWithRetry retries transient connection errors, logs idle errors safely, and closes pool idempotently (SIG-07)', async () => {
  const config = parsePgConnectionConfigFromEnv({
    DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
    SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
  });

  let endCalls = 0;
  let connectAttempts = 0;
  let errorListener: ((err: Error) => void) | null = null;
  const idleLogs: string[] = [];

  class FakeRetryPool implements PgPoolLike {
    constructor(cfg: Record<string, unknown>) {
      assert.equal(cfg.statement_timeout, undefined, 'PoolConfig must omit session statement_timeout');
    }
    on(_event: 'error', listener: (err: Error) => void): this {
      errorListener = listener;
      return this;
    }
    async query() {
      return { rows: [] };
    }
    async end() {
      endCalls += 1;
    }
    async connect(): Promise<PgClientLike> {
      connectAttempts += 1;
      if (connectAttempts < 3) {
        throw Object.assign(new Error('transient connect failure'), { code: 'ECONNREFUSED' });
      }
      const schemaMock = buildHealthySchemaMock();
      return {
        query: (t, v) => schemaMock.query(t, v),
        release() {},
      };
    }
  }

  const runtime = await initPgPoolWithRetry({
    config,
    PoolConstructor: FakeRetryPool,
    maxAttempts: 3,
    retryDelayMs: 1,
    onIdleError: (code) => idleLogs.push(code),
  });

  assert.equal(connectAttempts, 3);
  assert.equal(runtime.schemaVerification.currentUser, 'kdc_app');

  const capturedListener = errorListener as ((err: Error) => void) | null;
  capturedListener?.(Object.assign(new Error('idle socket dropped'), { code: 'ECONNRESET' }));
  assert.equal(runtime.getIdleErrorCount(), 1);
  assert.deepEqual(idleLogs, ['ECONNRESET']);

  const firstClose = await runtime.close(500);
  const secondClose = await runtime.close(500);
  assert.equal(firstClose.closed, true);
  assert.equal(secondClose.closed, true);
  assert.equal(endCalls, 1);

  // Bounded shutdown closePgPool handles hung pool.end()
  const hungPool: PgPoolLike = {
    on() {
      return this;
    },
    async query() {
      return { rows: [] };
    },
    async connect(): Promise<PgClientLike> {
      return {
        async query() {
          return { rows: [] };
        },
        release() {},
      };
    },
    end() {
      return new Promise<void>(() => {});
    },
  };
  const hungClose = await closePgPool(hungPool, 250);
  assert.equal(hungClose.timedOut, true);
  assert.equal(hungClose.closed, false);

  // Also verify schema verification failure aborts immediately without retrying and closes pool
  let schemaFailConnects = 0;
  let schemaFailEndCalls = 0;
  class FakeSchemaFailPool implements PgPoolLike {
    on() {
      return this;
    }
    async query() {
      return { rows: [] };
    }
    async end() {
      schemaFailEndCalls += 1;
    }
    async connect(): Promise<PgClientLike> {
      schemaFailConnects += 1;
      const brokenSchemaMock = buildHealthySchemaMock({ rolbypassrls: true });
      return {
        query: (t, v) => brokenSchemaMock.query(t, v),
        release() {},
      };
    }
  }
  await assert.rejects(
    () =>
      initPgPoolWithRetry({
        config,
        PoolConstructor: FakeSchemaFailPool,
        maxAttempts: 3,
        retryDelayMs: 1,
      }),
    (err: unknown) => err instanceof PgSchemaVerificationError,
  );
  assert.equal(schemaFailConnects, 1, 'Schema/privilege violations must not retry');
  assert.equal(schemaFailEndCalls, 1, 'Failed startup verification must close pool cleanly');

  // Also test createManagedPgPool passes strict SSL without mutation
  const managed = createManagedPgPool(config, { PoolConstructor: FakeRetryPool });
  assert.equal(managed.sanitizedTarget, 'localhost:6543/postgres');
  await managed.pool.end();
});

const liveTestDbUrl = process.env.TEST_DATABASE_URL?.trim();

test(
  'Live PostgreSQL Stage 3-5: strict TLS SANs, schema/privilege startup audit, kdc_app permissions/denials, partial index, query wrapper, and pool lifecycle',
  { skip: !liveTestDbUrl ? 'TEST_DATABASE_URL is not configured in this environment' : false },
  async () => {
    const config = parsePgConnectionConfigFromEnv({
      ...process.env,
      DATABASE_URL: liveTestDbUrl,
    });

    // 1. Strict TLS negative test: mismatched Root CA must fail handshake (rejectUnauthorized: true)
    const wrongCaConfig = parsePgConnectionConfigFromEnv({
      DATABASE_URL: liveTestDbUrl,
      SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
    });
    const wrongCaManaged = createManagedPgPool(wrongCaConfig);
    try {
      await assert.rejects(async () => {
        const badClient = await wrongCaManaged.pool.connect();
        badClient.release();
      });
    } finally {
      await closePgPool(wrongCaManaged.pool);
    }

    // 2. Startup retry + non-DDL schema/RLS/privilege audit + live TLS session verification
    const runtime = await initPgPoolWithRetry({
      config,
      enforceLeastPrivilege: true,
      maxAttempts: 2,
      retryDelayMs: 50,
    });

    try {
      assert.equal(runtime.schemaVerification.ok, true);
      assert.equal(runtime.schemaVerification.currentUser, 'kdc_app');
      assert.equal(runtime.schemaVerification.verifiedTables.length, 4);
      assert.equal(runtime.schemaVerification.verifiedRlsTables.length, 4);

      const sslRows = await executePgQuery<{ ssl: boolean; version: string }>(
        runtime.pool,
        'SELECT ssl, version FROM pg_stat_ssl WHERE pid = pg_backend_pid()',
      );
      assert.equal(sslRows[0]?.ssl, true, 'PostgreSQL connection must use active TLS');

      // Verify DNS:localhost SAN also validates cleanly when URL targets 127.0.0.1
      const urlObj = new URL(liveTestDbUrl!);
      if (urlObj.hostname === '127.0.0.1') {
        urlObj.hostname = 'localhost';
        const localhostCfg = parsePgConnectionConfigFromEnv({
          ...process.env,
          DATABASE_URL: urlObj.toString(),
        });
        const localhostManaged = createManagedPgPool(localhostCfg);
        try {
          const localhostHealth = await checkPgHealth(localhostManaged.pool, { timeoutMs: 2000 });
          assert.equal(localhostHealth.ok, true);
        } finally {
          await closePgPool(localhostManaged.pool);
        }
      }

      // 3. Verify role-level timeouts effective for kdc_app
      const timeoutRows = await executePgQuery<{ st: string; lt: string; it: string }>(
        runtime.pool,
        `SELECT
           current_setting('statement_timeout') AS st,
           current_setting('lock_timeout') AS lt,
           current_setting('idle_in_transaction_session_timeout') AS it`,
      );
      assert.equal(timeoutRows[0]?.st, '5s');
      assert.equal(timeoutRows[0]?.lt, '3s');
      assert.equal(timeoutRows[0]?.it, '10s');

      // 4. Verify denied DDL, TRUNCATE, and desk_config UPDATE/DELETE (SQLSTATE 42501)
      await assert.rejects(
        () => executePgQuery(runtime.pool, 'CREATE TABLE public._kdc_forbidden_test (id int)'),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () => executePgQuery(runtime.pool, 'DROP TABLE public.appointments'),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () => executePgQuery(runtime.pool, 'TRUNCATE public.ip_daily_bookings'),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () => executePgQuery(runtime.pool, 'SELECT rolname FROM pg_authid LIMIT 1'),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );

      const deskKey = `__kdc_stage3_${Date.now()}`;
      await executePgQuery(
        runtime.pool,
        'INSERT INTO public.desk_config (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
        [deskKey, 'synthetic-val'],
      );
      const deskRead = await executePgQuery<{ value: string }>(
        runtime.pool,
        'SELECT value FROM public.desk_config WHERE key = $1',
        [deskKey],
      );
      assert.equal(deskRead[0]?.value, 'synthetic-val');

      await assert.rejects(
        () => executePgQuery(runtime.pool, 'UPDATE public.desk_config SET value = $1 WHERE key = $2', ['x', deskKey]),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );
      await assert.rejects(
        () => executePgQuery(runtime.pool, 'DELETE FROM public.desk_config WHERE key = $1', [deskKey]),
        (err: unknown) => (err as { code?: string }).code === '42501',
      );

      // 5. Verify synthetic DML + partial unique active-slot index + transaction rollback behavior
      const testDate = '2099-12-31';
      const id1 = `kdc-synth-1-${Date.now()}`;
      const id2 = `kdc-synth-2-${Date.now()}`;
      const slip1 = `slip1_${Date.now()}`;
      const slip2 = `slip2_${Date.now()}`;
      const expiresMs = Date.now() + 86_400_000;

      try {
        await executePgQuery(
          runtime.pool,
          `INSERT INTO public.appointments (
             id, status, patient_name, patient_phone, visit_reason, visit_date,
             time_slot, slot_start_minutes, slip_code, slip_expires_at
           ) VALUES ($1, 'confirmed', 'Synthetic Patient A', '9999999991', 'Checkup', $2, '9:00 AM – 9:30 AM', 540, $3, $4)`,
          [id1, testDate, slip1, expiresMs],
        );

        // Duplicate confirmed appointment in same slot must fail on idx_appointments_active_slot
        await assert.rejects(
          () =>
            executePgQuery(
              runtime.pool,
              `INSERT INTO public.appointments (
                 id, status, patient_name, patient_phone, visit_reason, visit_date,
                 time_slot, slot_start_minutes, slip_code, slip_expires_at
               ) VALUES ($1, 'confirmed', 'Synthetic Patient B', '9999999992', 'Checkup', $2, '9:00 AM – 9:30 AM', 540, $3, $4)`,
              [id2, testDate, slip2, expiresMs],
            ),
          (err: unknown) => {
            const pgErr = err as { code?: string; constraint?: string };
            return pgErr.code === '23505' && pgErr.constraint === 'idx_appointments_active_slot';
          },
        );

        // Transaction rollback check: IP row inserted before 23505 failure must NOT persist
        const rollbackIpKey = `v2:synth_rollback_${Date.now()}`;
        await assert.rejects(() =>
          withPgTransaction(runtime.pool, async (tx) => {
            await executePgQuery(
              tx,
              `INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count) VALUES ($1, $2, 1)`,
              [rollbackIpKey, testDate],
            );
            await executePgQuery(
              tx,
              `INSERT INTO public.appointments (
                 id, status, patient_name, patient_phone, visit_reason, visit_date,
                 time_slot, slot_start_minutes, slip_code, slip_expires_at
               ) VALUES ($1, 'confirmed', 'Synthetic Rollback', '9999999993', 'Checkup', $2, '9:00 AM – 9:30 AM', 540, $3, $4)`,
              [id2, testDate, slip2, expiresMs],
            );
          }),
        );
        const leakedIpRows = await executePgQuery(
          runtime.pool,
          'SELECT count FROM public.ip_daily_bookings WHERE ip_hash = $1 AND booking_date = $2',
          [rollbackIpKey, testDate],
        );
        assert.equal(leakedIpRows.length, 0, 'Failed transaction must roll back prior IP insert cleanly');

        // Cancelling first appointment frees the slot for a new confirmed booking
        await executePgQuery(
          runtime.pool,
          `UPDATE public.appointments SET status = 'cancelled' WHERE id = $1`,
          [id1],
        );
        await executePgQuery(
          runtime.pool,
          `INSERT INTO public.appointments (
             id, status, patient_name, patient_phone, visit_reason, visit_date,
             time_slot, slot_start_minutes, slip_code, slip_expires_at
           ) VALUES ($1, 'confirmed', 'Synthetic Patient B', '9999999992', 'Checkup', $2, '9:00 AM – 9:30 AM', 540, $3, $4)`,
          [id2, testDate, slip2, expiresMs],
        );
      } finally {
        await executePgQuery(runtime.pool, 'DELETE FROM public.appointments WHERE id = ANY($1::text[])', [
          [id1, id2],
        ]).catch(() => {});
      }

      // 6. Stage 4 Query Wrapper enforcement against live Postgres connection
      const unnamedRes = await executePgQuery<{ val: number; role_name: string }>(
        runtime.pool,
        'SELECT $1::int AS val, current_user::text AS role_name',
        [42],
      );
      assert.equal(unnamedRes[0]?.val, 42);
      assert.equal(unnamedRes[0]?.role_name, 'kdc_app');

      await assert.rejects(
        () =>
          runtime.pool.query(
            { name: 'live-pool-named', text: 'SELECT 1' } as unknown as { text: string },
          ),
        (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
      );

      const liveClient = await runtime.pool.connect();
      try {
        await assert.rejects(
          () =>
            liveClient.query(
              { name: 'live-client-named', text: 'SELECT 1' } as unknown as { text: string },
            ),
          (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
        );
      } finally {
        liveClient.release();
      }

      await assert.rejects(
        () =>
          withPgTransaction(runtime.pool, async (txClient) => {
            return txClient.query(
              { name: 'live-tx-named', text: 'SELECT 1' } as unknown as { text: string },
            );
          }),
        (err: unknown) => err instanceof NamedPreparedStatementForbiddenError,
      );

      // 7. Live Health Check
      const liveHealth = await checkPgHealth(runtime.pool, { timeoutMs: 2000 });
      assert.equal(liveHealth.ok, true);
    } finally {
      const closed = await runtime.close(3000);
      assert.equal(closed.closed, true);
    }
  },
);
