import crypto from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const RECOVERY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOTP_PERIOD_SECONDS = 30;
const TOTP_DIGITS = 6;
const DEFAULT_DRIFT_WINDOW = 1;

export function encodeBase32(bytes: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';

  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function decodeBase32(input: string): Buffer {
  const cleaned = input.trim().toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned || !/^[A-Z2-7]+$/.test(cleaned)) {
    throw new Error('Invalid Base32 TOTP secret.');
  }

  let bits = 0;
  let value = 0;
  const bytes: number[] = [];

  for (const ch of cleaned) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid Base32 character.');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }

  return Buffer.from(bytes);
}

export function generateTotpSecretBase32(numBytes = 20): string {
  return encodeBase32(crypto.randomBytes(numBytes));
}

export function buildOtpAuthUri(options: {
  issuer: string;
  accountName: string;
  secretBase32: string;
}): string {
  const issuer = options.issuer.trim();
  const label = encodeURIComponent(`${issuer}:${options.accountName.trim()}`);
  const params = new URLSearchParams({
    secret: options.secretBase32,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}

export function getTotpTimeStep(nowMs = Date.now(), periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(nowMs / 1000 / periodSeconds);
}

export function computeTotpCode(secretBase32: string, step: number): string {
  const key = decodeBase32(secretBase32);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step), 0);

  const hmac = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);

  const mod = binary % 10 ** TOTP_DIGITS;
  return String(mod).padStart(TOTP_DIGITS, '0');
}

export function verifyTotpCode(options: {
  secretBase32: string;
  code: string;
  nowMs?: number;
  lastAcceptedStep?: number;
  windowSteps?: number;
}): { valid: true; acceptedStep: number } | { valid: false; replayed?: boolean } {
  const normalized = options.code.trim().replace(/\s+/g, '');
  if (!/^\d{6}$/.test(normalized)) {
    return { valid: false };
  }

  const nowStep = getTotpTimeStep(options.nowMs ?? Date.now());
  const windowSteps = options.windowSteps ?? DEFAULT_DRIFT_WINDOW;
  const lastStep = options.lastAcceptedStep ?? -1;
  const providedBuf = Buffer.from(normalized, 'utf8');

  let matchedStep: number | null = null;
  for (let delta = -windowSteps; delta <= windowSteps; delta += 1) {
    const candidateStep = nowStep + delta;
    if (candidateStep < 0) continue;
    const expected = computeTotpCode(options.secretBase32, candidateStep);
    const expectedBuf = Buffer.from(expected, 'utf8');
    if (
      providedBuf.length === expectedBuf.length &&
      crypto.timingSafeEqual(providedBuf, expectedBuf)
    ) {
      matchedStep = candidateStep;
      break;
    }
  }

  if (matchedStep === null) {
    return { valid: false };
  }

  if (matchedStep <= lastStep) {
    return { valid: false, replayed: true };
  }

  return { valid: true, acceptedStep: matchedStep };
}

export function deriveMfaKeyMaterial(seedSecret: string): {
  encKey: Buffer;
  recoveryMacKey: Buffer;
} {
  const encKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(seedSecret, 'utf8'),
      Buffer.from('kdc-mfa-aes-salt-v1', 'utf8'),
      Buffer.from('kdc-totp-secret-encryption-v1', 'utf8'),
      32,
    ),
  );
  const recoveryMacKey = Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(seedSecret, 'utf8'),
      Buffer.from('kdc-mfa-recovery-salt-v1', 'utf8'),
      Buffer.from('kdc-mfa-recovery-hmac-v1', 'utf8'),
      32,
    ),
  );
  return { encKey, recoveryMacKey };
}

