import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { closeBookingsDb, getSharedSqliteDb, initBookingsDb } from '../server/bookingsDb.ts';
import { PostgresPortalRepository } from '../server/db/postgres/PostgresPortalRepository.ts';
import { hashPasswordScrypt } from '../server/db/postgres/postgresCryptoHelpers.ts';
import { SqliteDatabaseRuntime } from '../server/db/sqlite/SqliteDatabaseRuntime.ts';
import { SqlitePortalRepository } from '../server/db/sqlite/SqlitePortalRepository.ts';
import type { PgPoolLike } from '../server/pgConnection.ts';
import {
  defaultPermissionsForRole,
  getPortalRoleSetupMode,
  initPortalTables,
} from '../server/portalDb.ts';

function saveEnv(keys: readonly string[]): Record<string, string | undefined> {
  const snapshot: Record<string, string | undefined> = {};
  for (const key of keys) {
    snapshot[key] = process.env[key];
  }
  return snapshot;
}

function restoreEnv(snapshot: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snapshot)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

const ENV_KEYS = [
  'BOOKINGS_DB_PATH',
  'DOCTOR_PAYMENT_WRITE_ENABLED',
  'STAFF_PORTAL_USERNAME',
  'STAFF_PORTAL_PASSWORD',
  'DOCTOR_PORTAL_USERNAME',
  'DOCTOR_PORTAL_PASSWORD',
] as const;

test('AUD71-05 (Stage 7.3A): defaultPermissionsForRole honors missing, explicit, and default configuration cleanly', () => {
  const snapshot = saveEnv(ENV_KEYS);
  try {
    // Missing configuration -> doctor payment writes default OFF even when process.env enables it
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'true';
    const docMissing = defaultPermissionsForRole('doctor', {});
    assert.deepEqual(docMissing, {
      canRecordPayments: false,
      canEditPayments: false,
      canRefundPayments: false,
      canManageAppointments: true,
      canEditClinicalNotes: true,
    });

    const staffMissing = defaultPermissionsForRole('staff', {});
    assert.deepEqual(staffMissing, {
      canRecordPayments: true,
      canEditPayments: true,
      canRefundPayments: false,
      canManageAppointments: true,
      canEditClinicalNotes: false,
    });

    // Explicit false overrides process.env=true
    const docExplicitFalse = defaultPermissionsForRole('doctor', {
      DOCTOR_PAYMENT_WRITE_ENABLED: 'false',
    });
    assert.equal(docExplicitFalse.canRecordPayments, false);
    assert.equal(docExplicitFalse.canEditPayments, false);
    assert.equal(docExplicitFalse.canRefundPayments, false);

    // Explicit true overrides process.env=false / unset
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'false';
    const docExplicitTrue = defaultPermissionsForRole('doctor', {
      DOCTOR_PAYMENT_WRITE_ENABLED: ' true ',
    });
    assert.deepEqual(docExplicitTrue, {
      canRecordPayments: true,
      canEditPayments: true,
      canRefundPayments: true,
      canManageAppointments: true,
      canEditClinicalNotes: true,
    });

    // Default fallback when env parameter is omitted reads process.env as before
    delete process.env.DOCTOR_PAYMENT_WRITE_ENABLED;
    assert.equal(defaultPermissionsForRole('doctor').canRecordPayments, false);
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'true';
    assert.equal(defaultPermissionsForRole('doctor').canRecordPayments, true);
  } finally {
    restoreEnv(snapshot);
  }
});

