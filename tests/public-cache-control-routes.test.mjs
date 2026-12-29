import assert from 'node:assert/strict';
import test from 'node:test';
import { PRIVATE_NO_STORE_CACHE_CONTROL, PUBLIC_SSR_CACHE_CONTROL } from '../src/cache-control.ts';
import { createAuthenticatedEditor } from './helpers/emdash-editor.mjs';
import { request, signup, startCmsMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';

test('workerd public SSR routes emit safe edge Cache-Control and fail closed on auth, cookies, non-200, and private surfaces', async () => {
  const runtime = await startCmsMerchantTestRuntime();
  const cmsJar = new Map();
  try {
    // Before CMS seed, marketing pages return 503 and must never be publicly cached.
    const unseededHome = await request(runtime, new Map(), '/');
    assert.equal(unseededHome.status, 503);
    assert.equal(unseededHome.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    const editor = await createAuthenticatedEditor(runtime, cmsJar);
    assert.equal(editor.ok, true, `editor setup failed at ${editor.stage}`);

    // Unseeded /terms returns 503 and fails closed (private, no-store).
    const unseededTerms = await request(runtime, new Map(), '/terms');
    assert.equal(unseededTerms.status, 503);
    assert.equal(unseededTerms.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    // Create and publish a terms page via EmDash API so /terms returns 200.
    const createdTerms = await request(runtime, cmsJar, '/_emdash/api/content/pages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-emdash-request': '1' },
      body: JSON.stringify({
        slug: 'terms',
        status: 'draft',
        data: {
          title: 'Terms of Service',
          description: 'Account terms for DinkusKit.',
          layout: [{ _type: 'text_section', heading: 'Account terms', body: 'Test terms content.' }],
        },
      }),
    });
    assert.ok(createdTerms.status === 200 || createdTerms.status === 201, `create terms HTTP ${createdTerms.status}: ${await createdTerms.clone().text()}`);
    const termsJson = await createdTerms.json();
    const termsId = termsJson.data?.item?.id ?? termsJson.data?.id;
    assert.ok(termsId, 'created terms page id');
    const publishedTerms = await request(runtime, cmsJar, `/_emdash/api/content/pages/${termsId}/publish`, {
      method: 'POST',
      headers: { 'x-emdash-request': '1' },
    });
    assert.equal(publishedTerms.status, 200);

    // Publish one documentation article via EmDash API so docs HTML, Markdown, search.json, llms.txt, llms-full.txt return 200.
    const found = await (await request(runtime, cmsJar, '/_emdash/api/content/docs/test-order', {
      headers: { 'x-emdash-request': '1' },
    })).json();
    const entryId = found.data?.item?.id;
    assert.ok(entryId, 'seeded docs test-order entry exists');
    const published = await request(runtime, cmsJar, `/_emdash/api/content/docs/${entryId}/publish`, {
      method: 'POST',
      headers: { 'x-emdash-request': '1' },
    });
    assert.equal(published.status, 200);

    // 1. Anonymous GET & HEAD on allowlisted public SSR routes emit edge-cacheable Cache-Control and no Set-Cookie.
    for (const path of [
      '/',
      '/getting-started',
      '/terms',
      '/docs/store-owners/test-order',
      '/docs/markdown/store-owners/test-order.md',
      '/docs/search.json',
      '/llms.txt',
      '/llms-full.txt',
    ]) {
      for (const method of ['GET', 'HEAD']) {
        const res = await request(runtime, new Map(), path, { method });
        assert.equal(res.status, 200, `${method} ${path} status`);
        assert.equal(res.headers.get('cache-control'), PUBLIC_SSR_CACHE_CONTROL, `${method} ${path} Cache-Control`);
        assert.equal(res.headers.has('set-cookie'), false, `${method} ${path} no Set-Cookie`);
        if (method === 'GET' && path === '/docs/store-owners/test-order') {
          const html = await res.text();
          assert.equal(html.includes('docs-search-data'), false, 'docs HTML must not embed docs-search-data');
          assert.equal(html.includes('"canonicalUrl"'), false, 'docs HTML must not embed inline search corpus');
        } else if (method === 'GET' && path === '/docs/search.json') {
          assert.match(res.headers.get('content-type') ?? '', /^application\/json\b/i);
          assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
          const records = await res.json();
          assert.ok(Array.isArray(records) && records.length === 1);
          assert.equal(records[0].id, 'store-owners/test-order');
          assert.equal(records[0].url, '/docs/store-owners/test-order');
          assert.equal(records[0].canonicalUrl, 'https://dinkuskit.com/docs/store-owners/test-order');
          assert.match(records[0].text, /What counts as success/);
        } else {
          await res.body?.cancel();
        }
      }
    }

    // 2. Existing explicit Cache-Control headers on /robots.txt, /sitemap.xml, /start, /docs/mcp, and JWKS are preserved.
    assert.equal((await request(runtime, new Map(), '/robots.txt')).headers.get('cache-control'), 'public, max-age=3600');
    assert.equal((await request(runtime, new Map(), '/sitemap.xml')).headers.get('cache-control'), 'public, max-age=3600');
    assert.equal((await request(runtime, new Map(), '/start')).headers.get('cache-control'), 'private, no-store');
    assert.equal((await request(runtime, new Map(), '/docs/mcp')).headers.get('cache-control'), 'no-store');
    assert.equal((await request(runtime, new Map(), '/account/.well-known/jwks.json')).headers.get('cache-control'), 'public, max-age=60');

    // 3. Non-200 and non-GET/HEAD on public routes fail closed.
    const docsIndex = await request(runtime, new Map(), '/docs', { redirect: 'manual' });
    assert.equal(docsIndex.status, 302);
    assert.equal(docsIndex.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    for (const missing of ['/docs/start-here', '/docs/not-found', '/not-a-real-page']) {
      const res = await request(runtime, new Map(), missing);
      assert.equal(res.status, 404, missing);
      assert.equal(res.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, missing);
    }

    const postHome = await request(runtime, new Map(), '/', { method: 'POST' });
    assert.match(postHome.headers.get('cache-control') ?? '', /private.*no-store|no-store/);

    // 4. Authenticated CMS editor, authenticated merchant, arbitrary Cookie, Authorization, and _preview fail closed.
    const merchant = await signup(runtime, 'cache-merchant@example.test');
    const bogusCookieJar = new Map([['arbitrary_cookie', 'arbitrary_cookie=1']]);
    for (const [label, jar] of [['cms-editor', cmsJar], ['merchant', merchant.jar], ['arbitrary-cookie', bogusCookieJar]]) {
      for (const path of ['/', '/getting-started', '/docs/store-owners/test-order', '/docs/search.json', '/llms.txt']) {
        const res = await request(runtime, jar, path);
        assert.equal(res.status, 200, `${label} ${path}`);
        assert.equal(res.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL, `${label} ${path} must not be publicly cached`);
        await res.body?.cancel();
      }
    }

    const authHeaderRes = await request(runtime, new Map(), '/', {
      headers: { authorization: 'Bearer test-token' },
    });
    assert.equal(authHeaderRes.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    const previewRes = await request(runtime, new Map(), '/?_preview=invalid');
    assert.equal(previewRes.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    // 5. Account, API, and /_emdash routes all fail closed (never public).
    for (const [jar, path] of [
      [new Map(), '/account/sign-in'],
      [new Map(), '/account/signup'],
      [new Map(), '/account/recover'],
      [new Map(), '/account/check-email'],
      [merchant.jar, '/account'],
      [merchant.jar, '/account/sites'],
      [merchant.jar, '/api/auth/get-session'],
      [merchant.jar, '/api/account/organizations'],
      [cmsJar, '/_emdash/admin'],
      [cmsJar, '/_emdash/api/settings'],
    ]) {
      const headers = path.startsWith('/_emdash/api/') ? { 'x-emdash-request': '1' } : {};
      const res = await request(runtime, jar, path, { headers, redirect: 'manual' });
      const cc = res.headers.get('cache-control') ?? '';
      assert.match(cc, /\bno-store\b/i, `${path} must emit no-store (got ${cc})`);
      assert.doesNotMatch(cc, /\bpublic\b/i, `${path} must never emit public`);
      await res.body?.cancel();
    }
  } finally {
    await stopRuntime(runtime);
  }
});
