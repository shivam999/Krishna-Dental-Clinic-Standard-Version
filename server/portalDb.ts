import crypto from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  buildConfiguredPortalAccountSeeds,
  defaultPortalPermissionsForRole,
  isPortalRoleEnvConfigured,
  MANAGED_ENV_PORTAL_ACCOUNT_IDS,
} from './db/portalSeedConfig.ts';
import { getSharedSqliteDb, verifyScryptPasscodeHash } from './bookingsDb.ts';

export type PortalRole = 'staff' | 'doctor' | 'admin';
export type PaymentMode = 'Cash' | 'UPI' | 'Card';
export type PaymentStatus = 'Paid' | 'Partially Paid' | 'Pending' | 'Refunded';
export type PaymentAuditAction = 'created' | 'corrected' | 'refunded';

export interface PortalPermissions {
  canRecordPayments: boolean;
  canEditPayments: boolean;
  canRefundPayments: boolean;
  canManageAppointments: boolean;
  canEditClinicalNotes: boolean;
}

export interface PortalAccountPublic {
  id: string;
  role: PortalRole;
  username: string;
  email?: string;
  displayName: string;
  permissions: PortalPermissions;
  mfaEnabled?: boolean;
}

export interface PortalAccountMfaState {
  accountId: string;
  role: PortalRole;
  username: string;
  displayName: string;
  mfaEnabled: boolean;
  totpSecretEnc: string | null;
  totpLastStep: number;
  recoveryHashes: string[];
  pendingSecretEnc: string | null;
}

