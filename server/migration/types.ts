import type { SchemaVerificationResult } from '../pgSchemaVerify.ts';

export const MIGRATION_TABLE_ORDER = [
  'appointments',
  'ip_daily_bookings',
  'desk_config',
  'portal_accounts',
  'desk_sessions',
  'portal_sessions',
  'clinical_records',
  'clinical_record_audit_log',
  'appointment_audit_log',
  'portal_account_audit_log',
  'payments',
  'payment_audit_log',
] as const;

export const OPTIONAL_AUDIT_TABLES = [
  'clinical_record_audit_log',
  'appointment_audit_log',
  'portal_account_audit_log',
] as const satisfies readonly MigrationTableName[];

export type MigrationTableName = (typeof MIGRATION_TABLE_ORDER)[number];

export type MigrationMode = 'dry-run' | 'validate-only' | 'execute';

export interface SourceSnapshotIdentity {
  dbPath: string;
  fileBytes: number;
  sha256: string;
  walPresent: boolean;
  walBytes: number;
  walSha256?: string;
  walWarning?: string;
  inspectedAtIso: string;
  snapshotNowMs: number;
}

export interface TargetDatabaseIdentity {
  sanitizedTarget: string;
  currentDatabase: string;
  currentUser: string;
  serverVersion: string;
  rlsTables: string[];
}

export interface RejectedRecordEntry {
  table: MigrationTableName;
  primaryKey: string;
  reasonCode: string;
  detail: string;
}

export interface NormalizedAppointmentRow {
  id: string;
  status: 'confirmed' | 'completed' | 'cancelled';
  patient_name: string;
  patient_age: string | null;
  patient_gender: string | null;
  patient_phone: string;
  patient_email: string | null;
  patient_city: string | null;
  patient_state: string | null;
  visit_reason: string;
  visit_date: string;
  time_slot: string;
  slot_start_minutes: number;
  notes: string;
  slip_code: string;
  slip_expires_at: number;
  clinic_notified: boolean;
  clinic_notify_channels: string;
  patient_notified: boolean;
  created_at: string;
  updated_at: string;
}

export interface NormalizedIpDailyBookingRow {
  ip_hash: string;
  booking_date: string;
  count: number;
  updated_at: string;
}

export interface NormalizedDeskConfigRow {
  key: string;
  value: string;
  updated_at: string;
}

export interface NormalizedDeskSessionRow {
  session_id_hash: string;
  expires_at: number;
  created_at: string;
}

