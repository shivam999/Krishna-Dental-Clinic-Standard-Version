import {
  parsePgConnectionConfigFromEnv,
  type ParsedPgConnectionConfig,
} from '../pgConnection.ts';
import { DatabaseConfigurationError } from './errors/DatabaseErrors.ts';
import type { DatabaseRuntime } from './interfaces/DatabaseRuntime.ts';
import {
  createPostgresDatabaseRuntime,
  type PostgresDatabaseRuntimeOptions,
} from './postgres/PostgresDatabaseRuntime.ts';
import { mapPostgresError } from './postgres/postgresErrorMapper.ts';
import { createSqliteDatabaseRuntime } from './sqlite/SqliteDatabaseRuntime.ts';
import type { DatabaseInitOptions, DatabaseInitSummary } from './types/database.types.ts';

export type DatabaseProvider = 'sqlite' | 'postgres';

export interface CreateDatabaseRuntimeOptions {
  /** Explicit provider override (primarily for tests); defaults to `DATABASE_PROVIDER` env var (`sqlite` when unset). */
  provider?: DatabaseProvider;
  /** Environment dictionary override; defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Optional PostgreSQL-specific wiring/mock overrides passed to `createPostgresDatabaseRuntime`. */
  postgres?: PostgresDatabaseRuntimeOptions;
  /** Optional startup initialization flags (e.g. `runStartupPurge: false` when controlled by `RetentionScheduler`). */
  initOptions?: DatabaseInitOptions;
}

export interface InitializedDatabaseRuntime {
  runtime: DatabaseRuntime;
  summary: DatabaseInitSummary;
}

function parseOptionalPositiveIntEnv(
  env: Record<string, string | undefined>,
  name: string,
  minValue: number,
  maxValue: number,
): void {
  const raw = env[name]?.trim();
  if (!raw) return;
  if (!/^\d+$/.test(raw)) {
    throw new DatabaseConfigurationError(
      `Environment variable ${name} must be an integer between ${minValue} and ${maxValue}.`,
    );
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < minValue || num > maxValue) {
    throw new DatabaseConfigurationError(
      `Environment variable ${name} must be between ${minValue} and ${maxValue}.`,
    );
  }
}

function parseOptionalBooleanEnv(
  env: Record<string, string | undefined>,
  name: string,
  defaultValue: boolean,
): boolean {
  const raw = env[name]?.trim();
  if (!raw) return defaultValue;
  const normalized = raw.toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  throw new DatabaseConfigurationError(
    `Environment variable ${name} must be "true" or "false" when specified.`,
  );
}

/**
 * Resolves the configured database runtime provider from `DATABASE_PROVIDER`.
 *
 * - Defaults strictly to `'sqlite'` when `DATABASE_PROVIDER` is unset or empty for backward compatibility.
 * - Initializes `'postgres'` ONLY when explicitly requested (`DATABASE_PROVIDER=postgres`).
 * - Rejects unknown providers loudly without falling back to SQLite.
 */
export function resolveDatabaseProvider(
  env: Record<string, string | undefined> = process.env,
): DatabaseProvider {
  const raw = env.DATABASE_PROVIDER?.trim();
  if (!raw) {
    return 'sqlite';
  }
  const normalized = raw.toLowerCase();
  if (normalized === 'sqlite') {
    return 'sqlite';
  }
  if (normalized === 'postgres') {
    return 'postgres';
  }
  throw new DatabaseConfigurationError(
    `Unsupported DATABASE_PROVIDER "${raw}". Supported providers are "sqlite" and "postgres".`,
  );
}

/**
 * Validates required environment variables for the selected provider and returns
 * validated PostgreSQL connection/runtime settings when `provider === 'postgres'`.
 * Never falls back from `'postgres'` to `'sqlite'`.
 */
