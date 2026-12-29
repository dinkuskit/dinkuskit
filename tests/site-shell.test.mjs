import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { checkVisibleDocs, loadPublicDocs, loadVisibleDocs } from '../src/docs/content.ts';
import { markdownToPortableText } from '../src/docs/portable-text.ts';
import { loadContentPageWithShell, loadStartPage } from '../src/lib/load-page.ts';
import {
  FOOTER_MENUS,
  buildSiteShellData,
  loadDocsIndex,
  loadDocsPageWithShell,
  loadSiteShell,
} from '../src/lib/site-shell.ts';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeMenu(name, label, items) {
  return { id: `menu-${name}`, name, label, locale: 'en', translationGroup: `tg-${name}`, items };
}

function makeDocEntry(slug, status, overrides = {}) {
  return {
    id: slug,
    data: {
      status,
      title: `Doc ${slug}`,
      summary: `Summary for ${slug}`,
      audience: 'Developers',
      product: 'Commerce',
      version_scope: 'Commerce 0.1.0',
      section: 'Start here',
      order: 1,
      updatedAt: new Date('2026-10-19T00:00:00Z'),
      body: markdownToPortableText('## Intro\n\nBody text.'),
      ...overrides,
    },
  };
}

async function trackUnhandledRejections(fn) {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await fn();
    await new Promise(resolve => setTimeout(resolve, 20));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  assert.deepEqual(unhandled, [], 'expected zero unhandled promise rejections');
}

test('loadSiteShell initiates all 5 shell reads concurrently and deduplicates footer-dinkuskit', async () => {
  const settingsDef = deferred();
  const menuDefs = new Map(FOOTER_MENUS.map(name => [name, deferred()]));
  const docsDef = deferred();
  const calls = [];
  const locals = {};

  const shellPromise = loadSiteShell(locals, {
    deps: {
      getSiteSettings: () => {
        calls.push('settings');
        return settingsDef.promise;
      },
      getMenu: name => {
        calls.push(`menu:${name}`);
        return menuDefs.get(name).promise;
      },
      hasVisibleDocs: () => {
        calls.push('hasVisibleDocs');
        return docsDef.promise;
      },
    },
  });

  // All 5 reads must start synchronously in the same turn before any promise settles.
  assert.deepEqual(calls, [
    'settings',
    'menu:footer-get-started',
    'menu:footer-plugins',
    'menu:footer-dinkuskit',
    'hasVisibleDocs',
  ]);
  assert.equal(calls.filter(c => c === 'menu:footer-dinkuskit').length, 1);

  let settled = false;
  shellPromise.then(() => { settled = true; });
  settingsDef.resolve({ title: '  DinkusKit  ', tagline: '  Open commerce  ' });
  menuDefs.get('footer-get-started').resolve(
    makeMenu('footer-get-started', 'Get started', [{ label: 'Start', url: '/start' }]),
  );
  menuDefs.get('footer-plugins').resolve(
    makeMenu('footer-plugins', 'Plugins', [{ label: 'Commerce', url: '/docs/reference/commerce' }]),
  );
  menuDefs.get('footer-dinkuskit').resolve(
    makeMenu('footer-dinkuskit', 'DinkusKit', [
      { label: 'Terms', url: '/terms' },
      { label: 'GitHub', url: 'https://github.com/dinkuskit', cssClasses: 'social-github' },
      { label: 'Discord', url: 'https://discord.gg/example', cssClasses: 'social-discord', target: '_blank' },
    ]),
  );

  await Promise.resolve();
  assert.equal(settled, false, 'shell stays pending until docs availability settles');

  docsDef.resolve(true);
  const shell = await shellPromise;

  assert.equal(shell.hasDocs, true);
  assert.deepEqual(shell.social.map(item => [item.kind, item.newTab]), [
    ['social-github', false],
    ['social-discord', true],
  ]);
  assert.equal(shell.footer.title, 'DinkusKit');
  assert.equal(shell.footer.tagline, 'Open commerce');
  assert.deepEqual(shell.footer.columns.map(col => [col.name, col.items.map(item => item.label)]), [
    ['footer-get-started', ['Start']],
    ['footer-plugins', ['Commerce']],
    ['footer-dinkuskit', ['Terms']],
  ]);
});

