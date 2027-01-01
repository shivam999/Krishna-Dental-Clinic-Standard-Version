import crypto from 'node:crypto';
import { executePgQuery, type PgPoolLike } from '../../pgConnection.ts';
import type { PgQueryable, PgQueryResultRow } from '../../pgSchemaVerify.ts';
import {
  DatabaseTransactionError,
  DuplicatePaymentError,
  PaymentValidationError,
} from '../errors/DatabaseErrors.ts';
import type { PortalRepository } from '../interfaces/PortalRepository.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import {
  toIsoTimestampString,
  toSafeEpochMillis,
  type EpochMillis,
} from '../types/database.types.ts';
import {
  inrToPaise,
  paiseToInr,
  type AppointmentBillingSnapshot,
  type CollectionSummary,
  type CorrectPaymentInput,
  type CreatePaymentInput,
  type PatientSummary,
  type PaymentAuditAction,
  type PaymentAuditEntry,
  type PaymentFilterOptions,
  type PaymentMode,
  type PaymentMutationResult,
  type PaymentRecord,
  type PaymentStatus,
  type ProcessPaymentRefundInput,
} from '../types/payment.types.ts';
import type {
  AppointmentAuditInput,
  AppointmentAuditEntry,
  PortalAccountAuditEntry,
  ClaimLocalDevPortalAccountInput,
  ClaimLocalDevPortalAccountResult,
  ClinicalRecord,
  ConfiguredPortalAccountSeed,
  PortalAccountMfaState,
  PortalAccountPublic,
  PortalAuthResult,
  PortalPermissions,
  PortalRole,
  PortalRoleSetupMode,
  PortalSessionResolution,
  UpsertClinicalRecordInput,
  ManagedPortalAccountInput,
} from '../types/portal.types.ts';
import { resolvePgExecutor, runWithPgExecutor } from './PostgresTransactionContext.ts';
import {
  hashPasswordScrypt,
  validateNoSensitivePaymentSecrets,
  verifyScryptPasscodeHash,
} from './postgresCryptoHelpers.ts';
import { mapPostgresError } from './postgresErrorMapper.ts';
import { MANAGED_ENV_PORTAL_ACCOUNT_IDS } from '../portalSeedConfig.ts';