export function validateDatabaseEnvironment(
  provider: DatabaseProvider,
  env: Record<string, string | undefined> = process.env,
  postgresOptions: PostgresDatabaseRuntimeOptions = {},
): {
  pgConfig?: ParsedPgConnectionConfig;
  enforceLeastPrivilege?: boolean;
  verifyPortalTables?: boolean;
  expectedRuntimeRole?: string;
} {
  parseOptionalPositiveIntEnv(env, 'BOOKING_RETENTION_DAYS', 7, 3650);

  if (provider === 'sqlite') {
    if (env.BOOKINGS_DB_PATH !== undefined && env.BOOKINGS_DB_PATH.trim() === '' && env.BOOKINGS_DB_PATH.length > 0) {
      throw new DatabaseConfigurationError(
        'BOOKINGS_DB_PATH must be a valid filesystem path when explicitly provided.',
      );
    }
    return {};
  }

  // PostgreSQL provider requires explicit connection + TLS CA validation (never falls back to SQLite)
  let pgConfig: ParsedPgConnectionConfig;
  try {
    pgConfig = postgresOptions.config ?? parsePgConnectionConfigFromEnv(env);
  } catch (err) {
    mapPostgresError(err);
  }

  parseOptionalPositiveIntEnv(env, 'PG_POOL_MAX', 1, 20);
  parseOptionalPositiveIntEnv(env, 'PG_CONNECTION_TIMEOUT_MS', 1000, 30000);
  parseOptionalPositiveIntEnv(env, 'PG_IDLE_TIMEOUT_MS', 5000, 120000);
  parseOptionalPositiveIntEnv(env, 'PG_QUERY_TIMEOUT_MS', 1000, 30000);

  const enforceLeastPrivilege =
    postgresOptions.enforceLeastPrivilege ??
    parseOptionalBooleanEnv(env, 'PG_ENFORCE_LEAST_PRIVILEGE', true);
  const verifyPortalTables =
    postgresOptions.verifyPortalTables ??
    parseOptionalBooleanEnv(env, 'PG_VERIFY_PORTAL_TABLES', true);

  const rawRole = postgresOptions.expectedRuntimeRole ?? env.PG_EXPECTED_ROLE?.trim();
  if (rawRole !== undefined && !/^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/.test(rawRole)) {
    throw new DatabaseConfigurationError(
      'PG_EXPECTED_ROLE must be a valid PostgreSQL role identifier.',
    );
  }

  return {
    pgConfig,
    enforceLeastPrivilege,
    verifyPortalTables,
    expectedRuntimeRole: rawRole || 'kdc_app',
  };
}

/**
 * Instantiates a validated, uninitialized `DatabaseRuntime` for the selected provider.
 * Call `await runtime.init()` (or use `initializeDatabaseRuntime`) before serving requests.
 */
export function createDatabaseRuntime(
  options: CreateDatabaseRuntimeOptions = {},
): DatabaseRuntime {
  const env = options.env ?? process.env;
  const provider = options.provider ?? resolveDatabaseProvider(env);
  if (provider !== 'sqlite' && provider !== 'postgres') {
    throw new DatabaseConfigurationError(
      `Unsupported database provider "${String(provider)}". Supported providers are "sqlite" and "postgres".`,
    );
  }

  const validated = validateDatabaseEnvironment(provider, env, options.postgres);

  if (provider === 'sqlite') {
    return createSqliteDatabaseRuntime({ env });
  }

  return createPostgresDatabaseRuntime({
    ...options.postgres,
    env,
    config: validated.pgConfig,
    enforceLeastPrivilege: validated.enforceLeastPrivilege,
    verifyPortalTables: validated.verifyPortalTables,
    expectedRuntimeRole: validated.expectedRuntimeRole,
  });
}

/**
 * Creates and asynchronously initializes the configured `DatabaseRuntime`,
 * guaranteeing cleanup via `close()` if startup verification or purging fails
 * and never falling back to a different provider.
 */
export async function initializeDatabaseRuntime(
  options: CreateDatabaseRuntimeOptions = {},
): Promise<InitializedDatabaseRuntime> {
  const runtime = createDatabaseRuntime(options);
  try {
    const summary = await runtime.init(options.initOptions);
    return { runtime, summary };
  } catch (err) {
    await runtime.close().catch(() => {});
    throw err;
  }
}
