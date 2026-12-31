export const MAX_PATIENT_EMAIL_LENGTH = 254;
export const INVALID_PATIENT_EMAIL_MESSAGE = 'Please enter a valid email address.';

const EMAIL_CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const EMAIL_LOCAL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+$/;
const EMAIL_DOMAIN_LABEL_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_TLD_RE = /^(?:[A-Za-z]{2,}|xn--[A-Za-z0-9]{2,})$/;

export type OptionalEmailValidationResult =
  | { ok: true; value: string | undefined }
  | { ok: false; error: string };

/**
 * Validates and normalizes an optional patient email address.
 * - Omitted, null, empty, or whitespace-only inputs are valid and resolve to `undefined` (stored as NULL).
 * - Non-empty strings have leading/trailing whitespace trimmed before format validation.
 * - Rejects malformed addresses, internal whitespace, or control characters with an inline-friendly message.
 */
export function validateAndNormalizeOptionalEmail(raw: unknown): OptionalEmailValidationResult {
  if (raw === undefined || raw === null) {
    return { ok: true, value: undefined };
  }

  if (typeof raw !== 'string') {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: undefined };
  }

  if (EMAIL_CONTROL_CHAR_RE.test(trimmed)) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  if (trimmed.length > MAX_PATIENT_EMAIL_LENGTH || /\s/.test(trimmed)) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  const atIndex = trimmed.indexOf('@');
  if (atIndex <= 0 || trimmed.lastIndexOf('@') !== atIndex) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  const localPart = trimmed.slice(0, atIndex);
  const domainPart = trimmed.slice(atIndex + 1);

  if (
    localPart.length === 0 ||
    localPart.length > 64 ||
    localPart.startsWith('.') ||
    localPart.endsWith('.') ||
    localPart.includes('..') ||
    !EMAIL_LOCAL_RE.test(localPart)
  ) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  if (
    domainPart.length < 3 ||
    domainPart.length > 253 ||
    domainPart.startsWith('.') ||
    domainPart.endsWith('.') ||
    domainPart.includes('..')
  ) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  const labels = domainPart.split('.');
  if (labels.length < 2) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  for (const label of labels) {
    if (!EMAIL_DOMAIN_LABEL_RE.test(label)) {
      return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
    }
  }

  const tld = labels[labels.length - 1];
  if (!EMAIL_TLD_RE.test(tld)) {
    return { ok: false, error: INVALID_PATIENT_EMAIL_MESSAGE };
  }

  return { ok: true, value: trimmed };
}