test('AUD71-05 (Stage 7.3A): getPortalRoleSetupMode honors injected env for missing, partial, and explicit credentials', () => {
  const snapshot = saveEnv(ENV_KEYS);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-stage73a-setup-'));
  const dbPath = path.join(tmpDir, 'setup-mode.sqlite');

  try {
    closeBookingsDb();
    process.env.BOOKINGS_DB_PATH = dbPath;
    initBookingsDb({ env: { BOOKINGS_DB_PATH: dbPath }, runRetentionPurge: false });
    initPortalTables(getSharedSqliteDb());

    // Set conflicting global process.env credentials to verify isolation
    process.env.STAFF_PORTAL_USERNAME = 'global.staff';
    process.env.STAFF_PORTAL_PASSWORD = 'GlobalStaff#Password1';
    process.env.DOCTOR_PORTAL_USERNAME = 'global.doctor';
    process.env.DOCTOR_PORTAL_PASSWORD = 'GlobalDoctor#Password1';

    // 1. Empty injected env -> ignores process.env credentials cleanly
    assert.equal(getPortalRoleSetupMode('staff', true, undefined, {}), 'locked');
    assert.equal(getPortalRoleSetupMode('staff', false, undefined, {}), 'unclaimed');
    assert.equal(getPortalRoleSetupMode('doctor', true, undefined, {}), 'locked');
    assert.equal(getPortalRoleSetupMode('doctor', false, undefined, {}), 'unclaimed');

    // 2. Partial credentials (username only) -> not configured
    assert.equal(
      getPortalRoleSetupMode('doctor', true, undefined, { DOCTOR_PORTAL_USERNAME: 'doc' }),
      'locked',
    );

    // 3. Explicit injected credentials -> configured even when global process.env is cleared
    delete process.env.STAFF_PORTAL_USERNAME;
    delete process.env.STAFF_PORTAL_PASSWORD;
    delete process.env.DOCTOR_PORTAL_USERNAME;
    delete process.env.DOCTOR_PORTAL_PASSWORD;

    assert.equal(
      getPortalRoleSetupMode('staff', true, undefined, {
        STAFF_PORTAL_USERNAME: 'injected.staff',
        STAFF_PORTAL_PASSWORD: 'InjectedStaff#Password1',
      }),
      'configured',
    );
    assert.equal(
      getPortalRoleSetupMode('doctor', true, undefined, {
        DOCTOR_PORTAL_USERNAME: 'injected.doc',
        DOCTOR_PORTAL_PASSWORD: 'InjectedDoc#Password1',
      }),
      'configured',
    );

    // 4. Explicit boolean override preserves existing override semantics
    assert.equal(
      getPortalRoleSetupMode('doctor', true, false, {
        DOCTOR_PORTAL_USERNAME: 'injected.doc',
        DOCTOR_PORTAL_PASSWORD: 'InjectedDoc#Password1',
      }),
      'locked',
    );
    assert.equal(getPortalRoleSetupMode('staff', true, true, {}), 'configured');
  } finally {
    closeBookingsDb();
    restoreEnv(snapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD71-05 (Stage 7.3A): independent SqlitePortalRepository & SqliteDatabaseRuntime instances apply distinct injected env configs', async () => {
  const snapshot = saveEnv(ENV_KEYS);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-stage73a-repos-'));
  const dbPathA = path.join(tmpDir, 'runtime-a.sqlite');
  const dbPathB = path.join(tmpDir, 'runtime-b.sqlite');

  try {
    // Global process.env says false and has no portal creds
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'false';
    delete process.env.DOCTOR_PORTAL_USERNAME;
    delete process.env.DOCTOR_PORTAL_PASSWORD;
    delete process.env.STAFF_PORTAL_USERNAME;
    delete process.env.STAFF_PORTAL_PASSWORD;

    // 1. SqliteDatabaseRuntime A with DOCTOR_PAYMENT_WRITE_ENABLED=true claims doctor with payment writes enabled
    closeBookingsDb();
    process.env.BOOKINGS_DB_PATH = dbPathA;
    const rtEnabled = new SqliteDatabaseRuntime({
      env: {
        BOOKINGS_DB_PATH: dbPathA,
        DOCTOR_PAYMENT_WRITE_ENABLED: 'true',
        DOCTOR_PORTAL_USERNAME: 'dr.enabled',
        DOCTOR_PORTAL_PASSWORD: 'DocEnabled#2026',
      },
    });
    await rtEnabled.init({ runStartupPurge: false });

    assert.equal(await rtEnabled.portals.getPortalRoleSetupMode('doctor', true, undefined), 'configured');
    assert.equal(await rtEnabled.portals.getPortalRoleSetupMode('staff', true, undefined), 'locked');

    const claimedA = await rtEnabled.portals.claimLocalDevPortalAccount({
      role: 'doctor',
      username: 'dr.saravan.a',
      password: 'DocPasswordA#2026',
    });
    assert.equal(claimedA.ok, true);
    if (!claimedA.ok) return;
    assert.equal(claimedA.account.permissions.canRecordPayments, true);
    assert.equal(claimedA.account.permissions.canEditPayments, true);
    assert.equal(claimedA.account.permissions.canRefundPayments, true);
    assert.equal(claimedA.account.permissions.canEditClinicalNotes, true);

    // Legacy / minimal permissions_json='{}' row parsed across TWO independent SqlitePortalRepository instances
    const dbA = getSharedSqliteDb();
    dbA
      .prepare(
        `INSERT INTO portal_accounts (
           id, role, username, email, display_name, password_hash, permissions_json, active, created_at, updated_at
         ) VALUES (?, 'doctor', ?, NULL, ?, ?, '{}', 1, ?, ?)`,
      )
      .run(
        'acct-doc-minimal-json',
        'dr.minimal',
        'Dr. Minimal',
        hashPasswordScrypt('MinimalDoc#2026'),
        '2026-01-01T00:00:00Z',
        '2026-01-01T00:00:00Z',
      );

    const repoEnabled = new SqlitePortalRepository({
      DOCTOR_PAYMENT_WRITE_ENABLED: 'true',
      DOCTOR_PORTAL_USERNAME: 'dr.repo.a',
      DOCTOR_PORTAL_PASSWORD: 'RepoAPass#2026',
    });
    const repoDisabled = new SqlitePortalRepository({
      DOCTOR_PAYMENT_WRITE_ENABLED: 'false',
    });
    const repoDefault = new SqlitePortalRepository();

    await repoEnabled.createPortalSessionRecord(
      'sess-stage73a-doc',
      'acct-doc-minimal-json',
      'doctor',
      Date.now() + 60_000,
    );

    assert.equal(await repoEnabled.getPortalRoleSetupMode('doctor', true, undefined), 'configured');
    assert.equal(await repoDisabled.getPortalRoleSetupMode('doctor', true, undefined), 'locked');

    // Same account authenticated/resolved/fetched concurrently under two configs produces distinct effective permissions
    const authEnabled = await repoEnabled.authenticatePortalAccount(
      'doctor',
      'dr.minimal',
      'MinimalDoc#2026',
    );
    const authDisabled = await repoDisabled.authenticatePortalAccount(
      'doctor',
      'dr.minimal',
      'MinimalDoc#2026',
    );
    assert.equal(authEnabled.ok && authEnabled.account.permissions.canRecordPayments, true);
    assert.equal(authDisabled.ok && authDisabled.account.permissions.canRecordPayments, false);

    const sessEnabled = await repoEnabled.resolveActivePortalSession('sess-stage73a-doc');
    const sessDisabled = await repoDisabled.resolveActivePortalSession('sess-stage73a-doc');
    assert.equal(sessEnabled?.account.permissions.canRecordPayments, true);
    assert.equal(sessDisabled?.account.permissions.canRecordPayments, false);

    const byIdEnabled = await repoEnabled.getPortalAccountById('acct-doc-minimal-json');
    const byIdDisabled = await repoDisabled.getPortalAccountById('acct-doc-minimal-json');
    assert.equal(byIdEnabled?.permissions.canEditPayments, true);
    assert.equal(byIdDisabled?.permissions.canEditPayments, false);

    // Default-constructed SqlitePortalRepository() tracks process.env when no env object was passed
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'true';
    const byIdProcessTrue = await repoDefault.getPortalAccountById('acct-doc-minimal-json');
    assert.equal(byIdProcessTrue?.permissions.canRefundPayments, true);
    // While repoDisabled STILL remains false despite process.env='true'
    const byIdStillDisabled = await repoDisabled.getPortalAccountById('acct-doc-minimal-json');
    assert.equal(byIdStillDisabled?.permissions.canRefundPayments, false);

    // updatePortalAccountPermissions uses injected env for fallback defaults on '{}' JSON
    const updatedFromDisabled = await repoDisabled.updatePortalAccountPermissions(
      'acct-doc-minimal-json',
      { canEditClinicalNotes: true },
    );
    assert.equal(updatedFromDisabled?.permissions.canRecordPayments, false);

    await rtEnabled.close();

    // 2. Independent SqliteDatabaseRuntime B with DOCTOR_PAYMENT_WRITE_ENABLED=false while process.env='true'
    closeBookingsDb();
    process.env.BOOKINGS_DB_PATH = dbPathB;
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'true';
    const rtDisabled = new SqliteDatabaseRuntime({
      env: {
        BOOKINGS_DB_PATH: dbPathB,
        DOCTOR_PAYMENT_WRITE_ENABLED: 'false',
      },
    });
    await rtDisabled.init({ runStartupPurge: false });

    const claimedB = await rtDisabled.portals.claimLocalDevPortalAccount({
      role: 'doctor',
      username: 'dr.saravan.b',
      password: 'DocPasswordB#2026',
    });
    assert.equal(claimedB.ok, true);
    if (!claimedB.ok) return;
    assert.equal(claimedB.account.permissions.canRecordPayments, false);
    assert.equal(claimedB.account.permissions.canEditPayments, false);
    assert.equal(claimedB.account.permissions.canRefundPayments, false);
    assert.equal(claimedB.account.permissions.canEditClinicalNotes, true);
    await rtDisabled.close();
  } finally {
    closeBookingsDb();
    restoreEnv(snapshot);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD71-05 (Stage 7.3A): PostgresPortalRepository behavior remains unchanged under injected env', async () => {
  const snapshot = saveEnv(ENV_KEYS);
  const doctorPassHash = hashPasswordScrypt('PgDocPass#2026');

  const mockPool: PgPoolLike = {
    on() {
      return this;
    },
    async query(textOrConfig) {
      const sql = typeof textOrConfig === 'string' ? textOrConfig : textOrConfig.text;
      if (sql.includes('FROM public.portal_accounts')) {
        return {
          rows: [
            {
              id: 'acct-pg-doc',
              role: 'doctor',
              username: 'dr.pg',
              email: null,
              display_name: 'Dr. Saravan Kumar Vemula, BDS',
              password_hash: doctorPassHash,
              permissions_json: '{}',
              active: true,
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:00:00Z',
            },
          ],
        };
      }
      return { rows: [] };
    },
    async connect() {
      throw new Error('not used');
    },
    async end() {},
  };

  try {
    process.env.DOCTOR_PAYMENT_WRITE_ENABLED = 'false';

    const pgEnabled = new PostgresPortalRepository(() => mockPool, undefined, {
      DOCTOR_PAYMENT_WRITE_ENABLED: 'true',
    });
    const pgDisabled = new PostgresPortalRepository(() => mockPool, undefined, {
      DOCTOR_PAYMENT_WRITE_ENABLED: 'false',
    });

    const authEnabled = await pgEnabled.authenticatePortalAccount('doctor', 'dr.pg', 'PgDocPass#2026');
    const authDisabled = await pgDisabled.authenticatePortalAccount('doctor', 'dr.pg', 'PgDocPass#2026');
    assert.equal(authEnabled.ok && authEnabled.account.permissions.canRecordPayments, true);
    assert.equal(authDisabled.ok && authDisabled.account.permissions.canRecordPayments, false);

    assert.equal(await pgEnabled.getPortalRoleSetupMode('doctor', true, true), 'configured');
    assert.equal(await pgDisabled.getPortalRoleSetupMode('doctor', true, false), 'locked');
  } finally {
    restoreEnv(snapshot);
  }
});