test('loadContentPageWithShell overlaps page and shell reads concurrently and preserves 503', async () => {
  const pageDef = deferred();
  const shellDef = deferred();
  const started = [];
  const locals = {};
  const response = { status: 200 };

  const run = loadContentPageWithShell('home', response, locals, {
    loadPage: slug => {
      started.push(`page:${slug}`);
      return pageDef.promise.then(entry => {
        if (!entry) response.status = 503;
        return { available: false, status: 503, page: undefined, segments: [] };
      });
    },
    loadShell: reqLocals => {
      assert.equal(reqLocals, locals);
      started.push('shell');
      return shellDef.promise;
    },
  });

  // Both page and shell start concurrently before either settles.
  assert.deepEqual(started, ['shell', 'page:home']);

  pageDef.resolve(null);
  await Promise.resolve();
  assert.equal(response.status, 503, '503 status applied before shell settles');

  const expectedShell = buildSiteShellData({}, [null, null, null], false);
  shellDef.resolve(expectedShell);
  const result = await run;
  assert.equal(result.loaded.available, false);
  assert.equal(result.loaded.status, 503);
  assert.equal(result.shell, expectedShell);
});

test('loadStartPage resolves MERCHANT_DB login before speculative CMS work when cookies exist', async () => {
  const loginDef = deferred();
  const pageDef = deferred();
  const shellDef = deferred();
  const events = [];
  const locals = {};
  const response = { status: 200 };

  const withCookie = loadStartPage({
    request: new Request('https://dinkuskit.com/start', { headers: { cookie: 'dk-merchant.session_token=tok' } }),
    response,
    locals,
    resolveSignedInAs: () => {
      events.push('login');
      return loginDef.promise;
    },
    loadPage: slug => {
      events.push(`page:${slug}`);
      return pageDef.promise;
    },
    loadShell: () => {
      events.push('shell');
      return shellDef.promise;
    },
  });

  // Zero speculative CMS reads while login resolution is pending.
  assert.deepEqual(events, ['login']);
  await Promise.resolve();
  assert.deepEqual(events, ['login']);

  loginDef.resolve('owner@example.test');
  await Promise.resolve();
  assert.deepEqual(events, ['login', 'shell', 'page:start']);

  pageDef.resolve({ available: true, status: 200, page: { title: 'Start' }, segments: [] });
  shellDef.resolve(buildSiteShellData({}, [null, null, null], true));
  const signedInResult = await withCookie;
  assert.equal(signedInResult.signedInAs, 'owner@example.test');
  assert.equal(signedInResult.loaded.status, 200);

  // If login throws, fallback to null and still overlap page + shell.
  const failedLoginEvents = [];
  const failedLogin = await loadStartPage({
    request: new Request('https://dinkuskit.com/start', { headers: { cookie: 'dk-merchant.session_token=bad' } }),
    response: { status: 200 },
    locals: {},
    resolveSignedInAs: async () => {
      failedLoginEvents.push('login');
      throw new Error('merchant db unavailable');
    },
    loadPage: async slug => {
      failedLoginEvents.push(`page:${slug}`);
      return { available: true, status: 200, page: { title: 'Start' }, segments: [] };
    },
    loadShell: async () => {
      failedLoginEvents.push('shell');
      return buildSiteShellData({}, [null, null, null], false);
    },
  });
  assert.equal(failedLogin.signedInAs, null);
  assert.deepEqual(failedLoginEvents, ['login', 'shell', 'page:start']);

  // Without cookies, skip login and immediately overlap page + shell.
  const noCookieEvents = [];
  const noCookie = await loadStartPage({
    request: new Request('https://dinkuskit.com/start'),
    response: { status: 200 },
    locals: {},
    resolveSignedInAs: async () => {
      noCookieEvents.push('login');
      return 'should-not-run@example.test';
    },
    loadPage: async slug => {
      noCookieEvents.push(`page:${slug}`);
      return { available: true, status: 200, page: { title: 'Start' }, segments: [] };
    },
    loadShell: async () => {
      noCookieEvents.push('shell');
      return buildSiteShellData({}, [null, null, null], false);
    },
  });
  assert.equal(noCookie.signedInAs, null);
  assert.deepEqual(noCookieEvents, ['shell', 'page:start']);
});

