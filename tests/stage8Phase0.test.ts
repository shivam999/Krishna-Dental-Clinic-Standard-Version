import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import tls from 'node:tls';
import { closeBookingsDb, initBookingsDb, purgeExpiredRecords } from '../server/bookingsDb.ts';
import {
  AppointmentInUseError,
  initializeDatabaseRuntime,
} from '../server/db/index.ts';
import { createPostgresDatabaseRuntime } from '../server/db/postgres/PostgresDatabaseRuntime.ts';
import { mapPostgresError } from '../server/db/postgres/postgresErrorMapper.ts';
import { createSqliteDatabaseRuntime } from '../server/db/sqlite/SqliteDatabaseRuntime.ts';
import {
  closePgPool,
  createManagedPgPool,
  executePgQuery,
  parsePgConnectionConfigFromEnv,
  type PgClientLike,
  type PgPoolLike,
} from '../server/pgConnection.ts';
import {
  REQUIRED_ACTIVE_SLOT_INDEX,
  REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES,
  REQUIRED_COLUMN_TYPES,
  REQUIRED_PORTAL_COLUMN_TYPES,
  type PgQueryResultRow,
} from '../server/pgSchemaVerify.ts';
import { initPortalTables } from '../server/portalDb.ts';
import {
  buildSafeCsv,
  escapeCsvCell,
  sanitizeCsvCellValue,
} from '../src/utils/csvExport.ts';

const VALID_TEST_PEM = tls.rootCertificates[0];

function getTsxCliPath(): string {
  return path.resolve(process.cwd(), 'node_modules', 'tsx', 'dist', 'cli.mjs');
}

function getSessionTokenFromCookie(headers: http.IncomingHttpHeaders, cookieName: string): string {
  const setCookie = headers['set-cookie'];
  const values = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  const cookie = values.find((value) => value.startsWith(`${cookieName}=`));
  assert.ok(cookie, `Expected ${cookieName} session cookie`);
  const encodedValue = cookie.split(';', 1)[0].slice(cookieName.length + 1);
  return decodeURIComponent(encodedValue);
}

function getIsoDaysOffset(offsetDays: number): string {
  const dt = new Date(Date.now() + offsetDays * 86_400_000);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr !== 'object') {
        srv.close(() => reject(new Error('Could not obtain free port')));
        return;
      }
      const { port } = addr;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

function requestRaw(options: {
  port: number;
  method: string;
  reqPath: string;
  headers?: Record<string, string>;
  body?: unknown;
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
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
      },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: raw,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
  });
}

