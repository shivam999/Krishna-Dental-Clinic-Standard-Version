import * as Sentry from '@sentry/node';
import { getSafeLogPath, sanitizeLogMessage } from './securityLogging.ts';

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const PHONE_RE = /(?:\+?\d[\d\s-]{8,14}\d)/g;
const SENSITIVE_KEY_RE =
  /(name|phone|mobile|email|patient|clinical|complaint|notes|treatment|address|city|state|token|secret|cookie|password|passcode|authorization|auth|slip|totp|recovery|key|dsn|body|payload)/i;

let sentryInitialized = false;

export function scrubPiiString(raw: string): string {
  if (!raw) return raw;
  const baseSanitized = sanitizeLogMessage(raw);
  return baseSanitized
    .replace(EMAIL_RE, '[REDACTED_EMAIL]')
    .replace(PHONE_RE, '[REDACTED_PHONE]')
    .replace(/\/slip\/[A-Za-z0-9_-]{6,}/gi, '/slip/:code');
}

function scrubUnknownValue(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[REDACTED_DEPTH]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return scrubPiiString(value);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => scrubUnknownValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = scrubUnknownValue(v, depth + 1);
      }
    }
    return out;
  }
  return '[REDACTED]';
}

export function scrubSentryBreadcrumb<T extends Sentry.Breadcrumb>(breadcrumb: T): T | null {
  const copy = { ...breadcrumb };
  if (typeof copy.message === 'string') {
    copy.message = scrubPiiString(copy.message);
  }
  if (copy.data && typeof copy.data === 'object') {
    const cleanData: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(copy.data)) {
      if (k === 'url' && typeof v === 'string') {
        try {
          const u = new URL(v, 'https://clinic.local');
          cleanData[k] = getSafeLogPath({ path: u.pathname, baseUrl: '', route: undefined });
        } catch {
          cleanData[k] = scrubPiiString(v);
        }
      } else if (SENSITIVE_KEY_RE.test(k)) {
        cleanData[k] = '[REDACTED]';
      } else {
        cleanData[k] = scrubUnknownValue(v, 1);
      }
    }
    copy.data = cleanData;
  }
  return copy;
}

export function scrubSentryEvent<T extends Sentry.Event>(event: T): T {
  const scrubbed = { ...event };
  delete scrubbed.user;

  if (typeof scrubbed.message === 'string') {
    scrubbed.message = scrubPiiString(scrubbed.message);
  }

  if (scrubbed.request) {
    const reqCopy = { ...scrubbed.request };
    delete reqCopy.cookies;
    delete reqCopy.data;
    delete reqCopy.query_string;

    if (typeof reqCopy.url === 'string') {
      try {
        const parsed = new URL(reqCopy.url, 'https://clinic.local');
        reqCopy.url = getSafeLogPath({ path: parsed.pathname, baseUrl: '', route: undefined });
      } catch {
        reqCopy.url = scrubPiiString(reqCopy.url);
      }
    }

    if (reqCopy.headers && typeof reqCopy.headers === 'object') {
      const safeHeaders: Record<string, string> = {};
      for (const [hKey, hVal] of Object.entries(reqCopy.headers)) {
        if (SENSITIVE_KEY_RE.test(hKey) || hKey.toLowerCase().includes('forwarded') || hKey.toLowerCase() === 'x-real-ip') {
          safeHeaders[hKey] = '[REDACTED]';
        } else if (typeof hVal === 'string') {
          safeHeaders[hKey] = scrubPiiString(hVal);
        }
      }
      reqCopy.headers = safeHeaders;
    }

    scrubbed.request = reqCopy;
  }

  if (scrubbed.exception?.values) {
    scrubbed.exception = {
      ...scrubbed.exception,
      values: scrubbed.exception.values.map((ex) => ({
        ...ex,
        value: typeof ex.value === 'string' ? scrubPiiString(ex.value) : ex.value,
      })),
    };
  }

  if (scrubbed.extra) {
    scrubbed.extra = scrubUnknownValue(scrubbed.extra) as Record<string, unknown>;
  }
  if (scrubbed.contexts) {
    scrubbed.contexts = scrubUnknownValue(scrubbed.contexts) as typeof scrubbed.contexts;
  }
  if (scrubbed.tags) {
    scrubbed.tags = scrubUnknownValue(scrubbed.tags) as Record<string, string>;
  }
  if (Array.isArray(scrubbed.breadcrumbs)) {
    scrubbed.breadcrumbs = scrubbed.breadcrumbs
      .map((b) => scrubSentryBreadcrumb(b))
      .filter((b): b is Sentry.Breadcrumb => b !== null);
  }

  return scrubbed;
}

export interface SentryInitResult {
  enabled: boolean;
  reason?: string;
}

export function initSentryMonitoring(options: {
  isProduction: boolean;
  env?: Record<string, string | undefined>;
}): SentryInitResult {
  const env = options.env ?? process.env;
  const dsn = env.SENTRY_DSN?.trim() ?? '';
  if (!dsn) {
    sentryInitialized = false;
    return { enabled: false, reason: 'SENTRY_DSN not configured' };
  }

  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch {
    sentryInitialized = false;
    throw new Error('[MONITORING] Invalid SENTRY_DSN URL format.');
  }

  if (options.isProduction && parsed.protocol !== 'https:') {
    sentryInitialized = false;
    throw new Error('[MONITORING] SENTRY_DSN must use https:// in production.');
  }

  Sentry.init({
    dsn,
    environment: env.SENTRY_ENVIRONMENT?.trim() || (options.isProduction ? 'production' : 'development'),
    release: env.SENTRY_RELEASE?.trim() || undefined,
    tracesSampleRate: 0,
    beforeSend(event) {
      return scrubSentryEvent(event);
    },
    beforeBreadcrumb(breadcrumb) {
      return scrubSentryBreadcrumb(breadcrumb);
    },
  });

  sentryInitialized = true;
  return { enabled: true };
}

export function isSentryMonitoringEnabled(): boolean {
  return sentryInitialized;
}

export function captureSafeException(
  err: unknown,
  context?: { method?: string; path?: string; statusCode?: number },
): void {
  if (!sentryInitialized) return;
  try {
    Sentry.withScope((scope) => {
      if (context?.method) scope.setTag('http.method', context.method);
      if (context?.path) scope.setTag('http.route', context.path);
      if (typeof context?.statusCode === 'number') {
        scope.setTag('http.status_code', String(context.statusCode));
      }
      Sentry.captureException(err);
    });
  } catch {
    // Monitoring failures must never disrupt request handling.
  }
}