interface RawPortalAccountRow {
  id: string;
  role: string;
  username: string;
  email: string | null;
  display_name: string;
  password_hash: string;
  permissions_json: string;
  active: number;
  totp_enabled?: number;
  totp_secret_enc?: string | null;
  totp_last_step?: number;
  mfa_recovery_hashes_json?: string;
  mfa_pending_secret_enc?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ClinicalRecord {
  id: string;
  appointmentId: string;
  patientName: string;
  patientPhone: string;
  chiefComplaint: string;
  clinicalNotes: string;
  treatmentPlan: string;
  followUpDate?: string;
  updatedByAccountId: string;
  updatedByName: string;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentRecord {
  id: string;
  receiptNumber: string;
  appointmentId: string;
  patientName: string;
  appointmentDate: string;
  treatmentDescription: string;
  totalBill: number;
  amountPaid: number;
  outstandingBalance: number;
  paymentMode: PaymentMode;
  paymentStatus: PaymentStatus;
  transactionRef: string;
  confirmedReceived: boolean;
  paymentAt: string;
  recordedByAccountId: string;
  recordedByName: string;
  recordedByRole: PortalRole;
  refundedAmount: number;
  createdAt: string;
  updatedAt: string;
}

export interface PaymentAuditEntry {
  id: string;
  paymentId: string;
  action: PaymentAuditAction;
  actorAccountId: string;
  actorUsername: string;
  actorRole: PortalRole;
  details: Record<string, unknown>;
  createdAt: string;
}

export interface CollectionSummary {
  totalCashCollected: number;
  totalUpiCollected: number;
  totalCardCollected: number;
  totalCollected: number;
  totalOutstandingBalance: number;
  totalRefunded: number;
  receiptCount: number;
}

export interface PatientSummary {
  patientPhone: string;
  patientName: string;
  patientAge?: string;
  patientGender?: string;
  patientCity?: string;
  patientState?: string;
  visitCount: number;
  latestVisitDate: string;
  totalBilled: number;
  totalPaid: number;
  outstandingBalance: number;
}

export class PaymentValidationError extends Error {
  readonly code: string;
  readonly existingReceiptNumber?: string;

  constructor(message: string, code = 'PAYMENT_VALIDATION_ERROR', existingReceiptNumber?: string) {
    super(message);
    this.name = 'PaymentValidationError';
    this.code = code;
    this.existingReceiptNumber = existingReceiptNumber;
  }
}

export class DuplicatePaymentError extends Error {
  readonly existingReceiptNumber: string;
  readonly existingPayment: PaymentRecord;

  constructor(existingPayment: PaymentRecord) {
    super(
      `Duplicate payment submission blocked. Receipt ${existingPayment.receiptNumber} already recorded this transaction.`,
    );
    this.name = 'DuplicatePaymentError';
    this.existingReceiptNumber = existingPayment.receiptNumber;
    this.existingPayment = existingPayment;
  }
}

function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function runInSqliteTxOrSavepoint<T>(db: DatabaseSync, savepoint: string, fn: () => T): T {
  const alreadyInTx = db.isTransaction;
  db.exec(alreadyInTx ? `SAVEPOINT ${savepoint};` : 'BEGIN IMMEDIATE;');
  try {
    const result = fn();
    db.exec(alreadyInTx ? `RELEASE SAVEPOINT ${savepoint};` : 'COMMIT;');
    return result;
  } catch (err) {
    try {
      db.exec(
        alreadyInTx
          ? `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`
          : 'ROLLBACK;',
      );
    } catch {
      // Ignore secondary rollback errors
    }
    throw err;
  }
}

export function initPortalTables(db: DatabaseSync = getSharedSqliteDb()): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS portal_accounts (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('staff', 'doctor', 'admin')),
      username TEXT NOT NULL,
      email TEXT,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_username_lower
      ON portal_accounts (LOWER(username));

    CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_email_lower
      ON portal_accounts (LOWER(email))
      WHERE email IS NOT NULL AND email <> '';

    CREATE TABLE IF NOT EXISTS portal_sessions (
      session_id_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES portal_accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('staff', 'doctor', 'admin')),
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_portal_sessions_expires_at
      ON portal_sessions (expires_at);

    CREATE TABLE IF NOT EXISTS clinical_records (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE RESTRICT,
      patient_name TEXT NOT NULL,
      patient_phone TEXT NOT NULL,
      chief_complaint TEXT NOT NULL DEFAULT '',
      clinical_notes TEXT NOT NULL DEFAULT '',
      treatment_plan TEXT NOT NULL DEFAULT '',
      follow_up_date TEXT,
      updated_by_account_id TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(appointment_id)
    );

    CREATE TABLE IF NOT EXISTS payments (
      id TEXT PRIMARY KEY,
      receipt_number TEXT UNIQUE NOT NULL,
      appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE RESTRICT,
      patient_name TEXT NOT NULL,
      appointment_date TEXT NOT NULL,
      treatment_description TEXT NOT NULL,
      total_bill_paise INTEGER NOT NULL CHECK (total_bill_paise > 0),
      amount_paid_paise INTEGER NOT NULL CHECK (amount_paid_paise >= 0),
      outstanding_balance_paise INTEGER NOT NULL CHECK (outstanding_balance_paise >= 0),
      payment_mode TEXT NOT NULL CHECK (payment_mode IN ('Cash', 'UPI', 'Card')),
      payment_status TEXT NOT NULL CHECK (payment_status IN ('Paid', 'Partially Paid', 'Pending', 'Refunded')),
      transaction_ref TEXT NOT NULL DEFAULT '',
      confirmed_received INTEGER NOT NULL DEFAULT 0,
      payment_at TEXT NOT NULL,
      recorded_by_account_id TEXT NOT NULL,
      recorded_by_name TEXT NOT NULL,
      recorded_by_role TEXT NOT NULL CHECK (recorded_by_role IN ('staff', 'doctor')),
      refunded_paise INTEGER NOT NULL DEFAULT 0 CHECK (refunded_paise >= 0),
      idempotency_key TEXT UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_payments_appointment_id
      ON payments (appointment_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_payments_payment_at
      ON payments (payment_at DESC);

    CREATE INDEX IF NOT EXISTS idx_payments_mode_status
      ON payments (payment_mode, payment_status);

    CREATE TABLE IF NOT EXISTS payment_audit_log (
      id TEXT PRIMARY KEY,
      payment_id TEXT NOT NULL REFERENCES payments(id) ON DELETE RESTRICT,
      action TEXT NOT NULL CHECK (action IN ('created', 'corrected', 'refunded')),
      actor_account_id TEXT NOT NULL,
      actor_username TEXT NOT NULL,
      actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'doctor')),
      details_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_payment_audit_payment_id
      ON payment_audit_log (payment_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS clinical_record_audit_log (
      id TEXT PRIMARY KEY,
      clinical_record_id TEXT NOT NULL,
      appointment_id TEXT NOT NULL,
      previous_snapshot_json TEXT,
      new_snapshot_json TEXT NOT NULL,
      actor_account_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_clinical_record_audit_appointment
      ON clinical_record_audit_log (appointment_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS appointment_audit_log (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('status_changed', 'cancelled')),
      previous_status TEXT NOT NULL CHECK (previous_status IN ('confirmed', 'completed', 'cancelled')),
      next_status TEXT NOT NULL CHECK (next_status IN ('confirmed', 'completed', 'cancelled')),
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_role TEXT NOT NULL CHECK (actor_role IN ('staff', 'doctor', 'legacy_desk', 'patient')),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_appointment_audit_appointment
      ON appointment_audit_log (appointment_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS portal_account_audit_log (
      id TEXT PRIMARY KEY,
      actor_account_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      target_account_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN (
        'created',
        'permissions_updated',
        'deactivated',
        'mfa_setup_started',
        'mfa_enabled',
        'mfa_disabled',
        'mfa_recovery_used',
        'mfa_reset',
        'mfa_failed'
      )),
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_portal_account_audit_created
      ON portal_account_audit_log (created_at DESC);

    CREATE TRIGGER IF NOT EXISTS clinical_record_audit_log_no_update
      BEFORE UPDATE ON clinical_record_audit_log BEGIN
        SELECT RAISE(ABORT, 'clinical_record_audit_log is append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS clinical_record_audit_log_no_delete
      BEFORE DELETE ON clinical_record_audit_log BEGIN
        SELECT RAISE(ABORT, 'clinical_record_audit_log is append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS appointment_audit_log_no_update
      BEFORE UPDATE ON appointment_audit_log BEGIN
        SELECT RAISE(ABORT, 'appointment_audit_log is append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS appointment_audit_log_no_delete
      BEFORE DELETE ON appointment_audit_log BEGIN
        SELECT RAISE(ABORT, 'appointment_audit_log is append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS portal_account_audit_log_no_update
      BEFORE UPDATE ON portal_account_audit_log BEGIN
        SELECT RAISE(ABORT, 'portal_account_audit_log is append-only');
      END;
    CREATE TRIGGER IF NOT EXISTS portal_account_audit_log_no_delete
      BEFORE DELETE ON portal_account_audit_log BEGIN
        SELECT RAISE(ABORT, 'portal_account_audit_log is append-only');
      END;

    CREATE TABLE IF NOT EXISTS clinic_schema_migrations (
      version TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);

  const refundPermissionMigration = '2026-12-30-staff-refunds-opt-in';
  const applied = db
    .prepare('SELECT version FROM clinic_schema_migrations WHERE version = ?')
    .get(refundPermissionMigration);
  if (!applied) {
    runInSqliteTxOrSavepoint(db, 'sp_staff_refund_permission_migration', () => {
      const staffRows = db
        .prepare("SELECT id, permissions_json FROM portal_accounts WHERE role = 'staff'")
        .all() as Array<{ id: string; permissions_json: string }>;
      const update = db.prepare('UPDATE portal_accounts SET permissions_json = ?, updated_at = ? WHERE id = ?');
      for (const row of staffRows) {
        let permissions: Record<string, unknown> = {};
        try {
          const parsed = JSON.parse(row.permissions_json) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            permissions = parsed as Record<string, unknown>;
          }
        } catch {
          // Replace malformed legacy data with safe defaults when account rows are mapped.
        }
        permissions.canRefundPayments = false;
        update.run(JSON.stringify(permissions), new Date().toISOString(), row.id);
      }
      db.prepare('INSERT INTO clinic_schema_migrations (version, applied_at) VALUES (?, ?)').run(
        refundPermissionMigration,
        new Date().toISOString(),
      );
    });
  }

  ensurePortalAdminRoleConstraints(db);
  ensurePortalMfaSchema(db);
  ensureClinicalRecordsFkRestrict(db);
}

function ensurePortalMfaSchema(db: DatabaseSync): void {
  const cols = db.prepare("PRAGMA table_info('portal_accounts')").all() as Array<{ name: string }>;
  const colNames = new Set(cols.map((c) => c.name));
  const additions: Array<[string, string]> = [
    ['totp_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['totp_secret_enc', 'TEXT'],
    ['totp_last_step', 'INTEGER NOT NULL DEFAULT -1'],
    ['mfa_recovery_hashes_json', "TEXT NOT NULL DEFAULT '[]'"],
    ['mfa_pending_secret_enc', 'TEXT'],
  ];
  for (const [col, def] of additions) {
    if (!colNames.has(col)) {
      db.exec(`ALTER TABLE portal_accounts ADD COLUMN ${col} ${def};`);
    }
  }

  const auditRow = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'portal_account_audit_log'")
    .get() as { sql?: string } | undefined;
  if (auditRow?.sql && !auditRow.sql.includes("'mfa_enabled'")) {
    if (db.isTransaction) {
      throw new Error('Cannot upgrade portal_account_audit_log inside an active SQLite transaction.');
    }
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(`
        DROP TRIGGER IF EXISTS portal_account_audit_log_no_update;
        DROP TRIGGER IF EXISTS portal_account_audit_log_no_delete;
        CREATE TABLE portal_account_audit_log_mfa (
          id TEXT PRIMARY KEY,
          actor_account_id TEXT NOT NULL,
          actor_name TEXT NOT NULL,
          target_account_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN (
            'created',
            'permissions_updated',
            'deactivated',
            'mfa_setup_started',
            'mfa_enabled',
            'mfa_disabled',
            'mfa_recovery_used',
            'mfa_reset',
            'mfa_failed'
          )),
          created_at TEXT NOT NULL
        );
        INSERT INTO portal_account_audit_log_mfa SELECT * FROM portal_account_audit_log;
        DROP TABLE portal_account_audit_log;
        ALTER TABLE portal_account_audit_log_mfa RENAME TO portal_account_audit_log;
        CREATE INDEX IF NOT EXISTS idx_portal_account_audit_created
          ON portal_account_audit_log (created_at DESC);
        CREATE TRIGGER IF NOT EXISTS portal_account_audit_log_no_update
          BEFORE UPDATE ON portal_account_audit_log BEGIN
            SELECT RAISE(ABORT, 'portal_account_audit_log is append-only');
          END;
        CREATE TRIGGER IF NOT EXISTS portal_account_audit_log_no_delete
          BEFORE DELETE ON portal_account_audit_log BEGIN
            SELECT RAISE(ABORT, 'portal_account_audit_log is append-only');
          END;
      `);
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback failure
      }
      throw err;
    }
  }
}

function ensurePortalAdminRoleConstraints(db: DatabaseSync): void {
  const schema = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('portal_accounts', 'portal_sessions')")
    .all() as Array<{ name: string; sql: string | null }>;
  if (schema.length === 2 && schema.every((table) => table.sql?.includes("'admin'"))) return;
  if (db.isTransaction) {
    throw new Error('Cannot upgrade portal role constraints inside an active SQLite transaction.');
  }

  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(`
        CREATE TABLE portal_accounts_phase3 (
          id TEXT PRIMARY KEY,
          role TEXT NOT NULL CHECK (role IN ('staff', 'doctor', 'admin')),
          username TEXT NOT NULL,
          email TEXT,
          display_name TEXT NOT NULL,
          password_hash TEXT NOT NULL,
          permissions_json TEXT NOT NULL DEFAULT '{}',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO portal_accounts_phase3 SELECT * FROM portal_accounts;
        DROP TABLE portal_accounts;
        ALTER TABLE portal_accounts_phase3 RENAME TO portal_accounts;

        CREATE TABLE portal_sessions_phase3 (
          session_id_hash TEXT PRIMARY KEY,
          account_id TEXT NOT NULL REFERENCES portal_accounts(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK (role IN ('staff', 'doctor', 'admin')),
          expires_at INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        INSERT INTO portal_sessions_phase3 SELECT * FROM portal_sessions;
        DROP TABLE portal_sessions;
        ALTER TABLE portal_sessions_phase3 RENAME TO portal_sessions;

        CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_username_lower
          ON portal_accounts (LOWER(username));
        CREATE UNIQUE INDEX IF NOT EXISTS idx_portal_accounts_email_lower
          ON portal_accounts (LOWER(email))
          WHERE email IS NOT NULL AND email <> '';
        CREATE INDEX IF NOT EXISTS idx_portal_sessions_expires_at ON portal_sessions (expires_at);
      `);
      const fkViolations = db.prepare("PRAGMA foreign_key_check('portal_sessions')").all();
      if (fkViolations.length > 0) {
        throw new Error(`SQLite portal role upgrade found ${fkViolations.length} session foreign-key issue(s).`);
      }
      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Keep the schema migration failure.
      }
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

function ensureClinicalRecordsFkRestrict(db: DatabaseSync): void {
  const fkRows = db
    .prepare("PRAGMA foreign_key_list('clinical_records')")
    .all() as Array<{ table?: string; from?: string; on_delete?: string }>;
  const apptFk = fkRows.find(
    (row) => row.table === 'appointments' && row.from === 'appointment_id',
  );
  if (!apptFk || String(apptFk.on_delete || '').toUpperCase() === 'RESTRICT') {
    return;
  }

  if (db.isTransaction) {
    throw new Error(
      'Cannot rebuild clinical_records foreign key inside an active SQLite transaction.',
    );
  }

  const orphanRow = db
    .prepare(
      `SELECT COUNT(*) AS cnt
       FROM clinical_records c
       LEFT JOIN appointments a ON a.id = c.appointment_id
       WHERE a.id IS NULL`,
    )
    .get() as { cnt?: number } | undefined;
  if ((orphanRow?.cnt ?? 0) > 0) {
    throw new Error(
      `Cannot enforce ON DELETE RESTRICT on SQLite clinical_records: found ${orphanRow?.cnt} orphaned row(s).`,
    );
  }

  // SQLite ignores PRAGMA foreign_keys changes inside active transactions.
  db.exec('PRAGMA foreign_keys = OFF;');
  try {
    db.exec('BEGIN IMMEDIATE;');
    try {
      db.exec(`
        DROP TABLE IF EXISTS clinical_records_phase0_rebuild;

        CREATE TABLE clinical_records_phase0_rebuild (
          id TEXT PRIMARY KEY,
          appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE RESTRICT,
          patient_name TEXT NOT NULL,
          patient_phone TEXT NOT NULL,
          chief_complaint TEXT NOT NULL DEFAULT '',
          clinical_notes TEXT NOT NULL DEFAULT '',
          treatment_plan TEXT NOT NULL DEFAULT '',
          follow_up_date TEXT,
          updated_by_account_id TEXT NOT NULL,
          updated_by_name TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(appointment_id)
        );

        INSERT INTO clinical_records_phase0_rebuild (
          id, appointment_id, patient_name, patient_phone, chief_complaint,
          clinical_notes, treatment_plan, follow_up_date, updated_by_account_id,
          updated_by_name, created_at, updated_at
        )
        SELECT
          id, appointment_id, patient_name, patient_phone, chief_complaint,
          clinical_notes, treatment_plan, follow_up_date, updated_by_account_id,
          updated_by_name, created_at, updated_at
        FROM clinical_records;

        DROP TABLE clinical_records;
        ALTER TABLE clinical_records_phase0_rebuild RENAME TO clinical_records;
      `);

      const fkViolations = db.prepare("PRAGMA foreign_key_check('clinical_records')").all();
      if (fkViolations.length > 0) {
        throw new Error(
          `SQLite foreign_key_check failed on rebuilt clinical_records (${fkViolations.length} issue(s)).`,
        );
      }

      db.exec('COMMIT;');
    } catch (err) {
      try {
        db.exec('ROLLBACK;');
      } catch {
        // Preserve root error across secondary rollback failure
      }
      throw err;
    }
  } finally {
    db.exec('PRAGMA foreign_keys = ON;');
  }
}

export function defaultPermissionsForRole(
  role: PortalRole,
  env: Record<string, string | undefined> = process.env,
): PortalPermissions {
  return defaultPortalPermissionsForRole(role, env);
}

function parsePermissions(
  role: PortalRole,
  rawJson: string,
  env: Record<string, string | undefined> = process.env,
): PortalPermissions {
  const defaults = defaultPermissionsForRole(role, env);
  try {
    const parsed = JSON.parse(rawJson) as Partial<PortalPermissions>;
    if (role === 'doctor') {
      // Doctor payment writes stay OFF unless explicitly assigned in account permissions OR DOCTOR_PAYMENT_WRITE_ENABLED=true
      const explicitWrite =
        typeof parsed.canRecordPayments === 'boolean'
          ? parsed.canRecordPayments
          : defaults.canRecordPayments;
      const explicitEdit =
        typeof parsed.canEditPayments === 'boolean'
          ? parsed.canEditPayments
          : defaults.canEditPayments;
      const explicitRefund =
        typeof parsed.canRefundPayments === 'boolean'
          ? parsed.canRefundPayments
          : defaults.canRefundPayments;
      return {
        canRecordPayments: explicitWrite,
        canEditPayments: explicitEdit,
        canRefundPayments: explicitRefund,
        canManageAppointments:
          typeof parsed.canManageAppointments === 'boolean'
            ? parsed.canManageAppointments
            : true,
        canEditClinicalNotes:
          typeof parsed.canEditClinicalNotes === 'boolean' ? parsed.canEditClinicalNotes : true,
      };
    }
    return {
      canRecordPayments:
        typeof parsed.canRecordPayments === 'boolean'
          ? parsed.canRecordPayments
          : defaults.canRecordPayments,
      canEditPayments:
        typeof parsed.canEditPayments === 'boolean'
          ? parsed.canEditPayments
          : defaults.canEditPayments,
      canRefundPayments:
        typeof parsed.canRefundPayments === 'boolean'
          ? parsed.canRefundPayments
          : defaults.canRefundPayments,
      canManageAppointments:
        typeof parsed.canManageAppointments === 'boolean'
          ? parsed.canManageAppointments
          : defaults.canManageAppointments,
      canEditClinicalNotes: false,
    };
  } catch {
    return defaults;
  }
}

function mapAccountRow(
  row: RawPortalAccountRow,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic {
  const role: PortalRole = row.role === 'doctor' || row.role === 'admin' ? row.role : 'staff';
  return {
    id: row.id,
    role,
    username: row.username,
    email: row.email || undefined,
    displayName: row.display_name,
    permissions: parsePermissions(role, row.permissions_json, env),
    mfaEnabled: Boolean(row.totp_enabled),
  };
}

function upsertEnvPortalAccount(
  role: PortalRole,
  id: string,
  username: string,
  password: string,
  email: string | undefined,
  displayName: string,
  permissions: PortalPermissions,
): void {
  const db = getSharedSqliteDb();
  const nowIso = new Date().toISOString();
  const passwordHash = hashPasswordScrypt(password);

  db.prepare(
    `INSERT INTO portal_accounts (
       id, role, username, email, display_name, password_hash, permissions_json, active, created_at, updated_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       role = excluded.role,
       username = excluded.username,
       email = excluded.email,
       display_name = excluded.display_name,
       password_hash = excluded.password_hash,
       permissions_json = excluded.permissions_json,
       active = 1,
       updated_at = excluded.updated_at`,
  ).run(
    id,
    role,
    username,
    email ?? null,
    displayName,
    passwordHash,
    JSON.stringify(permissions),
    nowIso,
    nowIso,
  );
}

export interface ConfiguredPortalAccountInput {
  id: string;
  role: PortalRole;
  username: string;
  password: string;
  email?: string;
  displayName: string;
  permissions: PortalPermissions;
}

export function upsertConfiguredPortalAccountsList(
  seeds: ConfiguredPortalAccountInput[],
  env: Record<string, string | undefined> = process.env,
): void {
  initPortalTables();
  const db = getSharedSqliteDb();
  runInSqliteTxOrSavepoint(db, 'sp_sync_portal_accounts', () => {
    for (const seed of seeds) {
      upsertEnvPortalAccount(
        seed.role,
        seed.id,
        seed.username,
        seed.password,
        seed.email,
        seed.displayName,
        seed.permissions ?? defaultPermissionsForRole(seed.role, env),
      );
    }

    const activeIds = new Set(seeds.map((seed) => seed.id));
    const nowIso = new Date().toISOString();
    for (const managedId of MANAGED_ENV_PORTAL_ACCOUNT_IDS) {
      if (activeIds.has(managedId)) {
        continue;
      }
      db.prepare('UPDATE portal_accounts SET active = 0, updated_at = ? WHERE id = ? AND active = 1').run(
        nowIso,
        managedId,
      );
      db.prepare('DELETE FROM portal_sessions WHERE account_id = ?').run(managedId);
    }
  });
}

export function syncConfiguredPortalAccounts(
  env: Record<string, string | undefined> = process.env,
): void {
  upsertConfiguredPortalAccountsList(buildConfiguredPortalAccountSeeds(env), env);
}

export function getPortalRoleSetupMode(
  role: PortalRole,
  isProduction: boolean,
  envConfiguredOverride?: boolean,
  env: Record<string, string | undefined> = process.env,
): 'configured' | 'unclaimed' | 'locked' {
  initPortalTables();
  if (typeof envConfiguredOverride === 'boolean') {
    if (envConfiguredOverride) {
      return 'configured';
    }
  } else if (isPortalRoleEnvConfigured(role, env)) {
    return 'configured';
  }
  if (isProduction) {
    return 'locked';
  }

  const db = getSharedSqliteDb();
  const row = db
    .prepare('SELECT id FROM portal_accounts WHERE role = ? AND active = 1 LIMIT 1')
    .get(role) as { id: string } | undefined;
  return row ? 'configured' : 'unclaimed';
}

export function claimLocalDevPortalAccount(
  input: {
    role: 'staff' | 'doctor';
    username: string;
    email?: string;
    displayName?: string;
    password: string;
  },
  env: Record<string, string | undefined> = process.env,
): { ok: true; account: PortalAccountPublic } | { ok: false; reason: 'ALREADY_CLAIMED' | 'CONFLICT' } {
  initPortalTables();
  const db = getSharedSqliteDb();

  const existingRole = db
    .prepare('SELECT id FROM portal_accounts WHERE role = ? AND active = 1 LIMIT 1')
    .get(input.role) as { id: string } | undefined;
  if (existingRole) {
    return { ok: false, reason: 'ALREADY_CLAIMED' };
  }

  const nowIso = new Date().toISOString();
  const id = `acct-dev-${input.role}`;
  const defaultDisplay =
    input.role === 'doctor' ? 'Dr. Saravan Kumar Vemula, BDS' : 'Clinic Front Desk Staff';

  try {
    db.prepare(
      `INSERT INTO portal_accounts (
         id, role, username, email, display_name, password_hash, permissions_json, active, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    ).run(
      id,
      input.role,
      input.username,
      input.email ?? null,
      input.displayName || defaultDisplay,
      hashPasswordScrypt(input.password),
      JSON.stringify(defaultPermissionsForRole(input.role, env)),
      nowIso,
      nowIso,
    );
  } catch {
    return { ok: false, reason: 'CONFLICT' };
  }

  const created = db
    .prepare('SELECT * FROM portal_accounts WHERE id = ?')
    .get(id) as unknown as RawPortalAccountRow;
  return { ok: true, account: mapAccountRow(created, env) };
}

export function authenticatePortalAccount(
  expectedRole: PortalRole,
  identifier: string,
  password: string,
  env: Record<string, string | undefined> = process.env,
):
  | { ok: true; account: PortalAccountPublic }
  | { ok: false; reason: 'INVALID_CREDENTIALS' | 'WRONG_PORTAL'; actualRole?: PortalRole } {
  initPortalTables();
  const db = getSharedSqliteDb();
  const cleanId = identifier.trim().toLowerCase();
  if (!cleanId || !password) {
    return { ok: false, reason: 'INVALID_CREDENTIALS' };
  }

  const row = db
    .prepare(
      `SELECT * FROM portal_accounts
       WHERE active = 1
         AND (LOWER(username) = ? OR (email IS NOT NULL AND LOWER(email) = ?))
       LIMIT 1`,
    )
    .get(cleanId, cleanId) as RawPortalAccountRow | undefined;

  if (!row || !verifyScryptPasscodeHash(password, row.password_hash)) {
    return { ok: false, reason: 'INVALID_CREDENTIALS' };
  }

  const mapped = mapAccountRow(row, env);
  if (mapped.role !== expectedRole) {
    return { ok: false, reason: 'WRONG_PORTAL', actualRole: mapped.role };
  }

  return { ok: true, account: mapped };
}

export function createPortalSessionRecord(
  sessionIdHash: string,
  accountId: string,
  role: PortalRole,
  expiresAt: number,
): void {
  initPortalTables();
  const db = getSharedSqliteDb();
  db.prepare(
    `INSERT OR REPLACE INTO portal_sessions (session_id_hash, account_id, role, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(sessionIdHash, accountId, role, expiresAt, new Date().toISOString());
}

export function resolveActivePortalSession(
  sessionIdHash: string,
  nowMs = Date.now(),
  env: Record<string, string | undefined> = process.env,
): { account: PortalAccountPublic; role: PortalRole } | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const sessionRow = db
    .prepare('SELECT account_id, role, expires_at FROM portal_sessions WHERE session_id_hash = ?')
    .get(sessionIdHash) as { account_id: string; role: string; expires_at: number } | undefined;

  if (!sessionRow) return null;

  if (typeof sessionRow.expires_at !== 'number' || sessionRow.expires_at <= nowMs) {
    db.prepare('DELETE FROM portal_sessions WHERE session_id_hash = ?').run(sessionIdHash);
    return null;
  }

  const accountRow = db
    .prepare('SELECT * FROM portal_accounts WHERE id = ? AND active = 1')
    .get(sessionRow.account_id) as RawPortalAccountRow | undefined;

  if (!accountRow) {
    db.prepare('DELETE FROM portal_sessions WHERE session_id_hash = ?').run(sessionIdHash);
    return null;
  }

  const account = mapAccountRow(accountRow, env);
  return { account, role: account.role };
}

export function revokePortalSessionRecord(sessionIdHash: string): boolean {
  initPortalTables();
  const db = getSharedSqliteDb();
  const result = db
    .prepare('DELETE FROM portal_sessions WHERE session_id_hash = ?')
    .run(sessionIdHash);
  return Number(result.changes || 0) > 0;
}

export function getPortalAccountById(
  accountId: string,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const row = db
    .prepare('SELECT * FROM portal_accounts WHERE id = ? AND active = 1')
    .get(accountId) as RawPortalAccountRow | undefined;
  return row ? mapAccountRow(row, env) : null;
}

/** Used in tests or admin tooling to assign explicit permissions on an existing account. */
export function updatePortalAccountPermissions(
  accountId: string,
  permissions: Partial<PortalPermissions>,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const row = db
    .prepare('SELECT * FROM portal_accounts WHERE id = ? AND active = 1')
    .get(accountId) as RawPortalAccountRow | undefined;
  if (!row) return null;
  const role: PortalRole = row.role === 'doctor' || row.role === 'admin' ? row.role : 'staff';
  const merged = {
    ...parsePermissions(role, row.permissions_json, env),
    ...permissions,
  };
  if (role === 'staff') {
    merged.canEditClinicalNotes = false;
  }
  db.prepare('UPDATE portal_accounts SET permissions_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(merged),
    new Date().toISOString(),
    accountId,
  );
  return getPortalAccountById(accountId, env);
}

export function listPortalAccounts(env: Record<string, string | undefined> = process.env): PortalAccountPublic[] {
  initPortalTables();
  const rows = getSharedSqliteDb()
    .prepare('SELECT * FROM portal_accounts WHERE active = 1 ORDER BY role, username COLLATE NOCASE')
    .all() as unknown as RawPortalAccountRow[];
  return rows.map((row) => mapAccountRow(row, env));
}

export function createManagedPortalAccount(input: {
  role: 'staff' | 'doctor';
  username: string;
  email?: string;
  displayName: string;
  password: string;
  permissions: PortalPermissions;
}, env: Record<string, string | undefined> = process.env): PortalAccountPublic {
  initPortalTables();
  const now = new Date().toISOString();
  const rowId = `acct-${crypto.randomBytes(10).toString('hex')}`;
  const db = getSharedSqliteDb();
  db.prepare(
    `INSERT INTO portal_accounts (
      id, role, username, email, display_name, password_hash, permissions_json,
      active, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
  ).run(
    rowId,
    input.role,
    input.username,
    input.email || null,
    input.displayName,
    hashPasswordScrypt(input.password),
    JSON.stringify(input.permissions),
    now,
    now,
  );
  const created = db.prepare('SELECT * FROM portal_accounts WHERE id = ?').get(rowId) as unknown as RawPortalAccountRow;
  return mapAccountRow(created, env);
}

export function setPortalAccountActive(
  accountId: string,
  active: boolean,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const existing = db.prepare('SELECT id FROM portal_accounts WHERE id = ?').get(accountId) as { id: string } | undefined;
  if (!existing) return null;
  runInSqliteTxOrSavepoint(db, 'sp_set_portal_account_active', () => {
    db.prepare('UPDATE portal_accounts SET active = ?, updated_at = ? WHERE id = ?').run(
      active ? 1 : 0,
      new Date().toISOString(),
      accountId,
    );
    if (!active) db.prepare('DELETE FROM portal_sessions WHERE account_id = ?').run(accountId);
  });
  if (!active) return null;
  return getPortalAccountById(accountId, env);
}

// --- Clinical Consultation Records (Doctor-Authorized) ---

interface RawClinicalRecordRow {
  id: string;
  appointment_id: string;
  patient_name: string;
  patient_phone: string;
  chief_complaint: string;
  clinical_notes: string;
  treatment_plan: string;
  follow_up_date: string | null;
  updated_by_account_id: string;
  updated_by_name: string;
  created_at: string;
  updated_at: string;
}

function mapClinicalRow(row: RawClinicalRecordRow): ClinicalRecord {
  return {
    id: row.id,
    appointmentId: row.appointment_id,
    patientName: row.patient_name,
    patientPhone: row.patient_phone,
    chiefComplaint: row.chief_complaint,
    clinicalNotes: row.clinical_notes,
    treatmentPlan: row.treatment_plan,
    followUpDate: row.follow_up_date || undefined,
    updatedByAccountId: row.updated_by_account_id,
    updatedByName: row.updated_by_name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listClinicalRecordsForDate(dateIso?: string): ClinicalRecord[] {
  initPortalTables();
  const db = getSharedSqliteDb();
  const rows = dateIso
    ? (db
        .prepare(
          `SELECT cr.* FROM clinical_records cr
           JOIN appointments a ON a.id = cr.appointment_id
           WHERE a.visit_date = ?
           ORDER BY cr.updated_at DESC`,
        )
        .all(dateIso) as unknown as RawClinicalRecordRow[])
    : (db
        .prepare('SELECT * FROM clinical_records ORDER BY updated_at DESC LIMIT 200')
        .all() as unknown as RawClinicalRecordRow[]);
  return rows.map(mapClinicalRow);
}

export function getClinicalRecordByAppointmentId(appointmentId: string): ClinicalRecord | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const row = db
    .prepare('SELECT * FROM clinical_records WHERE appointment_id = ?')
    .get(appointmentId) as RawClinicalRecordRow | undefined;
  return row ? mapClinicalRow(row) : null;
}

export function upsertClinicalRecord(input: {
  appointmentId: string;
  chiefComplaint: string;
  clinicalNotes: string;
  treatmentPlan: string;
  followUpDate?: string;
  actor: PortalAccountPublic;
}): ClinicalRecord | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const appt = db
    .prepare('SELECT id, patient_name, patient_phone FROM appointments WHERE id = ?')
    .get(input.appointmentId) as
    | { id: string; patient_name: string; patient_phone: string }
    | undefined;
  if (!appt) return null;

  const existing = db
    .prepare('SELECT * FROM clinical_records WHERE appointment_id = ?')
    .get(appt.id) as RawClinicalRecordRow | undefined;
  const nowIso = new Date().toISOString();
  const id = `clin-${crypto.randomBytes(8).toString('hex')}`;
  runInSqliteTxOrSavepoint(db, 'sp_clinical_revision', () => {
    db.prepare(
      `INSERT INTO clinical_records (
         id, appointment_id, patient_name, patient_phone, chief_complaint,
         clinical_notes, treatment_plan, follow_up_date, updated_by_account_id,
         updated_by_name, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(appointment_id) DO UPDATE SET
         patient_name = excluded.patient_name,
         patient_phone = excluded.patient_phone,
         chief_complaint = excluded.chief_complaint,
         clinical_notes = excluded.clinical_notes,
         treatment_plan = excluded.treatment_plan,
         follow_up_date = excluded.follow_up_date,
         updated_by_account_id = excluded.updated_by_account_id,
         updated_by_name = excluded.updated_by_name,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      appt.id,
      appt.patient_name,
      appt.patient_phone,
      input.chiefComplaint,
      input.clinicalNotes,
      input.treatmentPlan,
      input.followUpDate || null,
      input.actor.id,
      input.actor.displayName,
      nowIso,
      nowIso,
    );

    const saved = db
      .prepare('SELECT * FROM clinical_records WHERE appointment_id = ?')
      .get(appt.id) as unknown as RawClinicalRecordRow;
    db.prepare(
      `INSERT INTO clinical_record_audit_log (
         id, clinical_record_id, appointment_id, previous_snapshot_json,
         new_snapshot_json, actor_account_id, actor_name, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      `cra-${crypto.randomBytes(8).toString('hex')}`,
      saved.id,
      appt.id,
      existing ? JSON.stringify(clinicalAuditSnapshot(existing)) : null,
      JSON.stringify(clinicalAuditSnapshot(saved)),
      input.actor.id,
      input.actor.displayName,
      nowIso,
    );
  });

  const saved = db
    .prepare('SELECT * FROM clinical_records WHERE appointment_id = ?')
    .get(appt.id) as unknown as RawClinicalRecordRow;
  return mapClinicalRow(saved);
}

function clinicalAuditSnapshot(record: RawClinicalRecordRow): Record<string, unknown> {
  return {
    chiefComplaint: record.chief_complaint,
    clinicalNotes: record.clinical_notes,
    treatmentPlan: record.treatment_plan,
    followUpDate: record.follow_up_date,
    updatedByAccountId: record.updated_by_account_id,
    updatedByName: record.updated_by_name,
  };
}

export function appendAppointmentAudit(input: {
  appointmentId: string;
  action: 'status_changed' | 'cancelled';
  previousStatus: 'confirmed' | 'completed' | 'cancelled';
  nextStatus: 'confirmed' | 'completed' | 'cancelled';
  actorId: string;
  actorName: string;
  actorRole: 'staff' | 'doctor' | 'legacy_desk' | 'patient';
}): void {
  initPortalTables();
  getSharedSqliteDb()
    .prepare(
      `INSERT INTO appointment_audit_log (
        id, appointment_id, action, previous_status, next_status,
        actor_id, actor_name, actor_role, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `apa-${crypto.randomBytes(8).toString('hex')}`,
      input.appointmentId,
      input.action,
      input.previousStatus,
      input.nextStatus,
      input.actorId,
      input.actorName,
      input.actorRole,
      new Date().toISOString(),
    );
}

export function listAppointmentAudit(): Array<{
  id: string;
  appointmentId: string;
  action: 'status_changed' | 'cancelled';
  previousStatus: 'confirmed' | 'completed' | 'cancelled';
  nextStatus: 'confirmed' | 'completed' | 'cancelled';
  actorId: string;
  actorName: string;
  actorRole: 'staff' | 'doctor' | 'legacy_desk' | 'patient';
  createdAt: string;
}> {
  initPortalTables();
  const rows = getSharedSqliteDb()
    .prepare('SELECT * FROM appointment_audit_log ORDER BY created_at DESC LIMIT 200')
    .all() as Array<{
    id: string;
    appointment_id: string;
    action: string;
    previous_status: string;
    next_status: string;
    actor_id: string;
    actor_name: string;
    actor_role: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    appointmentId: row.appointment_id,
    action: row.action === 'cancelled' ? 'cancelled' : 'status_changed',
    previousStatus: row.previous_status as 'confirmed' | 'completed' | 'cancelled',
    nextStatus: row.next_status as 'confirmed' | 'completed' | 'cancelled',
    actorId: row.actor_id,
    actorName: row.actor_name,
    actorRole: row.actor_role as 'staff' | 'doctor' | 'legacy_desk' | 'patient',
    createdAt: row.created_at,
  }));
}

export function appendPortalAccountAudit(input: {
  actorAccountId: string;
  actorName: string;
  targetAccountId: string;
  action:
    | 'created'
    | 'permissions_updated'
    | 'deactivated'
    | 'mfa_setup_started'
    | 'mfa_enabled'
    | 'mfa_disabled'
    | 'mfa_recovery_used'
    | 'mfa_reset'
    | 'mfa_failed';
}): void {
  initPortalTables();
  getSharedSqliteDb()
    .prepare(
      `INSERT INTO portal_account_audit_log (
         id, actor_account_id, actor_name, target_account_id, action, created_at
       ) VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `paa-${crypto.randomBytes(8).toString('hex')}`,
      input.actorAccountId,
      input.actorName,
      input.targetAccountId,
      input.action,
      new Date().toISOString(),
    );
}

export function listPortalAccountAudit(): Array<{
  id: string;
  actorAccountId: string;
  actorName: string;
  targetAccountId: string;
  action: 'created' | 'permissions_updated' | 'deactivated';
  createdAt: string;
}> {
  initPortalTables();
  const rows = getSharedSqliteDb()
    .prepare('SELECT * FROM portal_account_audit_log ORDER BY created_at DESC LIMIT 100')
    .all() as Array<{
    id: string;
    actor_account_id: string;
    actor_name: string;
    target_account_id: string;
    action: string;
    created_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    actorAccountId: row.actor_account_id,
    actorName: row.actor_name,
    targetAccountId: row.target_account_id,
    action: row.action as 'created' | 'permissions_updated' | 'deactivated',
    createdAt: row.created_at,
  }));
}

// --- Payment Management & Audit Engine ---

interface RawPaymentRow {
  id: string;
  receipt_number: string;
  appointment_id: string;
  patient_name: string;
  appointment_date: string;
  treatment_description: string;
  total_bill_paise: number;
  amount_paid_paise: number;
  outstanding_balance_paise: number;
  payment_mode: string;
  payment_status: string;
  transaction_ref: string;
  confirmed_received: number;
  payment_at: string;
  recorded_by_account_id: string;
  recorded_by_name: string;
  recorded_by_role: string;
  refunded_paise: number;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

interface RawPaymentAuditRow {
  id: string;
  payment_id: string;
  action: string;
  actor_account_id: string;
  actor_username: string;
  actor_role: string;
  details_json: string;
  created_at: string;
}

function paiseToInr(paise: number): number {
  return Number((paise / 100).toFixed(2));
}

export function inrToPaise(inr: unknown): number | null {
  if (typeof inr !== 'number' || !Number.isFinite(inr)) return null;
  const rounded = Math.round(inr * 100);
  if (rounded < 0 || rounded > 1_000_000_000) return null; // max ₹1,00,00,000
  return rounded;
}

function mapPaymentRow(row: RawPaymentRow): PaymentRecord {
  const mode: PaymentMode =
    row.payment_mode === 'UPI' || row.payment_mode === 'Card' ? row.payment_mode : 'Cash';
  const status: PaymentStatus =
    row.payment_status === 'Partially Paid' ||
    row.payment_status === 'Pending' ||
    row.payment_status === 'Refunded'
      ? row.payment_status
      : 'Paid';
  const recordedByRole: PortalRole = row.recorded_by_role === 'doctor' ? 'doctor' : 'staff';
  return {
    id: row.id,
    receiptNumber: row.receipt_number,
    appointmentId: row.appointment_id,
    patientName: row.patient_name,
    appointmentDate: row.appointment_date,
    treatmentDescription: row.treatment_description,
    totalBill: paiseToInr(row.total_bill_paise),
    amountPaid: paiseToInr(row.amount_paid_paise),
    outstandingBalance: paiseToInr(row.outstanding_balance_paise),
    paymentMode: mode,
    paymentStatus: status,
    transactionRef: row.transaction_ref || '',
    confirmedReceived: Boolean(row.confirmed_received),
    paymentAt: row.payment_at,
    recordedByAccountId: row.recorded_by_account_id,
    recordedByName: row.recorded_by_name,
    recordedByRole,
    refundedAmount: paiseToInr(row.refunded_paise),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapAuditRow(row: RawPaymentAuditRow): PaymentAuditEntry {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(row.details_json) as Record<string, unknown>;
  } catch {
    details = {};
  }
  return {
    id: row.id,
    paymentId: row.payment_id,
    action:
      row.action === 'corrected' || row.action === 'refunded' ? row.action : 'created',
    actorAccountId: row.actor_account_id,
    actorUsername: row.actor_username,
    actorRole: row.actor_role === 'doctor' ? 'doctor' : 'staff',
    details,
    createdAt: row.created_at,
  };
}

/** Rejects raw card PANs (13-19 digits), CVV, or PIN labels so sensitive credentials are never stored. */
export function validateNoSensitivePaymentSecrets(value: string, fieldLabel: string): void {
  const digitsOnly = value.replace(/[\s-]/g, '');
  if (/^\d{13,19}$/.test(digitsOnly) || /(?:\d[\s-]?){13,19}/.test(value)) {
    throw new PaymentValidationError(
      `${fieldLabel} must not contain a card number. Store only a receipt/UTR reference ID.`,
      'SENSITIVE_DATA_BLOCKED',
    );
  }
  if (/\b(?:cvv|cvc|upi\s*pin|atm\s*pin|card\s*pin)\b/i.test(value)) {
    throw new PaymentValidationError(
      `${fieldLabel} must not contain CVV or PIN details.`,
      'SENSITIVE_DATA_BLOCKED',
    );
  }
}

function generateReceiptNumber(paymentAtIso: string): string {
  const datePart = paymentAtIso.slice(0, 10).replace(/-/g, '') || '20260101';
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `KDC-RCP-${datePart}-${suffix}`;
}

export interface AppointmentBillingSnapshot {
  appointmentId: string;
  patientName: string;
  appointmentDate: string;
  visitReason: string;
  establishedTotalBill: number | null;
  totalNetCollected: number;
  remainingOutstanding: number | null;
}

export function getAppointmentBillingSnapshot(
  appointmentId: string,
): AppointmentBillingSnapshot | null {
  return getAppointmentBillingSnapshots([appointmentId]).get(appointmentId) ?? null;
}

export function getAppointmentBillingSnapshots(
  appointmentIds: string[],
): Map<string, AppointmentBillingSnapshot> {
  const uniqueIds = Array.from(
    new Set(appointmentIds.map((id) => id.trim()).filter(Boolean)),
  );
  const snapshots = new Map<string, AppointmentBillingSnapshot>();
  if (uniqueIds.length === 0) {
    return snapshots;
  }

  initPortalTables();
  const db = getSharedSqliteDb();

  const CHUNK_SIZE = 500;
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const rows = db
      .prepare(
        `SELECT
           a.id,
           a.patient_name,
           a.visit_date,
           a.visit_reason,
           agg.bill_paise,
           agg.net_collected_paise,
           agg.payment_count
         FROM appointments a
         LEFT JOIN (
           SELECT
             p.appointment_id,
             (
               SELECT p0.total_bill_paise
               FROM payments p0
               WHERE p0.appointment_id = p.appointment_id
               ORDER BY p0.created_at ASC
               LIMIT 1
             ) AS bill_paise,
             SUM(
               CASE
                 WHEN p.confirmed_received != 0 THEN
                   CASE
                     WHEN p.amount_paid_paise > p.refunded_paise
                       THEN p.amount_paid_paise - p.refunded_paise
                     ELSE 0
                   END
                 ELSE 0
               END
             ) AS net_collected_paise,
             COUNT(*) AS payment_count
           FROM payments p
           WHERE p.appointment_id IN (${placeholders})
           GROUP BY p.appointment_id
         ) agg ON agg.appointment_id = a.id
         WHERE a.id IN (${placeholders})`,
      )
      .all(...chunk, ...chunk) as Array<{
      id: string;
      patient_name: string;
      visit_date: string;
      visit_reason: string;
      bill_paise: number | null;
      net_collected_paise: number | null;
      payment_count: number | null;
    }>;

    for (const row of rows) {
      const paymentCount = Number(row.payment_count ?? 0);
      if (paymentCount <= 0 || row.bill_paise === null) {
        snapshots.set(row.id, {
          appointmentId: row.id,
          patientName: row.patient_name,
          appointmentDate: row.visit_date,
          visitReason: row.visit_reason,
          establishedTotalBill: null,
          totalNetCollected: 0,
          remainingOutstanding: null,
        });
        continue;
      }

      const billPaise = Number(row.bill_paise);
      const netCollectedPaise = Math.max(0, Number(row.net_collected_paise ?? 0));
      const outstandingPaise = Math.max(0, billPaise - netCollectedPaise);
      snapshots.set(row.id, {
        appointmentId: row.id,
        patientName: row.patient_name,
        appointmentDate: row.visit_date,
        visitReason: row.visit_reason,
        establishedTotalBill: paiseToInr(billPaise),
        totalNetCollected: paiseToInr(netCollectedPaise),
        remainingOutstanding: paiseToInr(outstandingPaise),
      });
    }
  }

  return snapshots;
}

export function createPaymentRecord(input: {
  appointmentId: string;
  treatmentDescription: string;
  totalBill: number;
  amountPaid: number;
  paymentMode: PaymentMode;
  paymentConfirmed: boolean;
  markAsPending?: boolean;
  transactionRef?: string;
  paymentAtIso?: string;
  idempotencyKey?: string;
  actor: PortalAccountPublic;
}): { payment: PaymentRecord; audit: PaymentAuditEntry } {
  initPortalTables();
  const db = getSharedSqliteDb();

  if (input.paymentMode !== 'Cash' && input.paymentMode !== 'UPI' && input.paymentMode !== 'Card') {
    throw new PaymentValidationError('Payment mode must be Cash, UPI, or Card.');
  }

  const totalBillPaise = inrToPaise(input.totalBill);
  const amountPaidPaise = inrToPaise(input.amountPaid);
  if (totalBillPaise === null || totalBillPaise <= 0) {
    throw new PaymentValidationError('Total bill amount must be greater than ₹0.');
  }
  if (amountPaidPaise === null || amountPaidPaise < 0) {
    throw new PaymentValidationError('Amount paid cannot be negative.');
  }

  const txRef = (input.transactionRef || '').trim().slice(0, 64);
  const treatment = input.treatmentDescription.trim().slice(0, 200);
  if (treatment.length < 2) {
    throw new PaymentValidationError('Treatment or service description is required.');
  }
  validateNoSensitivePaymentSecrets(txRef, 'Transaction reference');
  validateNoSensitivePaymentSecrets(treatment, 'Treatment description');

  const isPending = Boolean(input.markAsPending) || amountPaidPaise === 0;
  if (!isPending && !input.paymentConfirmed) {
    throw new PaymentValidationError(
      `Confirm that the ${input.paymentMode} payment was actually received before recording it.`,
      'PAYMENT_NOT_CONFIRMED',
    );
  }
  if (isPending && amountPaidPaise > 0) {
    throw new PaymentValidationError('A pending invoice cannot record collected funds.');
  }

  const cleanIdemKey = input.idempotencyKey?.trim().slice(0, 80) || null;
  const nowIso = new Date().toISOString();
  const paymentAt =
    input.paymentAtIso && !Number.isNaN(Date.parse(input.paymentAtIso))
      ? new Date(input.paymentAtIso).toISOString()
      : nowIso;

  return runInSqliteTxOrSavepoint(db, 'kdc_create_pay_sp', () => {
    if (cleanIdemKey) {
      const existingIdem = db
        .prepare('SELECT * FROM payments WHERE idempotency_key = ?')
        .get(cleanIdemKey) as RawPaymentRow | undefined;
      if (existingIdem) {
        throw new DuplicatePaymentError(mapPaymentRow(existingIdem));
      }
    }

    const appt = db
      .prepare('SELECT id, patient_name, visit_date FROM appointments WHERE id = ?')
      .get(input.appointmentId) as
      | { id: string; patient_name: string; visit_date: string }
      | undefined;
    if (!appt) {
      throw new PaymentValidationError('Linked appointment was not found.', 'APPOINTMENT_NOT_FOUND');
    }

    // Recent duplicate guard (10s window on identical appointment + paid amount + mode + ref)
    const tenSecondsAgo = new Date(Date.now() - 10_000).toISOString();
    const recentDup = db
      .prepare(
        `SELECT * FROM payments
         WHERE appointment_id = ?
           AND amount_paid_paise = ?
           AND payment_mode = ?
           AND transaction_ref = ?
           AND created_at >= ?
         LIMIT 1`,
      )
      .get(appt.id, amountPaidPaise, input.paymentMode, txRef, tenSecondsAgo) as
      | RawPaymentRow
      | undefined;
    if (recentDup) {
      throw new DuplicatePaymentError(mapPaymentRow(recentDup));
    }

    const existingRows = db
      .prepare(
        `SELECT total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
         FROM payments WHERE appointment_id = ? ORDER BY created_at ASC`,
      )
      .all(appt.id) as {
      total_bill_paise: number;
      amount_paid_paise: number;
      refunded_paise: number;
      confirmed_received: number;
    }[];

    const effectiveBillPaise = existingRows.length > 0 ? existingRows[0].total_bill_paise : totalBillPaise;
    if (existingRows.length > 0 && Math.abs(totalBillPaise - effectiveBillPaise) > 0) {
      throw new PaymentValidationError(
        `Appointment already has an established bill of ₹${paiseToInr(effectiveBillPaise)}. Record subsequent payments against that total bill.`,
        'BILL_MISMATCH',
      );
    }

    const priorNetPaidPaise = existingRows.reduce(
      (sum, r) => sum + (r.confirmed_received ? Math.max(0, r.amount_paid_paise - r.refunded_paise) : 0),
      0,
    );
    const priorOutstandingPaise = Math.max(0, effectiveBillPaise - priorNetPaidPaise);

    if (!isPending && amountPaidPaise > priorOutstandingPaise) {
      throw new PaymentValidationError(
        `Amount paid (₹${paiseToInr(amountPaidPaise)}) exceeds the remaining outstanding balance (₹${paiseToInr(priorOutstandingPaise)}).`,
        'OVERPAYMENT_BLOCKED',
      );
    }

    const newOutstandingPaise = isPending
      ? priorOutstandingPaise
      : Math.max(0, priorOutstandingPaise - amountPaidPaise);

    const paymentStatus: PaymentStatus = isPending
      ? 'Pending'
      : newOutstandingPaise === 0
        ? 'Paid'
        : 'Partially Paid';

    const id = `pay-${crypto.randomBytes(8).toString('hex')}`;
    const receiptNumber = generateReceiptNumber(paymentAt);

    db.prepare(
      `INSERT INTO payments (
         id, receipt_number, appointment_id, patient_name, appointment_date,
         treatment_description, total_bill_paise, amount_paid_paise, outstanding_balance_paise,
         payment_mode, payment_status, transaction_ref, confirmed_received, payment_at,
         recorded_by_account_id, recorded_by_name, recorded_by_role, refunded_paise,
         idempotency_key, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      id,
      receiptNumber,
      appt.id,
      appt.patient_name,
      appt.visit_date,
      treatment,
      effectiveBillPaise,
      amountPaidPaise,
      newOutstandingPaise,
      input.paymentMode,
      paymentStatus,
      txRef,
      isPending ? 0 : 1,
      paymentAt,
      input.actor.id,
      input.actor.displayName,
      input.actor.role,
      cleanIdemKey,
      nowIso,
      nowIso,
    );

    const auditId = `aud-${crypto.randomBytes(8).toString('hex')}`;
    const auditDetails = {
      receiptNumber,
      appointmentId: appt.id,
      totalBill: paiseToInr(effectiveBillPaise),
      amountPaid: paiseToInr(amountPaidPaise),
      outstandingBalance: paiseToInr(newOutstandingPaise),
      paymentMode: input.paymentMode,
      paymentStatus,
      confirmedReceived: !isPending,
      transactionRef: txRef,
    };

    db.prepare(
      `INSERT INTO payment_audit_log (
         id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
       ) VALUES (?, ?, 'created', ?, ?, ?, ?, ?)`,
    ).run(
      auditId,
      id,
      input.actor.id,
      input.actor.username,
      input.actor.role,
      JSON.stringify(auditDetails),
      nowIso,
    );

    const createdPay = db
      .prepare('SELECT * FROM payments WHERE id = ?')
      .get(id) as unknown as RawPaymentRow;
    const createdAudit = db
      .prepare('SELECT * FROM payment_audit_log WHERE id = ?')
      .get(auditId) as unknown as RawPaymentAuditRow;

    return {
      payment: mapPaymentRow(createdPay),
      audit: mapAuditRow(createdAudit),
    };
  });
}

export function correctPaymentRecord(input: {
  paymentId: string;
  paymentMode?: PaymentMode;
  transactionRef?: string;
  treatmentDescription?: string;
  reason: string;
  actor: PortalAccountPublic;
}): { payment: PaymentRecord; audit: PaymentAuditEntry } | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const cleanReason = input.reason.trim().slice(0, 200);
  if (cleanReason.length < 3) {
    throw new PaymentValidationError('Correction reason (at least 3 characters) is required.');
  }

  return runInSqliteTxOrSavepoint(db, 'kdc_correct_pay_sp', () => {
    const existing = db
      .prepare('SELECT * FROM payments WHERE id = ?')
      .get(input.paymentId) as RawPaymentRow | undefined;
    if (!existing) {
      return null;
    }

    const nextMode = input.paymentMode ?? (existing.payment_mode as PaymentMode);
    if (nextMode !== 'Cash' && nextMode !== 'UPI' && nextMode !== 'Card') {
      throw new PaymentValidationError('Payment mode must be Cash, UPI, or Card.');
    }

    const nextTxRef =
      input.transactionRef !== undefined
        ? input.transactionRef.trim().slice(0, 64)
        : existing.transaction_ref;
    const nextTreatment =
      input.treatmentDescription !== undefined
        ? input.treatmentDescription.trim().slice(0, 200)
        : existing.treatment_description;

    validateNoSensitivePaymentSecrets(nextTxRef, 'Transaction reference');
    validateNoSensitivePaymentSecrets(nextTreatment, 'Treatment description');
    if (nextTreatment.length < 2) {
      throw new PaymentValidationError('Treatment description is required.');
    }

    const nowIso = new Date().toISOString();
    db.prepare(
      `UPDATE payments
       SET payment_mode = ?, transaction_ref = ?, treatment_description = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextMode, nextTxRef, nextTreatment, nowIso, existing.id);

    const auditId = `aud-${crypto.randomBytes(8).toString('hex')}`;
    const details = {
      reason: cleanReason,
      previous: {
        paymentMode: existing.payment_mode,
        transactionRef: existing.transaction_ref,
        treatmentDescription: existing.treatment_description,
      },
      updated: {
        paymentMode: nextMode,
        transactionRef: nextTxRef,
        treatmentDescription: nextTreatment,
      },
    };
    db.prepare(
      `INSERT INTO payment_audit_log (
         id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
       ) VALUES (?, ?, 'corrected', ?, ?, ?, ?, ?)`,
    ).run(
      auditId,
      existing.id,
      input.actor.id,
      input.actor.username,
      input.actor.role,
      JSON.stringify(details),
      nowIso,
    );

    const updated = db
      .prepare('SELECT * FROM payments WHERE id = ?')
      .get(existing.id) as unknown as RawPaymentRow;
    const auditRow = db
      .prepare('SELECT * FROM payment_audit_log WHERE id = ?')
      .get(auditId) as unknown as RawPaymentAuditRow;
    return { payment: mapPaymentRow(updated), audit: mapAuditRow(auditRow) };
  });
}

export function processPaymentRefund(input: {
  paymentId: string;
  refundAmount: number;
  reason: string;
  actor: PortalAccountPublic;
}): { payment: PaymentRecord; audit: PaymentAuditEntry } | null {
  initPortalTables();
  const db = getSharedSqliteDb();

  const refundPaise = inrToPaise(input.refundAmount);
  if (refundPaise === null || refundPaise <= 0) {
    throw new PaymentValidationError('Refund amount must be greater than ₹0.');
  }
  const cleanReason = input.reason.trim().slice(0, 200);
  if (cleanReason.length < 3) {
    throw new PaymentValidationError('Refund reason (at least 3 characters) is required.');
  }

  return runInSqliteTxOrSavepoint(db, 'kdc_refund_pay_sp', () => {
    const existing = db
      .prepare('SELECT * FROM payments WHERE id = ?')
      .get(input.paymentId) as RawPaymentRow | undefined;
    if (!existing) {
      return null;
    }

    if (!existing.confirmed_received || existing.amount_paid_paise <= 0) {
      throw new PaymentValidationError('Cannot refund an unconfirmed or zero-paid pending record.');
    }

    const refundablePaise = existing.amount_paid_paise - existing.refunded_paise;
    if (refundablePaise <= 0) {
      throw new PaymentValidationError('This payment has already been fully refunded.');
    }
    if (refundPaise > refundablePaise) {
      throw new PaymentValidationError(
        `Refund amount (₹${paiseToInr(refundPaise)}) exceeds refundable net payment (₹${paiseToInr(refundablePaise)}).`,
      );
    }

    const nextRefundedPaise = existing.refunded_paise + refundPaise;
    const nextStatus: PaymentStatus =
      nextRefundedPaise >= existing.amount_paid_paise ? 'Refunded' : 'Partially Paid';

    const apptRows = db
      .prepare(
        `SELECT id, total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
         FROM payments WHERE appointment_id = ?`,
      )
      .all(existing.appointment_id) as {
      id: string;
      total_bill_paise: number;
      amount_paid_paise: number;
      refunded_paise: number;
      confirmed_received: number;
    }[];

    const billPaise = existing.total_bill_paise;
    const updatedNetCollectedPaise = apptRows.reduce((sum, r) => {
      const refunded = r.id === existing.id ? nextRefundedPaise : r.refunded_paise;
      return sum + (r.confirmed_received ? Math.max(0, r.amount_paid_paise - refunded) : 0);
    }, 0);
    const updatedApptOutstandingPaise = Math.max(0, billPaise - updatedNetCollectedPaise);

    const nowIso = new Date().toISOString();
    db.prepare(
      `UPDATE payments
       SET refunded_paise = ?, payment_status = ?, outstanding_balance_paise = ?, updated_at = ?
       WHERE id = ?`,
    ).run(nextRefundedPaise, nextStatus, updatedApptOutstandingPaise, nowIso, existing.id);

    const auditId = `aud-${crypto.randomBytes(8).toString('hex')}`;
    const details = {
      reason: cleanReason,
      refundAmount: paiseToInr(refundPaise),
      totalRefundedOnReceipt: paiseToInr(nextRefundedPaise),
      resultingStatus: nextStatus,
      updatedOutstandingBalance: paiseToInr(updatedApptOutstandingPaise),
    };
    db.prepare(
      `INSERT INTO payment_audit_log (
         id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
       ) VALUES (?, ?, 'refunded', ?, ?, ?, ?, ?)`,
    ).run(
      auditId,
      existing.id,
      input.actor.id,
      input.actor.username,
      input.actor.role,
      JSON.stringify(details),
      nowIso,
    );

    const updated = db
      .prepare('SELECT * FROM payments WHERE id = ?')
      .get(existing.id) as unknown as RawPaymentRow;
    const auditRow = db
      .prepare('SELECT * FROM payment_audit_log WHERE id = ?')
      .get(auditId) as unknown as RawPaymentAuditRow;
    return { payment: mapPaymentRow(updated), audit: mapAuditRow(auditRow) };
  });
}

export interface PaymentFilterOptions {
  dateFrom?: string;
  dateTo?: string;
  mode?: PaymentMode;
  status?: PaymentStatus;
  patient?: string;
  receiptNumber?: string;
}

function queryFilteredRawPayments(filters: PaymentFilterOptions = {}): RawPaymentRow[] {
  initPortalTables();
  const db = getSharedSqliteDb();
  const clauses: string[] = [];
  const params: (string | number)[] = [];

  if (filters.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) {
    clauses.push('SUBSTR(payment_at, 1, 10) >= ?');
    params.push(filters.dateFrom);
  }
  if (filters.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) {
    clauses.push('SUBSTR(payment_at, 1, 10) <= ?');
    params.push(filters.dateTo);
  }
  if (filters.mode === 'Cash' || filters.mode === 'UPI' || filters.mode === 'Card') {
    clauses.push('payment_mode = ?');
    params.push(filters.mode);
  }
  if (
    filters.status === 'Paid' ||
    filters.status === 'Partially Paid' ||
    filters.status === 'Pending' ||
    filters.status === 'Refunded'
  ) {
    clauses.push('payment_status = ?');
    params.push(filters.status);
  }
  if (filters.patient && filters.patient.trim()) {
    clauses.push('(LOWER(patient_name) LIKE ? OR LOWER(appointment_id) LIKE ?)');
    const q = `%${filters.patient.trim().toLowerCase()}%`;
    params.push(q, q);
  }
  if (filters.receiptNumber && filters.receiptNumber.trim()) {
    clauses.push('LOWER(receipt_number) LIKE ?');
    params.push(`%${filters.receiptNumber.trim().toLowerCase()}%`);
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return db
    .prepare(`SELECT * FROM payments ${whereSql} ORDER BY payment_at DESC, created_at DESC LIMIT 500`)
    .all(...params) as unknown as RawPaymentRow[];
}

export function listPaymentRecords(filters: PaymentFilterOptions = {}): PaymentRecord[] {
  return queryFilteredRawPayments(filters).map(mapPaymentRow);
}

export function summarizePayments(filters: PaymentFilterOptions = {}): CollectionSummary {
  const rows = queryFilteredRawPayments(filters);
  let cashPaise = 0;
  let upiPaise = 0;
  let cardPaise = 0;
  let refundedPaise = 0;

  // Track net collected & bill per unique appointment so multi-installment appointments calculate exact balance once
  const apptBilling = new Map<string, { billPaise: number; netCollectedPaise: number }>();

  for (const row of rows) {
    const net = row.confirmed_received
      ? Math.max(0, row.amount_paid_paise - row.refunded_paise)
      : 0;
    if (row.payment_mode === 'Cash') cashPaise += net;
    else if (row.payment_mode === 'UPI') upiPaise += net;
    else if (row.payment_mode === 'Card') cardPaise += net;

    refundedPaise += row.refunded_paise;

    const prev = apptBilling.get(row.appointment_id);
    if (!prev) {
      apptBilling.set(row.appointment_id, {
        billPaise: row.total_bill_paise,
        netCollectedPaise: net,
      });
    } else {
      prev.netCollectedPaise += net;
    }
  }

  let outstandingPaise = 0;
  for (const entry of apptBilling.values()) {
    outstandingPaise += Math.max(0, entry.billPaise - entry.netCollectedPaise);
  }

  const totalCollectedPaise = cashPaise + upiPaise + cardPaise;

  return {
    totalCashCollected: paiseToInr(cashPaise),
    totalUpiCollected: paiseToInr(upiPaise),
    totalCardCollected: paiseToInr(cardPaise),
    totalCollected: paiseToInr(totalCollectedPaise),
    totalOutstandingBalance: paiseToInr(outstandingPaise),
    totalRefunded: paiseToInr(refundedPaise),
    receiptCount: rows.length,
  };
}

export function getPaymentById(paymentId: string): PaymentRecord | null {
  initPortalTables();
  const db = getSharedSqliteDb();
  const row = db
    .prepare('SELECT * FROM payments WHERE id = ?')
    .get(paymentId) as RawPaymentRow | undefined;
  return row ? mapPaymentRow(row) : null;
}

export function getPaymentAuditTrail(paymentId: string): PaymentAuditEntry[] {
  initPortalTables();
  const db = getSharedSqliteDb();
  const rows = db
    .prepare('SELECT * FROM payment_audit_log WHERE payment_id = ? ORDER BY created_at DESC')
    .all(paymentId) as unknown as RawPaymentAuditRow[];
  return rows.map(mapAuditRow);
}

export function listPatientSummaries(): PatientSummary[] {
  initPortalTables();
  const db = getSharedSqliteDb();
  const apptRows = db
    .prepare(
      `SELECT id, patient_name, patient_age, patient_gender, patient_phone, patient_city, patient_state, visit_date
       FROM appointments
       ORDER BY visit_date DESC, created_at DESC
       LIMIT 1000`,
    )
    .all() as {
    id: string;
    patient_name: string;
    patient_age: string | null;
    patient_gender: string | null;
    patient_phone: string;
    patient_city: string | null;
    patient_state: string | null;
    visit_date: string;
  }[];

  const payRows = db
    .prepare(
      `SELECT appointment_id, total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
       FROM payments`,
    )
    .all() as {
    appointment_id: string;
    total_bill_paise: number;
    amount_paid_paise: number;
    refunded_paise: number;
    confirmed_received: number;
  }[];

  const payByAppt = new Map<string, { bill: number; netPaid: number }>();
  for (const p of payRows) {
    const net = p.confirmed_received ? Math.max(0, p.amount_paid_paise - p.refunded_paise) : 0;
    const prev = payByAppt.get(p.appointment_id);
    if (!prev) {
      payByAppt.set(p.appointment_id, { bill: p.total_bill_paise, netPaid: net });
    } else {
      prev.netPaid += net;
    }
  }

  const byPhone = new Map<
    string,
    {
      patientPhone: string;
      patientName: string;
      patientAge?: string;
      patientGender?: string;
      patientCity?: string;
      patientState?: string;
      visitCount: number;
      latestVisitDate: string;
      totalBilledPaise: number;
      totalPaidPaise: number;
    }
  >();

  for (const a of apptRows) {
    const payInfo = payByAppt.get(a.id);
    const prev = byPhone.get(a.patient_phone);
    if (!prev) {
      byPhone.set(a.patient_phone, {
        patientPhone: a.patient_phone,
        patientName: a.patient_name,
        patientAge: a.patient_age || undefined,
        patientGender: a.patient_gender || undefined,
        patientCity: a.patient_city || undefined,
        patientState: a.patient_state || undefined,
        visitCount: 1,
        latestVisitDate: a.visit_date,
        totalBilledPaise: payInfo?.bill ?? 0,
        totalPaidPaise: payInfo?.netPaid ?? 0,
      });
    } else {
      prev.visitCount += 1;
      if (a.visit_date > prev.latestVisitDate) {
        prev.latestVisitDate = a.visit_date;
      }
      prev.totalBilledPaise += payInfo?.bill ?? 0;
      prev.totalPaidPaise += payInfo?.netPaid ?? 0;
    }
  }

  return Array.from(byPhone.values()).map((p) => ({
    patientPhone: p.patientPhone,
    patientName: p.patientName,
    patientAge: p.patientAge,
    patientGender: p.patientGender,
    patientCity: p.patientCity,
    patientState: p.patientState,
    visitCount: p.visitCount,
    latestVisitDate: p.latestVisitDate,
    totalBilled: paiseToInr(p.totalBilledPaise),
    totalPaid: paiseToInr(p.totalPaidPaise),
    outstandingBalance: paiseToInr(Math.max(0, p.totalBilledPaise - p.totalPaidPaise)),
  }));
}

export function getPortalAccountMfaState(accountId: string): PortalAccountMfaState | null {
  initPortalTables();
  const row = getSharedSqliteDb()
    .prepare(
      `SELECT id, role, username, display_name, totp_enabled, totp_secret_enc,
              totp_last_step, mfa_recovery_hashes_json, mfa_pending_secret_enc
       FROM portal_accounts
       WHERE id = ? AND active = 1`,
    )
    .get(accountId) as RawPortalAccountRow | undefined;
  if (!row) return null;

  let recoveryHashes: string[] = [];
  try {
    const parsed = JSON.parse(row.mfa_recovery_hashes_json || '[]') as unknown;
    if (Array.isArray(parsed)) {
      recoveryHashes = parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    recoveryHashes = [];
  }

  const role: PortalRole = row.role === 'doctor' || row.role === 'admin' ? row.role : 'staff';
  return {
    accountId: row.id,
    role,
    username: row.username,
    displayName: row.display_name,
    mfaEnabled: Boolean(row.totp_enabled),
    totpSecretEnc: row.totp_secret_enc ?? null,
    totpLastStep: typeof row.totp_last_step === 'number' ? row.totp_last_step : -1,
    recoveryHashes,
    pendingSecretEnc: row.mfa_pending_secret_enc ?? null,
  };
}

export function verifyPortalAccountPassword(accountId: string, password: string): boolean {
  initPortalTables();
  if (!password) return false;
  const row = getSharedSqliteDb()
    .prepare('SELECT password_hash FROM portal_accounts WHERE id = ? AND active = 1')
    .get(accountId) as { password_hash?: string } | undefined;
  return Boolean(row?.password_hash && verifyScryptPasscodeHash(password, row.password_hash));
}

export function setPendingMfaSecret(accountId: string, pendingSecretEnc: string | null): boolean {
  initPortalTables();
  const res = getSharedSqliteDb()
    .prepare('UPDATE portal_accounts SET mfa_pending_secret_enc = ?, updated_at = ? WHERE id = ? AND active = 1')
    .run(pendingSecretEnc, new Date().toISOString(), accountId);
  return Number(res.changes || 0) > 0;
}

export function enablePortalAccountMfa(
  accountId: string,
  totpSecretEnc: string,
  recoveryHashesJson: string,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic | null {
  initPortalTables();
  const now = new Date().toISOString();
  getSharedSqliteDb()
    .prepare(
      `UPDATE portal_accounts
       SET totp_enabled = 1,
           totp_secret_enc = ?,
           totp_last_step = -1,
           mfa_recovery_hashes_json = ?,
           mfa_pending_secret_enc = NULL,
           updated_at = ?
       WHERE id = ? AND active = 1`,
    )
    .run(totpSecretEnc, recoveryHashesJson, now, accountId);
  return getPortalAccountById(accountId, env);
}

export function updatePortalAccountTotpLastStep(accountId: string, lastStep: number): void {
  initPortalTables();
  getSharedSqliteDb()
    .prepare('UPDATE portal_accounts SET totp_last_step = ?, updated_at = ? WHERE id = ?')
    .run(lastStep, new Date().toISOString(), accountId);
}

export function consumePortalAccountRecoveryCode(
  accountId: string,
  remainingHashesJson: string,
): void {
  initPortalTables();
  getSharedSqliteDb()
    .prepare('UPDATE portal_accounts SET mfa_recovery_hashes_json = ?, updated_at = ? WHERE id = ?')
    .run(remainingHashesJson, new Date().toISOString(), accountId);
}

export function disablePortalAccountMfa(
  accountId: string,
  env: Record<string, string | undefined> = process.env,
): PortalAccountPublic | null {
  initPortalTables();
  const now = new Date().toISOString();
  getSharedSqliteDb()
    .prepare(
      `UPDATE portal_accounts
       SET totp_enabled = 0,
           totp_secret_enc = NULL,
           totp_last_step = -1,
           mfa_recovery_hashes_json = '[]',
           mfa_pending_secret_enc = NULL,
           updated_at = ?
       WHERE id = ? AND active = 1`,
    )
    .run(now, accountId);
  return getPortalAccountById(accountId, env);
}

export function revokeAllPortalSessionsForAccount(
  accountId: string,
  exceptSessionIdHash?: string,
): void {
  initPortalTables();
  const db = getSharedSqliteDb();
  if (exceptSessionIdHash) {
    db.prepare('DELETE FROM portal_sessions WHERE account_id = ? AND session_id_hash <> ?').run(
      accountId,
      exceptSessionIdHash,
    );
  } else {
    db.prepare('DELETE FROM portal_sessions WHERE account_id = ?').run(accountId);
  }
}
