import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PRIVATE_NO_STORE_CACHE_CONTROL,
  PUBLIC_SSR_CACHE_CONTROL,
  applyCacheControlHeaders,
  isAllowlistedPublicSsrPath,
} from '../src/cache-control.ts';

function setHeader(response, name, value) {
  try {
    response.headers.set(name, value);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function runPolicy({
  path = '/',
  requestUrl,
  method = 'GET',
  headers = {},
  status = 200,
  responseHeaders = {},
  locals = null,
  cookies = null,
  sessionCookiesCount = 0,
  immutable = false,
} = {}) {
  const fullUrl = requestUrl ?? `https://dinkuskit.com${path}`;
  const url = new URL(fullUrl);
  const request = new Request(url, { method, headers });
  const body = status === 204 || status === 304 ? null : 'ok';
  let response = new Response(body, { status, headers: responseHeaders });
  if (immutable) {
    // Response.redirect / Response.json-like immutable headers throw on .headers.set()
    const origSet = response.headers.set.bind(response.headers);
    response.headers.set = () => {
      throw new TypeError('immutable headers');
    };
    void origSet;
  }
  return applyCacheControlHeaders(
    { request, url, locals, cookies, sessionCookiesCount },
    response,
    setHeader,
  );
}

test('isAllowlistedPublicSsrPath admits only explicit public marketing and docs SSR paths', () => {
  for (const path of [
    '/',
    '/getting-started',
    '/getting-started/',
    '/terms',
    '/docs/start-here',
    '/docs/store-owners/test-order',
    '/docs/store-owners/test-order/',
    '/docs/reference/commerce',
    '/docs/markdown/store-owners/test-order.md',
    '/docs/search.json',
    '/llms.txt',
    '/llms-full.txt',
  ]) {
    assert.equal(isAllowlistedPublicSsrPath(path, `https://dinkuskit.com${path}`), true, `expected allowlisted: ${path}`);
  }

  for (const path of [
    '/start',
    '/404',
    '/docs',
    '/docs/',
    '/docs/mcp',
    '/docs/markdown',
    '/docs/markdown/',
    '/docs/markdown/store-owners/test-order',
    '/docs/search.json/',
    '/llms.txt/',
    '/llms-full.txt/',
    '/docs/markdown/test.md/',
    '/account',
    '/account/sign-in',
    '/account/sites',
    '/account/.well-known/jwks.json',
    '/api/auth/get-session',
    '/api/store-connections',
    '/_emdash',
    '/_emdash/admin',
    '/_emdash/api/settings',
    '/health',
    '/unknown-page',
    '//getting-started',
    '/docs/../account',
    '/docs/%2e%2e/account',
    '/docs/foo\\bar',
  ]) {
    assert.equal(isAllowlistedPublicSsrPath(path, `https://dinkuskit.com${path}`), false, `expected rejected: ${path}`);
  }

  assert.equal(isAllowlistedPublicSsrPath('/getting-started', 'https://dinkuskit.com//getting-started'), false);
});

test('applyCacheControlHeaders emits public cache headers for anonymous GET/HEAD 200 allowlisted routes', () => {
  for (const method of ['GET', 'HEAD']) {
    for (const path of [
      '/',
      '/getting-started',
      '/terms',
      '/docs/store-owners/test-order',
      '/docs/markdown/store-owners/test-order.md',
      '/docs/search.json',
      '/llms.txt',
      '/llms-full.txt',
      '/?utm_source=newsletter',
    ]) {
      const out = runPolicy({ path, method });
      assert.equal(out.headers.get('cache-control'), PUBLIC_SSR_CACHE_CONTROL, `${method} ${path}`);
    }
  }
});

test('applyCacheControlHeaders fails closed on non-GET/HEAD, non-200, non-allowlisted, cookie, auth, and Set-Cookie', () => {
  // Non-GET/HEAD methods
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const out = runPolicy({ path: '/', method });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, method);
  }

  // Non-200 statuses
  for (const status of [201, 301, 302, 303, 304, 308, 404, 500, 503]) {
    const out = runPolicy({ path: '/', status });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, `status ${status}`);
  }

  // Non-allowlisted routes without explicit Cache-Control
  for (const path of ['/account/sign-in', '/account/signup', '/api/account/organizations', '/_emdash/admin', '/404', '/docs']) {
    const out = runPolicy({ path });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, path);
  }

  // Cookie-bearing requests
  for (const cookie of [
    'dk-merchant.session_token=abc',
    'astro-session=xyz',
    'emdash-edit-mode=true',
    'any_cookie=1',
  ]) {
    const out = runPolicy({ path: '/', headers: { cookie } });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, cookie);
  }

  // Auth headers
  for (const headers of [
    { authorization: 'Bearer ec_pat_123' },
    { 'cf-access-jwt-assertion': 'jwt' },
    { 'cf-access-client-id': 'id' },
    { 'cf-access-client-secret': 'secret' },
  ]) {
    const out = runPolicy({ path: '/docs/store-owners/test-order', headers });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);
  }

  // Authenticated / preview locals & query params
  for (const locals of [
    { user: { id: 'u1', role: 50 } },
    { login: { userId: 'u1', email: 'a@example.test', sessionId: 's1' } },
    { merchant: { organizationId: 'org1' } },
    { __playgroundDb: {} },
  ]) {
    const out = runPolicy({ path: '/', locals });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);
  }

  for (const path of ['/?_preview=tok', '/?_edit=1', '/docs/start-here?preview=1']) {
    const out = runPolicy({ path });
    assert.equal(out.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, path);
  }

  // Set-Cookie on response, AstroCookies, or sessionCookies forces private, no-store even if route set public
  assert.equal(
    runPolicy({
      path: '/',
      responseHeaders: { 'set-cookie': 'a=b; Path=/', 'cache-control': 'public, max-age=3600' },
    }).headers.get('cache-control'),
    PRIVATE_NO_STORE_CACHE_CONTROL,
  );
  assert.equal(
    runPolicy({
      path: '/',
      cookies: { headers: () => ['a=b; Path=/'] },
    }).headers.get('cache-control'),
    PRIVATE_NO_STORE_CACHE_CONTROL,
  );
  assert.equal(
    runPolicy({
      path: '/',
      sessionCookiesCount: 1,
    }).headers.get('cache-control'),
    PRIVATE_NO_STORE_CACHE_CONTROL,
  );

  // Wildcard Vary fails closed; explicit Vary is preserved without corruption
  assert.equal(
    runPolicy({ path: '/', responseHeaders: { vary: '*' } }).headers.get('cache-control'),
    PRIVATE_NO_STORE_CACHE_CONTROL,
  );
  const cleanVary = runPolicy({ path: '/', responseHeaders: { vary: 'Accept-Encoding' } });
  assert.equal(cleanVary.headers.get('cache-control'), PUBLIC_SSR_CACHE_CONTROL);
  assert.equal(cleanVary.headers.get('vary'), 'Accept-Encoding');
});

test('applyCacheControlHeaders preserves explicit route Cache-Control headers and handles immutable responses', () => {
  assert.equal(
    runPolicy({ path: '/start', responseHeaders: { 'cache-control': 'private, no-store' } }).headers.get('cache-control'),
    'private, no-store',
  );
  assert.equal(
    runPolicy({ path: '/docs/start-here', responseHeaders: { 'cache-control': 'no-store' } }).headers.get('cache-control'),
    'no-store',
  );
  assert.equal(
    runPolicy({
      path: '/account/.well-known/jwks.json',
      headers: { cookie: 'dk-merchant.session_token=abc' },
      responseHeaders: { 'cache-control': 'public, max-age=60' },
    }).headers.get('cache-control'),
    'public, max-age=60',
  );
  assert.equal(
    runPolicy({ path: '/', immutable: true }).headers.get('cache-control'),
    PUBLIC_SSR_CACHE_CONTROL,
  );
});
