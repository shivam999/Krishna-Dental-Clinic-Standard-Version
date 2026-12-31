import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  INVALID_PATIENT_EMAIL_MESSAGE,
  validateAndNormalizeOptionalEmail,
} from '../src/utils/emailValidation.ts';
import {
  closeBookingsDb,
  createAppointmentRecord,
  getAppointmentById,
  getSharedSqliteDb,
  initBookingsDb,
} from '../server/bookingsDb.ts';
import { PostgresBookingRepository } from '../server/db/postgres/PostgresBookingRepository.ts';
import { initPortalTables } from '../server/portalDb.ts';
import {
  REQUIRED_ACTIVE_SLOT_INDEX,
  REQUIRED_CLINIC_TABLES,
  REQUIRED_COLUMN_TYPES,
  verifyPgSchemaAndPrivileges,
  type PgQueryable,
} from '../server/pgSchemaVerify.ts';
import { validateAndExtractSqliteSource } from '../server/migration/validateSqliteSource.ts';
import { reconcileSqliteWithPostgres } from '../server/migration/reconcileDatabases.ts';
import type { PgPoolLike } from '../server/pgConnection.ts';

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
        srv.close(() => reject(new Error('Could not resolve ephemeral port')));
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
}): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string; buffer: Buffer }> {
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
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
        });
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: buffer.toString('utf8'),
            buffer,
          });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

