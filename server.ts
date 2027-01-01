import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  buildAppointmentPdfDoc,
  CLINIC_PDF_META,
  formatAppointmentDisplayDate,
  getAppointmentPdfFilename,
  type AppointmentSlipPayload,
} from './src/utils/appointmentPdfDoc.ts';
import {
  getSessionGroupsForDate,
  isDateSunday,
  parseSlotStartMinutes,
} from './src/utils/bookingSchedule.ts';
import { validateAndNormalizeOptionalEmail } from './src/utils/emailValidation.ts';
import {
  buildConfiguredPortalAccountSeeds,
  defaultPortalPermissionsForRole,
  DuplicatePaymentError,
  getRetentionDays,
  initializeDatabaseRuntime,
  isPortalRoleEnvConfigured,
  PaymentValidationError,
  SlotConflictError,
  UniqueConstraintError,
  verifyScryptPasscodeHash,
  type AppointmentStatus,
  type AppointmentAuditInput,
  type ClinicalRecord,
  type DatabaseRuntime,
  type PaymentFilterOptions,
  type PaymentMode,
  type PaymentStatus,
  type PortalAccountPublic,
  type PortalRole,
  type StoredAppointment,
} from './server/db/index.ts';
import {
  buildPatientAppointmentEmail,
  resolveEmailFromAddress,
  sendResendEmail,
  validateProductionEmailConfig,
} from './server/emailNotifications.ts';
import { isTransientRetryableDbError } from './server/db/errors/DatabaseErrors.ts';
import {
  buildOtpAuthUri,
  decryptTotpSecret,
  deriveMfaKeyMaterial,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecretBase32,
  hashRecoveryCode,
  isAdminMfaEnrollmentRequired,
  resolveMfaEncryptionKey,
  verifyAndConsumeRecoveryCode,
  verifyTotpCode,
} from './server/totpMfa.ts';
import {
  createCentralizedErrorHandler,
  formatSanitizedStartupError,
} from './server/securityLogging.ts';
import { initSentryMonitoring } from './server/sentryMonitoring.ts';
import {
  createRateLimiterFromEnv,
  RateLimiterServiceUnavailableError,
  type CreatedRateLimiterRuntime,
} from './server/rateLimiter.ts';
import {
  assertBuiltHtmlMatchesRuntimeUrl,
  validatePublicAppUrl,
} from './server/publicAppUrl.ts';
import {
  executeGracefulShutdown,
  resolveShutdownBudget,
} from './server/shutdownCoordinator.ts';
import {
  isRetentionEnabledFromEnv,
  RedisRetentionLeaseCoordinator,
  RetentionScheduler,
} from './server/retentionScheduler.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const PORT = Number(process.env.PORT) || 3000;

function resolveBindHost(raw: string | undefined): string {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return '127.0.0.1';
  }

  // Accept valid IPv4/IPv6 literals (including 0.0.0.0 only when explicitly requested) or valid hostnames
  if (isIP(trimmed) !== 0) {
    return trimmed;
  }

  if (/^[a-zA-Z0-9]([a-zA-Z0-9.-]{0,251}[a-zA-Z0-9])?$/.test(trimmed)) {
    return trimmed;
  }

  throw new Error(
    `[CONFIG] Invalid HOST value "${trimmed}". Leave HOST unset to bind to 127.0.0.1, or pass a valid IP address or hostname (pass HOST=0.0.0.0 only when LAN/network binding is intended).`,
  );
}

const HOST = resolveBindHost(process.env.HOST);



function loadSigningSecret(envName: 'DESK_SESSION_SECRET' | 'PDF_SIGNING_SECRET'): string {
  const configured = process.env[envName]?.trim();

  if (configured) {
    if (IS_PRODUCTION && configured.length < 32) {
      throw new Error(
        `[SECURITY] ${envName} must be at least 32 characters in production.`,
      );
    }
    return configured;
  }

  if (IS_PRODUCTION) {
    throw new Error(
      `[SECURITY] Required production environment variable ${envName} is missing.`,
    );
  }

  return crypto.randomBytes(32).toString('hex');
}

const TRUSTED_PROXY_KEYWORDS = new Set(['loopback', 'linklocal', 'uniquelocal']);

function parseTrustProxyConfig(raw: string | undefined): false | string[] {
  const trimmed = raw?.trim() ?? '';
  if (!trimmed || trimmed.toLowerCase() === 'false') {
    return false;
  }

  const entries = trimmed
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);

  if (entries.length === 0) {
    return false;
  }

  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (TRUSTED_PROXY_KEYWORDS.has(lower)) {
      continue;
    }

    if (isIP(entry) !== 0) {
      continue;
    }

    const slashIdx = entry.indexOf('/');
    if (slashIdx > 0 && slashIdx === entry.lastIndexOf('/')) {
      const ipPart = entry.slice(0, slashIdx);
      const maskPart = entry.slice(slashIdx + 1);
      const ipVersion = isIP(ipPart);
      if (ipVersion !== 0 && /^\d{1,3}$/.test(maskPart)) {
        const prefix = Number(maskPart);
        const maxPrefix = ipVersion === 4 ? 32 : 128;
        if (Number.isInteger(prefix) && prefix >= 0 && prefix <= maxPrefix) {
          continue;
        }
      }
    }

    throw new Error(
      `[SECURITY] Invalid TRUST_PROXY entry "${entry}". Leave TRUST_PROXY unset or set "false" when direct; when a verified proxy topology is confirmed, configure only loopback/linklocal/uniquelocal or explicit IP/CIDR literals ("true" and arbitrary hop counts are rejected).`,
    );
  }

  return entries;
}

const TRUST_PROXY_SETTING = parseTrustProxyConfig(process.env.TRUST_PROXY);
const AUTHORITATIVE_PUBLIC_APP_URL = validatePublicAppUrl(process.env.PUBLIC_APP_URL, {
  isProduction: IS_PRODUCTION,
  requireInProduction: IS_PRODUCTION,
  context: 'runtime',
});

const PDF_SIGNING_SECRET = loadSigningSecret('PDF_SIGNING_SECRET');
const DESK_SESSION_SECRET = loadSigningSecret('DESK_SESSION_SECRET');
const PORTAL_SESSION_SECRET = (() => {
  const configured = process.env.PORTAL_SESSION_SECRET?.trim();
  if (configured) {
    if (IS_PRODUCTION && configured.length < 32) {
      throw new Error('[SECURITY] PORTAL_SESSION_SECRET must be at least 32 characters in production.');
    }
    return configured;
  }
  return crypto
    .createHmac('sha256', DESK_SESSION_SECRET)
    .update('krishna-dental-portal-signing-key-v1')
    .digest('hex');
})();
const SLIP_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const DESK_TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PORTAL_TOKEN_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
const RATE_LIMIT_MAX_REQUESTS = 20;
const MAX_ACTIVE_BOOKINGS_PER_PHONE = 2;
const MAX_DAILY_BOOKINGS_PER_IP = 3;
const DESK_AUTH_WINDOW_MS = 15 * 60 * 1000; // 15 minutes
const DESK_AUTH_MAX_ATTEMPTS = 12;

const DEFAULT_CLINIC_WHATSAPP_DIGITS = '919948604141';
const CLINIC_PHONE_CONTACT = `${CLINIC_PDF_META.phoneDisplay} / ${CLINIC_PDF_META.alternatePhoneDisplay}`;

function getClinicWhatsAppDigits(): string {
  const raw = (process.env.CLINIC_WHATSAPP_NUMBER || DEFAULT_CLINIC_WHATSAPP_DIGITS).replace(
    /\D/g,
    '',
  );
  if (raw.length === 10) return `91${raw}`;
  if (raw.length >= 11 && raw.length <= 15) return raw;
  return DEFAULT_CLINIC_WHATSAPP_DIGITS;
}

function getIstClock(date = new Date()): { todayIso: string; maxDateIso: string; minutesNow: number } {
  // India Standard Time is UTC+05:30 year-round (no DST)
  const ist = new Date(date.getTime() + 330 * 60 * 1000);
  const year = ist.getUTCFullYear();
  const month = ist.getUTCMonth();
  const day = ist.getUTCDate();
  const todayIso = `${year}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

  const targetMonthIndex = month + 1;
  const maxYear = year + Math.floor(targetMonthIndex / 12);
  const maxMonth = targetMonthIndex % 12;
  const lastDayOfTargetMonth = new Date(Date.UTC(maxYear, maxMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(day, lastDayOfTargetMonth);
  const maxDateIso = `${maxYear}-${String(maxMonth + 1).padStart(2, '0')}-${String(
    clampedDay,
  ).padStart(2, '0')}`;

  const minutesNow = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return { todayIso, maxDateIso, minutesNow };
}

function cleanText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function isValidIsoDate(iso: string): boolean {
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2024 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

interface ValidatedBookingInput extends AppointmentSlipPayload {
  patientEmail?: string;
}

function validateBookingInput(
  raw: unknown,
): { ok: true; data: ValidatedBookingInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid appointment payload.' };
  }

  const body = raw as Record<string, unknown>;
  const rawId = cleanText(body.id, 40).replace(/[^A-Za-z0-9_-]/g, '');
  const id = rawId || `kdc-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

  const patientName = cleanText(body.patientName, 100);
  if (patientName.length < 2) {
    return { ok: false, error: 'Patient name is required.' };
  }

  const rawPhone = typeof body.patientPhone === 'string' ? body.patientPhone.replace(/\D/g, '') : '';
  const patientPhone =
    rawPhone.length === 12 && rawPhone.startsWith('91') ? rawPhone.slice(2) : rawPhone;
  if (!/^[6-9]\d{9}$/.test(patientPhone)) {
    return { ok: false, error: 'A valid 10-digit Indian mobile number is required.' };
  }

  const visitReason = cleanText(body.visitReason, 160);
  if (visitReason.length < 2) {
    return { ok: false, error: 'Treatment or visit reason is required.' };
  }

  const visitDate = cleanText(body.visitDate, 16);
  if (!isValidIsoDate(visitDate)) {
    return { ok: false, error: 'A valid appointment date (YYYY-MM-DD) is required.' };
  }

  const timeSlot = cleanText(body.timeSlot, 60);
  if (timeSlot.length < 3) {
    return { ok: false, error: 'Appointment time slot is required.' };
  }

  const rawAge = cleanText(body.patientAge, 6).replace(/\D/g, '');
  const ageNum = rawAge ? Number(rawAge) : NaN;
  const patientAge =
    Number.isInteger(ageNum) && ageNum >= 1 && ageNum <= 120 ? String(ageNum) : undefined;

  const rawEmailInput = body.patientEmail !== undefined ? body.patientEmail : body.email;
  const emailValidation = validateAndNormalizeOptionalEmail(rawEmailInput);
  if (!emailValidation.ok) {
    return { ok: false, error: emailValidation.error };
  }

  const patientGender = cleanText(body.patientGender, 40) || undefined;
  const patientCity = cleanText(body.patientCity, 80) || undefined;
  const patientState = cleanText(body.patientState, 80) || undefined;
  const notes = cleanText(body.notes, 400);

  return {
    ok: true,
    data: {
      id,
      patientName,
      patientAge,
      patientGender,
      patientPhone,
      ...(emailValidation.value ? { patientEmail: emailValidation.value } : {}),
      patientCity,
      patientState,
      visitReason,
      visitDate,
      timeSlot,
      notes,
    },
  };
}

function validateClinicScheduleSlot(
  visitDate: string,
  timeSlot: string,
): { ok: true; startMinutes: number; canonicalRangeLabel: string } | { ok: false; error: string } {
  const { todayIso, maxDateIso, minutesNow } = getIstClock();

  if (visitDate < todayIso) {
    return { ok: false, error: 'Please choose today or an upcoming date.' };
  }

  if (visitDate > maxDateIso) {
    return {
      ok: false,
      error: `Appointments can only be booked up to 1 month in advance (through ${formatAppointmentDisplayDate(
        maxDateIso,
      )}).`,
    };
  }

  const startMinutes = parseSlotStartMinutes(timeSlot);
  if (startMinutes === null) {
    return { ok: false, error: 'Please select a valid 30-minute clinic slot.' };
  }

  const isSunday = isDateSunday(visitDate);
  const validSlots = getSessionGroupsForDate(isSunday).flatMap((group) => group.slots);
  const matched = validSlots.find((slot) => slot.startMinutes === startMinutes);

  if (!matched) {
    return {
      ok: false,
      error: isSunday
        ? 'That time is outside Sunday clinic hours (10:30 AM – 1:00 PM & 2:00 PM – 3:00 PM).'
        : 'That time is outside clinic hours or falls during the 1:00 PM – 2:00 PM lunch break.',
    };
  }

  if (visitDate === todayIso && matched.startMinutes <= minutesNow) {
    return {
      ok: false,
      error: 'That session time has already passed today. Please choose an upcoming slot.',
    };
  }

  return {
    ok: true,
    startMinutes: matched.startMinutes,
    canonicalRangeLabel: matched.rangeLabel,
  };
}

interface SignedSlipEnvelope {
  v: 1;
  exp: number;
  data: AppointmentSlipPayload;
}

const CLINIC_LOGO_PATH = path.resolve(__dirname, 'public/assets/clinic-logo-light.jpg');

const CLINIC_LOGO_DATA_URL: string | null = (() => {
  try {
    if (!fs.existsSync(CLINIC_LOGO_PATH)) return null;
    const base64 = fs.readFileSync(CLINIC_LOGO_PATH).toString('base64');
    return `data:image/jpeg;base64,${base64}`;
  } catch {
    return null;
  }
})();

async function sendAppointmentSlipPdf(
  res: Response,
  booking: AppointmentSlipPayload,
  cancelUrl?: string | null,
): Promise<void> {
  const doc = await buildAppointmentPdfDoc(booking, CLINIC_LOGO_DATA_URL, cancelUrl);
  const pdfBuffer = Buffer.from(doc.output('arraybuffer'));
  const filename = getAppointmentPdfFilename(booking.visitDate);

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.status(200).send(pdfBuffer);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSecurityCspHeader(): string {
  const scriptSrc = IS_PRODUCTION
    ? "'self' https://maps.googleapis.com https://maps.gstatic.com"
    : "'self' 'unsafe-inline' https://maps.googleapis.com https://maps.gstatic.com";

  const frameAncestors = IS_PRODUCTION
    ? "frame-ancestors 'none'"
    : "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.usercontent.goog";

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    frameAncestors,
    "form-action 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://maps.googleapis.com https://maps.gstatic.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https://maps.googleapis.com https://maps.gstatic.com https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com",
    `connect-src 'self' blob: https://maps.googleapis.com https://maps.gstatic.com https://*.googleapis.com https://*.gstatic.com${
      IS_PRODUCTION ? '' : ' ws://127.0.0.1:* ws://localhost:*'
    }`,
    "frame-src 'self' https://www.google.com https://maps.google.com",
    "worker-src 'self' blob:",
  ].join('; ');
}

