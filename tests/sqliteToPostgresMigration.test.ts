import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  initializeDatabaseRuntime,
  verifyScryptPasscodeHash,
} from '../server/db/index.ts';
import {
  parsePgConnectionConfigFromEnv,
  createManagedPgPool,
  closePgPool,
  executePgQuery,
} from '../server/pgConnection.ts';
import {
  MigrationValidationFailureError,
  runSqliteToPostgresMigration,
} from '../server/migration/migrateSqliteToPostgres.ts';
import { reconcileSqliteWithPostgres } from '../server/migration/reconcileDatabases.ts';
import {
  inspectSqliteSnapshotIdentity,
  validateAndExtractSqliteSource,
  writeRedactedRejectLog,
} from '../server/migration/validateSqliteSource.ts';
import { MIGRATION_TABLE_ORDER } from '../server/migration/types.ts';
import { initBookingsDb, closeBookingsDb, createAppointmentRecord, claimDeskPasscodeHash, createDeskSessionRecord, incrementDailyIpBookingCount, updateAppointmentDeliveryMetadata, updateAppointmentStatus } from '../server/bookingsDb.ts';
import { initPortalTables, upsertConfiguredPortalAccountsList, createPortalSessionRecord, upsertClinicalRecord, createPaymentRecord, processPaymentRefund, getAppointmentBillingSnapshot, summarizePayments, appendAppointmentAudit, appendPortalAccountAudit } from '../server/portalDb.ts';
import { spawn } from 'node:child_process';

function hashScryptForTest(secret: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(secret, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Failed to get free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function httpRequestJson(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = options.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = { ...(options.headers || {}) };
    if (payload !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
    }
    const req = http.request(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.reqPath,
        headers: reqHeaders,
        timeout: 4000,
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          let json: Record<string, unknown> = {};
          try {
            json = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            json = { raw };
          }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, json });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('HTTP timeout')));
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

