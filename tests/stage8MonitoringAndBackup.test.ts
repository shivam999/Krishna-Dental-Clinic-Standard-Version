import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertSafeRestoreTarget,
  preparePgCliConnection,
  verifyManifestHashes,
} from '../scripts/pg_backup_restore.mjs';
import {
  decryptBackupFile,
  encryptBackupFile,
  parseBackupEncryptionKeyHex,
} from '../server/backup/pgBackupCrypto.ts';
import {
  initSentryMonitoring,
  isSentryMonitoringEnabled,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
} from '../server/sentryMonitoring.ts';

test('Workstream A: Sentry PII scrubbing removes patient data, tokens, cookies, bodies, and raw slip URLs', () => {
  const dirtyEvent = {
    message:
      'Booking failed for patient@example.com +91 9876543210 on /slip/SecretCapToken98765?token=abc',
    user: { id: 'p-1', email: 'patient@example.com', username: 'Ravi Kumar' },
    request: {
      url: 'https://clinic.example.in/slip/SecretCapToken98765?token=SecretQueryToken',
      cookies: { kdc_portal_session: 'secret-cookie-value' },
      data: { patientName: 'Ravi Kumar', patientPhone: '9876543210', chiefComplaint: 'Toothache' },
      query_string: 'token=SecretQueryToken',
      headers: {
        authorization: 'Bearer secret-bearer-123',
        cookie: 'kdc_portal_session=secret-cookie-value',
        'x-forwarded-for': '203.0.113.5',
        accept: 'application/json',
      },
    },
    exception: {
      values: [
        {
          type: 'Error',
          value: 'postgres://kdc_app:SuperSecretPass@db.example:6543/postgres failed for 9876543210',
        },
      ],
    },
    extra: {
      patientName: 'Ravi Kumar',
      clinicalNotes: 'Sensitive root canal note',
      safeFlag: 'ok',
    },
  };

  const clean = scrubSentryEvent(dirtyEvent);
  const serialized = JSON.stringify(clean);

  assert.equal(clean.user, undefined);
  assert.equal(clean.request?.cookies, undefined);
  assert.equal(clean.request?.data, undefined);
  assert.equal(clean.request?.query_string, undefined);
  assert.equal(clean.request?.url, '/slip/:code');
  assert.equal(clean.request?.headers?.authorization, '[REDACTED]');
  assert.equal(clean.request?.headers?.cookie, '[REDACTED]');
  assert.equal(clean.request?.headers?.['x-forwarded-for'], '[REDACTED]');
  assert.equal(clean.extra?.patientName, '[REDACTED]');
  assert.equal(clean.extra?.clinicalNotes, '[REDACTED]');
  assert.equal(clean.extra?.safeFlag, 'ok');

  for (const sensitive of [
    'patient@example.com',
    '9876543210',
    'SecretCapToken98765',
    'SecretQueryToken',
    'secret-cookie-value',
    'secret-bearer-123',
    'SuperSecretPass',
    'Ravi Kumar',
    'Sensitive root canal note',
  ]) {
    assert.ok(!serialized.includes(sensitive), `Scrubbed event must not contain ${sensitive}`);
  }

  const crumb = scrubSentryBreadcrumb({
    category: 'http',
    message: 'Call to /slip/SecretCapToken98765 for patient@example.com',
    data: {
      url: 'https://clinic.example.in/slip/SecretCapToken98765',
      patientPhone: '9876543210',
    },
  });
  const crumbJson = JSON.stringify(crumb);
  assert.ok(!crumbJson.includes('SecretCapToken98765'));
  assert.ok(!crumbJson.includes('patient@example.com'));
  assert.ok(!crumbJson.includes('9876543210'));
});

test('Workstream A: Sentry initialization validates DSN safely and remains disabled when unset', () => {
  const disabled = initSentryMonitoring({ isProduction: true, env: {} });
  assert.equal(disabled.enabled, false);
  assert.equal(isSentryMonitoringEnabled(), false);

  assert.throws(
    () => initSentryMonitoring({ isProduction: true, env: { SENTRY_DSN: 'not-a-url' } }),
    /Invalid SENTRY_DSN/,
  );

  assert.throws(
    () =>
      initSentryMonitoring({
        isProduction: true,
        env: { SENTRY_DSN: 'http://public@sentry.example.com/1' },
      }),
    /must use https:\/\//,
  );
});

