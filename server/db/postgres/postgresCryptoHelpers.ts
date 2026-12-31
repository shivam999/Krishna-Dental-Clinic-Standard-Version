import crypto from 'node:crypto';
import net from 'node:net';
import { PaymentValidationError } from '../errors/DatabaseErrors.ts';

export function getRetentionDays(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = Number(env.BOOKING_RETENTION_DAYS);
  if (Number.isFinite(raw) && raw >= 7 && raw <= 3650) {
    return Math.floor(raw);
  }
  return 90;
}

export function hashPasswordScrypt(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt:${salt}:${derived}`;
}

export function verifyScryptPasscodeHash(passcode: string, encoded: string): boolean {
  const parts = encoded.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, storedHex] = parts;
  if (!salt || !storedHex) return false;
  const derived = crypto.scryptSync(passcode, salt, 64);
  const stored = Buffer.from(storedHex, 'hex');
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

/**
 * Canonicalizes IPv4 (trimmed) and IPv6 addresses (RFC 5952 lowercase form via URL host parser)
 * so quota keys stay consistent across proxies without altering IPv4 strings.
 */
export function normalizeClientIp(rawIp: string): string {
  const trimmed = rawIp.trim();
  const ver = net.isIP(trimmed);
  if (ver === 6) {
    try {
      const url = new URL(`http://[${trimmed}]/`);
      return url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    } catch {
      return trimmed.toLowerCase();
    }
  }
  return trimmed;
}

function resolveIpHmacKey(
  env: Record<string, string | undefined> = process.env,
): Buffer | string | null {
  const explicit = env.IP_HASH_SECRET?.trim();
  if (explicit) return explicit;
  const deskSecret = env.DESK_SESSION_SECRET?.trim();
  if (deskSecret) {
    return Buffer.from(crypto.hkdfSync('sha256', deskSecret, 'kdc-ip-quota', 'v2', 32));
  }
  return null;
}

export interface IpHashSet {
  writeHash: string;
  readHashes: string[];
  lockSeed: string;
}

/**
 * Supports versioned HMAC IP hashing (`v2:<hmac>`) with non-breaking `v1` dual-read parity,
 * falling back to `v1` (`sha256('kdc-ip:' + ip)`) when no HMAC secret is configured.
 */
export function computeIpHashCandidates(
  rawIp: string,
  env: Record<string, string | undefined> = process.env,
): IpHashSet {
  const canonical = normalizeClientIp(rawIp);
  const v1 = crypto.createHash('sha256').update(`kdc-ip:${canonical}`).digest('hex');
  const key = resolveIpHmacKey(env);
  if (!key) {
    return {
      writeHash: v1,
      readHashes: [v1],
      lockSeed: v1,
    };
  }
  const v2 = `v2:${crypto.createHmac('sha256', key).update(canonical).digest('hex')}`;
  return {
    writeHash: v2,
    readHashes: [v2, v1],
    lockSeed: v2,
  };
}

/** Rejects raw card PANs (13-19 digits), CVV, or PIN labels so sensitive credentials are never stored. */
export function validateNoSensitivePaymentSecrets(value: string, fieldLabel: string): void {
  const digitsOnly = value.replace(/[\s-]/g, '');
  if (/^\d{13,19}$/.test(digitsOnly) || /(?:\d[\s-]?){13,19}/.test(value)) {
    throw new PaymentValidationError(
      `${fieldLabel} must not contain a card number. Store only a receipt/UTR reference ID.`,
      'SENSITIVE_DATA_BLOCKED',
    );
  }
  if (/\b(?:cvv|cvc|upi\s*pin|atm\s*pin|card\s*pin)\b/i.test(value)) {
    throw new PaymentValidationError(
      `${fieldLabel} must not contain CVV or PIN details.`,
      'SENSITIVE_DATA_BLOCKED',
    );
  }
}
