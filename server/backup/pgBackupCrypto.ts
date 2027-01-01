import crypto from 'node:crypto';
import fs from 'node:fs';

const MAGIC_HEADER = Buffer.from('KDCBKUP1', 'ascii'); // 8 bytes
const IV_LENGTH = 12;
const TAG_LENGTH = 16;

export function parseBackupEncryptionKeyHex(keyHex: string): Buffer {
  const trimmed = keyHex.trim();
  if (!/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    throw new Error(
      '[BACKUP] BACKUP_ENCRYPTION_KEY must be a 64-character hex string (256-bit AES key).',
    );
  }
  return Buffer.from(trimmed, 'hex');
}

export function encryptBackupBuffer(plaintext: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new Error('[BACKUP] Encryption key must be 32 bytes (AES-256-GCM).');
  }
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC_HEADER, iv, tag, ciphertext]);
}

export function decryptBackupBuffer(encrypted: Buffer, key: Buffer): Buffer {
  if (key.length !== 32) {
    throw new Error('[BACKUP] Decryption key must be 32 bytes (AES-256-GCM).');
  }
  const minLength = MAGIC_HEADER.length + IV_LENGTH + TAG_LENGTH;
  if (encrypted.length < minLength) {
    throw new Error('[BACKUP] Encrypted backup payload is truncated or invalid.');
  }
  const magic = encrypted.subarray(0, MAGIC_HEADER.length);
  if (!magic.equals(MAGIC_HEADER)) {
    throw new Error('[BACKUP] Unsupported backup file header.');
  }
  const ivStart = MAGIC_HEADER.length;
  const tagStart = ivStart + IV_LENGTH;
  const dataStart = tagStart + TAG_LENGTH;

  const iv = encrypted.subarray(ivStart, tagStart);
  const tag = encrypted.subarray(tagStart, dataStart);
  const ciphertext = encrypted.subarray(dataStart);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function encryptBackupFile(
  inputPath: string,
  outputPath: string,
  keyHex: string,
): { plaintextSha256: string; encryptedSha256: string; bytes: number } {
  const key = parseBackupEncryptionKeyHex(keyHex);
  const plaintext = fs.readFileSync(inputPath);
  const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest('hex');
  const encrypted = encryptBackupBuffer(plaintext, key);
  fs.writeFileSync(outputPath, encrypted, { mode: 0o600 });
  const encryptedSha256 = crypto.createHash('sha256').update(encrypted).digest('hex');
  return { plaintextSha256, encryptedSha256, bytes: encrypted.length };
}

export function decryptBackupFile(
  encryptedPath: string,
  outputPath: string,
  keyHex: string,
): { plaintextSha256: string; bytes: number } {
  const key = parseBackupEncryptionKeyHex(keyHex);
  const encrypted = fs.readFileSync(encryptedPath);
  const plaintext = decryptBackupBuffer(encrypted, key);
  fs.writeFileSync(outputPath, plaintext, { mode: 0o600 });
  const plaintextSha256 = crypto.createHash('sha256').update(plaintext).digest('hex');
  return { plaintextSha256, bytes: plaintext.length };
}