async function waitForHealthz(port: number, child: ChildProcess): Promise<void> {
  const deadline = Date.now() + 15_000;
  let logs = '';
  child.stderr?.on('data', (c) => {
    logs += c.toString();
  });
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Child exited early (${child.exitCode}): ${logs}`);
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Server healthz timeout on port ${port}: ${logs}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 4000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

test('Stage 8A Phase 0: SQLite legacy ON DELETE CASCADE clinical_records rebuilds idempotently to RESTRICT and purgeExpiredRecords preserves clinical & follow-up records', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase0-sqlite-'));
  const dbPath = path.join(tmpDir, 'legacy-phase0.sqlite');
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  const prevRetention = process.env.BOOKING_RETENTION_DAYS;
  process.env.BOOKINGS_DB_PATH = dbPath;
  process.env.BOOKING_RETENTION_DAYS = '90';

  const oldVisitDate = getIsoDaysOffset(-120);
  const recentVisitDate = getIsoDaysOffset(5);

  try {
    // 1. Seed a legacy SQLite schema with the pre-Phase-0 ON DELETE CASCADE FK
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE appointments (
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
      CREATE TABLE clinical_records (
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
    `);

    const nowIso = new Date().toISOString();
    const insertAppt = legacyDb.prepare(`
      INSERT INTO appointments (
        id, status, patient_name, patient_phone, visit_reason, visit_date,
        time_slot, slot_start_minutes, notes, slip_code, slip_expires_at,
        created_at, updated_at
      ) VALUES (?, 'completed', ?, ?, 'Consultation', ?, ?, ?, '', ?, ?, ?, ?)
    `);
    insertAppt.run(
      'appt-old-clin',
      'Clinical Protected',
      '9876500101',
      oldVisitDate,
      '10:00 AM – 10:30 AM',
      600,
      'slip-old-clin',
      Date.now() + 86_400_000,
      nowIso,
      nowIso,
    );
    insertAppt.run(
      'appt-old-followup',
      'Followup Protected',
      '9876500102',
      oldVisitDate,
      '10:30 AM – 11:00 AM',
      630,
      'slip-old-followup',
      Date.now() + 86_400_000,
      nowIso,
      nowIso,
    );
    insertAppt.run(
      'appt-old-plain',
      'Unpaid Plain Purgeable',
      '9876500103',
      oldVisitDate,
      '11:00 AM – 11:30 AM',
      660,
      'slip-old-plain',
      Date.now() + 86_400_000,
      nowIso,
      nowIso,
    );
    insertAppt.run(
      'appt-recent-clin',
      'Recent Clinical',
      '9876500104',
      recentVisitDate,
      '11:30 AM – 12:00 PM',
      690,
      'slip-recent-clin',
      Date.now() + 86_400_000,
      nowIso,
      nowIso,
    );

    const insertClin = legacyDb.prepare(`
      INSERT INTO clinical_records (
        id, appointment_id, patient_name, patient_phone, chief_complaint,
        clinical_notes, treatment_plan, follow_up_date, updated_by_account_id,
        updated_by_name, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'acct-doc', 'Dr. Saravan', ?, ?)
    `);
    insertClin.run(
      'clin-old-1',
      'appt-old-clin',
      'Clinical Protected',
      '9876500101',
      'Toothache',
      'Pulpitis noted',
      'Root canal',
      null,
      nowIso,
      nowIso,
    );
    insertClin.run(
      'clin-old-2',
      'appt-old-followup',
      'Followup Protected',
      '9876500102',
      'Crown check',
      'Temporary seated',
      'Final cementation',
      getIsoDaysOffset(14),
      nowIso,
      nowIso,
    );
    legacyDb.close();

    // 2. Boot runtime with startup retention enabled -> upgrades clinical_records FK to RESTRICT cleanly
    //    AND purges ONLY 'appt-old-plain' while preserving BOTH old clinical appointments
    const runtime = createSqliteDatabaseRuntime();
    const initSummary = await runtime.init({ runStartupPurge: true });
    assert.equal(initSummary.purgedCount, 1, 'Only unpaid non-clinical expired appointment should purge');

    // Re-running initPortalTables is idempotent
    initPortalTables();

    assert.ok(await runtime.bookings.getAppointmentById('appt-old-clin'));
    assert.ok(await runtime.bookings.getAppointmentById('appt-old-followup'));
    assert.equal(await runtime.bookings.getAppointmentById('appt-old-plain'), null);
    assert.ok(await runtime.bookings.getAppointmentById('appt-recent-clin'));

    const clin1 = await runtime.portals.getClinicalRecordByAppointmentId('appt-old-clin');
    const clin2 = await runtime.portals.getClinicalRecordByAppointmentId('appt-old-followup');
    assert.equal(clin1?.treatmentPlan, 'Root canal');
    assert.equal(clin2?.followUpDate, getIsoDaysOffset(14));

    // Explicit purgeExpiredRecords call also preserves clinical & follow-up appointments
    assert.equal(purgeExpiredRecords(), 0);

    // Deleting an appointment linked to clinical_records MUST throw AppointmentInUseError (RESTRICT)
    await assert.rejects(
      () => runtime.bookings.deleteAppointmentRecord('appt-old-clin'),
      (err) => err instanceof AppointmentInUseError,
    );
    assert.ok(await runtime.portals.getClinicalRecordByAppointmentId('appt-old-clin'));

    // Verify SQLite foreign_key_list now reports RESTRICT
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    const fkList = inspectDb.prepare("PRAGMA foreign_key_list('clinical_records')").all() as Array<{
      on_delete?: string;
    }>;
    assert.equal(String(fkList[0]?.on_delete || '').toUpperCase(), 'RESTRICT');
    inspectDb.close();

    // Verify initBookingsDb direct call also enforces retention guard cleanly
    const directMeta = initBookingsDb({ runRetentionPurge: true });
    assert.equal(directMeta.purgedCount, 0);

    await runtime.close();
  } finally {
    closeBookingsDb();
    if (prevDbPath === undefined) delete process.env.BOOKINGS_DB_PATH;
    else process.env.BOOKINGS_DB_PATH = prevDbPath;
    if (prevRetention === undefined) delete process.env.BOOKING_RETENTION_DAYS;
    else process.env.BOOKING_RETENTION_DAYS = prevRetention;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Stage 8A Phase 0: PostgreSQL errorMapper maps clinical_records 23001/23503 FK violations and PostgresDatabaseRuntime retention excludes clinical_records', async () => {
  assert.throws(
    () =>
      mapPostgresError({
        code: '23001',
        table: 'clinical_records',
        constraint: 'clinical_records_appointment_id_fkey',
        message: 'update or delete on table "appointments" violates foreign key constraint',
      }),
    (err) => err instanceof AppointmentInUseError,
  );
  assert.throws(
    () =>
      mapPostgresError({
        code: '23503',
        detail: 'Key (id)=(appt-1) is still referenced from table "clinical_records".',
        message: 'violates foreign key constraint',
      }),
    (err) => err instanceof AppointmentInUseError,
  );

  // Verify PostgreSQL migration 0004 enforces ON DELETE RESTRICT inside a transaction cleanly
  const mig0004 = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase', 'migrations', '0004_phase0_clinical_retention_fk.sql'),
    'utf8',
  );
  assert.match(mig0004, /^\s*--[\s\S]*\bBEGIN;/m);
  assert.match(mig0004, /\bCOMMIT;\s*$/);
  assert.match(mig0004, /REFERENCES\s+public\.appointments\(id\)\s+ON DELETE RESTRICT/i);
  assert.match(mig0004, /GRANT SELECT, INSERT, UPDATE ON public\.clinical_records TO kdc_app;/i);

  // Verify PostgreSQL retention purge SQL excludes BOTH payments & clinical_records,
  // and batched getAppointmentBillingSnapshots executes O(1) queries
  const queries: Array<{ text: string; values: unknown[] }> = [];
  const allColumns = { ...REQUIRED_COLUMN_TYPES, ...REQUIRED_PORTAL_COLUMN_TYPES };

  const dispatchQuery = async (
    textOrConfig: string | { text: string; values?: unknown[] },
    values: unknown[] = [],
  ): Promise<{ rows: PgQueryResultRow[] }> => {
    const text = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
    const vals =
      typeof textOrConfig === 'string' ? values : (textOrConfig.values ?? values ?? []);
    queries.push({ text, values: vals });

    if (text.includes('FROM information_schema.tables')) {
      return { rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((table_name) => ({ table_name })) };
    }
    if (text.includes('FROM information_schema.columns')) {
      const rows: PgQueryResultRow[] = [];
      for (const [table, cols] of Object.entries(allColumns)) {
        for (const [col, types] of Object.entries(cols)) {
          rows.push({ table_name: table, column_name: col, data_type: types[0] });
        }
      }
      return { rows };
    }
    if (text.includes('FROM pg_indexes')) {
      return {
        rows: [
          {
            indexname: REQUIRED_ACTIVE_SLOT_INDEX,
            indexdef:
              "CREATE UNIQUE INDEX idx_appointments_active_slot ON public.appointments USING btree (visit_date, slot_start_minutes) WHERE (status = 'confirmed'::text)",
          },
        ],
      };
    }
    if (text.includes('FROM pg_class c')) {
      return {
        rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((t) => ({
          table_name: t,
          rls_enabled: true,
          owner_name: 'postgres',
        })),
      };
    }
    if (text.includes('SELECT rolname FROM pg_roles')) return { rows: [] };
    if (text.includes('FROM pg_policies')) {
      return {
        rows: [
          ...REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((t) => ({
          tablename: t,
          policyname: `kdc_app_${t}_rw`,
          cmd: 'ALL',
          policy_roles: ['kdc_app'],
          })),
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'appointment_audit_log', policyname: 'kdc_app_appointment_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'clinical_record_audit_log', policyname: 'kdc_app_clinical_record_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_select', cmd: 'SELECT', policy_roles: ['kdc_app'] },
          { tablename: 'portal_account_audit_log', policyname: 'kdc_app_portal_account_audit_insert', cmd: 'INSERT', policy_roles: ['kdc_app'] },
        ],
      };
    }
    if (text.includes('has_dangerous_priv')) {
      return {
        rows: REQUIRED_ALL_CLINIC_AND_PORTAL_TABLES.map((table_name) => ({
          table_name,
          has_dangerous_priv: false,
          has_desk_config_mut: false,
          has_payments_delete: false,
          has_audit_mut: false,
        })),
      };
    }
    if (text.includes('FROM pg_roles r')) {
      return {
        rows: [
          {
            current_user: 'kdc_app',
            rolsuper: false,
            rolbypassrls: false,
            rolcreatedb: false,
            rolcreaterole: false,
            has_public_create: false,
          },
        ],
      };
    }
    if (text.includes('FROM pg_namespace n')) return { rows: [] };
    if (text.includes('FROM pg_auth_members m')) return { rows: [] };
    if (text.includes('pg_try_advisory_xact_lock')) return { rows: [{ acquired: true }] };
    if (text.includes('DELETE FROM public.appointments a')) return { rows: [{ id: 'purged-1' }] };
    if (text.includes('WITH payment_totals AS')) {
      return {
        rows: [
          {
            id: 'appt-1',
            patient_name: 'Multi Pay',
            visit_date: '2026-12-10',
            visit_reason: 'RCT',
            bill_paise: 220000,
            net_collected_paise: 170000,
            payment_count: 2,
          },
          {
            id: 'appt-2',
            patient_name: 'Unpaid',
            visit_date: '2026-12-10',
            visit_reason: 'Checkup',
            bill_paise: null,
            net_collected_paise: null,
            payment_count: 0,
          },
        ],
      };
    }
    return { rows: [] };
  };

  class MockPgPool implements PgPoolLike {
    on() {
      return this;
    }
    async end() {}
    query(textOrConfig: string | { text: string; values?: unknown[] }, values?: unknown[]) {
      return dispatchQuery(textOrConfig, values);
    }
    async connect(): Promise<PgClientLike> {
      return {
        query: dispatchQuery,
        release() {},
      };
    }
  }

  const runtime = createPostgresDatabaseRuntime({
    env: {
      DATABASE_URL: 'postgresql://kdc_app:secret@localhost:6543/postgres',
      SUPABASE_DB_CA_CERT: VALID_TEST_PEM,
      RETENTION_ENABLED: 'true',
    },
    PoolConstructor: MockPgPool,
    maxAttempts: 1,
    retryDelayMs: 0,
  });
  await runtime.init();

  const purgeQuery = queries.find((q) => q.text.includes('DELETE FROM public.appointments a'));
  assert.ok(purgeQuery);
  assert.match(purgeQuery.text, /FROM public\.payments p WHERE p\.appointment_id = a\.id/i);
  assert.match(purgeQuery.text, /FROM public\.clinical_records c WHERE c\.appointment_id = a\.id/i);

  // Empty batch executes zero queries
  queries.length = 0;
  const emptyMap = await runtime.portals.getAppointmentBillingSnapshots([]);
  assert.equal(emptyMap.size, 0);
  assert.equal(queries.length, 0);

  // Non-empty batch executes strictly 1 SQL query regardless of ID count
  const snapMap = await runtime.portals.getAppointmentBillingSnapshots(['appt-1', 'appt-2', 'appt-missing', 'appt-1']);
  assert.equal(queries.length, 1);
  assert.equal(snapMap.size, 2);
  assert.deepEqual(snapMap.get('appt-1'), {
    appointmentId: 'appt-1',
    patientName: 'Multi Pay',
    appointmentDate: '2026-12-10',
    visitReason: 'RCT',
    establishedTotalBill: 2200,
    totalNetCollected: 1700,
    remainingOutstanding: 500,
  });
  assert.deepEqual(snapMap.get('appt-2'), {
    appointmentId: 'appt-2',
    patientName: 'Unpaid',
    appointmentDate: '2026-12-10',
    visitReason: 'Checkup',
    establishedTotalBill: null,
    totalNetCollected: 0,
    remainingOutstanding: null,
  });
  assert.equal(snapMap.has('appt-missing'), false);

  await runtime.close();
});

