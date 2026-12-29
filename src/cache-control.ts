export const PUBLIC_SSR_CACHE_CONTROL = 'public, max-age=60, s-maxage=300, stale-while-revalidate=3600';
export const PRIVATE_NO_STORE_CACHE_CONTROL = 'private, no-store';

const PUBLIC_SSR_EXACT_PATHS = new Set([
  '/',
  '/getting-started',
  '/terms',
  '/docs/search.json',
  '/llms.txt',
  '/llms-full.txt',
]);

const DOC_ARTICLE_PATH_RE = /^\/docs\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/;
const DOC_MARKDOWN_PATH_RE = /^\/docs\/markdown\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*\.md$/;
const PRIVATE_OR_NO_STORE_RE = /\bprivate\b/i;
const NO_STORE_RE = /\bno-store\b/i;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

export interface CacheControlContext {
  request: Request;
  url: URL;
  locals?: {
    user?: unknown;
    login?: unknown;
    merchant?: unknown;
    __playgroundDb?: unknown;
  } | null;
  cookies?: {
    headers?: () => Iterable<string>;
  } | null;
  sessionCookiesCount?: number;
}

function normalizeAllowlistCandidate(pathname: string): string | null {
  if (!pathname.startsWith('/')) return null;
  if (hasControlChar(pathname) || pathname.includes('\\') || pathname.includes('//') || pathname.includes('%')) {
    return null;
  }
  const segments = pathname.split('/');
  if (segments.some(segment => segment === '.' || segment === '..')) return null;
  if (pathname === '/') return '/';
  if (pathname.endsWith('/')) {
    const trimmed = pathname.replace(/\/+$/, '') || '/';
    // File-like endpoints (.json, .txt, .md) are exact paths without trailing slashes.
    if (/\.(?:json|txt|md)$/i.test(trimmed)) return null;
    return trimmed;
  }
  return pathname;
}

/**
 * Explicit fail-closed allowlist of public GET/HEAD marketing and documentation
 * SSR routes. Everything else (account, auth, API, admin, /start, /404,
 * redirects, and unknown paths) stays off this allowlist.
 */
export function isAllowlistedPublicSsrPath(pathname: string, requestUrl?: string): boolean {
  const candidates = [pathname];
  if (requestUrl) {
    try {
      candidates.push(new URL(requestUrl).pathname);
    } catch {
      return false;
    }
  }
  let normalized: string | null = null;
  for (const candidate of candidates) {
    const clean = normalizeAllowlistCandidate(candidate);
    if (!clean) return false;
    if (normalized !== null && clean !== normalized) return false;
    normalized = clean;
  }
  if (!normalized) return false;
  if (PUBLIC_SSR_EXACT_PATHS.has(normalized)) return true;
  if (
    normalized === '/docs'
    || normalized === '/docs/mcp'
    || normalized === '/docs/markdown'
    || normalized.startsWith('/docs/markdown/')
  ) {
    return DOC_MARKDOWN_PATH_RE.test(normalized);
  }
  return DOC_ARTICLE_PATH_RE.test(normalized);
}

function hasPendingAstroCookies(cookies: CacheControlContext['cookies']): boolean {
  if (!cookies || typeof cookies.headers !== 'function') return false;
  try {
    for (const _ of cookies.headers()) return true;
    return false;
  } catch {
    return true;
  }
}

function hasWildcardVary(response: Response): boolean {
  const vary = response.headers.get('vary');
  return typeof vary === 'string' && vary.split(',').some(token => token.trim() === '*');
}

function hasDisqualifyingRequestSignals(context: CacheControlContext): boolean {
  const { request, url, locals } = context;
  if (request.headers.get('cookie')?.trim()) return true;
  if (request.headers.get('authorization')?.trim()) return true;
  if (request.headers.get('cf-access-jwt-assertion')?.trim()) return true;
  if (request.headers.get('cf-access-client-id')?.trim()) return true;
  if (request.headers.get('cf-access-client-secret')?.trim()) return true;
  if (locals?.user || locals?.login || locals?.merchant || locals?.__playgroundDb) return true;
  if (url.searchParams.has('_preview') || url.searchParams.has('_edit') || url.searchParams.has('preview')) return true;
  return false;
}

/**
 * Applies edge-cache headers to allowlisted public SSR responses while failing
 * closed (`private, no-store`) for authenticated, cookie-bearing, Set-Cookie,
 * non-GET/HEAD, non-200, and non-allowlisted responses. Preserves any explicit
 * `Cache-Control` header already set by a route unless `Set-Cookie` is present.
 */
export function applyCacheControlHeaders(
  context: CacheControlContext,
  response: Response,
  setHeader: (response: Response, name: string, value: string) => Response,
): Response {
  const emitsCookie =
    response.headers.has('set-cookie')
    || (context.sessionCookiesCount ?? 0) > 0
    || hasPendingAstroCookies(context.cookies);

  const existing = response.headers.get('cache-control');
  if (emitsCookie) {
    if (existing && PRIVATE_OR_NO_STORE_RE.test(existing) && NO_STORE_RE.test(existing)) {
      return response;
    }
    return setHeader(response, 'Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
  }

  if (existing !== null) {
    return response;
  }

  const method = context.request.method.toUpperCase();
  const eligible =
    (method === 'GET' || method === 'HEAD')
    && response.status === 200
    && !hasWildcardVary(response)
    && !hasDisqualifyingRequestSignals(context)
    && isAllowlistedPublicSsrPath(context.url.pathname, context.request.url);

  return setHeader(
    response,
    'Cache-Control',
    eligible ? PUBLIC_SSR_CACHE_CONTROL : PRIVATE_NO_STORE_CACHE_CONTROL,
  );
}
