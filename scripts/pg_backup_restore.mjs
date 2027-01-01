import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decryptBackupFile, encryptBackupFile } from '../server/backup/pgBackupCrypto.ts';

export function preparePgCliConnection(rawUrl) {
  const parsed = new URL(String(rawUrl).trim());
  const pgPassword = parsed.password ? decodeURIComponent(parsed.password) : '';
  parsed.password = '';
  return {
    sanitizedUrl: parsed.toString(),
    pgPassword,
  };
}

export function assertSafeRestoreTarget(options) {
  const targetEnvName = String(options.targetEnvName ?? '').trim();
  if (!targetEnvName || targetEnvName === 'DATABASE_URL') {
    throw new Error(
      '[BACKUP] Refusing destructive restore to DATABASE_URL; use an isolated target env var.',
    );
  }
  if (String(options.nodeEnv ?? '').trim().toLowerCase() === 'production') {
    throw new Error('[BACKUP] Refusing destructive pg_restore while NODE_ENV=production.');
  }
  if (!Array.isArray(options.args) || !options.args.includes('--confirm-destructive-restore')) {
    throw new Error(
      '[BACKUP] Restore requires explicit --confirm-destructive-restore flag.',
    );
  }
}

export function verifyManifestHashes(options) {
  const manifestPath = options.manifestPath ?? `${options.encPath}.manifest.json`;
  if (!fs.existsSync(manifestPath)) return;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.encryptedSha256) {
    const actualEncSha = crypto
      .createHash('sha256')
      .update(fs.readFileSync(options.encPath))
      .digest('hex');
    if (actualEncSha !== manifest.encryptedSha256) {
      throw new Error('[BACKUP] Encrypted backup SHA-256 does not match manifest.');
    }
  }
  if (manifest.plaintextSha256 && options.decryptedPlaintextSha256) {
    if (options.decryptedPlaintextSha256 !== manifest.plaintextSha256) {
      throw new Error('[BACKUP] Decrypted backup SHA-256 does not match manifest.');
    }
  }
}

function usage() {
  console.error(
    'Usage:\n' +
      '  node scripts/pg_backup_restore.mjs backup <databaseUrlEnvName> <outEncPath>\n' +
      '  node scripts/pg_backup_restore.mjs restore <encPath> <targetDatabaseUrlEnvName> --confirm-destructive-restore',
  );
  process.exit(1);
}

function runCli() {
  const [, , mode, arg1, arg2, ...restArgs] = process.argv;
  const keyHex = process.env.BACKUP_ENCRYPTION_KEY?.trim() ?? '';
  if (!keyHex) {
    console.error('[BACKUP] BACKUP_ENCRYPTION_KEY env var is required.');
    process.exit(1);
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kdc-pg-backup-'));
  try {
    if (mode === 'backup' && arg1 && arg2) {
      const dbUrl = process.env[arg1]?.trim();
      if (!dbUrl) throw new Error(`Missing env var ${arg1}`);
      const { sanitizedUrl, pgPassword } = preparePgCliConnection(dbUrl);
      const dumpPath = path.join(tmpDir, 'clinic.dump');
      execFileSync(
        'pg_dump',
        ['--format=custom', '--no-owner', '--no-acl', '--file', dumpPath, sanitizedUrl],
        {
          stdio: 'inherit',
          env: { ...process.env, ...(pgPassword ? { PGPASSWORD: pgPassword } : {}) },
        },
      );
      const meta = encryptBackupFile(dumpPath, arg2, keyHex);
      fs.writeFileSync(
        `${arg2}.manifest.json`,
        JSON.stringify(
          {
            createdAt: new Date().toISOString(),
            format: 'pg_dump-custom-aes-256-gcm',
            plaintextSha256: meta.plaintextSha256,
            encryptedSha256: meta.encryptedSha256,
            bytes: meta.bytes,
          },
          null,
          2,
        ),
      );
      console.log(`[BACKUP] Encrypted backup written: ${path.basename(arg2)} (${meta.bytes} bytes)`);
    } else if (mode === 'restore' && arg1 && arg2) {
      assertSafeRestoreTarget({
        targetEnvName: arg2,
        nodeEnv: process.env.NODE_ENV,
        args: restArgs,
      });
      const targetUrl = process.env[arg2]?.trim();
      if (!targetUrl) throw new Error(`Missing env var ${arg2}`);
      verifyManifestHashes({ encPath: arg1 });
      const { sanitizedUrl, pgPassword } = preparePgCliConnection(targetUrl);
      const dumpPath = path.join(tmpDir, 'restore.dump');
      const meta = decryptBackupFile(arg1, dumpPath, keyHex);
      verifyManifestHashes({ encPath: arg1, decryptedPlaintextSha256: meta.plaintextSha256 });
      execFileSync(
        'pg_restore',
        ['--clean', '--if-exists', '--no-owner', '--no-acl', '--dbname', sanitizedUrl, dumpPath],
        {
          stdio: 'inherit',
          env: { ...process.env, ...(pgPassword ? { PGPASSWORD: pgPassword } : {}) },
        },
      );
      console.log(`[BACKUP] Restored dump sha256=${meta.plaintextSha256} (${meta.bytes} bytes)`);
    } else {
      usage();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
