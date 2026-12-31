import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AppointmentInUseError,
  DatabaseTransactionError,
  DatabaseUnavailableError,
  DuplicatePaymentError,
  PaymentValidationError,
  SlotConflictError,
} from '../server/db/index.ts';
import { createSqliteDatabaseRuntime } from '../server/db/sqlite/SqliteDatabaseRuntime.ts';

function getFutureIsoDate(daysAhead = 5): string {
  const future = new Date(Date.now() + daysAhead * 24 * 60 * 60 * 1000);
  const y = future.getUTCFullYear();
  const m = String(future.getUTCMonth() + 1).padStart(2, '0');
  const d = String(future.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

test('SqliteDatabaseRuntime CRUD, atomic booking quotas, transaction rollback & error mapping', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-sqlite-adapter-1-'));
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  process.env.BOOKINGS_DB_PATH = path.join(tmpDir, 'adapter.sqlite');

  const runtime = createSqliteDatabaseRuntime();

  try {
    const initRes = await runtime.init();
    assert.equal(initRes.provider, 'sqlite');
    assert.equal(initRes.sanitizedTarget, 'adapter.sqlite');

    const healthBefore = await runtime.checkHealth();
    assert.equal(healthBefore.ok, true);
    assert.equal(healthBefore.provider, 'sqlite');

    const visitDate = getFutureIsoDate(3);
    const todayIst = getFutureIsoDate(0);

    // 1. Atomic booking: success persists appointment & increments IP count
    const res1 = await runtime.bookings.createAppointmentWithQuotas({
      appointment: {
        id: 'kdc-sql-1',
        patientName: 'Test Patient One',
        patientPhone: '9876500001',
        visitReason: 'Checkup',
        visitDate,
        timeSlot: '9:00 AM – 9:30 AM',
        slotStartMinutes: 540,
        notes: 'Initial note',
        slipTtlMs: 86_400_000,
      },
      clientIp: '198.51.100.10',
      istToday: todayIst,
      istMinutesNow: 480,
      maxDailyPerIp: 2,
      maxActivePerPhone: 2,
    });
    assert.equal(res1.outcome, 'created');
    assert.equal(
      await runtime.bookings.getDailyIpBookingCount('198.51.100.10', todayIst),
      1,
    );
    assert.equal(await runtime.bookings.hasActiveSlotConflict(visitDate, 540), true);

    // 2. Atomic booking: same slot rejected with SlotConflictError & NO IP increment
    await assert.rejects(
      () =>
        runtime.bookings.createAppointmentWithQuotas({
          appointment: {
            id: 'kdc-sql-slot-dup',
            patientName: 'Test Patient Conflict',
            patientPhone: '9876500002',
            visitReason: 'Cleaning',
            visitDate,
            timeSlot: '9:00 AM – 9:30 AM',
            slotStartMinutes: 540,
            notes: '',
            slipTtlMs: 86_400_000,
          },
          clientIp: '198.51.100.10',
          istToday: todayIst,
          istMinutesNow: 480,
          maxDailyPerIp: 2,
          maxActivePerPhone: 2,
        }),
      (err) => err instanceof SlotConflictError,
    );
    assert.equal(
      await runtime.bookings.getDailyIpBookingCount('198.51.100.10', todayIst),
      1,
      'Failed slot booking must not increment IP count',
    );
    assert.equal(await runtime.bookings.getAppointmentById('kdc-sql-slot-dup'), null);

    // 3. Phone limit enforcement leaves no partial record or IP increment
    const res2 = await runtime.bookings.createAppointmentWithQuotas({
      appointment: {
        id: 'kdc-sql-2',
        patientName: 'Test Patient One',
        patientPhone: '9876500001',
        visitReason: 'Follow-up',
        visitDate,
        timeSlot: '9:30 AM – 10:00 AM',
        slotStartMinutes: 570,
        notes: '',
        slipTtlMs: 86_400_000,
      },
      clientIp: '198.51.100.99',
      istToday: todayIst,
      istMinutesNow: 480,
      maxDailyPerIp: 2,
      maxActivePerPhone: 1,
    });
    assert.equal(res2.outcome, 'phone_limit_reached');
    assert.equal(
      await runtime.bookings.getDailyIpBookingCount('198.51.100.99', todayIst),
      0,
    );

    // 4. IP daily limit enforcement
    const res3 = await runtime.bookings.createAppointmentWithQuotas({
      appointment: {
        id: 'kdc-sql-3',
        patientName: 'Test Patient Two',
        patientPhone: '9876500003',
        visitReason: 'Checkup',
        visitDate,
        timeSlot: '10:00 AM – 10:30 AM',
        slotStartMinutes: 600,
        notes: '',
        slipTtlMs: 86_400_000,
      },
      clientIp: '198.51.100.10',
      istToday: todayIst,
      istMinutesNow: 480,
      maxDailyPerIp: 1,
      maxActivePerPhone: 2,
    });
    assert.equal(res3.outcome, 'ip_limit_reached');
    assert.equal(await runtime.bookings.getAppointmentById('kdc-sql-3'), null);

    // 5. CRUD lookups, delivery meta, history, cancel & Desk sessions
    const byId = await runtime.bookings.getAppointmentById('kdc-sql-1');
    assert.ok(byId);
    const bySlip = await runtime.bookings.getAppointmentBySlipCode(byId.slipCode);
    assert.equal(bySlip?.id, 'kdc-sql-1');
    const slipSummary = await runtime.bookings.resolveSlipCode(byId.slipCode);
    assert.equal(slipSummary?.patientName, 'Test Patient One');

    await runtime.bookings.updateAppointmentDeliveryMetadata('kdc-sql-1', {
      clinicNotified: true,
      clinicNotifyChannels: ['whatsapp:meta'],
      patientNotified: true,
    });
    const afterMeta = await runtime.bookings.getAppointmentById('kdc-sql-1');
    assert.equal(afterMeta?.clinicNotified, true);
    assert.deepEqual(afterMeta?.clinicNotifyChannels, ['whatsapp:meta']);

    const history = await runtime.bookings.listAppointmentHistoryByPhone('9876500001');
    assert.equal(history.length, 1);

    // Desk config & sessions
    assert.equal(await runtime.bookings.claimDeskPasscodeHash('adapter-secret-1'), true);
    assert.equal(await runtime.bookings.claimDeskPasscodeHash('adapter-secret-2'), false);
    assert.ok(await runtime.bookings.getStoredDeskPasscodeHash());

    await runtime.bookings.createDeskSessionRecord('sid-hash-1', Date.now() + 60_000);
    assert.equal(await runtime.bookings.hasActiveDeskSession('sid-hash-1'), true);
    assert.equal(await runtime.bookings.revokeDeskSessionRecord('sid-hash-1'), true);
    assert.equal(await runtime.bookings.hasActiveDeskSession('sid-hash-1'), false);

    // 6. Transaction commit & rollback invariants (no nested transactions)
    await assert.rejects(
      () =>
        runtime.withTransaction(async (tx) => {
          await tx.bookings.createAppointmentRecord(
            {
              id: 'kdc-sql-tx-rollback',
              patientName: 'Rollback Patient',
              patientPhone: '9876500009',
              visitReason: 'Checkup',
              visitDate,
              timeSlot: '10:30 AM – 11:00 AM',
              slotStartMinutes: 630,
              notes: '',
              slipTtlMs: 86_400_000,
            },
            tx,
          );
          // Attempt nested top-level transaction must fail cleanly & abort outer tx
          await runtime.withTransaction(async () => {});
        }),
      (err) => err instanceof DatabaseTransactionError,
    );
    assert.equal(await runtime.bookings.getAppointmentById('kdc-sql-tx-rollback'), null);

    // 7. Cancel frees slot & graceful close maps subsequent queries to DatabaseUnavailableError
    const cancelled = await runtime.bookings.cancelAppointmentBySlipCode(byId.slipCode);
    assert.equal(cancelled?.status, 'cancelled');
    assert.equal(await runtime.bookings.hasActiveSlotConflict(visitDate, 540), false);

    const closed = await runtime.close();
    assert.equal(closed.closed, true);
    const healthAfterClose = await runtime.checkHealth();
    assert.equal(healthAfterClose.ok, false);
    await assert.rejects(
      () => runtime.bookings.getAppointmentById('kdc-sql-1'),
      (err) => err instanceof DatabaseUnavailableError,
    );
  } finally {
    await runtime.close();
    if (prevDbPath === undefined) delete process.env.BOOKINGS_DB_PATH;
    else process.env.BOOKINGS_DB_PATH = prevDbPath;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows lock
    }
  }
});