export interface NormalizedPortalAccountRow {
  id: string;
  role: 'staff' | 'doctor' | 'admin';
  username: string;
  email: string | null;
  display_name: string;
  password_hash: string;
  permissions_json: string;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface NormalizedPortalSessionRow {
  session_id_hash: string;
  account_id: string;
  role: 'staff' | 'doctor' | 'admin';
  expires_at: number;
  created_at: string;
}

export interface NormalizedClinicalRecordRow {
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

export interface NormalizedPaymentRow {
  id: string;
  receipt_number: string;
  appointment_id: string;
  patient_name: string;
  appointment_date: string;
  treatment_description: string;
  total_bill_paise: number;
  amount_paid_paise: number;
  outstanding_balance_paise: number;
  payment_mode: 'Cash' | 'UPI' | 'Card';
  payment_status: 'Paid' | 'Partially Paid' | 'Pending' | 'Refunded';
  transaction_ref: string;
  confirmed_received: boolean;
  payment_at: string;
  recorded_by_account_id: string;
  recorded_by_name: string;
  recorded_by_role: 'staff' | 'doctor';
  refunded_paise: number;
  idempotency_key: string | null;
  created_at: string;
  updated_at: string;
}

export interface NormalizedPaymentAuditRow {
  id: string;
  payment_id: string;
  action: 'created' | 'corrected' | 'refunded';
  actor_account_id: string;
  actor_username: string;
  actor_role: 'staff' | 'doctor';
  details_json: string;
  created_at: string;
}

export interface NormalizedAppointmentAuditRow {
  id: string;
  appointment_id: string;
  action: 'status_changed' | 'cancelled';
  previous_status: 'confirmed' | 'completed' | 'cancelled';
  next_status: 'confirmed' | 'completed' | 'cancelled';
  actor_id: string;
  actor_name: string;
  actor_role: 'staff' | 'doctor' | 'legacy_desk' | 'patient';
  created_at: string;
}

export interface NormalizedClinicalRecordAuditRow {
  id: string;
  clinical_record_id: string;
  appointment_id: string;
  previous_snapshot_json: string | null;
  new_snapshot_json: string;
  actor_account_id: string;
  actor_name: string;
  created_at: string;
}

export interface NormalizedPortalAccountAuditRow {
  id: string;
  actor_account_id: string;
  actor_name: string;
  target_account_id: string;
  action: 'created' | 'permissions_updated' | 'deactivated';
  created_at: string;
}

export interface NormalizedSourceDataset {
  appointments: NormalizedAppointmentRow[];
  ip_daily_bookings: NormalizedIpDailyBookingRow[];
  desk_config: NormalizedDeskConfigRow[];
  portal_accounts: NormalizedPortalAccountRow[];
  desk_sessions: NormalizedDeskSessionRow[];
  portal_sessions: NormalizedPortalSessionRow[];
  clinical_records: NormalizedClinicalRecordRow[];
  clinical_record_audit_log: NormalizedClinicalRecordAuditRow[];
  appointment_audit_log: NormalizedAppointmentAuditRow[];
  portal_account_audit_log: NormalizedPortalAccountAuditRow[];
  payments: NormalizedPaymentRow[];
  payment_audit_log: NormalizedPaymentAuditRow[];
}

export interface ValidationReport {
  ok: boolean;
  snapshot: SourceSnapshotIdentity;
  tableCounts: Record<MigrationTableName, number>;
  eligibleCounts: Record<MigrationTableName, number>;
  excludedExpiredSessions: {
    desk_sessions: number;
    portal_sessions: number;
  };
  rejects: RejectedRecordEntry[];
  duplicateSlotConflicts: number;
  duplicateAccountConflicts: number;
  missingTables: MigrationTableName[];
}

export interface ValidatedSourceBundle {
  report: ValidationReport;
  dataset: NormalizedSourceDataset;
}

export interface MigrationCheckpoint {
  version: 1;
  runId: string;
  sourceSha256: string;
  walSha256?: string | null;
  targetIdentity: string;
  snapshotNowMs: number;
  includeExpiredSessions: boolean;
  completedTables: MigrationTableName[];
  currentTable: MigrationTableName | null;
  lastCommittedRowIndex: number;
  rowsProcessedByTable: Record<MigrationTableName, number>;
  startedAt: string;
  updatedAt: string;
}

export interface MigrationExecutionSummary {
  mode: MigrationMode;
  runId: string;
  snapshot: SourceSnapshotIdentity;
  target: TargetDatabaseIdentity;
  schemaVerification: SchemaVerificationResult;
  validation: ValidationReport;
  migratedCounts: Record<MigrationTableName, number>;
  skippedExpiredSessionCounts: {
    desk_sessions: number;
    portal_sessions: number;
  };
  batchesCommitted: number;
  resumedFromCheckpoint: boolean;
  durationMs: number;
  checkpointPath?: string;
  rejectLogPath?: string;
  reconciliation?: ReconciliationReport;
}

export interface TableReconciliationResult {
  table: MigrationTableName;
  sourceEligibleCount: number;
  sourceTotalCount: number;
  targetCount: number;
  rowCountMatched: boolean;
  missingPrimaryKeys: string[];
  extraPrimaryKeys: string[];
  pkSetMatched: boolean;
  sourceSha256: string;
  targetSha256: string;
  checksumMatched: boolean;
}

export interface AppointmentStatusTotals {
  confirmed: number;
  completed: number;
  cancelled: number;
}

export interface NotificationTotals {
  clinicNotified: number;
  patientNotified: number;
}

export interface PaymentAggregateTotals {
  count: number;
  totalBillPaise: number;
  /** Gross collected amount before refunds across all payment rows. */
  amountPaidPaise: number;
  /** Net collected amount across confirmed payments: SUM(confirmed_received ? max(0, amount_paid_paise - refunded_paise) : 0). */
  netCollectedPaise: number;
  outstandingBalancePaise: number;
  refundedPaise: number;
  dedupAppointmentBillPaise: number;
  dedupAppointmentOutstandingPaise: number;
  invariantViolations: number;
  byMode: Record<string, number>;
  byStatus: Record<string, number>;
}

export interface ReconciliationCheckDetail {
  id: number;
  name: string;
  passed: boolean;
  detail: string;
}

export interface ReconciliationReport {
  ok: boolean;
  checkedAtIso: string;
  snapshotNowMs: number;
  includeExpiredSessions: boolean;
  tables: Record<MigrationTableName, TableReconciliationResult>;
  checks: ReconciliationCheckDetail[];
  appointmentStatuses: {
    source: AppointmentStatusTotals;
    target: AppointmentStatusTotals;
    matched: boolean;
  };
  notifications: {
    source: NotificationTotals;
    target: NotificationTotals;
    matched: boolean;
  };
  paymentAggregates: {
    source: PaymentAggregateTotals;
    target: PaymentAggregateTotals;
    matched: boolean;
  };
  deskConfigHash: {
    sourceSha256: string;
    targetSha256: string;
    matched: boolean;
  };
  referentialIntegrity: {
    orphanClinicalRecords: number;
    orphanPayments: number;
    orphanPaymentAuditLogs: number;
    orphanAppointmentAuditLogs: number;
    orphanClinicalRecordAuditLogs: number;
    orphanPortalAccountAuditLogs: number;
    orphanPortalSessions: number;
    duplicateConfirmedSlots: number;
    expiredSessionsInTarget: number;
  };
}

export function createEmptyTableCountMap(): Record<MigrationTableName, number> {
  return {
    appointments: 0,
    ip_daily_bookings: 0,
    desk_config: 0,
    portal_accounts: 0,
    desk_sessions: 0,
    portal_sessions: 0,
    clinical_records: 0,
    clinical_record_audit_log: 0,
    appointment_audit_log: 0,
    portal_account_audit_log: 0,
    payments: 0,
    payment_audit_log: 0,
  };
}