interface PgPortalAccountRow extends PgQueryResultRow {
  id: string;
  role: string;
  username: string;
  email: string | null;
  display_name: string;
  password_hash: string;
  permissions_json: string;
  active: boolean;
  totp_enabled?: boolean;
  totp_secret_enc?: string | null;
  totp_last_step?: number | string;
  mfa_recovery_hashes_json?: string;
  mfa_pending_secret_enc?: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PgClinicalRecordRow extends PgQueryResultRow {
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
  created_at: Date | string;
  updated_at: Date | string;
}

interface PgPaymentRow extends PgQueryResultRow {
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
  confirmed_received: boolean;
  payment_at: Date | string;
  recorded_by_account_id: string;
  recorded_by_name: string;
  recorded_by_role: string;
  refunded_paise: number;
  idempotency_key: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface PgPaymentAuditRow extends PgQueryResultRow {
  id: string;
  payment_id: string;
  action: string;
  actor_account_id: string;
  actor_username: string;
  actor_role: string;
  details_json: string;
  created_at: Date | string;
}

function defaultPermissionsForRole(
  role: PortalRole,
  env: Record<string, string | undefined> = process.env,
): PortalPermissions {
  if (role === 'staff') {
    return {
      canRecordPayments: true,
      canEditPayments: true,
      canRefundPayments: false,
      canManageAppointments: true,
      canEditClinicalNotes: false,
    };
  }
  if (role === 'admin') {
    return {
      canRecordPayments: false,
      canEditPayments: false,
      canRefundPayments: false,
      canManageAppointments: false,
      canEditClinicalNotes: false,
    };
  }
  const allowDoctorPayments = env.DOCTOR_PAYMENT_WRITE_ENABLED?.trim() === 'true';
  return {
    canRecordPayments: allowDoctorPayments,
    canEditPayments: allowDoctorPayments,
    canRefundPayments: allowDoctorPayments,
    canManageAppointments: true,
    canEditClinicalNotes: true,
  };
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
  row: PgPortalAccountRow,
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

function mapClinicalRow(row: PgClinicalRecordRow): ClinicalRecord {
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
    createdAt: toIsoTimestampString(row.created_at, 'clinical_records.created_at'),
    updatedAt: toIsoTimestampString(row.updated_at, 'clinical_records.updated_at'),
  };
}

function mapPaymentRow(row: PgPaymentRow): PaymentRecord {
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
    totalBill: paiseToInr(Number(row.total_bill_paise)),
    amountPaid: paiseToInr(Number(row.amount_paid_paise)),
    outstandingBalance: paiseToInr(Number(row.outstanding_balance_paise)),
    paymentMode: mode,
    paymentStatus: status,
    transactionRef: row.transaction_ref || '',
    confirmedReceived: Boolean(row.confirmed_received),
    paymentAt: toIsoTimestampString(row.payment_at, 'payments.payment_at'),
    recordedByAccountId: row.recorded_by_account_id,
    recordedByName: row.recorded_by_name,
    recordedByRole,
    refundedAmount: paiseToInr(Number(row.refunded_paise)),
    createdAt: toIsoTimestampString(row.created_at, 'payments.created_at'),
    updatedAt: toIsoTimestampString(row.updated_at, 'payments.updated_at'),
  };
}

function mapAuditRow(row: PgPaymentAuditRow): PaymentAuditEntry {
  let details: Record<string, unknown> = {};
  try {
    details = JSON.parse(row.details_json) as Record<string, unknown>;
  } catch {
    details = {};
  }
  const action: PaymentAuditAction =
    row.action === 'corrected' || row.action === 'refunded' ? row.action : 'created';
  return {
    id: row.id,
    paymentId: row.payment_id,
    action,
    actorAccountId: row.actor_account_id,
    actorUsername: row.actor_username,
    actorRole: row.actor_role === 'doctor' ? 'doctor' : 'staff',
    details,
    createdAt: toIsoTimestampString(row.created_at, 'payment_audit_log.created_at'),
  };
}

function generateReceiptNumber(paymentAtIso: string): string {
  const datePart = paymentAtIso.slice(0, 10).replace(/-/g, '') || '20260101';
  const suffix = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `KDC-RCP-${datePart}-${suffix}`;
}

function addOneUtcDayIso(dateIso: string): string {
  const [y, m, d] = dateIso.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(
    next.getUTCDate(),
  ).padStart(2, '0')}`;
}

export class PostgresPortalRepository implements PortalRepository {
  constructor(
    private readonly getPool: () => PgPoolLike,
    private readonly boundTx?: TransactionContext,
    private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  private resolveEffectiveTx(tx?: TransactionContext): TransactionContext | undefined {
    if (this.boundTx !== undefined && tx !== undefined && tx !== this.boundTx) {
      throw new DatabaseTransactionError(
        'Mismatched transaction context passed to transaction-bound portal repository.',
      );
    }
    return tx ?? this.boundTx;
  }

  private getExecutor(tx?: TransactionContext): PgQueryable {
    return resolvePgExecutor(this.getPool(), this.resolveEffectiveTx(tx));
  }

  async syncConfiguredPortalAccounts(
    seeds: ConfiguredPortalAccountSeed[],
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        for (const seed of seeds) {
          const passwordHash = hashPasswordScrypt(seed.password);
          await executePgQuery(
            client,
            `INSERT INTO public.portal_accounts (
               id, role, username, email, display_name, password_hash,
               permissions_json, active, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW(), NOW())
             ON CONFLICT (id) DO UPDATE SET
               role = EXCLUDED.role,
               username = EXCLUDED.username,
               email = EXCLUDED.email,
               display_name = EXCLUDED.display_name,
               password_hash = EXCLUDED.password_hash,
               permissions_json = EXCLUDED.permissions_json,
               active = TRUE,
               updated_at = NOW()`,
            [
              seed.id,
              seed.role,
              seed.username,
              seed.email ?? null,
              seed.displayName,
              passwordHash,
              JSON.stringify(seed.permissions ?? defaultPermissionsForRole(seed.role, this.env)),
            ],
          );
        }

        const activeSeedIds = new Set(seeds.map((seed) => seed.id));
        const managedIdsToDeactivate = MANAGED_ENV_PORTAL_ACCOUNT_IDS.filter(
          (id) => !activeSeedIds.has(id),
        );
        if (managedIdsToDeactivate.length > 0) {
          await executePgQuery(
            client,
            `UPDATE public.portal_accounts
             SET active = FALSE, updated_at = NOW()
             WHERE id = ANY($1) AND active = TRUE`,
            [managedIdsToDeactivate],
          );
          await executePgQuery(
            client,
            `DELETE FROM public.portal_sessions
             WHERE account_id = ANY($1)`,
            [managedIdsToDeactivate],
          );
        }
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getPortalRoleSetupMode(
    role: PortalRole,
    isProduction: boolean,
    envConfiguredForRole: boolean,
    tx?: TransactionContext,
  ): Promise<PortalRoleSetupMode> {
    if (envConfiguredForRole) return 'configured';
    if (isProduction) return 'locked';

    try {
      const rows = await executePgQuery<{ id: string }>(
        this.getExecutor(tx),
        'SELECT id FROM public.portal_accounts WHERE role = $1 AND active = TRUE LIMIT 1',
        [role],
      );
      return rows.length > 0 ? 'configured' : 'unclaimed';
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async claimLocalDevPortalAccount(
    input: ClaimLocalDevPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<ClaimLocalDevPortalAccountResult> {
    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        await executePgQuery(client, 'SELECT pg_advisory_xact_lock(3, hashtext($1))', [input.role]);

        const existingRole = await executePgQuery<{ id: string }>(
          client,
          'SELECT id FROM public.portal_accounts WHERE role = $1 AND active = TRUE LIMIT 1',
          [input.role],
        );
        if (existingRole.length > 0) {
          return { ok: false, reason: 'ALREADY_CLAIMED' };
        }

        const id = `acct-dev-${input.role}`;
        const defaultDisplay =
          input.role === 'doctor' ? 'Dr. Saravan Kumar Vemula, BDS' : 'Clinic Front Desk Staff';
        const passwordHash = hashPasswordScrypt(input.password);

        await executePgQuery(client, 'SAVEPOINT kdc_claim_portal_acct');
        try {
          const rows = await executePgQuery<PgPortalAccountRow>(
            client,
            `INSERT INTO public.portal_accounts (
               id, role, username, email, display_name, password_hash,
               permissions_json, active, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW(), NOW())
             RETURNING *`,
            [
              id,
              input.role,
              input.username,
              input.email ?? null,
              input.displayName || defaultDisplay,
              passwordHash,
              JSON.stringify(defaultPermissionsForRole(input.role, this.env)),
            ],
          );
          await executePgQuery(client, 'RELEASE SAVEPOINT kdc_claim_portal_acct');
          return { ok: true, account: mapAccountRow(rows[0], this.env) };
        } catch (insertErr) {
          await executePgQuery(
            client,
            'ROLLBACK TO SAVEPOINT kdc_claim_portal_acct; RELEASE SAVEPOINT kdc_claim_portal_acct',
          ).catch(() => {});
          const pgErr = insertErr as { code?: unknown };
          if (pgErr?.code === '23505') {
            return { ok: false, reason: 'CONFLICT' };
          }
          throw insertErr;
        }
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async authenticatePortalAccount(
    expectedRole: PortalRole,
    identifier: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<PortalAuthResult> {
    const cleanId = identifier.trim().toLowerCase();
    if (!cleanId || !password) {
      return { ok: false, reason: 'INVALID_CREDENTIALS' };
    }

    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `SELECT * FROM public.portal_accounts
         WHERE active = TRUE
           AND (LOWER(username) = $1 OR (email IS NOT NULL AND LOWER(email) = $1))
         LIMIT 1`,
        [cleanId],
      );
      const row = rows[0];
      if (!row || !verifyScryptPasscodeHash(password, row.password_hash)) {
        return { ok: false, reason: 'INVALID_CREDENTIALS' };
      }

      const mapped = mapAccountRow(row, this.env);
      if (mapped.role !== expectedRole) {
        return { ok: false, reason: 'WRONG_PORTAL', actualRole: mapped.role };
      }

      return { ok: true, account: mapped };
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getPortalAccountById(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.portal_accounts WHERE id = $1 AND active = TRUE',
        [accountId],
      );
      return rows[0] ? mapAccountRow(rows[0], this.env) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async updatePortalAccountPermissions(
    accountId: string,
    permissions: Partial<PortalPermissions>,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        const rows = await executePgQuery<PgPortalAccountRow>(
          client,
          'SELECT * FROM public.portal_accounts WHERE id = $1 AND active = TRUE FOR UPDATE',
          [accountId],
        );
        const row = rows[0];
        if (!row) return null;

        const role: PortalRole = row.role === 'doctor' || row.role === 'admin' ? row.role : 'staff';
        const merged = {
          ...parsePermissions(role, row.permissions_json, this.env),
          ...permissions,
        };
        if (role === 'staff') {
          merged.canEditClinicalNotes = false;
        }

        const updated = await executePgQuery<PgPortalAccountRow>(
          client,
          `UPDATE public.portal_accounts
           SET permissions_json = $1, updated_at = NOW()
           WHERE id = $2
           RETURNING *`,
          [JSON.stringify(merged), accountId],
        );
        return updated[0] ? mapAccountRow(updated[0], this.env) : null;
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listPortalAccounts(tx?: TransactionContext): Promise<PortalAccountPublic[]> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.portal_accounts WHERE active = TRUE ORDER BY role, LOWER(username)',
      );
      return rows.map((row) => mapAccountRow(row, this.env));
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async appendPortalAccountAudit(
    input: Omit<PortalAccountAuditEntry, 'id' | 'createdAt'>,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        `INSERT INTO public.portal_account_audit_log (
          id, actor_account_id, actor_name, target_account_id, action, created_at
        ) VALUES ($1, $2, $3, $4, $5, NOW())`,
        [
          `paa-${crypto.randomBytes(8).toString('hex')}`,
          input.actorAccountId,
          input.actorName,
          input.targetAccountId,
          input.action,
        ],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listPortalAccountAudit(tx?: TransactionContext): Promise<PortalAccountAuditEntry[]> {
    try {
      const rows = await executePgQuery<PgQueryResultRow & {
        id: string;
        actor_account_id: string;
        actor_name: string;
        target_account_id: string;
        action: string;
        created_at: Date | string;
      }>(
        this.getExecutor(tx),
        `SELECT id, actor_account_id, actor_name, target_account_id, action, created_at
         FROM public.portal_account_audit_log
         ORDER BY created_at DESC LIMIT 100`,
      );
      return rows.map((row) => ({
        id: row.id,
        actorAccountId: row.actor_account_id,
        actorName: row.actor_name,
        targetAccountId: row.target_account_id,
        action: row.action as PortalAccountAuditEntry['action'],
        createdAt: toIsoTimestampString(row.created_at, 'portal_account_audit_log.created_at'),
      }));
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async createManagedPortalAccount(
    input: ManagedPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `INSERT INTO public.portal_accounts (
          id, role, username, email, display_name, password_hash,
          permissions_json, active, created_at, updated_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, TRUE, NOW(), NOW())
        RETURNING *`,
        [
          `acct-${crypto.randomBytes(10).toString('hex')}`,
          input.role,
          input.username,
          input.email ?? null,
          input.displayName,
          hashPasswordScrypt(input.password),
          JSON.stringify(input.permissions),
        ],
      );
      return mapAccountRow(rows[0], this.env);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async setPortalAccountActive(
    accountId: string,
    active: boolean,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        const rows = await executePgQuery<PgPortalAccountRow>(
          client,
          `UPDATE public.portal_accounts
           SET active = $1, updated_at = NOW()
           WHERE id = $2
           RETURNING *`,
          [active, accountId],
        );
        if (!rows[0]) return null;
        if (!active) {
          await executePgQuery(client, 'DELETE FROM public.portal_sessions WHERE account_id = $1', [accountId]);
          return null;
        }
        return mapAccountRow(rows[0], this.env);
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getPortalAccountMfaState(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountMfaState | null> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `SELECT id, role, username, display_name, totp_enabled, totp_secret_enc,
                totp_last_step, mfa_recovery_hashes_json, mfa_pending_secret_enc
         FROM public.portal_accounts
         WHERE id = $1 AND active = TRUE`,
        [accountId],
      );
      const row = rows[0];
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
      const rawStep = row.totp_last_step;
      const totpLastStep =
        typeof rawStep === 'number'
          ? rawStep
          : typeof rawStep === 'string' && /^-?\d+$/.test(rawStep)
            ? Number(rawStep)
            : -1;

      return {
        accountId: row.id,
        role,
        username: row.username,
        displayName: row.display_name,
        mfaEnabled: Boolean(row.totp_enabled),
        totpSecretEnc: row.totp_secret_enc ?? null,
        totpLastStep,
        recoveryHashes,
        pendingSecretEnc: row.mfa_pending_secret_enc ?? null,
      };
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async verifyPortalAccountPassword(
    accountId: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      if (!password) return false;
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        'SELECT password_hash FROM public.portal_accounts WHERE id = $1 AND active = TRUE',
        [accountId],
      );
      return Boolean(rows[0]?.password_hash && verifyScryptPasscodeHash(password, rows[0].password_hash));
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async setPendingMfaSecret(
    accountId: string,
    pendingSecretEnc: string | null,
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `UPDATE public.portal_accounts
         SET mfa_pending_secret_enc = $1, updated_at = NOW()
         WHERE id = $2 AND active = TRUE
         RETURNING id`,
        [pendingSecretEnc, accountId],
      );
      return rows.length > 0;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async enablePortalAccountMfa(
    accountId: string,
    totpSecretEnc: string,
    recoveryHashesJson: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `UPDATE public.portal_accounts
         SET totp_enabled = TRUE,
             totp_secret_enc = $1,
             totp_last_step = -1,
             mfa_recovery_hashes_json = $2,
             mfa_pending_secret_enc = NULL,
             updated_at = NOW()
         WHERE id = $3 AND active = TRUE
         RETURNING *`,
        [totpSecretEnc, recoveryHashesJson, accountId],
      );
      return rows[0] ? mapAccountRow(rows[0], this.env) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async updatePortalAccountTotpLastStep(
    accountId: string,
    lastStep: number,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        'UPDATE public.portal_accounts SET totp_last_step = $1, updated_at = NOW() WHERE id = $2',
        [lastStep, accountId],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async consumePortalAccountRecoveryCode(
    accountId: string,
    remainingHashesJson: string,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        'UPDATE public.portal_accounts SET mfa_recovery_hashes_json = $1, updated_at = NOW() WHERE id = $2',
        [remainingHashesJson, accountId],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async disablePortalAccountMfa(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    try {
      const rows = await executePgQuery<PgPortalAccountRow>(
        this.getExecutor(tx),
        `UPDATE public.portal_accounts
         SET totp_enabled = FALSE,
             totp_secret_enc = NULL,
             totp_last_step = -1,
             mfa_recovery_hashes_json = '[]',
             mfa_pending_secret_enc = NULL,
             updated_at = NOW()
         WHERE id = $1 AND active = TRUE
         RETURNING *`,
        [accountId],
      );
      return rows[0] ? mapAccountRow(rows[0], this.env) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async revokeAllPortalSessionsForAccount(
    accountId: string,
    exceptSessionIdHash?: string,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      if (exceptSessionIdHash) {
        await executePgQuery(
          this.getExecutor(tx),
          'DELETE FROM public.portal_sessions WHERE account_id = $1 AND session_id_hash <> $2',
          [accountId, exceptSessionIdHash],
        );
      } else {
        await executePgQuery(
          this.getExecutor(tx),
          'DELETE FROM public.portal_sessions WHERE account_id = $1',
          [accountId],
        );
      }
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async createPortalSessionRecord(
    sessionIdHash: string,
    accountId: string,
    role: PortalRole,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        `INSERT INTO public.portal_sessions (
           session_id_hash, account_id, role, expires_at, created_at
         ) VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (session_id_hash)
         DO UPDATE SET
           account_id = EXCLUDED.account_id,
           role = EXCLUDED.role,
           expires_at = EXCLUDED.expires_at,
           created_at = NOW()`,
        [sessionIdHash, accountId, role, expiresAt],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async resolveActivePortalSession(
    sessionIdHash: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<PortalSessionResolution | null> {
    try {
      const executor = this.getExecutor(tx);
      const sessRows = await executePgQuery<{
        account_id: string;
        role: string;
        expires_at: string | number | bigint;
      }>(
        executor,
        'SELECT account_id, role, expires_at FROM public.portal_sessions WHERE session_id_hash = $1',
        [sessionIdHash],
      );
      const sessionRow = sessRows[0];
      if (!sessionRow) return null;

      const expiresAt = toSafeEpochMillis(sessionRow.expires_at, 'portal_sessions.expires_at');
      if (expiresAt <= nowMs) {
        await executePgQuery(
          executor,
          'DELETE FROM public.portal_sessions WHERE session_id_hash = $1 AND expires_at <= $2',
          [sessionIdHash, nowMs],
        );
        return null;
      }

      const acctRows = await executePgQuery<PgPortalAccountRow>(
        executor,
        'SELECT * FROM public.portal_accounts WHERE id = $1 AND active = TRUE',
        [sessionRow.account_id],
      );
      const accountRow = acctRows[0];
      if (!accountRow) {
        await executePgQuery(
          executor,
          'DELETE FROM public.portal_sessions WHERE session_id_hash = $1',
          [sessionIdHash],
        );
        return null;
      }

      const account = mapAccountRow(accountRow, this.env);
      return { account, role: account.role };
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async revokePortalSessionRecord(
    sessionIdHash: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    try {
      const rows = await executePgQuery<{ session_id_hash: string }>(
        this.getExecutor(tx),
        'DELETE FROM public.portal_sessions WHERE session_id_hash = $1 RETURNING session_id_hash',
        [sessionIdHash],
      );
      return rows.length > 0;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listClinicalRecordsForDate(
    dateIso?: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord[]> {
    try {
      const executor = this.getExecutor(tx);
      const rows = dateIso
        ? await executePgQuery<PgClinicalRecordRow>(
            executor,
            `SELECT cr.*
             FROM public.clinical_records cr
             JOIN public.appointments a ON a.id = cr.appointment_id
             WHERE a.visit_date = $1
             ORDER BY cr.updated_at DESC`,
            [dateIso],
          )
        : await executePgQuery<PgClinicalRecordRow>(
            executor,
            'SELECT * FROM public.clinical_records ORDER BY updated_at DESC LIMIT 200',
          );
      return rows.map(mapClinicalRow);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getClinicalRecordByAppointmentId(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null> {
    try {
      const rows = await executePgQuery<PgClinicalRecordRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.clinical_records WHERE appointment_id = $1',
        [appointmentId],
      );
      return rows[0] ? mapClinicalRow(rows[0]) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async upsertClinicalRecord(
    input: UpsertClinicalRecordInput,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null> {
    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        const apptRows = await executePgQuery<{
          id: string;
          patient_name: string;
          patient_phone: string;
        }>(
          client,
          'SELECT id, patient_name, patient_phone FROM public.appointments WHERE id = $1 FOR UPDATE',
          [input.appointmentId],
        );
        const appt = apptRows[0];
        if (!appt) return null;

        const previousRows = await executePgQuery<PgClinicalRecordRow>(
          client,
          'SELECT * FROM public.clinical_records WHERE appointment_id = $1 FOR UPDATE',
          [appt.id],
        );
        const previous = previousRows[0];

        const id = `clin-${crypto.randomBytes(8).toString('hex')}`;
        const saved = await executePgQuery<PgClinicalRecordRow>(
          client,
          `INSERT INTO public.clinical_records (
             id, appointment_id, patient_name, patient_phone, chief_complaint,
             clinical_notes, treatment_plan, follow_up_date, updated_by_account_id,
             updated_by_name, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
           ON CONFLICT (appointment_id) DO UPDATE SET
             patient_name = EXCLUDED.patient_name,
             patient_phone = EXCLUDED.patient_phone,
             chief_complaint = EXCLUDED.chief_complaint,
             clinical_notes = EXCLUDED.clinical_notes,
             treatment_plan = EXCLUDED.treatment_plan,
             follow_up_date = EXCLUDED.follow_up_date,
             updated_by_account_id = EXCLUDED.updated_by_account_id,
             updated_by_name = EXCLUDED.updated_by_name,
             updated_at = NOW()
           RETURNING *`,
          [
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
          ],
        );
        await executePgQuery(
          client,
          `INSERT INTO public.clinical_record_audit_log (
             id, clinical_record_id, appointment_id, previous_snapshot_json,
             new_snapshot_json, actor_account_id, actor_name, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
          [
            `cra-${crypto.randomBytes(8).toString('hex')}`,
            saved[0].id,
            appt.id,
            previous
              ? JSON.stringify({
                  chiefComplaint: previous.chief_complaint,
                  clinicalNotes: previous.clinical_notes,
                  treatmentPlan: previous.treatment_plan,
                  followUpDate: previous.follow_up_date,
                  updatedByAccountId: previous.updated_by_account_id,
                  updatedByName: previous.updated_by_name,
                })
              : null,
            JSON.stringify({
              chiefComplaint: saved[0].chief_complaint,
              clinicalNotes: saved[0].clinical_notes,
              treatmentPlan: saved[0].treatment_plan,
              followUpDate: saved[0].follow_up_date,
              updatedByAccountId: saved[0].updated_by_account_id,
              updatedByName: saved[0].updated_by_name,
            }),
            input.actor.id,
            input.actor.displayName,
          ],
        );
        return mapClinicalRow(saved[0]);
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async appendAppointmentAudit(input: AppointmentAuditInput, tx?: TransactionContext): Promise<void> {
    try {
      await executePgQuery(
        this.getExecutor(tx),
        `INSERT INTO public.appointment_audit_log (
          id, appointment_id, action, previous_status, next_status,
          actor_id, actor_name, actor_role, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [
          `apa-${crypto.randomBytes(8).toString('hex')}`,
          input.appointmentId,
          input.action,
          input.previousStatus,
          input.nextStatus,
          input.actorId,
          input.actorName,
          input.actorRole,
        ],
      );
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listAppointmentAudit(tx?: TransactionContext): Promise<AppointmentAuditEntry[]> {
    try {
      const rows = await executePgQuery<PgQueryResultRow & {
        id: string;
        appointment_id: string;
        action: string;
        previous_status: string;
        next_status: string;
        actor_id: string;
        actor_name: string;
        actor_role: string;
        created_at: Date | string;
      }>(
        this.getExecutor(tx),
        `SELECT id, appointment_id, action, previous_status, next_status,
                actor_id, actor_name, actor_role, created_at
         FROM public.appointment_audit_log
         ORDER BY created_at DESC LIMIT 200`,
      );
      return rows.map((row) => ({
        id: row.id,
        appointmentId: row.appointment_id,
        action: row.action === 'cancelled' ? 'cancelled' : 'status_changed',
        previousStatus: row.previous_status as AppointmentAuditEntry['previousStatus'],
        nextStatus: row.next_status as AppointmentAuditEntry['nextStatus'],
        actorId: row.actor_id,
        actorName: row.actor_name,
        actorRole: row.actor_role as AppointmentAuditEntry['actorRole'],
        createdAt: toIsoTimestampString(row.created_at, 'appointment_audit_log.created_at'),
      }));
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getAppointmentBillingSnapshot(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<AppointmentBillingSnapshot | null> {
    try {
      const executor = this.getExecutor(tx);
      const apptRows = await executePgQuery<{
        id: string;
        patient_name: string;
        visit_date: string;
        visit_reason: string;
      }>(
        executor,
        'SELECT id, patient_name, visit_date, visit_reason FROM public.appointments WHERE id = $1',
        [appointmentId],
      );
      const appt = apptRows[0];
      if (!appt) return null;

      const payRows = await executePgQuery<{
        total_bill_paise: number;
        amount_paid_paise: number;
        refunded_paise: number;
        confirmed_received: boolean;
      }>(
        executor,
        `SELECT total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
         FROM public.payments
         WHERE appointment_id = $1
         ORDER BY created_at ASC`,
        [appointmentId],
      );

      if (payRows.length === 0) {
        return {
          appointmentId: appt.id,
          patientName: appt.patient_name,
          appointmentDate: appt.visit_date,
          visitReason: appt.visit_reason,
          establishedTotalBill: null,
          totalNetCollected: 0,
          remainingOutstanding: null,
        };
      }

      const billPaise = Number(payRows[0].total_bill_paise);
      const netCollectedPaise = payRows.reduce(
        (sum, r) =>
          sum +
          (r.confirmed_received
            ? Math.max(0, Number(r.amount_paid_paise) - Number(r.refunded_paise))
            : 0),
        0,
      );
      const outstandingPaise = Math.max(0, billPaise - netCollectedPaise);

      return {
        appointmentId: appt.id,
        patientName: appt.patient_name,
        appointmentDate: appt.visit_date,
        visitReason: appt.visit_reason,
        establishedTotalBill: paiseToInr(billPaise),
        totalNetCollected: paiseToInr(netCollectedPaise),
        remainingOutstanding: paiseToInr(outstandingPaise),
      };
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getAppointmentBillingSnapshots(
    appointmentIds: string[],
    tx?: TransactionContext,
  ): Promise<Map<string, AppointmentBillingSnapshot>> {
    const uniqueIds = Array.from(
      new Set(appointmentIds.map((id) => id.trim()).filter(Boolean)),
    );
    const snapshots = new Map<string, AppointmentBillingSnapshot>();
    if (uniqueIds.length === 0) {
      return snapshots;
    }

    try {
      const executor = this.getExecutor(tx);
      const rows = await executePgQuery<{
        id: string;
        patient_name: string;
        visit_date: string;
        visit_reason: string;
        bill_paise: number | string | null;
        net_collected_paise: number | string | null;
        payment_count: number | string | null;
      }>(
        executor,
        `WITH payment_totals AS (
           SELECT
             p.appointment_id,
             (ARRAY_AGG(p.total_bill_paise ORDER BY p.created_at ASC))[1] AS bill_paise,
             SUM(
               CASE
                 WHEN p.confirmed_received THEN GREATEST(0, p.amount_paid_paise - p.refunded_paise)
                 ELSE 0
               END
             )::BIGINT AS net_collected_paise,
             COUNT(*)::INTEGER AS payment_count
           FROM public.payments p
           WHERE p.appointment_id = ANY($1::text[])
           GROUP BY p.appointment_id
         )
         SELECT
           a.id,
           a.patient_name,
           a.visit_date,
           a.visit_reason,
           pt.bill_paise,
           pt.net_collected_paise,
           COALESCE(pt.payment_count, 0) AS payment_count
         FROM public.appointments a
         LEFT JOIN payment_totals pt ON pt.appointment_id = a.id
         WHERE a.id = ANY($1::text[])`,
        [uniqueIds],
      );

      for (const row of rows) {
        const paymentCount = Number(row.payment_count ?? 0);
        if (paymentCount <= 0 || row.bill_paise === null || row.bill_paise === undefined) {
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

      return snapshots;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async createPaymentRecord(
    input: CreatePaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult> {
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

    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        if (cleanIdemKey) {
          const existingIdem = await executePgQuery<PgPaymentRow>(
            client,
            'SELECT * FROM public.payments WHERE idempotency_key = $1',
            [cleanIdemKey],
          );
          if (existingIdem[0]) {
            const existingDto = mapPaymentRow(existingIdem[0]);
            throw new DuplicatePaymentError(existingDto.receiptNumber, existingDto);
          }
        }

        // Strict parent-child lock ordering: lock parent appointments row FIRST
        const apptRows = await executePgQuery<{
          id: string;
          patient_name: string;
          visit_date: string;
        }>(
          client,
          'SELECT id, patient_name, visit_date FROM public.appointments WHERE id = $1 FOR UPDATE',
          [input.appointmentId],
        );
        const appt = apptRows[0];
        if (!appt) {
          throw new PaymentValidationError(
            'Linked appointment was not found.',
            'APPOINTMENT_NOT_FOUND',
          );
        }

        const tenSecondsAgoIso = new Date(Date.now() - 10_000).toISOString();
        const recentDup = await executePgQuery<PgPaymentRow>(
          client,
          `SELECT * FROM public.payments
           WHERE appointment_id = $1
             AND amount_paid_paise = $2
             AND payment_mode = $3
             AND transaction_ref = $4
             AND created_at >= $5::timestamptz
           LIMIT 1`,
          [appt.id, amountPaidPaise, input.paymentMode, txRef, tenSecondsAgoIso],
        );
        if (recentDup[0]) {
          const dupDto = mapPaymentRow(recentDup[0]);
          throw new DuplicatePaymentError(dupDto.receiptNumber, dupDto);
        }

        const existingRows = await executePgQuery<{
          total_bill_paise: number;
          amount_paid_paise: number;
          refunded_paise: number;
          confirmed_received: boolean;
        }>(
          client,
          `SELECT total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
           FROM public.payments
           WHERE appointment_id = $1
           ORDER BY created_at ASC
           FOR UPDATE`,
          [appt.id],
        );

        const effectiveBillPaise =
          existingRows.length > 0 ? Number(existingRows[0].total_bill_paise) : totalBillPaise;
        if (existingRows.length > 0 && Math.abs(totalBillPaise - effectiveBillPaise) > 0) {
          throw new PaymentValidationError(
            `Appointment already has an established bill of ₹${paiseToInr(effectiveBillPaise)}. Record subsequent payments against that total bill.`,
            'BILL_MISMATCH',
          );
        }

        const priorNetPaidPaise = existingRows.reduce(
          (sum, r) =>
            sum +
            (r.confirmed_received
              ? Math.max(0, Number(r.amount_paid_paise) - Number(r.refunded_paise))
              : 0),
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

        const paymentId = `pay-${crypto.randomBytes(8).toString('hex')}`;
        let receiptNumber = generateReceiptNumber(paymentAt);
        let insertedPaymentRow: PgPaymentRow | undefined;

        for (let attempt = 1; attempt <= 3; attempt += 1) {
          await executePgQuery(client, 'SAVEPOINT kdc_pay_insert');
          try {
            const payRes = await executePgQuery<PgPaymentRow>(
              client,
              `INSERT INTO public.payments (
                 id, receipt_number, appointment_id, patient_name, appointment_date,
                 treatment_description, total_bill_paise, amount_paid_paise, outstanding_balance_paise,
                 payment_mode, payment_status, transaction_ref, confirmed_received, payment_at,
                 recorded_by_account_id, recorded_by_name, recorded_by_role, refunded_paise,
                 idempotency_key, created_at, updated_at
               ) VALUES (
                 $1, $2, $3, $4, $5,
                 $6, $7, $8, $9,
                 $10, $11, $12, $13, $14::timestamptz,
                 $15, $16, $17, 0,
                 $18, NOW(), NOW()
               )
               RETURNING *`,
              [
                paymentId,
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
                !isPending,
                paymentAt,
                input.actor.id,
                input.actor.displayName,
                input.actor.role,
                cleanIdemKey,
              ],
            );
            await executePgQuery(client, 'RELEASE SAVEPOINT kdc_pay_insert');
            insertedPaymentRow = payRes[0];
            break;
          } catch (insErr) {
            await executePgQuery(
              client,
              'ROLLBACK TO SAVEPOINT kdc_pay_insert; RELEASE SAVEPOINT kdc_pay_insert',
            ).catch(() => {});
            const pgErr = insErr as { code?: unknown; constraint?: unknown };
            if (
              pgErr?.code === '23505' &&
              pgErr?.constraint === 'payments_idempotency_key_unique' &&
              cleanIdemKey
            ) {
              const dupRows = await executePgQuery<PgPaymentRow>(
                client,
                'SELECT * FROM public.payments WHERE idempotency_key = $1',
                [cleanIdemKey],
              );
              if (dupRows[0]) {
                const dupDto = mapPaymentRow(dupRows[0]);
                throw new DuplicatePaymentError(dupDto.receiptNumber, dupDto, insErr);
              }
            }
            if (
              pgErr?.code === '23505' &&
              pgErr?.constraint === 'payments_receipt_number_key' &&
              attempt < 3
            ) {
              receiptNumber = generateReceiptNumber(paymentAt);
              continue;
            }
            throw insErr;
          }
        }

        if (!insertedPaymentRow) {
          throw new Error('Failed to insert payment record after receipt retry attempts.');
        }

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

        const auditRows = await executePgQuery<PgPaymentAuditRow>(
          client,
          `INSERT INTO public.payment_audit_log (
             id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
           ) VALUES ($1, $2, 'created', $3, $4, $5, $6, NOW())
           RETURNING *`,
          [
            auditId,
            paymentId,
            input.actor.id,
            input.actor.username,
            input.actor.role,
            JSON.stringify(auditDetails),
          ],
        );

        return {
          payment: mapPaymentRow(insertedPaymentRow),
          audit: mapAuditRow(auditRows[0]),
        };
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async correctPaymentRecord(
    input: CorrectPaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null> {
    const cleanReason = input.reason.trim().slice(0, 200);
    if (cleanReason.length < 3) {
      throw new PaymentValidationError('Correction reason (at least 3 characters) is required.');
    }

    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        // Discover parent appointment_id without locking child first
        const refRows = await executePgQuery<{ appointment_id: string }>(
          client,
          'SELECT appointment_id FROM public.payments WHERE id = $1',
          [input.paymentId],
        );
        const apptId = refRows[0]?.appointment_id;
        if (!apptId) return null;

        // Lock parent appointment FIRST, then child payment row
        await executePgQuery(
          client,
          'SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE',
          [apptId],
        );
        const existingRows = await executePgQuery<PgPaymentRow>(
          client,
          'SELECT * FROM public.payments WHERE id = $1 FOR UPDATE',
          [input.paymentId],
        );
        const existing = existingRows[0];
        if (!existing) return null;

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

        const updatedRows = await executePgQuery<PgPaymentRow>(
          client,
          `UPDATE public.payments
           SET payment_mode = $1,
               transaction_ref = $2,
               treatment_description = $3,
               updated_at = NOW()
           WHERE id = $4
           RETURNING *`,
          [nextMode, nextTxRef, nextTreatment, existing.id],
        );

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
        const auditRows = await executePgQuery<PgPaymentAuditRow>(
          client,
          `INSERT INTO public.payment_audit_log (
             id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
           ) VALUES ($1, $2, 'corrected', $3, $4, $5, $6, NOW())
           RETURNING *`,
          [
            auditId,
            existing.id,
            input.actor.id,
            input.actor.username,
            input.actor.role,
            JSON.stringify(details),
          ],
        );

        return {
          payment: mapPaymentRow(updatedRows[0]),
          audit: mapAuditRow(auditRows[0]),
        };
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async processPaymentRefund(
    input: ProcessPaymentRefundInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null> {
    const refundPaise = inrToPaise(input.refundAmount);
    if (refundPaise === null || refundPaise <= 0) {
      throw new PaymentValidationError('Refund amount must be greater than ₹0.');
    }
    const cleanReason = input.reason.trim().slice(0, 200);
    if (cleanReason.length < 3) {
      throw new PaymentValidationError('Refund reason (at least 3 characters) is required.');
    }

    try {
      return await runWithPgExecutor(this.getPool(), this.resolveEffectiveTx(tx), async (client) => {
        const refRows = await executePgQuery<{ appointment_id: string }>(
          client,
          'SELECT appointment_id FROM public.payments WHERE id = $1',
          [input.paymentId],
        );
        const apptId = refRows[0]?.appointment_id;
        if (!apptId) return null;

        // Lock parent appointment FIRST, then child payment rows for appointment
        await executePgQuery(
          client,
          'SELECT id FROM public.appointments WHERE id = $1 FOR UPDATE',
          [apptId],
        );
        const apptRows = await executePgQuery<PgPaymentRow>(
          client,
          `SELECT * FROM public.payments
           WHERE appointment_id = $1
           ORDER BY created_at ASC
           FOR UPDATE`,
          [apptId],
        );
        const existing = apptRows.find((r) => r.id === input.paymentId);
        if (!existing) return null;

        if (!existing.confirmed_received || Number(existing.amount_paid_paise) <= 0) {
          throw new PaymentValidationError(
            'Cannot refund an unconfirmed or zero-paid pending record.',
          );
        }

        const amountPaidPaise = Number(existing.amount_paid_paise);
        const existingRefundedPaise = Number(existing.refunded_paise);
        const refundablePaise = amountPaidPaise - existingRefundedPaise;
        if (refundablePaise <= 0) {
          throw new PaymentValidationError('This payment has already been fully refunded.');
        }
        if (refundPaise > refundablePaise) {
          throw new PaymentValidationError(
            `Refund amount (₹${paiseToInr(refundPaise)}) exceeds refundable net payment (₹${paiseToInr(refundablePaise)}).`,
          );
        }

        const nextRefundedPaise = existingRefundedPaise + refundPaise;
        const nextStatus: PaymentStatus =
          nextRefundedPaise >= amountPaidPaise ? 'Refunded' : 'Partially Paid';

        const billPaise = Number(existing.total_bill_paise);
        const updatedNetCollectedPaise = apptRows.reduce((sum, r) => {
          const refunded = r.id === existing.id ? nextRefundedPaise : Number(r.refunded_paise);
          return (
            sum +
            (r.confirmed_received ? Math.max(0, Number(r.amount_paid_paise) - refunded) : 0)
          );
        }, 0);
        const updatedApptOutstandingPaise = Math.max(0, billPaise - updatedNetCollectedPaise);

        const updatedRows = await executePgQuery<PgPaymentRow>(
          client,
          `UPDATE public.payments
           SET refunded_paise = $1,
               payment_status = $2,
               outstanding_balance_paise = $3,
               updated_at = NOW()
           WHERE id = $4
           RETURNING *`,
          [nextRefundedPaise, nextStatus, updatedApptOutstandingPaise, existing.id],
        );

        const auditId = `aud-${crypto.randomBytes(8).toString('hex')}`;
        const details = {
          reason: cleanReason,
          refundAmount: paiseToInr(refundPaise),
          totalRefundedOnReceipt: paiseToInr(nextRefundedPaise),
          resultingStatus: nextStatus,
          updatedOutstandingBalance: paiseToInr(updatedApptOutstandingPaise),
        };
        const auditRows = await executePgQuery<PgPaymentAuditRow>(
          client,
          `INSERT INTO public.payment_audit_log (
             id, payment_id, action, actor_account_id, actor_username, actor_role, details_json, created_at
           ) VALUES ($1, $2, 'refunded', $3, $4, $5, $6, NOW())
           RETURNING *`,
          [
            auditId,
            existing.id,
            input.actor.id,
            input.actor.username,
            input.actor.role,
            JSON.stringify(details),
          ],
        );

        return {
          payment: mapPaymentRow(updatedRows[0]),
          audit: mapAuditRow(auditRows[0]),
        };
      });
    } catch (err) {
      mapPostgresError(err);
    }
  }

  private async queryFilteredRawPayments(
    filters: PaymentFilterOptions = {},
    tx?: TransactionContext,
  ): Promise<PgPaymentRow[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) {
      params.push(`${filters.dateFrom}T00:00:00.000Z`);
      clauses.push(`payment_at >= $${params.length}::timestamptz`);
    }
    if (filters.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) {
      params.push(`${addOneUtcDayIso(filters.dateTo)}T00:00:00.000Z`);
      clauses.push(`payment_at < $${params.length}::timestamptz`);
    }
    if (filters.mode === 'Cash' || filters.mode === 'UPI' || filters.mode === 'Card') {
      params.push(filters.mode);
      clauses.push(`payment_mode = $${params.length}`);
    }
    if (
      filters.status === 'Paid' ||
      filters.status === 'Partially Paid' ||
      filters.status === 'Pending' ||
      filters.status === 'Refunded'
    ) {
      params.push(filters.status);
      clauses.push(`payment_status = $${params.length}`);
    }
    if (filters.patient && filters.patient.trim()) {
      params.push(`%${filters.patient.trim().toLowerCase()}%`);
      clauses.push(
        `(LOWER(patient_name) LIKE $${params.length} OR LOWER(appointment_id) LIKE $${params.length})`,
      );
    }
    if (filters.receiptNumber && filters.receiptNumber.trim()) {
      params.push(`%${filters.receiptNumber.trim().toLowerCase()}%`);
      clauses.push(`LOWER(receipt_number) LIKE $${params.length}`);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return executePgQuery<PgPaymentRow>(
      this.getExecutor(tx),
      `SELECT * FROM public.payments ${whereSql} ORDER BY payment_at DESC, created_at DESC LIMIT 500`,
      params,
    );
  }

  async listPaymentRecords(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<PaymentRecord[]> {
    try {
      const rows = await this.queryFilteredRawPayments(filters, tx);
      return rows.map(mapPaymentRow);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async summarizePayments(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<CollectionSummary> {
    try {
      const rows = await this.queryFilteredRawPayments(filters, tx);
      let cashPaise = 0;
      let upiPaise = 0;
      let cardPaise = 0;
      let refundedPaise = 0;

      const apptBilling = new Map<string, { billPaise: number; netCollectedPaise: number }>();

      for (const row of rows) {
        const net = row.confirmed_received
          ? Math.max(0, Number(row.amount_paid_paise) - Number(row.refunded_paise))
          : 0;
        if (row.payment_mode === 'Cash') cashPaise += net;
        else if (row.payment_mode === 'UPI') upiPaise += net;
        else if (row.payment_mode === 'Card') cardPaise += net;

        refundedPaise += Number(row.refunded_paise);

        const prev = apptBilling.get(row.appointment_id);
        if (!prev) {
          apptBilling.set(row.appointment_id, {
            billPaise: Number(row.total_bill_paise),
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
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getPaymentById(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null> {
    try {
      const rows = await executePgQuery<PgPaymentRow>(
        this.getExecutor(tx),
        'SELECT * FROM public.payments WHERE id = $1',
        [paymentId],
      );
      return rows[0] ? mapPaymentRow(rows[0]) : null;
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async getPaymentAuditTrail(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentAuditEntry[]> {
    try {
      const rows = await executePgQuery<PgPaymentAuditRow>(
        this.getExecutor(tx),
        `SELECT * FROM public.payment_audit_log
         WHERE payment_id = $1
         ORDER BY created_at DESC`,
        [paymentId],
      );
      return rows.map(mapAuditRow);
    } catch (err) {
      mapPostgresError(err);
    }
  }

  async listPatientSummaries(tx?: TransactionContext): Promise<PatientSummary[]> {
    try {
      const executor = this.getExecutor(tx);
      const apptRows = await executePgQuery<{
        id: string;
        patient_name: string;
        patient_age: string | null;
        patient_gender: string | null;
        patient_phone: string;
        patient_city: string | null;
        patient_state: string | null;
        visit_date: string;
      }>(
        executor,
        `SELECT id, patient_name, patient_age, patient_gender, patient_phone,
                patient_city, patient_state, visit_date
         FROM public.appointments
         ORDER BY visit_date DESC, created_at DESC
         LIMIT 1000`,
      );

      const payRows = await executePgQuery<{
        appointment_id: string;
        total_bill_paise: number;
        amount_paid_paise: number;
        refunded_paise: number;
        confirmed_received: boolean;
      }>(
        executor,
        `SELECT appointment_id, total_bill_paise, amount_paid_paise, refunded_paise, confirmed_received
         FROM public.payments`,
      );

      const payByAppt = new Map<string, { bill: number; netPaid: number }>();
      for (const p of payRows) {
        const net = p.confirmed_received
          ? Math.max(0, Number(p.amount_paid_paise) - Number(p.refunded_paise))
          : 0;
        const prev = payByAppt.get(p.appointment_id);
        if (!prev) {
          payByAppt.set(p.appointment_id, {
            bill: Number(p.total_bill_paise),
            netPaid: net,
          });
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
    } catch (err) {
      mapPostgresError(err);
    }
  }
}
