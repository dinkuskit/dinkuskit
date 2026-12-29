import assert from 'node:assert/strict';
import test from 'node:test';
import { PRIVATE_NO_STORE_CACHE_CONTROL, PUBLIC_SSR_CACHE_CONTROL } from '../src/cache-control.ts';
import { createAuthenticatedEditor } from './helpers/emdash-editor.mjs';
import { request, signup, startCmsMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';

function extractShellMarkers(html) {
  const header = html.match(/<header>[\s\S]*?<\/header>/)?.[0] ?? '';
  const footer = html.match(/<footer class="site-footer">[\s\S]*<\/footer>/)?.[0] ?? '';
  const hasDocsLink = /<a href="\/docs"/.test(header);
  const headerSocial = [...header.matchAll(/<a class="social-link" href="([^"]+)"[^>]*>[\s\S]*?<span class="visually-hidden">([^<]+)<\/span>/g)]
    .map(m => [m[1], m[2].trim()]);
  const footerSocial = [...footer.matchAll(/<a class="social-link" href="([^"]+)"[^>]*>[\s\S]*?<span class="visually-hidden">([^<]+)<\/span>/g)]
    .map(m => [m[1], m[2].trim()]);
  const footerTitle = footer.match(/<p class="site-footer-name">([^<]*)<\/p>/)?.[1] ?? '';
  const footerTagline = footer.match(/<p class="site-footer-tagline">([^<]*)<\/p>/)?.[1] ?? null;
  const footerColumns = [...footer.matchAll(/<div class="site-footer-group">\s*<h2>([^<]+)<\/h2>\s*<ul>([\s\S]*?)<\/ul>/g)]
    .map(m => ({
      label: m[1],
      links: [...m[2].matchAll(/<a href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g)].map(link => [
        link[1],
        link[2].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
      ]),
    }));
  return { hasDocsLink, headerSocial, footerSocial, footerTitle, footerTagline, footerColumns };
}

test('workerd routes render identical site shell across marketing, docs, account, and 404 states', async () => {
  const runtime = await startCmsMerchantTestRuntime();
  const cmsJar = new Map();
  try {
    // 1. Unseeded CMS: marketing routes return pre-streaming 503 with fallback shell; /docs is 404; /404 is 404.
    for (const path of ['/', '/getting-started', '/terms', '/start']) {
      const res = await request(runtime, new Map(), path);
      assert.equal(res.status, 503, `unseeded ${path} status`);
      assert.equal(res.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);
      const html = await res.text();
      assert.match(html, /Content is not available yet\./);
      const shell = extractShellMarkers(html);
      assert.equal(shell.hasDocsLink, false, `unseeded ${path} omits /docs link`);
      assert.equal(shell.footerTitle, 'DinkusKit');
      assert.equal(shell.footerTagline, 'Built with EmDash. Growing in the open.');
      assert.deepEqual(shell.footerColumns.map(c => c.label), ['Get started', 'Plugins', 'DinkusKit']);
    }

    const unseededDocsIndex = await request(runtime, new Map(), '/docs', { redirect: 'manual' });
    assert.equal(unseededDocsIndex.status, 404);
    assert.equal(extractShellMarkers(await unseededDocsIndex.text()).hasDocsLink, false);

    // 2. Seeded CMS (13 draft docs, 0 published docs): marketing pages return 200, /docs stays hidden in PROD.
    const editor = await createAuthenticatedEditor(runtime, cmsJar);
    assert.equal(editor.ok, true, `editor setup failed at ${editor.stage}`);

    // Publish /terms so all 4 marketing pages exist.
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
    assert.ok(createdTerms.status === 200 || createdTerms.status === 201);
    const termsJson = await createdTerms.json();
    const termsId = termsJson.data?.item?.id ?? termsJson.data?.id;
    assert.ok(termsId);
    assert.equal(
      (await request(runtime, cmsJar, `/_emdash/api/content/pages/${termsId}/publish`, {
        method: 'POST',
        headers: { 'x-emdash-request': '1' },
      })).status,
      200,
    );

    const draftHomeRes = await request(runtime, new Map(), '/');
    assert.equal(draftHomeRes.status, 200);
    assert.equal(draftHomeRes.headers.get('cache-control'), PUBLIC_SSR_CACHE_CONTROL);
    const draftShell = extractShellMarkers(await draftHomeRes.text());
    assert.equal(draftShell.hasDocsLink, false, 'draft-only docs keep /docs hidden in production');
    assert.equal(draftShell.footerTitle, 'DinkusKit');
    assert.equal(draftShell.footerTagline, 'Local CMS fixture');
    assert.deepEqual(draftShell.headerSocial, draftShell.footerSocial);
    assert.equal(draftShell.headerSocial.length, 2, 'header and footer render both social links');
    assert.deepEqual(draftShell.footerColumns.map(c => c.label), ['Get started', 'Plugins', 'DinkusKit']);
    const dinkusLinks = draftShell.footerColumns.find(c => c.label === 'DinkusKit')?.links ?? [];
    assert.equal(dinkusLinks.some(([href]) => href === 'https://github.com/dinkuskit'), false, 'social links excluded from DinkusKit column');

    const draftDocsIndex = await request(runtime, new Map(), '/docs', { redirect: 'manual' });
    assert.equal(draftDocsIndex.status, 404);
    assert.equal(extractShellMarkers(await draftDocsIndex.text()).hasDocsLink, false);

    // 3. Publish one docs article: /docs redirects 302, and all routes show identical published shell.
    const found = await (await request(runtime, cmsJar, '/_emdash/api/content/docs/test-order', {
      headers: { 'x-emdash-request': '1' },
    })).json();
    const docEntryId = found.data?.item?.id;
    assert.ok(docEntryId);
    assert.equal(
      (await request(runtime, cmsJar, `/_emdash/api/content/docs/${docEntryId}/publish`, {
        method: 'POST',
        headers: { 'x-emdash-request': '1' },
      })).status,
      200,
    );

    const publishedDocsIndex = await request(runtime, new Map(), '/docs', { redirect: 'manual' });
    assert.equal(publishedDocsIndex.status, 302);
    assert.equal(publishedDocsIndex.headers.get('location'), '/docs/store-owners/test-order');
    assert.equal(publishedDocsIndex.headers.get('cache-control'), PRIVATE_NO_STORE_CACHE_CONTROL);

    const merchant = await signup(runtime, 'shell-merchant@example.test');
    const baselineHtml = await (await request(runtime, new Map(), '/')).text();
    const expectedShell = extractShellMarkers(baselineHtml);
    assert.equal(expectedShell.hasDocsLink, true);
    assert.equal(expectedShell.footerTagline, 'Local CMS fixture');
    assert.deepEqual(expectedShell.headerSocial, expectedShell.footerSocial);

    for (const [jar, path, expectedStatus, expectedCache] of [
      [new Map(), '/', 200, PUBLIC_SSR_CACHE_CONTROL],
      [new Map(), '/getting-started', 200, PUBLIC_SSR_CACHE_CONTROL],
      [new Map(), '/terms', 200, PUBLIC_SSR_CACHE_CONTROL],
      [new Map(), '/start', 200, 'private, no-store'],
      [merchant.jar, '/start', 200, 'private, no-store'],
      [new Map(), '/docs/store-owners/test-order', 200, PUBLIC_SSR_CACHE_CONTROL],
      [new Map(), '/docs/not-found', 404, PRIVATE_NO_STORE_CACHE_CONTROL],
      [new Map(), '/not-a-real-route', 404, PRIVATE_NO_STORE_CACHE_CONTROL],
      [new Map(), '/account/sign-in', 200, PRIVATE_NO_STORE_CACHE_CONTROL],
      [merchant.jar, '/account', 200, PRIVATE_NO_STORE_CACHE_CONTROL],
    ]) {
      const res = await request(runtime, jar, path);
      assert.equal(res.status, expectedStatus, `${path} status`);
      assert.equal(res.headers.get('cache-control'), expectedCache, `${path} cache-control`);
      const html = await res.text();
      assert.deepEqual(extractShellMarkers(html), expectedShell, `${path} renders identical site shell`);
      if (path === '/start' && jar === merchant.jar) {
        assert.match(html, /Signed in as <strong>shell-merchant@example\.test<\/strong>/);
      }
      if (path === '/account') {
        assert.match(html, /Signed in as shell-merchant@example\.test/);
      }
    }
  } finally {
    await stopRuntime(runtime);
  }
});
