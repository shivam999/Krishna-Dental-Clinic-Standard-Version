import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  createManagedPgPool,
  closePgPool,
  executePgQuery,
  parsePgConnectionConfigFromEnv,
  withPgTransaction,
  type ParsedPgConnectionConfig,
  type PgClientLike,
  type PgPoolLike,
} from '../pgConnection.ts';
import { verifyPgSchemaAndPrivileges, type SchemaVerificationResult } from '../pgSchemaVerify.ts';
import { sanitizeLogMessage } from '../securityLogging.ts';
import { reconcileSqliteWithPostgres } from './reconcileDatabases.ts';
import { normalizeIsoTimestamp } from './validateSqliteSource.ts';
import {
  createEmptyTableCountMap,
  MIGRATION_TABLE_ORDER,
  type MigrationCheckpoint,
  type MigrationExecutionSummary,
  type MigrationMode,
  type MigrationTableName,
  type NormalizedAppointmentAuditRow,
  type NormalizedAppointmentRow,
  type NormalizedClinicalRecordAuditRow,
  type NormalizedClinicalRecordRow,
  type NormalizedDeskConfigRow,
  type NormalizedDeskSessionRow,
  type NormalizedIpDailyBookingRow,
  type NormalizedPaymentAuditRow,
  type NormalizedPaymentRow,
  type NormalizedPortalAccountRow,
  type NormalizedPortalAccountAuditRow,
  type NormalizedPortalSessionRow,
  type NormalizedSourceDataset,
  type TargetDatabaseIdentity,
} from './types.ts';
import {
  validateAndExtractSqliteSource,
  writeRedactedRejectLog,
} from './validateSqliteSource.ts';

const DEFAULT_BATCH_SIZE = 250;

export interface RunMigrationOptions {
  sqlitePath: string;
  mode: MigrationMode;
  env?: Record<string, string | undefined>;
  pgConfig?: ParsedPgConnectionConfig;
  PoolConstructor?: new (cfg: Record<string, unknown>) => PgPoolLike;
  batchSize?: number;
  includeExpiredSessions?: boolean;
  allowNonEmptyWal?: boolean;
  forceOverwriteConfig?: boolean;
  snapshotNowMs?: number;
  checkpointPath?: string;
  resumeFromCheckpointPath?: string;
  rejectLogPath?: string;
  runReconciliation?: boolean;
  onBeforeBatchCommit?: (
    table: MigrationTableName,
    batchIndex: number,
    rowsInBatch: number,
  ) => void | Promise<void>;
  onAfterBatchCommit?: (
    table: MigrationTableName,
    batchIndex: number,
    rowsInBatch: number,
  ) => void | Promise<void>;
}

export class MigrationValidationFailureError extends Error {
  readonly rejectCount: number;
  readonly rejectLogPath?: string;

  constructor(message: string, rejectCount: number, rejectLogPath?: string) {
    super(message);
    this.name = 'MigrationValidationFailureError';
    this.rejectCount = rejectCount;
    this.rejectLogPath = rejectLogPath;
  }
}

export function parseMigrationPgConfig(
  env: Record<string, string | undefined> = process.env,
): ParsedPgConnectionConfig {
  const migrationUrl = env.MIGRATION_DATABASE_URL?.trim();
  if (!migrationUrl) {
    throw new Error(
      '[CONFIG] MIGRATION_DATABASE_URL is required for database migration operations (do not reuse least-privilege runtime kdc_app DATABASE_URL).',
    );
  }
  return parsePgConnectionConfigFromEnv({
    ...env,
    DATABASE_URL: migrationUrl,
    PG_QUERY_TIMEOUT_MS: env.PG_QUERY_TIMEOUT_MS?.trim() || '30000',
  });
}