async function waitForHealthz(
  port: number,
  child: ChildProcess,
  logs: string[],
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Server exited early (${child.exitCode}):\n${logs.join('')}`);
    }
    try {
      const res = await requestRaw({ port, method: 'GET', reqPath: '/healthz' });
      if (res.status === 200) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  throw new Error(`Timed out waiting for /healthz. Logs:\n${logs.join('')}`);
}

function getNextWorkingWeekdayIso(daysAhead = 2): string {
  const nowIst = new Date(Date.now() + 330 * 60 * 1000);
  const d = new Date(nowIst.getTime() + daysAhead * 24 * 60 * 60 * 1000);
  if (d.getUTCDay() === 0) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

test('validateAndNormalizeOptionalEmail handles omitted, empty, trimmed valid, and invalid emails', () => {
  assert.deepEqual(validateAndNormalizeOptionalEmail(undefined), { ok: true, value: undefined });
  assert.deepEqual(validateAndNormalizeOptionalEmail(null), { ok: true, value: undefined });
  assert.deepEqual(validateAndNormalizeOptionalEmail(''), { ok: true, value: undefined });
  assert.deepEqual(validateAndNormalizeOptionalEmail('   \t  '), { ok: true, value: undefined });

  assert.deepEqual(validateAndNormalizeOptionalEmail('  patient.care+1@example.co.in  '), {
    ok: true,
    value: 'patient.care+1@example.co.in',
  });
  assert.deepEqual(validateAndNormalizeOptionalEmail('user@sub.domain.org'), {
    ok: true,
    value: 'user@sub.domain.org',
  });

  const invalidCases: unknown[] = [
    123,
    'plainaddress',
    'missing-domain@',
    '@missing-local.com',
    'user@localhost',
    'user@.example.com',
    'user@example.com.',
    'two..dots@example.com',
    'has space@example.com',
    'user@example..com',
    'user@example.1',
    `a\nb@example.com`,
  ];

  for (const sample of invalidCases) {
    assert.deepEqual(
      validateAndNormalizeOptionalEmail(sample),
      { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE },
      `Expected invalid email rejection for ${JSON.stringify(sample)}`,
    );
  }
});

test('SQLite legacy database without patient_email auto-upgrades safely and preserves existing rows', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-email-sqlite-upg-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');

  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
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
      CREATE UNIQUE INDEX idx_appointments_active_slot
        ON appointments (visit_date, slot_start_minutes)
        WHERE status = 'confirmed';
    `);
    const nowIso = new Date().toISOString();
    legacyDb
      .prepare(
        `INSERT INTO appointments (
          id, status, patient_name, patient_phone, visit_reason, visit_date,
          time_slot, slot_start_minutes, notes, slip_code, slip_expires_at,
          created_at, updated_at
        ) VALUES (?, 'confirmed', ?, ?, 'Consultation', '2026-12-22', '9:00 AM – 9:30 AM', 540, '', 'legacy_slip_001', ?, ?, ?)`,
      )
      .run('legacy-1', 'Existing Patient', '9876543210', Date.now() + 86_400_000, nowIso, nowIso);
    legacyDb.close();

    initBookingsDb({ runRetentionPurge: false, env: { ...process.env, BOOKINGS_DB_PATH: dbPath } });
    const upgraded = getSharedSqliteDb();
    const cols = (upgraded.prepare("PRAGMA table_info('appointments')").all() as Array<{ name: string }>).map(
      (c) => c.name,
    );
    assert.ok(cols.includes('patient_email'));

    const existing = getAppointmentById('legacy-1');
    assert.ok(existing);
    assert.equal(existing.patientEmail, undefined);

    const createdWithEmail = createAppointmentRecord({
      id: 'new-email-1',
      patientName: 'Email Patient',
      patientPhone: '9876543211',
      patientEmail: '  patient@example.com  ',
      visitReason: 'Dental Checkup',
      visitDate: '2026-12-22',
      timeSlot: '9:30 AM – 10:00 AM',
      slotStartMinutes: 570,
      notes: '',
      slipTtlMs: 86_400_000,
    });
    assert.equal(createdWithEmail.patientEmail, 'patient@example.com');

    const createdWithoutEmail = createAppointmentRecord({
      id: 'new-empty-email-1',
      patientName: 'No Email Patient',
      patientPhone: '9876543212',
      patientEmail: '   ',
      visitReason: 'Dental Checkup',
      visitDate: '2026-12-22',
      timeSlot: '10:00 AM – 10:30 AM',
      slotStartMinutes: 600,
      notes: '',
      slipTtlMs: 86_400_000,
    });
    assert.equal(createdWithoutEmail.patientEmail, undefined);

    const rawNullRow = upgraded
      .prepare('SELECT patient_email FROM appointments WHERE id = ?')
      .get('new-empty-email-1') as { patient_email: string | null };
    assert.equal(rawNullRow.patient_email, null);

    closeBookingsDb();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Migration 0005 and PostgreSQL repository/verifier support optional patient_email cleanly', async () => {
  const migrationSql = fs.readFileSync(
    path.resolve(process.cwd(), 'supabase', 'migrations', '0005_optional_patient_email.sql'),
    'utf8',
  );
  assert.match(migrationSql, /ALTER TABLE public\.appointments\s+ADD COLUMN IF NOT EXISTS patient_email TEXT;/i);
  assert.ok(Array.isArray(REQUIRED_COLUMN_TYPES.appointments.patient_email));
  assert.deepEqual(REQUIRED_COLUMN_TYPES.appointments.patient_email, ['text']);

  const columnRows: Array<{ table_name: string; column_name: string; data_type: string }> = [];
  for (const [tableName, cols] of Object.entries(REQUIRED_COLUMN_TYPES)) {
    for (const [columnName, types] of Object.entries(cols)) {
      columnRows.push({ table_name: tableName, column_name: columnName, data_type: types[0] });
    }
  }

  const mockVerifierClient: PgQueryable = {
    async query(textOrConfig) {
      const sql = (typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text)
        .replace(/\s+/g, ' ')
        .trim();
      if (sql.includes('FROM information_schema.tables')) {
        return { rows: REQUIRED_CLINIC_TABLES.map((table_name) => ({ table_name })) };
      }
      if (sql.includes('FROM information_schema.columns')) {
        return { rows: columnRows };
      }
      if (sql.includes('FROM pg_indexes')) {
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
      if (sql.includes('FROM pg_class c')) {
        return {
          rows: REQUIRED_CLINIC_TABLES.map((table_name) => ({
            table_name,
            rls_enabled: true,
            owner_name: 'postgres',
          })),
        };
      }
      if (sql.includes('SELECT rolname FROM pg_roles WHERE rolname = ANY')) {
        return { rows: [{ rolname: 'anon' }, { rolname: 'authenticated' }] };
      }
      if (sql.includes('has_any_privilege')) {
        return {
          rows: [
            { role_name: 'anon', table_name: 'appointments', has_any_privilege: false },
            { role_name: 'authenticated', table_name: 'appointments', has_any_privilege: false },
          ],
        };
      }
      if (sql.includes('FROM pg_policies')) {
        return {
          rows: [
            {
              tablename: 'appointments',
              policyname: 'kdc_app_appointments_rw',
              policy_roles: ['kdc_app'],
            },
          ],
        };
      }
      if (sql.includes('has_dangerous_priv')) {
        return {
          rows: REQUIRED_CLINIC_TABLES.map((table_name) => ({
            table_name,
            has_dangerous_priv: false,
            has_desk_config_mut: false,
          })),
        };
      }
      if (sql.includes('FROM pg_roles r')) {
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
      if (sql.includes('FROM pg_namespace n')) {
        return {
          rows: [
            { schema_name: 'auth', has_unintended_access: false },
            { schema_name: 'storage', has_unintended_access: false },
            { schema_name: 'realtime', has_unintended_access: false },
            { schema_name: 'extensions', has_unintended_access: false },
          ],
        };
      }
      if (sql.includes('FROM pg_auth_members')) {
        return { rows: [] };
      }
      return { rows: [] };
    },
  };

  const verification = await verifyPgSchemaAndPrivileges(mockVerifierClient, {
    enforceLeastPrivilege: true,
    expectedRuntimeRole: 'kdc_app',
  });
  assert.equal(verification.ok, true);

  let capturedInsertSql = '';
  let capturedInsertValues: unknown[] = [];
  const mockPool: PgPoolLike = {
    on() {
      return this;
    },
    async query(sqlOrCfg, values = []) {
      const sqlText = typeof sqlOrCfg === 'string' ? sqlOrCfg : sqlOrCfg.text;
      const sqlVals = typeof sqlOrCfg === 'string' ? values : (sqlOrCfg.values ?? []);
      const norm = sqlText.replace(/\s+/g, ' ').trim();
      if (norm.includes('INSERT INTO public.appointments')) {
        capturedInsertSql = norm;
        capturedInsertValues = sqlVals;
        return {
          rows: [
            {
              id: sqlVals[0],
              status: 'confirmed',
              patient_name: sqlVals[1],
              patient_age: sqlVals[2],
              patient_gender: sqlVals[3],
              patient_phone: sqlVals[4],
              patient_city: sqlVals[5],
              patient_state: sqlVals[6],
              visit_reason: sqlVals[7],
              visit_date: sqlVals[8],
              time_slot: sqlVals[9],
              slot_start_minutes: sqlVals[10],
              notes: sqlVals[11],
              slip_code: sqlVals[12],
              slip_expires_at: String(sqlVals[13]),
              patient_email: sqlVals[14] ?? null,
              clinic_notified: false,
              clinic_notify_channels: '',
              patient_notified: false,
              created_at: '2026-12-20T09:00:00.000Z',
              updated_at: '2026-12-20T09:00:00.000Z',
            },
          ],
        };
      }
      return { rows: [] };
    },
    async connect() {
      throw new Error('connect not used in direct query test');
    },
    async end() {},
  };

  const repo = new PostgresBookingRepository(() => mockPool);
  const saved = await repo.createAppointmentRecord({
    id: 'pg-email-1',
    patientName: 'PG Patient',
    patientPhone: '9876543210',
    patientEmail: '  pg.patient@example.com  ',
    visitReason: 'Checkup',
    visitDate: '2026-12-22',
    timeSlot: '9:00 AM – 9:30 AM',
    slotStartMinutes: 540,
    notes: '',
    slipTtlMs: 60_000,
  });

  assert.match(capturedInsertSql, /patient_email/);
  assert.equal(capturedInsertValues[14], 'pg.patient@example.com');
  assert.equal(saved.patientEmail, 'pg.patient@example.com');
});

