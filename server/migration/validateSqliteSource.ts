import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sanitizeLogMessage } from '../securityLogging.ts';
import {
  createEmptyTableCountMap,
  MIGRATION_TABLE_ORDER,
  OPTIONAL_AUDIT_TABLES,
  type NormalizedAppointmentAuditRow,
  type NormalizedClinicalRecordAuditRow,
  type MigrationTableName,
  type NormalizedAppointmentRow,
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
  type RejectedRecordEntry,
  type SourceSnapshotIdentity,
  type ValidatedSourceBundle,
  type ValidationReport,
} from './types.ts';

const VALID_APPOINTMENT_STATUSES = new Set(['confirmed', 'completed', 'cancelled']);
const VALID_PORTAL_ROLES = new Set(['staff', 'doctor']);
const VALID_ACCOUNT_ROLES = new Set(['staff', 'doctor', 'admin']);
const VALID_PAYMENT_MODES = new Set(['Cash', 'UPI', 'Card']);
const VALID_PAYMENT_STATUSES = new Set(['Paid', 'Partially Paid', 'Pending', 'Refunded']);
const VALID_AUDIT_ACTIONS = new Set(['created', 'corrected', 'refunded']);
const VALID_APPOINTMENT_AUDIT_ACTIONS = new Set(['status_changed', 'cancelled']);
const VALID_APPOINTMENT_AUDIT_ROLES = new Set(['staff', 'doctor', 'legacy_desk', 'patient']);
const VALID_PORTAL_ACCOUNT_AUDIT_ACTIONS = new Set([
  'created',
  'permissions_updated',
  'deactivated',
]);
const SCRYPT_HASH_REGEX = /^scrypt:[0-9a-f]{32,128}:[0-9a-f]{64,256}$/i;

export function isValidStrictIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export function normalizeIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== 'string' || !value.trim()) {
    return null;
  }
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) {
    return null;
  }
  return new Date(ms).toISOString();
}

export function normalizeSafeInt(value: unknown): number | null {
  if (typeof value === 'bigint') {
    const asNum = Number(value);
    return Number.isSafeInteger(asNum) ? asNum : null;
  }
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) ? value : null;
  }
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) {
    const asNum = Number(value.trim());
    return Number.isSafeInteger(asNum) ? asNum : null;
  }
  return null;
}

export function normalizeBooleanFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value;
  if (value === 0 || value === '0') return false;
  if (value === 1 || value === '1') return true;
  return null;
}

function redactPk(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    return '<missing-pk>';
  }
  const cleaned = raw.replace(/[\r\n\t\u0000-\u001F]/g, '').trim();
  return cleaned.slice(0, 80) || '<empty-pk>';
}

function normalizeOptionalString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') return String(value);
  return value === '' ? null : value;
}

export function normalizeOptionalEmailForMigration(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = (typeof value === 'string' ? value : String(value)).trim();
  return trimmed === '' ? null : trimmed;
}

function normalizeRequiredString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return value;
}

function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytesRead));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

export function inspectSqliteSnapshotIdentity(
  sqlitePath: string,
  snapshotNowMs = Date.now(),
): SourceSnapshotIdentity {
  const resolvedPath = path.resolve(sqlitePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`SQLite source file does not exist: ${path.basename(resolvedPath)}`);
  }

  const stat = fs.statSync(resolvedPath);
  if (!stat.isFile()) {
    throw new Error(`SQLite source path is not a regular file: ${path.basename(resolvedPath)}`);
  }

  const sha256 = hashFileSha256(resolvedPath);

  const walPath = `${resolvedPath}-wal`;
  const walPresent = fs.existsSync(walPath);
  const walBytes = walPresent ? fs.statSync(walPath).size : 0;
  const walSha256 = walPresent && walBytes > 0 ? hashFileSha256(walPath) : undefined;
  const walWarning =
    walBytes > 0
      ? `Active non-empty SQLite WAL file detected (${walBytes} bytes). Cutover snapshots MUST stop writes and WAL-checkpoint cleanly before migration.`
      : undefined;

  return {
    dbPath: resolvedPath,
    fileBytes: stat.size,
    sha256,
    walPresent,
    walBytes,
    ...(walSha256 ? { walSha256 } : {}),
    ...(walWarning ? { walWarning } : {}),
    inspectedAtIso: new Date(snapshotNowMs).toISOString(),
    snapshotNowMs,
  };
}

export interface ValidateSqliteOptions {
  snapshotNowMs?: number;
  includeExpiredSessions?: boolean;
}