function writeCheckpointAtomic(checkpointPath: string, checkpoint: MigrationCheckpoint): void {
  const dir = path.dirname(checkpointPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${checkpointPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(checkpoint, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, checkpointPath);
}

function readCheckpoint(checkpointPath: string): MigrationCheckpoint {
  const raw = fs.readFileSync(checkpointPath, 'utf8');
  const parsed = JSON.parse(raw) as MigrationCheckpoint;
  if (parsed?.version !== 1 || typeof parsed.sourceSha256 !== 'string') {
    throw new Error('Invalid or unsupported migration checkpoint file.');
  }
  return parsed;
}

async function inspectTargetDatabase(
  client: PgClientLike,
  sanitizedTarget: string,
): Promise<{
  identity: TargetDatabaseIdentity;
  schemaVerification: SchemaVerificationResult;
}> {
  const schemaVerification = await verifyPgSchemaAndPrivileges(client, {
    enforceLeastPrivilege: false,
    verifyPortalTables: true,
  });

  const infoRows = await executePgQuery<{
    db: string;
    usr: string;
    ver: string;
  }>(
    client,
    `SELECT current_database()::text AS db, current_user::text AS usr, current_setting('server_version') AS ver`,
  );
  const info = infoRows[0];

  const roleRows = await executePgQuery<{
    rolname: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>(
    client,
    `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'kdc_app'`,
  );
  const kdcRole = roleRows[0];
  if (!kdcRole || kdcRole.rolsuper || kdcRole.rolbypassrls) {
    throw new Error(
      'Target database safety check failed: least-privilege role kdc_app is missing or holds SUPERUSER/BYPASSRLS.',
    );
  }

  return {
    identity: {
      sanitizedTarget,
      currentDatabase: String(info?.db || 'unknown'),
      currentUser: String(info?.usr || 'unknown'),
      serverVersion: String(info?.ver || 'unknown'),
      rlsTables: schemaVerification.verifiedRlsTables,
    },
    schemaVerification,
  };
}

async function detectTargetConflictsBeforeWrite(
  client: PgClientLike,
  dataset: NormalizedSourceDataset,
  options: { forceOverwriteConfig?: boolean } = {},
): Promise<string[]> {
  const conflicts: string[] = [];

  if (dataset.desk_config.length > 0 && !options.forceOverwriteConfig) {
    const keys = dataset.desk_config.map((c) => c.key);
    const existingCfg = await executePgQuery<{ key: string; value: string }>(
      client,
      `SELECT key, value FROM public.desk_config WHERE key = ANY($1::text[])`,
      [keys],
    );
    const srcMap = new Map(dataset.desk_config.map((c) => [c.key, c.value]));
    for (const row of existingCfg) {
      const expected = srcMap.get(row.key);
      if (expected !== undefined && row.value !== expected) {
        conflicts.push(
          `desk_config.${row.key} already exists in target PostgreSQL with a different value (pass --force-overwrite-config to overwrite)`,
        );
      }
    }
  }

  if (dataset.appointments.length > 0) {
    const ids = dataset.appointments.map((a) => a.id);
    const slipCodes = dataset.appointments.map((a) => a.slip_code);
    const slipRows = await executePgQuery<{ id: string; slip_code: string }>(
      client,
      `SELECT id, slip_code FROM public.appointments
       WHERE slip_code = ANY($1::text[]) AND NOT (id = ANY($2::text[]))
       LIMIT 10`,
      [slipCodes, ids],
    );
    for (const r of slipRows) {
      conflicts.push(`appointments.slip_code collision with existing target row id=${r.id}`);
    }

    const confirmed = dataset.appointments.filter((a) => a.status === 'confirmed');
    if (confirmed.length > 0) {
      const slotRows = await executePgQuery<{
        id: string;
        visit_date: string;
        slot_start_minutes: number;
      }>(
        client,
        `SELECT a.id, a.visit_date, a.slot_start_minutes
         FROM public.appointments a
         JOIN unnest($1::text[], $2::int[], $3::text[]) AS s(visit_date, slot_start_minutes, src_id)
           ON a.visit_date = s.visit_date
          AND a.slot_start_minutes = s.slot_start_minutes
          AND a.id <> s.src_id
         WHERE a.status = 'confirmed'
         LIMIT 10`,
        [
          confirmed.map((c) => c.visit_date),
          confirmed.map((c) => c.slot_start_minutes),
          confirmed.map((c) => c.id),
        ],
      );
      for (const r of slotRows) {
        conflicts.push(
          `appointments active confirmed slot collision (${r.visit_date} @ ${r.slot_start_minutes}m) with existing id=${r.id}`,
        );
      }
    }
  }

  if (dataset.portal_accounts.length > 0) {
    const acctRows = await executePgQuery<{ id: string; username: string }>(
      client,
      `SELECT p.id, p.username
       FROM public.portal_accounts p
       JOIN unnest($1::text[], $2::text[]) AS s(src_id, src_user)
         ON LOWER(p.username) = LOWER(s.src_user)
        AND p.id <> s.src_id
       LIMIT 10`,
      [
        dataset.portal_accounts.map((a) => a.id),
        dataset.portal_accounts.map((a) => a.username),
      ],
    );
    for (const r of acctRows) {
      conflicts.push(
        `portal_accounts lowercase username collision (${r.username}) with existing id=${r.id} (run schema + data migration before starting server.ts in postgres mode)`,
      );
    }

    const withEmail = dataset.portal_accounts.filter((a) => Boolean(a.email));
    if (withEmail.length > 0) {
      const emailRows = await executePgQuery<{ id: string }>(
        client,
        `SELECT p.id
         FROM public.portal_accounts p
         JOIN unnest($1::text[], $2::text[]) AS s(src_id, src_email)
           ON LOWER(p.email) = LOWER(s.src_email)
          AND p.id <> s.src_id
         WHERE p.email IS NOT NULL AND p.email <> ''
         LIMIT 10`,
        [withEmail.map((a) => a.id), withEmail.map((a) => a.email!)],
      );
      for (const r of emailRows) {
        conflicts.push(
          `portal_accounts lowercase email collision with existing id=${r.id} (run schema + data migration before starting server.ts in postgres mode)`,
        );
      }
    }
  }

  if (dataset.clinical_records.length > 0) {
    const clinRows = await executePgQuery<{ id: string; appointment_id: string }>(
      client,
      `SELECT c.id, c.appointment_id
       FROM public.clinical_records c
       JOIN unnest($1::text[], $2::text[]) AS s(src_id, src_appt_id)
         ON c.appointment_id = s.src_appt_id
        AND c.id <> s.src_id
       LIMIT 10`,
      [
        dataset.clinical_records.map((c) => c.id),
        dataset.clinical_records.map((c) => c.appointment_id),
      ],
    );
    for (const r of clinRows) {
      conflicts.push(
        `clinical_records.appointment_id (${r.appointment_id}) collides with existing id=${r.id}`,
      );
    }
  }

  if (dataset.payments.length > 0) {
    const rcptRows = await executePgQuery<{ id: string; receipt_number: string }>(
      client,
      `SELECT p.id, p.receipt_number
       FROM public.payments p
       JOIN unnest($1::text[], $2::text[]) AS s(src_id, src_rcpt)
         ON p.receipt_number = s.src_rcpt
        AND p.id <> s.src_id
       LIMIT 10`,
      [
        dataset.payments.map((p) => p.id),
        dataset.payments.map((p) => p.receipt_number),
      ],
    );
    for (const r of rcptRows) {
      conflicts.push(
        `payments.receipt_number (${r.receipt_number}) collides with existing id=${r.id}`,
      );
    }

    const withIdemp = dataset.payments.filter((p) => Boolean(p.idempotency_key));
    if (withIdemp.length > 0) {
      const idempRows = await executePgQuery<{ id: string }>(
        client,
        `SELECT p.id
         FROM public.payments p
         JOIN unnest($1::text[], $2::text[]) AS s(src_id, src_key)
           ON p.idempotency_key = s.src_key
          AND p.id <> s.src_id
         WHERE p.idempotency_key IS NOT NULL
         LIMIT 10`,
        [withIdemp.map((p) => p.id), withIdemp.map((p) => p.idempotency_key!)],
      );
      for (const r of idempRows) {
        conflicts.push(`payments.idempotency_key collides with existing id=${r.id}`);
      }
    }
  }

  if (dataset.payment_audit_log.length > 0) {
    const existingAudits = await executePgQuery<{
      id: string;
      payment_id: string;
      action: string;
      actor_account_id: string;
      actor_username: string;
      actor_role: string;
      details_json: string;
      created_at: string | Date;
    }>(
      client,
      `SELECT id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
       FROM public.payment_audit_log
       WHERE id = ANY($1::text[])`,
      [dataset.payment_audit_log.map((a) => a.id)],
    );
    const srcAudits = new Map(dataset.payment_audit_log.map((a) => [a.id, a]));
    for (const row of existingAudits) {
      const src = srcAudits.get(row.id);
      if (!src) continue;
      const tgtCreatedAt = normalizeIsoTimestamp(row.created_at) ?? '';
      if (
        row.payment_id !== src.payment_id ||
        row.action !== src.action ||
        row.actor_account_id !== src.actor_account_id ||
        row.actor_username !== src.actor_username ||
        row.actor_role !== src.actor_role ||
        row.details_json !== src.details_json ||
        tgtCreatedAt !== src.created_at
      ) {
        conflicts.push(
          `payment_audit_log.${row.id} already exists in target PostgreSQL with differing immutable payload`,
        );
      }
    }
  }

  const immutableAuditTables = [
    {
      table: 'clinical_record_audit_log',
      rows: dataset.clinical_record_audit_log,
      columns: ['clinical_record_id', 'appointment_id', 'previous_snapshot_json', 'new_snapshot_json', 'actor_account_id', 'actor_name', 'created_at'],
    },
    {
      table: 'appointment_audit_log',
      rows: dataset.appointment_audit_log,
      columns: ['appointment_id', 'action', 'previous_status', 'next_status', 'actor_id', 'actor_name', 'actor_role', 'created_at'],
    },
    {
      table: 'portal_account_audit_log',
      rows: dataset.portal_account_audit_log,
      columns: ['actor_account_id', 'actor_name', 'target_account_id', 'action', 'created_at'],
    },
  ] as const;
  for (const audit of immutableAuditTables) {
    if (audit.rows.length === 0) continue;
    const existing = await executePgQuery<Record<string, unknown>>(
      client,
      `SELECT * FROM public.${audit.table} WHERE id = ANY($1::text[])`,
      [audit.rows.map((row) => row.id)],
    );
    const sourceById = new Map(audit.rows.map((row) => [row.id, row as unknown as Record<string, unknown>]));
    for (const target of existing) {
      const source = sourceById.get(String(target.id));
      if (!source) continue;
      const differs = audit.columns.some((column) => {
        const sourceValue = column === 'created_at' ? normalizeIsoTimestamp(source[column]) : source[column];
        const targetValue = column === 'created_at' ? normalizeIsoTimestamp(target[column]) : target[column];
        return sourceValue !== targetValue;
      });
      if (differs) conflicts.push(`${audit.table}.${String(target.id)} already exists in target PostgreSQL with differing immutable payload`);
    }
  }

  return conflicts;
}

function buildValuesPlaceholders(rowCount: number, colsPerRow: number): string {
  const tuples: string[] = [];
  let param = 1;
  for (let r = 0; r < rowCount; r += 1) {
    const cols: string[] = [];
    for (let c = 0; c < colsPerRow; c += 1) {
      cols.push(`$${param++}`);
    }
    tuples.push(`(${cols.join(', ')})`);
  }
  return tuples.join(', ');
}

async function upsertBatchForTable(
  client: PgClientLike,
  table: MigrationTableName,
  batch: unknown[],
): Promise<void> {
  if (batch.length === 0) return;

  switch (table) {
    case 'appointments': {
      const rows = batch as NormalizedAppointmentRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(
          r.id,
          r.status,
          r.patient_name,
          r.patient_age,
          r.patient_gender,
          r.patient_phone,
          r.patient_email,
          r.patient_city,
          r.patient_state,
          r.visit_reason,
          r.visit_date,
          r.time_slot,
          r.slot_start_minutes,
          r.notes,
          r.slip_code,
          r.slip_expires_at,
          r.clinic_notified,
          r.clinic_notify_channels,
          r.patient_notified,
          r.created_at,
          r.updated_at,
        );
      }
      await executePgQuery(
        client,
        `INSERT INTO public.appointments (
           id, status, patient_name, patient_age, patient_gender, patient_phone, patient_email,
           patient_city, patient_state, visit_reason, visit_date, time_slot,
           slot_start_minutes, notes, slip_code, slip_expires_at,
           clinic_notified, clinic_notify_channels, patient_notified,
           created_at, updated_at
         ) VALUES ${buildValuesPlaceholders(rows.length, 21)}
         ON CONFLICT (id) DO UPDATE SET
           status = EXCLUDED.status,
           patient_name = EXCLUDED.patient_name,
           patient_age = EXCLUDED.patient_age,
           patient_gender = EXCLUDED.patient_gender,
           patient_phone = EXCLUDED.patient_phone,
           patient_email = EXCLUDED.patient_email,
           patient_city = EXCLUDED.patient_city,
           patient_state = EXCLUDED.patient_state,
           visit_reason = EXCLUDED.visit_reason,
           visit_date = EXCLUDED.visit_date,
           time_slot = EXCLUDED.time_slot,
           slot_start_minutes = EXCLUDED.slot_start_minutes,
           notes = EXCLUDED.notes,
           slip_code = EXCLUDED.slip_code,
           slip_expires_at = EXCLUDED.slip_expires_at,
           clinic_notified = EXCLUDED.clinic_notified,
           clinic_notify_channels = EXCLUDED.clinic_notify_channels,
           patient_notified = EXCLUDED.patient_notified,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at
         WHERE (
           public.appointments.status,
           public.appointments.patient_name,
           public.appointments.patient_age,
           public.appointments.patient_gender,
           public.appointments.patient_phone,
           public.appointments.patient_email,
           public.appointments.patient_city,
           public.appointments.patient_state,
           public.appointments.visit_reason,
           public.appointments.visit_date,
           public.appointments.time_slot,
           public.appointments.slot_start_minutes,
           public.appointments.notes,
           public.appointments.slip_code,
           public.appointments.slip_expires_at,
           public.appointments.clinic_notified,
           public.appointments.clinic_notify_channels,
           public.appointments.patient_notified,
           public.appointments.created_at,
           public.appointments.updated_at
         ) IS DISTINCT FROM (
           EXCLUDED.status,
           EXCLUDED.patient_name,
           EXCLUDED.patient_age,
           EXCLUDED.patient_gender,
           EXCLUDED.patient_phone,
           EXCLUDED.patient_email,
           EXCLUDED.patient_city,
           EXCLUDED.patient_state,
           EXCLUDED.visit_reason,
           EXCLUDED.visit_date,
           EXCLUDED.time_slot,
           EXCLUDED.slot_start_minutes,
           EXCLUDED.notes,
           EXCLUDED.slip_code,
           EXCLUDED.slip_expires_at,
           EXCLUDED.clinic_notified,
           EXCLUDED.clinic_notify_channels,
           EXCLUDED.patient_notified,
           EXCLUDED.created_at,
           EXCLUDED.updated_at
         )`,
        values,
      );
      return;
    }

    case 'ip_daily_bookings': {
      const rows = batch as NormalizedIpDailyBookingRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(r.ip_hash, r.booking_date, r.count, r.updated_at);
      }
      await executePgQuery(
        client,
        `INSERT INTO public.ip_daily_bookings (ip_hash, booking_date, count, updated_at)
         VALUES ${buildValuesPlaceholders(rows.length, 4)}
         ON CONFLICT (ip_hash, booking_date) DO UPDATE SET
           count = EXCLUDED.count,
           updated_at = EXCLUDED.updated_at
         WHERE (public.ip_daily_bookings.count, public.ip_daily_bookings.updated_at)
            IS DISTINCT FROM (EXCLUDED.count, EXCLUDED.updated_at)`,
        values,
      );
      return;
    }

    case 'desk_config': {
      const rows = batch as NormalizedDeskConfigRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(r.key, r.value, r.updated_at);
      }
      await executePgQuery(
        client,
        `INSERT INTO public.desk_config (key, value, updated_at)
         VALUES ${buildValuesPlaceholders(rows.length, 3)}
         ON CONFLICT (key) DO UPDATE SET
           value = EXCLUDED.value,
           updated_at = EXCLUDED.updated_at
         WHERE (public.desk_config.value, public.desk_config.updated_at)
            IS DISTINCT FROM (EXCLUDED.value, EXCLUDED.updated_at)`,
        values,
      );
      return;
    }

    case 'portal_accounts': {
      const rows = batch as NormalizedPortalAccountRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(
          r.id,
          r.role,
          r.username,
          r.email,
          r.display_name,
          r.password_hash,
          r.permissions_json,
          r.active,
          r.created_at,
          r.updated_at,
        );
      }
      await executePgQuery(
        client,
        `INSERT INTO public.portal_accounts (
           id, role, username, email, display_name, password_hash,
           permissions_json, active, created_at, updated_at
         ) VALUES ${buildValuesPlaceholders(rows.length, 10)}
         ON CONFLICT (id) DO UPDATE SET
           role = EXCLUDED.role,
           username = EXCLUDED.username,
           email = EXCLUDED.email,
           display_name = EXCLUDED.display_name,
           password_hash = EXCLUDED.password_hash,
           permissions_json = EXCLUDED.permissions_json,
           active = EXCLUDED.active,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at
         WHERE (
           public.portal_accounts.role,
           public.portal_accounts.username,
           public.portal_accounts.email,
           public.portal_accounts.display_name,
           public.portal_accounts.password_hash,
           public.portal_accounts.permissions_json,
           public.portal_accounts.active,
           public.portal_accounts.created_at,
           public.portal_accounts.updated_at
         ) IS DISTINCT FROM (
           EXCLUDED.role,
           EXCLUDED.username,
           EXCLUDED.email,
           EXCLUDED.display_name,
           EXCLUDED.password_hash,
           EXCLUDED.permissions_json,
           EXCLUDED.active,
           EXCLUDED.created_at,
           EXCLUDED.updated_at
         )`,
        values,
      );
      return;
    }

    case 'desk_sessions': {
      const rows = batch as NormalizedDeskSessionRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(r.session_id_hash, r.expires_at, r.created_at);
      }
      await executePgQuery(
        client,
        `INSERT INTO public.desk_sessions (session_id_hash, expires_at, created_at)
         VALUES ${buildValuesPlaceholders(rows.length, 3)}
         ON CONFLICT (session_id_hash) DO UPDATE SET
           expires_at = EXCLUDED.expires_at,
           created_at = EXCLUDED.created_at
         WHERE (public.desk_sessions.expires_at, public.desk_sessions.created_at)
            IS DISTINCT FROM (EXCLUDED.expires_at, EXCLUDED.created_at)`,
        values,
      );
      return;
    }

    case 'portal_sessions': {
      const rows = batch as NormalizedPortalSessionRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(r.session_id_hash, r.account_id, r.role, r.expires_at, r.created_at);
      }
      await executePgQuery(
        client,
        `INSERT INTO public.portal_sessions (session_id_hash, account_id, role, expires_at, created_at)
         VALUES ${buildValuesPlaceholders(rows.length, 5)}
         ON CONFLICT (session_id_hash) DO UPDATE SET
           account_id = EXCLUDED.account_id,
           role = EXCLUDED.role,
           expires_at = EXCLUDED.expires_at,
           created_at = EXCLUDED.created_at
         WHERE (
           public.portal_sessions.account_id,
           public.portal_sessions.role,
           public.portal_sessions.expires_at,
           public.portal_sessions.created_at
         ) IS DISTINCT FROM (
           EXCLUDED.account_id,
           EXCLUDED.role,
           EXCLUDED.expires_at,
           EXCLUDED.created_at
         )`,
        values,
      );
      return;
    }

    case 'clinical_records': {
      const rows = batch as NormalizedClinicalRecordRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(
          r.id,
          r.appointment_id,
          r.patient_name,
          r.patient_phone,
          r.chief_complaint,
          r.clinical_notes,
          r.treatment_plan,
          r.follow_up_date,
          r.updated_by_account_id,
          r.updated_by_name,
          r.created_at,
          r.updated_at,
        );
      }
      await executePgQuery(
        client,
        `INSERT INTO public.clinical_records (
           id, appointment_id, patient_name, patient_phone, chief_complaint,
           clinical_notes, treatment_plan, follow_up_date,
           updated_by_account_id, updated_by_name, created_at, updated_at
         ) VALUES ${buildValuesPlaceholders(rows.length, 12)}
         ON CONFLICT (id) DO UPDATE SET
           appointment_id = EXCLUDED.appointment_id,
           patient_name = EXCLUDED.patient_name,
           patient_phone = EXCLUDED.patient_phone,
           chief_complaint = EXCLUDED.chief_complaint,
           clinical_notes = EXCLUDED.clinical_notes,
           treatment_plan = EXCLUDED.treatment_plan,
           follow_up_date = EXCLUDED.follow_up_date,
           updated_by_account_id = EXCLUDED.updated_by_account_id,
           updated_by_name = EXCLUDED.updated_by_name,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at
         WHERE (
           public.clinical_records.appointment_id,
           public.clinical_records.patient_name,
           public.clinical_records.patient_phone,
           public.clinical_records.chief_complaint,
           public.clinical_records.clinical_notes,
           public.clinical_records.treatment_plan,
           public.clinical_records.follow_up_date,
           public.clinical_records.updated_by_account_id,
           public.clinical_records.updated_by_name,
           public.clinical_records.created_at,
           public.clinical_records.updated_at
         ) IS DISTINCT FROM (
           EXCLUDED.appointment_id,
           EXCLUDED.patient_name,
           EXCLUDED.patient_phone,
           EXCLUDED.chief_complaint,
           EXCLUDED.clinical_notes,
           EXCLUDED.treatment_plan,
           EXCLUDED.follow_up_date,
           EXCLUDED.updated_by_account_id,
           EXCLUDED.updated_by_name,
           EXCLUDED.created_at,
           EXCLUDED.updated_at
         )`,
        values,
      );
      return;
    }

    case 'payments': {
      const rows = batch as NormalizedPaymentRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(
          r.id,
          r.receipt_number,
          r.appointment_id,
          r.patient_name,
          r.appointment_date,
          r.treatment_description,
          r.total_bill_paise,
          r.amount_paid_paise,
          r.outstanding_balance_paise,
          r.payment_mode,
          r.payment_status,
          r.transaction_ref,
          r.confirmed_received,
          r.payment_at,
          r.recorded_by_account_id,
          r.recorded_by_name,
          r.recorded_by_role,
          r.refunded_paise,
          r.idempotency_key,
          r.created_at,
          r.updated_at,
        );
      }
      await executePgQuery(
        client,
        `INSERT INTO public.payments (
           id, receipt_number, appointment_id, patient_name, appointment_date,
           treatment_description, total_bill_paise, amount_paid_paise,
           outstanding_balance_paise, payment_mode, payment_status, transaction_ref,
           confirmed_received, payment_at, recorded_by_account_id, recorded_by_name,
           recorded_by_role, refunded_paise, idempotency_key, created_at, updated_at
         ) VALUES ${buildValuesPlaceholders(rows.length, 21)}
         ON CONFLICT (id) DO UPDATE SET
           receipt_number = EXCLUDED.receipt_number,
           appointment_id = EXCLUDED.appointment_id,
           patient_name = EXCLUDED.patient_name,
           appointment_date = EXCLUDED.appointment_date,
           treatment_description = EXCLUDED.treatment_description,
           total_bill_paise = EXCLUDED.total_bill_paise,
           amount_paid_paise = EXCLUDED.amount_paid_paise,
           outstanding_balance_paise = EXCLUDED.outstanding_balance_paise,
           payment_mode = EXCLUDED.payment_mode,
           payment_status = EXCLUDED.payment_status,
           transaction_ref = EXCLUDED.transaction_ref,
           confirmed_received = EXCLUDED.confirmed_received,
           payment_at = EXCLUDED.payment_at,
           recorded_by_account_id = EXCLUDED.recorded_by_account_id,
           recorded_by_name = EXCLUDED.recorded_by_name,
           recorded_by_role = EXCLUDED.recorded_by_role,
           refunded_paise = EXCLUDED.refunded_paise,
           idempotency_key = EXCLUDED.idempotency_key,
           created_at = EXCLUDED.created_at,
           updated_at = EXCLUDED.updated_at
         WHERE (
           public.payments.receipt_number,
           public.payments.appointment_id,
           public.payments.patient_name,
           public.payments.appointment_date,
           public.payments.treatment_description,
           public.payments.total_bill_paise,
           public.payments.amount_paid_paise,
           public.payments.outstanding_balance_paise,
           public.payments.payment_mode,
           public.payments.payment_status,
           public.payments.transaction_ref,
           public.payments.confirmed_received,
           public.payments.payment_at,
           public.payments.recorded_by_account_id,
           public.payments.recorded_by_name,
           public.payments.recorded_by_role,
           public.payments.refunded_paise,
           public.payments.idempotency_key,
           public.payments.created_at,
           public.payments.updated_at
         ) IS DISTINCT FROM (
           EXCLUDED.receipt_number,
           EXCLUDED.appointment_id,
           EXCLUDED.patient_name,
           EXCLUDED.appointment_date,
           EXCLUDED.treatment_description,
           EXCLUDED.total_bill_paise,
           EXCLUDED.amount_paid_paise,
           EXCLUDED.outstanding_balance_paise,
           EXCLUDED.payment_mode,
           EXCLUDED.payment_status,
           EXCLUDED.transaction_ref,
           EXCLUDED.confirmed_received,
           EXCLUDED.payment_at,
           EXCLUDED.recorded_by_account_id,
           EXCLUDED.recorded_by_name,
           EXCLUDED.recorded_by_role,
           EXCLUDED.refunded_paise,
           EXCLUDED.idempotency_key,
           EXCLUDED.created_at,
           EXCLUDED.updated_at
         )`,
        values,
      );
      return;
    }

    case 'payment_audit_log': {
      const rows = batch as NormalizedPaymentAuditRow[];
      const values: unknown[] = [];
      for (const r of rows) {
        values.push(
          r.id,
          r.payment_id,
          r.action,
          r.actor_account_id,
          r.actor_username,
          r.actor_role,
          r.details_json,
          r.created_at,
        );
      }
      await executePgQuery(
        client,
        `INSERT INTO public.payment_audit_log (
           id, payment_id, action, actor_account_id, actor_username,
           actor_role, details_json, created_at
         ) VALUES ${buildValuesPlaceholders(rows.length, 8)}
         ON CONFLICT (id) DO NOTHING`,
        values,
      );
      return;
    }

    case 'appointment_audit_log': {
      const rows = batch as NormalizedAppointmentAuditRow[];
      const values = rows.flatMap((r) => [r.id, r.appointment_id, r.action, r.previous_status, r.next_status, r.actor_id, r.actor_name, r.actor_role, r.created_at]);
      await executePgQuery(client, `INSERT INTO public.appointment_audit_log (id, appointment_id, action, previous_status, next_status, actor_id, actor_name, actor_role, created_at) VALUES ${buildValuesPlaceholders(rows.length, 9)} ON CONFLICT (id) DO NOTHING`, values);
      return;
    }

    case 'clinical_record_audit_log': {
      const rows = batch as NormalizedClinicalRecordAuditRow[];
      const values = rows.flatMap((r) => [r.id, r.clinical_record_id, r.appointment_id, r.previous_snapshot_json, r.new_snapshot_json, r.actor_account_id, r.actor_name, r.created_at]);
      await executePgQuery(client, `INSERT INTO public.clinical_record_audit_log (id, clinical_record_id, appointment_id, previous_snapshot_json, new_snapshot_json, actor_account_id, actor_name, created_at) VALUES ${buildValuesPlaceholders(rows.length, 8)} ON CONFLICT (id) DO NOTHING`, values);
      return;
    }

    case 'portal_account_audit_log': {
      const rows = batch as NormalizedPortalAccountAuditRow[];
      const values = rows.flatMap((r) => [r.id, r.actor_account_id, r.actor_name, r.target_account_id, r.action, r.created_at]);
      await executePgQuery(client, `INSERT INTO public.portal_account_audit_log (id, actor_account_id, actor_name, target_account_id, action, created_at) VALUES ${buildValuesPlaceholders(rows.length, 6)} ON CONFLICT (id) DO NOTHING`, values);
      return;
    }
  }
}

