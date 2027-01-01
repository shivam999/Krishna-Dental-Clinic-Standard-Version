import {
  authenticatePortalAccount as sqliteAuthenticatePortalAccount,
  appendAppointmentAudit as sqliteAppendAppointmentAudit,
  appendPortalAccountAudit as sqliteAppendPortalAccountAudit,
  consumePortalAccountRecoveryCode as sqliteConsumePortalAccountRecoveryCode,
  createManagedPortalAccount as sqliteCreateManagedPortalAccount,
  claimLocalDevPortalAccount as sqliteClaimLocalDevPortalAccount,
  correctPaymentRecord as sqliteCorrectPaymentRecord,
  createPaymentRecord as sqliteCreatePaymentRecord,
  createPortalSessionRecord as sqliteCreatePortalSessionRecord,
  disablePortalAccountMfa as sqliteDisablePortalAccountMfa,
  enablePortalAccountMfa as sqliteEnablePortalAccountMfa,
  getAppointmentBillingSnapshot as sqliteGetAppointmentBillingSnapshot,
  getAppointmentBillingSnapshots as sqliteGetAppointmentBillingSnapshots,
  getClinicalRecordByAppointmentId as sqliteGetClinicalRecordByAppointmentId,
  getPaymentAuditTrail as sqliteGetPaymentAuditTrail,
  getPaymentById as sqliteGetPaymentById,
  getPortalAccountById as sqliteGetPortalAccountById,
  getPortalAccountMfaState as sqliteGetPortalAccountMfaState,
  getPortalRoleSetupMode as sqliteGetPortalRoleSetupMode,
  listClinicalRecordsForDate as sqliteListClinicalRecordsForDate,
  listAppointmentAudit as sqliteListAppointmentAudit,
  listPortalAccountAudit as sqliteListPortalAccountAudit,
  listPortalAccounts as sqliteListPortalAccounts,
  listPatientSummaries as sqliteListPatientSummaries,
  listPaymentRecords as sqliteListPaymentRecords,
  processPaymentRefund as sqliteProcessPaymentRefund,
  resolveActivePortalSession as sqliteResolveActivePortalSession,
  revokeAllPortalSessionsForAccount as sqliteRevokeAllPortalSessionsForAccount,
  revokePortalSessionRecord as sqliteRevokePortalSessionRecord,
  setPendingMfaSecret as sqliteSetPendingMfaSecret,
  summarizePayments as sqliteSummarizePayments,
  updatePortalAccountPermissions as sqliteUpdatePortalAccountPermissions,
  updatePortalAccountTotpLastStep as sqliteUpdatePortalAccountTotpLastStep,
  setPortalAccountActive as sqliteSetPortalAccountActive,
  upsertClinicalRecord as sqliteUpsertClinicalRecord,
  upsertConfiguredPortalAccountsList as sqliteUpsertConfiguredPortalAccountsList,
  verifyPortalAccountPassword as sqliteVerifyPortalAccountPassword,
} from '../../portalDb.ts';
import type { PortalRepository } from '../interfaces/PortalRepository.ts';
import type { TransactionContext } from '../interfaces/TransactionContext.ts';
import type { EpochMillis } from '../types/database.types.ts';
import type {
  AppointmentBillingSnapshot,
  CollectionSummary,
  CorrectPaymentInput,
  CreatePaymentInput,
  PatientSummary,
  PaymentAuditEntry,
  PaymentFilterOptions,
  PaymentMutationResult,
  PaymentRecord,
  ProcessPaymentRefundInput,
} from '../types/payment.types.ts';
import type {
  ClaimLocalDevPortalAccountInput,
  ClaimLocalDevPortalAccountResult,
  AppointmentAuditInput,
  AppointmentAuditEntry,
  PortalAccountAuditEntry,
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
import { assertActiveSqliteTx, mapSqliteError } from './sqliteErrorMapper.ts';

export class SqlitePortalRepository implements PortalRepository {
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}

  async syncConfiguredPortalAccounts(
    seeds: ConfiguredPortalAccountSeed[],
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteUpsertConfiguredPortalAccountsList(seeds, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getPortalRoleSetupMode(
    role: PortalRole,
    isProduction: boolean,
    envConfiguredForRole?: boolean,
    tx?: TransactionContext,
  ): Promise<PortalRoleSetupMode> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetPortalRoleSetupMode(role, isProduction, envConfiguredForRole, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async claimLocalDevPortalAccount(
    input: ClaimLocalDevPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<ClaimLocalDevPortalAccountResult> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteClaimLocalDevPortalAccount(input, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async authenticatePortalAccount(
    expectedRole: PortalRole,
    identifier: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<PortalAuthResult> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteAuthenticatePortalAccount(expectedRole, identifier, password, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getPortalAccountById(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetPortalAccountById(accountId, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async updatePortalAccountPermissions(
    accountId: string,
    permissions: Partial<PortalPermissions>,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteUpdatePortalAccountPermissions(accountId, permissions, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listPortalAccounts(tx?: TransactionContext): Promise<PortalAccountPublic[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListPortalAccounts(this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async appendPortalAccountAudit(
    input: Omit<PortalAccountAuditEntry, 'id' | 'createdAt'>,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteAppendPortalAccountAudit(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listPortalAccountAudit(tx?: TransactionContext): Promise<PortalAccountAuditEntry[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListPortalAccountAudit();
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createManagedPortalAccount(
    input: ManagedPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteCreateManagedPortalAccount(input, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async setPortalAccountActive(
    accountId: string,
    active: boolean,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteSetPortalAccountActive(accountId, active, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createPortalSessionRecord(
    sessionIdHash: string,
    accountId: string,
    role: PortalRole,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteCreatePortalSessionRecord(sessionIdHash, accountId, role, expiresAt);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async resolveActivePortalSession(
    sessionIdHash: string,
    nowMs = Date.now(),
    tx?: TransactionContext,
  ): Promise<PortalSessionResolution | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteResolveActivePortalSession(sessionIdHash, nowMs, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async revokePortalSessionRecord(
    sessionIdHash: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteRevokePortalSessionRecord(sessionIdHash);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listClinicalRecordsForDate(
    dateIso?: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListClinicalRecordsForDate(dateIso);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getClinicalRecordByAppointmentId(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetClinicalRecordByAppointmentId(appointmentId);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async upsertClinicalRecord(
    input: UpsertClinicalRecordInput,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteUpsertClinicalRecord(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async appendAppointmentAudit(input: AppointmentAuditInput, tx?: TransactionContext): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteAppendAppointmentAudit(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listAppointmentAudit(tx?: TransactionContext): Promise<AppointmentAuditEntry[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListAppointmentAudit();
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getAppointmentBillingSnapshot(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<AppointmentBillingSnapshot | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetAppointmentBillingSnapshot(appointmentId);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getAppointmentBillingSnapshots(
    appointmentIds: string[],
    tx?: TransactionContext,
  ): Promise<Map<string, AppointmentBillingSnapshot>> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetAppointmentBillingSnapshots(appointmentIds);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async createPaymentRecord(
    input: CreatePaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteCreatePaymentRecord(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async correctPaymentRecord(
    input: CorrectPaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteCorrectPaymentRecord(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async processPaymentRefund(
    input: ProcessPaymentRefundInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteProcessPaymentRefund(input);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listPaymentRecords(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<PaymentRecord[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListPaymentRecords(filters);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async summarizePayments(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<CollectionSummary> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteSummarizePayments(filters);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getPaymentById(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentRecord | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetPaymentById(paymentId);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getPaymentAuditTrail(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentAuditEntry[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetPaymentAuditTrail(paymentId);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async listPatientSummaries(tx?: TransactionContext): Promise<PatientSummary[]> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteListPatientSummaries();
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async getPortalAccountMfaState(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountMfaState | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteGetPortalAccountMfaState(accountId);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async verifyPortalAccountPassword(
    accountId: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteVerifyPortalAccountPassword(accountId, password);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async setPendingMfaSecret(
    accountId: string,
    pendingSecretEnc: string | null,
    tx?: TransactionContext,
  ): Promise<boolean> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteSetPendingMfaSecret(accountId, pendingSecretEnc);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async enablePortalAccountMfa(
    accountId: string,
    totpSecretEnc: string,
    recoveryHashesJson: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteEnablePortalAccountMfa(accountId, totpSecretEnc, recoveryHashesJson, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async updatePortalAccountTotpLastStep(
    accountId: string,
    lastStep: number,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteUpdatePortalAccountTotpLastStep(accountId, lastStep);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async consumePortalAccountRecoveryCode(
    accountId: string,
    remainingHashesJson: string,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteConsumePortalAccountRecoveryCode(accountId, remainingHashesJson);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async disablePortalAccountMfa(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null> {
    assertActiveSqliteTx(tx);
    try {
      return sqliteDisablePortalAccountMfa(accountId, this.env);
    } catch (err) {
      mapSqliteError(err);
    }
  }

  async revokeAllPortalSessionsForAccount(
    accountId: string,
    exceptSessionIdHash?: string,
    tx?: TransactionContext,
  ): Promise<void> {
    assertActiveSqliteTx(tx);
    try {
      sqliteRevokeAllPortalSessionsForAccount(accountId, exceptSessionIdHash);
    } catch (err) {
      mapSqliteError(err);
    }
  }
}
