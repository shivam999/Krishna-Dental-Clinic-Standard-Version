/**
 * Phase 2A — PostgreSQL Runtime Schema, RLS, and Least-Privilege Verifier (SIG-05)
 *
 * Zero DDL is executed here: schema creation runs out-of-band as migration admin (`postgres`).
 * At runtime startup, `kdc_app` (NOBYPASSRLS, zero DDL rights) verifies that required
 * tables, columns, partial unique indexes, RLS flags, public API revocations, and
 * least-privilege role boundaries are intact.
 */

export interface PgQueryResultRow {
  [column: string]: unknown;
}

export interface PgUnnamedQueryConfig {
  text: string;
  values?: unknown[];
  name?: never;
}

export interface PgQueryable {
  query(
    textOrConfig: string | PgUnnamedQueryConfig,
    values?: unknown[],
  ): Promise<{ rows: PgQueryResultRow[] }>;
}

export interface SchemaVerificationOptions {
  /** Require non-superuser, NOBYPASSRLS, non-owner runtime role without DDL or auth/storage access. */
  enforceLeastPrivilege?: boolean;
  /** Expected runtime role name when enforcing least privilege (defaults to 'kdc_app'). */
  expectedRuntimeRole?: string;
  /** Verify Phase 3 portal, clinical, and financial ledger tables/grants in addition to the 4 base tables. */
  verifyPortalTables?: boolean;
}

export interface SchemaVerificationResult {
  ok: true;
  currentUser: string;
  verifiedTables: string[];
  verifiedRlsTables: string[];
  verifiedIndex: string;
  leastPrivilegeChecked: boolean;
}

export class PgSchemaVerificationError extends Error {
  readonly details: string[];

  constructor(message: string, details: string[] = []) {
    super(message);
    this.name = 'PgSchemaVerificationError';
    this.details = details;
  }
}

export const REQUIRED_CLINIC_TABLES = [
  'appointments',
  'ip_daily_bookings',
  'desk_config',
  'desk_sessions',
] as const;

export const REQUIRED_PORTAL_TABLES = [
  'portal_accounts',
  'portal_sessions',
  'clinical_records',
  'payments',
  'payment_audit_log',
  'appointment_audit_log',
  'clinical_record_audit_log',
  'portal_account_audit_log',
] as const;

const REQUIRED_PORTAL_AUDIT_POLICIES = [
  { table: 'appointment_audit_log', policy: 'kdc_app_appointment_audit_select', command: 'SELECT' },
  { table: 'appointment_audit_log', policy: 'kdc_app_appointment_audit_insert', command: 'INSERT' },
  { table: 'clinical_record_audit_log', policy: 'kdc_app_clinical_record_audit_select', command: 'SELECT' },
  { table: 'clinical_record_audit_log', policy: 'kdc_app_clinical_record_audit_insert', command: 'INSERT' },
  { table: 'portal_account_audit_log', policy: 'kdc_app_portal_account_audit_select', command: 'SELECT' },
  { table: 'portal_account_audit_log', policy: 'kdc_app_portal_account_audit_insert', command: 'INSERT' },
] as const;

export const REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES = [
  ...REQUIRED_CLINIC_TABLES,
  ...REQUIRED_PORTAL_TABLES,
] as const;