function applySecurityHeaders(_req: Request, res: Response, next: NextFunction): void {
  res.setHeader('Content-Security-Policy', buildSecurityCspHeader());
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (IS_PRODUCTION) {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

function getVerifiedLocalDevHost(rawHostHeader: string | undefined): string | null {
  const raw = rawHostHeader?.trim();
  if (!raw || raw.includes(',')) return null;

  // Accept only localhost, 127.0.0.1, [::1], or 0.0.0.0 with optional valid port in development
  let hostPart = raw;
  let portPart = '';
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return null;
    hostPart = raw.slice(0, closeIdx + 1);
    const rest = raw.slice(closeIdx + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    portPart = rest;
  } else {
    const match = raw.match(/^([^:/\s?#]+)(:\d{1,5})?$/);
    if (!match) return null;
    hostPart = match[1];
    portPart = match[2] ?? '';
  }

  if (portPart) {
    const portNum = Number(portPart.slice(1));
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return null;
    }
  }

  const lowerHost = hostPart.toLowerCase();
  const isLocalName =
    lowerHost === 'localhost' ||
    lowerHost === '127.0.0.1' ||
    lowerHost === '[::1]' ||
    lowerHost === '0.0.0.0';
  return isLocalName ? `${hostPart}${portPart}` : null;
}

function getClientIp(req: Request): string {
  const raw = (req.ip || req.socket?.remoteAddress || '').trim();
  if (!raw) return 'unknown';
  if (raw.toLowerCase().startsWith('::ffff:')) {
    const candidateV4 = raw.slice(7);
    if (isIP(candidateV4) === 4) {
      return candidateV4;
    }
  }
  return raw;
}

function isLoopbackHostOrIp(value: string | undefined): boolean {
  const normalized = (value ?? '').trim().toLowerCase().replace(/^::ffff:/, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === '::1' ||
    normalized === '[::1]' ||
    normalized === 'localhost'
  );
}

const HASHED_ASSET_FILENAME_RE = /-[A-Za-z0-9_-]{8,}\.(?:js|css|webp|jpe?g|png|svg|woff2?)$/i;

function isSameOriginPost(req: Request): boolean {
  const fetchSite = req.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return false;
  }

  let requestUrl: URL;
  const originHeader = req.get('origin')?.trim();
  if (originHeader) {
    try {
      requestUrl = new URL(originHeader);
    } catch {
      return false;
    }
  } else {
    const refererHeader = req.get('referer')?.trim();
    if (!refererHeader) return false;
    try {
      requestUrl = new URL(refererHeader);
    } catch {
      return false;
    }
  }

  const requestOrigin = requestUrl.origin;

  if (AUTHORITATIVE_PUBLIC_APP_URL) {
    if (requestOrigin === AUTHORITATIVE_PUBLIC_APP_URL) {
      return true;
    }

    // Permit direct loopback requests (e.g. local production verification) only when
    // proxy trust is disabled and the kernel socket peer is genuinely loopback.
    const directLoopbackOnly =
      TRUST_PROXY_SETTING === false &&
      isLoopbackHostOrIp(HOST) &&
      isLoopbackHostOrIp(req.socket?.remoteAddress);
    if (directLoopbackOnly) {
      const verifiedLocalHost = getVerifiedLocalDevHost(req.get('host'));
      if (
        verifiedLocalHost &&
        requestUrl.protocol === 'http:' &&
        requestUrl.host.toLowerCase() === verifiedLocalHost.toLowerCase()
      ) {
        return true;
      }
    }

    return false;
  }

  if (IS_PRODUCTION) {
    return false;
  }

  const expected = resolvePublicBaseUrl(req);
  if (requestOrigin === expected) {
    return true;
  }

  const verifiedLocalHost = getVerifiedLocalDevHost(req.get('host'));
  if (verifiedLocalHost) {
    return requestUrl.host.toLowerCase() === verifiedLocalHost.toLowerCase();
  }

  return false;
}

function hasCrossOriginCookieCsrfRisk(
  req: Request,
  authSource: 'bearer' | 'cookie' | undefined,
): boolean {
  if (authSource !== 'cookie') {
    return false;
  }
  const fetchSite = req.get('sec-fetch-site')?.trim().toLowerCase();
  if (fetchSite === 'cross-site') {
    return true;
  }
  if (req.get('origin') || req.get('referer')) {
    return !isSameOriginPost(req);
  }
  return fetchSite !== 'same-origin';
}

function renderAppointmentSlipHtml(
  appointment: StoredAppointment,
  options: {
    confirmCancelMode?: boolean;
    justCancelled?: boolean;
    confirmationUnavailable?: boolean;
  } = {},
): string {
  const formattedDate = formatAppointmentDisplayDate(appointment.visitDate);
  const safeCode = encodeURIComponent(appointment.slipCode);
  const pdfHref = `/slip/${safeCode}/pdf`;
  const slipHref = `/slip/${safeCode}`;
  const cancelHref = `/slip/${safeCode}/cancel`;

  const statusLabel =
    appointment.status === 'cancelled'
      ? 'Cancelled — Slot Freed'
      : appointment.status === 'completed'
        ? 'Completed'
        : 'Confirmed';

  const statusBg =
    appointment.status === 'cancelled'
      ? '#fde8e8'
      : appointment.status === 'completed'
        ? '#e7eceb'
        : '#dcece7';
  const statusFg =
    appointment.status === 'cancelled'
      ? '#9b1c1c'
      : appointment.status === 'completed'
        ? '#2d3748'
        : '#075e63';

  const ageGender = [
    appointment.patientAge ? `${appointment.patientAge} yrs` : '',
    appointment.patientGender || '',
  ]
    .filter(Boolean)
    .join(' / ');
  const location = [appointment.patientCity, appointment.patientState].filter(Boolean).join(', ');

  const bannerHtml = options.justCancelled
    ? `<div class="banner banner-cancelled" role="status"><strong>Appointment cancelled.</strong> Your 30-minute slot (${escapeHtml(formattedDate)} · ${escapeHtml(appointment.timeSlot)}) has been released for other patients.${options.confirmationUnavailable ? `<p>We couldn’t send a WhatsApp confirmation. If you need help, call ${escapeHtml(CLINIC_PHONE_CONTACT)}.</p>` : ''}</div>`
    : options.confirmCancelMode && appointment.status === 'confirmed'
      ? `<div class="banner banner-warn" role="alert"><strong>Cancel this appointment?</strong> Confirm below to cancel your booking and immediately free this 30-minute clinic slot.</div>`
      : '';

  const actionHtml =
    appointment.status === 'confirmed'
      ? options.confirmCancelMode
        ? `<form method="POST" action="${cancelHref}" class="actions">
             <button type="submit" class="btn btn-danger">Confirm Cancellation &amp; Free Slot</button>
             <a href="${slipHref}" class="btn btn-secondary">Keep Appointment</a>
           </form>`
        : `<div class="actions">
             <a href="${pdfHref}" class="btn btn-primary">Download PDF Slip</a>
             <a href="${cancelHref}" class="btn btn-danger-outline">Cancel Appointment &amp; Free Slot</a>
           </div>`
      : `<div class="actions">
           <a href="${pdfHref}" class="btn btn-primary">Download PDF Slip</a>
           <a href="/#booking" class="btn btn-secondary">Book Another Appointment</a>
         </div>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Appointment Slip · ${escapeHtml(CLINIC_PDF_META.clinicName)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f7f8f5; color: #1b1b22; line-height: 1.5; }
    .header { background: #075e63; color: #ffffff; padding: 24px 16px; }
    .wrap { max-width: 680px; margin: 0 auto; }
    .clinic-name { margin: 0; font-size: 22px; font-weight: 700; letter-spacing: 0.02em; }
    .clinic-sub { margin: 4px 0 0; font-size: 14px; color: rgba(255,255,255,0.9); }
    .main { padding: 24px 16px 40px; }
    .card { background: #ffffff; border: 1px solid #c8d7d1; border-radius: 14px; padding: 24px; }
    .top-row { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 12px; border-bottom: 1px solid #e2eae7; padding-bottom: 16px; margin-bottom: 18px; }
    .title { margin: 0; font-size: 20px; font-weight: 700; }
    .ref { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: #4a4455; margin-top: 2px; }
    .badge { display: inline-block; padding: 4px 12px; border-radius: 999px; font-size: 13px; font-weight: 600; background: ${statusBg}; color: ${statusFg}; }
    .banner { border-radius: 10px; padding: 12px 14px; margin-bottom: 18px; font-size: 14px; }
    .banner-cancelled { background: #fde8e8; border: 1px solid #f5b5b5; color: #7f1d1d; }
    .banner-warn { background: #fff7ed; border: 1px solid #fdba74; color: #7c2d12; }
    dl { display: grid; grid-template-columns: 220px 1fr; gap: 10px 16px; margin: 0; }
    dt { font-size: 13px; font-weight: 600; color: #4a4455; }
    dd { margin: 0; font-size: 15px; color: #1b1b22; word-break: break-word; }
    .clinic-box { margin-top: 20px; background: #dcece7; border-radius: 10px; padding: 14px 16px; font-size: 14px; }
    .clinic-box strong { color: #075e63; display: block; margin-bottom: 4px; }
    .actions { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 22px; }
    .btn { display: inline-flex; align-items: center; justify-content: center; min-height: 44px; padding: 10px 18px; border-radius: 999px; font-size: 14px; font-weight: 600; text-decoration: none; border: 1px solid transparent; cursor: pointer; }
    .btn-primary { background: #075e63; color: #ffffff; }
    .btn-primary:hover { background: #054a4e; }
    .btn-secondary { background: #ffffff; color: #1b1b22; border-color: #c8d7d1; }
    .btn-secondary:hover { border-color: #075e63; color: #075e63; }
    .btn-danger { background: #b91c1c; color: #ffffff; }
    .btn-danger:hover { background: #991b1b; }
    .btn-danger-outline { background: #ffffff; color: #b91c1c; border-color: #e5a3a3; }
    .btn-danger-outline:hover { background: #fde8e8; }
    .footer-note { margin-top: 18px; font-size: 13px; color: #4a4455; }
    @media (max-width: 560px) { dl { grid-template-columns: 1fr; gap: 4px; } dt { margin-top: 8px; } }
  </style>
</head>
<body>
  <header class="header">
    <div class="wrap">
      <h1 class="clinic-name">${escapeHtml(CLINIC_PDF_META.clinicName)}</h1>
      <p class="clinic-sub">${escapeHtml(CLINIC_PDF_META.doctorFull)} · ${escapeHtml(CLINIC_PDF_META.locationRegion)}</p>
    </div>
  </header>
  <main class="main">
    <div class="wrap">
      <section class="card">
        <div class="top-row">
          <div>
            <h2 class="title">Appointment Confirmation Slip</h2>
            <div class="ref">Ref: ${escapeHtml(appointment.id.toUpperCase())}</div>
          </div>
          <span class="badge">${escapeHtml(statusLabel)}</span>
        </div>
        ${bannerHtml}
        <dl>
          <dt>Patient Name</dt>
          <dd>${escapeHtml(appointment.patientName)}</dd>
          ${ageGender ? `<dt>Age / Gender</dt><dd>${escapeHtml(ageGender)}</dd>` : ''}
          <dt>Mobile Number</dt>
          <dd>+91 ${escapeHtml(appointment.patientPhone)}</dd>
          ${location ? `<dt>Village / Town / City</dt><dd>${escapeHtml(location)}</dd>` : ''}
          <dt>Treatment / Reason</dt>
          <dd>${escapeHtml(appointment.visitReason)}</dd>
          <dt>Appointment Date</dt>
          <dd>${escapeHtml(formattedDate)}</dd>
          <dt>Clinic-assigned appointment time</dt>
          <dd>${escapeHtml(appointment.timeSlot)}</dd>
          ${appointment.notes ? `<dt>Symptoms / Notes</dt><dd>${escapeHtml(appointment.notes)}</dd>` : ''}
        </dl>
        <div class="clinic-box">
          <strong>Clinic Location &amp; Contact</strong>
          <div>${escapeHtml(CLINIC_PDF_META.address)}</div>
          <div>Phone: ${escapeHtml(CLINIC_PHONE_CONTACT)} · Mon–Sat: ${escapeHtml(CLINIC_PDF_META.hoursWeekday)} · Sun: ${escapeHtml(CLINIC_PDF_META.hoursSunday)}</div>
        </div>
        ${actionHtml}
        <p class="footer-note">Please arrive 10 minutes before your clinic-assigned appointment time. Need help rescheduling? Call ${escapeHtml(CLINIC_PHONE_CONTACT)}.</p>
      </section>
    </div>
  </main>
</body>
</html>`;
}

function verifySignedSlipToken(token: unknown): AppointmentSlipPayload | null {
  if (typeof token !== 'string' || token.length < 16 || token.length > 4096) {
    return null;
  }

  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [payloadB64, providedSig] = parts;
  if (!payloadB64 || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', PDF_SIGNING_SECRET)
    .update(payloadB64)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return null;
  if (!crypto.timingSafeEqual(providedBuf, expectedBuf)) return null;

  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, 'base64url').toString('utf8'),
    ) as Partial<SignedSlipEnvelope>;

    if (parsed.v !== 1 || typeof parsed.exp !== 'number' || Date.now() > parsed.exp) {
      return null;
    }

    const validated = validateBookingInput(parsed.data);
    if (!validated.ok) return null;
    const { patientEmail: _omittedEmail, ...slipPayload } = validated.data;
    return slipPayload;
  } catch {
    return null;
  }
}

function resolvePublicBaseUrl(req: Request): string {
  if (AUTHORITATIVE_PUBLIC_APP_URL) {
    return AUTHORITATIVE_PUBLIC_APP_URL;
  }

  if (IS_PRODUCTION) {
    throw new Error('[SECURITY] PUBLIC_APP_URL is required in production.');
  }

  // Development fallback (non-production only): never derive external domains from Host/forwarded headers
  const directLocalHost = getVerifiedLocalDevHost(req.get('host'));
  if (directLocalHost) {
    const proto = req.protocol === 'https' ? 'https' : 'http';
    return `${proto}://${directLocalHost}`;
  }

  return `http://localhost:${PORT}`;
}

function buildClinicAlertMessage(
  booking: AppointmentSlipPayload,
  pdfDownloadUrl: string,
  slipPageUrl: string,
): string {
  const formattedDate = formatAppointmentDisplayDate(booking.visitDate);
  const demographics = [
    booking.patientAge ? `${booking.patientAge} yrs` : '',
    booking.patientGender || '',
  ]
    .filter(Boolean)
    .join(', ');
  const location = [booking.patientCity, booking.patientState].filter(Boolean).join(', ');

  return [
    `New Online Appointment — ${CLINIC_PDF_META.clinicName}`,
    '',
    `• Reference: ${booking.id.toUpperCase()}`,
    `• Patient: ${booking.patientName}${demographics ? ` (${demographics})` : ''}`,
    `• Phone: +91 ${booking.patientPhone}`,
    ...(location ? [`• Location: ${location}`] : []),
    `• Treatment: ${booking.visitReason}`,
    `• Date: ${formattedDate}`,
    `• Clinic-assigned appointment time: ${booking.timeSlot}`,
    ...(booking.notes ? [`• Notes: ${booking.notes}`] : []),
    '',
    `Appointment Slip & Cancel Page: ${slipPageUrl}`,
    `Appointment Slip PDF: ${pdfDownloadUrl}`,
  ].join('\n');
}

function buildWhatsAppBodyWithoutUrl(booking: AppointmentSlipPayload): string {
  const formattedDate = formatAppointmentDisplayDate(booking.visitDate);
  return [
    `Your appointment at ${CLINIC_PDF_META.clinicName} is confirmed.`,
    '',
    `• Reference: ${booking.id.toUpperCase()}`,
    `• Date: ${formattedDate}`,
    `• Clinic-assigned appointment time: ${booking.timeSlot}`,
    '',
    'Use the button to view your slip or cancel the appointment. For help, call the clinic.',
  ].join('\n');
}

function buildWhatsAppConfirmationMessage(
  booking: AppointmentSlipPayload,
  slipPageUrl: string,
): string {
  const formattedDate = formatAppointmentDisplayDate(booking.visitDate);
  return [
    `Your appointment at ${CLINIC_PDF_META.clinicName} is confirmed.`,
    '',
    `• Reference: ${booking.id.toUpperCase()}`,
    `• Date: ${formattedDate}`,
    `• Clinic-assigned appointment time: ${booking.timeSlot}`,
    '',
    `View your slip or cancel: ${slipPageUrl}`,
    `Phone: ${CLINIC_PDF_META.phoneDisplay} / ${CLINIC_PDF_META.alternatePhoneDisplay}`,
    '',
    'Please arrive 10 minutes before your clinic-assigned appointment time.',
  ].join('\n');
}

async function sendWhatsAppToRecipient(options: {
  recipientDigits: string;
  bodyText: string;
  interactiveBodyText?: string;
  ctaUrl?: string;
  ctaLabel?: string;
}): Promise<{ sent: boolean; provider: 'meta' | 'twilio' | 'manual' }> {
  const metaPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim().replace(/[^0-9]/g, '');
  const metaAccessToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();

  if (metaPhoneNumberId && metaAccessToken) {
    const apiVersion = (process.env.WHATSAPP_API_VERSION || 'v27.0')
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '');
    const endpoint = `https://graph.facebook.com/${apiVersion}/${metaPhoneNumberId}/messages`;

    try {
      if (options.interactiveBodyText && options.ctaUrl && options.ctaLabel) {
        const interactiveRes = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${metaAccessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: options.recipientDigits,
            type: 'interactive',
            interactive: {
              type: 'cta_url',
              body: { text: options.interactiveBodyText },
              footer: {
                text: `${CLINIC_PDF_META.clinicName} · ${CLINIC_PDF_META.locationRegion}`,
              },
              action: {
                name: 'cta_url',
                parameters: {
                  display_text: options.ctaLabel,
                  url: options.ctaUrl,
                },
              },
            },
          }),
          signal: AbortSignal.timeout(10000),
        });

        if (interactiveRes.ok) {
          return { sent: true, provider: 'meta' };
        }
      }

      const textRes = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${metaAccessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: options.recipientDigits,
          type: 'text',
          text: {
            preview_url: false,
            body: options.bodyText,
          },
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (textRes.ok) {
        return { sent: true, provider: 'meta' };
      }
      console.error('WhatsApp Cloud API delivery failed with status:', textRes.status);
    } catch (err) {
      console.error(
        'WhatsApp Cloud API request error:',
        err instanceof Error ? err.message : 'unknown',
      );
    }
  }

  const twilioSid = process.env.TWILIO_ACCOUNT_SID?.trim().replace(/[^A-Za-z0-9]/g, '');
  const twilioToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const twilioFromRaw = process.env.TWILIO_WHATSAPP_FROM?.trim();

  if (twilioSid && twilioToken && twilioFromRaw) {
    const twilioFrom = twilioFromRaw.startsWith('whatsapp:')
      ? twilioFromRaw
      : `whatsapp:${twilioFromRaw}`;
    const authHeader = Buffer.from(`${twilioSid}:${twilioToken}`, 'utf8').toString('base64');
    const formBody = new URLSearchParams({
      From: twilioFrom,
      To: `whatsapp:+${options.recipientDigits}`,
      Body: options.bodyText,
    });

    try {
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: `Basic ${authHeader}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: formBody.toString(),
          signal: AbortSignal.timeout(10000),
        },
      );

      if (response.ok) {
        return { sent: true, provider: 'twilio' };
      }
      console.error('Twilio WhatsApp delivery failed with status:', response.status);
    } catch (err) {
      console.error(
        'Twilio WhatsApp request error:',
        err instanceof Error ? err.message : 'unknown',
      );
    }
  }

  return { sent: false, provider: 'manual' };
}

const sentEmailDedupRegistry = new Set<string>();

async function sendClinicEmailAlert(
  booking: AppointmentSlipPayload,
  clinicTextMessage: string,
): Promise<boolean> {
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  const clinicEmail = process.env.CLINIC_NOTIFY_EMAIL?.trim();
  const fromEmail = resolveEmailFromAddress({ isProduction: IS_PRODUCTION, env: process.env });

  if (!resendApiKey || !clinicEmail || !fromEmail) return false;

  const result = await sendResendEmail(
    {
      apiKey: resendApiKey,
      from: fromEmail,
      to: clinicEmail,
      subject: `New Appointment: ${booking.patientName} — ${formatAppointmentDisplayDate(
        booking.visitDate,
      )} (${booking.timeSlot})`,
      text: clinicTextMessage,
      idempotencyKey: `kdc-clinic-alert-${booking.id}`,
    },
    fetch,
    { dedupRegistry: sentEmailDedupRegistry },
  );

  if (!result.sent) {
    console.error(
      `Clinic email alert failed (reason=${result.reason}${result.status ? `, status=${result.status}` : ''})`,
    );
    return false;
  }
  return true;
}

async function sendClinicContactEmailAlert(options: {
  referenceId: string;
  name: string;
  phone: string;
  email?: string;
  subject: string;
  message: string;
}): Promise<boolean> {
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  const clinicEmail = process.env.CLINIC_NOTIFY_EMAIL?.trim();
  const fromEmail = resolveEmailFromAddress({ isProduction: IS_PRODUCTION, env: process.env });

  if (!resendApiKey || !clinicEmail || !fromEmail) return false;

  const textBody = [
    `Reference: ${options.referenceId}`,
    `From: ${options.name}`,
    `Mobile: ${options.phone}`,
    ...(options.email ? [`Email: ${options.email}`] : []),
    `Subject: ${options.subject}`,
    '',
    options.message,
  ].join('\n');

  const result = await sendResendEmail(
    {
      apiKey: resendApiKey,
      from: fromEmail,
      to: clinicEmail,
      subject: `[Contact Inquiry ${options.referenceId}] ${options.subject}`,
      text: textBody,
      idempotencyKey: `kdc-contact-${options.referenceId}`,
    },
    fetch,
    { dedupRegistry: sentEmailDedupRegistry },
  );

  if (!result.sent) {
    console.error(
      `Clinic contact email alert failed (ref=${options.referenceId}, reason=${result.reason}${result.status ? `, status=${result.status}` : ''})`,
    );
    return false;
  }
  return true;
}

async function sendPatientAppointmentNotificationEmail(options: {
  appointmentId: string;
  patientEmail?: string;
  visitDate: string;
  timeSlot: string;
  slipUrl: string;
  cancelled?: boolean;
}): Promise<boolean> {
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  const toEmail = options.patientEmail?.trim();
  const fromEmail = resolveEmailFromAddress({ isProduction: IS_PRODUCTION, env: process.env });

  if (!resendApiKey || !toEmail || !fromEmail) return false;

  const payload = buildPatientAppointmentEmail({
    clinicName: CLINIC_PDF_META.clinicName,
    phone: `${CLINIC_PDF_META.phoneDisplay} / ${CLINIC_PDF_META.alternatePhoneDisplay}`,
    reference: options.appointmentId.toUpperCase(),
    date: formatAppointmentDisplayDate(options.visitDate),
    timeSlot: options.timeSlot,
    address: CLINIC_PDF_META.address,
    slipUrl: options.slipUrl,
    cancelled: options.cancelled,
  });

  const result = await sendResendEmail(
    {
      apiKey: resendApiKey,
      from: fromEmail,
      to: toEmail,
      subject: payload.subject,
      text: payload.text,
      idempotencyKey: `kdc-patient-${options.cancelled ? 'cancel' : 'confirm'}-${options.appointmentId}`,
    },
    fetch,
    { dedupRegistry: sentEmailDedupRegistry },
  );

  if (!result.sent) {
    console.error(
      `Patient email notification failed (type=${options.cancelled ? 'cancel' : 'confirm'}, reason=${result.reason}${result.status ? `, status=${result.status}` : ''})`,
    );
    return false;
  }
  return true;
}

// --- Clinic Desk Auth Helpers ---
async function getDeskAuthMode(
  runtime: DatabaseRuntime,
): Promise<'env' | 'claimed' | 'unclaimed' | 'locked'> {
  if (IS_PRODUCTION) {
    return process.env.CLINIC_DESK_PASSCODE?.trim() ? 'env' : 'locked';
  }
  if (process.env.CLINIC_DESK_PASSCODE?.trim()) return 'env';
  if (await runtime.bookings.getStoredDeskPasscodeHash()) return 'claimed';
  return 'unclaimed';
}

async function verifyDeskPasscode(runtime: DatabaseRuntime, passcode: string): Promise<boolean> {
  const envPasscode = process.env.CLINIC_DESK_PASSCODE?.trim();
  if (envPasscode) {
    const a = crypto.createHash('sha256').update(passcode).digest();
    const b = crypto.createHash('sha256').update(envPasscode).digest();
    return crypto.timingSafeEqual(a, b);
  }
  if (IS_PRODUCTION) {
    return false;
  }
  const storedHash = await runtime.bookings.getStoredDeskPasscodeHash();
  if (!storedHash) return false;
  return verifyScryptPasscodeHash(passcode, storedHash);
}

const DESK_SESSION_COOKIE_NAME = 'kdc_desk_session';
const DESK_SESSION_COOKIE_PATH = '/api/desk';

function hashDeskSessionId(sid: string): string {
  return crypto.createHash('sha256').update(`kdc-desk-sid:${sid}`).digest('hex');
}

function parseRequestCookies(req: Request): Record<string, string> {
  const rawCookie = req.headers.cookie;
  if (!rawCookie) return {};

  const cookies: Record<string, string> = {};
  for (const part of rawCookie.split(';')) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function shouldUseSecureCookie(req: Request): boolean {
  return IS_PRODUCTION || req.secure;
}

function formatDeskCookieHeader(
  req: Request,
  value: string,
  maxAgeSeconds: number,
): string {
  const parts = [
    `${DESK_SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${DESK_SESSION_COOKIE_PATH}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldUseSecureCookie(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function setDeskSessionCookie(req: Request, res: Response, token: string): void {
  res.append(
    'Set-Cookie',
    formatDeskCookieHeader(req, token, Math.floor(DESK_TOKEN_TTL_MS / 1000)),
  );
}

function clearDeskSessionCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', formatDeskCookieHeader(req, '', 0));
}

async function issueDeskToken(
  runtime: DatabaseRuntime,
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + DESK_TOKEN_TTL_MS;
  const sid = crypto.randomBytes(24).toString('base64url');
  await runtime.bookings.createDeskSessionRecord(hashDeskSessionId(sid), expiresAt);

  const payload = Buffer.from(
    JSON.stringify({ role: 'desk', sid, exp: expiresAt }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', DESK_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function parseVerifiedDeskTokenPayload(
  token: string,
): { sid: string; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', DESK_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      role?: string;
      sid?: string;
      exp?: number;
    };
    if (
      decoded.role !== 'desk' ||
      typeof decoded.sid !== 'string' ||
      decoded.sid.length < 8 ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    return { sid: decoded.sid, exp: decoded.exp };
  } catch {
    return null;
  }
}

async function verifyDeskToken(
  runtime: DatabaseRuntime,
  token: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const decoded = parseVerifiedDeskTokenPayload(token);
  if (!decoded) return false;
  if (nowMs >= decoded.exp) {
    await runtime.bookings.revokeDeskSessionRecord(hashDeskSessionId(decoded.sid));
    return false;
  }
  return runtime.bookings.hasActiveDeskSession(hashDeskSessionId(decoded.sid), nowMs);
}

function extractDeskAuth(
  req: Request,
): { source: 'bearer' | 'cookie'; token: string } | null {
  const header = req.get('authorization') || '';
  const bearerMatch = header.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
  if (bearerMatch) {
    return { source: 'bearer', token: bearerMatch[1] };
  }

  const cookieToken = parseRequestCookies(req)[DESK_SESSION_COOKIE_NAME];
  if (cookieToken && /^[A-Za-z0-9._-]+$/.test(cookieToken)) {
    return { source: 'cookie', token: cookieToken };
  }

  return null;
}

function requireDeskAuth(runtime: DatabaseRuntime) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      if ((await getDeskAuthMode(runtime)) === 'locked') {
        res.status(503).json({
          error: 'Clinic Desk is locked because CLINIC_DESK_PASSCODE is not configured on the server.',
        });
        return;
      }

      const auth = extractDeskAuth(req);
      if (!auth || !(await verifyDeskToken(runtime, auth.token))) {
        if (auth?.source === 'cookie') {
          clearDeskSessionCookie(req, res);
        }
        res.status(401).json({ error: 'Clinic Desk authentication required.' });
        return;
      }

      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        hasCrossOriginCookieCsrfRisk(req, auth.source)
      ) {
        res.status(403).json({ error: 'Cross-origin Clinic Desk requests are not allowed.' });
        return;
      }

      next();
    })().catch(next);
  };
}