test('loadDocsIndex performs 1 read and 0 shell reads on 302 redirect, and 5 reads on empty 404', async () => {
  // Non-empty docs -> 302 redirect, 0 shell reads.
  let shellCalled = 0;
  const redirectRes = { status: 200 };
  const redirect = await loadDocsIndex({}, redirectRes, {
    getVisibleDocs: async () => [{ id: 'store-owners/setup' }],
    loadShell: async () => {
      shellCalled += 1;
      return buildSiteShellData({}, [null, null, null], true);
    },
  });
  assert.equal(redirect.redirectTo, '/docs/store-owners/setup');
  assert.equal(shellCalled, 0);
  assert.equal(redirectRes.status, 200);

  // Empty docs -> 404, 1 docs read + 4 settings/menus reads (hasDocs: false, 0 extra docs probes).
  const calls = [];
  const emptyRes = { status: 200 };
  const emptyLocals = {};
  const empty = await loadDocsIndex(emptyLocals, emptyRes, {
    getVisibleDocs: async () => {
      calls.push('docs');
      return [];
    },
    loadShell: (locals, options) => loadSiteShell(locals, {
      ...options,
      deps: {
        getSiteSettings: async () => {
          calls.push('settings');
          return {};
        },
        getMenu: async name => {
          calls.push(`menu:${name}`);
          return null;
        },
        hasVisibleDocs: async () => {
          calls.push('extra-docs-probe');
          return true;
        },
      },
    }),
  });
  assert.equal(empty.redirectTo, null);
  assert.equal(emptyRes.status, 404);
  assert.equal(empty.shell.hasDocs, false);
  assert.deepEqual(calls, [
    'docs',
    'settings',
    'menu:footer-get-started',
    'menu:footer-plugins',
    'menu:footer-dinkuskit',
  ]);
});

test('loadDocsPageWithShell overlaps 1 docs read with 4 settings/menus reads and derives hasDocs', async () => {
  for (const hasEntries of [true, false]) {
    const docsDef = deferred();
    const settingsDef = deferred();
    const menuDefs = new Map(FOOTER_MENUS.map(name => [name, deferred()]));
    const calls = [];
    const locals = {};

    const run = loadDocsPageWithShell(locals, {
      getVisibleDocs: () => {
        calls.push('docs');
        return docsDef.promise;
      },
      loadShell: (reqLocals, options) => loadSiteShell(reqLocals, {
        ...options,
        deps: {
          getSiteSettings: () => {
            calls.push('settings');
            return settingsDef.promise;
          },
          getMenu: name => {
            calls.push(`menu:${name}`);
            return menuDefs.get(name).promise;
          },
          hasVisibleDocs: async () => {
            calls.push('extra-docs-probe');
            return false;
          },
        },
      }),
    });

    assert.deepEqual(calls, [
      'docs',
      'settings',
      'menu:footer-get-started',
      'menu:footer-plugins',
      'menu:footer-dinkuskit',
    ]);

    docsDef.resolve(hasEntries ? [{ id: 'start-here' }] : []);
    settingsDef.resolve({ title: 'DinkusKit' });
    for (const def of menuDefs.values()) def.resolve(null);

    const { entries, shell } = await run;
    assert.equal(entries.length, hasEntries ? 1 : 0);
    assert.equal(shell.hasDocs, hasEntries);
    assert.equal(calls.includes('extra-docs-probe'), false);
  }
});