test('SqlitePortalRepository auth, sessions, clinical notes, payment/refund atomicity & error mapping', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-sqlite-adapter-2-'));
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  process.env.BOOKINGS_DB_PATH = path.join(tmpDir, 'portal-adapter.sqlite');

  const runtime = createSqliteDatabaseRuntime();

  try {
    await runtime.init();

    // 1. Configure staff + doctor accounts with strict default permission isolation
    await runtime.portals.syncConfiguredPortalAccounts([
      {
        id: 'acct-staff-test',
        role: 'staff',
        username: 'staff.test',
        email: 'staff@test.local',
        password: 'StaffPassword#123',
        displayName: 'Staff Tester',
        permissions: {
          canRecordPayments: true,
          canEditPayments: true,
          canRefundPayments: true,
          canManageAppointments: true,
          canEditClinicalNotes: false,
        },
      },
      {
        id: 'acct-doctor-test',
        role: 'doctor',
        username: 'doctor.test',
        email: 'doctor@test.local',
        password: 'DoctorPassword#123',
        displayName: 'Dr. Saravan Kumar Vemula, BDS',
        permissions: {
          canRecordPayments: false,
          canEditPayments: false,
          canRefundPayments: false,
          canManageAppointments: true,
          canEditClinicalNotes: true,
        },
      },
    ]);

    assert.equal(
      await runtime.portals.getPortalRoleSetupMode('staff', true, true),
      'configured',
    );
    assert.equal(
      await runtime.portals.getPortalRoleSetupMode('staff', true, false),
      'locked',
    );

    const wrongPortal = await runtime.portals.authenticatePortalAccount(
      'doctor',
      'staff.test',
      'StaffPassword#123',
    );
    assert.equal(wrongPortal.ok, false);
    if (!wrongPortal.ok) assert.equal(wrongPortal.reason, 'WRONG_PORTAL');

    const staffAuth = await runtime.portals.authenticatePortalAccount(
      'staff',
      'staff@test.local',
      'StaffPassword#123',
    );
    assert.equal(staffAuth.ok, true);
    if (!staffAuth.ok) return;

    const docAuth = await runtime.portals.authenticatePortalAccount(
      'doctor',
      'doctor.test',
      'DoctorPassword#123',
    );
    assert.equal(docAuth.ok, true);
    if (!docAuth.ok) return;
    assert.equal(docAuth.account.permissions.canRecordPayments, false);

    // 2. Session lifecycle
    await runtime.portals.createPortalSessionRecord(
      'psid-hash-1',
      staffAuth.account.id,
      'staff',
      Date.now() + 60_000,
    );
    const resolvedSess = await runtime.portals.resolveActivePortalSession('psid-hash-1');
    assert.equal(resolvedSess?.account.username, 'staff.test');
    assert.equal(await runtime.portals.revokePortalSessionRecord('psid-hash-1'), true);
    assert.equal(await runtime.portals.resolveActivePortalSession('psid-hash-1'), null);

    // 3. Appointment + Clinical notes
    const visitDate = getFutureIsoDate(4);
    await runtime.bookings.createAppointmentRecord({
      id: 'kdc-pay-appt-1',
      patientName: 'Payment Parity Patient',
      patientPhone: '9876500044',
      visitReason: 'Root Canal',
      visitDate,
      timeSlot: '11:00 AM – 11:30 AM',
      slotStartMinutes: 660,
      notes: '',
      slipTtlMs: 86_400_000,
    });

    const clin = await runtime.portals.upsertClinicalRecord({
      appointmentId: 'kdc-pay-appt-1',
      chiefComplaint: 'Sensitivity',
      clinicalNotes: 'Assessment logged',
      treatmentPlan: 'RCT stage 1',
      followUpDate: visitDate,
      actor: docAuth.account,
    });
    assert.ok(clin);
    const loadedClin = await runtime.portals.getClinicalRecordByAppointmentId('kdc-pay-appt-1');
    assert.equal(loadedClin?.treatmentPlan, 'RCT stage 1');

    // 4. Transaction rollback around payment creation must roll back BOTH payment & audit row
    await assert.rejects(
      () =>
        runtime.withTransaction(async (tx) => {
          await tx.portals.createPaymentRecord(
            {
              appointmentId: 'kdc-pay-appt-1',
              treatmentDescription: 'Rolled back payment',
              totalBill: 2000,
              amountPaid: 500,
              paymentMode: 'Cash',
              paymentConfirmed: true,
              idempotencyKey: 'sql-adapter-rollback-idem',
              actor: staffAuth.account,
            },
            tx,
          );
          throw new Error('Force rollback after savepoint');
        }),
      /Force rollback/,
    );
    assert.equal((await runtime.portals.listPaymentRecords()).length, 0);

    // 5. Validation guards, idempotency, corrections, refunds & AppointmentInUseError
    await assert.rejects(
      () =>
        runtime.portals.createPaymentRecord({
          appointmentId: 'kdc-pay-appt-1',
          treatmentDescription: 'Unconfirmed UPI',
          totalBill: 2000,
          amountPaid: 500,
          paymentMode: 'UPI',
          paymentConfirmed: false,
          actor: staffAuth.account,
        }),
      (err) => err instanceof PaymentValidationError && err.code === 'PAYMENT_NOT_CONFIRMED',
    );

    const createdPay = await runtime.portals.createPaymentRecord({
      appointmentId: 'kdc-pay-appt-1',
      treatmentDescription: 'RCT Phase 1',
      totalBill: 2000,
      amountPaid: 750.5,
      paymentMode: 'UPI',
      transactionRef: 'UTR123456',
      paymentConfirmed: true,
      idempotencyKey: 'sql-adapter-idem-1',
      actor: staffAuth.account,
    });
    assert.equal(createdPay.payment.paymentStatus, 'Partially Paid');
    assert.equal(createdPay.payment.outstandingBalance, 1249.5);

    await assert.rejects(
      () =>
        runtime.portals.createPaymentRecord({
          appointmentId: 'kdc-pay-appt-1',
          treatmentDescription: 'RCT Phase 1',
          totalBill: 2000,
          amountPaid: 750.5,
          paymentMode: 'UPI',
          transactionRef: 'UTR123456',
          paymentConfirmed: true,
          idempotencyKey: 'sql-adapter-idem-1',
          actor: staffAuth.account,
        }),
      (err) => err instanceof DuplicatePaymentError,
    );

    const corrected = await runtime.portals.correctPaymentRecord({
      paymentId: createdPay.payment.id,
      transactionRef: 'UTR123456-CHK',
      reason: 'Added verification tag',
      actor: staffAuth.account,
    });
    assert.equal(corrected?.payment.transactionRef, 'UTR123456-CHK');

    const refunded = await runtime.portals.processPaymentRefund({
      paymentId: createdPay.payment.id,
      refundAmount: 250.5,
      reason: 'Adjustment refund',
      actor: staffAuth.account,
    });
    assert.equal(refunded?.payment.refundedAmount, 250.5);
    assert.equal(refunded?.payment.outstandingBalance, 1500);

    const audit = await runtime.portals.getPaymentAuditTrail(createdPay.payment.id);
    assert.deepEqual(
      audit.map((a) => a.action).sort(),
      ['corrected', 'created', 'refunded'],
    );

    const sum = await runtime.portals.summarizePayments();
    assert.equal(sum.totalUpiCollected, 500);
    assert.equal(sum.totalRefunded, 250.5);
    assert.equal(sum.totalOutstandingBalance, 1500);

    // Deleting an appointment with linked payment maps FK failure to AppointmentInUseError
    await assert.rejects(
      () => runtime.bookings.deleteAppointmentRecord('kdc-pay-appt-1'),
      (err) => err instanceof AppointmentInUseError,
    );

    // Patient summary reflects ledger
    const pts = await runtime.portals.listPatientSummaries();
    assert.equal(pts.length, 1);
    assert.equal(pts[0].totalPaid, 500);
    assert.equal(pts[0].outstandingBalance, 1500);
  } finally {
    await runtime.close();
    if (prevDbPath === undefined) delete process.env.BOOKINGS_DB_PATH;
    else process.env.BOOKINGS_DB_PATH = prevDbPath;
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {
      // Ignore transient Windows lock
    }
  }
});
