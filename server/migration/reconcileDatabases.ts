import crypto from 'node:crypto';
import { executePgQuery, type PgPoolLike } from '../pgConnection.ts';
import type { PgQueryable } from '../pgSchemaVerify.ts';
import {
  MIGRATION_TABLE_ORDER,
  type AppointmentStatusTotals,
  type MigrationTableName,
  type NormalizedAppointmentRow,
  type NormalizedAppointmentAuditRow,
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
  type NotificationTotals,
  type PaymentAggregateTotals,
  type ReconciliationCheckDetail,
  type ReconciliationReport,
  type TableReconciliationResult,
} from './types.ts';
import {
  normalizeIsoTimestamp,
  normalizeOptionalEmailForMigration,
  normalizeSafeInt,
  validateAndExtractSqliteSource,
} from './validateSqliteSource.ts';

function canonicalRowString(row: Record<string, unknown>): string {
  const keys = Object.keys(row).sort();
  const ordered: Record<string, unknown> = {};
  for (const k of keys) {
    ordered[k] = row[k];
  }
  return JSON.stringify(ordered);
}

export function computeCanonicalTableSha256(rows: Array<Record<string, unknown>>): string {
  const hash = crypto.createHash('sha256');
  for (const row of rows) {
    hash.update(canonicalRowString(row));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function getRowPk(table: MigrationTableName, row: Record<string, unknown>): string {
  if (table === 'ip_daily_bookings') {
    return `${String(row.ip_hash ?? '')}:${String(row.booking_date ?? '')}`;
  }
  if (table === 'desk_config') {
    return String(row.key ?? '');
  }
  if (table === 'desk_sessions' || table === 'portal_sessions') {
    return String(row.session_id_hash ?? '');
  }
  return String(row.id ?? '');
}

function setDiff(expected: string[], actual: string[]): { missing: string[]; extra: string[] } {
  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);
  const missing: string[] = [];
  const extra: string[] = [];
  for (const item of expected) {
    if (!actualSet.has(item)) missing.push(item);
  }
  for (const item of actual) {
    if (!expectedSet.has(item)) extra.push(item);
  }
  return { missing, extra };
}

function summarizeAppointmentStatuses(rows: NormalizedAppointmentRow[]): AppointmentStatusTotals {
  const out: AppointmentStatusTotals = { confirmed: 0, completed: 0, cancelled: 0 };
  for (const r of rows) {
    out[r.status] += 1;
  }
  return out;
}

function summarizeNotifications(rows: NormalizedAppointmentRow[]): NotificationTotals {
  let clinicNotified = 0;
  let patientNotified = 0;
  for (const r of rows) {
    if (r.clinic_notified) clinicNotified += 1;
    if (r.patient_notified) patientNotified += 1;
  }
  return { clinicNotified, patientNotified };
}

function summarizePaymentAggregates(rows: NormalizedPaymentRow[]): PaymentAggregateTotals {
  const byMode: Record<string, number> = { Cash: 0, UPI: 0, Card: 0 };
  const byStatus: Record<string, number> = {
    Paid: 0,
    'Partially Paid': 0,
    Pending: 0,
    Refunded: 0,
  };
  let totalBillPaise = 0;
  let amountPaidPaise = 0;
  let netCollectedPaise = 0;
  let outstandingBalancePaise = 0;
  let refundedPaise = 0;
  let invariantViolations = 0;

  const apptBilling = new Map<string, { billPaise: number; netCollectedPaise: number }>();

  for (const r of rows) {
    totalBillPaise += r.total_bill_paise;
    amountPaidPaise += r.amount_paid_paise;
    const rowNet = r.confirmed_received
      ? Math.max(0, r.amount_paid_paise - r.refunded_paise)
      : 0;
    netCollectedPaise += rowNet;
    outstandingBalancePaise += r.outstanding_balance_paise;
    refundedPaise += r.refunded_paise;
    byMode[r.payment_mode] = (byMode[r.payment_mode] ?? 0) + 1;
    byStatus[r.payment_status] = (byStatus[r.payment_status] ?? 0) + 1;

    if (
      r.refunded_paise > r.amount_paid_paise ||
      (r.payment_status === 'Pending' && (r.amount_paid_paise > 0 || r.confirmed_received)) ||
      (r.payment_status === 'Refunded' && r.refunded_paise !== r.amount_paid_paise)
    ) {
      invariantViolations += 1;
    }

    const prev = apptBilling.get(r.appointment_id);
    if (!prev) {
      apptBilling.set(r.appointment_id, {
        billPaise: r.total_bill_paise,
        netCollectedPaise: rowNet,
      });
    } else {
      prev.netCollectedPaise += rowNet;
    }
  }

  let dedupAppointmentBillPaise = 0;
  let dedupAppointmentOutstandingPaise = 0;
  for (const entry of apptBilling.values()) {
    dedupAppointmentBillPaise += entry.billPaise;
    dedupAppointmentOutstandingPaise += Math.max(0, entry.billPaise - entry.netCollectedPaise);
  }

  return {
    count: rows.length,
    totalBillPaise,
    amountPaidPaise,
    netCollectedPaise,
    outstandingBalancePaise,
    refundedPaise,
    dedupAppointmentBillPaise,
    dedupAppointmentOutstandingPaise,
    invariantViolations,
    byMode,
    byStatus,
  };
}

function hashDeskConfigValues(rows: NormalizedDeskConfigRow[]): string {
  const sorted = [...rows].sort((a, b) => a.key.localeCompare(b.key));
  return crypto
    .createHash('sha256')
    .update(sorted.map((r) => `${r.key}=${r.value}`).join('\n'))
    .digest('hex');
}

async function fetchPostgresNormalizedDataset(
  executor: PgQueryable,
): Promise<{
  dataset: NormalizedSourceDataset;
  referentialIntegrity: {
    orphanClinicalRecords: number;
    orphanPayments: number;
    orphanPaymentAuditLogs: number;
    orphanAppointmentAuditLogs: number;
    orphanClinicalRecordAuditLogs: number;
    orphanPortalAccountAuditLogs: number;
    orphanPortalSessions: number;
    duplicateConfirmedSlots: number;
  };
}> {
  const apptsRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.appointments ORDER BY id ASC',
  );
  const appointments: NormalizedAppointmentRow[] = apptsRaw.map((r) => ({
    id: String(r.id),
    status: String(r.status) as NormalizedAppointmentRow['status'],
    patient_name: String(r.patient_name),
    patient_age: r.patient_age === null ? null : String(r.patient_age),
    patient_gender: r.patient_gender === null ? null : String(r.patient_gender),
    patient_phone: String(r.patient_phone),
    patient_email: normalizeOptionalEmailForMigration(r.patient_email),
    patient_city: r.patient_city === null ? null : String(r.patient_city),
    patient_state: r.patient_state === null ? null : String(r.patient_state),
    visit_reason: String(r.visit_reason),
    visit_date: String(r.visit_date),
    time_slot: String(r.time_slot),
    slot_start_minutes: Number(r.slot_start_minutes),
    notes: String(r.notes ?? ''),
    slip_code: String(r.slip_code),
    slip_expires_at: normalizeSafeInt(r.slip_expires_at) ?? 0,
    clinic_notified: Boolean(r.clinic_notified),
    clinic_notify_channels: String(r.clinic_notify_channels ?? ''),
    patient_notified: Boolean(r.patient_notified),
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const ipRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.ip_daily_bookings ORDER BY ip_hash ASC, booking_date ASC',
  );
  const ip_daily_bookings: NormalizedIpDailyBookingRow[] = ipRaw.map((r) => ({
    ip_hash: String(r.ip_hash),
    booking_date: String(r.booking_date),
    count: Number(r.count),
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const cfgRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.desk_config ORDER BY key ASC',
  );
  const desk_config: NormalizedDeskConfigRow[] = cfgRaw.map((r) => ({
    key: String(r.key),
    value: String(r.value),
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const acctRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.portal_accounts ORDER BY id ASC',
  );
  const portal_accounts: NormalizedPortalAccountRow[] = acctRaw.map((r) => ({
    id: String(r.id),
    role: String(r.role) as NormalizedPortalAccountRow['role'],
    username: String(r.username),
    email: r.email === null ? null : String(r.email),
    display_name: String(r.display_name),
    password_hash: String(r.password_hash),
    permissions_json: String(r.permissions_json),
    active: Boolean(r.active),
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const deskSessRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.desk_sessions ORDER BY session_id_hash ASC',
  );
  const desk_sessions: NormalizedDeskSessionRow[] = deskSessRaw.map((r) => ({
    session_id_hash: String(r.session_id_hash),
    expires_at: normalizeSafeInt(r.expires_at) ?? 0,
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));

  const portalSessRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.portal_sessions ORDER BY session_id_hash ASC',
  );
  const portal_sessions: NormalizedPortalSessionRow[] = portalSessRaw.map((r) => ({
    session_id_hash: String(r.session_id_hash),
    account_id: String(r.account_id),
    role: String(r.role) as NormalizedPortalSessionRow['role'],
    expires_at: normalizeSafeInt(r.expires_at) ?? 0,
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));

  const clinRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.clinical_records ORDER BY id ASC',
  );
  const clinical_records: NormalizedClinicalRecordRow[] = clinRaw.map((r) => ({
    id: String(r.id),
    appointment_id: String(r.appointment_id),
    patient_name: String(r.patient_name),
    patient_phone: String(r.patient_phone),
    chief_complaint: String(r.chief_complaint ?? ''),
    clinical_notes: String(r.clinical_notes ?? ''),
    treatment_plan: String(r.treatment_plan ?? ''),
    follow_up_date: r.follow_up_date === null ? null : String(r.follow_up_date),
    updated_by_account_id: String(r.updated_by_account_id),
    updated_by_name: String(r.updated_by_name),
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const clinicalAuditRaw = await executePgQuery<Record<string, unknown>>(executor, 'SELECT * FROM public.clinical_record_audit_log ORDER BY id ASC');
  const clinical_record_audit_log: NormalizedClinicalRecordAuditRow[] = clinicalAuditRaw.map((r) => ({
    id: String(r.id), clinical_record_id: String(r.clinical_record_id), appointment_id: String(r.appointment_id),
    previous_snapshot_json: r.previous_snapshot_json === null ? null : String(r.previous_snapshot_json),
    new_snapshot_json: String(r.new_snapshot_json), actor_account_id: String(r.actor_account_id),
    actor_name: String(r.actor_name), created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));
  const appointmentAuditRaw = await executePgQuery<Record<string, unknown>>(executor, 'SELECT * FROM public.appointment_audit_log ORDER BY id ASC');
  const appointment_audit_log: NormalizedAppointmentAuditRow[] = appointmentAuditRaw.map((r) => ({
    id: String(r.id), appointment_id: String(r.appointment_id), action: String(r.action) as NormalizedAppointmentAuditRow['action'],
    previous_status: String(r.previous_status) as NormalizedAppointmentAuditRow['previous_status'],
    next_status: String(r.next_status) as NormalizedAppointmentAuditRow['next_status'], actor_id: String(r.actor_id),
    actor_name: String(r.actor_name), actor_role: String(r.actor_role) as NormalizedAppointmentAuditRow['actor_role'],
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));
  const portalAuditRaw = await executePgQuery<Record<string, unknown>>(executor, 'SELECT * FROM public.portal_account_audit_log ORDER BY id ASC');
  const portal_account_audit_log: NormalizedPortalAccountAuditRow[] = portalAuditRaw.map((r) => ({
    id: String(r.id), actor_account_id: String(r.actor_account_id), actor_name: String(r.actor_name),
    target_account_id: String(r.target_account_id), action: String(r.action) as NormalizedPortalAccountAuditRow['action'],
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));

  const payRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.payments ORDER BY id ASC',
  );
  const payments: NormalizedPaymentRow[] = payRaw.map((r) => ({
    id: String(r.id),
    receipt_number: String(r.receipt_number),
    appointment_id: String(r.appointment_id),
    patient_name: String(r.patient_name),
    appointment_date: String(r.appointment_date),
    treatment_description: String(r.treatment_description),
    total_bill_paise: Number(r.total_bill_paise),
    amount_paid_paise: Number(r.amount_paid_paise),
    outstanding_balance_paise: Number(r.outstanding_balance_paise),
    payment_mode: String(r.payment_mode) as NormalizedPaymentRow['payment_mode'],
    payment_status: String(r.payment_status) as NormalizedPaymentRow['payment_status'],
    transaction_ref: String(r.transaction_ref ?? ''),
    confirmed_received: Boolean(r.confirmed_received),
    payment_at: normalizeIsoTimestamp(r.payment_at) ?? '',
    recorded_by_account_id: String(r.recorded_by_account_id),
    recorded_by_name: String(r.recorded_by_name),
    recorded_by_role: String(r.recorded_by_role) as NormalizedPaymentRow['recorded_by_role'],
    refunded_paise: Number(r.refunded_paise),
    idempotency_key: r.idempotency_key === null ? null : String(r.idempotency_key),
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
    updated_at: normalizeIsoTimestamp(r.updated_at) ?? '',
  }));

  const auditRaw = await executePgQuery<Record<string, unknown>>(
    executor,
    'SELECT * FROM public.payment_audit_log ORDER BY id ASC',
  );
  const payment_audit_log: NormalizedPaymentAuditRow[] = auditRaw.map((r) => ({
    id: String(r.id),
    payment_id: String(r.payment_id),
    action: String(r.action) as NormalizedPaymentAuditRow['action'],
    actor_account_id: String(r.actor_account_id),
    actor_username: String(r.actor_username),
    actor_role: String(r.actor_role) as NormalizedPaymentAuditRow['actor_role'],
    details_json: String(r.details_json),
    created_at: normalizeIsoTimestamp(r.created_at) ?? '',
  }));

  const fkRows = await executePgQuery<Record<string, unknown>>(
    executor,
    `SELECT
       (SELECT COUNT(*)::int FROM public.clinical_records c LEFT JOIN public.appointments a ON a.id = c.appointment_id WHERE a.id IS NULL) AS orphan_clinical,
       (SELECT COUNT(*)::int FROM public.payments p LEFT JOIN public.appointments a ON a.id = p.appointment_id WHERE a.id IS NULL) AS orphan_payments,
       (SELECT COUNT(*)::int FROM public.payment_audit_log l LEFT JOIN public.payments p ON p.id = l.payment_id WHERE p.id IS NULL) AS orphan_audit,
       (SELECT COUNT(*)::int FROM public.appointment_audit_log l LEFT JOIN public.appointments a ON a.id = l.appointment_id WHERE a.id IS NULL) AS orphan_appointment_audit,
       (SELECT COUNT(*)::int FROM public.clinical_record_audit_log l LEFT JOIN public.clinical_records c ON c.id = l.clinical_record_id AND c.appointment_id = l.appointment_id WHERE c.id IS NULL) AS orphan_clinical_audit,
       (SELECT COUNT(*)::int FROM public.portal_account_audit_log l LEFT JOIN public.portal_accounts actor ON actor.id = l.actor_account_id LEFT JOIN public.portal_accounts target ON target.id = l.target_account_id WHERE actor.id IS NULL OR target.id IS NULL) AS orphan_portal_audit,
       (SELECT COUNT(*)::int FROM public.portal_sessions s LEFT JOIN public.portal_accounts pa ON pa.id = s.account_id WHERE pa.id IS NULL) AS orphan_portal_sessions,
       (SELECT COUNT(*)::int FROM (SELECT visit_date, slot_start_minutes FROM public.appointments WHERE status = 'confirmed' GROUP BY visit_date, slot_start_minutes HAVING COUNT(*) > 1) d) AS dup_slots`,
  );
  const fk = fkRows[0] ?? {};

  return {
    dataset: {
      appointments,
      ip_daily_bookings,
      desk_config,
      portal_accounts,
      desk_sessions,
      portal_sessions,
      clinical_records,
      clinical_record_audit_log,
      appointment_audit_log,
      portal_account_audit_log,
      payments,
      payment_audit_log,
    },
    referentialIntegrity: {
      orphanClinicalRecords: Number(fk.orphan_clinical ?? 0),
      orphanPayments: Number(fk.orphan_payments ?? 0),
      orphanPaymentAuditLogs: Number(fk.orphan_audit ?? 0),
      orphanAppointmentAuditLogs: Number(fk.orphan_appointment_audit ?? 0),
      orphanClinicalRecordAuditLogs: Number(fk.orphan_clinical_audit ?? 0),
      orphanPortalAccountAuditLogs: Number(fk.orphan_portal_audit ?? 0),
      orphanPortalSessions: Number(fk.orphan_portal_sessions ?? 0),
      duplicateConfirmedSlots: Number(fk.dup_slots ?? 0),
    },
  };
}

export async function reconcileSqliteWithPostgres(options: {
  sqlitePath: string;
  pgPool: PgPoolLike;
  snapshotNowMs?: number;
  includeExpiredSessions?: boolean;
}): Promise<ReconciliationReport> {
  const snapshotNowMs = options.snapshotNowMs ?? Date.now();
  const includeExpiredSessions = options.includeExpiredSessions ?? false;

  const validated = validateAndExtractSqliteSource(options.sqlitePath, {
    snapshotNowMs,
    includeExpiredSessions,
  });
  const sourceDataset = validated.dataset;

  const client = await options.pgPool.connect();
  let pgResult: Awaited<ReturnType<typeof fetchPostgresNormalizedDataset>>;
  try {
    await client.query('BEGIN READ ONLY');
    await client.query("SET LOCAL statement_timeout = '30000ms'");
    pgResult = await fetchPostgresNormalizedDataset(client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }

  const targetDataset = pgResult.dataset;
  const tableResults = {} as Record<MigrationTableName, TableReconciliationResult>;

  for (const table of MIGRATION_TABLE_ORDER) {
    const srcRows = sourceDataset[table] as unknown as Array<Record<string, unknown>>;
    const tgtRows = targetDataset[table] as unknown as Array<Record<string, unknown>>;
    const srcPks = srcRows.map((r) => getRowPk(table, r));
    const tgtPks = tgtRows.map((r) => getRowPk(table, r));
    const diff = setDiff(srcPks, tgtPks);
    const srcSha = computeCanonicalTableSha256(srcRows);
    const tgtSha = computeCanonicalTableSha256(tgtRows);

    tableResults[table] = {
      table,
      sourceEligibleCount: srcRows.length,
      sourceTotalCount: validated.report.tableCounts[table],
      targetCount: tgtRows.length,
      rowCountMatched: srcRows.length === tgtRows.length,
      missingPrimaryKeys: diff.missing.slice(0, 50),
      extraPrimaryKeys: diff.extra.slice(0, 50),
      pkSetMatched: diff.missing.length === 0 && diff.extra.length === 0,
      sourceSha256: srcSha,
      targetSha256: tgtSha,
      checksumMatched: srcSha === tgtSha,
    };
  }

  const srcStatuses = summarizeAppointmentStatuses(sourceDataset.appointments);
  const tgtStatuses = summarizeAppointmentStatuses(targetDataset.appointments);
  const statusesMatched =
    srcStatuses.confirmed === tgtStatuses.confirmed &&
    srcStatuses.completed === tgtStatuses.completed &&
    srcStatuses.cancelled === tgtStatuses.cancelled;

  const srcNotif = summarizeNotifications(sourceDataset.appointments);
  const tgtNotif = summarizeNotifications(targetDataset.appointments);
  const notifMatched =
    srcNotif.clinicNotified === tgtNotif.clinicNotified &&
    srcNotif.patientNotified === tgtNotif.patientNotified;

  const srcPay = summarizePaymentAggregates(sourceDataset.payments);
  const tgtPay = summarizePaymentAggregates(targetDataset.payments);
  const payMatched = JSON.stringify(srcPay) === JSON.stringify(tgtPay);

  const srcDeskHash = hashDeskConfigValues(sourceDataset.desk_config);
  const tgtDeskHash = hashDeskConfigValues(targetDataset.desk_config);
  const deskMatched = srcDeskHash === tgtDeskHash;

  const srcAccountsSummary = sourceDataset.portal_accounts.map((a) => ({
    id: a.id,
    role: a.role,
    active: a.active,
    passwordPrefix: a.password_hash.slice(0, 20),
    passwordSha256: crypto.createHash('sha256').update(a.password_hash).digest('hex'),
    permissionsJson: a.permissions_json,
  }));
  const tgtAccountsSummary = targetDataset.portal_accounts.map((a) => ({
    id: a.id,
    role: a.role,
    active: a.active,
    passwordPrefix: a.password_hash.slice(0, 20),
    passwordSha256: crypto.createHash('sha256').update(a.password_hash).digest('hex'),
    permissionsJson: a.permissions_json,
  }));
  const accountsParityMatched =
    JSON.stringify(srcAccountsSummary) === JSON.stringify(tgtAccountsSummary);

  const expiredSessionsInTarget =
    targetDataset.desk_sessions.filter((s) => s.expires_at <= snapshotNowMs).length +
    targetDataset.portal_sessions.filter((s) => s.expires_at <= snapshotNowMs).length;

  const fkAudit = pgResult.referentialIntegrity;
  const zeroOrphans =
    fkAudit.orphanClinicalRecords === 0 &&
    fkAudit.orphanPayments === 0 &&
    fkAudit.orphanPaymentAuditLogs === 0 &&
    fkAudit.orphanAppointmentAuditLogs === 0 &&
    fkAudit.orphanClinicalRecordAuditLogs === 0 &&
    fkAudit.orphanPortalAccountAuditLogs === 0 &&
    fkAudit.orphanPortalSessions === 0 &&
    fkAudit.duplicateConfirmedSlots === 0;

  const allCountsMatch = MIGRATION_TABLE_ORDER.every((t) => tableResults[t].rowCountMatched);
  const allPksMatch = MIGRATION_TABLE_ORDER.every((t) => tableResults[t].pkSetMatched);
  const allChecksumsMatch = MIGRATION_TABLE_ORDER.every((t) => tableResults[t].checksumMatched);

  const checks: ReconciliationCheckDetail[] = [
    {
      id: 1,
      name: 'Row counts across all 12 tables',
      passed: allCountsMatch,
      detail: allCountsMatch
        ? 'All 12 table counts match eligible SQLite rows.'
        : 'Row count mismatch detected on one or more tables.',
    },
    {
      id: 2,
      name: 'Primary-key set equality',
      passed: allPksMatch,
      detail: allPksMatch ? 'Zero missing or unexpected primary keys.' : 'Primary-key set discrepancy found.',
    },
    {
      id: 3,
      name: 'Canonical per-table SHA-256 checksums',
      passed: allChecksumsMatch,
      detail: allChecksumsMatch
        ? 'Deterministic canonical digests match verbatim across all 12 tables.'
        : 'Row digest mismatch detected.',
    },
    {
      id: 4,
      name: 'Appointment status breakdown totals',
      passed: statusesMatched,
      detail: `confirmed=${tgtStatuses.confirmed}, completed=${tgtStatuses.completed}, cancelled=${tgtStatuses.cancelled}`,
    },
    {
      id: 5,
      name: 'Notification boolean totals',
      passed: notifMatched,
      detail: `clinic_notified=${tgtNotif.clinicNotified}, patient_notified=${tgtNotif.patientNotified}`,
    },
    {
      id: 6,
      name: 'Payment ledger exact integer paise totals & accounting parity',
      passed: payMatched && tgtPay.invariantViolations === 0,
      detail: `count=${tgtPay.count}, bill=${tgtPay.totalBillPaise}, paid_gross=${tgtPay.amountPaidPaise}, net=${tgtPay.netCollectedPaise}, outstanding=${tgtPay.outstandingBalancePaise}, refunded=${tgtPay.refundedPaise}, dedup_bill=${tgtPay.dedupAppointmentBillPaise}, dedup_outstanding=${tgtPay.dedupAppointmentOutstandingPaise}, violations=${tgtPay.invariantViolations}`,
    },
    {
      id: 7,
      name: 'Audit trail integrity',
      passed:
        tableResults.payment_audit_log.rowCountMatched && tableResults.appointment_audit_log.rowCountMatched &&
        tableResults.clinical_record_audit_log.rowCountMatched && tableResults.portal_account_audit_log.rowCountMatched &&
        fkAudit.orphanPaymentAuditLogs === 0 && fkAudit.orphanAppointmentAuditLogs === 0 &&
        fkAudit.orphanClinicalRecordAuditLogs === 0 && fkAudit.orphanPortalAccountAuditLogs === 0,
      detail: `payment=${targetDataset.payment_audit_log.length}/${fkAudit.orphanPaymentAuditLogs} orphan(s), appointment=${targetDataset.appointment_audit_log.length}/${fkAudit.orphanAppointmentAuditLogs} orphan(s), clinical=${targetDataset.clinical_record_audit_log.length}/${fkAudit.orphanClinicalRecordAuditLogs} orphan(s), portal=${targetDataset.portal_account_audit_log.length}/${fkAudit.orphanPortalAccountAuditLogs} orphan(s)`,
    },
    {
      id: 8,
      name: 'Clinical records parity & FK integrity',
      passed:
        tableResults.clinical_records.rowCountMatched && fkAudit.orphanClinicalRecords === 0,
      detail: `rows=${targetDataset.clinical_records.length}, orphans=${fkAudit.orphanClinicalRecords}`,
    },
    {
      id: 9,
      name: 'Portal accounts role/active/permissions & scrypt hash parity',
      passed: accountsParityMatched,
      detail: `accounts=${targetDataset.portal_accounts.length}, matched=${accountsParityMatched}`,
    },
    {
      id: 10,
      name: 'Expired session exclusion & active session parity',
      passed:
        (includeExpiredSessions || expiredSessionsInTarget === 0) &&
        tableResults.desk_sessions.checksumMatched &&
        tableResults.portal_sessions.checksumMatched,
      detail: `desk_active=${targetDataset.desk_sessions.length}, portal_active=${targetDataset.portal_sessions.length}, expired_in_target=${expiredSessionsInTarget}`,
    },
    {
      id: 11,
      name: 'Desk passcode config hash parity',
      passed: deskMatched,
      detail: `entries=${targetDataset.desk_config.length}, sha256=${tgtDeskHash.slice(0, 16)}...`,
    },
    {
      id: 12,
      name: 'Zero-orphan referential integrity & confirmed slot uniqueness',
      passed: zeroOrphans,
      detail: `orphans(clin=${fkAudit.orphanClinicalRecords}, pay=${fkAudit.orphanPayments}, pay_audit=${fkAudit.orphanPaymentAuditLogs}, appt_audit=${fkAudit.orphanAppointmentAuditLogs}, clinical_audit=${fkAudit.orphanClinicalRecordAuditLogs}, portal_audit=${fkAudit.orphanPortalAccountAuditLogs}, psess=${fkAudit.orphanPortalSessions}), dup_slots=${fkAudit.duplicateConfirmedSlots}`,
    },
  ];

  return {
    ok: checks.every((c) => c.passed),
    checkedAtIso: new Date().toISOString(),
    snapshotNowMs,
    includeExpiredSessions,
    tables: tableResults,
    checks,
    appointmentStatuses: { source: srcStatuses, target: tgtStatuses, matched: statusesMatched },
    notifications: { source: srcNotif, target: tgtNotif, matched: notifMatched },
    paymentAggregates: { source: srcPay, target: tgtPay, matched: payMatched },
    deskConfigHash: { sourceSha256: srcDeskHash, targetSha256: tgtDeskHash, matched: deskMatched },
    referentialIntegrity: {
      ...fkAudit,
      expiredSessionsInTarget,
    },
  };
}