function createEmptyClinicSqliteSchema(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS appointments (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'completed', 'cancelled')),
      patient_name TEXT NOT NULL,
      patient_age TEXT,
      patient_gender TEXT,
      patient_phone TEXT NOT NULL,
      patient_city TEXT,
      patient_state TEXT,
      visit_reason TEXT NOT NULL,
      visit_date TEXT NOT NULL,
      time_slot TEXT NOT NULL,
      slot_start_minutes INTEGER NOT NULL,
      notes TEXT NOT NULL DEFAULT '',
      slip_code TEXT UNIQUE NOT NULL,
      slip_expires_at INTEGER NOT NULL,
      clinic_notified INTEGER NOT NULL DEFAULT 0,
      clinic_notify_channels TEXT NOT NULL DEFAULT '',
      patient_notified INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_appointments_active_slot
      ON appointments (visit_date, slot_start_minutes)
      WHERE status = 'confirmed';
    CREATE TABLE IF NOT EXISTS ip_daily_bookings (
      ip_hash TEXT NOT NULL,
      booking_date TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (ip_hash, booking_date)
    );
    CREATE TABLE IF NOT EXISTS desk_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS desk_sessions (
      session_id_hash TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_accounts (
      id TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK (role IN ('staff', 'doctor')),
      username TEXT NOT NULL,
      email TEXT,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      permissions_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portal_sessions (
      session_id_hash TEXT PRIMARY KEY,
      account_id TEXT NOT NULL REFERENCES portal_accounts(id) ON DELETE CASCADE,
      role TEXT NOT NULL CHECK (role IN ('staff', 'doctor')),
      expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS clinical_records (
      id TEXT PRIMARY KEY,
      appointment_id TEXT NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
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
  `);
  return db;
}

test('SQLite read-only validator inspects an isolated snapshot without requiring workspace patient data', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-mig-snapshot-'));
  const fixturePath = path.join(tempDir, 'clinic-bookings.sqlite');
  const fixtureDb = createEmptyClinicSqliteSchema(fixturePath);
  fixtureDb.close();

  try {
    const before = inspectSqliteSnapshotIdentity(fixturePath);
    assert.ok(before.fileBytes > 0);
    assert.match(before.sha256, /^[a-f0-9]{64}$/);

    const validated = validateAndExtractSqliteSource(fixturePath);
    assert.equal(validated.report.ok, true);
    assert.equal(validated.report.rejects.length, 0);
    assert.equal(validated.report.missingTables.length, 0);

    const after = inspectSqliteSnapshotIdentity(fixturePath);
    assert.equal(after.sha256, before.sha256);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});

test('Phase 3 audit histories validate and extract from SQLite while legacy sources may omit them', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-mig-audit-history-'));
  const fixturePath = path.join(tempDir, 'clinic-audit-history.sqlite');
  const db = createEmptyClinicSqliteSchema(fixturePath);
  const createdAt = '2026-12-29T10:00:00.000Z';

  try {
    db.exec(`
      CREATE TABLE clinical_record_audit_log (
        id TEXT PRIMARY KEY, clinical_record_id TEXT NOT NULL, appointment_id TEXT NOT NULL,
        previous_snapshot_json TEXT, new_snapshot_json TEXT NOT NULL, actor_account_id TEXT NOT NULL,
        actor_name TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE appointment_audit_log (
        id TEXT PRIMARY KEY, appointment_id TEXT NOT NULL, action TEXT NOT NULL,
        previous_status TEXT NOT NULL, next_status TEXT NOT NULL, actor_id TEXT NOT NULL,
        actor_name TEXT NOT NULL, actor_role TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE portal_account_audit_log (
        id TEXT PRIMARY KEY, actor_account_id TEXT NOT NULL, actor_name TEXT NOT NULL,
        target_account_id TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    db.prepare(`INSERT INTO appointments
      (id, patient_name, patient_phone, visit_reason, visit_date, time_slot, slot_start_minutes,
       slip_code, slip_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('appt-audit-1', 'Test Patient', '9876543210', 'Checkup', '2026-12-30', '10:00 AM – 10:30 AM', 600, 'slip-audit-1', Date.now() + 86_400_000, createdAt, createdAt);
    const passwordHash = hashScryptForTest('AuditTest#2026');
    const insertAccount = db.prepare(`INSERT INTO portal_accounts
      (id, role, username, display_name, password_hash, permissions_json, active, created_at, updated_at)
      VALUES (?, 'staff', ?, ?, ?, '{}', 1, ?, ?)`);
    insertAccount.run('acct-audit-actor', 'audit.actor', 'Audit Actor', passwordHash, createdAt, createdAt);
    insertAccount.run('acct-audit-target', 'audit.target', 'Audit Target', passwordHash, createdAt, createdAt);
    db.prepare(`INSERT INTO clinical_records
      (id, appointment_id, patient_name, patient_phone, clinical_notes, updated_by_account_id,
       updated_by_name, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run('clinical-audit-1', 'appt-audit-1', 'Test Patient', '9876543210', 'Private note', 'acct-audit-actor', 'Audit Actor', createdAt, createdAt);
    db.prepare(`INSERT INTO clinical_record_audit_log VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'clinical-history-1', 'clinical-audit-1', 'appt-audit-1', null,
      JSON.stringify({ clinicalNotes: 'Private note' }), 'acct-audit-actor', 'Audit Actor', createdAt,
    );
    db.prepare(`INSERT INTO appointment_audit_log VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      'appointment-history-1', 'appt-audit-1', 'status_changed', 'confirmed', 'completed',
      'legacy-desk', 'Clinic Desk', 'legacy_desk', createdAt,
    );
    db.prepare(`INSERT INTO portal_account_audit_log VALUES (?, ?, ?, ?, ?, ?)`).run(
      'portal-history-1', 'acct-audit-actor', 'Audit Actor', 'acct-audit-target', 'permissions_updated', createdAt,
    );
  } finally {
    db.close();
  }

  try {
    const validated = validateAndExtractSqliteSource(fixturePath);
    assert.equal(validated.report.ok, true, JSON.stringify(validated.report.rejects));
    assert.equal(MIGRATION_TABLE_ORDER.length, 12);
    assert.equal(validated.report.tableCounts.clinical_record_audit_log, 1);
    assert.equal(validated.report.tableCounts.appointment_audit_log, 1);
    assert.equal(validated.report.tableCounts.portal_account_audit_log, 1);
    assert.equal(validated.dataset.clinical_record_audit_log[0]?.id, 'clinical-history-1');
    assert.equal(validated.dataset.appointment_audit_log[0]?.actor_role, 'legacy_desk');
    assert.equal(validated.dataset.portal_account_audit_log[0]?.action, 'permissions_updated');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('SQLite validator detects invalid records, never silently discards, and redacts PII/secrets in reject log', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-mig-validate-'));
  const sqlitePath = path.join(tmpDir, 'bad-source.sqlite');
  const rejectLogPath = path.join(tmpDir, 'migration-rejects.jsonl');
  const db = createEmptyClinicSqliteSchema(sqlitePath);

  try {
    const nowIso = '2026-12-13T10:00:00.000Z';
    // Valid appointment
    db.prepare(
      `INSERT INTO appointments (id, status, patient_name, patient_phone, visit_reason, visit_date, time_slot, slot_start_minutes, slip_code, slip_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('appt-valid-1', 'confirmed', 'Secret Patient Name', '9876543210', 'Scaling', '2026-12-20', '10:30 AM – 11:00 AM', 630, 'slip-ok-1', Date.now() + 86400_000, nowIso, nowIso);

    // Invalid date appointment
    db.prepare(
      `INSERT INTO appointments (id, status, patient_name, patient_phone, visit_reason, visit_date, time_slot, slot_start_minutes, slip_code, slip_expires_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('appt-bad-date', 'confirmed', 'Hidden PII Name', '9123456789', 'Checkup', '2026-02-30', '11:00 AM – 11:30 AM', 660, 'slip-bad-1', Date.now() + 86400_000, nowIso, nowIso);

    // Bad scrypt hash in portal_accounts
    db.prepare(
      `INSERT INTO portal_accounts (id, role, username, email, display_name, password_hash, permissions_json, active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('acct-bad-hash', 'staff', 'BadUser', 'bad@clinic.local', 'Bad Staff', 'plaintext-password=LeakedPassword123', '{}', 1, nowIso, nowIso);

    // Orphan clinical record referencing rejected appointment
    db.prepare(
      `INSERT INTO clinical_records (id, appointment_id, patient_name, patient_phone, clinical_notes, updated_by_account_id, updated_by_name, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run('clin-orphan-1', 'appt-bad-date', 'Hidden PII Name', '9123456789', 'Sensitive note text', 'acct-bad-hash', 'Dr Test', nowIso, nowIso);
  } finally {
    db.close();
  }

  // Trigger non-empty WAL warning check via inspectSqliteSnapshotIdentity
  const walFile = `${sqlitePath}-wal`;
  fs.writeFileSync(walFile, Buffer.from('fake-wal-bytes'));
  const snap = inspectSqliteSnapshotIdentity(sqlitePath);
  assert.equal(snap.walPresent, true);
  assert.ok(snap.walBytes > 0);
  assert.ok(snap.walWarning?.includes('Active non-empty SQLite WAL'));

  const bundle = validateAndExtractSqliteSource(sqlitePath);
  assert.equal(bundle.report.ok, false);
  assert.equal(bundle.report.rejects.length, 3);

  const reasons = bundle.report.rejects.map((r) => `${r.table}:${r.reasonCode}`).sort();
  assert.deepEqual(reasons, [
    'appointments:INVALID_VISIT_DATE',
    'clinical_records:ORPHAN_APPOINTMENT_FK',
    'portal_accounts:INVALID_SCRYPT_HASH',
  ]);

  writeRedactedRejectLog(rejectLogPath, bundle.report.rejects);
  const logContent = fs.readFileSync(rejectLogPath, 'utf8');
  assert.equal(logContent.includes('Hidden PII Name'), false);
  assert.equal(logContent.includes('9123456789'), false);
  assert.equal(logContent.includes('Sensitive note text'), false);
  assert.equal(logContent.includes('LeakedPassword123'), false);

  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('Financial reconciliation regression: amount_paid_paise is gross before refunds, net collected & outstanding balance reconcile cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-fin-regress-'));
  const sqlitePath = path.join(tmpDir, 'financial-regression.sqlite');
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  process.env.BOOKINGS_DB_PATH = sqlitePath;

  try {
    initBookingsDb();
    initPortalTables();

    upsertConfiguredPortalAccountsList([
      {
        id: 'acct-fin-staff',
        role: 'staff',
        username: 'fin_staff',
        displayName: 'Finance Desk',
        password: 'FinPassword#2026',
        permissions: {
          canRecordPayments: true,
          canEditPayments: true,
          canRefundPayments: true,
          canManageAppointments: true,
          canEditClinicalNotes: false,
        },
      },
    ]);

    const actorStaff = {
      id: 'acct-fin-staff',
      role: 'staff' as const,
      username: 'fin_staff',
      displayName: 'Finance Desk',
      permissions: {
        canRecordPayments: true,
        canEditPayments: true,
        canRefundPayments: true,
        canManageAppointments: true,
        canEditClinicalNotes: false,
      },
    };

    const a1 = createAppointmentRecord({
      id: 'fin-appt-1',
      patientName: 'Patient One',
      patientPhone: '9848091001',
      visitReason: 'Crown',
      visitDate: '2026-12-21',
      timeSlot: '10:30 AM – 11:00 AM',
      slotStartMinutes: 630,
      notes: '',
      slipTtlMs: 86400_000,
    });
    const a2 = createAppointmentRecord({
      id: 'fin-appt-2',
      patientName: 'Patient Two',
      patientPhone: '9848091002',
      visitReason: 'Implant',
      visitDate: '2026-12-21',
      timeSlot: '11:00 AM – 11:30 AM',
      slotStartMinutes: 660,
      notes: '',
      slipTtlMs: 86400_000,
    });
    const a3 = createAppointmentRecord({
      id: 'fin-appt-3',
      patientName: 'Patient Three',
      patientPhone: '9848091003',
      visitReason: 'Checkup',
      visitDate: '2026-12-22',
      timeSlot: '11:30 AM – 12:00 PM',
      slotStartMinutes: 690,
      notes: '',
      slipTtlMs: 86400_000,
    });

    // Scenario matching the Stage 6 rehearsal numbers:
    // ₹6,500 bill, ₹4,000 paid -> ₹2,500 outstanding
    createPaymentRecord({
      appointmentId: a1.id,
      treatmentDescription: 'Crown Balance',
      totalBill: 6500,
      amountPaid: 4000,
      paymentMode: 'UPI',
      paymentConfirmed: true,
      transactionRef: 'UPI-FIN-1',
      actor: actorStaff,
    });

    // ₹15,000 bill, ₹15,000 paid, then ₹2,500 refunded -> amount_paid_paise stays GROSS 1,500,000;
    // net collected becomes 1,250,000 and outstanding_balance_paise becomes 250,000
    const p2 = createPaymentRecord({
      appointmentId: a2.id,
      treatmentDescription: 'Implant Restoration',
      totalBill: 15000,
      amountPaid: 15000,
      paymentMode: 'Card',
      paymentConfirmed: true,
      transactionRef: 'CARD-FIN-2',
      actor: actorStaff,
    });
    const refundedP2 = processPaymentRefund({
      paymentId: p2.payment.id,
      refundAmount: 2500,
      reason: 'Discount refund adjustment',
      actor: actorStaff,
    });
    assert.ok(refundedP2);
    assert.equal(refundedP2.payment.amountPaid, 15000, 'amountPaid remains GROSS pre-refund');
    assert.equal(refundedP2.payment.refundedAmount, 2500);
    assert.equal(refundedP2.payment.outstandingBalance, 2500);

    // ₹500 bill, ₹500 paid -> ₹0 outstanding
    createPaymentRecord({
      appointmentId: a3.id,
      treatmentDescription: 'Consultation',
      totalBill: 500,
      amountPaid: 500,
      paymentMode: 'Cash',
      paymentConfirmed: true,
      actor: actorStaff,
    });

    const summary = summarizePayments();
    assert.equal(summary.totalCollected, 17000); // 1,950,000 gross - 250,000 refund = 1,700,000 paise
    assert.equal(summary.totalRefunded, 2500); // 250,000 paise
    assert.equal(summary.totalOutstandingBalance, 5000); // 2,200,000 - 1,700,000 = 500,000 paise

    // Verify raw DB column relationship directly:
    const rawCheck = new DatabaseSync(sqlitePath, { readOnly: true });
    try {
      const totals = rawCheck
        .prepare(
          `SELECT
             SUM(total_bill_paise) AS bill,
             SUM(amount_paid_paise) AS gross_paid,
             SUM(refunded_paise) AS refunded,
             SUM(outstanding_balance_paise) AS outstanding
           FROM payments`,
        )
        .get() as Record<string, number>;
      assert.equal(totals.bill, 2_200_000);
      assert.equal(totals.gross_paid, 1_950_000);
      assert.equal(totals.refunded, 250_000);
      assert.equal(totals.outstanding, 500_000);
      assert.equal(totals.bill - (totals.gross_paid - totals.refunded), totals.outstanding);
    } finally {
      rawCheck.close();
    }

    // Multi-installment + partial refund + pending invoice on a single appointment
    const aMulti = createAppointmentRecord({
      id: 'fin-appt-multi',
      patientName: 'Multi Installment Patient',
      patientPhone: '9848091004',
      visitReason: 'Aligners',
      visitDate: '2026-12-23',
      timeSlot: '12:00 PM – 12:30 PM',
      slotStartMinutes: 720,
      notes: '',
      slipTtlMs: 86400_000,
    });
    createPaymentRecord({
      appointmentId: aMulti.id,
      treatmentDescription: 'Aligners Installment 1',
      totalBill: 10000,
      amountPaid: 4000,
      paymentMode: 'Cash',
      paymentConfirmed: true,
      actor: actorStaff,
    });
    const inst2 = createPaymentRecord({
      appointmentId: aMulti.id,
      treatmentDescription: 'Aligners Installment 2',
      totalBill: 10000,
      amountPaid: 6000,
      paymentMode: 'UPI',
      paymentConfirmed: true,
      transactionRef: 'UPI-INST-2',
      actor: actorStaff,
    });
    processPaymentRefund({
      paymentId: inst2.payment.id,
      refundAmount: 2000,
      reason: 'Tray cancellation partial refund',
      actor: actorStaff,
    });
    createPaymentRecord({
      appointmentId: aMulti.id,
      treatmentDescription: 'Aligners Pending Balance Invoice',
      totalBill: 10000,
      amountPaid: 0,
      paymentMode: 'Card',
      paymentConfirmed: false,
      markAsPending: true,
      actor: actorStaff,
    });

    const billingSnap = getAppointmentBillingSnapshot(aMulti.id);
    assert.ok(billingSnap);
    assert.equal(billingSnap.establishedTotalBill, 10000);
    assert.equal(billingSnap.totalNetCollected, 8000); // 4000 + (6000 - 2000) + 0
    assert.equal(billingSnap.remainingOutstanding, 2000); // 10000 - 8000
  } finally {
    closeBookingsDb();
    if (prevDbPath === undefined) {
      delete process.env.BOOKINGS_DB_PATH;
    } else {
      process.env.BOOKINGS_DB_PATH = prevDbPath;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Migration execute blocks active non-empty SQLite WAL unless explicitly allowed', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-wal-guard-'));
  const sqlitePath = path.join(tmpDir, 'wal-guarded.sqlite');
  const db = createEmptyClinicSqliteSchema(sqlitePath);
  db.close();
  fs.writeFileSync(`${sqlitePath}-wal`, Buffer.from('uncheckpointed-wal-data'));

  try {
    await assert.rejects(
      () =>
        runSqliteToPostgresMigration({
          sqlitePath,
          mode: 'execute',
          pgConfig: {
            connectionString: 'postgresql://postgres@127.0.0.1:55433/kdc_stage6_rehearsal',
            ssl: { ca: 'dummy-pem', rejectUnauthorized: true },
            max: 5,
            connectionTimeoutMillis: 3000,
            idleTimeoutMillis: 10000,
            query_timeout: 5000,
            sanitizedTarget: '127.0.0.1:55433/kdc_stage6_rehearsal',
          },
        }),
      /non-empty -wal/,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

const liveMigUrl = process.env.TEST_MIGRATION_DATABASE_URL?.trim();
const liveAppUrl = process.env.TEST_MIGRATION_APP_URL?.trim();

function assertSafeRehearsalTarget(urlStr: string): void {
  const parsed = new URL(urlStr);
  assert.equal(parsed.hostname, '127.0.0.1', 'Rehearsal test refuses non-loopback host');
  assert.equal(Number(parsed.port), 55433, 'Rehearsal test refuses ports other than 55433');
  assert.notEqual(
    Number(parsed.port),
    5432,
    'Rehearsal test refuses Windows PostgreSQL port 5432',
  );
  assert.equal(
    parsed.pathname,
    '/kdc_stage6_rehearsal',
    'Rehearsal test targets disposable kdc_stage6_rehearsal database only',
  );
}

test(
  'Stage 6 Live PG18 Rehearsal: 12-table populated migration, interruption resume, idempotency, 12-point reconciliation & kdc_app server verification',
  {
    skip:
      !liveMigUrl || !liveAppUrl
        ? 'TEST_MIGRATION_DATABASE_URL / TEST_MIGRATION_APP_URL not configured for isolated 55433 rehearsal'
        : false,
  },
  async () => {
    assertSafeRehearsalTarget(liveMigUrl!);
    assertSafeRehearsalTarget(liveAppUrl!);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-stage6-rehearsal-'));
    const sqlitePath = path.join(tmpDir, 'clinic-populated-fixture.sqlite');
    const checkpointPath = path.join(tmpDir, 'checkpoint.json');
    const rejectLogPath = path.join(tmpDir, 'rejects.jsonl');

    // Clean disposable rehearsal tables before fixture load
    const migPgCfg = parsePgConnectionConfigFromEnv({
      ...process.env,
      DATABASE_URL: liveMigUrl!,
    });
    const cleanupManaged = createManagedPgPool(migPgCfg);
    try {
      const c = await cleanupManaged.pool.connect();
      try {
        await c.query(
          `TRUNCATE TABLE
             public.payment_audit_log,
             public.portal_account_audit_log,
             public.appointment_audit_log,
             public.clinical_record_audit_log,
             public.payments,
             public.clinical_records,
             public.portal_sessions,
             public.portal_accounts,
             public.desk_sessions,
             public.desk_config,
             public.ip_daily_bookings,
             public.appointments`,
        );
      } finally {
        c.release();
      }
    } finally {
      await closePgPool(cleanupManaged.pool, 3000);
    }

    // Build comprehensive populated SQLite database using the real application SQLite repositories!
    const prevDbPath = process.env.BOOKINGS_DB_PATH;
    process.env.BOOKINGS_DB_PATH = sqlitePath;

    const snapshotNowMs = Date.now();
    const activeDeskSid = crypto.createHash('sha256').update('kdc-desk-sid:live-desk-sid-1234').digest('hex');
    const expiredDeskSid = crypto.createHash('sha256').update('kdc-desk-sid:expired-desk-sid-9999').digest('hex');
    const activePortalSid = crypto.createHash('sha256').update('kdc-portal-sid:live-portal-sid-1234').digest('hex');
    const expiredPortalSid = crypto.createHash('sha256').update('kdc-portal-sid:expired-portal-sid-9999').digest('hex');

    let confirmedApptId = '';
    let completedApptId = '';
    let oldPaidApptId = '';
    let cancelledApptId = '';

    try {
      initBookingsDb();
      initPortalTables();

      assert.equal(claimDeskPasscodeHash('DeskPass#Stage6'), true);
      createDeskSessionRecord(activeDeskSid, snapshotNowMs + 3600_000);
      createDeskSessionRecord(expiredDeskSid, snapshotNowMs - 60_000);

      incrementDailyIpBookingCount('203.0.113.10', '2026-12-20');
      incrementDailyIpBookingCount('203.0.113.10', '2026-12-20');
      incrementDailyIpBookingCount('198.51.100.44', '2026-12-20');

      const appt1 = createAppointmentRecord({
        id: 'kdc-reh-appt-1',
        patientName: 'Aarav Rao',
        patientAge: '34',
        patientGender: 'Male',
        patientPhone: '9848011111',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Root Canal Evaluation',
        visitDate: '2026-12-21',
        timeSlot: '10:30 AM – 11:00 AM',
        slotStartMinutes: 630,
        notes: 'Upper right molar pain',
        slipTtlMs: 30 * 86400_000,
      });
      confirmedApptId = appt1.id;
      updateAppointmentDeliveryMetadata(appt1.id, {
        clinicNotified: true,
        clinicNotifyChannels: ['whatsapp'],
        patientNotified: true,
      });

      const appt2 = createAppointmentRecord({
        id: 'kdc-reh-appt-2',
        patientName: 'Bhavani Devi',
        patientAge: '42',
        patientGender: 'Female',
        patientPhone: '9848022222',
        visitReason: 'Crown Fitting',
        visitDate: '2026-12-21',
        timeSlot: '11:00 AM – 11:30 AM',
        slotStartMinutes: 660,
        notes: '',
        slipTtlMs: 30 * 86400_000,
      });
      updateAppointmentStatus(appt2.id, 'completed');
      appendAppointmentAudit({
        appointmentId: appt2.id,
        action: 'status_changed',
        previousStatus: 'confirmed',
        nextStatus: 'completed',
        actorId: 'acct-env-staff',
        actorName: 'Rehearsal Front Desk',
        actorRole: 'staff',
      });
      completedApptId = appt2.id;

      const appt3 = createAppointmentRecord({
        id: 'kdc-reh-appt-3',
        patientName: 'Chaitanya Kumar',
        patientPhone: '9848033333',
        visitReason: 'Routine Checkup',
        visitDate: '2026-12-22',
        timeSlot: '11:30 AM – 12:00 PM',
        slotStartMinutes: 690,
        notes: 'Rescheduled',
        slipTtlMs: 30 * 86400_000,
      });
      updateAppointmentStatus(appt3.id, 'cancelled');
      cancelledApptId = appt3.id;

      const appt4 = createAppointmentRecord({
        id: 'kdc-reh-appt-old-paid',
        patientName: 'Dhanush Reddy',
        patientPhone: '9848044444',
        visitReason: 'Implant Follow-Up',
        visitDate: '2025-02-15',
        timeSlot: '04:00 PM – 04:30 PM',
        slotStartMinutes: 960,
        notes: 'Historical paid visit preserved across retention',
        slipTtlMs: 30 * 86400_000,
      });
      updateAppointmentStatus(appt4.id, 'completed');
      oldPaidApptId = appt4.id;

      upsertConfiguredPortalAccountsList([
        {
          id: 'acct-custom-staff-1',
          role: 'staff',
          username: 'manual_migrated_staff',
          email: 'manual.staff@krishnadental.example',
          displayName: 'Migrated Manual Desk Staff',
          password: 'ManualMigrated#Stage6',
          permissions: {
            canRecordPayments: true,
            canEditPayments: true,
            canRefundPayments: true,
            canManageAppointments: true,
            canEditClinicalNotes: false,
          },
        },
        {
          id: 'acct-env-staff',
          role: 'staff',
          username: 'rehearsal_staff',
          email: 'staff@krishnadental.example',
          displayName: 'Rehearsal Front Desk',
          password: 'StaffPassword#Stage6',
          permissions: {
            canRecordPayments: true,
            canEditPayments: true,
            canRefundPayments: true,
            canManageAppointments: true,
            canEditClinicalNotes: false,
          },
        },
        {
          id: 'acct-env-doctor',
          role: 'doctor',
          username: 'dr_saravan_reh',
          email: 'doctor@krishnadental.example',
          displayName: 'Dr. Saravan Kumar Vemula, BDS',
          password: 'DoctorPassword#Stage6',
          permissions: {
            canRecordPayments: false,
            canEditPayments: false,
            canRefundPayments: false,
            canManageAppointments: true,
            canEditClinicalNotes: true,
          },
        },
      ]);
      appendPortalAccountAudit({
        actorAccountId: 'acct-env-staff',
        actorName: 'Rehearsal Front Desk',
        targetAccountId: 'acct-env-doctor',
        action: 'permissions_updated',
      });

      createPortalSessionRecord(activePortalSid, 'acct-custom-staff-1', 'staff', snapshotNowMs + 3600_000);
      createPortalSessionRecord(expiredPortalSid, 'acct-env-doctor', 'doctor', snapshotNowMs - 60_000);

      const actorDoctor = {
        id: 'acct-env-doctor',
        role: 'doctor' as const,
        username: 'dr_saravan_reh',
        displayName: 'Dr. Saravan Kumar Vemula, BDS',
        permissions: {
          canRecordPayments: false,
          canEditPayments: false,
          canRefundPayments: false,
          canManageAppointments: true,
          canEditClinicalNotes: true,
        },
      };

      upsertClinicalRecord({
        appointmentId: completedApptId,
        chiefComplaint: 'Sensitivity after temporary crown',
        clinicalNotes: 'Zirconia crown cemented cleanly, occlusion verified.',
        treatmentPlan: 'Warm saline rinses for 48 hours.',
        followUpDate: '2026-12-28',
        actor: actorDoctor,
      });

      upsertClinicalRecord({
        appointmentId: confirmedApptId,
        chiefComplaint: 'Molar ache',
        clinicalNotes: 'IOPA X-ray reviewed.',
        treatmentPlan: 'RCT sitting 1 scheduled.',
        actor: actorDoctor,
      });

      const actorStaff = {
        id: 'acct-env-staff',
        role: 'staff' as const,
        username: 'rehearsal_staff',
        displayName: 'Rehearsal Front Desk',
        permissions: {
          canRecordPayments: true,
          canEditPayments: true,
          canRefundPayments: true,
          canManageAppointments: true,
          canEditClinicalNotes: false,
        },
      };

      createPaymentRecord({
        appointmentId: completedApptId,
        treatmentDescription: 'Zirconia Crown Balance',
        totalBill: 6500,
        amountPaid: 4000,
        paymentMode: 'UPI',
        paymentConfirmed: true,
        transactionRef: 'UPI-REH-1001',
        idempotencyKey: 'idemp-reh-1',
        actor: actorStaff,
      });

      const p2 = createPaymentRecord({
        appointmentId: oldPaidApptId,
        treatmentDescription: 'Implant Restoration',
        totalBill: 15000,
        amountPaid: 15000,
        paymentMode: 'Card',
        paymentConfirmed: true,
        transactionRef: 'CARD-REH-2002',
        actor: actorStaff,
      });

      processPaymentRefund({
        paymentId: p2.payment.id,
        refundAmount: 2500,
        reason: 'Adjustment discount approved',
        actor: actorStaff,
      });

      createPaymentRecord({
        appointmentId: cancelledApptId,
        treatmentDescription: 'Consultation Advance',
        totalBill: 500,
        amountPaid: 500,
        paymentMode: 'Cash',
        paymentConfirmed: true,
        transactionRef: '',
        actor: actorStaff,
      });
    } finally {
      closeBookingsDb();
      if (prevDbPath === undefined) {
        delete process.env.BOOKINGS_DB_PATH;
      } else {
        process.env.BOOKINGS_DB_PATH = prevDbPath;
      }
    }

    // 1. Dry-run pre-flight
    const drySummary = await runSqliteToPostgresMigration({
      sqlitePath,
      mode: 'dry-run',
      pgConfig: migPgCfg,
      snapshotNowMs,
      rejectLogPath,
    });
    assert.equal(drySummary.validation.ok, true);
    assert.equal(drySummary.schemaVerification.ok, true);
    assert.deepEqual(drySummary.skippedExpiredSessionCounts, {
      desk_sessions: 1,
      portal_sessions: 1,
    });

    // 2. Execute with simulated failures at multiple boundaries:
    //    (a) pre-commit failure in appointments batch 1 (after batch 0 commits and persists partial-table checkpoint),
    //    (b) post-commit / pre-checkpoint failure in payments batch 0 (verifying transactional resume idempotency),
    //    (c) pre-commit failure in payments batch 1.
    let crashedAppts = false;
    let crashedPostCommitPay0 = false;
    let injectedCrash = false;

    await assert.rejects(
      () =>
        runSqliteToPostgresMigration({
          sqlitePath,
          mode: 'execute',
          pgConfig: migPgCfg,
          snapshotNowMs,
          batchSize: 2,
          checkpointPath,
          rejectLogPath,
          onBeforeBatchCommit: (table, batchIndex) => {
            if (table === 'appointments' && batchIndex === 1 && !crashedAppts) {
              crashedAppts = true;
              throw new Error('Simulated pre-commit crash on appointments batch 1');
            }
          },
        }),
      /Simulated pre-commit crash/,
    );
    assert.equal(fs.existsSync(checkpointPath), true);

    await assert.rejects(
      () =>
        runSqliteToPostgresMigration({
          sqlitePath,
          mode: 'execute',
          pgConfig: migPgCfg,
          snapshotNowMs,
          batchSize: 1,
          resumeFromCheckpointPath: checkpointPath,
          rejectLogPath,
          onAfterBatchCommit: (table, batchIndex) => {
            if (table === 'payments' && batchIndex === 0 && !crashedPostCommitPay0) {
              crashedPostCommitPay0 = true;
              throw new Error('Simulated crash after PG commit before checkpoint persist');
            }
          },
        }),
      /Simulated crash after PG commit/,
    );

    await assert.rejects(
      () =>
        runSqliteToPostgresMigration({
          sqlitePath,
          mode: 'execute',
          pgConfig: migPgCfg,
          snapshotNowMs,
          batchSize: 1,
          resumeFromCheckpointPath: checkpointPath,
          rejectLogPath,
          onBeforeBatchCommit: (table, batchIndex) => {
            if (table === 'payments' && batchIndex === 1 && !injectedCrash) {
              injectedCrash = true;
              throw new Error('Simulated process crash mid-payments batch');
            }
          },
        }),
      /Simulated process crash/,
    );
    assert.equal(fs.existsSync(checkpointPath), true);

    const resumedSummary = await runSqliteToPostgresMigration({
      sqlitePath,
      mode: 'execute',
      pgConfig: migPgCfg,
      snapshotNowMs,
      batchSize: 1,
      resumeFromCheckpointPath: checkpointPath,
      rejectLogPath,
    });
    assert.equal(resumedSummary.resumedFromCheckpoint, true);
    assert.ok(resumedSummary.reconciliation);
    assert.equal(resumedSummary.reconciliation.ok, true);
    assert.equal(resumedSummary.reconciliation.checks.filter((c) => c.passed).length, 12);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.totalBillPaise, 2_200_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.amountPaidPaise, 1_950_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.refundedPaise, 250_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.netCollectedPaise, 1_700_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.outstandingBalancePaise, 500_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.dedupAppointmentBillPaise, 2_200_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.dedupAppointmentOutstandingPaise, 500_000);
    assert.equal(resumedSummary.reconciliation.paymentAggregates.target.invariantViolations, 0);

    // Snapshot PostgreSQL xmin & ctid before idempotent re-run to verify zero unintended row updates
    const ctidCheckManaged = createManagedPgPool(migPgCfg);
    let preAuditVersions: Array<{ id: string; xmin: string; ctid: string }> = [];
    let prePayVersions: Array<{ id: string; xmin: string; ctid: string }> = [];
    try {
      const c = await ctidCheckManaged.pool.connect();
      try {
        preAuditVersions = await executePgQuery<{ id: string; xmin: string; ctid: string }>(
          c,
          'SELECT id, xmin::text AS xmin, ctid::text AS ctid FROM public.payment_audit_log ORDER BY id ASC',
        );
        prePayVersions = await executePgQuery<{ id: string; xmin: string; ctid: string }>(
          c,
          'SELECT id, xmin::text AS xmin, ctid::text AS ctid FROM public.payments ORDER BY id ASC',
        );
      } finally {
        c.release();
      }

      // 3. Idempotent second execute pass produces zero errors, zero unintended tuple updates, and identical checksums
      const secondRunSummary = await runSqliteToPostgresMigration({
        sqlitePath,
        mode: 'execute',
        pgConfig: migPgCfg,
        snapshotNowMs,
        batchSize: 2,
        rejectLogPath,
      });
      assert.equal(secondRunSummary.reconciliation?.ok, true);
      for (const t of MIGRATION_TABLE_ORDER) {
        assert.equal(
          secondRunSummary.reconciliation!.tables[t].sourceSha256,
          resumedSummary.reconciliation!.tables[t].sourceSha256,
        );
      }

      const cAfter = await ctidCheckManaged.pool.connect();
      try {
        const postAuditVersions = await executePgQuery<{ id: string; xmin: string; ctid: string }>(
          cAfter,
          'SELECT id, xmin::text AS xmin, ctid::text AS ctid FROM public.payment_audit_log ORDER BY id ASC',
        );
        const postPayVersions = await executePgQuery<{ id: string; xmin: string; ctid: string }>(
          cAfter,
          'SELECT id, xmin::text AS xmin, ctid::text AS ctid FROM public.payments ORDER BY id ASC',
        );
        assert.deepEqual(postAuditVersions, preAuditVersions, 'payment_audit_log tuples must remain untouched on repeat execute');
        assert.deepEqual(postPayVersions, prePayVersions, 'unchanged payments tuples must not trigger unnecessary PG updates');

        // Verify desk_config non-overwrite guard when target already has a different config value
        await cAfter.query(
          `UPDATE public.desk_config SET value = $1 WHERE key = 'desk_passcode_hash'`,
          [hashScryptForTest('DifferentExistingPass#99')],
        );
      } finally {
        cAfter.release();
      }

      await assert.rejects(
        () =>
          runSqliteToPostgresMigration({
            sqlitePath,
            mode: 'execute',
            pgConfig: migPgCfg,
            snapshotNowMs,
            rejectLogPath,
          }),
        /desk_config\.desk_passcode_hash already exists in target PostgreSQL with a different value/,
      );

      // Explicit forceOverwriteConfig restores exact parity cleanly
      const forcedCfgSummary = await runSqliteToPostgresMigration({
        sqlitePath,
        mode: 'execute',
        pgConfig: migPgCfg,
        snapshotNowMs,
        forceOverwriteConfig: true,
        rejectLogPath,
      });
      assert.equal(forcedCfgSummary.reconciliation?.ok, true);

      const reportOutPath = process.env.TEST_REHEARSAL_REPORT_PATH?.trim();
      if (reportOutPath) {
        fs.writeFileSync(
          reportOutPath,
          JSON.stringify({ drySummary, resumedSummary, secondRunSummary }, null, 2),
          'utf8',
        );
      }
    } finally {
      await closePgPool(ctidCheckManaged.pool, 3000);
    }

    // 4. Verify least-privilege `kdc_app` runtime initialization preserves old payment-linked appointment,
    //    migrated scrypt desk passcode hash, active sessions, and excludes expired sessions
    const appRuntimeRes = await initializeDatabaseRuntime({
      env: {
        ...process.env,
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveAppUrl!,
      },
    });
    try {
      const oldAppt = await appRuntimeRes.runtime.bookings.getAppointmentById(oldPaidApptId);
      assert.ok(oldAppt, 'Historical appointment linked to payments MUST survive PG startup retention');
      const purgedCount = await appRuntimeRes.runtime.purgeExpiredRecords();
      assert.equal(typeof purgedCount, 'number');
      const oldApptAfterPurge = await appRuntimeRes.runtime.bookings.getAppointmentById(oldPaidApptId);
      assert.ok(oldApptAfterPurge);

      const storedDeskHash = await appRuntimeRes.runtime.bookings.getStoredDeskPasscodeHash();
      assert.ok(storedDeskHash);
      assert.equal(verifyScryptPasscodeHash('DeskPass#Stage6', storedDeskHash), true);
      assert.equal(await appRuntimeRes.runtime.bookings.hasActiveDeskSession(activeDeskSid), true);
      assert.equal(await appRuntimeRes.runtime.bookings.hasActiveDeskSession(expiredDeskSid), false);
      assert.notEqual(
        await appRuntimeRes.runtime.portals.resolveActivePortalSession(activePortalSid),
        null,
      );
      assert.equal(
        await appRuntimeRes.runtime.portals.resolveActivePortalSession(expiredPortalSid),
        null,
      );
    } finally {
      await appRuntimeRes.runtime.close();
    }

    // 5. Boot real production-mode Express server backed by PostgreSQL as `kdc_app` and verify HTTP flows
    const srvPort = await getFreePort();
    const srvLogs: string[] = [];
    const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(srvPort),
        HOST: '127.0.0.1',
        PUBLIC_APP_URL: 'https://clinic.example',
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: liveAppUrl!,
        DESK_SESSION_SECRET: 'd'.repeat(48),
        PDF_SIGNING_SECRET: 'p'.repeat(48),
        MFA_ENCRYPTION_KEY: 'mfa-mig-test-key-123456789012345678901',
        STAFF_PORTAL_USERNAME: 'rehearsal_staff',
        STAFF_PORTAL_PASSWORD: 'StaffPassword#Stage6',
        DOCTOR_PORTAL_USERNAME: 'dr_saravan_reh',
        DOCTOR_PORTAL_PASSWORD: 'DoctorPassword#Stage6',
        RATE_LIMIT_ALLOW_MEMORY: 'true',
        DEPLOYMENT_TOPOLOGY: 'single-instance',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout?.on('data', (d) => srvLogs.push(d.toString()));
    child.stderr?.on('data', (d) => srvLogs.push(d.toString()));

    try {
      // Wait for /healthz
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        if (child.exitCode !== null) {
          throw new Error(`Rehearsal server exited early (${child.exitCode}):\n${srvLogs.join('')}`);
        }
        try {
          const h = await httpRequestJson({ port: srvPort, method: 'GET', reqPath: '/healthz' });
          if (h.status === 200) break;
        } catch {
          // booting
        }
        await new Promise((r) => setTimeout(r, 100));
      }

      // Check availability reflects migrated confirmed slot
      const avail = await httpRequestJson({
        port: srvPort,
        method: 'GET',
        reqPath: '/api/appointments/availability?date=2026-12-21',
      });
      assert.equal(avail.status, 200);
      assert.deepEqual(avail.json.bookedSlotMinutes, [630]);

      // Verify non-env migrated manual staff account authenticates via HttpOnly cookie (SEC-M2)
      const manualStaffLogin = await httpRequestJson({
        port: srvPort,
        method: 'POST',
        reqPath: '/api/portal/staff/login',
        body: { identifier: 'manual_migrated_staff', password: 'ManualMigrated#Stage6' },
      });
      assert.equal(manualStaffLogin.status, 200);
      assert.equal('token' in manualStaffLogin.json, false);
      const staffCookie = String((manualStaffLogin.headers['set-cookie'] ?? [])[0] || '').split(';')[0];
      assert.match(staffCookie, /^kdc_portal_session=/);

      const doctorLogin = await httpRequestJson({
        port: srvPort,
        method: 'POST',
        reqPath: '/api/portal/doctor/login',
        body: { identifier: 'dr_saravan_reh', password: 'DoctorPassword#Stage6' },
      });
      assert.equal(doctorLogin.status, 200);
      assert.equal('token' in doctorLogin.json, false);
      const doctorCookie = String((doctorLogin.headers['set-cookie'] ?? [])[0] || '').split(';')[0];
      assert.match(doctorCookie, /^kdc_portal_session=/);

      // Verify payments ledger, summary & audit log via HTTP
      const payList = await httpRequestJson({
        port: srvPort,
        method: 'GET',
        reqPath: '/api/portal/payments',
        headers: { Cookie: staffCookie },
      });
      assert.equal(payList.status, 200);
      const paymentsArr = payList.json.payments as Array<Record<string, unknown>>;
      assert.equal(paymentsArr.length, 3);
      const summaryObj = payList.json.summary as Record<string, number>;
      assert.equal(summaryObj.totalRefunded, 2500);
      assert.equal(summaryObj.totalCollected, 17000);

      const refundedPay = paymentsArr.find((p) => Number(p.refundedAmount || 0) === 2500);
      assert.ok(refundedPay?.id);
      const auditRes = await httpRequestJson({
        port: srvPort,
        method: 'GET',
        reqPath: `/api/portal/payments/${encodeURIComponent(String(refundedPay.id))}/audit`,
        headers: { Cookie: staffCookie },
      });
      assert.equal(auditRes.status, 200);
      const auditEntries = auditRes.json.audit as Array<Record<string, unknown>>;
      assert.equal(auditEntries.length, 2);

      // Verify clinical record via HTTP
      const clinRes = await httpRequestJson({
        port: srvPort,
        method: 'GET',
        reqPath: '/api/portal/doctor/clinical-records?date=2026-12-21',
        headers: { Cookie: doctorCookie },
      });
      assert.equal(clinRes.status, 200);
      const records = clinRes.json.records as Array<Record<string, unknown>>;
      const rec = records.find((r) => r.appointmentId === completedApptId);
      assert.ok(rec);
      assert.equal(rec.followUpDate, '2026-12-28');
    } finally {
      if (child.exitCode === null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (child.exitCode === null) child.kill('SIGKILL');
            resolve();
          }, 5000);
          timer.unref();
          child.once('exit', () => {
            clearTimeout(timer);
            resolve();
          });
          child.kill('SIGTERM');
        });
      }
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);