test('Stage 6 extraction and reconciliation maintain exact parity for bookings with and without patient_email', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-email-mig-'));
  const sqlitePath = path.join(tmpDir, 'source.sqlite');

  try {
    initBookingsDb({ runRetentionPurge: false, env: { ...process.env, BOOKINGS_DB_PATH: sqlitePath } });
    initPortalTables(getSharedSqliteDb());
    createAppointmentRecord({
      id: 'mig-with-email',
      patientName: 'With Email',
      patientPhone: '9876543210',
      patientEmail: 'migrated@example.com',
      visitReason: 'Checkup',
      visitDate: '2026-12-24',
      timeSlot: '9:00 AM – 9:30 AM',
      slotStartMinutes: 540,
      notes: '',
      slipTtlMs: 86_400_000,
    });
    createAppointmentRecord({
      id: 'mig-without-email',
      patientName: 'Without Email',
      patientPhone: '9876543211',
      visitReason: 'Checkup',
      visitDate: '2026-12-24',
      timeSlot: '9:30 AM – 10:00 AM',
      slotStartMinutes: 570,
      notes: '',
      slipTtlMs: 86_400_000,
    });
    closeBookingsDb();

    const migrateSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'server', 'migration', 'migrateSqliteToPostgres.ts'),
      'utf8',
    );
    assert.ok(migrateSrc.includes('patient_email'));
    assert.ok(migrateSrc.includes('buildValuesPlaceholders(rows.length, 21)'));

    const extracted = validateAndExtractSqliteSource(sqlitePath);
    assert.equal(extracted.report.ok, true);
    assert.equal(extracted.dataset.appointments.length, 2);
    const byId = new Map(extracted.dataset.appointments.map((a) => [a.id, a]));
    assert.equal(byId.get('mig-with-email')?.patient_email, 'migrated@example.com');
    assert.equal(byId.get('mig-without-email')?.patient_email, null);

    const handleReconQuery = async (sqlOrCfg: string | { text: string }) => {
      const sqlRaw = typeof sqlOrCfg === 'string' ? sqlOrCfg : sqlOrCfg.text;
      const sql = sqlRaw.replace(/\s+/g, ' ').trim();
      if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.startsWith('SELECT * FROM public.appointments')) {
        return { rows: extracted.dataset.appointments.map((r) => ({ ...r })) };
      }
      if (sql.startsWith('SELECT COUNT(*)::int AS cnt FROM public.')) {
        return { rows: [{ cnt: 0 }] };
      }
      if (sql.startsWith('SELECT COUNT(*)::int AS cnt') && sql.includes('idx_appointments_active_slot')) {
        return { rows: [{ cnt: 0 }] };
      }
      return { rows: [] };
    };

    const migPool: PgPoolLike = {
      on() {
        return this;
      },
      query: handleReconQuery,
      connect: async () => ({
        query: handleReconQuery,
        release: () => {},
      }),
      end: async () => {},
    };

    const recon = await reconcileSqliteWithPostgres({
      sqlitePath,
      pgPool: migPool,
    });
    assert.equal(recon.ok, true);
    assert.equal(recon.tables.appointments.checksumMatched, true);
    assert.equal(recon.tables.appointments.rowCountMatched, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('POST /api/appointments handles optional email, trims, validates, and preserves public response and log privacy', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-email-http-'));
  const dbPath = path.join(tmpDir, 'http-email.sqlite');
  const port = await getFreePort();
  const logs: string[] = [];

  const child = spawn(process.execPath, [getTsxCliPath(), 'server.ts'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(port),
      DATABASE_PROVIDER: 'sqlite',
      BOOKINGS_DB_PATH: dbPath,
      RATE_LIMIT_ALLOW_MEMORY: 'true',
      DESK_TOKEN_SECRET: 'd'.repeat(48),
      PDF_SIGNING_SECRET: 'p'.repeat(48),
      PORTAL_TOKEN_SECRET: 'k'.repeat(48),
      CLINIC_DESK_PASSCODE: 'test-desk-pass-2026',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (c) => logs.push(String(c)));
  child.stderr?.on('data', (c) => logs.push(String(c)));

  try {
    await waitForHealthz(port, child, logs);
    const visitDate = getNextWorkingWeekdayIso(2);

    // 1. Booking WITHOUT email succeeds (backward compatible)
    const noEmailRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/appointments',
      body: {
        patientName: 'Sita Devi',
        patientAge: '34',
        patientGender: 'Female',
        patientPhone: '9876543210',
        patientCity: 'Chilakaluripet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Dental Checkup',
        visitDate,
        timeSlot: '9:00 AM – 9:30 AM',
        notes: 'Regular check',
      },
    });
    assert.equal(noEmailRes.status, 201, noEmailRes.body);
    const noEmailJson = JSON.parse(noEmailRes.body) as { booking: Record<string, unknown> };
    assert.equal('patientEmail' in noEmailJson.booking, false);

    // 2. Booking WITH valid email & leading/trailing whitespace succeeds & trims cleanly
    const validEmail = 'Ramesh.K@Example.COM';
    const validEmailRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/appointments',
      body: {
        patientName: 'Ramesh Kumar',
        patientAge: '40',
        patientGender: 'Male',
        patientPhone: '9876543211',
        patientEmail: `   ${validEmail}   `,
        patientCity: 'Narasaraopet',
        patientState: 'Andhra Pradesh',
        visitReason: 'Root Canal Treatment',
        visitDate,
        timeSlot: '9:30 AM – 10:00 AM',
        notes: '',
      },
    });
    assert.equal(validEmailRes.status, 201, validEmailRes.body);
    const validEmailJson = JSON.parse(validEmailRes.body) as {
      booking: Record<string, unknown>;
      patientConfirmation: { slipPageUrl: string; pdfDownloadUrl: string; message: string };
    };

    // Privacy check: email MUST NOT be exposed in public booking JSON or slip/WhatsApp text
    assert.equal('patientEmail' in validEmailJson.booking, false);
    assert.equal(validEmailRes.body.toLowerCase().includes(validEmail.toLowerCase()), false);

    // Public slip page and PDF endpoint MUST NOT expose email
    const slipUrl = new URL(validEmailJson.patientConfirmation.slipPageUrl);
    const slipRes = await requestRaw({ port, method: 'GET', reqPath: slipUrl.pathname });
    assert.equal(slipRes.status, 200);
    assert.equal(slipRes.body.toLowerCase().includes(validEmail.toLowerCase()), false);

    const pdfUrl = new URL(validEmailJson.patientConfirmation.pdfDownloadUrl);
    const pdfRes = await requestRaw({ port, method: 'GET', reqPath: pdfUrl.pathname });
    assert.equal(pdfRes.status, 200);
    assert.equal(pdfRes.buffer.toString('latin1').toLowerCase().includes(validEmail.toLowerCase()), false);

    // 3. Invalid email is rejected with 400 clear inline error message (before hitting 3-per-day IP cap)
    const invalidRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/appointments',
      body: {
        patientName: 'Bad Email Patient',
        patientPhone: '9876543213',
        patientEmail: 'invalid-email@@domain',
        visitReason: 'Teeth Cleaning',
        visitDate,
        timeSlot: '10:30 AM – 11:00 AM',
      },
    });
    assert.equal(invalidRes.status, 400, invalidRes.body);
    const invalidJson = JSON.parse(invalidRes.body) as { error: string };
    assert.equal(invalidJson.error, INVALID_PATIENT_EMAIL_MESSAGE);

    // 4. Whitespace-only email succeeds & persists as SQL NULL (3rd valid booking under IP cap)
    const whitespaceRes = await requestRaw({
      port,
      method: 'POST',
      reqPath: '/api/appointments',
      body: {
        patientName: 'Kiran Babu',
        patientPhone: '9876543212',
        patientEmail: '    ',
        visitReason: 'Teeth Cleaning',
        visitDate,
        timeSlot: '10:00 AM – 10:30 AM',
      },
    });
    assert.equal(whitespaceRes.status, 201, whitespaceRes.body);
    const whitespaceJson = JSON.parse(whitespaceRes.body) as { booking: { id: string } };

    // Verify DB persistence directly while keeping SQLite read-only snapshot accurate
    const inspectDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const noEmailRow = inspectDb
        .prepare('SELECT patient_email FROM appointments WHERE id = ?')
        .get(String(noEmailJson.booking.id)) as { patient_email: string | null };
      assert.equal(noEmailRow.patient_email, null);

      const withEmailRow = inspectDb
        .prepare('SELECT patient_email FROM appointments WHERE id = ?')
        .get(String(validEmailJson.booking.id)) as { patient_email: string | null };
      assert.equal(withEmailRow.patient_email, validEmail);

      const emptyRow = inspectDb
        .prepare('SELECT patient_email FROM appointments WHERE id = ?')
        .get(whitespaceJson.booking.id) as { patient_email: string | null };
      assert.equal(emptyRow.patient_email, null);
    } finally {
      inspectDb.close();
    }

    // Verify application logs do not leak patient email addresses
    const combinedLogs = logs.join('').toLowerCase();
    assert.equal(combinedLogs.includes(validEmail.toLowerCase()), false);
    assert.equal(combinedLogs.includes('invalid-email@@domain'), false);
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Both dark and light skin booking forms render identical Email Address (Optional) contract', () => {
  const darkForm = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'components', 'AppointmentBookingForm.tsx'),
    'utf8',
  );
  const lightForm = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'skins', 'light', 'components', 'AppointmentBookingForm.tsx'),
    'utf8',
  );
  const darkHome = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'pages', 'HomePage.tsx'),
    'utf8',
  );
  const lightHome = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'skins', 'light', 'pages', 'HomePage.tsx'),
    'utf8',
  );
  const darkBookingPage = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'pages', 'BookingPage.tsx'),
    'utf8',
  );
  const lightBookingPage = fs.readFileSync(
    path.resolve(process.cwd(), 'src', 'skins', 'light', 'pages', 'BookingPage.tsx'),
    'utf8',
  );

  for (const formSrc of [darkForm, lightForm]) {
    assert.ok(formSrc.includes('Email Address <span'));
    assert.ok(formSrc.includes('(Optional)'));
    assert.ok(formSrc.includes('placeholder="Enter your email address"'));
    assert.ok(formSrc.includes('type="email"'));
    assert.ok(formSrc.includes('inputMode="email"'));
    assert.ok(formSrc.includes('autoComplete="email"'));
    assert.ok(formSrc.includes('validateAndNormalizeOptionalEmail'));
  }

  // Homepage quick modal + dedicated BookingPage both route through AppointmentBookingForm
  assert.ok(darkHome.includes('QuickBookingModal'));
  assert.ok(lightHome.includes('QuickBookingModal'));
  assert.ok(darkBookingPage.includes('AppointmentBookingForm'));
  assert.ok(lightBookingPage.includes('AppointmentBookingForm'));
});