test('interleaved requests via WeakMap(locals) isolate failures and data with zero cross-request leakage', async () => {
  await trackUnhandledRejections(async () => {
    const localsA = {};
    const localsB = {};
    const localsC = {};

    const settingsA = deferred();
    const settingsB = deferred();
    const callsA = [];
    const callsB = [];

    const promiseA1 = loadSiteShell(localsA, {
      deps: {
        getSiteSettings: () => { callsA.push('settings'); return settingsA.promise; },
        getMenu: async () => { callsA.push('menu'); return null; },
        hasVisibleDocs: async () => { callsA.push('docs'); return false; },
      },
    });
    const promiseA2 = loadSiteShell(localsA);
    assert.equal(promiseA1, promiseA2, 'same Astro.locals reuses memoized promise');
    assert.equal(callsA.length, 5);

    const promiseB = loadSiteShell(localsB, {
      deps: {
        getSiteSettings: () => { callsB.push('settings'); return settingsB.promise; },
        getMenu: async name => {
          callsB.push(`menu:${name}`);
          return makeMenu(name, name, [{ label: `Link ${name}`, url: `/${name}` }]);
        },
        hasVisibleDocs: async () => { callsB.push('docs'); return true; },
      },
    });
    assert.notEqual(promiseB, promiseA1);
    assert.equal(callsB.length, 5);

    // First request fails while second request is in flight.
    settingsA.reject(new Error('D1 read failure for request A'));
    await assert.rejects(promiseA1, /D1 read failure for request A/);

    // Second request resolves cleanly with its own settings, menus, and hasDocs.
    settingsB.resolve({ title: 'Store B', tagline: 'Tagline B' });
    const shellB = await promiseB;
    assert.equal(shellB.hasDocs, true);
    assert.equal(shellB.footer.title, 'Store B');
    assert.equal(shellB.footer.tagline, 'Tagline B');
    assert.equal(shellB.footer.columns.length, 3);

    // Third request has its own clean entry.
    const shellC = await loadSiteShell(localsC, {
      deps: {
        getSiteSettings: async () => ({ title: 'Store C' }),
        getMenu: async () => null,
        hasVisibleDocs: async () => false,
      },
    });
    assert.equal(shellC.hasDocs, false);
    assert.equal(shellC.footer.title, 'Store C');
  });
});

test('injected failure precedence preserves 503, page/docs error precedence, and zero unhandled rejections', async () => {
  await trackUnhandledRejections(async () => {
    // 1. Page rejects while shell is still pending (pageError wins immediately without waiting).
    {
      const shellDef = deferred();
      const pageDef = deferred();
      const run = loadContentPageWithShell('home', { status: 200 }, {}, {
        loadPage: () => pageDef.promise,
        loadShell: () => shellDef.promise,
      });
      pageDef.reject(new Error('page failed first'));
      await assert.rejects(run, /page failed first/);
      shellDef.reject(new Error('late shell failure'));
    }

    // 2. Shell rejects BEFORE page rejects (pageError still wins, zero unhandled rejections).
    {
      const shellDef = deferred();
      const pageDef = deferred();
      const run = loadContentPageWithShell('home', { status: 200 }, {}, {
        loadPage: () => pageDef.promise,
        loadShell: () => shellDef.promise,
      });
      shellDef.reject(new Error('early shell failure'));
      await Promise.resolve();
      pageDef.reject(new Error('page failure wins'));
      await assert.rejects(run, /page failure wins/);
    }

    // 3. Page returns 503 and shell rejects -> response.status stays 503 and shellError surfaces.
    {
      const response = { status: 200 };
      const run = loadContentPageWithShell('home', response, {}, {
        loadPage: async (_slug, res) => {
          res.status = 503;
          return { available: false, status: 503, page: undefined, segments: [] };
        },
        loadShell: locals => loadSiteShell(locals, {
          deps: {
            getSiteSettings: async () => { throw new Error('settings failed'); },
            getMenu: async () => { throw new Error('menu failed'); },
            hasVisibleDocs: async () => false,
          },
        }),
      });
      await assert.rejects(run, /settings failed/);
      assert.equal(response.status, 503);
    }

    // 4. Synchronous throw inside a shell dependency is turned into a handled rejection.
    {
      const run = loadContentPageWithShell('terms', { status: 200 }, {}, {
        loadPage: async () => ({ available: true, status: 200, page: { title: 'Terms' }, segments: [] }),
        loadShell: locals => loadSiteShell(locals, {
          deps: {
            getSiteSettings: async () => ({}),
            getMenu: () => { throw new Error('sync menu boom'); },
            hasVisibleDocs: async () => false,
          },
        }),
      });
      await assert.rejects(run, /sync menu boom/);
    }

    // 5. Docs failure while shell rejects -> docsError wins; docs success + shell failure -> shellError surfaces.
    {
      const docsDef = deferred();
      const settingsDef = deferred();
      const run = loadDocsPageWithShell({}, {
        getVisibleDocs: () => docsDef.promise,
        loadShell: (locals, options) => loadSiteShell(locals, {
          ...options,
          deps: {
            getSiteSettings: () => settingsDef.promise,
            getMenu: async () => null,
          },
        }),
      });
      settingsDef.reject(new Error('shell settings failed'));
      await Promise.resolve();
      docsDef.reject(new Error('docs collection failed'));
      await assert.rejects(run, /docs collection failed/);
    }
    {
      const run = loadDocsPageWithShell({}, {
        getVisibleDocs: async () => [{ id: 'start-here' }],
        loadShell: (locals, options) => loadSiteShell(locals, {
          ...options,
          deps: {
            getSiteSettings: async () => ({}),
            getMenu: async name => {
              if (name === 'footer-plugins') throw new Error('plugins menu failed');
              return null;
            },
          },
        }),
      });
      await assert.rejects(run, /plugins menu failed/);
    }
  });
});

