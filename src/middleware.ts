import { defineMiddleware } from 'astro:middleware';
import { isProtectedAccountPath, MerchantUnavailableError, safeAccountPath, seeOther, unavailableResponse } from './account/config.ts';
import { getMerchantEnv } from './account/bindings.ts';
import { createMerchantRuntime } from './account/auth.ts';
import { resolveLogin, resolveMerchantForLogin } from './account/session.ts';
import { applyCacheControlHeaders, PRIVATE_NO_STORE_CACHE_CONTROL } from './cache-control.ts';
import { canonicalRedirect } from './seo.ts';

const ASTRO_COOKIES_SYMBOL = Symbol.for('astro.cookies');

function copyAstroCookies(from: Response, to: Response): Response {
  const astroCookies = Reflect.get(from, ASTRO_COOKIES_SYMBOL);
  if (astroCookies !== undefined) Reflect.set(to, ASTRO_COOKIES_SYMBOL, astroCookies);
  return to;
}

function setHeaderSafe(response: Response, name: string, value: string): Response {
  try {
    response.headers.set(name, value);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(name, value);
    return copyAstroCookies(response, new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }));
  }
}

function applySeoHeaders(url: URL, response: Response): Response {
  let out = response;
  if (
    url.hostname.toLowerCase() === 'dinkuskit.com'
    && url.protocol === 'https:'
    && !out.headers.has('strict-transport-security')
  ) {
    out = setHeaderSafe(out, 'Strict-Transport-Security', 'max-age=31536000');
  }
  if (
    (url.pathname === '/account' || url.pathname.startsWith('/account/'))
    && !out.headers.has('x-robots-tag')
  ) {
    out = setHeaderSafe(out, 'X-Robots-Tag', 'noindex, nofollow');
  }
  return out;
}

export const onRequest = defineMiddleware(async (context, next) => {
  context.locals.merchant = null;
  context.locals.login = null;
  let sessionCookies: string[] = [];
  const finish = async (promise: Promise<Response> | Response) => {
    let response = applySeoHeaders(context.url, await promise);
    if (sessionCookies.length) {
      const headers = new Headers(response.headers);
      headers.set('Cache-Control', PRIVATE_NO_STORE_CACHE_CONTROL);
      for (const cookie of sessionCookies) headers.append('Set-Cookie', cookie);
      return copyAstroCookies(response, new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      }));
    }
    response = applyCacheControlHeaders({
      request: context.request,
      url: context.url,
      locals: context.locals as { user?: unknown; login?: unknown; merchant?: unknown; __playgroundDb?: unknown },
      cookies: context.cookies,
      sessionCookiesCount: sessionCookies.length,
    }, response, setHeaderSafe);
    return response;
  };
  if (context.request.method === 'GET' || context.request.method === 'HEAD') {
    const redirect = canonicalRedirect(context.url, context.request);
    if (redirect) return finish(Response.redirect(redirect.toString(), 308));
  }
  const { pathname } = context.url;
  // Better Auth owns /api/auth responses, and the public JWKS must not send merchant cookies.
  if (pathname !== '/account' && !pathname.startsWith('/account/')) return finish(next());
  if (pathname === '/account/.well-known/jwks.json') return finish(next());
  // This narrow surface authenticates the site's CMS user in its own handlers.
  if (pathname === '/account/organization-approvals' || pathname.startsWith('/account/organization-approvals/')) return finish(next());
  // Leave cookie writes on mutations to the route (e.g. logout must only clear the session).
  const forwardCookies = context.request.method === 'GET' || context.request.method === 'HEAD'
    ? (cookies: string[]) => { sessionCookies = cookies; }
    : undefined;
  try {
    const env = await getMerchantEnv();
    const runtime = createMerchantRuntime(env);
    context.locals.login = await resolveLogin(runtime.auth, env.MERCHANT_DB, context.request, forwardCookies);
    context.locals.merchant = await resolveMerchantForLogin(env.MERCHANT_DB, context.locals.login);
  } catch (error) {
    if (error instanceof MerchantUnavailableError) return finish(unavailableResponse('merchant_unavailable', context.request));
    throw error;
  }
  // Ship's sign-in answers Ship itself, signed in or not, and needs no selected business.
  if (context.url.pathname === '/account/ship-sign-in') return finish(next());
  if (isProtectedAccountPath(context.url.pathname) && !context.locals.merchant) {
    if (context.locals.login) {
      if (context.url.pathname === '/account' || context.url.pathname === '/account/logout') return finish(next());
      return finish(seeOther('/account?error=organization_required'));
    }
    const candidate = context.url.pathname + context.url.search;
    const continuation = safeAccountPath(candidate, '');
    if (continuation && continuation !== '/account') {
      return finish(seeOther(`/account/sign-in?callbackURL=${encodeURIComponent(continuation)}`));
    }
    return finish(seeOther('/account/sign-in'));
  }
  return finish(next());
});