export function validateAndExtractSqliteSource(
  sqlitePath: string,
  options: ValidateSqliteOptions = {},
): ValidatedSourceBundle {
  const snapshotNowMs = options.snapshotNowMs ?? Date.now();
  const includeExpiredSessions = options.includeExpiredSessions ?? false;
  const snapshot = inspectSqliteSnapshotIdentity(sqlitePath, snapshotNowMs);

  const db = new DatabaseSync(snapshot.dbPath, { readOnly: true });
  try {
    const existingTablesRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const existingTables = new Set(existingTablesRows.map((r) => r.name));
    const optionalAuditTables = new Set<string>(OPTIONAL_AUDIT_TABLES);
    const missingTables: MigrationTableName[] = MIGRATION_TABLE_ORDER.filter(
      (t) => !existingTables.has(t) && !optionalAuditTables.has(t),
    );

    const tableCounts = createEmptyTableCountMap();
    const eligibleCounts = createEmptyTableCountMap();
    const excludedExpiredSessions = { desk_sessions: 0, portal_sessions: 0 };
    const rejects: RejectedRecordEntry[] = [];

    const dataset: NormalizedSourceDataset = {
      appointments: [],
      ip_daily_bookings: [],
      desk_config: [],
      portal_accounts: [],
      desk_sessions: [],
      portal_sessions: [],
      clinical_records: [],
      clinical_record_audit_log: [],
      appointment_audit_log: [],
      portal_account_audit_log: [],
      payments: [],
      payment_audit_log: [],
    };

    let duplicateSlotConflicts = 0;
    let duplicateAccountConflicts = 0;

    // 1. appointments
    const validAppointmentIds = new Set<string>();
    if (existingTables.has('appointments')) {
      const rows = db
        .prepare('SELECT * FROM appointments ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.appointments = rows.length;

      const seenSlipCodes = new Map<string, string>();
      const seenActiveSlots = new Map<string, string>();

      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const status = normalizeRequiredString(raw.status);
        const patientName = normalizeRequiredString(raw.patient_name);
        const patientPhone = normalizeRequiredString(raw.patient_phone);
        const visitReason = normalizeRequiredString(raw.visit_reason);
        const visitDate = raw.visit_date;
        const timeSlot = normalizeRequiredString(raw.time_slot);
        const slotStartMinutes = normalizeSafeInt(raw.slot_start_minutes);
        const slipCode = normalizeRequiredString(raw.slip_code)?.trim();
        const slipExpiresAt = normalizeSafeInt(raw.slip_expires_at);
        const clinicNotified = normalizeBooleanFlag(raw.clinic_notified);
        const patientNotified = normalizeBooleanFlag(raw.patient_notified);
        const createdAt = normalizeIsoTimestamp(raw.created_at);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!id) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_PK', detail: 'Missing appointment id.' });
          continue;
        }
        if (!status || !VALID_APPOINTMENT_STATUSES.has(status)) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_STATUS', detail: 'Invalid appointment status enum.' });
          continue;
        }
        if (!patientName?.trim() || !patientPhone?.trim() || !visitReason?.trim() || !timeSlot?.trim()) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'MISSING_REQUIRED_TEXT', detail: 'Required appointment text field is empty or non-string.' });
          continue;
        }
        if (!isValidStrictIsoDate(visitDate)) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_VISIT_DATE', detail: 'visit_date failed YYYY-MM-DD calendar check.' });
          continue;
        }
        if (slotStartMinutes === null || slotStartMinutes < 0 || slotStartMinutes > 1439) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_SLOT_MINUTES', detail: 'slot_start_minutes must be integer 0..1439.' });
          continue;
        }
        if (!slipCode || slipExpiresAt === null || slipExpiresAt < 0) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_SLIP_METADATA', detail: 'Invalid slip_code or slip_expires_at.' });
          continue;
        }
        if (clinicNotified === null || patientNotified === null) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_BOOLEAN', detail: 'Invalid notification boolean flag.' });
          continue;
        }
        if (!createdAt || !updatedAt) {
          rejects.push({ table: 'appointments', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at or updated_at.' });
          continue;
        }

        if (seenSlipCodes.has(slipCode)) {
          rejects.push({
            table: 'appointments',
            primaryKey: pk,
            reasonCode: 'DUPLICATE_SLIP_CODE',
            detail: `Duplicate slip_code collides with appointment ${seenSlipCodes.get(slipCode)}.`,
          });
          continue;
        }
        seenSlipCodes.set(slipCode, id);

        if (status === 'confirmed') {
          const slotKey = `${visitDate}:${slotStartMinutes}`;
          if (seenActiveSlots.has(slotKey)) {
            duplicateSlotConflicts += 1;
            rejects.push({
              table: 'appointments',
              primaryKey: pk,
              reasonCode: 'DUPLICATE_CONFIRMED_SLOT',
              detail: `Duplicate confirmed slot (${visitDate} @ ${slotStartMinutes}m) collides with ${seenActiveSlots.get(slotKey)}.`,
            });
            continue;
          }
          seenActiveSlots.set(slotKey, id);
        }

        validAppointmentIds.add(id);
        dataset.appointments.push({
          id,
          status: status as NormalizedAppointmentRow['status'],
          patient_name: patientName,
          patient_age: normalizeOptionalString(raw.patient_age),
          patient_gender: normalizeOptionalString(raw.patient_gender),
          patient_phone: patientPhone,
          patient_email: normalizeOptionalEmailForMigration(raw.patient_email),
          patient_city: normalizeOptionalString(raw.patient_city),
          patient_state: normalizeOptionalString(raw.patient_state),
          visit_reason: visitReason,
          visit_date: visitDate,
          time_slot: timeSlot,
          slot_start_minutes: slotStartMinutes,
          notes: typeof raw.notes === 'string' ? raw.notes : '',
          slip_code: slipCode,
          slip_expires_at: slipExpiresAt,
          clinic_notified: clinicNotified,
          clinic_notify_channels:
            typeof raw.clinic_notify_channels === 'string' ? raw.clinic_notify_channels : '',
          patient_notified: patientNotified,
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.appointments = dataset.appointments.length;
    }

    // 2. ip_daily_bookings
    if (existingTables.has('ip_daily_bookings')) {
      const rows = db
        .prepare('SELECT * FROM ip_daily_bookings ORDER BY ip_hash ASC, booking_date ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.ip_daily_bookings = rows.length;

      for (const raw of rows) {
        const ipHash = normalizeRequiredString(raw.ip_hash)?.trim();
        const bookingDate = raw.booking_date;
        const pk = `${ipHash ? `${ipHash.slice(0, 12)}...` : '<missing>'}:${String(bookingDate ?? '')}`;
        const count = normalizeSafeInt(raw.count);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!ipHash || ipHash.length < 16) {
          rejects.push({ table: 'ip_daily_bookings', primaryKey: pk, reasonCode: 'INVALID_IP_HASH', detail: 'Invalid or empty ip_hash.' });
          continue;
        }
        if (!isValidStrictIsoDate(bookingDate)) {
          rejects.push({ table: 'ip_daily_bookings', primaryKey: pk, reasonCode: 'INVALID_BOOKING_DATE', detail: 'booking_date failed YYYY-MM-DD check.' });
          continue;
        }
        if (count === null || count < 0) {
          rejects.push({ table: 'ip_daily_bookings', primaryKey: pk, reasonCode: 'INVALID_COUNT', detail: 'count must be a non-negative integer.' });
          continue;
        }
        if (!updatedAt) {
          rejects.push({ table: 'ip_daily_bookings', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable updated_at.' });
          continue;
        }

        dataset.ip_daily_bookings.push({
          ip_hash: ipHash,
          booking_date: bookingDate,
          count,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.ip_daily_bookings = dataset.ip_daily_bookings.length;
    }

    // 3. desk_config
    if (existingTables.has('desk_config')) {
      const rows = db
        .prepare('SELECT * FROM desk_config ORDER BY key ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.desk_config = rows.length;

      for (const raw of rows) {
        const key = normalizeRequiredString(raw.key)?.trim();
        const pk = redactPk(key);
        const value = normalizeRequiredString(raw.value);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!key || value === null) {
          rejects.push({ table: 'desk_config', primaryKey: pk, reasonCode: 'INVALID_CONFIG_ENTRY', detail: 'Missing desk_config key or value.' });
          continue;
        }
        if (key === 'desk_passcode_hash' && !SCRYPT_HASH_REGEX.test(value.trim())) {
          rejects.push({ table: 'desk_config', primaryKey: pk, reasonCode: 'INVALID_SCRYPT_HASH', detail: 'desk_passcode_hash does not match scrypt format.' });
          continue;
        }
        if (!updatedAt) {
          rejects.push({ table: 'desk_config', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable updated_at.' });
          continue;
        }

        dataset.desk_config.push({
          key,
          value,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.desk_config = dataset.desk_config.length;
    }

    // 4. portal_accounts
    const portalAccountStates = new Map<string, { active: boolean; role: string }>();
    if (existingTables.has('portal_accounts')) {
      const rows = db
        .prepare('SELECT * FROM portal_accounts ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.portal_accounts = rows.length;

      const seenUsernamesLower = new Map<string, string>();
      const seenEmailsLower = new Map<string, string>();

      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const role = normalizeRequiredString(raw.role);
        const username = normalizeRequiredString(raw.username)?.trim();
        const emailRaw = normalizeOptionalString(raw.email);
        const email = emailRaw ? emailRaw.trim() || null : null;
        const displayName = normalizeRequiredString(raw.display_name)?.trim();
        const passwordHash = normalizeRequiredString(raw.password_hash)?.trim();
        const permissionsRaw = normalizeRequiredString(raw.permissions_json);
        const active = normalizeBooleanFlag(raw.active);
        const createdAt = normalizeIsoTimestamp(raw.created_at);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!id || !username || !displayName) {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'MISSING_ACCOUNT_FIELDS', detail: 'Missing id, username, or display_name.' });
          continue;
        }
        if (!role || !VALID_ACCOUNT_ROLES.has(role)) {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'INVALID_ROLE', detail: 'Role must be staff, doctor, or admin.' });
          continue;
        }
        if (!passwordHash || !SCRYPT_HASH_REGEX.test(passwordHash)) {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'INVALID_SCRYPT_HASH', detail: 'password_hash failed scrypt format validation.' });
          continue;
        }
        if (permissionsRaw === null) {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'INVALID_PERMISSIONS_JSON', detail: 'Missing permissions_json.' });
          continue;
        }
        try {
          const parsedPerms = JSON.parse(permissionsRaw) as unknown;
          if (!parsedPerms || typeof parsedPerms !== 'object' || Array.isArray(parsedPerms)) {
            throw new Error('Non-object JSON');
          }
        } catch {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'INVALID_PERMISSIONS_JSON', detail: 'permissions_json is not a valid JSON object.' });
          continue;
        }
        if (active === null || !createdAt || !updatedAt) {
          rejects.push({ table: 'portal_accounts', primaryKey: pk, reasonCode: 'INVALID_STATE_OR_TS', detail: 'Invalid active flag or timestamps.' });
          continue;
        }

        const lowerUser = username.toLowerCase();
        if (seenUsernamesLower.has(lowerUser)) {
          duplicateAccountConflicts += 1;
          rejects.push({
            table: 'portal_accounts',
            primaryKey: pk,
            reasonCode: 'DUPLICATE_USERNAME_CI',
            detail: `Case-insensitive username collides with account ${seenUsernamesLower.get(lowerUser)}.`,
          });
          continue;
        }
        seenUsernamesLower.set(lowerUser, id);

        if (email) {
          const lowerEmail = email.toLowerCase();
          if (seenEmailsLower.has(lowerEmail)) {
            duplicateAccountConflicts += 1;
            rejects.push({
              table: 'portal_accounts',
              primaryKey: pk,
              reasonCode: 'DUPLICATE_EMAIL_CI',
              detail: `Case-insensitive email collides with account ${seenEmailsLower.get(lowerEmail)}.`,
            });
            continue;
          }
          seenEmailsLower.set(lowerEmail, id);
        }

        portalAccountStates.set(id, { active, role });
        dataset.portal_accounts.push({
          id,
          role: role as NormalizedPortalAccountRow['role'],
          username,
          email,
          display_name: displayName,
          password_hash: passwordHash,
          permissions_json: permissionsRaw,
          active,
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.portal_accounts = dataset.portal_accounts.length;
    }

    // 5. desk_sessions
    if (existingTables.has('desk_sessions')) {
      const rows = db
        .prepare('SELECT * FROM desk_sessions ORDER BY session_id_hash ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.desk_sessions = rows.length;

      for (const raw of rows) {
        const hashId = normalizeRequiredString(raw.session_id_hash)?.trim();
        const pk = hashId ? `sid:${hashId.slice(0, 12)}` : '<missing-sid>';
        const expiresAt = normalizeSafeInt(raw.expires_at);
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!hashId || hashId.length < 32 || expiresAt === null || expiresAt <= 0 || !createdAt) {
          rejects.push({ table: 'desk_sessions', primaryKey: pk, reasonCode: 'INVALID_SESSION_ROW', detail: 'Invalid desk session hash, expires_at, or created_at.' });
          continue;
        }

        if (!includeExpiredSessions && expiresAt <= snapshotNowMs) {
          excludedExpiredSessions.desk_sessions += 1;
          continue;
        }

        dataset.desk_sessions.push({
          session_id_hash: hashId,
          expires_at: expiresAt,
          created_at: createdAt,
        });
      }
      eligibleCounts.desk_sessions = dataset.desk_sessions.length;
    }

    // 6. portal_sessions
    if (existingTables.has('portal_sessions')) {
      const rows = db
        .prepare('SELECT * FROM portal_sessions ORDER BY session_id_hash ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.portal_sessions = rows.length;

      for (const raw of rows) {
        const hashId = normalizeRequiredString(raw.session_id_hash)?.trim();
        const pk = hashId ? `psid:${hashId.slice(0, 12)}` : '<missing-sid>';
        const accountId = normalizeRequiredString(raw.account_id)?.trim();
        const role = normalizeRequiredString(raw.role);
        const expiresAt = normalizeSafeInt(raw.expires_at);
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!hashId || hashId.length < 32 || !accountId || !role || !VALID_ACCOUNT_ROLES.has(role) || expiresAt === null || expiresAt <= 0 || !createdAt) {
          rejects.push({ table: 'portal_sessions', primaryKey: pk, reasonCode: 'INVALID_SESSION_ROW', detail: 'Invalid portal session metadata.' });
          continue;
        }

        const parentAccount = portalAccountStates.get(accountId);
        if (!parentAccount) {
          rejects.push({ table: 'portal_sessions', primaryKey: pk, reasonCode: 'ORPHAN_PORTAL_SESSION', detail: `Referenced portal_accounts(${accountId}) missing or rejected.` });
          continue;
        }
        if (parentAccount.role !== role) {
          rejects.push({ table: 'portal_sessions', primaryKey: pk, reasonCode: 'PORTAL_SESSION_ROLE_MISMATCH', detail: `Session role mismatches account ${accountId}.` });
          continue;
        }

        if (!includeExpiredSessions && (expiresAt <= snapshotNowMs || !parentAccount.active)) {
          excludedExpiredSessions.portal_sessions += 1;
          continue;
        }

        dataset.portal_sessions.push({
          session_id_hash: hashId,
          account_id: accountId,
          role: role as NormalizedPortalSessionRow['role'],
          expires_at: expiresAt,
          created_at: createdAt,
        });
      }
      eligibleCounts.portal_sessions = dataset.portal_sessions.length;
    }

    // 7. clinical_records
    const clinicalRecordAppointmentById = new Map<string, string>();
    if (existingTables.has('clinical_records')) {
      const rows = db
        .prepare('SELECT * FROM clinical_records ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.clinical_records = rows.length;

      const seenAppointments = new Set<string>();
      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const appointmentId = normalizeRequiredString(raw.appointment_id)?.trim();
        const patientName = normalizeRequiredString(raw.patient_name);
        const patientPhone = normalizeRequiredString(raw.patient_phone);
        const followUpRaw = normalizeOptionalString(raw.follow_up_date);
        const followUpDate = followUpRaw ? followUpRaw.trim() || null : null;
        const updatedByAccountId = normalizeRequiredString(raw.updated_by_account_id)?.trim();
        const updatedByName = normalizeRequiredString(raw.updated_by_name)?.trim();
        const createdAt = normalizeIsoTimestamp(raw.created_at);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!id || !appointmentId || !patientName?.trim() || !patientPhone?.trim() || !updatedByAccountId || !updatedByName) {
          rejects.push({ table: 'clinical_records', primaryKey: pk, reasonCode: 'MISSING_REQUIRED_FIELDS', detail: 'Missing required clinical record text or actor fields.' });
          continue;
        }
        if (!validAppointmentIds.has(appointmentId)) {
          rejects.push({ table: 'clinical_records', primaryKey: pk, reasonCode: 'ORPHAN_APPOINTMENT_FK', detail: `Referenced appointments(${appointmentId}) missing or rejected.` });
          continue;
        }
        if (seenAppointments.has(appointmentId)) {
          rejects.push({ table: 'clinical_records', primaryKey: pk, reasonCode: 'DUPLICATE_CLINICAL_APPOINTMENT', detail: `Duplicate clinical record for appointment ${appointmentId}.` });
          continue;
        }
        if (followUpDate !== null && !isValidStrictIsoDate(followUpDate)) {
          rejects.push({ table: 'clinical_records', primaryKey: pk, reasonCode: 'INVALID_FOLLOW_UP_DATE', detail: 'follow_up_date failed YYYY-MM-DD check.' });
          continue;
        }
        if (!createdAt || !updatedAt) {
          rejects.push({ table: 'clinical_records', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at or updated_at.' });
          continue;
        }

        seenAppointments.add(appointmentId);
        clinicalRecordAppointmentById.set(id, appointmentId);
        dataset.clinical_records.push({
          id,
          appointment_id: appointmentId,
          patient_name: patientName,
          patient_phone: patientPhone,
          chief_complaint: typeof raw.chief_complaint === 'string' ? raw.chief_complaint : '',
          clinical_notes: typeof raw.clinical_notes === 'string' ? raw.clinical_notes : '',
          treatment_plan: typeof raw.treatment_plan === 'string' ? raw.treatment_plan : '',
          follow_up_date: followUpDate,
          updated_by_account_id: updatedByAccountId,
          updated_by_name: updatedByName,
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.clinical_records = dataset.clinical_records.length;
    }

    // 8. payments
    const validPaymentIds = new Set<string>();
    if (existingTables.has('payments')) {
      const rows = db
        .prepare('SELECT * FROM payments ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.payments = rows.length;

      const seenReceipts = new Set<string>();
      const seenIdempotencyKeys = new Set<string>();

      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const receiptNumber = normalizeRequiredString(raw.receipt_number)?.trim();
        const appointmentId = normalizeRequiredString(raw.appointment_id)?.trim();
        const patientName = normalizeRequiredString(raw.patient_name);
        const appointmentDate = raw.appointment_date;
        const treatmentDescription = normalizeRequiredString(raw.treatment_description)?.trim();
        const totalBillPaise = normalizeSafeInt(raw.total_bill_paise);
        const amountPaidPaise = normalizeSafeInt(raw.amount_paid_paise);
        const outstandingPaise = normalizeSafeInt(raw.outstanding_balance_paise);
        const paymentMode = normalizeRequiredString(raw.payment_mode);
        const paymentStatus = normalizeRequiredString(raw.payment_status);
        const confirmedReceived = normalizeBooleanFlag(raw.confirmed_received);
        const paymentAt = normalizeIsoTimestamp(raw.payment_at);
        const recordedByAccountId = normalizeRequiredString(raw.recorded_by_account_id)?.trim();
        const recordedByName = normalizeRequiredString(raw.recorded_by_name)?.trim();
        const recordedByRole = normalizeRequiredString(raw.recorded_by_role);
        const refundedPaise = normalizeSafeInt(raw.refunded_paise);
        const idempRaw = normalizeOptionalString(raw.idempotency_key);
        const idempotencyKey = idempRaw ? idempRaw.trim() || null : null;
        const createdAt = normalizeIsoTimestamp(raw.created_at);
        const updatedAt = normalizeIsoTimestamp(raw.updated_at);

        if (!id || !receiptNumber || !appointmentId || !patientName?.trim() || !treatmentDescription || !recordedByAccountId || !recordedByName) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'MISSING_PAYMENT_FIELDS', detail: 'Missing required payment metadata.' });
          continue;
        }
        if (!validAppointmentIds.has(appointmentId)) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'ORPHAN_APPOINTMENT_FK', detail: `Referenced appointments(${appointmentId}) missing or rejected.` });
          continue;
        }
        if (!isValidStrictIsoDate(appointmentDate)) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_APPOINTMENT_DATE', detail: 'appointment_date failed YYYY-MM-DD check.' });
          continue;
        }
        if (
          totalBillPaise === null ||
          totalBillPaise <= 0 ||
          amountPaidPaise === null ||
          amountPaidPaise < 0 ||
          outstandingPaise === null ||
          outstandingPaise < 0 ||
          refundedPaise === null ||
          refundedPaise < 0 ||
          refundedPaise > amountPaidPaise
        ) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_PAISE_AMOUNTS', detail: 'Invalid integer paise amount or refund exceeds paid amount.' });
          continue;
        }
        if (
          !paymentMode ||
          !VALID_PAYMENT_MODES.has(paymentMode) ||
          !paymentStatus ||
          !VALID_PAYMENT_STATUSES.has(paymentStatus) ||
          !recordedByRole ||
          !VALID_PORTAL_ROLES.has(recordedByRole)
        ) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_PAYMENT_ENUM', detail: 'Invalid payment_mode, payment_status, or recorded_by_role.' });
          continue;
        }
        if (confirmedReceived === null || !paymentAt || !createdAt || !updatedAt) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_BOOL_OR_TS', detail: 'Invalid confirmed_received or timestamps.' });
          continue;
        }
        if (paymentStatus === 'Pending' && (amountPaidPaise > 0 || confirmedReceived)) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_PENDING_PAYMENT', detail: 'Pending invoice cannot mark funds received or paid > 0.' });
          continue;
        }
        if (paymentStatus === 'Refunded' && refundedPaise !== amountPaidPaise) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'INVALID_REFUNDED_STATE', detail: 'Fully Refunded status requires refunded_paise == amount_paid_paise.' });
          continue;
        }
        if (seenReceipts.has(receiptNumber)) {
          rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'DUPLICATE_RECEIPT_NUMBER', detail: `Duplicate receipt_number ${receiptNumber}.` });
          continue;
        }
        seenReceipts.add(receiptNumber);

        if (idempotencyKey) {
          if (seenIdempotencyKeys.has(idempotencyKey)) {
            rejects.push({ table: 'payments', primaryKey: pk, reasonCode: 'DUPLICATE_IDEMPOTENCY_KEY', detail: 'Duplicate payment idempotency_key.' });
            continue;
          }
          seenIdempotencyKeys.add(idempotencyKey);
        }

        validPaymentIds.add(id);
        dataset.payments.push({
          id,
          receipt_number: receiptNumber,
          appointment_id: appointmentId,
          patient_name: patientName,
          appointment_date: appointmentDate,
          treatment_description: treatmentDescription,
          total_bill_paise: totalBillPaise,
          amount_paid_paise: amountPaidPaise,
          outstanding_balance_paise: outstandingPaise,
          payment_mode: paymentMode as NormalizedPaymentRow['payment_mode'],
          payment_status: paymentStatus as NormalizedPaymentRow['payment_status'],
          transaction_ref: typeof raw.transaction_ref === 'string' ? raw.transaction_ref : '',
          confirmed_received: confirmedReceived,
          payment_at: paymentAt,
          recorded_by_account_id: recordedByAccountId,
          recorded_by_name: recordedByName,
          recorded_by_role: recordedByRole as NormalizedPaymentRow['recorded_by_role'],
          refunded_paise: refundedPaise,
          idempotency_key: idempotencyKey,
          created_at: createdAt,
          updated_at: updatedAt,
        });
      }
      eligibleCounts.payments = dataset.payments.length;
    }

    // 9. payment_audit_log
    if (existingTables.has('payment_audit_log')) {
      const rows = db
        .prepare('SELECT * FROM payment_audit_log ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.payment_audit_log = rows.length;

      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const paymentId = normalizeRequiredString(raw.payment_id)?.trim();
        const action = normalizeRequiredString(raw.action);
        const actorAccountId = normalizeRequiredString(raw.actor_account_id)?.trim();
        const actorUsername = normalizeRequiredString(raw.actor_username)?.trim();
        const actorRole = normalizeRequiredString(raw.actor_role);
        const detailsJson = normalizeRequiredString(raw.details_json);
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!id || !paymentId || !actorAccountId || !actorUsername || detailsJson === null) {
          rejects.push({ table: 'payment_audit_log', primaryKey: pk, reasonCode: 'MISSING_AUDIT_FIELDS', detail: 'Missing required payment_audit_log fields.' });
          continue;
        }
        if (!validPaymentIds.has(paymentId)) {
          rejects.push({ table: 'payment_audit_log', primaryKey: pk, reasonCode: 'ORPHAN_PAYMENT_FK', detail: `Referenced payments(${paymentId}) missing or rejected.` });
          continue;
        }
        if (!action || !VALID_AUDIT_ACTIONS.has(action) || !actorRole || !VALID_PORTAL_ROLES.has(actorRole)) {
          rejects.push({ table: 'payment_audit_log', primaryKey: pk, reasonCode: 'INVALID_AUDIT_ENUM', detail: 'Invalid audit action or actor_role.' });
          continue;
        }
        try {
          const parsedDetails = JSON.parse(detailsJson) as unknown;
          if (!parsedDetails || typeof parsedDetails !== 'object' || Array.isArray(parsedDetails)) {
            throw new Error('Non-object JSON');
          }
        } catch {
          rejects.push({ table: 'payment_audit_log', primaryKey: pk, reasonCode: 'INVALID_DETAILS_JSON', detail: 'details_json is not a valid JSON object.' });
          continue;
        }
        if (!createdAt) {
          rejects.push({ table: 'payment_audit_log', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at.' });
          continue;
        }

        dataset.payment_audit_log.push({
          id,
          payment_id: paymentId,
          action: action as NormalizedPaymentAuditRow['action'],
          actor_account_id: actorAccountId,
          actor_username: actorUsername,
          actor_role: actorRole as NormalizedPaymentAuditRow['actor_role'],
          details_json: detailsJson,
          created_at: createdAt,
        });
      }
      eligibleCounts.payment_audit_log = dataset.payment_audit_log.length;
    }

    // 10. Phase 3 audit history. These tables are optional for pre-0006 SQLite sources.
    if (existingTables.has('clinical_record_audit_log')) {
      const rows = db
        .prepare('SELECT * FROM clinical_record_audit_log ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.clinical_record_audit_log = rows.length;
      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const clinicalRecordId = normalizeRequiredString(raw.clinical_record_id)?.trim();
        const appointmentId = normalizeRequiredString(raw.appointment_id)?.trim();
        const previousSnapshotRaw = normalizeOptionalString(raw.previous_snapshot_json);
        const previousSnapshot = previousSnapshotRaw === null ? null : previousSnapshotRaw;
        const newSnapshot = normalizeRequiredString(raw.new_snapshot_json);
        const actorAccountId = normalizeRequiredString(raw.actor_account_id)?.trim();
        const actorName = normalizeRequiredString(raw.actor_name)?.trim();
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!id || !clinicalRecordId || !appointmentId || !newSnapshot || !actorAccountId || !actorName) {
          rejects.push({ table: 'clinical_record_audit_log', primaryKey: pk, reasonCode: 'MISSING_AUDIT_FIELDS', detail: 'Missing required clinical record audit fields.' });
          continue;
        }
        if (clinicalRecordAppointmentById.get(clinicalRecordId) !== appointmentId) {
          rejects.push({ table: 'clinical_record_audit_log', primaryKey: pk, reasonCode: 'ORPHAN_CLINICAL_RECORD_FK', detail: 'Referenced clinical record or matching appointment is missing or rejected.' });
          continue;
        }
        const isSnapshotObject = (value: string | null) => {
          if (value === null) return true;
          try {
            const parsed = JSON.parse(value) as unknown;
            return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed));
          } catch {
            return false;
          }
        };
        if (!isSnapshotObject(previousSnapshot) || !isSnapshotObject(newSnapshot)) {
          rejects.push({ table: 'clinical_record_audit_log', primaryKey: pk, reasonCode: 'INVALID_SNAPSHOT_JSON', detail: 'Clinical audit snapshots must be valid JSON objects or null.' });
          continue;
        }
        if (!createdAt) {
          rejects.push({ table: 'clinical_record_audit_log', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at.' });
          continue;
        }
        dataset.clinical_record_audit_log.push({
          id,
          clinical_record_id: clinicalRecordId,
          appointment_id: appointmentId,
          previous_snapshot_json: previousSnapshot,
          new_snapshot_json: newSnapshot,
          actor_account_id: actorAccountId,
          actor_name: actorName,
          created_at: createdAt,
        });
      }
      eligibleCounts.clinical_record_audit_log = dataset.clinical_record_audit_log.length;
    }

    if (existingTables.has('appointment_audit_log')) {
      const rows = db
        .prepare('SELECT * FROM appointment_audit_log ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.appointment_audit_log = rows.length;
      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const appointmentId = normalizeRequiredString(raw.appointment_id)?.trim();
        const action = normalizeRequiredString(raw.action);
        const previousStatus = normalizeRequiredString(raw.previous_status);
        const nextStatus = normalizeRequiredString(raw.next_status);
        const actorId = normalizeRequiredString(raw.actor_id)?.trim();
        const actorName = normalizeRequiredString(raw.actor_name)?.trim();
        const actorRole = normalizeRequiredString(raw.actor_role);
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!id || !appointmentId || !actorId || !actorName) {
          rejects.push({ table: 'appointment_audit_log', primaryKey: pk, reasonCode: 'MISSING_AUDIT_FIELDS', detail: 'Missing required appointment audit fields.' });
          continue;
        }
        if (!validAppointmentIds.has(appointmentId)) {
          rejects.push({ table: 'appointment_audit_log', primaryKey: pk, reasonCode: 'ORPHAN_APPOINTMENT_FK', detail: `Referenced appointments(${appointmentId}) missing or rejected.` });
          continue;
        }
        if (
          !action || !VALID_APPOINTMENT_AUDIT_ACTIONS.has(action) ||
          !previousStatus || !VALID_APPOINTMENT_STATUSES.has(previousStatus) ||
          !nextStatus || !VALID_APPOINTMENT_STATUSES.has(nextStatus) ||
          !actorRole || !VALID_APPOINTMENT_AUDIT_ROLES.has(actorRole)
        ) {
          rejects.push({ table: 'appointment_audit_log', primaryKey: pk, reasonCode: 'INVALID_AUDIT_ENUM', detail: 'Invalid appointment action, status, or actor role.' });
          continue;
        }
        if (!createdAt) {
          rejects.push({ table: 'appointment_audit_log', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at.' });
          continue;
        }
        dataset.appointment_audit_log.push({
          id,
          appointment_id: appointmentId,
          action: action as NormalizedAppointmentAuditRow['action'],
          previous_status: previousStatus as NormalizedAppointmentAuditRow['previous_status'],
          next_status: nextStatus as NormalizedAppointmentAuditRow['next_status'],
          actor_id: actorId,
          actor_name: actorName,
          actor_role: actorRole as NormalizedAppointmentAuditRow['actor_role'],
          created_at: createdAt,
        });
      }
      eligibleCounts.appointment_audit_log = dataset.appointment_audit_log.length;
    }

    if (existingTables.has('portal_account_audit_log')) {
      const rows = db
        .prepare('SELECT * FROM portal_account_audit_log ORDER BY id ASC')
        .all() as Array<Record<string, unknown>>;
      tableCounts.portal_account_audit_log = rows.length;
      for (const raw of rows) {
        const pk = redactPk(raw.id);
        const id = normalizeRequiredString(raw.id)?.trim();
        const actorAccountId = normalizeRequiredString(raw.actor_account_id)?.trim();
        const actorName = normalizeRequiredString(raw.actor_name)?.trim();
        const targetAccountId = normalizeRequiredString(raw.target_account_id)?.trim();
        const action = normalizeRequiredString(raw.action);
        const createdAt = normalizeIsoTimestamp(raw.created_at);

        if (!id || !actorAccountId || !actorName || !targetAccountId) {
          rejects.push({ table: 'portal_account_audit_log', primaryKey: pk, reasonCode: 'MISSING_AUDIT_FIELDS', detail: 'Missing required portal account audit fields.' });
          continue;
        }
        if (!portalAccountStates.has(actorAccountId) || !portalAccountStates.has(targetAccountId)) {
          rejects.push({ table: 'portal_account_audit_log', primaryKey: pk, reasonCode: 'ORPHAN_PORTAL_ACCOUNT_FK', detail: 'Referenced actor or target portal account is missing or rejected.' });
          continue;
        }
        if (!action || !VALID_PORTAL_ACCOUNT_AUDIT_ACTIONS.has(action)) {
          rejects.push({ table: 'portal_account_audit_log', primaryKey: pk, reasonCode: 'INVALID_AUDIT_ENUM', detail: 'Invalid portal account audit action.' });
          continue;
        }
        if (!createdAt) {
          rejects.push({ table: 'portal_account_audit_log', primaryKey: pk, reasonCode: 'INVALID_TIMESTAMP', detail: 'Unparseable created_at.' });
          continue;
        }
        dataset.portal_account_audit_log.push({
          id,
          actor_account_id: actorAccountId,
          actor_name: actorName,
          target_account_id: targetAccountId,
          action: action as NormalizedPortalAccountAuditRow['action'],
          created_at: createdAt,
        });
      }
      eligibleCounts.portal_account_audit_log = dataset.portal_account_audit_log.length;
    }

    const ok = rejects.length === 0 && missingTables.length === 0;
    const report: ValidationReport = {
      ok,
      snapshot,
      tableCounts,
      eligibleCounts,
      excludedExpiredSessions,
      rejects,
      duplicateSlotConflicts,
      duplicateAccountConflicts,
      missingTables,
    };

    return { report, dataset };
  } finally {
    db.close();
  }
}

export function writeRedactedRejectLog(
  rejectLogPath: string,
  rejects: RejectedRecordEntry[],
): void {
  const dir = path.dirname(rejectLogPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const lines = rejects.map((r) =>
    JSON.stringify({
      table: r.table,
      primaryKey: sanitizeLogMessage(r.primaryKey),
      reasonCode: r.reasonCode,
      detail: sanitizeLogMessage(r.detail),
    }),
  );
  const tmpPath = `${rejectLogPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, lines.length > 0 ? `${lines.join('\n')}\n` : '', {
    encoding: 'utf8',
    mode: 0o600,
  });
  fs.renameSync(tmpPath, rejectLogPath);
}
