export const BUILD_PUBLIC_APP_URL_META_NAME = 'kdc-build-public-app-url';

export interface ValidatePublicAppUrlOptions {
  requireInProduction?: boolean;
  isProduction?: boolean;
  context?: 'runtime' | 'build';
}

/**
 * Validates and normalizes `PUBLIC_APP_URL` to a strict canonical origin (`scheme://host[:port]`).
 * Throws a clear configuration/security error on malformed URLs, credentials, paths, or query/hash fragments.
 */
export function validatePublicAppUrl(
  raw: string | undefined,
  options: ValidatePublicAppUrlOptions = {},
): string | null {
  const isProduction = options.isProduction ?? false;
  const requireInProduction = options.requireInProduction ?? options.context !== 'build';
  const context = options.context ?? 'runtime';
  const trimmed = raw?.trim() ?? '';

  if (!trimmed) {
    if (requireInProduction && isProduction) {
      throw new Error(
        '[SECURITY] Required production environment variable PUBLIC_APP_URL is missing. Set it to a valid HTTPS origin (for example, https://your-clinic-domain.example).',
      );
    }
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('[SECURITY] PUBLIC_APP_URL is malformed and cannot be parsed as a URL.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('[SECURITY] PUBLIC_APP_URL must not contain embedded credentials.');
  }

  if (context === 'runtime' && isProduction) {
    if (parsed.protocol !== 'https:') {
      throw new Error('[SECURITY] PUBLIC_APP_URL must use https:// in production.');
    }
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('[SECURITY] PUBLIC_APP_URL must use http:// or https://.');
  }

  if (!parsed.hostname) {
    throw new Error('[SECURITY] PUBLIC_APP_URL must include a valid hostname.');
  }

  if (parsed.search || parsed.hash) {
    throw new Error(
      '[SECURITY] PUBLIC_APP_URL must be a pure origin and must not include query parameters or hash fragments.',
    );
  }

  if (parsed.pathname !== '' && parsed.pathname !== '/') {
    throw new Error(
      '[SECURITY] PUBLIC_APP_URL must not include a URL path; specify only the root origin.',
    );
  }

  return parsed.origin;
}

function escapeMetaContent(origin: string): string {
  return origin
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Replaces `__PUBLIC_APP_URL__` placeholders at Vite build time only when `buildOrigin` is provided,
 * and embeds an explicit marker meta tag so `server.ts` can fail loudly at startup if the baked
 * canonical origin conflicts with the runtime `PUBLIC_APP_URL`.
 */
export function injectBuildPublicUrlIntoHtml(html: string, buildOrigin: string | null): string {
  if (!buildOrigin) {
    return html;
  }
  const replaced = html.replaceAll('__PUBLIC_APP_URL__', buildOrigin);
  if (replaced.includes(`name="${BUILD_PUBLIC_APP_URL_META_NAME}"`)) {
    return replaced;
  }
  const metaTag = `    <meta name="${BUILD_PUBLIC_APP_URL_META_NAME}" content="${escapeMetaContent(buildOrigin)}" />`;
  if (replaced.includes('</head>')) {
    return replaced.replace('</head>', `${metaTag}\n  </head>`);
  }
  return `${metaTag}\n${replaced}`;
}

export interface HtmlBuiltOriginInspection {
  metaOrigin: string | null;
  canonicalOrigin: string | null;
  hasRuntimePlaceholder: boolean;
}

export function inspectHtmlBuiltOrigin(html: string): HtmlBuiltOriginInspection {
  const metaMatch = html.match(
    new RegExp(
      `<meta\\s+name=["']${BUILD_PUBLIC_APP_URL_META_NAME}["']\\s+content=["']([^"']+)["']`,
      'i',
    ),
  );
  const canonicalMatch = html.match(
    /<link\s+[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)["']/i,
  );

  let metaOrigin: string | null = null;
  if (metaMatch?.[1]) {
    try {
      metaOrigin = new URL(metaMatch[1]).origin;
    } catch {
      metaOrigin = metaMatch[1].trim();
    }
  }

  let canonicalOrigin: string | null = null;
  const canonicalHref = canonicalMatch?.[1]?.trim() ?? '';
  if (canonicalHref && !canonicalHref.includes('__PUBLIC_APP_URL__')) {
    try {
      canonicalOrigin = new URL(canonicalHref).origin;
    } catch {
      canonicalOrigin = canonicalHref;
    }
  }

  return {
    metaOrigin,
    canonicalOrigin,
    hasRuntimePlaceholder: html.includes('__PUBLIC_APP_URL__'),
  };
}

/**
 * Ensures runtime `PUBLIC_APP_URL` and any origin baked into `dist/index.html` agree so
 * `<link rel="canonical">`, OpenGraph, JSON-LD, `/robots.txt`, and `/sitemap.xml` cannot diverge.
 */
export function assertBuiltHtmlMatchesRuntimeUrl(
  html: string,
  options: { runtimePublicAppUrl: string | null; isProduction: boolean },
): void {
  const inspected = inspectHtmlBuiltOrigin(html);
  const bakedOrigin = inspected.metaOrigin ?? inspected.canonicalOrigin;

  if (bakedOrigin) {
    if (!options.runtimePublicAppUrl) {
      throw new Error(
        `[CONFIG] Built dist/index.html contains a baked canonical origin (${bakedOrigin}), but runtime PUBLIC_APP_URL is unset.`,
      );
    }
    if (bakedOrigin !== options.runtimePublicAppUrl) {
      throw new Error(
        `[CONFIG] Built dist/index.html canonical origin (${bakedOrigin}) does not match runtime PUBLIC_APP_URL (${options.runtimePublicAppUrl}). Rebuild with PUBLIC_APP_URL unset for runtime injection, or rebuild with PUBLIC_APP_URL=${options.runtimePublicAppUrl}.`,
      );
    }
  }

  if (options.isProduction && !options.runtimePublicAppUrl) {
    throw new Error(
      '[SECURITY] Required production environment variable PUBLIC_APP_URL is missing. Set it to a valid HTTPS origin (for example, https://your-clinic-domain.example).',
    );
  }
}
