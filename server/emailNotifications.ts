export interface ResendEmailRequest {
  apiKey: string;
  from: string;
  to: string;
  subject: string;
  text: string;
  idempotencyKey?: string;
}

export type ResendEmailResult =
  | { sent: true; deduplicated?: boolean; attempts: number }
  | { sent: false; reason: 'http' | 'network' | 'invalid_config'; status?: number; attempts: number };

export interface ResendSendOptions {
  baseUrl?: string;
  maxRetries?: number;
  retryDelayMs?: number;
  dedupRegistry?: Set<string>;
}

const BASIC_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 50;

export function isDisallowedLocalSenderDomain(email: string): boolean {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  return domain === 'local' || domain.endsWith('.local') || domain === 'localhost' || domain.endsWith('.localhost');
}

export function resolveEmailFromAddress(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): string {
  const env = options.env ?? process.env;
  const configured = env.CLINIC_NOTIFY_FROM_EMAIL?.trim() ?? '';
  if (configured) return configured;
  return options.isProduction ? '' : 'appointments@krishnadentalclinic.local';
}

export function validateProductionEmailConfig(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): void {
  if (!options.isProduction) return;
  const env = options.env ?? process.env;
  const apiKey = env.RESEND_API_KEY?.trim() ?? '';
  if (!apiKey) return;

  const fromEmail = env.CLINIC_NOTIFY_FROM_EMAIL?.trim() ?? '';
  if (!fromEmail || !BASIC_EMAIL_RE.test(fromEmail) || isDisallowedLocalSenderDomain(fromEmail)) {
    throw new Error(
      '[EMAIL CONFIG] RESEND_API_KEY is configured in production, so CLINIC_NOTIFY_FROM_EMAIL must be a valid verified non-.local email address.',
    );
  }
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

export async function sendResendEmail(
  email: ResendEmailRequest,
  fetchImpl: typeof fetch = fetch,
  options: ResendSendOptions = {},
): Promise<ResendEmailResult> {
  if (
    !email.apiKey.trim() ||
    !BASIC_EMAIL_RE.test(email.from.trim()) ||
    !BASIC_EMAIL_RE.test(email.to.trim())
  ) {
    return { sent: false, reason: 'invalid_config', attempts: 0 };
  }

  const dedupKey = email.idempotencyKey?.trim();
  if (dedupKey && options.dedupRegistry?.has(dedupKey)) {
    return { sent: true, deduplicated: true, attempts: 0 };
  }

  const baseUrl = (options.baseUrl ?? process.env.RESEND_API_BASE_URL?.trim() ?? 'https://api.resend.com').replace(/\/+$/, '');
  const endpoint = `${baseUrl}/emails`;
  const maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_MAX_RETRIES);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS);

  let lastStatus: number | undefined;
  let lastReason: 'http' | 'network' = 'network';

  for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${email.apiKey.trim()}`,
        'Content-Type': 'application/json',
      };
      if (dedupKey) {
        headers['Idempotency-Key'] = dedupKey;
      }

      const response = await fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          from: email.from.trim(),
          to: [email.to.trim()],
          subject: email.subject,
          text: email.text,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (response.ok) {
        if (dedupKey && options.dedupRegistry) {
          if (options.dedupRegistry.size > 5000) {
            options.dedupRegistry.clear();
          }
          options.dedupRegistry.add(dedupKey);
        }
        return { sent: true, attempts: attempt };
      }

      lastStatus = response.status;
      lastReason = 'http';
      if (!isRetryableHttpStatus(response.status) || attempt > maxRetries) {
        return { sent: false, reason: 'http', status: response.status, attempts: attempt };
      }
    } catch {
      lastReason = 'network';
      if (attempt > maxRetries) {
        return { sent: false, reason: 'network', attempts: attempt };
      }
    }

    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs * attempt));
    }
  }

  return { sent: false, reason: lastReason, ...(lastStatus ? { status: lastStatus } : {}), attempts: maxRetries + 1 };
}

export function buildPatientAppointmentEmail(options: {
  clinicName: string;
  phone: string;
  reference: string;
  date: string;
  timeSlot: string;
  address: string;
  slipUrl: string;
  cancelled?: boolean;
}): { subject: string; text: string } {
  const subject = options.cancelled
    ? `Appointment cancelled — ${options.clinicName}`
    : `Appointment confirmed — ${options.clinicName}`;
  const stateLine = options.cancelled
    ? 'Your appointment has been cancelled and the time slot has been released.'
    : 'Your appointment is confirmed.';

  return {
    subject,
    text: [
      options.clinicName,
      '',
      stateLine,
      '',
      `Reference: ${options.reference}`,
      `Date: ${options.date}`,
      `Clinic-assigned time: ${options.timeSlot}`,
      `Clinic address: ${options.address}`,
      '',
      `Appointment slip: ${options.slipUrl}`,
      `For help, call ${options.phone}.`,
      '',
      'This email contains appointment logistics only. Contact the clinic if you need to change your appointment.',
    ].join('\n'),
  };
}