// --- Staff & Doctor Portal Session & RBAC Helpers ---
const PORTAL_SESSION_COOKIE_NAME = 'kdc_portal_session';
const PORTAL_SESSION_COOKIE_PATH = '/api/portal';
const PORTAL_MFA_CHALLENGE_COOKIE_NAME = 'kdc_portal_mfa_challenge';
const PORTAL_MFA_CHALLENGE_COOKIE_PATH = '/api/portal/mfa';
const PORTAL_MFA_CHALLENGE_TTL_MS = 5 * 60 * 1000;
const PORTAL_MFA_AUTH_WINDOW_MS = 15 * 60 * 1000;
const PORTAL_MFA_MAX_ATTEMPTS = 5;

function getPortalMfaKeys() {
  const seed = resolveMfaEncryptionKey({
    isProduction: IS_PRODUCTION,
    env: process.env,
    fallbackSecret: PORTAL_SESSION_SECRET,
  });
  return deriveMfaKeyMaterial(seed);
}

function formatPortalMfaChallengeCookieHeader(
  req: Request,
  value: string,
  maxAgeSeconds: number,
): string {
  const parts = [
    `${PORTAL_MFA_CHALLENGE_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${PORTAL_MFA_CHALLENGE_COOKIE_PATH}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldUseSecureCookie(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function setPortalMfaChallengeCookie(req: Request, res: Response, token: string): void {
  res.append(
    'Set-Cookie',
    formatPortalMfaChallengeCookieHeader(req, token, Math.floor(PORTAL_MFA_CHALLENGE_TTL_MS / 1000)),
  );
}

function clearPortalMfaChallengeCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', formatPortalMfaChallengeCookieHeader(req, '', 0));
}

function issuePortalMfaChallengeToken(account: PortalAccountPublic): {
  token: string;
  expiresAt: number;
} {
  const expiresAt = Date.now() + PORTAL_MFA_CHALLENGE_TTL_MS;
  const nonce = crypto.randomBytes(16).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      kind: 'portal_mfa',
      accountId: account.id,
      role: account.role,
      nonce,
      exp: expiresAt,
    }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', PORTAL_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function parsePortalMfaChallengeCookie(
  req: Request,
): { accountId: string; role: PortalRole; exp: number } | null {
  const raw = parseRequestCookies(req)[PORTAL_MFA_CHALLENGE_COOKIE_NAME];
  if (!raw || !/^[A-Za-z0-9._-]+$/.test(raw)) return null;
  const parts = raw.split('.');
  if (parts.length !== 2) return null;
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', PORTAL_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      kind?: string;
      accountId?: string;
      role?: string;
      exp?: number;
    };
    if (
      decoded.kind !== 'portal_mfa' ||
      (decoded.role !== 'staff' && decoded.role !== 'doctor' && decoded.role !== 'admin') ||
      typeof decoded.accountId !== 'string' ||
      typeof decoded.exp !== 'number' ||
      Date.now() >= decoded.exp
    ) {
      return null;
    }
    return { accountId: decoded.accountId, role: decoded.role, exp: decoded.exp };
  } catch {
    return null;
  }
}

interface PortalAuthenticatedRequest extends Request {
  portalAccount?: PortalAccountPublic;
  portalAuthSource?: 'bearer' | 'cookie';
  portalSessionIdHash?: string;
}

function hashPortalSessionId(sid: string): string {
  return crypto.createHash('sha256').update(`kdc-portal-sid:${sid}`).digest('hex');
}

function formatPortalCookieHeader(
  req: Request,
  value: string,
  maxAgeSeconds: number,
): string {
  const parts = [
    `${PORTAL_SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`,
    `Path=${PORTAL_SESSION_COOKIE_PATH}`,
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (shouldUseSecureCookie(req)) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function setPortalSessionCookie(req: Request, res: Response, token: string): void {
  res.append(
    'Set-Cookie',
    formatPortalCookieHeader(req, token, Math.floor(PORTAL_TOKEN_TTL_MS / 1000)),
  );
}

function clearPortalSessionCookie(req: Request, res: Response): void {
  res.append('Set-Cookie', formatPortalCookieHeader(req, '', 0));
}

async function issuePortalToken(
  runtime: DatabaseRuntime,
  account: PortalAccountPublic,
): Promise<{ token: string; expiresAt: number }> {
  const expiresAt = Date.now() + PORTAL_TOKEN_TTL_MS;
  const sid = crypto.randomBytes(24).toString('base64url');
  await runtime.portals.createPortalSessionRecord(
    hashPortalSessionId(sid),
    account.id,
    account.role,
    expiresAt,
  );

  const payload = Buffer.from(
    JSON.stringify({
      kind: 'portal',
      role: account.role,
      accountId: account.id,
      sid,
      exp: expiresAt,
    }),
    'utf8',
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', PORTAL_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt };
}

function parseVerifiedPortalTokenPayload(
  token: string,
): { role: PortalRole; accountId: string; sid: string; exp: number } | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [payload, providedSig] = parts;
  if (!payload || !providedSig) return null;

  const expectedSig = crypto
    .createHmac('sha256', PORTAL_SESSION_SECRET)
    .update(payload)
    .digest('base64url');
  const a = Buffer.from(providedSig, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;

  try {
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      kind?: string;
      role?: string;
      accountId?: string;
      sid?: string;
      exp?: number;
    };
    if (
      decoded.kind !== 'portal' ||
      (decoded.role !== 'staff' && decoded.role !== 'doctor' && decoded.role !== 'admin') ||
      typeof decoded.accountId !== 'string' ||
      decoded.accountId.length < 2 ||
      typeof decoded.sid !== 'string' ||
      decoded.sid.length < 8 ||
      typeof decoded.exp !== 'number'
    ) {
      return null;
    }
    return {
      role: decoded.role,
      accountId: decoded.accountId,
      sid: decoded.sid,
      exp: decoded.exp,
    };
  } catch {
    return null;
  }
}

function extractPortalAuth(
  req: Request,
): { source: 'bearer' | 'cookie'; token: string } | null {
  const header = req.get('authorization') || '';
  const bearerMatch = header.match(/^Bearer\s+([A-Za-z0-9._-]+)$/);
  if (bearerMatch) {
    return { source: 'bearer', token: bearerMatch[1] };
  }

  const cookieToken = parseRequestCookies(req)[PORTAL_SESSION_COOKIE_NAME];
  if (cookieToken && /^[A-Za-z0-9._-]+$/.test(cookieToken)) {
    return { source: 'cookie', token: cookieToken };
  }

  return null;
}

async function resolvePortalRequestSession(
  runtime: DatabaseRuntime,
  req: Request,
): Promise<{
  source: 'bearer' | 'cookie';
  sessionIdHash: string;
  account: PortalAccountPublic;
} | null> {
  const auth = extractPortalAuth(req);
  if (!auth) return null;

  const decoded = parseVerifiedPortalTokenPayload(auth.token);
  if (!decoded) return null;

  const sidHash = hashPortalSessionId(decoded.sid);
  if (Date.now() >= decoded.exp) {
    await runtime.portals.revokePortalSessionRecord(sidHash);
    return null;
  }

  const resolved = await runtime.portals.resolveActivePortalSession(sidHash);
  if (!resolved || resolved.account.id !== decoded.accountId || resolved.role !== decoded.role) {
    return null;
  }

  return {
    source: auth.source,
    sessionIdHash: sidHash,
    account: resolved.account,
  };
}

function requirePortalAuth(runtime: DatabaseRuntime, allowedRoles: PortalRole[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    void (async () => {
      const auth = extractPortalAuth(req);
      const resolved = await resolvePortalRequestSession(runtime, req);
      if (!resolved) {
        if (auth?.source === 'cookie') {
          clearPortalSessionCookie(req, res);
        }
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }

      if (
        req.method !== 'GET' &&
        req.method !== 'HEAD' &&
        hasCrossOriginCookieCsrfRisk(req, resolved.source)
      ) {
        res.status(403).json({ error: 'Cross-origin portal requests are not allowed.' });
        return;
      }

      if (!allowedRoles.includes(resolved.account.role)) {
        res.status(403).json({
          error: `Access denied. Your ${resolved.account.role} account cannot access this endpoint.`,
          code: 'ROLE_FORBIDDEN',
        });
        return;
      }

      if (
        resolved.account.role === 'admin' &&
        allowedRoles.length === 1 &&
        allowedRoles[0] === 'admin' &&
        isAdminMfaEnrollmentRequired({ isProduction: IS_PRODUCTION, env: process.env }) &&
        !resolved.account.mfaEnabled
      ) {
        res.status(403).json({
          error:
            'Administrator MFA enrollment is required before accessing administrative controls. Complete MFA setup first.',
          code: 'ADMIN_MFA_ENROLLMENT_REQUIRED',
        });
        return;
      }

      const portalReq = req as PortalAuthenticatedRequest;
      portalReq.portalAccount = resolved.account;
      portalReq.portalAuthSource = resolved.source;
      portalReq.portalSessionIdHash = resolved.sessionIdHash;
      next();
    })().catch(next);
  };
}

async function updateAppointmentStatusWithAudit(
  runtime: DatabaseRuntime,
  appointmentId: string,
  nextStatus: AppointmentStatus,
  actor: Pick<AppointmentAuditInput, 'actorId' | 'actorName' | 'actorRole'>,
): Promise<StoredAppointment | null> {
  return runtime.withTransaction(async (tx) => {
    const previous = await tx.bookings.getAppointmentById(appointmentId, tx);
    if (!previous) return null;
    const updated = await tx.bookings.updateAppointmentStatus(appointmentId, nextStatus, tx);
    if (!updated) return null;
    if (previous.status !== updated.status) {
      await tx.portals.appendAppointmentAudit({
        appointmentId,
        action: updated.status === 'cancelled' ? 'cancelled' : 'status_changed',
        previousStatus: previous.status,
        nextStatus: updated.status,
        ...actor,
      });
    }
    return updated;
  });
}

function parsePaymentFilterQuery(query: Request['query']): PaymentFilterOptions {
  const dateFrom = typeof query.dateFrom === 'string' ? query.dateFrom.trim() : '';
  const dateTo = typeof query.dateTo === 'string' ? query.dateTo.trim() : '';
  const modeRaw = typeof query.mode === 'string' ? query.mode.trim() : '';
  const statusRaw = typeof query.status === 'string' ? query.status.trim() : '';
  const patient = typeof query.patient === 'string' ? cleanText(query.patient, 80) : '';
  const receiptNumber =
    typeof query.receiptNumber === 'string' ? cleanText(query.receiptNumber, 48) : '';

  const filters: PaymentFilterOptions = {};
  if (isValidIsoDate(dateFrom)) filters.dateFrom = dateFrom;
  if (isValidIsoDate(dateTo)) filters.dateTo = dateTo;
  if (modeRaw === 'Cash' || modeRaw === 'UPI' || modeRaw === 'Card') {
    filters.mode = modeRaw as PaymentMode;
  }
  if (
    statusRaw === 'Paid' ||
    statusRaw === 'Partially Paid' ||
    statusRaw === 'Pending' ||
    statusRaw === 'Refunded'
  ) {
    filters.status = statusRaw as PaymentStatus;
  }
  if (patient) filters.patient = patient;
  if (receiptNumber) filters.receiptNumber = receiptNumber;
  return filters;
}

export async function startServer() {
  initSentryMonitoring({ isProduction: IS_PRODUCTION, env: process.env });
  resolveMfaEncryptionKey({
    isProduction: IS_PRODUCTION,
    env: process.env,
    fallbackSecret: PORTAL_SESSION_SECRET,
  });
  if (IS_PRODUCTION) {
    validateProductionEmailConfig({ isProduction: true, env: process.env });
    if (!process.env.CLINIC_DESK_PASSCODE?.trim()) {
      console.warn(
        '[SECURITY WARNING] CLINIC_DESK_PASSCODE is not set in production. Clinic Desk login and /api/desk/setup remain locked until CLINIC_DESK_PASSCODE is configured.',
      );
    }
  }

  let runtime: DatabaseRuntime | null = null;
  let rateLimiterRuntime: CreatedRateLimiterRuntime | null = null;
  let retentionScheduler: RetentionScheduler | null = null;

  try {
    const distDir = path.resolve(__dirname, 'dist');
    const distIndexPath = path.join(distDir, 'index.html');
    if (IS_PRODUCTION && fs.existsSync(distIndexPath)) {
      const builtIndexHtml = fs.readFileSync(distIndexPath, 'utf8');
      assertBuiltHtmlMatchesRuntimeUrl(builtIndexHtml, {
        runtimePublicAppUrl: AUTHORITATIVE_PUBLIC_APP_URL,
        isProduction: IS_PRODUCTION,
      });
    }

    rateLimiterRuntime = createRateLimiterFromEnv(process.env, {
      isProduction: IS_PRODUCTION,
    });
    const { rateLimiter, redisClient, redisKeyPrefix, sanitizedRedisTarget, verifyConnectivity } =
      rateLimiterRuntime;
    if (redisClient) {
      await verifyConnectivity();
    }

    const initializedRuntime = await initializeDatabaseRuntime({
      initOptions: { runStartupPurge: false },
    });
    runtime = initializedRuntime.runtime;
    const dbSummary = initializedRuntime.summary;
    await runtime.portals.syncConfiguredPortalAccounts(buildConfiguredPortalAccountSeeds());

    // Coordinate both startup cleanup and 6-hour scheduled retention through one policy
    // so RETENTION_ENABLED=false is honored at boot and rolling restarts respect Redis cooldown.
    const activeRuntime = runtime;
    const retentionLeaseCoordinator = redisClient
      ? new RedisRetentionLeaseCoordinator(redisClient, redisKeyPrefix)
      : null;
    retentionScheduler = new RetentionScheduler({
      purgeFn: () => activeRuntime.purgeExpiredRecords(),
      enabled: isRetentionEnabledFromEnv(),
      leaseCoordinator: retentionLeaseCoordinator,
    });
    const startupRetention = await retentionScheduler.runOnce();
    const initialPurgedCount = startupRetention.purgedCount ?? 0;

    if (dbSummary.provider === 'sqlite') {
      console.log(
        `Bookings database initialized (${dbSummary.retentionDays}-day retention, purged ${initialPurgedCount} expired records, retention=${startupRetention.status})`,
      );
    } else {
      console.log(
        `PostgreSQL database runtime initialized (${dbSummary.sanitizedTarget}, ${dbSummary.retentionDays}-day retention, purged ${initialPurgedCount} expired records, retention=${startupRetention.status})`,
      );
    }

    if (startupRetention.status === 'failed') {
      console.warn(
        '[RETENTION WARNING] Initial coordinated retention sweep failed; server startup will continue and retry on schedule.',
      );
    }

    if (sanitizedRedisTarget) {
      console.log(
        `Distributed Redis coordination enabled (${sanitizedRedisTarget}, rateLimit=atomic-lua-server-time, failClosed=${rateLimiterRuntime.failClosed}, retentionLease=nx-px)`,
      );
    }

    retentionScheduler.start();

  const app = express();
  app.set('trust proxy', TRUST_PROXY_SETTING);
  app.disable('x-powered-by');
  app.use(applySecurityHeaders);
  app.use(express.json({ limit: '16kb' }));

  let isShuttingDown = false;

  async function enforceEndpointRateLimit(
    res: Response,
    bucketKey: string,
    windowMs: number,
    maxRequests: number,
    tooManyMessage: string,
  ): Promise<boolean> {
    try {
      const isLimited = await rateLimiter.isRateLimited(bucketKey, windowMs, maxRequests);
      if (isLimited) {
        res.status(429).json({ error: tooManyMessage });
        return false;
      }
      return true;
    } catch (err) {
      if (err instanceof RateLimiterServiceUnavailableError) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '5');
        res.status(503).json({
          error: 'Rate-limiting protection is temporarily unavailable. Please try again shortly or call the clinic directly.',
          code: err.code,
        });
        return false;
      }
      throw err;
    }
  }

  const asyncHandler =
    (handler: (req: Request, res: Response, next: NextFunction) => Promise<void>) =>
    (req: Request, res: Response, next: NextFunction) => {
      void handler(req, res, next).catch(next);
    };

  app.get('/healthz', asyncHandler(async (_req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    if (isShuttingDown) {
      res.status(503).json({ ok: false });
      return;
    }
    const dbHealth = await activeRuntime.checkHealth(2000);
    if (!dbHealth.ok) {
      res.status(503).json({ ok: false });
      return;
    }
    res.status(200).json({ ok: true });
  }));

  app.use('/api', (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(
    ['/desk', '/api/desk', '/slip', '/portals', '/staff', '/doctor', '/admin', '/api/portal'],
    (_req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Robots-Tag', 'noindex, nofollow');
      next();
    },
  );

  app.get('/robots.txt', (req: Request, res: Response) => {
    const baseUrl = resolvePublicBaseUrl(req);
    res
      .status(200)
      .type('text/plain')
      .send(
        [
          'User-agent: *',
          'Allow: /',
          'Disallow: /desk',
          'Disallow: /portals',
          'Disallow: /staff/',
          'Disallow: /doctor/',
          'Disallow: /api/',
          'Disallow: /slip/',
          '',
          `Sitemap: ${baseUrl}/sitemap.xml`,
          '',
        ].join('\n'),
      );
  });

  app.get('/sitemap.xml', (req: Request, res: Response) => {
    const baseUrl = resolvePublicBaseUrl(req);
    const escapedOrigin = escapeHtml(baseUrl);
    res
      .status(200)
      .type('application/xml')
      .send(
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
          '  <url>',
          `    <loc>${escapedOrigin}/</loc>`,
          '    <changefreq>weekly</changefreq>',
          '    <priority>1.0</priority>',
          '  </url>',
          '</urlset>',
          '',
        ].join('\n'),
      );
  });

  // Public slot availability endpoint (NO patient PII returned)
  app.get('/api/appointments/availability', asyncHandler(async (req: Request, res: Response) => {
    const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const visitDate = dateParam || getIstClock().todayIso;
    if (!isValidIsoDate(visitDate)) {
      res.status(400).json({ error: 'Valid date query parameter (YYYY-MM-DD) is required.' });
      return;
    }

    const bookedSlotMinutes = await activeRuntime.bookings.getBookedSlotMinutesForDate(visitDate);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({ visitDate, bookedSlotMinutes });
  }));

  // Public contact inquiry endpoint (rate-limited, validated, zero PII logged)
  app.post('/api/contact', asyncHandler(async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const clientKey = `contact:${clientIp}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        clientKey,
        RATE_LIMIT_WINDOW_MS,
        RATE_LIMIT_MAX_REQUESTS,
        `Too many contact inquiries. Please wait a few minutes or call the clinic at ${CLINIC_PHONE_CONTACT}.`,
      ))
    ) {
      return;
    }

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      res.status(400).json({ error: 'Invalid contact inquiry payload.' });
      return;
    }

    const body = req.body as Record<string, unknown>;
    const name = cleanText(body.name, 100);
    if (name.length < 2) {
      res.status(400).json({ error: 'Your name (at least 2 characters) is required.' });
      return;
    }

    const rawPhone = typeof body.phone === 'string' ? body.phone.replace(/\D/g, '') : '';
    const phone = rawPhone.length === 12 && rawPhone.startsWith('91') ? rawPhone.slice(2) : rawPhone;
    if (!/^[6-9]\d{9}$/.test(phone)) {
      res.status(400).json({ error: 'A valid 10-digit Indian mobile number is required.' });
      return;
    }

    const emailValidation = validateAndNormalizeOptionalEmail(body.email);
    if (!emailValidation.ok) {
      res.status(400).json({ error: emailValidation.error });
      return;
    }

    const subject = cleanText(body.subject, 120);
    if (subject.length < 2) {
      res.status(400).json({ error: 'Please enter a brief subject for your inquiry.' });
      return;
    }

    const message = cleanText(body.message, 1500);
    if (message.length < 10) {
      res.status(400).json({ error: 'Please enter a message of at least 10 characters.' });
      return;
    }

    const referenceId = `KDC-INQ-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const submittedAt = new Date().toISOString();
    const notified = await sendClinicContactEmailAlert({
      referenceId,
      name,
      phone,
      email: emailValidation.value,
      subject,
      message,
    });
    console.info(`[CONTACT INQUIRY] received (${referenceId}, notified=${notified})`);

    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      ok: true,
      referenceId,
      submittedAt,
      clinicPhone: CLINIC_PHONE_CONTACT,
      notified,
    });
  }));

  // Primary booking creation endpoint with server-side schedule, abuse caps & atomic slot conflict check
  app.post('/api/appointments', asyncHandler(async (req: Request, res: Response) => {
    const clientIp = getClientIp(req);
    const clientKey = `book:${clientIp}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        clientKey,
        RATE_LIMIT_WINDOW_MS,
        RATE_LIMIT_MAX_REQUESTS,
        `Too many booking attempts. Please wait a few minutes or call the clinic at ${CLINIC_PHONE_CONTACT}.`,
      ))
    ) {
      return;
    }

    const istClock = getIstClock();
    if ((await activeRuntime.bookings.getDailyIpBookingCount(clientIp, istClock.todayIso)) >= MAX_DAILY_BOOKINGS_PER_IP) {
      res.status(429).json({
        error: `You have reached the daily online booking limit (${MAX_DAILY_BOOKINGS_PER_IP} bookings per day). To book additional visits or reschedule, please call the clinic at ${CLINIC_PHONE_CONTACT}.`,
        code: 'IP_DAILY_LIMIT',
      });
      return;
    }

    const validated = validateBookingInput(req.body);
    if (!validated.ok) {
      res.status(400).json({ error: validated.error });
      return;
    }

    const input = validated.data;
    const scheduleCheck = validateClinicScheduleSlot(input.visitDate, input.timeSlot);
    if (!scheduleCheck.ok) {
      res.status(400).json({ error: scheduleCheck.error });
      return;
    }

    let stored;
    try {
      const atomicInput = {
        clientIp,
        istToday: istClock.todayIso,
        istMinutesNow: istClock.minutesNow,
        maxDailyPerIp: MAX_DAILY_BOOKINGS_PER_IP,
        maxActivePerPhone: MAX_ACTIVE_BOOKINGS_PER_PHONE,
        appointment: {
          id: input.id,
          patientName: input.patientName,
          patientAge: input.patientAge,
          patientGender: input.patientGender,
          patientPhone: input.patientPhone,
          patientEmail: input.patientEmail,
          patientCity: input.patientCity,
          patientState: input.patientState,
          visitReason: input.visitReason,
          visitDate: input.visitDate,
          timeSlot: scheduleCheck.canonicalRangeLabel,
          slotStartMinutes: scheduleCheck.startMinutes,
          notes: input.notes,
          slipTtlMs: SLIP_TOKEN_TTL_MS,
        },
      };
      const maxAttempts = 3;
      let atomicResult: Awaited<ReturnType<typeof activeRuntime.bookings.createAppointmentWithQuotas>> | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        try {
          atomicResult = await activeRuntime.bookings.createAppointmentWithQuotas(atomicInput);
          break;
        } catch (retryErr) {
          if (isTransientRetryableDbError(retryErr) && attempt < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, attempt * 25));
            continue;
          }
          throw retryErr;
        }
      }
      if (!atomicResult) {
        throw new Error('Failed to persist appointment.');
      }
      if (atomicResult.outcome === 'ip_limit_reached') {
        res.status(429).json({
          error: `You have reached the daily online booking limit (${MAX_DAILY_BOOKINGS_PER_IP} bookings per day). To book additional visits or reschedule, please call the clinic at ${CLINIC_PHONE_CONTACT}.`,
          code: 'IP_DAILY_LIMIT',
        });
        return;
      }
      if (atomicResult.outcome === 'phone_limit_reached') {
        res.status(429).json({
          error: `This mobile number already has ${MAX_ACTIVE_BOOKINGS_PER_PHONE} active upcoming appointments. Please use the cancel link on your appointment slip to free a slot, or call the clinic at ${CLINIC_PHONE_CONTACT}.`,
          code: 'PHONE_BOOKING_LIMIT',
        });
        return;
      }
      stored = atomicResult.appointment;
    } catch (err) {
      if (err instanceof SlotConflictError) {
        const bookedSlotMinutes = await activeRuntime.bookings.getBookedSlotMinutesForDate(input.visitDate);
        res.status(409).json({
          error:
            'This 30-minute slot was just booked by another patient. Please pick another open time.',
          code: 'SLOT_CONFLICT',
          bookedSlotMinutes,
        });
        return;
      }
      console.error('Failed to persist appointment:', err instanceof Error ? err.message : 'unknown');
      res.status(500).json({ error: 'Unable to save your appointment right now. Please call the clinic.' });
      return;
    }

    const baseUrl = resolvePublicBaseUrl(req);
    const slipPageUrl = `${baseUrl}/slip/${stored.slipCode}`;
    const pdfDownloadUrl = `${baseUrl}/slip/${stored.slipCode}/pdf`;
    const cancelUrl = `${baseUrl}/slip/${stored.slipCode}/cancel`;

    const slipPayload: AppointmentSlipPayload = {
      id: stored.id,
      patientName: stored.patientName,
      patientAge: stored.patientAge,
      patientGender: stored.patientGender,
      patientPhone: stored.patientPhone,
      patientCity: stored.patientCity,
      patientState: stored.patientState,
      visitReason: stored.visitReason,
      visitDate: stored.visitDate,
      timeSlot: stored.timeSlot,
      notes: stored.notes,
    };

    // 1. Primary path: notify the clinic desk (WhatsApp API + Email API if configured, plus wa.me to clinic number)
    const clinicDigits = getClinicWhatsAppDigits();
    const clinicMessage = buildClinicAlertMessage(slipPayload, pdfDownloadUrl, slipPageUrl);
    const clinicWhatsappUrl = `https://wa.me/${clinicDigits}?text=${encodeURIComponent(
      clinicMessage,
    )}`;

    const [clinicWaResult, clinicEmailSent] = await Promise.all([
      sendWhatsAppToRecipient({
        recipientDigits: clinicDigits,
        bodyText: clinicMessage,
      }),
      sendClinicEmailAlert(slipPayload, clinicMessage),
    ]);

    const clinicChannels: string[] = [];
    if (clinicWaResult.sent) clinicChannels.push(`whatsapp:${clinicWaResult.provider}`);
    if (clinicEmailSent) clinicChannels.push('email');
    const clinicNotified = clinicChannels.length > 0;

    // 2. Secondary path: patient confirmation (ONLY sent here after booking is persisted)
    const patientMessage = buildWhatsAppConfirmationMessage(slipPayload, slipPageUrl);
    const [patientDelivery, patientEmailSent] = await Promise.all([
      sendWhatsAppToRecipient({
        recipientDigits: `91${stored.patientPhone}`,
        bodyText: patientMessage,
        interactiveBodyText: buildWhatsAppBodyWithoutUrl(slipPayload),
        ctaUrl: slipPageUrl,
        ctaLabel: 'View Slip / Cancel',
      }),
      sendPatientAppointmentNotificationEmail({
        appointmentId: stored.id,
        patientEmail: stored.patientEmail,
        visitDate: stored.visitDate,
        timeSlot: stored.timeSlot,
        slipUrl: slipPageUrl,
        cancelled: false,
      }),
    ]);

    await activeRuntime.bookings.updateAppointmentDeliveryMetadata(stored.id, {
      clinicNotified,
      clinicNotifyChannels: clinicChannels,
      patientNotified: patientDelivery.sent || patientEmailSent,
    });

    const bookedSlotMinutes = await activeRuntime.bookings.getBookedSlotMinutesForDate(stored.visitDate);

    res.status(201).json({
      booking: {
        id: stored.id,
        createdAt: stored.createdAt,
        patientName: stored.patientName,
        patientAge: stored.patientAge || '',
        patientGender: stored.patientGender || '',
        patientPhone: stored.patientPhone,
        patientCity: stored.patientCity || '',
        patientState: stored.patientState || '',
        visitReason: stored.visitReason,
        visitDate: stored.visitDate,
        timeSlot: stored.timeSlot,
        notes: stored.notes,
      },
      bookedSlotMinutes,
      clinicNotification: {
        sent: clinicNotified,
        channels: clinicChannels,
        clinicWhatsappUrl,
      },
      patientConfirmation: {
        sent: patientDelivery.sent,
        provider: patientDelivery.provider,
        pdfDownloadUrl,
        slipPageUrl,
        cancelUrl,
        whatsappUrl: clinicWhatsappUrl,
        message: clinicMessage,
      },
    });
  }));

  // --- Protected Clinic Desk Routes ---
  app.get('/api/desk/auth-status', asyncHandler(async (req: Request, res: Response) => {
    const mode = await getDeskAuthMode(activeRuntime);
    const auth = extractDeskAuth(req);
    const authenticated = mode !== 'locked' && Boolean(auth && (await verifyDeskToken(activeRuntime, auth.token)));
    if (!authenticated && auth?.source === 'cookie') {
      clearDeskSessionCookie(req, res);
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      mode,
      authenticated,
      retentionDays: getRetentionDays(),
      clinicWhatsappApiConfigured: Boolean(
        (process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() &&
          process.env.WHATSAPP_ACCESS_TOKEN?.trim()) ||
        (process.env.TWILIO_ACCOUNT_SID?.trim() &&
          process.env.TWILIO_AUTH_TOKEN?.trim() &&
          process.env.TWILIO_WHATSAPP_FROM?.trim()),
      ),
      clinicEmailConfigured: Boolean(
        process.env.RESEND_API_KEY?.trim() && process.env.CLINIC_NOTIFY_EMAIL?.trim(),
      ),
    });
  }));

  app.post('/api/desk/setup', asyncHandler(async (req: Request, res: Response) => {
    if (IS_PRODUCTION) {
      res.status(404).json({ error: 'API route not found.' });
      return;
    }

    const clientKey = `desk-auth:${getClientIp(req)}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        clientKey,
        DESK_AUTH_WINDOW_MS,
        DESK_AUTH_MAX_ATTEMPTS,
        'Too many attempts. Please wait a few minutes.',
      ))
    ) {
      return;
    }

    if ((await getDeskAuthMode(activeRuntime)) !== 'unclaimed') {
      res.status(409).json({ error: 'Clinic Desk passcode is already configured.' });
      return;
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (passcode.length < 8 || passcode.length > 128) {
      res.status(400).json({ error: 'Choose a passcode between 8 and 128 characters.' });
      return;
    }

    const claimed = await activeRuntime.bookings.claimDeskPasscodeHash(passcode);
    if (!claimed) {
      res.status(409).json({ error: 'Clinic Desk passcode was already claimed.' });
      return;
    }

    const session = await issueDeskToken(activeRuntime);
    setDeskSessionCookie(req, res, session.token);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      expiresAt: session.expiresAt,
    });
  }));

  app.post('/api/desk/login', asyncHandler(async (req: Request, res: Response) => {
    const clientKey = `desk-auth:${getClientIp(req)}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        clientKey,
        DESK_AUTH_WINDOW_MS,
        DESK_AUTH_MAX_ATTEMPTS,
        'Too many login attempts. Please wait a few minutes.',
      ))
    ) {
      return;
    }

    const mode = await getDeskAuthMode(activeRuntime);
    if (mode === 'locked') {
      res.status(503).json({
        error: 'Clinic Desk is locked because CLINIC_DESK_PASSCODE is not configured on the server.',
      });
      return;
    }

    if (mode === 'unclaimed') {
      res.status(400).json({ error: 'Set up the Clinic Desk passcode first.' });
      return;
    }

    const passcode = typeof req.body?.passcode === 'string' ? req.body.passcode.trim() : '';
    if (!passcode || !(await verifyDeskPasscode(activeRuntime, passcode))) {
      res.status(401).json({ error: 'Incorrect Clinic Desk passcode.' });
      return;
    }

    const session = await issueDeskToken(activeRuntime);
    setDeskSessionCookie(req, res, session.token);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      expiresAt: session.expiresAt,
    });
  }));

  app.post('/api/desk/logout', asyncHandler(async (req: Request, res: Response) => {
    const auth = extractDeskAuth(req);
    if (hasCrossOriginCookieCsrfRisk(req, auth?.source)) {
      res.status(403).json({ error: 'Cross-origin logout requests are not allowed.' });
      return;
    }

    let revoked = true;
    if (auth) {
      const decoded = parseVerifiedDeskTokenPayload(auth.token);
      if (decoded) {
        const sidHash = hashDeskSessionId(decoded.sid);
        await activeRuntime.bookings.revokeDeskSessionRecord(sidHash);
        if (await activeRuntime.bookings.hasActiveDeskSession(sidHash)) {
          revoked = false;
        }
      }
    }

    clearDeskSessionCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    if (!revoked) {
      res.status(500).json({ error: 'Failed to revoke Clinic Desk session on the server.' });
      return;
    }
    res.status(200).json({ ok: true });
  }));

  app.get('/api/desk/appointments', requireDeskAuth(activeRuntime), asyncHandler(async (req: Request, res: Response) => {
    const scopeParam = typeof req.query.scope === 'string' ? req.query.scope.trim() : 'day';
    const scope: 'day' | 'upcoming' | 'all' =
      scopeParam === 'upcoming' || scopeParam === 'all' ? scopeParam : 'day';

    const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const date = isValidIsoDate(dateParam) ? dateParam : getIstClock().todayIso;

    const baseUrl = resolvePublicBaseUrl(req);
    const items = (await activeRuntime.bookings.listAppointments({ scope, date })).map((item) => ({
      ...item,
      pdfDownloadUrl: `${baseUrl}/slip/${item.slipCode}/pdf`,
    }));

    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).json({
      scope,
      date,
      todayIst: getIstClock().todayIso,
      retentionDays: getRetentionDays(),
      appointments: items,
    });
  }));

  app.patch('/api/desk/appointments/:id', requireDeskAuth(activeRuntime), asyncHandler(async (req: Request, res: Response) => {
    const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
    const status = req.body?.status;
    if (!id || (status !== 'confirmed' && status !== 'completed' && status !== 'cancelled')) {
      res.status(400).json({ error: 'Valid appointment ID and status are required.' });
      return;
    }

    try {
      const updated = await updateAppointmentStatusWithAudit(activeRuntime, id, status as AppointmentStatus, {
        actorId: 'legacy-desk-shared',
        actorName: 'Legacy desk (shared passcode)',
        actorRole: 'legacy_desk',
      });
      if (!updated) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ appointment: updated });
    } catch (err) {
      if (err instanceof SlotConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      res.status(500).json({ error: 'Failed to update appointment status.' });
    }
  }));

  app.delete('/api/desk/appointments/:id', requireDeskAuth(activeRuntime), asyncHandler(async (req: Request, res: Response) => {
    const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
    if (!id) {
      res.status(400).json({ error: 'Valid appointment ID is required.' });
      return;
    }

    try {
      const updated = await updateAppointmentStatusWithAudit(activeRuntime, id, 'cancelled', {
        actorId: 'legacy-desk-shared',
        actorName: 'Legacy desk (shared passcode)',
        actorRole: 'legacy_desk',
      });
      if (!updated) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ cancelled: true, appointment: updated });
    } catch (err) {
      if (err instanceof SlotConflictError) {
        res.status(409).json({ error: err.message });
        return;
      }
      throw err;
    }
  }));

  // --- Staff & Doctor Portal Authentication & RBAC Routes ---
  app.get('/api/portal/auth-status', asyncHandler(async (req: Request, res: Response) => {
    const [staffMode, doctorMode, adminMode] = await Promise.all([
      activeRuntime.portals.getPortalRoleSetupMode(
        'staff',
        IS_PRODUCTION,
        isPortalRoleEnvConfigured('staff'),
      ),
      activeRuntime.portals.getPortalRoleSetupMode(
        'doctor',
        IS_PRODUCTION,
        isPortalRoleEnvConfigured('doctor'),
      ),
      activeRuntime.portals.getPortalRoleSetupMode(
        'admin',
        IS_PRODUCTION,
        isPortalRoleEnvConfigured('admin'),
      ),
    ]);

    const auth = extractPortalAuth(req);
    const resolved = await resolvePortalRequestSession(activeRuntime, req);
    if (!resolved && auth?.source === 'cookie') {
      clearPortalSessionCookie(req, res);
    }

    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      staffMode,
      doctorMode,
      adminMode,
      authenticated: Boolean(resolved),
      role: resolved ? resolved.account.role : null,
      account: resolved ? resolved.account : null,
    });
  }));

  app.post('/api/portal/dev-setup', asyncHandler(async (req: Request, res: Response) => {
    if (IS_PRODUCTION) {
      res.status(404).json({ error: 'API route not found.' });
      return;
    }

    const clientKey = `portal-auth:${getClientIp(req)}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        clientKey,
        DESK_AUTH_WINDOW_MS,
        DESK_AUTH_MAX_ATTEMPTS,
        'Too many setup attempts. Please wait a few minutes.',
      ))
    ) {
      return;
    }

    const roleRaw = req.body?.role;
    if (roleRaw !== 'staff' && roleRaw !== 'doctor') {
      res.status(400).json({ error: 'Portal setup role must be "staff" or "doctor".' });
      return;
    }
    const role: 'staff' | 'doctor' = roleRaw;

    if (
      (await activeRuntime.portals.getPortalRoleSetupMode(
        role,
        IS_PRODUCTION,
        isPortalRoleEnvConfigured(role),
      )) !== 'unclaimed'
    ) {
      res.status(409).json({ error: `A ${role} portal account is already configured.` });
      return;
    }

    const username = cleanText(req.body?.username, 60);
    const emailRaw = cleanText(req.body?.email, 120);
    const displayName = cleanText(req.body?.displayName, 80);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';

    if (username.length < 3 || !/^[a-zA-Z0-9._@-]+$/.test(username)) {
      res.status(400).json({
        error: 'Username must be at least 3 characters (letters, numbers, ".", "_", "-", "@").',
      });
      return;
    }
    if (password.length < 8 || password.length > 128) {
      res.status(400).json({ error: 'Password must be between 8 and 128 characters.' });
      return;
    }

    const claimed = await activeRuntime.portals.claimLocalDevPortalAccount({
      role,
      username,
      email: emailRaw || undefined,
      displayName: displayName || undefined,
      password,
    });
    if (!claimed.ok) {
      res.status(409).json({
        error:
          claimed.reason === 'CONFLICT'
            ? 'That username or email is already used by another portal account.'
            : `A ${role} portal account is already configured.`,
      });
      return;
    }

    const session = await issuePortalToken(activeRuntime, claimed.account);
    setPortalSessionCookie(req, res, session.token);
    res.setHeader('Cache-Control', 'no-store');
    res.status(201).json({
      account: claimed.account,
      role: claimed.account.role,
      expiresAt: session.expiresAt,
    });
  }));

  function handlePortalRoleLogin(expectedRole: PortalRole) {
    return asyncHandler(async (req: Request, res: Response): Promise<void> => {
      const clientKey = `portal-auth:${expectedRole}:${getClientIp(req)}`;
      if (
        !(await enforceEndpointRateLimit(
          res,
          clientKey,
          DESK_AUTH_WINDOW_MS,
          DESK_AUTH_MAX_ATTEMPTS,
          'Too many login attempts. Please wait a few minutes.',
        ))
      ) {
        return;
      }

      const setupMode = await activeRuntime.portals.getPortalRoleSetupMode(
        expectedRole,
        IS_PRODUCTION,
        isPortalRoleEnvConfigured(expectedRole),
      );
      if (setupMode === 'locked') {
        const envHint =
          expectedRole === 'staff'
            ? 'STAFF_PORTAL_USERNAME / STAFF_PORTAL_PASSWORD'
            : expectedRole === 'doctor'
              ? 'DOCTOR_PORTAL_USERNAME / DOCTOR_PORTAL_PASSWORD'
              : 'ADMIN_PORTAL_USERNAME / ADMIN_PORTAL_PASSWORD';
        res.status(503).json({
          error: `${expectedRole === 'doctor' ? 'Doctor' : expectedRole === 'admin' ? 'Admin' : 'Staff'} Portal is locked because ${envHint} credentials are not configured on the server.`,
        });
        return;
      }

      if (setupMode === 'unclaimed') {
        res.status(400).json({
          error: `Initial local development ${expectedRole} account is not set up yet. Complete the first-time setup above.`,
          code: 'PORTAL_UNCLAIMED',
        });
        return;
      }

      const identifier = cleanText(req.body?.identifier ?? req.body?.username, 120);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (!identifier || !password) {
        res.status(400).json({ error: 'Enter your username or email and password.' });
        return;
      }

      const result = await activeRuntime.portals.authenticatePortalAccount(
        expectedRole,
        identifier,
        password,
      );
      if (!result.ok) {
        if (result.reason === 'WRONG_PORTAL') {
          const actualRoleLabel =
            result.actualRole === 'admin'
              ? 'Admin'
              : result.actualRole === 'doctor'
                ? 'Doctor'
                : 'Staff';
          const targetRoute = result.actualRole === 'admin'
            ? '/admin/login'
            : result.actualRole === 'doctor'
              ? '/doctor/login'
              : '/staff/login';
          res.status(403).json({
            error: `These credentials belong to the ${actualRoleLabel} Portal. Please sign in at ${targetRoute}.`,
            code: 'WRONG_PORTAL',
          });
          return;
        }
        res.status(401).json({ error: 'Invalid username/email or password.' });
        return;
      }

      if (result.account.mfaEnabled) {
        const challenge = issuePortalMfaChallengeToken(result.account);
        setPortalMfaChallengeCookie(req, res, challenge.token);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).json({
          mfaRequired: true,
          role: result.account.role,
          expiresAt: challenge.expiresAt,
        });
        return;
      }

      const session = await issuePortalToken(activeRuntime, result.account);
      setPortalSessionCookie(req, res, session.token);
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        account: result.account,
        role: result.account.role,
        expiresAt: session.expiresAt,
      });
    });
  }

  app.post('/api/portal/staff/login', handlePortalRoleLogin('staff'));
  app.post('/api/portal/doctor/login', handlePortalRoleLogin('doctor'));
  app.post('/api/portal/admin/login', handlePortalRoleLogin('admin'));

  app.post('/api/portal/mfa/verify', asyncHandler(async (req: Request, res: Response) => {
    if (hasCrossOriginCookieCsrfRisk(req, 'cookie')) {
      res.status(403).json({ error: 'Cross-origin MFA verification requests are not allowed.' });
      return;
    }

    const challenge = parsePortalMfaChallengeCookie(req);
    if (!challenge) {
      clearPortalMfaChallengeCookie(req, res);
      res.status(401).json({ error: 'MFA verification challenge has expired. Please sign in again.' });
      return;
    }

    const rateKey = `portal-mfa-verify:${challenge.accountId}:${getClientIp(req)}`;
    if (
      !(await enforceEndpointRateLimit(
        res,
        rateKey,
        PORTAL_MFA_AUTH_WINDOW_MS,
        PORTAL_MFA_MAX_ATTEMPTS,
        'Too many MFA verification attempts. Please wait 15 minutes before retrying.',
      ))
    ) {
      return;
    }

    const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    if (!code) {
      res.status(400).json({ error: 'Enter your 6-digit authenticator code or a recovery code.' });
      return;
    }

    const mfaState = await activeRuntime.portals.getPortalAccountMfaState(challenge.accountId);
    if (!mfaState || !mfaState.mfaEnabled || !mfaState.totpSecretEnc) {
      clearPortalMfaChallengeCookie(req, res);
      res.status(401).json({ error: 'MFA session is no longer valid. Please sign in again.' });
      return;
    }

    const { encKey, recoveryMacKey } = getPortalMfaKeys();
    const secretBase32 = decryptTotpSecret(mfaState.totpSecretEnc, encKey);
    const totpCheck = verifyTotpCode({
      secretBase32,
      code,
      lastAcceptedStep: mfaState.totpLastStep,
    });

    if (totpCheck.valid) {
      await activeRuntime.portals.updatePortalAccountTotpLastStep(
        mfaState.accountId,
        totpCheck.acceptedStep,
      );
    } else {
      const recoveryCheck = verifyAndConsumeRecoveryCode(
        code,
        mfaState.recoveryHashes,
        recoveryMacKey,
      );
      if (!recoveryCheck.matched) {
        await activeRuntime.portals.appendPortalAccountAudit({
          actorAccountId: mfaState.accountId,
          actorName: mfaState.displayName,
          targetAccountId: mfaState.accountId,
          action: 'mfa_failed',
        });
        res.status(401).json({
          error: totpCheck.replayed
            ? 'This authenticator code has already been used. Wait for the next 30-second code.'
            : 'Invalid authenticator or recovery code.',
          code: totpCheck.replayed ? 'MFA_CODE_REPLAYED' : 'MFA_INVALID_CODE',
        });
        return;
      }

      await activeRuntime.withTransaction(async (tx) => {
        await tx.portals.consumePortalAccountRecoveryCode(
          mfaState.accountId,
          JSON.stringify(recoveryCheck.remainingHashes),
          tx,
        );
        await tx.portals.appendPortalAccountAudit(
          {
            actorAccountId: mfaState.accountId,
            actorName: mfaState.displayName,
            targetAccountId: mfaState.accountId,
            action: 'mfa_recovery_used',
          },
          tx,
        );
      });
    }

    const account = await activeRuntime.portals.getPortalAccountById(mfaState.accountId);
    if (!account) {
      clearPortalMfaChallengeCookie(req, res);
      res.status(401).json({ error: 'Portal account is no longer active.' });
      return;
    }

    clearPortalMfaChallengeCookie(req, res);
    const session = await issuePortalToken(activeRuntime, account);
    setPortalSessionCookie(req, res, session.token);
    res.setHeader('Cache-Control', 'no-store');
    res.status(200).json({
      account,
      role: account.role,
      expiresAt: session.expiresAt,
    });
  }));

  app.post(
    '/api/portal/mfa/setup',
    requirePortalAuth(activeRuntime, ['staff', 'doctor', 'admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const actor = (req as PortalAuthenticatedRequest).portalAccount;
      if (!actor) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }

      const secretBase32 = generateTotpSecretBase32();
      const { encKey } = getPortalMfaKeys();
      const encryptedPending = encryptTotpSecret(secretBase32, encKey);

      await activeRuntime.withTransaction(async (tx) => {
        await tx.portals.setPendingMfaSecret(actor.id, encryptedPending, tx);
        await tx.portals.appendPortalAccountAudit(
          {
            actorAccountId: actor.id,
            actorName: actor.displayName,
            targetAccountId: actor.id,
            action: 'mfa_setup_started',
          },
          tx,
        );
      });

      const otpauthUri = buildOtpAuthUri({
        issuer: 'Krishna Dental Clinic',
        accountName: actor.username,
        secretBase32,
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ secretBase32, otpauthUri });
    }),
  );

  app.post(
    '/api/portal/mfa/confirm',
    requirePortalAuth(activeRuntime, ['staff', 'doctor', 'admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const actor = (req as PortalAuthenticatedRequest).portalAccount;
      if (!actor) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }

      const rateKey = `portal-mfa-confirm:${actor.id}:${getClientIp(req)}`;
      if (
        !(await enforceEndpointRateLimit(
          res,
          rateKey,
          PORTAL_MFA_AUTH_WINDOW_MS,
          PORTAL_MFA_MAX_ATTEMPTS,
          'Too many MFA confirmation attempts. Please wait 15 minutes.',
        ))
      ) {
        return;
      }

      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
      const mfaState = await activeRuntime.portals.getPortalAccountMfaState(actor.id);
      if (!mfaState || !mfaState.pendingSecretEnc) {
        res.status(400).json({ error: 'Start MFA setup before confirming a code.' });
        return;
      }

      const { encKey, recoveryMacKey } = getPortalMfaKeys();
      const pendingBase32 = decryptTotpSecret(mfaState.pendingSecretEnc, encKey);
      const totpCheck = verifyTotpCode({ secretBase32: pendingBase32, code });
      if (!totpCheck.valid) {
        res.status(400).json({ error: 'Invalid 6-digit authenticator code. Please try again.' });
        return;
      }

      const recoveryCodes = generateRecoveryCodes(8);
      const recoveryHashes = recoveryCodes.map((c) => hashRecoveryCode(c, recoveryMacKey));
      const finalSecretEnc = encryptTotpSecret(pendingBase32, encKey);

      const updatedAccount = await activeRuntime.withTransaction(async (tx) => {
        const enabled = await tx.portals.enablePortalAccountMfa(
          actor.id,
          finalSecretEnc,
          JSON.stringify(recoveryHashes),
          tx,
        );
        await tx.portals.updatePortalAccountTotpLastStep(actor.id, totpCheck.acceptedStep, tx);
        await tx.portals.appendPortalAccountAudit(
          {
            actorAccountId: actor.id,
            actorName: actor.displayName,
            targetAccountId: actor.id,
            action: 'mfa_enabled',
          },
          tx,
        );
        return enabled;
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({
        mfaEnabled: true,
        account: updatedAccount,
        recoveryCodes,
      });
    }),
  );

  app.post(
    '/api/portal/mfa/disable',
    requirePortalAuth(activeRuntime, ['staff', 'doctor', 'admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      const actor = portalReq.portalAccount;
      if (!actor) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }

      if (
        actor.role === 'admin' &&
        isAdminMfaEnrollmentRequired({ isProduction: IS_PRODUCTION, env: process.env })
      ) {
        res.status(403).json({
          error: 'Administrator MFA cannot be disabled while ADMIN_MFA_REQUIRED is active.',
          code: 'ADMIN_MFA_ENROLLMENT_REQUIRED',
        });
        return;
      }

      const rateKey = `portal-mfa-disable:${actor.id}:${getClientIp(req)}`;
      if (
        !(await enforceEndpointRateLimit(
          res,
          rateKey,
          PORTAL_MFA_AUTH_WINDOW_MS,
          PORTAL_MFA_MAX_ATTEMPTS,
          'Too many MFA disable attempts. Please wait 15 minutes.',
        ))
      ) {
        return;
      }

      const currentPassword =
        typeof req.body?.currentPassword === 'string' ? req.body.currentPassword : '';
      const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';

      const passwordValid = await activeRuntime.portals.verifyPortalAccountPassword(
        actor.id,
        currentPassword,
      );
      if (!passwordValid) {
        res.status(401).json({ error: 'Current password is required to disable MFA.' });
        return;
      }

      const mfaState = await activeRuntime.portals.getPortalAccountMfaState(actor.id);
      if (!mfaState || !mfaState.mfaEnabled || !mfaState.totpSecretEnc) {
        res.status(400).json({ error: 'MFA is not currently enabled on this account.' });
        return;
      }

      const { encKey, recoveryMacKey } = getPortalMfaKeys();
      const secretBase32 = decryptTotpSecret(mfaState.totpSecretEnc, encKey);
      const totpCheck = verifyTotpCode({
        secretBase32,
        code,
        lastAcceptedStep: mfaState.totpLastStep,
      });
      const recoveryOk = totpCheck.valid
        ? true
        : verifyAndConsumeRecoveryCode(code, mfaState.recoveryHashes, recoveryMacKey).matched;

      if (!recoveryOk) {
        await activeRuntime.portals.appendPortalAccountAudit({
          actorAccountId: actor.id,
          actorName: actor.displayName,
          targetAccountId: actor.id,
          action: 'mfa_failed',
        });
        res.status(401).json({ error: 'Enter a valid authenticator or recovery code to disable MFA.' });
        return;
      }

      const updated = await activeRuntime.withTransaction(async (tx) => {
        const disabled = await tx.portals.disablePortalAccountMfa(actor.id, tx);
        await tx.portals.revokeAllPortalSessionsForAccount(
          actor.id,
          portalReq.portalSessionIdHash,
          tx,
        );
        await tx.portals.appendPortalAccountAudit(
          {
            actorAccountId: actor.id,
            actorName: actor.displayName,
            targetAccountId: actor.id,
            action: 'mfa_disabled',
          },
          tx,
        );
        return disabled;
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ mfaEnabled: false, account: updated });
    }),
  );

  app.post(
    '/api/portal/admin/accounts/:id/mfa/reset',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const admin = (req as PortalAuthenticatedRequest).portalAccount;
      if (!admin) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }

      const accountId = cleanText(req.params.id, 80);
      const target = await activeRuntime.portals.getPortalAccountById(accountId);
      if (!target || target.role === 'admin' || target.id === admin.id) {
        res.status(404).json({ error: 'Managed staff or doctor account not found.' });
        return;
      }

      const updated = await activeRuntime.withTransaction(async (tx) => {
        const disabled = await tx.portals.disablePortalAccountMfa(accountId, tx);
        await tx.portals.revokeAllPortalSessionsForAccount(accountId, undefined, tx);
        await tx.portals.appendPortalAccountAudit(
          {
            actorAccountId: admin.id,
            actorName: admin.displayName,
            targetAccountId: accountId,
            action: 'mfa_reset',
          },
          tx,
        );
        return disabled;
      });

      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ ok: true, account: updated });
    }),
  );

  app.post('/api/portal/logout', asyncHandler(async (req: Request, res: Response) => {
    const auth = extractPortalAuth(req);
    if (hasCrossOriginCookieCsrfRisk(req, auth?.source)) {
      res.status(403).json({ error: 'Cross-origin logout requests are not allowed.' });
      return;
    }

    let revoked = true;
    if (auth) {
      const decoded = parseVerifiedPortalTokenPayload(auth.token);
      if (decoded) {
        const sidHash = hashPortalSessionId(decoded.sid);
        await activeRuntime.portals.revokePortalSessionRecord(sidHash);
        if (await activeRuntime.portals.resolveActivePortalSession(sidHash)) {
          revoked = false;
        }
      }
    }

    clearPortalSessionCookie(req, res);
    res.setHeader('Cache-Control', 'no-store');
    if (!revoked) {
      res.status(500).json({ error: 'Failed to revoke portal session on the server.' });
      return;
    }
    res.status(200).json({ ok: true });
  }));

  app.get(
    '/api/portal/admin/accounts',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      const [accounts, audit] = await Promise.all([
        activeRuntime.portals.listPortalAccounts(),
        activeRuntime.portals.listPortalAccountAudit(),
      ]);
      res.status(200).json({ accounts, audit });
    }),
  );

  app.post(
    '/api/portal/admin/accounts',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const role = req.body?.role;
      const username = cleanText(req.body?.username, 60);
      const email = cleanText(req.body?.email, 120);
      const displayName = cleanText(req.body?.displayName, 80);
      const password = typeof req.body?.password === 'string' ? req.body.password : '';
      if (role !== 'staff' && role !== 'doctor') {
        res.status(400).json({ error: 'Account role must be staff or doctor.' });
        return;
      }
      if (username.length < 3 || !/^[a-zA-Z0-9._@-]+$/.test(username)) {
        res.status(400).json({ error: 'Username must be at least 3 characters and use letters, numbers, ".", "_", "-", or "@".' });
        return;
      }
      if (password.length < 12 || password.length > 128) {
        res.status(400).json({ error: 'Choose a password between 12 and 128 characters.' });
        return;
      }
      if (!displayName) {
        res.status(400).json({ error: 'Display name is required.' });
        return;
      }
      if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        res.status(400).json({ error: 'Enter a valid email address or leave the field blank.' });
        return;
      }
      const admin = (req as PortalAuthenticatedRequest).portalAccount;
      if (!admin) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }
      let account: PortalAccountPublic;
      try {
        account = await activeRuntime.withTransaction(async (tx) => {
          const created = await tx.portals.createManagedPortalAccount({
            role,
            username,
            email: email || undefined,
            displayName,
            password,
            permissions: defaultPortalPermissionsForRole(role),
          }, tx);
          await tx.portals.appendPortalAccountAudit({
            actorAccountId: admin.id,
            actorName: admin.displayName,
            targetAccountId: created.id,
            action: 'created',
          }, tx);
          return created;
        });
      } catch (err) {
        if (err instanceof UniqueConstraintError) {
          res.status(409).json({ error: 'That username or email is already in use.' });
          return;
        }
        throw err;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(201).json({ account });
    }),
  );

  app.patch(
    '/api/portal/admin/accounts/:id/permissions',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const accountId = cleanText(req.params.id, 80);
      const account = await activeRuntime.portals.getPortalAccountById(accountId);
      if (!account || account.role === 'admin') {
        res.status(404).json({ error: 'Managed staff or doctor account not found.' });
        return;
      }
      const patch: Partial<PortalAccountPublic['permissions']> = {};
      for (const key of ['canRecordPayments', 'canEditPayments', 'canRefundPayments', 'canManageAppointments'] as const) {
        if (req.body?.[key] !== undefined) {
          if (typeof req.body[key] !== 'boolean') {
            res.status(400).json({ error: 'Permission values must be true or false.' });
            return;
          }
          patch[key] = req.body[key];
        }
      }
      const admin = (req as PortalAuthenticatedRequest).portalAccount;
      if (!admin) {
        res.status(401).json({ error: 'Portal authentication required.' });
        return;
      }
      const updated = await activeRuntime.withTransaction(async (tx) => {
        const result = await tx.portals.updatePortalAccountPermissions(accountId, patch, tx);
        if (result) {
          await tx.portals.appendPortalAccountAudit({
            actorAccountId: admin.id,
            actorName: admin.displayName,
            targetAccountId: result.id,
            action: 'permissions_updated',
          }, tx);
        }
        return result;
      });
      if (!updated) {
        res.status(404).json({ error: 'Managed account not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ account: updated });
    }),
  );

  app.patch(
    '/api/portal/admin/accounts/:id/active',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (req: Request, res: Response) => {
      const accountId = cleanText(req.params.id, 80);
      const active = req.body?.active;
      const adminReq = req as PortalAuthenticatedRequest;
      if (typeof active !== 'boolean') {
        res.status(400).json({ error: 'Account active state must be true or false.' });
        return;
      }
      const account = await activeRuntime.portals.getPortalAccountById(accountId);
      if (!account || account.role === 'admin' || account.id === adminReq.portalAccount?.id || account.id.startsWith('acct-env-')) {
        res.status(400).json({ error: 'This managed account cannot be changed here.' });
        return;
      }
      await activeRuntime.withTransaction(async (tx) => {
        await tx.portals.setPortalAccountActive(accountId, active, tx);
        if (!active) {
          await tx.portals.appendPortalAccountAudit({
            actorAccountId: adminReq.portalAccount?.id ?? '',
            actorName: adminReq.portalAccount?.displayName ?? 'Administrator',
            targetAccountId: accountId,
            action: 'deactivated',
          }, tx);
        }
      });
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).json({ ok: true });
    }),
  );

  app.get(
    '/api/portal/admin/audit/accounts',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ audit: await activeRuntime.portals.listPortalAccountAudit() });
    }),
  );

  app.get(
    '/api/portal/admin/audit/appointments',
    requirePortalAuth(activeRuntime, ['admin']),
    asyncHandler(async (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ audit: await activeRuntime.portals.listAppointmentAudit() });
    }),
  );

  // --- Shared Staff & Doctor Appointments + Patient Summary APIs ---
  app.get(
    '/api/portal/appointments',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      const scopeParam = typeof req.query.scope === 'string' ? req.query.scope.trim() : 'day';
      const scope: 'day' | 'upcoming' | 'all' =
        scopeParam === 'upcoming' || scopeParam === 'all' ? scopeParam : 'day';

      const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const date = isValidIsoDate(dateParam) ? dateParam : getIstClock().todayIso;
      const baseUrl = resolvePublicBaseUrl(req);

      const clinicalMap = new Map<string, ClinicalRecord>();
      const [clinicalRecords, appointments] = await Promise.all([
        portalReq.portalAccount?.role === 'doctor'
          ? activeRuntime.portals.listClinicalRecordsForDate()
          : Promise.resolve([]),
        activeRuntime.bookings.listAppointments({ scope, date }),
      ]);
      for (const rec of clinicalRecords) {
        clinicalMap.set(rec.appointmentId, rec);
      }

      const billingMap = await activeRuntime.portals.getAppointmentBillingSnapshots(
        appointments.map((item) => item.id),
      );

      const items = appointments.map((item) => ({
        ...item,
        pdfDownloadUrl: `${baseUrl}/slip/${item.slipCode}/pdf`,
        billing: billingMap.get(item.id) ?? null,
        ...(portalReq.portalAccount?.role === 'doctor'
          ? { clinicalRecord: clinicalMap.get(item.id) ?? null }
          : {}),
      }));

      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({
        scope,
        date,
        todayIst: getIstClock().todayIso,
        appointments: items,
      });
    }),
  );

  app.post(
    '/api/portal/staff/appointments',
    requirePortalAuth(activeRuntime, ['staff']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      if (!portalReq.portalAccount?.permissions.canManageAppointments) {
        res.status(403).json({ error: 'Your staff account is not authorized to schedule appointments.' });
        return;
      }

      const istClock = getIstClock();
      const validated = validateBookingInput(req.body);
      if (!validated.ok) {
        res.status(400).json({ error: validated.error });
        return;
      }

      const input = validated.data;
      const scheduleCheck = validateClinicScheduleSlot(input.visitDate, input.timeSlot);
      if (!scheduleCheck.ok) {
        res.status(400).json({ error: scheduleCheck.error });
        return;
      }

      try {
        const stored = await activeRuntime.bookings.createAppointmentRecord({
          id: input.id,
          patientName: input.patientName,
          patientAge: input.patientAge,
          patientGender: input.patientGender,
          patientPhone: input.patientPhone,
          patientEmail: input.patientEmail,
          patientCity: input.patientCity,
          patientState: input.patientState,
          visitReason: input.visitReason,
          visitDate: input.visitDate,
          timeSlot: scheduleCheck.canonicalRangeLabel,
          slotStartMinutes: scheduleCheck.startMinutes,
          notes: input.notes,
          slipTtlMs: SLIP_TOKEN_TTL_MS,
        });

        const baseUrl = resolvePublicBaseUrl(req);
        const billing = await activeRuntime.portals.getAppointmentBillingSnapshot(stored.id);
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(201).json({
          appointment: {
            ...stored,
            pdfDownloadUrl: `${baseUrl}/slip/${stored.slipCode}/pdf`,
            billing,
          },
          todayIst: istClock.todayIso,
        });
      } catch (err) {
        if (err instanceof SlotConflictError) {
          const bookedSlotMinutes = await activeRuntime.bookings.getBookedSlotMinutesForDate(input.visitDate);
          res.status(409).json({
            error: 'This 30-minute slot is already booked. Pick an open slot instead.',
            code: 'SLOT_CONFLICT',
            bookedSlotMinutes,
          });
          return;
        }
        throw err;
      }
    }),
  );

  app.patch(
    '/api/portal/staff/appointments/:id',
    requirePortalAuth(activeRuntime, ['staff']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      if (!portalReq.portalAccount?.permissions.canManageAppointments) {
        res.status(403).json({ error: 'Your staff account is not authorized to manage appointments.' });
        return;
      }

      const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const status = req.body?.status;
      if (!id || (status !== 'confirmed' && status !== 'completed' && status !== 'cancelled')) {
        res.status(400).json({ error: 'Valid appointment ID and status are required.' });
        return;
      }

      try {
        const updated = await updateAppointmentStatusWithAudit(activeRuntime, id, status as AppointmentStatus, {
          actorId: portalReq.portalAccount.id,
          actorName: portalReq.portalAccount.displayName,
          actorRole: 'staff',
        });
        if (!updated) {
          res.status(404).json({ error: 'Appointment not found.' });
          return;
        }
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json({ appointment: updated });
      } catch (err) {
        if (err instanceof SlotConflictError) {
          res.status(409).json({ error: err.message });
          return;
        }
        throw err;
      }
    }),
  );

  app.get(
    '/api/portal/patients',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (_req: Request, res: Response) => {
      const patients = await activeRuntime.portals.listPatientSummaries();
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ patients });
    }),
  );

  // --- Doctor-Only Clinical Records Endpoints ---
  app.get(
    '/api/portal/doctor/clinical-records',
    requirePortalAuth(activeRuntime, ['doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const dateParam = typeof req.query.date === 'string' ? req.query.date.trim() : '';
      const date = isValidIsoDate(dateParam) ? dateParam : undefined;
      const records = await activeRuntime.portals.listClinicalRecordsForDate(date);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ records });
    }),
  );

  app.put(
    '/api/portal/doctor/clinical-records/:appointmentId',
    requirePortalAuth(activeRuntime, ['doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      if (!portalReq.portalAccount || !portalReq.portalAccount.permissions.canEditClinicalNotes) {
        res.status(403).json({ error: 'Account is not authorized to update clinical records.' });
        return;
      }

      const appointmentId = cleanText(req.params.appointmentId, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const chiefComplaint = cleanText(req.body?.chiefComplaint, 400);
      const clinicalNotes = cleanText(req.body?.clinicalNotes, 1500);
      const treatmentPlan = cleanText(req.body?.treatmentPlan, 800);
      const followUpRaw = typeof req.body?.followUpDate === 'string' ? req.body.followUpDate.trim() : '';

      if (!appointmentId) {
        res.status(400).json({ error: 'Valid appointment ID is required.' });
        return;
      }
      if (!chiefComplaint || !clinicalNotes) {
        res.status(400).json({ error: 'Chief complaint and clinical notes are required.' });
        return;
      }
      if (followUpRaw && !isValidIsoDate(followUpRaw)) {
        res.status(400).json({ error: 'Follow-up date must be in YYYY-MM-DD format.' });
        return;
      }

      const record = await activeRuntime.portals.upsertClinicalRecord({
        appointmentId,
        chiefComplaint,
        clinicalNotes,
        treatmentPlan,
        followUpDate: followUpRaw || undefined,
        actor: portalReq.portalAccount,
      });

      if (!record) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }

      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ record });
    }),
  );

  // --- Shared Payment Management & Immutable Audit Endpoints ---
  app.get(
    '/api/portal/appointments/:id/billing',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const billing = id ? await activeRuntime.portals.getAppointmentBillingSnapshot(id) : null;
      if (!billing) {
        res.status(404).json({ error: 'Appointment not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ billing });
    }),
  );

  app.get(
    '/api/portal/payments/summary',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const filters = parsePaymentFilterQuery(req.query);
      const summary = await activeRuntime.portals.summarizePayments(filters);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ summary });
    }),
  );

  app.get(
    '/api/portal/payments',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const filters = parsePaymentFilterQuery(req.query);
      const [payments, summary] = await Promise.all([
        activeRuntime.portals.listPaymentRecords(filters),
        activeRuntime.portals.summarizePayments(filters),
      ]);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ payments, summary });
    }),
  );

  app.get(
    '/api/portal/payments/:id/audit',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const payment = id ? await activeRuntime.portals.getPaymentById(id) : null;
      if (!payment) {
        res.status(404).json({ error: 'Payment receipt not found.' });
        return;
      }
      const audit = await activeRuntime.portals.getPaymentAuditTrail(id);
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ payment, audit });
    }),
  );

  app.get(
    '/api/portal/payments/:id',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const id = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const payment = id ? await activeRuntime.portals.getPaymentById(id) : null;
      if (!payment) {
        res.status(404).json({ error: 'Payment receipt not found.' });
        return;
      }
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).json({ payment });
    }),
  );

  app.post(
    '/api/portal/payments',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      const actor = portalReq.portalAccount;
      if (!actor || !actor.permissions.canRecordPayments) {
        res.status(403).json({
          error:
            actor?.role === 'doctor'
              ? 'Doctor accounts have read-only payment access unless payment recording permission is explicitly assigned.'
              : 'Your account is not authorized to record payments.',
          code: 'PAYMENT_WRITE_FORBIDDEN',
        });
        return;
      }

      const appointmentId = cleanText(req.body?.appointmentId, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const treatmentDescription = cleanText(req.body?.treatmentDescription, 200);
      const totalBill = Number(req.body?.totalBill);
      const amountPaid = Number(req.body?.amountPaid);
      const paymentMode = req.body?.paymentMode as PaymentMode;
      const paymentConfirmed = req.body?.paymentConfirmed === true;
      const markAsPending = req.body?.markAsPending === true;
      const transactionRef = cleanText(req.body?.transactionRef, 64);
      const paymentAtIso =
        typeof req.body?.paymentAt === 'string' ? req.body.paymentAt.trim() : undefined;
      const idempotencyKey =
        typeof req.body?.idempotencyKey === 'string'
          ? cleanText(req.body.idempotencyKey, 80)
          : undefined;

      if (!appointmentId) {
        res.status(400).json({ error: 'Select a valid appointment before recording payment.' });
        return;
      }

      try {
        const created = await activeRuntime.portals.createPaymentRecord({
          appointmentId,
          treatmentDescription,
          totalBill,
          amountPaid,
          paymentMode,
          paymentConfirmed,
          markAsPending,
          transactionRef,
          paymentAtIso,
          idempotencyKey,
          actor,
        });
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(201).json(created);
      } catch (err) {
        if (err instanceof DuplicatePaymentError) {
          res.status(409).json({
            error: err.message,
            code: 'DUPLICATE_PAYMENT',
            existingReceiptNumber: err.existingReceiptNumber,
            existingPayment: err.existingPayment,
          });
          return;
        }
        if (err instanceof PaymentValidationError) {
          res.status(err.code === 'APPOINTMENT_NOT_FOUND' ? 404 : 400).json({
            error: err.message,
            code: err.code,
          });
          return;
        }
        throw err;
      }
    }),
  );

  app.patch(
    '/api/portal/payments/:id',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      const actor = portalReq.portalAccount;
      if (!actor || !actor.permissions.canEditPayments) {
        res.status(403).json({
          error: 'Your account is not authorized to modify or correct recorded payments.',
          code: 'PAYMENT_EDIT_FORBIDDEN',
        });
        return;
      }

      const paymentId = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const reason = cleanText(req.body?.reason, 200);
      const paymentMode = req.body?.paymentMode as PaymentMode | undefined;
      const transactionRef =
        typeof req.body?.transactionRef === 'string' ? cleanText(req.body.transactionRef, 64) : undefined;
      const treatmentDescription =
        typeof req.body?.treatmentDescription === 'string'
          ? cleanText(req.body.treatmentDescription, 200)
          : undefined;

      if (!paymentId) {
        res.status(400).json({ error: 'Valid payment ID is required.' });
        return;
      }

      try {
        const updated = await activeRuntime.portals.correctPaymentRecord({
          paymentId,
          paymentMode,
          transactionRef,
          treatmentDescription,
          reason,
          actor,
        });
        if (!updated) {
          res.status(404).json({ error: 'Payment receipt not found.' });
          return;
        }
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json(updated);
      } catch (err) {
        if (err instanceof PaymentValidationError) {
          res.status(400).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }),
  );

  app.post(
    '/api/portal/payments/:id/refund',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    asyncHandler(async (req: Request, res: Response) => {
      const portalReq = req as PortalAuthenticatedRequest;
      const actor = portalReq.portalAccount;
      if (!actor || !actor.permissions.canRefundPayments) {
        res.status(403).json({
          error: 'Your account is not authorized to process payment refunds.',
          code: 'PAYMENT_REFUND_FORBIDDEN',
        });
        return;
      }

      const paymentId = cleanText(req.params.id, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const refundAmount = Number(req.body?.refundAmount);
      const reason = cleanText(req.body?.reason, 200);

      if (!paymentId) {
        res.status(400).json({ error: 'Valid payment ID is required.' });
        return;
      }

      try {
        const refunded = await activeRuntime.portals.processPaymentRefund({
          paymentId,
          refundAmount,
          reason,
          actor,
        });
        if (!refunded) {
          res.status(404).json({ error: 'Payment receipt not found.' });
          return;
        }
        res.setHeader('Cache-Control', 'private, no-store');
        res.status(200).json(refunded);
      } catch (err) {
        if (err instanceof PaymentValidationError) {
          res.status(400).json({ error: err.message, code: err.code });
          return;
        }
        throw err;
      }
    }),
  );

  app.delete(
    '/api/portal/payments/:id',
    requirePortalAuth(activeRuntime, ['staff', 'doctor']),
    (_req: Request, res: Response) => {
      res.status(403).json({
        error:
          'Payment records are immutable audit entries and cannot be deleted. Use an authorized refund or correction workflow instead.',
        code: 'PAYMENT_DELETE_FORBIDDEN',
      });
    },
  );

  const SLIP_READ_RATE_WINDOW_MS = 10 * 60 * 1000;
  const SLIP_READ_MAX_REQUESTS = Math.max(
    1,
    Number.parseInt(process.env.SLIP_READ_MAX_REQUESTS || '30', 10) || 30,
  );
  const SLIP_CANCEL_RATE_WINDOW_MS = 15 * 60 * 1000;
  const SLIP_CANCEL_MAX_REQUESTS = Math.max(
    1,
    Number.parseInt(process.env.SLIP_CANCEL_MAX_REQUESTS || '10', 10) || 10,
  );

  // Patient appointment slip page (with PDF download and cancel/free-slot action)
  app.get('/slip/:code', asyncHandler(async (req: Request, res: Response) => {
    if (
      !(await enforceEndpointRateLimit(
        res,
        `slip-read:${getClientIp(req)}`,
        SLIP_READ_RATE_WINDOW_MS,
        SLIP_READ_MAX_REQUESTS,
        'Too many appointment slip requests. Please wait a few minutes.',
      ))
    ) {
      return;
    }
    const code = typeof req.params.code === 'string' ? req.params.code : '';
    const appointment = await activeRuntime.bookings.getAppointmentBySlipCode(code);
    if (!appointment) {
      res.status(404).type('text/plain').send('Invalid or expired appointment slip link.');
      return;
    }

    const justCancelled = req.query.cancelled === '1';
    const confirmationUnavailable = req.query.confirmation === 'unavailable';
    res.setHeader('Cache-Control', 'private, no-store');
    res
      .status(200)
      .type('html')
      .send(renderAppointmentSlipHtml(appointment, { justCancelled, confirmationUnavailable }));
  }));

  // Direct PDF slip download (includes clickable cancel link to the slip page)
  app.get('/slip/:code/pdf', asyncHandler(async (req: Request, res: Response) => {
    if (
      !(await enforceEndpointRateLimit(
        res,
        `slip-read:${getClientIp(req)}`,
        SLIP_READ_RATE_WINDOW_MS,
        SLIP_READ_MAX_REQUESTS,
        'Too many appointment slip requests. Please wait a few minutes.',
      ))
    ) {
      return;
    }
    const code = typeof req.params.code === 'string' ? req.params.code : '';
    const booking = await activeRuntime.bookings.resolveSlipCode(code);
    if (!booking) {
      res.status(404).type('text/plain').send('Invalid or expired appointment slip link.');
      return;
    }
    const baseUrl = resolvePublicBaseUrl(req);
    const slipPageUrl = `${baseUrl}/slip/${encodeURIComponent(code)}`;
    await sendAppointmentSlipPdf(res, booking, slipPageUrl);
  }));

  // Patient self-cancel confirmation page (GET never mutates state)
  app.get('/slip/:code/cancel', asyncHandler(async (req: Request, res: Response) => {
    if (
      !(await enforceEndpointRateLimit(
        res,
        `slip-read:${getClientIp(req)}`,
        SLIP_READ_RATE_WINDOW_MS,
        SLIP_READ_MAX_REQUESTS,
        'Too many appointment slip requests. Please wait a few minutes.',
      ))
    ) {
      return;
    }
    const code = typeof req.params.code === 'string' ? req.params.code : '';
    const appointment = await activeRuntime.bookings.getAppointmentBySlipCode(code);
    if (!appointment) {
      res.status(404).type('text/plain').send('Invalid or expired appointment slip link.');
      return;
    }
    res.setHeader('Cache-Control', 'private, no-store');
    res
      .status(200)
      .type('html')
      .send(renderAppointmentSlipHtml(appointment, { confirmCancelMode: true }));
  }));

  // Patient self-cancel action (POST frees the 30-minute slot immediately)
  app.post('/slip/:code/cancel', asyncHandler(async (req: Request, res: Response) => {
    if (
      !(await enforceEndpointRateLimit(
        res,
        `slip-cancel:${getClientIp(req)}`,
        SLIP_CANCEL_RATE_WINDOW_MS,
        SLIP_CANCEL_MAX_REQUESTS,
        'Too many cancellation attempts. Please wait a few minutes.',
      ))
    ) {
      return;
    }
    if (!isSameOriginPost(req)) {
      res.status(403).type('text/plain').send('Cross-origin cancellation requests are not allowed.');
      return;
    }

    const code = typeof req.params.code === 'string' ? req.params.code : '';
    const cancellationResult = await activeRuntime.withTransaction(async (tx) => {
      const before = await tx.bookings.getAppointmentBySlipCode(code, Date.now(), tx);
      if (!before) return null;
      const cancelled = await tx.bookings.cancelAppointmentBySlipCode(code, Date.now(), tx);
      if (!cancelled) return null;
      const cancelledNow = before.status !== cancelled.status;
      if (cancelledNow) {
        await tx.portals.appendAppointmentAudit({
          appointmentId: cancelled.id,
          action: 'cancelled',
          previousStatus: before.status,
          nextStatus: cancelled.status,
          actorId: 'patient-slip-link',
          actorName: 'Patient self-service cancellation',
          actorRole: 'patient',
        });
      }
      return { appointment: cancelled, cancelledNow };
    });
    if (!cancellationResult) {
      res.status(404).type('text/plain').send('Invalid or expired appointment slip link.');
      return;
    }

    let confirmationUnavailable = false;
    if (cancellationResult.cancelledNow) {
      const { appointment } = cancellationResult;
      const baseUrl = resolvePublicBaseUrl(req);
      const slipPageUrl = `${baseUrl}/slip/${encodeURIComponent(code)}`;
      const cancellationMessage = [
        `Krishna Dental Clinic: your appointment (Ref ${appointment.id.toUpperCase()}) has been cancelled.`,
        'The appointment slot has been released. If you did not request this, please call the clinic.',
        `Phone: ${CLINIC_PDF_META.phoneDisplay} / ${CLINIC_PDF_META.alternatePhoneDisplay}`,
      ].join('\n');
      const [patientDelivery, patientEmailSent] = await Promise.all([
        sendWhatsAppToRecipient({
          recipientDigits: `91${appointment.patientPhone}`,
          bodyText: cancellationMessage,
        }),
        sendPatientAppointmentNotificationEmail({
          appointmentId: appointment.id,
          patientEmail: appointment.patientEmail,
          visitDate: appointment.visitDate,
          timeSlot: appointment.timeSlot,
          slipUrl: slipPageUrl,
          cancelled: true,
        }),
      ]);
      confirmationUnavailable = !patientDelivery.sent && !patientEmailSent;
    }

    res.setHeader('Cache-Control', 'private, no-store');
    const confirmationQuery = confirmationUnavailable ? '&confirmation=unavailable' : '';
    res.redirect(303, `/slip/${encodeURIComponent(code)}?cancelled=1${confirmationQuery}`);
  }));

  app.get('/api/appointments/slip.pdf', asyncHandler(async (req: Request, res: Response) => {
    if (
      !(await enforceEndpointRateLimit(
        res,
        `slip-read:${getClientIp(req)}`,
        SLIP_READ_RATE_WINDOW_MS,
        SLIP_READ_MAX_REQUESTS,
        'Too many appointment slip requests. Please wait a few minutes.',
      ))
    ) {
      return;
    }
    const tokenParam = typeof req.query.token === 'string' ? req.query.token : '';
    const booking = verifySignedSlipToken(tokenParam);

    if (!booking) {
      res.status(400).type('text/plain').send('Invalid or expired appointment slip link.');
      return;
    }

    await sendAppointmentSlipPdf(res, booking);
  }));

  app.use('/api', (_req: Request, res: Response) => {
    res.status(404).json({ error: 'API route not found.' });
  });

  function renderHtmlWithSeo(rawHtml: string, req: Request): string {
    const baseUrl = resolvePublicBaseUrl(req);
    let html = rawHtml.replaceAll('__PUBLIC_APP_URL__', baseUrl);
    if (
      req.path === '/desk' ||
      req.path.startsWith('/desk/') ||
      req.path === '/portals' ||
      req.path.startsWith('/portals/') ||
      req.path === '/staff' ||
      req.path.startsWith('/staff/') ||
      req.path === '/doctor' ||
      req.path.startsWith('/doctor/') ||
      req.path === '/admin' ||
      req.path.startsWith('/admin/')
    ) {
      html = html.replace(
        /<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i,
        '<meta name="robots" content="noindex,nofollow" />',
      );
    }
    return html;
  }

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'custom',
    });
    app.use(vite.middlewares);
    app.get('*', async (req: Request, res: Response, next: NextFunction) => {
      try {
        const template = fs.readFileSync(path.resolve(__dirname, 'index.html'), 'utf8');
        const transformed = await vite.transformIndexHtml(req.originalUrl, template);
        res.setHeader('Cache-Control', 'no-store');
        res.status(200).type('html').send(renderHtmlWithSeo(transformed, req));
      } catch (err) {
        next(err);
      }
    });
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const distAssetsDir = path.join(distDir, 'assets');
    const indexHtmlTemplate = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    assertBuiltHtmlMatchesRuntimeUrl(indexHtmlTemplate, {
      runtimePublicAppUrl: AUTHORITATIVE_PUBLIC_APP_URL,
      isProduction: IS_PRODUCTION,
    });
    app.use(
      express.static(distDir, {
        index: false,
        setHeaders: (res, filePath) => {
          const resolved = path.resolve(filePath);
          const inAssetsDir =
            resolved.startsWith(`${distAssetsDir}${path.sep}`) || resolved === distAssetsDir;
          if (inAssetsDir && HASHED_ASSET_FILENAME_RE.test(path.basename(resolved))) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
            return;
          }
          res.setHeader('Cache-Control', 'public, max-age=3600, must-revalidate');
        },
      }),
    );
    app.get('*', (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.status(200).type('html').send(renderHtmlWithSeo(indexHtmlTemplate, req));
    });
  }

  // Centralized error handler: logs safe redacted route templates only; never exposes stack traces or tokens
  app.use(createCentralizedErrorHandler());

  const server = await new Promise<ReturnType<typeof app.listen>>((resolve, reject) => {
    const httpServer = app.listen(PORT, HOST, () => {
      httpServer.removeListener('error', onStartupError);
      const formattedHost = HOST.includes(':') ? `[${HOST}]` : HOST;
      console.log(`Krishna Dental Clinic server listening on http://${formattedHost}:${PORT}`);
      resolve(httpServer);
    });
    const onStartupError = (err: Error) => {
      reject(err);
    };
    httpServer.once('error', onStartupError);
  });

  const shutdownBudget = resolveShutdownBudget(process.env);
  let shutdownPromise: Promise<void> | null = null;

  function shutdownGracefully(signal: string, exitCode = 0): Promise<void> {
    if (shutdownPromise) {
      return shutdownPromise;
    }

    isShuttingDown = true;
    retentionScheduler?.stop();
    retentionScheduler = null;
    console.log(
      `[SHUTDOWN] Received ${signal}. Draining active HTTP requests... (overallBudget=${shutdownBudget.overallDeadlineMs}ms)`,
    );

    shutdownPromise = executeGracefulShutdown({
      budget: shutdownBudget,
      provider: activeRuntime.provider,
      closeHttpServer: (onClosed) => {
        server.close(onClosed);
      },
      closeIdleHttpConnections: () => {
        if (typeof server.closeIdleConnections === 'function') {
          server.closeIdleConnections();
        }
      },
      forceCloseAllHttpConnections: () => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      },
      closeRateLimiter: rateLimiterRuntime
        ? () => rateLimiterRuntime!.rateLimiter.close()
        : undefined,
      closeDatabase: (remainingBudgetMs) =>
        activeRuntime.close(
          activeRuntime.provider === 'postgres' ? remainingBudgetMs : undefined,
        ),
    }).then((report) => {
      const hadErrorOrTimeout =
        report.forced ||
        report.overallTimedOut ||
        report.httpTimedOut ||
        report.redisTimedOut ||
        report.dbTimedOut ||
        !report.dbClosed;
      process.exit(hadErrorOrTimeout ? 1 : exitCode);
    });

    return shutdownPromise;
  }

  process.on('SIGTERM', () => {
    void shutdownGracefully('SIGTERM', 0);
  });

  process.on('SIGINT', () => {
    void shutdownGracefully('SIGINT', 0);
  });

  process.on('unhandledRejection', (reason: unknown) => {
    const safeName = reason instanceof Error ? reason.name : 'UnhandledRejection';
    console.error(`[PROCESS ERROR] Unhandled promise rejection (${safeName})`);
  });

  process.on('uncaughtException', (err: unknown) => {
    const safeName = err instanceof Error ? err.name : 'UncaughtException';
    console.error(`[PROCESS ERROR] Uncaught exception (${safeName}); initiating shutdown.`);
    void shutdownGracefully('uncaughtException', 1);
  });

  return {
    app,
    server,
    runtime: activeRuntime,
    shutdownGracefully,
  };
  } catch (err) {
    retentionScheduler?.stop();
    retentionScheduler = null;
    if (rateLimiterRuntime) {
      await rateLimiterRuntime.rateLimiter.close().catch(() => {});
    }
    if (runtime) {
      try {
        const dbResult = await runtime.close();
        if (runtime.provider === 'sqlite') {
          if (dbResult.checkpointed) {
            console.error(
              `[STARTUP CLEANUP] Database closed after startup failure (walCheckpointed=true, dbClosed=${dbResult.closed})`,
            );
          } else {
            console.error(
              `[STARTUP CLEANUP] Database closed after startup failure (walCheckpointed=false, walBusy=${Boolean(dbResult.walBusy)}, walRemainingBytes=${dbResult.walRemainingBytes ?? 'unknown'}, dbClosed=${dbResult.closed})`,
            );
          }
        } else {
          console.error(
            `[STARTUP CLEANUP] Database closed after startup failure (provider=${runtime.provider}, dbClosed=${dbResult.closed}, timedOut=${Boolean(dbResult.timedOut)})`,
          );
        }
      } catch (closeErr) {
        const safeName = closeErr instanceof Error ? closeErr.name : 'DatabaseCloseError';
        console.error(`[STARTUP CLEANUP] Failed to close database runtime (${safeName})`);
      }
    }
    throw err;
  }
}

const isMainEntrypoint =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMainEntrypoint) {
  startServer().catch((err) => {
    console.error(formatSanitizedStartupError(err));
    process.exit(1);
  });
}