test('docs visibility matches selectArticles in PROD and DEV without premature limit truncation', async () => {
  const emptyLoader = async () => ({ entries: [] });
  assert.equal(await checkVisibleDocs(false, emptyLoader), false);
  assert.equal(await checkVisibleDocs(true, emptyLoader), false);

  const draftOnlyCalls = [];
  const draftOnlyLoader = async (_collection, { status }) => {
    draftOnlyCalls.push(status);
    return { entries: status === 'draft' ? [makeDocEntry('draft-one', 'draft')] : [] };
  };
  assert.equal(await checkVisibleDocs(false, draftOnlyLoader), false);
  assert.deepEqual(draftOnlyCalls, ['published']);
  draftOnlyCalls.length = 0;
  assert.equal(await checkVisibleDocs(true, draftOnlyLoader), true);
  assert.deepEqual(draftOnlyCalls, ['published', 'draft']);

  // 12 invalid published entries (missing body/section/title) followed by 1 valid entry:
  // a naive limit: 1 (or bucketed limit: 10) query would miss the valid 13th entry.
  const invalidPublished = Array.from({ length: 12 }, (_, idx) =>
    makeDocEntry(`invalid-${idx}`, 'published', { body: null, section: '' }),
  );
  assert.equal(
    await checkVisibleDocs(false, async () => ({ entries: invalidPublished })),
    false,
  );
  assert.deepEqual(
    (await loadPublicDocs(async () => ({ entries: [...invalidPublished, makeDocEntry('valid-13', 'published')] })))
      .map(article => article.id),
    ['valid-13'],
  );
  assert.equal(
    await checkVisibleDocs(false, async () => ({ entries: [...invalidPublished, makeDocEntry('valid-13', 'published')] })),
    true,
  );
  assert.equal(
    (await loadVisibleDocs(false, async () => ({ entries: [makeDocEntry('draft-1', 'draft')] }))).length,
    0,
  );
});