export const REQUIRED_COLUMN_TYPES: Record<string, Record<string, string[]>> = {
  appointments: {
    id: ['text'],
    status: ['text'],
    patient_name: ['text'],
    patient_phone: ['text'],
    patient_email: ['text'],
    visit_reason: ['text'],
    visit_date: ['text'],
    time_slot: ['text'],
    slot_start_minutes: ['integer', 'int4'],
    notes: ['text'],
    slip_code: ['text'],
    slip_expires_at: ['bigint', 'int8'],
    clinic_notified: ['boolean', 'bool'],
    clinic_notify_channels: ['text'],
    patient_notified: ['boolean', 'bool'],
    created_at: ['timestamp with time zone', 'timestamptz'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  ip_daily_bookings: {
    ip_hash: ['text'],
    booking_date: ['text'],
    count: ['integer', 'int4'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  desk_config: {
    key: ['text'],
    value: ['text'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  desk_sessions: {
    session_id_hash: ['text'],
    expires_at: ['bigint', 'int8'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
};

export const REQUIRED_PORTAL_COLUMN_TYPES: Record<string, Record<string, string[]>> = {
  portal_accounts: {
    id: ['text'],
    role: ['text'],
    username: ['text'],
    email: ['text'],
    display_name: ['text'],
    password_hash: ['text'],
    permissions_json: ['text'],
    active: ['boolean', 'bool'],
    totp_enabled: ['boolean', 'bool'],
    totp_secret_enc: ['text'],
    totp_last_step: ['bigint', 'int8'],
    mfa_recovery_hashes_json: ['text'],
    mfa_pending_secret_enc: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  portal_sessions: {
    session_id_hash: ['text'],
    account_id: ['text'],
    role: ['text'],
    expires_at: ['bigint', 'int8'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
  clinical_records: {
    id: ['text'],
    appointment_id: ['text'],
    patient_name: ['text'],
    patient_phone: ['text'],
    chief_complaint: ['text'],
    clinical_notes: ['text'],
    treatment_plan: ['text'],
    follow_up_date: ['text'],
    updated_by_account_id: ['text'],
    updated_by_name: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  payments: {
    id: ['text'],
    receipt_number: ['text'],
    appointment_id: ['text'],
    patient_name: ['text'],
    appointment_date: ['text'],
    treatment_description: ['text'],
    total_bill_paise: ['integer', 'int4'],
    amount_paid_paise: ['integer', 'int4'],
    outstanding_balance_paise: ['integer', 'int4'],
    payment_mode: ['text'],
    payment_status: ['text'],
    transaction_ref: ['text'],
    confirmed_received: ['boolean', 'bool'],
    payment_at: ['timestamp with time zone', 'timestamptz'],
    recorded_by_account_id: ['text'],
    recorded_by_name: ['text'],
    recorded_by_role: ['text'],
    refunded_paise: ['integer', 'int4'],
    idempotency_key: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
    updated_at: ['timestamp with time zone', 'timestamptz'],
  },
  payment_audit_log: {
    id: ['text'],
    payment_id: ['text'],
    action: ['text'],
    actor_account_id: ['text'],
    actor_username: ['text'],
    actor_role: ['text'],
    details_json: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
  appointment_audit_log: {
    id: ['text'],
    appointment_id: ['text'],
    action: ['text'],
    previous_status: ['text'],
    next_status: ['text'],
    actor_id: ['text'],
    actor_name: ['text'],
    actor_role: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
  clinical_record_audit_log: {
    id: ['text'],
    clinical_record_id: ['text'],
    appointment_id: ['text'],
    previous_snapshot_json: ['text'],
    new_snapshot_json: ['text'],
    actor_account_id: ['text'],
    actor_name: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
  portal_account_audit_log: {
    id: ['text'],
    actor_account_id: ['text'],
    actor_name: ['text'],
    target_account_id: ['text'],
    action: ['text'],
    created_at: ['timestamp with time zone', 'timestamptz'],
  },
};

export const REQUIRED_ACTIVE_SLOT_INDEX = 'idx_appointments_active_slot';

const RESTRICTED_BUILT_IN_ROLES = [
  'pg_read_all_data',
  'pg_write_all_data',
  'pg_execute_server_program',
  'pg_read_server_files',
  'pg_write_server_files',
] as const;

export async function verifyPgSchemaAndPrivileges(
  client: PgQueryable,
  options: SchemaVerificationOptions = {},
): Promise<SchemaVerificationResult> {
  const enforceLeastPrivilege = options.enforceLeastPrivilege ?? true;
  const expectedRuntimeRole = options.expectedRuntimeRole ?? 'kdc_app';
  const verifyPortalTables = options.verifyPortalTables ?? false;
  const requiredTables: readonly string[] = verifyPortalTables
    ? REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES
    : REQUIRED_CLINIC_TABLES;
  const requiredColumnsMap: Record<string, Record<string, string[]>> = verifyPortalTables
    ? { ...REQUIRED_COLUMN_TYPES, ...REQUIRED_PORTAL_COLUMN_TYPES }
    : REQUIRED_COLUMN_TYPES;
  const failures: string[] = [];

  // 1. Verify required tables exist in `public`
  const tablesRes = await client.query(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = 'public'
       AND table_type = 'BASE TABLE'
       AND table_name = ANY($1::text[])`,
    [[...requiredTables]],
  );
  const foundTables = new Set(
    tablesRes.rows.map((r) => String(r.table_name || '')).filter(Boolean),
  );
  for (const table of requiredTables) {
    if (!foundTables.has(table)) {
      failures.push(`Missing required table: public.${table}`);
    }
  }

  // 2. Verify required columns and PostgreSQL data types (BIGINT / BOOLEAN / TIMESTAMPTZ / TEXT / INT4)
  const columnsRes = await client.query(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name = ANY($1::text[])`,
    [[...requiredTables]],
  );
  const columnTypeMap = new Map<string, string>();
  for (const row of columnsRes.rows) {
    const key = `${String(row.table_name)}.${String(row.column_name)}`;
    columnTypeMap.set(key, String(row.data_type || '').toLowerCase());
  }

  for (const [table, cols] of Object.entries(requiredColumnsMap)) {
    if (!foundTables.has(table)) continue;
    for (const [colName, acceptedTypes] of Object.entries(cols)) {
      const actualType = columnTypeMap.get(`${table}.${colName}`);
      if (!actualType) {
        failures.push(`Missing column: public.${table}.${colName}`);
      } else if (!acceptedTypes.includes(actualType)) {
        failures.push(
          `Column public.${table}.${colName} has type "${actualType}", expected one of [${acceptedTypes.join(', ')}]`,
        );
      }
    }
  }

  // 3. Verify partial unique slot index (`idx_appointments_active_slot`)
  const indexRes = await client.query(
    `SELECT indexname, indexdef
     FROM pg_indexes
     WHERE schemaname = 'public'
       AND tablename = 'appointments'
       AND indexname = $1`,
    [REQUIRED_ACTIVE_SLOT_INDEX],
  );
  const slotIndexRow = indexRes.rows[0];
  if (!slotIndexRow) {
    failures.push(`Missing required partial unique index: ${REQUIRED_ACTIVE_SLOT_INDEX}`);
  } else {
    const indexDef = String(slotIndexRow.indexdef || '').toLowerCase();
    if (!indexDef.includes('unique') || !indexDef.includes("status = 'confirmed'")) {
      failures.push(
        `Index ${REQUIRED_ACTIVE_SLOT_INDEX} does not enforce UNIQUE ... WHERE (status = 'confirmed').`,
      );
    }
  }

  // 4. Verify Row Level Security enabled & zero ownership by runtime role
  const rlsRes = await client.query(
    `SELECT
       c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       pg_get_userbyid(c.relowner) AS owner_name
     FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relkind = 'r'
       AND c.relname = ANY($1::text[])`,
    [[...requiredTables]],
  );
  const verifiedRlsTables: string[] = [];
  const ownerMap = new Map<string, string>();
  for (const row of rlsRes.rows) {
    const tableName = String(row.table_name || '');
    const rlsEnabled = row.rls_enabled === true;
    const ownerName = String(row.owner_name || '');
    ownerMap.set(tableName, ownerName);
    if (rlsEnabled) {
      verifiedRlsTables.push(tableName);
    } else if (tableName) {
      failures.push(`Row Level Security is NOT enabled on public.${tableName}`);
    }
  }

  // 5. Verify public Supabase JWT roles (`anon`, `authenticated`) lack ALL table privileges & public RLS policies
  const publicRolesRes = await client.query(
    `SELECT rolname FROM pg_roles WHERE rolname = ANY($1::text[])`,
    [['anon', 'authenticated']],
  );
  const presentPublicRoles = publicRolesRes.rows.map((r) => String(r.rolname || '')).filter(Boolean);
  if (presentPublicRoles.length > 0 && verifiedRlsTables.length > 0) {
    const privRes = await client.query(
      `SELECT
         r.rolname AS role_name,
         t.table_name,
         has_table_privilege(
           r.rolname,
           format('public.%I', t.table_name),
           'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
         ) AS has_any_privilege
       FROM unnest($1::text[]) AS r(rolname)
       CROSS JOIN unnest($2::text[]) AS t(table_name)`,
      [presentPublicRoles, [...foundTables]],
    );
    for (const row of privRes.rows) {
      if (row.has_any_privilege === true) {
        failures.push(
          `Role "${String(row.role_name)}" unexpectedly has table privilege on public.${String(row.table_name)}`,
        );
      }
    }
  }

  // Verify no RLS policies grant access to PUBLIC, anon, or authenticated
  const policiesRes = await client.query(
    `SELECT tablename, policyname, cmd, roles::text[] AS policy_roles
     FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = ANY($1::text[])`,
    [[...requiredTables]],
  );
  const disallowedPolicyRoles = new Set(['public', 'anon', 'authenticated']);
  const runtimeAuditPolicyKeys = new Set<string>();
  for (const row of policiesRes.rows) {
    const tableName = String(row.tablename || '');
    const policyName = String(row.policyname || '');
    const policyCommand = String(row.cmd || '').toUpperCase();
    const rawRoles = row.policy_roles;
    const roleList = Array.isArray(rawRoles)
      ? rawRoles.map((r) => String(r).toLowerCase())
      : typeof rawRoles === 'string'
        ? rawRoles
            .replace(/^\{|\}$/g, '')
            .split(',')
            .map((r) => r.trim().toLowerCase())
            .filter(Boolean)
        : [];
    if (roleList.includes(expectedRuntimeRole.toLowerCase())) {
      runtimeAuditPolicyKeys.add(`${tableName}:${policyName}:${policyCommand}`);
    }
    for (const roleName of roleList) {
      if (disallowedPolicyRoles.has(roleName)) {
        failures.push(
          `Disallowed RLS policy "${policyName}" on public.${tableName} grants access to "${roleName}".`,
        );
      }
    }
  }
  if (verifyPortalTables) {
    for (const requiredPolicy of REQUIRED_PORTAL_AUDIT_POLICIES) {
      const key = `${requiredPolicy.table}:${requiredPolicy.policy}:${requiredPolicy.command}`;
      if (!runtimeAuditPolicyKeys.has(key)) {
        failures.push(
          `Missing required ${expectedRuntimeRole} RLS ${requiredPolicy.command} policy "${requiredPolicy.policy}" on public.${requiredPolicy.table}.`,
        );
      }
    }
  }

  // 6. Inspect current runtime role & least-privilege guarantees
  const roleRes = await client.query(
    `SELECT
       current_user::text AS current_user,
       r.rolsuper,
       r.rolbypassrls,
       r.rolcreatedb,
       r.rolcreaterole,
       has_schema_privilege(current_user, 'public', 'CREATE') AS has_public_create
     FROM pg_roles r
     WHERE r.rolname = current_user`,
  );
  const roleRow = roleRes.rows[0];
  const currentUser = String(roleRow?.current_user || 'unknown');

  if (enforceLeastPrivilege) {
    if (!roleRow) {
      failures.push('Unable to resolve current PostgreSQL runtime role in pg_roles.');
    } else {
      if (expectedRuntimeRole && currentUser !== expectedRuntimeRole) {
        failures.push(
          `Runtime role mismatch: connected as "${currentUser}", expected least-privilege role "${expectedRuntimeRole}".`,
        );
      }
      if (roleRow.rolsuper === true) {
        failures.push(`Runtime role "${currentUser}" must NOT be SUPERUSER.`);
      }
      if (roleRow.rolbypassrls === true) {
        failures.push(`Runtime role "${currentUser}" must NOT have BYPASSRLS.`);
      }
      if (roleRow.rolcreatedb === true || roleRow.rolcreaterole === true) {
        failures.push(`Runtime role "${currentUser}" must NOT hold CREATEDB or CREATEROLE.`);
      }
      if (roleRow.has_public_create === true) {
        failures.push(`Runtime role "${currentUser}" must NOT hold CREATE on schema public.`);
      }
    }

    for (const [tableName, ownerName] of ownerMap.entries()) {
      if (ownerName === currentUser) {
        failures.push(
          `Runtime role "${currentUser}" owns public.${tableName} (table owners bypass RLS unless forced).`,
        );
      }
    }

    // Verify runtime role lacks TRUNCATE/REFERENCES/TRIGGER on all clinic tables,
    // UPDATE/DELETE on desk_config, DELETE on payments, and UPDATE/DELETE on payment_audit_log
    if (foundTables.size > 0) {
      const runtimePrivRes = await client.query(
        `SELECT
           t.table_name,
           has_table_privilege(
             current_user,
             format('public.%I', t.table_name),
             'TRUNCATE, REFERENCES, TRIGGER'
           ) AS has_dangerous_priv,
           CASE
             WHEN t.table_name = 'desk_config'
             THEN has_table_privilege(current_user, 'public.desk_config', 'UPDATE, DELETE')
             ELSE false
           END AS has_desk_config_mut,
           CASE
             WHEN t.table_name = 'payments'
             THEN has_table_privilege(current_user, 'public.payments', 'DELETE')
             ELSE false
           END AS has_payments_delete,
           CASE
             WHEN t.table_name = 'payment_audit_log'
             THEN has_table_privilege(current_user, 'public.payment_audit_log', 'UPDATE, DELETE')
             ELSE false
           END AS has_audit_mut
         FROM unnest($1::text[]) AS t(table_name)`,
        [[...foundTables]],
      );
      for (const row of runtimePrivRes.rows) {
        const tableName = String(row.table_name || '');
        if (row.has_dangerous_priv === true) {
          failures.push(
            `Runtime role "${currentUser}" must NOT hold TRUNCATE, REFERENCES, or TRIGGER on public.${tableName}.`,
          );
        }
        if (tableName === 'desk_config' && row.has_desk_config_mut === true) {
          failures.push(
            `Runtime role "${currentUser}" must NOT hold UPDATE or DELETE on public.desk_config.`,
          );
        }
        if (tableName === 'payments' && row.has_payments_delete === true) {
          failures.push(
            `Runtime role "${currentUser}" must NOT hold DELETE on public.payments.`,
          );
        }
        if (tableName === 'payment_audit_log' && row.has_audit_mut === true) {
          failures.push(
            `Runtime role "${currentUser}" must NOT hold UPDATE or DELETE on public.payment_audit_log.`,
          );
        }
      }
    }

    // Check prohibited USAGE or CREATE access on present non-application schemas (skips absent schemas cleanly)
    const schemaAccessRes = await client.query(
      `SELECT
         n.nspname AS schema_name,
         has_schema_privilege(current_user, n.nspname, 'USAGE, CREATE') AS has_unintended_access
       FROM pg_namespace n
       WHERE (
         n.nspname = ANY($1::text[])
         OR (
           n.nspname NOT IN ('public', 'pg_catalog', 'information_schema')
           AND n.nspname NOT LIKE 'pg_toast%'
           AND n.nspname NOT LIKE 'pg_temp%'
         )
       )`,
      [
        [
          'auth',
          'storage',
          'realtime',
          'extensions',
          'supabase_functions',
          'vault',
          'pgsodium',
          'graphql',
          'graphql_public',
          'pgbouncer',
        ],
      ],
    );
    for (const row of schemaAccessRes.rows) {
      if (row.has_unintended_access === true) {
        failures.push(
          `Runtime role "${currentUser}" must NOT have USAGE or CREATE on non-application schema "${String(row.schema_name)}".`,
        );
      }
    }

    // Check prohibited built-in PostgreSQL role memberships
    const membershipRes = await client.query(
      `SELECT r.rolname AS granted_role
       FROM pg_auth_members m
       JOIN pg_roles r ON r.oid = m.roleid
       JOIN pg_roles member ON member.oid = m.member
       WHERE member.rolname = current_user
         AND r.rolname = ANY($1::text[])`,
      [[...RESTRICTED_BUILT_IN_ROLES]],
    );
    for (const row of membershipRes.rows) {
      failures.push(
        `Runtime role "${currentUser}" must NOT be a member of "${String(row.granted_role)}".`,
      );
    }
  }

  if (failures.length > 0) {
    throw new PgSchemaVerificationError(
      `PostgreSQL schema/privilege verification failed (${failures.length} issue${failures.length === 1 ? '' : 's'}).`,
      failures,
    );
  }

  return {
    ok: true,
    currentUser,
    verifiedTables: [...foundTables].sort(),
    verifiedRlsTables: verifiedRlsTables.sort(),
    verifiedIndex: REQUIRED_ACTIVE_SLOT_INDEX,
    leastPrivilegeChecked: enforceLeastPrivilege,
  };
}
