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
  PortalAccountAuditEntry,
} from '../types/portal.types.ts';
import type { TransactionContext } from './TransactionContext.ts';

/**
 * Asynchronous Staff/Doctor Portal Account, Session, Clinical Record, and Payment Ledger Repository.
 * Implementations must preserve integer-paise math, duplicate/idempotency protection,
 * parent->child lock ordering on payment/refund mutations, and append-only audit logs.
 */
export interface PortalRepository {
  syncConfiguredPortalAccounts(
    seeds: ConfiguredPortalAccountSeed[],
    tx?: TransactionContext,
  ): Promise<void>;

  getPortalRoleSetupMode(
    role: PortalRole,
    isProduction: boolean,
    envConfiguredForRole: boolean,
    tx?: TransactionContext,
  ): Promise<PortalRoleSetupMode>;

  claimLocalDevPortalAccount(
    input: ClaimLocalDevPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<ClaimLocalDevPortalAccountResult>;

  authenticatePortalAccount(
    expectedRole: PortalRole,
    identifier: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<PortalAuthResult>;

  getPortalAccountById(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null>;

  updatePortalAccountPermissions(
    accountId: string,
    permissions: Partial<PortalPermissions>,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null>;

  listPortalAccounts(tx?: TransactionContext): Promise<PortalAccountPublic[]>;

  appendPortalAccountAudit(
    input: Omit<PortalAccountAuditEntry, 'id' | 'createdAt'>,
    tx?: TransactionContext,
  ): Promise<void>;

  listPortalAccountAudit(tx?: TransactionContext): Promise<PortalAccountAuditEntry[]>;

  createManagedPortalAccount(
    input: ManagedPortalAccountInput,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic>;

  setPortalAccountActive(
    accountId: string,
    active: boolean,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null>;

  getPortalAccountMfaState(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountMfaState | null>;

  verifyPortalAccountPassword(
    accountId: string,
    password: string,
    tx?: TransactionContext,
  ): Promise<boolean>;

  setPendingMfaSecret(
    accountId: string,
    pendingSecretEnc: string | null,
    tx?: TransactionContext,
  ): Promise<boolean>;

  enablePortalAccountMfa(
    accountId: string,
    totpSecretEnc: string,
    recoveryHashesJson: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null>;

  updatePortalAccountTotpLastStep(
    accountId: string,
    lastStep: number,
    tx?: TransactionContext,
  ): Promise<void>;

  consumePortalAccountRecoveryCode(
    accountId: string,
    remainingHashesJson: string,
    tx?: TransactionContext,
  ): Promise<void>;

  disablePortalAccountMfa(
    accountId: string,
    tx?: TransactionContext,
  ): Promise<PortalAccountPublic | null>;

  revokeAllPortalSessionsForAccount(
    accountId: string,
    exceptSessionIdHash?: string,
    tx?: TransactionContext,
  ): Promise<void>;

  createPortalSessionRecord(
    sessionIdHash: string,
    accountId: string,
    role: PortalRole,
    expiresAt: EpochMillis,
    tx?: TransactionContext,
  ): Promise<void>;

  resolveActivePortalSession(
    sessionIdHash: string,
    nowMs?: number,
    tx?: TransactionContext,
  ): Promise<PortalSessionResolution | null>;

  revokePortalSessionRecord(sessionIdHash: string, tx?: TransactionContext): Promise<boolean>;

  listClinicalRecordsForDate(
    dateIso?: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord[]>;

  getClinicalRecordByAppointmentId(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null>;

  upsertClinicalRecord(
    input: UpsertClinicalRecordInput,
    tx?: TransactionContext,
  ): Promise<ClinicalRecord | null>;

  appendAppointmentAudit(input: AppointmentAuditInput, tx?: TransactionContext): Promise<void>;

  listAppointmentAudit(tx?: TransactionContext): Promise<AppointmentAuditEntry[]>;

  getAppointmentBillingSnapshot(
    appointmentId: string,
    tx?: TransactionContext,
  ): Promise<AppointmentBillingSnapshot | null>;

  /**
   * Batches billing snapshots for multiple appointments in O(1) SQL queries without join duplication.
   * Empty input returns an empty Map without querying the database.
   */
  getAppointmentBillingSnapshots(
    appointmentIds: string[],
    tx?: TransactionContext,
  ): Promise<Map<string, AppointmentBillingSnapshot>>;

  /**
   * Atomically validates appointment, bill/balance rules, confirmation flag, sensitive data blocks,
   * idempotency/10s duplicate guards, inserts `payments`, and appends `payment_audit_log`.
   */
  createPaymentRecord(
    input: CreatePaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult>;

  /** Atomically updates permitted metadata with written reason and appends a `corrected` audit entry. */
  correctPaymentRecord(
    input: CorrectPaymentInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null>;

  /**
   * Atomically locks appointment -> payment, validates refundable balance, updates refund/status/
   * outstanding balance fields, and appends a `refunded` audit entry.
   */
  processPaymentRefund(
    input: ProcessPaymentRefundInput,
    tx?: TransactionContext,
  ): Promise<PaymentMutationResult | null>;

  listPaymentRecords(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<PaymentRecord[]>;

  summarizePayments(
    filters?: PaymentFilterOptions,
    tx?: TransactionContext,
  ): Promise<CollectionSummary>;

  getPaymentById(paymentId: string, tx?: TransactionContext): Promise<PaymentRecord | null>;

  getPaymentAuditTrail(
    paymentId: string,
    tx?: TransactionContext,
  ): Promise<PaymentAuditEntry[]>;

  listPatientSummaries(tx?: TransactionContext): Promise<PatientSummary[]>;
}