export function encryptTotpSecret(secretBase32: string, encKey: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv);
  const ciphertext = Buffer.concat([cipher.update(secretBase32, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('base64url')}:${tag.toString('base64url')}:${ciphertext.toString('base64url')}`;
}

export function decryptTotpSecret(payload: string, encKey: Buffer): string {
  const parts = payload.split(':');
  if (parts.length !== 4 || parts[0] !== 'v1') {
    throw new Error('Unsupported encrypted TOTP secret format.');
  }
  const iv = Buffer.from(parts[1], 'base64url');
  const tag = Buffer.from(parts[2], 'base64url');
  const ciphertext = Buffer.from(parts[3], 'base64url');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
}

export function normalizeRecoveryCode(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function generateRecoveryCodes(count = 8): string[] {
  const codes: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let raw = '';
    const rand = crypto.randomBytes(8);
    for (let j = 0; j < 8; j += 1) {
      raw += RECOVERY_ALPHABET[rand[j] % RECOVERY_ALPHABET.length];
    }
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function hashRecoveryCode(code: string, recoveryMacKey: Buffer): string {
  const normalized = normalizeRecoveryCode(code);
  return crypto.createHmac('sha256', recoveryMacKey).update(normalized, 'utf8').digest('hex');
}

export function verifyAndConsumeRecoveryCode(
  rawCode: string,
  storedHashes: string[],
  recoveryMacKey: Buffer,
): { matched: true; remainingHashes: string[] } | { matched: false } {
  const normalized = normalizeRecoveryCode(rawCode);
  if (normalized.length < 8) {
    return { matched: false };
  }
  const candidateHash = hashRecoveryCode(normalized, recoveryMacKey);
  const candidateBuf = Buffer.from(candidateHash, 'hex');

  let matchedIdx = -1;
  for (let i = 0; i < storedHashes.length; i += 1) {
    const storedBuf = Buffer.from(storedHashes[i], 'hex');
    if (
      storedBuf.length === candidateBuf.length &&
      crypto.timingSafeEqual(storedBuf, candidateBuf)
    ) {
      matchedIdx = i;
      break;
    }
  }

  if (matchedIdx === -1) {
    return { matched: false };
  }

  const remainingHashes = storedHashes.filter((_, idx) => idx !== matchedIdx);
  return { matched: true, remainingHashes };
}

const MIN_PRODUCTION_MFA_KEY_LENGTH = 32;
const MIN_DEV_MFA_KEY_LENGTH = 16;

function isWeakOrPlaceholderMfaKey(key: string): boolean {
  const lower = key.toLowerCase();
  if (/^(.)\1+$/.test(key)) return true;
  return (
    lower.includes('changeme') ||
    lower.includes('replace-with') ||
    lower.includes('example') ||
    lower === 'development-only-secret'
  );
}

/**
 * Resolves the MFA encryption seed key.
 * - Production: requires a dedicated `MFA_ENCRYPTION_KEY` (>= 32 chars, distinct from `PORTAL_SESSION_SECRET`).
 * - Development/Test: validates `MFA_ENCRYPTION_KEY` if set (>= 16 chars), or falls back to `fallbackSecret`.
 */
export function resolveMfaEncryptionKey(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
  fallbackSecret?: string;
}): string {
  const env = options.env ?? process.env;
  const configured = env.MFA_ENCRYPTION_KEY?.trim() ?? '';

  if (options.isProduction) {
    if (!configured) {
      throw new Error(
        '[SECURITY] MFA_ENCRYPTION_KEY is required in production and must not fall back to PORTAL_SESSION_SECRET.',
      );
    }
    if (configured.length < MIN_PRODUCTION_MFA_KEY_LENGTH || isWeakOrPlaceholderMfaKey(configured)) {
      throw new Error(
        `[SECURITY] MFA_ENCRYPTION_KEY must be at least ${MIN_PRODUCTION_MFA_KEY_LENGTH} non-placeholder characters in production.`,
      );
    }
    const portalSecret = env.PORTAL_SESSION_SECRET?.trim();
    if (portalSecret && configured === portalSecret) {
      throw new Error(
        '[SECURITY] MFA_ENCRYPTION_KEY must be distinct from PORTAL_SESSION_SECRET in production.',
      );
    }
    return configured;
  }

  if (configured) {
    if (configured.length < MIN_DEV_MFA_KEY_LENGTH) {
      throw new Error(
        `[SECURITY] MFA_ENCRYPTION_KEY must be at least ${MIN_DEV_MFA_KEY_LENGTH} characters when set.`,
      );
    }
    return configured;
  }

  const fallback = options.fallbackSecret?.trim() ?? '';
  if (!fallback) {
    throw new Error('[SECURITY] MFA encryption fallback secret is unavailable.');
  }
  return fallback;
}

/**
 * Returns true when administrator MFA enrollment is required before accessing `/api/portal/admin/*`.
 * Defaults to `true` in production unless explicitly set to `'false'`; defaults to `false` in dev/test unless `'true'`.
 */
export function isAdminMfaEnrollmentRequired(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): boolean {
  const env = options.env ?? process.env;
  const raw = env.ADMIN_MFA_REQUIRED?.trim().toLowerCase();
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return options.isProduction;
}