export async function runSqliteToPostgresMigration(
  options: RunMigrationOptions,
): Promise<MigrationExecutionSummary> {
  const startedAtMs = Date.now();
  const batchSize = Math.max(1, Math.min(2000, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE)));
  const includeExpiredSessions = options.includeExpiredSessions ?? false;

  let priorCheckpoint: MigrationCheckpoint | null = null;
  let resumedFromCheckpoint = false;
  if (options.resumeFromCheckpointPath) {
    priorCheckpoint = readCheckpoint(options.resumeFromCheckpointPath);
    resumedFromCheckpoint = true;
  }

  const snapshotNowMs = priorCheckpoint?.snapshotNowMs ?? options.snapshotNowMs ?? Date.now();
  const validated = validateAndExtractSqliteSource(options.sqlitePath, {
    snapshotNowMs,
    includeExpiredSessions: priorCheckpoint?.includeExpiredSessions ?? includeExpiredSessions,
  });

  if (options.rejectLogPath && validated.report.rejects.length > 0) {
    writeRedactedRejectLog(options.rejectLogPath, validated.report.rejects);
  }

  if (!validated.report.ok) {
    const missingDesc =
      validated.report.missingTables.length > 0
        ? `Missing tables: ${validated.report.missingTables.join(', ')}. `
        : '';
    throw new MigrationValidationFailureError(
      sanitizeLogMessage(
        `${missingDesc}SQLite source validation failed with ${validated.report.rejects.length} rejected record(s).`,
      ),
      validated.report.rejects.length,
      options.rejectLogPath,
    );
  }

  const pgConfig = options.pgConfig ?? parseMigrationPgConfig(options.env ?? process.env);

  if (options.mode === 'execute' && validated.report.snapshot.walBytes > 0 && !options.allowNonEmptyWal) {
    throw new Error(
      `Refusing --execute migration against SQLite file with non-empty -wal (${validated.report.snapshot.walBytes} bytes). Stop writers and run PRAGMA wal_checkpoint(TRUNCATE) first (or pass --allow-non-empty-wal intentionally).`,
    );
  }

  if (
    priorCheckpoint &&
    priorCheckpoint.sourceSha256 !== validated.report.snapshot.sha256
  ) {
    throw new Error(
      'Cannot resume migration checkpoint: SQLite source file SHA-256 changed since checkpoint creation.',
    );
  }

  if (
    priorCheckpoint &&
    priorCheckpoint.walSha256 !== undefined &&
    (priorCheckpoint.walSha256 ?? null) !== (validated.report.snapshot.walSha256 ?? null)
  ) {
    throw new Error(
      'Cannot resume migration checkpoint: SQLite -wal file SHA-256 changed since checkpoint creation.',
    );
  }

  const managed = createManagedPgPool(pgConfig, {
    PoolConstructor: options.PoolConstructor,
  });

  try {
    let targetInfo!: TargetDatabaseIdentity;
    let schemaVerification!: SchemaVerificationResult;
    let targetConflicts: string[] = [];

    const client = await managed.pool.connect();
    try {
      const inspected = await inspectTargetDatabase(client, pgConfig.sanitizedTarget);
      targetInfo = inspected.identity;
      schemaVerification = inspected.schemaVerification;
      targetConflicts = await detectTargetConflictsBeforeWrite(client, validated.dataset, {
        forceOverwriteConfig: options.forceOverwriteConfig,
      });
    } finally {
      client.release();
    }

    if (targetConflicts.length > 0) {
      throw new Error(
        `Target PostgreSQL uniqueness conflict pre-check failed: ${sanitizeLogMessage(
          targetConflicts.join('; '),
        )}`,
      );
    }

    if (
      priorCheckpoint &&
      priorCheckpoint.targetIdentity !== targetInfo.sanitizedTarget
    ) {
      throw new Error(
        'Cannot resume migration checkpoint: target database identity does not match checkpoint.',
      );
    }

    const migratedCounts = createEmptyTableCountMap();

    if (options.mode === 'dry-run' || options.mode === 'validate-only') {
      const shouldReconcile =
        options.mode === 'validate-only'
          ? options.runReconciliation !== false
          : options.runReconciliation === true;
      const reconciliation = shouldReconcile
        ? await reconcileSqliteWithPostgres({
            sqlitePath: options.sqlitePath,
            pgPool: managed.pool,
            snapshotNowMs,
            includeExpiredSessions,
          })
        : undefined;

      return {
        mode: options.mode,
        runId: priorCheckpoint?.runId ?? crypto.randomUUID(),
        snapshot: validated.report.snapshot,
        target: targetInfo,
        schemaVerification,
        validation: validated.report,
        migratedCounts,
        skippedExpiredSessionCounts: validated.report.excludedExpiredSessions,
        batchesCommitted: 0,
        resumedFromCheckpoint,
        durationMs: Date.now() - startedAtMs,
        checkpointPath: options.checkpointPath ?? options.resumeFromCheckpointPath,
        rejectLogPath: options.rejectLogPath,
        reconciliation,
      };
    }

    // EXECUTE MODE
    const runId = priorCheckpoint?.runId ?? crypto.randomUUID();
    const completedSet = new Set<MigrationTableName>(priorCheckpoint?.completedTables ?? []);
    const checkpoint: MigrationCheckpoint = priorCheckpoint
      ? {
          ...priorCheckpoint,
          updatedAt: new Date().toISOString(),
        }
      : {
          version: 1,
          runId,
          sourceSha256: validated.report.snapshot.sha256,
          walSha256: validated.report.snapshot.walSha256 ?? null,
          targetIdentity: targetInfo.sanitizedTarget,
          snapshotNowMs,
          includeExpiredSessions,
          completedTables: [],
          currentTable: null,
          lastCommittedRowIndex: 0,
          rowsProcessedByTable: createEmptyTableCountMap(),
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };

    const checkpointPath = options.checkpointPath ?? options.resumeFromCheckpointPath;
    let batchesCommitted = 0;

    for (const table of MIGRATION_TABLE_ORDER) {
      if (completedSet.has(table)) {
        migratedCounts[table] = checkpoint.rowsProcessedByTable[table] ?? 0;
        continue;
      }

      const rows = validated.dataset[table] as unknown[];
      let startIndex =
        priorCheckpoint?.currentTable === table ? priorCheckpoint.lastCommittedRowIndex : 0;
      let batchIndex = Math.floor(startIndex / batchSize);

      while (startIndex < rows.length) {
        const endIndex = Math.min(startIndex + batchSize, rows.length);
        const slice = rows.slice(startIndex, endIndex);

        if (options.onBeforeBatchCommit) {
          await options.onBeforeBatchCommit(table, batchIndex, slice.length);
        }

        await withPgTransaction(managed.pool, async (txClient) => {
          await txClient.query("SET LOCAL statement_timeout = '30000ms'");
          await upsertBatchForTable(txClient, table, slice);
        });

        if (options.onAfterBatchCommit) {
          await options.onAfterBatchCommit(table, batchIndex, slice.length);
        }

        batchesCommitted += 1;
        checkpoint.currentTable = table;
        checkpoint.lastCommittedRowIndex = endIndex;
        checkpoint.rowsProcessedByTable[table] = endIndex;
        checkpoint.updatedAt = new Date().toISOString();
        migratedCounts[table] = endIndex;

        if (checkpointPath) {
          writeCheckpointAtomic(checkpointPath, checkpoint);
        }

        startIndex = endIndex;
        batchIndex += 1;
      }

      completedSet.add(table);
      checkpoint.completedTables = MIGRATION_TABLE_ORDER.filter((t) => completedSet.has(t));
      checkpoint.currentTable = null;
      checkpoint.lastCommittedRowIndex = 0;
      checkpoint.rowsProcessedByTable[table] = rows.length;
      checkpoint.updatedAt = new Date().toISOString();
      migratedCounts[table] = rows.length;

      if (checkpointPath) {
        writeCheckpointAtomic(checkpointPath, checkpoint);
      }
    }

    const reconciliation =
      options.runReconciliation !== false
        ? await reconcileSqliteWithPostgres({
            sqlitePath: options.sqlitePath,
            pgPool: managed.pool,
            snapshotNowMs,
            includeExpiredSessions,
          })
        : undefined;

    return {
      mode: options.mode,
      runId,
      snapshot: validated.report.snapshot,
      target: targetInfo,
      schemaVerification,
      validation: validated.report,
      migratedCounts,
      skippedExpiredSessionCounts: validated.report.excludedExpiredSessions,
      batchesCommitted,
      resumedFromCheckpoint,
      durationMs: Date.now() - startedAtMs,
      checkpointPath,
      rejectLogPath: options.rejectLogPath,
      reconciliation,
    };
  } finally {
    await closePgPool(managed.pool, 3000).catch(() => {});
  }
}