test('AUD73F-03: Stage 6 reconciliation normalizes NULL, missing column, empty, whitespace-only, valid & untrimmed patient_email consistently while catching meaningful differences', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-email-norm-'));

  const createNineTableShell = (dbPath: string, withEmailCol: boolean) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE appointments (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'confirmed',
        patient_name TEXT NOT NULL,
        patient_age TEXT,
        patient_gender TEXT,
        patient_phone TEXT NOT NULL,
        ${withEmailCol ? 'patient_email TEXT,' : ''}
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
      CREATE TABLE ip_daily_bookings (ip_hash TEXT NOT NULL, booking_date TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL, PRIMARY KEY (ip_hash, booking_date));
      CREATE TABLE desk_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE desk_sessions (session_id_hash TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE portal_accounts (id TEXT PRIMARY KEY, role TEXT NOT NULL, username TEXT NOT NULL, email TEXT, display_name TEXT NOT NULL, password_hash TEXT NOT NULL, permissions_json TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE portal_sessions (session_id_hash TEXT PRIMARY KEY, account_id TEXT NOT NULL, role TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE clinical_records (id TEXT PRIMARY KEY, appointment_id TEXT UNIQUE NOT NULL, patient_name TEXT NOT NULL, patient_phone TEXT NOT NULL, chief_complaint TEXT NOT NULL DEFAULT '', clinical_notes TEXT NOT NULL DEFAULT '', treatment_plan TEXT NOT NULL DEFAULT '', follow_up_date TEXT, updated_by_account_id TEXT NOT NULL DEFAULT '', updated_by_name TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE payments (id TEXT PRIMARY KEY, receipt_number TEXT UNIQUE NOT NULL, appointment_id TEXT NOT NULL, patient_name TEXT NOT NULL, patient_phone TEXT NOT NULL, appointment_date TEXT NOT NULL, treatment_description TEXT NOT NULL, total_bill_paise INTEGER NOT NULL, amount_paid_paise INTEGER NOT NULL, outstanding_balance_paise INTEGER NOT NULL, refunded_paise INTEGER NOT NULL DEFAULT 0, payment_mode TEXT NOT NULL, payment_status TEXT NOT NULL, confirmed_received INTEGER NOT NULL DEFAULT 0, payment_at TEXT NOT NULL, transaction_ref TEXT, notes TEXT NOT NULL DEFAULT '', recorded_by_account_id TEXT NOT NULL, recorded_by_username TEXT NOT NULL, recorded_by_name TEXT NOT NULL, recorded_by_role TEXT NOT NULL, idempotency_key TEXT UNIQUE, refund_reason TEXT, refunded_at TEXT, refund_reference TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE payment_audit_log (id TEXT PRIMARY KEY, payment_id TEXT NOT NULL, action TEXT NOT NULL, actor_account_id TEXT NOT NULL, actor_username TEXT NOT NULL, actor_role TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);
    `);
    return db;
  };

  try {
    // Part A: Modern SQLite covering NULL, '', whitespace-only, valid email, and leading/trailing whitespace
    const sqliteModern = path.join(tmpDir, 'modern.sqlite');
    const dbModern = createNineTableShell(sqliteModern, true);
    const insertStmt = dbModern.prepare(`
      INSERT INTO appointments (
        id, status, patient_name, patient_age, patient_gender, patient_phone, patient_email,
        patient_city, patient_state, visit_reason, visit_date, time_slot, slot_start_minutes,
        notes, slip_code, slip_expires_at, clinic_notified, clinic_notify_channels,
        patient_notified, created_at, updated_at
      ) VALUES (?, 'confirmed', ?, '30', 'Male', ?, ?, NULL, NULL, 'Checkup', '2026-12-26', ?, ?, '', ?, ?, 0, '', 0, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')
    `);
    insertStmt.run('norm-null', 'Null Row', '9800000001', null, '9:00 AM – 9:30 AM', 540, 'KDC-N1', 1800000000000);
    insertStmt.run('norm-empty', 'Empty Row', '9800000002', '', '9:30 AM – 10:00 AM', 570, 'KDC-N2', 1800000000000);
    insertStmt.run('norm-ws', 'Whitespace Row', '9800000003', '   \t  ', '10:00 AM – 10:30 AM', 600, 'KDC-N3', 1800000000000);
    insertStmt.run('norm-valid', 'Valid Row', '9800000004', 'valid@example.com', '10:30 AM – 11:00 AM', 630, 'KDC-N4', 1800000000000);
    insertStmt.run('norm-trim', 'Trim Row', '9800000005', '  trimmed.user@example.com  ', '11:00 AM – 11:30 AM', 660, 'KDC-N5', 1800000000000);
    dbModern.close();

    const extractedModern = validateAndExtractSqliteSource(sqliteModern);
    assert.equal(extractedModern.report.ok, true);
    const byId = new Map(extractedModern.dataset.appointments.map((r) => [r.id, r]));
    assert.equal(byId.get('norm-null')?.patient_email, null);
    assert.equal(byId.get('norm-empty')?.patient_email, null);
    assert.equal(byId.get('norm-ws')?.patient_email, null);
    assert.equal(byId.get('norm-valid')?.patient_email, 'valid@example.com');
    assert.equal(byId.get('norm-trim')?.patient_email, 'trimmed.user@example.com');

    // Equivalent PG rows: NULL across null/empty/whitespace cases, trimmed valid emails
    const pgRowsEquivalent = extractedModern.dataset.appointments.map((r) => ({
      ...r,
      patient_email:
        r.id === 'norm-null'
          ? null
          : r.id === 'norm-empty'
            ? null
            : r.id === 'norm-ws'
              ? null
              : r.patient_email,
    }));

    const buildMockPool = (pgAppointments: Array<Record<string, unknown>>): PgPoolLike => {
      const q = async (sqlOrCfg: string | { text: string }) => {
        const sql = (typeof sqlOrCfg === 'string' ? sqlOrCfg : sqlOrCfg.text).replace(/\s+/g, ' ').trim();
        if (sql.startsWith('BEGIN') || sql.startsWith('SET LOCAL') || sql === 'COMMIT' || sql === 'ROLLBACK') {
          return { rows: [] };
        }
        if (sql.startsWith('SELECT * FROM public.appointments')) {
          return { rows: pgAppointments };
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS cnt FROM public.')) {
          return { rows: [{ cnt: 0 }] };
        }
        if (sql.startsWith('SELECT COUNT(*)::int AS cnt') && sql.includes('idx_appointments_active_slot')) {
          return { rows: [{ cnt: 0 }] };
        }
        return { rows: [] };
      };
      return {
        on() {
          return this;
        },
        query: q,
        connect: async () => ({ query: q, release: () => {} }),
        end: async () => {},
      };
    };

    const reconOk = await reconcileSqliteWithPostgres({
      sqlitePath: sqliteModern,
      pgPool: buildMockPool(pgRowsEquivalent),
    });
    assert.equal(reconOk.ok, true);

    // Part B: Negative check — meaningful difference MUST NOT be silently overwritten
    const pgRowsMismatch = pgRowsEquivalent.map((r) =>
      r.id === 'norm-valid' ? { ...r, patient_email: 'different@example.com' } : r,
    );
    const reconMismatch = await reconcileSqliteWithPostgres({
      sqlitePath: sqliteModern,
      pgPool: buildMockPool(pgRowsMismatch),
    });
    assert.equal(reconMismatch.ok, false);
    assert.equal(reconMismatch.tables.appointments.checksumMatched, false);
    assert.notEqual(
      reconMismatch.tables.appointments.sourceSha256,
      reconMismatch.tables.appointments.targetSha256,
    );

    const pgRowsNullMismatch = pgRowsEquivalent.map((r) =>
      r.id === 'norm-null' ? { ...r, patient_email: 'added@example.com' } : r,
    );
    const reconNullMismatch = await reconcileSqliteWithPostgres({
      sqlitePath: sqliteModern,
      pgPool: buildMockPool(pgRowsNullMismatch),
    });
    assert.equal(reconNullMismatch.ok, false);
    assert.equal(reconNullMismatch.tables.appointments.checksumMatched, false);

    // Part C: Legacy SQLite missing patient_email column reconciles cleanly against PG NULL
    const sqliteLegacy = path.join(tmpDir, 'legacy-no-email.sqlite');
    const dbLegacy = createNineTableShell(sqliteLegacy, false);
    dbLegacy
      .prepare(
        `INSERT INTO appointments (
          id, status, patient_name, patient_age, patient_gender, patient_phone,
          patient_city, patient_state, visit_reason, visit_date, time_slot, slot_start_minutes,
          notes, slip_code, slip_expires_at, clinic_notified, clinic_notify_channels,
          patient_notified, created_at, updated_at
        ) VALUES ('legacy-row-1', 'confirmed', 'Legacy Patient', '40', 'Female', '9800000099', NULL, NULL, 'Checkup', '2026-12-27', '9:00 AM – 9:30 AM', 540, '', 'KDC-LEG1', 1800000000000, 0, '', 0, '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      )
      .run();
    dbLegacy.close();

    const extractedLegacy = validateAndExtractSqliteSource(sqliteLegacy);
    assert.equal(extractedLegacy.dataset.appointments[0]?.patient_email, null);
    const reconLegacy = await reconcileSqliteWithPostgres({
      sqlitePath: sqliteLegacy,
      pgPool: buildMockPool(extractedLegacy.dataset.appointments.map((r) => ({ ...r, patient_email: null }))),
    });
    assert.equal(reconLegacy.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});
