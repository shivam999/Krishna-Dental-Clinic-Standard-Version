import type { NextFunction, Request, Response } from 'express';
import { captureSafeException } from './sentryMonitoring.ts';

/**
 * Returns a redacted, parameter-template URL path safe for error logs.
 * Never reads req.originalUrl, req.url, req.query, or unredacted capability/record tokens.
 */
export function getSafeLogPath(req: Pick<Request, 'path' | 'baseUrl' | 'route'>): string {
  const matchedRoutePath =
    req.route && typeof (req.route as { path?: unknown }).path === 'string'
      ? `${req.baseUrl || ''}${(req.route as { path: string }).path}`
      : null;

  if (matchedRoutePath) {
    return matchedRoutePath.replace(/[?#].*$/, '');
  }

  const rawPath = (typeof req.path === 'string' ? req.path : '/').replace(/[?#].*$/, '');
  const normalizedPath = rawPath.replace(/\/{2,}/g, '/') || '/';

  if (/^\/slip(?:\/|$)/i.test(normalizedPath)) {
    const suffixMatch = normalizedPath.match(/^\/slip\/[^/]+(\/(?:pdf|cancel))?(?:\/|$)/i);
    if (suffixMatch) {
      return `/slip/:code${suffixMatch[1] ? suffixMatch[1].toLowerCase() : ''}`;
    }
    return '/slip';
  }

  if (/^\/api\/desk\/appointments\/[^/]+/i.test(normalizedPath)) {
    return '/api/desk/appointments/:id';
  }

  if (/^\/api\/portal\/payments\/[^/]+\/(refund|audit)(?:\/|$)/i.test(normalizedPath)) {
    const actionMatch = normalizedPath.match(/^\/api\/portal\/payments\/[^/]+\/(refund|audit)/i);
    return `/api/portal/payments/:id/${actionMatch ? actionMatch[1].toLowerCase() : ''}`;
  }

  if (/^\/api\/portal\/payments\/[^/]+/i.test(normalizedPath)) {
    return '/api/portal/payments/:id';
  }

  if (/^\/api\/portal\/staff\/appointments\/[^/]+/i.test(normalizedPath)) {
    return '/api/portal/staff/appointments/:id';
  }

  if (/^\/api\/portal\/appointments\/[^/]+\/billing/i.test(normalizedPath)) {
    return '/api/portal/appointments/:id/billing';
  }

  if (/^\/api\/portal\/doctor\/clinical-records\/[^/]+/i.test(normalizedPath)) {
    return '/api/portal/doctor/clinical-records/:appointmentId';
  }

  return normalizedPath;
}

export function createCentralizedErrorHandler(
  logError: (message: string) => void = (msg) => console.error(msg),
) {
  return (err: unknown, req: Request, res: Response, _next: NextFunction): void => {
    const safePath = getSafeLogPath(req);
    const errObj = err as { type?: string; status?: number; statusCode?: number; code?: string; name?: string };

    if (errObj?.statusCode === 503 && errObj?.code === 'RATE_LIMIT_UNAVAILABLE') {
      logError(`[RATE LIMITER] ${req.method} ${safePath} (RATE_LIMIT_UNAVAILABLE)`);
      if (!res.headersSent) {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Retry-After', '5');
        res.status(503).json({
          error: 'Rate-limiting protection is temporarily unavailable. Please try again shortly or call the clinic directly.',
          code: 'RATE_LIMIT_UNAVAILABLE',
        });
      }
      return;
    }

    if (errObj?.type === 'entity.parse.failed' || errObj?.type === 'entity.too.large') {
      const code = errObj.type === 'entity.too.large' ? 413 : 400;
      logError(`[HTTP ERROR] ${req.method} ${safePath} (${errObj.type})`);
      if (!res.headersSent) {
        res.setHeader('Cache-Control', 'no-store');
        res.status(code).json({
          error:
            errObj.type === 'entity.too.large'
              ? 'Request payload exceeds size limit.'
              : 'Invalid JSON request body.',
        });
      }
      return;
    }

    const safeName = err instanceof Error ? err.name : 'UnknownError';
    logError(`[HTTP ERROR] ${req.method} ${safePath} (${safeName})`);
    captureSafeException(err, { method: req.method, path: safePath, statusCode: 500 });

    if (res.headersSent) {
      return;
    }

    res.setHeader('Cache-Control', 'no-store');
    if (safePath.startsWith('/api') || safePath === '/healthz') {
      res.status(500).json({ error: 'Internal server error.' });
      return;
    }
    res.status(500).type('text/plain').send('Internal server error.');
  };
}

export interface SanitizedStartupError {
  name: string;
  code?: string;
  safeMessage: string;
  causeSafeMessage?: string;
  diagnostic?: string;
}

/**
 * Redacts connection URLs, passwords, tokens, JWTs, private keys, and certificates from
 * diagnostic log strings while keeping error context readable.
 */
export function sanitizeLogMessage(raw: string): string {
  if (!raw) return 'Unexpected startup failure.';

  return raw
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)/gi, '[REDACTED_PEM]')
    .replace(
      /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|sqlite):\/\/[^\s'"`\])>}]+/gi,
      '[REDACTED_CONNECTION_URL]',
    )
    .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^@\s]+)@/gi, '$1[REDACTED]:[REDACTED]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*\b/g, '[REDACTED_JWT]')
    .replace(
      /\b(password|passwd|pwd|passcode|secret|token|api[_-]?key|access[_-]?token|private[_-]?key|ca[_-]?cert|certificate|client[_-]?secret|authorization)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
      '$1$2[REDACTED]',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export function sanitizeStartupError(err: unknown): SanitizedStartupError {
  const errObj =
    err && typeof err === 'object'
      ? (err as {
          name?: unknown;
          code?: unknown;
          message?: unknown;
          syscall?: unknown;
          port?: unknown;
          address?: unknown;
          cause?: unknown;
        })
      : null;

  const causeObj =
    errObj?.cause && typeof errObj.cause === 'object'
      ? (errObj.cause as {
          code?: unknown;
          name?: unknown;
          message?: unknown;
          syscall?: unknown;
          port?: unknown;
          address?: unknown;
        })
      : null;

  const rawName =
    err instanceof Error && err.name
      ? err.name
      : typeof errObj?.name === 'string' && errObj.name
        ? errObj.name
        : 'StartupError';
  const name = rawName.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'StartupError';

  const rawCode =
    typeof errObj?.code === 'string' && errObj.code
      ? errObj.code
      : typeof causeObj?.code === 'string' && causeObj.code
        ? causeObj.code
        : undefined;
  const code = rawCode ? rawCode.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) : undefined;

  const rawMessage =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === 'string'
        ? errObj.message
        : typeof err === 'string'
          ? err
          : 'Unexpected startup failure.';

  const safeMessage = sanitizeLogMessage(rawMessage).slice(0, 500) || 'Unexpected startup failure.';

  const rawCauseMessage =
    errObj?.cause instanceof Error
      ? errObj.cause.message
      : typeof causeObj?.message === 'string'
        ? causeObj.message
        : undefined;
  const causeSafeMessage = rawCauseMessage
    ? sanitizeLogMessage(rawCauseMessage).slice(0, 300)
    : undefined;

  const syscallVal = errObj?.syscall ?? causeObj?.syscall;
  const portVal = errObj?.port ?? causeObj?.port;
  const addressVal = errObj?.address ?? causeObj?.address;

  const diagParts: string[] = [];
  if (typeof syscallVal === 'string' && /^[a-zA-Z0-9_.-]{1,32}$/.test(syscallVal)) {
    diagParts.push(`syscall=${syscallVal}`);
  }
  if (typeof portVal === 'number' && Number.isInteger(portVal) && portVal > 0) {
    diagParts.push(`port=${portVal}`);
  }
  if (typeof addressVal === 'string' && /^[a-fA-F0-9.:]{1,64}$/.test(addressVal)) {
    diagParts.push(`address=${addressVal}`);
  }

  return {
    name,
    ...(code ? { code } : {}),
    safeMessage,
    ...(causeSafeMessage ? { causeSafeMessage } : {}),
    ...(diagParts.length > 0 ? { diagnostic: diagParts.join(', ') } : {}),
  };
}

export function formatSanitizedStartupError(err: unknown): string {
  const sanitized = sanitizeStartupError(err);
  const codeTag = sanitized.code ? ` [${sanitized.code}]` : '';
  const causeTag = sanitized.causeSafeMessage ? `; cause=${sanitized.causeSafeMessage}` : '';
  const diagTag = sanitized.diagnostic ? ` (${sanitized.diagnostic})` : '';
  return `Failed to start server: ${sanitized.name}${codeTag}: ${sanitized.safeMessage}${causeTag}${diagTag}`;
}