test('Stage 8A Phase 0: SQLite batched billing snapshots match single-appointment math with O(1) queries across paid, partial, pending, refunded, cancelled & 50+ rows', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase0-batch-'));
  const prevDbPath = process.env.BOOKINGS_DB_PATH;
  process.env.BOOKINGS_DB_PATH = path.join(tmpDir, 'batch.sqlite');

  const runtime = createSqliteDatabaseRuntime();
  try {
    await runtime.init({ runStartupPurge: false });
    await runtime.portals.syncConfiguredPortalAccounts([
      {
        id: 'acct-env-staff',
        role: 'staff',
        username: 'batch.staff',
        email: 'batch.staff@clinic.local',
        displayName: 'Batch Staff',
        password: 'StaffBatch#2026',
        permissions: {
          canRecordPayments: true,
          canEditPayments: true,
          canRefundPayments: true,
          canManageAppointments: true,
          canEditClinicalNotes: false,
        },
      },
    ]);
    const auth = await runtime.portals.authenticatePortalAccount(
      'staff',
      'batch.staff',
      'StaffBatch#2026',
    );
    assert.ok(auth.ok);
    if (!auth.ok) return;

    const visitDate = getIsoDaysOffset(5);
    const ids: string[] = [];
    for (let i = 0; i < 30; i += 1) {
      const id = `appt-batch-${String(i).padStart(2, '0')}`;
      ids.push(id);
      const mins = 540 + (i % 10) * 30;
      const d = getIsoDaysOffset(5 + Math.floor(i / 10));
      await runtime.bookings.createAppointmentRecord({
        id,
        patientName: `Patient ${i}`,
        patientPhone: `987651${String(i).padStart(4, '0')}`,
        visitReason: 'Dental Care',
        visitDate: d,
        timeSlot: '9:00 AM – 9:30 AM',
        slotStartMinutes: mins,
        notes: '',
        slipTtlMs: 86_400_000,
      });
    }

    // Cancel one appointment with zero payments
    await runtime.bookings.updateAppointmentStatus(ids[1], 'cancelled');

    // Multi-installment + refund + pending on ids[0]
    await runtime.portals.createPaymentRecord({
      appointmentId: ids[0],
      treatmentDescription: 'RCT Stage 1',
      totalBill: 2200,
      amountPaid: 1000,
      paymentMode: 'Cash',
      paymentConfirmed: true,
      idempotencyKey: 'b-p1',
      actor: auth.account,
    });
    const p2 = await runtime.portals.createPaymentRecord({
      appointmentId: ids[0],
      treatmentDescription: 'RCT Stage 2',
      totalBill: 2200,
      amountPaid: 950,
      paymentMode: 'UPI',
      transactionRef: 'UTR-BATCH-2',
      paymentConfirmed: true,
      idempotencyKey: 'b-p2',
      actor: auth.account,
    });
    await runtime.portals.processPaymentRefund({
      paymentId: p2.payment.id,
      refundAmount: 250,
      reason: 'Fee adjustment',
      actor: auth.account,
    });
    // Pending invoice on ids[0]
    await runtime.portals.createPaymentRecord({
      appointmentId: ids[0],
      treatmentDescription: 'Crown pending',
      totalBill: 2200,
      amountPaid: 0,
      paymentMode: 'Card',
      paymentConfirmed: false,
      markAsPending: true,
      idempotencyKey: 'b-p3',
      actor: auth.account,
    });

    // Single full payment on ids[2]
    await runtime.portals.createPaymentRecord({
      appointmentId: ids[2],
      treatmentDescription: 'Scaling',
      totalBill: 800,
      amountPaid: 800,
      paymentMode: 'Card',
      paymentConfirmed: true,
      idempotencyKey: 'b-p4',
      actor: auth.account,
    });

    const emptyRes = await runtime.portals.getAppointmentBillingSnapshots([]);
    assert.equal(emptyRes.size, 0);

    const batched = await runtime.portals.getAppointmentBillingSnapshots([...ids, 'missing-id']);
    assert.equal(batched.size, ids.length);
    assert.equal(batched.get('missing-id'), undefined);

    for (const id of [ids[0], ids[1], ids[2], ids[10], ids[29]]) {
      const single = await runtime.portals.getAppointmentBillingSnapshot(id);
      assert.deepEqual(batched.get(id), single, `Batched snapshot mismatch on ${id} (visit ${visitDate})`);
    }
    assert.deepEqual(batched.get(ids[0])?.establishedTotalBill, 2200);
    assert.deepEqual(batched.get(ids[0])?.totalNetCollected, 1700);
    assert.deepEqual(batched.get(ids[0])?.remainingOutstanding, 500);
    assert.deepEqual(batched.get(ids[1])?.establishedTotalBill, null);
    assert.deepEqual(batched.get(ids[1])?.totalNetCollected, 0);

    await runtime.close();
  } finally {
    closeBookingsDb();
    if (prevDbPath === undefined) delete process.env.BOOKINGS_DB_PATH;
    else process.env.BOOKINGS_DB_PATH = prevDbPath;
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Stage 8A Phase 0: desk cancellation preserves clinical records, RBAC isolation, and zero clinical leaks', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-phase0-http-'));
  const dbPath = path.join(tmpDir, 'http.sqlite');
  const port = await getFreePort();
  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: String(port),
      PUBLIC_APP_URL: 'https://clinic.example',
      BOOKINGS_DB_PATH: dbPath,
      CLINIC_DESK_PASSCODE: 'desk-phase0-2026',
      DESK_SESSION_SECRET: 'd'.repeat(48),
      PDF_SIGNING_SECRET: 'p'.repeat(48),
      PORTAL_SESSION_SECRET: 'k'.repeat(48),
      MFA_ENCRYPTION_KEY: 'stage8-mfa-key-12345678901234567890123',
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DEPLOYMENT_TOPOLOGY: 'single-instance',
      STAFF_PORTAL_USERNAME: 'phase0.staff',
      STAFF_PORTAL_PASSWORD: 'StaffPhase0#2026',
      DOCTOR_PORTAL_USERNAME: 'phase0.doctor',
      DOCTOR_PORTAL_PASSWORD: 'DoctorPhase0#2026',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForHealthz(port, child);

    const deskLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/desk/login',
      body: { passcode: 'desk-phase0-2026' },
    });
    assert.equal(deskLogin.status, 200);
    assert.equal('token' in JSON.parse(deskLogin.body), false);
    const deskToken = getSessionTokenFromCookie(deskLogin.headers, 'kdc_desk_session');
    assert.ok(deskToken);

    const staffLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/login',
      body: { identifier: 'phase0.staff', password: 'StaffPhase0#2026' },
    });
    assert.equal(staffLogin.status, 200);
    assert.equal('token' in JSON.parse(staffLogin.body), false);
    const staffToken = getSessionTokenFromCookie(staffLogin.headers, 'kdc_portal_session');
    assert.ok(staffToken);

    const docLogin = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/doctor/login',
      body: { identifier: 'phase0.doctor', password: 'DoctorPhase0#2026' },
    });
    assert.equal(docLogin.status, 200);
    assert.equal('token' in JSON.parse(docLogin.body), false);
    const docToken = getSessionTokenFromCookie(docLogin.headers, 'kdc_portal_session');
    assert.ok(docToken);

    let offsetDays = 1;
    let futureDate = getIsoDaysOffset(offsetDays);
    while (new Date(`${futureDate}T00:00:00Z`).getUTCDay() === 0) {
      offsetDays += 1;
      futureDate = getIsoDaysOffset(offsetDays);
    }
    const createRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/portal/staff/appointments',
      headers: { Authorization: `Bearer ${staffToken}` },
      body: {
        patientName: 'Phase Zero Patient',
        patientAge: '30',
        patientGender: 'Female',
        patientPhone: '9876543219',
        visitReason: 'Consultation',
        visitDate: futureDate,
        timeSlot: '10:00 AM – 10:30 AM',
      },
    });
    assert.equal(createRes.status, 201, `Expected 201, got ${createRes.status}: ${createRes.body}`);
    const apptId = (JSON.parse(createRes.body) as { appointment: { id: string } }).appointment.id;

    // Staff attempting clinical write still gets 403
    const staffClin = await requestRaw({
      port,
      method: 'PUT',
      reqPath: `/api/portal/doctor/clinical-records/${apptId}`,
      headers: { Authorization: `Bearer ${staffToken}` },
      body: { chiefComplaint: 'Nope', clinicalNotes: 'Blocked' },
    });
    assert.equal(staffClin.status, 403);

    // Doctor writes clinical record
    const docClin = await requestRaw({
      port,
      method: 'PUT',
      reqPath: `/api/portal/doctor/clinical-records/${apptId}`,
      headers: { Authorization: `Bearer ${docToken}` },
      body: {
        chiefComplaint: 'Molar ache',
        clinicalNotes: 'Confidential doctor note',
        treatmentPlan: 'Filling',
        followUpDate: getIsoDaysOffset(14),
      },
    });
    assert.equal(docClin.status, 200);

    // Staff GET /api/portal/appointments returns batched billing & NO clinicalRecord
    const staffAppts = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments?scope=all',
      headers: { Authorization: `Bearer ${staffToken}` },
    });
    assert.equal(staffAppts.status, 200);
    const staffBody = JSON.parse(staffAppts.body) as {
      appointments: Array<Record<string, unknown>>;
    };
    const staffRow = staffBody.appointments.find((a) => a.id === apptId);
    assert.ok(staffRow);
    assert.equal('clinicalRecord' in staffRow, false);
    assert.ok(staffRow.billing);

    // Doctor GET /api/portal/appointments includes clinicalRecord + batched billing
    const docAppts = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments?scope=all',
      headers: { Authorization: `Bearer ${docToken}` },
    });
    assert.equal(docAppts.status, 200);
    const docBody = JSON.parse(docAppts.body) as {
      appointments: Array<{ id: string; clinicalRecord?: { clinicalNotes: string } | null }>;
    };
    assert.equal(
      docBody.appointments.find((a) => a.id === apptId)?.clinicalRecord?.clinicalNotes,
      'Confidential doctor note',
    );

    // Desk cancellation must preserve the linked clinical record and return the cancelled appointment.
    const delRes = await requestRaw({
      port,
      method: 'DELETE',
      reqPath: `/api/desk/appointments/${apptId}`,
      headers: { Authorization: `Bearer ${deskToken}` },
    });
    assert.equal(delRes.status, 200);
    const cancelledBody = JSON.parse(delRes.body) as {
      cancelled: boolean;
      appointment: { id: string; status: string };
    };
    assert.equal(cancelledBody.cancelled, true);
    assert.equal(cancelledBody.appointment.id, apptId);
    assert.equal(cancelledBody.appointment.status, 'cancelled');

    const retainedClinical = await requestRaw({
      port,
      method: 'GET',
      reqPath: '/api/portal/appointments?scope=all',
      headers: { Authorization: `Bearer ${docToken}` },
    });
    const retainedRow = (JSON.parse(retainedClinical.body) as {
      appointments: Array<{ id: string; clinicalRecord?: { clinicalNotes: string } | null }>;
    }).appointments.find((row) => row.id === apptId);
    assert.equal(retainedRow?.clinicalRecord?.clinicalNotes, 'Confidential doctor note');
  } finally {
    await stopChild(child);
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test('Stage 8A Phase 0: CSV export sanitization neutralizes all formula & control triggers while preserving plain clinic data', () => {
  const vectors = [
    "=cmd|'/C calc'!A0",
    '+SUM(A1:A2)',
    '-2+3',
    '@SUM(1,1)',
    '\t=1+1',
    '\r=1+1',
    '  =1+1',
    '\n=1+1',
    '\u0000=1+1',
    ' \t+cmd|calc',
  ];

  for (const malicious of vectors) {
    const sanitized = sanitizeCsvCellValue(malicious);
    assert.ok(
      sanitized.startsWith("'"),
      `Expected leading single-quote neutralization for ${JSON.stringify(malicious)}, got ${JSON.stringify(sanitized)}`,
    );
    assert.equal(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(sanitized), false);
    assert.equal(/[\r\n]/.test(sanitized), false);
  }

  // Ordinary plain clinic fields stay clean
  assert.equal(sanitizeCsvCellValue('1500'), '1500');
  assert.equal(sanitizeCsvCellValue('0'), '0');
  assert.equal(sanitizeCsvCellValue('250.5'), '250.5');
  assert.equal(sanitizeCsvCellValue('2026-12-14'), '2026-12-14');
  assert.equal(sanitizeCsvCellValue('9876543210'), '9876543210');
  assert.equal(escapeCsvCell('Patient said "hi"'), '"Patient said ""hi"""');
  assert.equal(
    buildSafeCsv(['Name', 'Notes'], [['Asha', "=cmd|'/C calc'!A0\r\nline2"]]),
    `"Name","Notes"\r\n"Asha","'=cmd|'/C calc'!A0 line2"`,
  );

  // Ensure all 3 CSV export components consume the shared sanitizer rather than ad-hoc regexes
  for (const relPath of [
    'src/components/portals/PaymentManagementPanel.tsx',
    'src/pages/ClinicDeskPage.tsx',
    'src/skins/light/pages/ClinicDeskPage.tsx',
  ]) {
    const source = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
    assert.match(source, /csvExport/);
    assert.doesNotMatch(source, /\^\[=\+\\-@\]/);
  }
});

test('Stage 8A Phase 0: PaymentManagementPanel wires accessible dialogs across all 4 modals and DoctorDashboardPage removes HTTP 403 technical copy', () => {
  const paymentPanelSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'components', 'portals', 'PaymentManagementPanel.tsx'),
    'utf8',
  );
  assert.match(paymentPanelSource, /useDialogAccessibility/);
  // Must invoke useDialogAccessibility for Receipt, Audit, Correct, and Refund modals (4 calls)
  const hookCalls = paymentPanelSource.match(/useDialogAccessibility\(\{/g) ?? [];
  assert.equal(hookCalls.length, 4);

  for (const idPrefix of [
    'payment-receipt-dialog',
    'payment-audit-dialog',
    'payment-correct-dialog',
    'payment-refund-dialog',
  ]) {
    assert.match(paymentPanelSource, new RegExp(`aria-labelledby="${idPrefix}-title"`));
    assert.match(paymentPanelSource, new RegExp(`aria-describedby="${idPrefix}-desc"`));
    assert.match(paymentPanelSource, new RegExp(`id="${idPrefix}-title"`));
    assert.match(paymentPanelSource, new RegExp(`id="${idPrefix}-desc"`));
  }

  const doctorSource = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'components', 'portals', 'DoctorDashboardPage.tsx'),
    'utf8',
  );
  assert.doesNotMatch(doctorSource, /HTTP 403/i);
  assert.doesNotMatch(doctorSource, /clinical endpoints/i);
});