test('Workstream B: Backup AES-256-GCM encryption, SHA-256 verification, and tamper detection', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-bkup-test-'));
  try {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const wrongKeyHex = crypto.randomBytes(32).toString('hex');
    assert.throws(() => parseBackupEncryptionKeyHex('short'), /64-character hex/);

    const srcPath = path.join(tmpDir, 'synthetic.dump');
    const encPath = path.join(tmpDir, 'synthetic.dump.enc');
    const restoredPath = path.join(tmpDir, 'restored.dump');
    const syntheticDump = Buffer.from('PGDMP-SYNTHETIC-NON-PRODUCTION-PAYLOAD-0001', 'utf8');
    fs.writeFileSync(srcPath, syntheticDump);

    const encMeta = encryptBackupFile(srcPath, encPath, keyHex);
    assert.ok(encMeta.bytes > syntheticDump.length);
    assert.ok(!fs.readFileSync(encPath).includes(syntheticDump));

    const decMeta = decryptBackupFile(encPath, restoredPath, keyHex);
    assert.equal(decMeta.plaintextSha256, encMeta.plaintextSha256);
    assert.deepEqual(fs.readFileSync(restoredPath), syntheticDump);

    // Wrong key fails authentication tag
    assert.throws(() => decryptBackupFile(encPath, restoredPath, wrongKeyHex));

    // Tampered ciphertext fails authentication tag
    const tampered = fs.readFileSync(encPath);
    tampered[tampered.length - 1] ^= 0xff;
    fs.writeFileSync(encPath, tampered);
    assert.throws(() => decryptBackupFile(encPath, restoredPath, keyHex));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('BUG-10-01 & BUG-10-07: backup CLI strips password from argv, blocks production restore, and verifies manifest hashes', () => {
  const { sanitizedUrl, pgPassword } = preparePgCliConnection(
    'postgresql://kdc_user:SuperSecretPass%21@127.0.0.1:55433/kdc_test?sslmode=verify-full',
  );
  assert.equal(pgPassword, 'SuperSecretPass!');
  assert.equal(sanitizedUrl.includes('SuperSecretPass'), false);
  assert.ok(sanitizedUrl.startsWith('postgresql://kdc_user@127.0.0.1:55433/kdc_test'));

  assert.throws(
    () =>
      assertSafeRestoreTarget({
        targetEnvName: 'DATABASE_URL',
        nodeEnv: 'development',
        args: ['--confirm-destructive-restore'],
      }),
    /DATABASE_URL/,
  );
  assert.throws(
    () =>
      assertSafeRestoreTarget({
        targetEnvName: 'RESTORE_TEST_DATABASE_URL',
        nodeEnv: 'production',
        args: ['--confirm-destructive-restore'],
      }),
    /NODE_ENV=production/,
  );
  assert.throws(
    () =>
      assertSafeRestoreTarget({
        targetEnvName: 'RESTORE_TEST_DATABASE_URL',
        nodeEnv: 'test',
        args: [],
      }),
    /--confirm-destructive-restore/,
  );
  assert.doesNotThrow(() =>
    assertSafeRestoreTarget({
      targetEnvName: 'RESTORE_TEST_DATABASE_URL',
      nodeEnv: 'test',
      args: ['--confirm-destructive-restore'],
    }),
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-manifest-test-'));
  try {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const srcPath = path.join(tmpDir, 'src.dump');
    const encPath = path.join(tmpDir, 'out.dump.enc');
    fs.writeFileSync(srcPath, Buffer.from('PGDMP-TEST-MANIFEST'));
    const meta = encryptBackupFile(srcPath, encPath, keyHex);
    const manifestPath = `${encPath}.manifest.json`;
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        encryptedSha256: meta.encryptedSha256,
        plaintextSha256: meta.plaintextSha256,
      }),
    );

    assert.doesNotThrow(() =>
      verifyManifestHashes({
        encPath,
        manifestPath,
        decryptedPlaintextSha256: meta.plaintextSha256,
      }),
    );

    fs.writeFileSync(
      manifestPath,
      JSON.stringify({
        encryptedSha256: '0'.repeat(64),
        plaintextSha256: meta.plaintextSha256,
      }),
    );
    assert.throws(() => verifyManifestHashes({ encPath, manifestPath }), /does not match manifest/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