test('static wiring enforces zero CMS reads in SiteFooter, zero extra probes on Site, and no shell on non-HTML/gated paths', () => {
  const footerSrc = readFileSync(new URL('../src/components/SiteFooter.astro', import.meta.url), 'utf8');
  assert.doesNotMatch(footerSrc, /from\s+['"]emdash['"]|getMenu|getSiteSettings|getVisibleDocs|loadSiteShell/);

  const siteSrc = readFileSync(new URL('../src/layouts/Site.astro', import.meta.url), 'utf8');
  assert.doesNotMatch(siteSrc, /getVisibleDocs|getMenu\(/);
  assert.match(siteSrc, /loadSiteShell\(Astro\.locals\)/);
  assert.match(siteSrc, /<SiteFooter\s+footer=\{footer\}\s*\/>/);

  for (const rel of [
    '../src/pages/docs/search.json.ts',
    '../src/pages/docs/mcp.ts',
    '../src/pages/docs/markdown/[...slug].ts',
    '../src/pages/llms.txt.ts',
    '../src/pages/llms-full.txt.ts',
    '../src/pages/sitemap.xml.ts',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /site-shell|Site\.astro|getSiteSettings|getMenu/, `${rel} must not load shell`);
  }

  // Gated account pages must not call loadSiteShell before their redirect/auth checks.
  for (const rel of [
    '../src/pages/account/ship-sign-in.astro',
    '../src/pages/account/connect.astro',
    '../src/pages/account/sites/index.astro',
    '../src/pages/account/sites/[view].astro',
    '../src/pages/account/sign-in.astro',
    '../src/pages/account/signup.astro',
    '../src/pages/account/recover.astro',
  ]) {
    const src = readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /loadSiteShell/, `${rel} defers shell load until <Site> renders after gates`);
  }

  const accountIndexSrc = readFileSync(new URL('../src/pages/account/index.astro', import.meta.url), 'utf8');
  const loginGatePos = accountIndexSrc.indexOf("if (!login) return seeOther('/account/sign-in')");
  const envGatePos = accountIndexSrc.indexOf('env = await getMerchantEnv()');
  const shellCallPos = accountIndexSrc.indexOf('loadSiteShell(Astro.locals)');
  assert.ok(loginGatePos > 0 && envGatePos > loginGatePos && shellCallPos > envGatePos, 'account/index starts shell only after auth and env gates');
});

test('loadSiteShell handles seeded reuse, explicit hasDocs overrides, and cache-hit rejecting hasDocs safely', async () => {
  await trackUnhandledRejections(async () => {
    // 1. Seeded -> unseeded reuse (0 extra reads) + conflicting explicit override (0 duplicate base reads).
    {
      const locals = {};
      const calls = [];
      const deps = {
        getSiteSettings: async () => { calls.push('settings'); return { title: 'DinkusKit' }; },
        getMenu: async name => { calls.push(`menu:${name}`); return null; },
        hasVisibleDocs: async () => { calls.push('hasVisibleDocs'); return true; },
      };
      const seededPromise = loadSiteShell(locals, { hasDocs: false, deps });
      const reusedPromise = loadSiteShell(locals, { deps });
      assert.equal(reusedPromise, seededPromise);
      assert.equal((await reusedPromise).hasDocs, false);

      const overridden = await loadSiteShell(locals, { hasDocs: true, deps });
      assert.equal(overridden.hasDocs, true);
      assert.deepEqual(calls, [
        'settings',
        'menu:footer-get-started',
        'menu:footer-plugins',
        'menu:footer-dinkuskit',
      ]);
    }

    // 2. Unseeded -> explicit hasDocs override reuses base reads and honors explicit hasDocs.
    {
      const locals = {};
      const calls = [];
      const deps = {
        getSiteSettings: async () => { calls.push('settings'); return { title: 'DinkusKit' }; },
        getMenu: async name => { calls.push(`menu:${name}`); return null; },
        hasVisibleDocs: async () => { calls.push('hasVisibleDocs'); return true; },
      };
      const initial = await loadSiteShell(locals, { deps });
      assert.equal(initial.hasDocs, true);
      const overridden = await loadSiteShell(locals, { hasDocs: false, deps });
      assert.equal(overridden.hasDocs, false);
      assert.equal(calls.filter(c => c === 'settings').length, 1);
      assert.equal(calls.filter(c => c === 'hasVisibleDocs').length, 1);
    }

    // 3. Cache-hit rejecting hasDocs promise never leaks an unhandledRejection (even if same-identity or overridden).
    {
      const locals = {};
      const deps = {
        getSiteSettings: async () => ({ title: 'DinkusKit' }),
        getMenu: async () => null,
        hasVisibleDocs: async () => false,
      };
      assert.equal((await loadSiteShell(locals, { hasDocs: false, deps })).hasDocs, false);
      const rejectingHasDocs = Promise.reject(new Error('late docs failure'));
      const overriddenPromise = loadSiteShell(locals, { hasDocs: rejectingHasDocs, deps });
      await assert.rejects(overriddenPromise, /late docs failure/);
      // Second call with a fresh rejecting promise that caller ignores on an unawaited path still stays guarded.
      const unawaitedReject = Promise.reject(new Error('ignored docs failure'));
      loadSiteShell(locals, { hasDocs: unawaitedReject, deps });
    }
  });
});