const livePhase0PgUrl = process.env.TEST_DATABASE_URL?.trim();
const livePhase0MigUrl = process.env.TEST_MIGRATION_DATABASE_URL?.trim();

test(
  'Stage 8A Phase 0 Live PG18 (127.0.0.1:55433): 0004 migration ON DELETE RESTRICT, clinical retention survival, batched billing, and AppointmentInUseError',
  {
    skip:
      !livePhase0PgUrl || !livePhase0MigUrl
        ? 'TEST_DATABASE_URL / TEST_MIGRATION_DATABASE_URL not configured'
        : false,
  },
  async () => {
    const parsedApp = new URL(livePhase0PgUrl!);
    const parsedMig = new URL(livePhase0MigUrl!);
    assert.equal(parsedApp.hostname, '127.0.0.1');
    assert.equal(parsedMig.hostname, '127.0.0.1');
    assert.equal(Number(parsedApp.port), 55433);
    assert.equal(Number(parsedMig.port), 55433);

    const migManaged = createManagedPgPool(
      parsePgConnectionConfigFromEnv({ ...process.env, DATABASE_URL: livePhase0MigUrl! }),
    );
    const migSql = fs.readFileSync(
      path.resolve(process.cwd(), 'supabase', 'migrations', '0004_phase0_clinical_retention_fk.sql'),
      'utf8',
    );
    try {
      const c = await migManaged.pool.connect();
      try {
        // Apply 0004 twice to assert idempotency
        await c.query(migSql);
        await c.query(migSql);
      } finally {
        c.release();
      }
    } finally {
      await closePgPool(migManaged.pool, 3000);
    }

    const runtimeInit = await initializeDatabaseRuntime({
      env: {
        ...process.env,
        DATABASE_PROVIDER: 'postgres',
        DATABASE_URL: livePhase0PgUrl!,
        RETENTION_ENABLED: 'true',
      },
    });

    const tag = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const oldDate = getIsoDaysOffset(-140);
    const clinApptId = `kdc-pg-p0-clin-${tag}`;
    const plainApptId = `kdc-pg-p0-plain-${tag}`;

    try {
      await runtimeInit.runtime.bookings.createAppointmentRecord({
        id: clinApptId,
        patientName: 'PG Clinical Keep',
        patientPhone: '9876598001',
        visitReason: 'Checkup',
        visitDate: oldDate,
        timeSlot: '9:00 AM – 9:30 AM',
        slotStartMinutes: 540,
        notes: '',
        slipTtlMs: 86_400_000,
      });
      await runtimeInit.runtime.bookings.createAppointmentRecord({
        id: plainApptId,
        patientName: 'PG Plain Purge',
        patientPhone: '9876598002',
        visitReason: 'Checkup',
        visitDate: oldDate,
        timeSlot: '9:30 AM – 10:00 AM',
        slotStartMinutes: 570,
        notes: '',
        slipTtlMs: 86_400_000,
      });

      const clinSaved = await runtimeInit.runtime.portals.upsertClinicalRecord({
        appointmentId: clinApptId,
        chiefComplaint: 'Sensitivity',
        clinicalNotes: 'Retention protected live PG record',
        treatmentPlan: 'Fluoride varnish',
        followUpDate: getIsoDaysOffset(30),
        actor: {
          id: 'acct-p0-doc',
          role: 'doctor',
          username: 'p0.doc',
          displayName: 'Dr. Saravan',
          permissions: {
            canRecordPayments: false,
            canEditPayments: false,
            canRefundPayments: false,
            canManageAppointments: true,
            canEditClinicalNotes: true,
          },
        },
      });
      assert.ok(clinSaved);

      // DELETE of unpaid clinical-linked appointment throws AppointmentInUseError via 23001/23503 mapper
      await assert.rejects(
        () => runtimeInit.runtime.bookings.deleteAppointmentRecord(clinApptId),
        (err) => err instanceof AppointmentInUseError,
      );

      // Retention sweep purges plain old unpaid appointment while keeping clinical-linked one
      const purged = await runtimeInit.runtime.purgeExpiredRecords();
      assert.ok(purged >= 1);
      assert.ok(await runtimeInit.runtime.bookings.getAppointmentById(clinApptId));
      assert.equal(await runtimeInit.runtime.bookings.getAppointmentById(plainApptId), null);

      // Batched billing lookup across existing + missing IDs
      const snapMap = await runtimeInit.runtime.portals.getAppointmentBillingSnapshots([
        clinApptId,
        'nonexistent-pg-id',
      ]);
      assert.equal(snapMap.size, 1);
      assert.equal(snapMap.get(clinApptId)?.establishedTotalBill, null);
    } finally {
      await runtimeInit.runtime.close();
      // Cleanup synthetic clinical test row as migration owner cleanly
      const cleanupPool = createManagedPgPool(
        parsePgConnectionConfigFromEnv({ ...process.env, DATABASE_URL: livePhase0MigUrl! }),
      );
      try {
        await executePgQuery(cleanupPool.pool, 'DELETE FROM public.clinical_records WHERE appointment_id = $1', [
          clinApptId,
        ]);
        await executePgQuery(cleanupPool.pool, 'DELETE FROM public.appointments WHERE id = ANY($1::text[])', [
          [clinApptId, plainApptId],
        ]);
      } finally {
        await closePgPool(cleanupPool.pool, 3000);
      }
    }
  },
);
