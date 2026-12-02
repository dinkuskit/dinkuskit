import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { resolveLogin } from '../src/account/session.ts';
import { accountForm, request, signup, startMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';

// Browser forms send Accept: text/html and come back to the account page with a message.
const browserForm = (runtime, jar, path, values) => request(runtime, jar, path, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html,application/xhtml+xml' },
  body: new URLSearchParams(values).toString(),
});
const apiForm = (runtime, jar, path, values) => request(runtime, jar, path, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(values).toString(),
});
const visibleText = html => html.replace(/<style[\s\S]*?<\/style>/g, ' ').replace(/<[^>]*>/g, ' ');
const page = async (runtime, jar, path = '/account') => {
  const response = await request(runtime, jar, path);
  assert.equal(response.status, 200);
  return response.text();
};

test('account page: next step, business name, staff list and plain messages', async () => {
  const runtime = await startMerchantTestRuntime();
  try {
    const owner = await signup(runtime, 'pages-owner@example.com');
    const employee = await signup(runtime, 'pages-staff@example.com');
    const orgId = (await (await request(runtime, owner.jar, '/api/account/organizations')).json()).organizations[0].organizationId;

    let html = await page(runtime, owner.jar);
    assert.match(html, /Signed in as pages-owner@example\.com/);
    assert.match(html, /Name your business/);
    assert.match(html, /Status: Approved/);
    assert.match(html, /Connect your store/);
    assert.match(html, /DinkusKit Commerce plugin/);
    assert.doesNotMatch(visibleText(html), /admission|identity is separate|Inventory overview/i);

    for (const name of ['   ', 'x'.repeat(121)]) {
      const bad = await browserForm(runtime, owner.jar, '/api/account/organizations', { action: 'rename', organization_id: orgId, name });
      assert.equal(bad.status, 303);
      assert.equal(bad.headers.get('location'), '/account?error=invalid_organization_name');
    }
    const named = await browserForm(runtime, owner.jar, '/api/account/organizations', { action: 'rename', organization_id: orgId, name: '  Corner   Shop ' });
    assert.equal(named.headers.get('location'), '/account?named=1');
    html = await page(runtime, owner.jar, '/account?named=1');
    assert.match(html, /<h1[^>]*>Corner Shop<\/h1>/);
    assert.match(html, /Saved your business name/);
    assert.doesNotMatch(html, /Name your business/);

    const staffForm = (values, jar = owner.jar) => browserForm(runtime, jar, '/api/account/memberships', { organization_id: orgId, ...values });
    const nobody = await staffForm({ action: 'add_member', email: 'nobody@example.com' });
    assert.equal(nobody.headers.get('location'), '/account?staff_error=no_login');
    assert.match(await page(runtime, owner.jar, '/account?staff_error=no_login'), /no DinkusKit login for that email yet/);
    assert.equal((await apiForm(runtime, owner.jar, '/api/account/memberships', { organization_id: orgId, action: 'add_member', email: 'nobody@example.com' })).status, 404, 'non-form callers keep JSON statuses');

    assert.equal((await staffForm({ action: 'add_member', email: 'pages-staff@example.com' })).headers.get('location'), '/account?staff=added');
    html = await page(runtime, owner.jar, '/account?staff=added');
    assert.match(html, /Staff member added\./);
    assert.match(html, /pages-staff@example\.com<\/strong> · Staff/);
    assert.equal((await staffForm({ action: 'add_member', email: 'pages-staff@example.com' })).headers.get('location'), '/account?staff_error=already_staff');

    assert.equal((await staffForm({ action: 'set_permissions', email: 'pages-staff@example.com', permission: 'ship:labels' })).headers.get('location'), '/account?staff=saved');
    html = await page(runtime, owner.jar);
    assert.match(html, /pages-staff@example\.com<\/strong> · Staff<\/p>\s*<p class="staff-can"[^>]*>Print shipping labels in Ship<\/p>/);

    // The employee sees what they can do, and no staff tools.
    assert.equal((await apiForm(runtime, employee.jar, '/api/account/organizations', { action: 'select', organization_id: orgId })).status, 303);
    html = await page(runtime, employee.jar);
    assert.match(html, /on the staff of Corner Shop/);
    assert.match(html, /<li[^>]*>Print shipping labels in Ship<\/li>/);
    assert.doesNotMatch(html, /staff-heading|Name your business|Rename Corner Shop/);
    assert.equal((await browserForm(runtime, employee.jar, '/api/account/organizations', { action: 'rename', organization_id: orgId, name: 'Taken over' })).status, 403, 'only the owner renames');
    assert.equal((await staffForm({ action: 'add_member', email: 'pages-owner@example.com' }, employee.jar)).headers.get('location'), '/account?staff_error=not_allowed');

    assert.equal((await staffForm({ action: 'remove_member', email: 'pages-staff@example.com' })).headers.get('location'), '/account?staff=removed');
    html = await page(runtime, owner.jar, '/account?staff=removed');
    assert.match(html, /Removed\. They can no longer see this business\./);
    assert.doesNotMatch(html, /pages-staff@example\.com/);
    assert.equal((await staffForm({ action: 'remove_member', email: 'pages-staff@example.com' })).headers.get('location'), '/account?staff_error=not_staff');
    assert.doesNotMatch(await page(runtime, employee.jar), /Corner Shop/);

    assert.match(html, /<nav aria-label="Account"[^>]*>\s*<a href="\/account\/sites"[^>]*>Your stores<\/a>/, 'the account page links to Your stores');
    assert.match(html, /<nav aria-label="Main navigation">[\s\S]*<a href="\/account\/sites">Your stores<\/a>[\s\S]*<\/nav>/, 'the header links to Your stores when signed in');
    const sites = await page(runtime, owner.jar, '/account/sites');
    assert.match(sites, /<a href="\/account\/sites" aria-current="page">Your stores<\/a>/, 'the header marks Your stores as the current page');
    assert.match(sites, /<h1[^>]*>Your stores<\/h1>/);
    assert.match(sites, /No store is connected yet\. Install the DinkusKit Commerce plugin/);
    assert.ok(!sites.includes(orgId), 'Your stores never shows the business ID');
  } finally {
    await stopRuntime(runtime);
  }
});

test('account pages send the rolling session cookie before the browser expiry', async t => {
  const runtime = await startMerchantTestRuntime();
  try {
    const email = 'rolling-session@example.test';
    const { jar } = await signup(runtime, email);
    const expiryFor = async (targetEmail, method = 'GET', accountState) => {
      const qs = new URLSearchParams({ email: targetEmail });
      if (accountState) qs.set('account', accountState);
      const response = await request(runtime, new Map(), `/__proof/session-expiry?${qs}`, { method });
      assert.equal(response.status, 200);
      return (await response.json()).expiresAt;
    };
    const expiry = (method = 'GET', accountState) => expiryFor(email, method, accountState);
    // Report cookie attributes, not signed cookie values, even on failure.
    const sessionCookies = response => response.headers.getSetCookie()
      .filter(cookie => /^[^=]*\.session_token=/.test(cookie))
      .map(cookie => ({ maxAge: Number(/;\s*Max-Age=(\d+)/i.exec(cookie)?.[1]), httpOnly: /;\s*HttpOnly\b/i.test(cookie) }));
    const expectRotation = (response, expiresBefore, expiresAfter, lane) => {
      const cookies = sessionCookies(response);
      t.diagnostic(`${lane}: HTTP ${response.status}; D1 expiry ${expiresBefore} → ${expiresAfter}; session Set-Cookie ${JSON.stringify(cookies)}`);
      assert.equal(response.status, 200);
      assert.ok(Date.parse(expiresAfter) - Date.parse(expiresBefore) > 86_400_000, 'D1 expiry rolls forward');
      assert.deepEqual(cookies, [{ maxAge: 604800, httpOnly: true }], 'browser receives one renewed session cookie');
    };

    await page(runtime, jar, '/account/sites');
    const before = await expiry('POST');
    const sites = await request(runtime, jar, '/account/sites');
    expectRotation(sites, before, await expiry(), 'Your stores SSR');
    assert.match(sites.headers.get('cache-control') ?? '', /private.*no-store/);
    assert.equal(sites.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(await sites.text(), /Your stores/);
    assert.deepEqual(sessionCookies(await request(runtime, jar, '/account/sites')), [], 'no cookie churn before update age');

    const headBefore = await expiry('POST');
    const sitesHead = await request(runtime, jar, '/account/sites', { method: 'HEAD' });
    expectRotation(sitesHead, headBefore, await expiry(), 'Your stores HEAD');
    assert.match(sitesHead.headers.get('cache-control') ?? '', /private.*no-store/);
    assert.equal(sitesHead.headers.get('x-robots-tag'), 'noindex, nofollow');
    await sitesHead.body?.cancel();

    const apiBefore = await expiry('POST');
    // Non-GET/HEAD requests on account routes must not extend D1 expiry or forward a renewed cookie.
    const postAccount = await apiForm(runtime, jar, '/account', { ignored: '1' });
    assert.equal(postAccount.status, 303);
    assert.deepEqual(sessionCookies(postAccount), [], 'POST /account emits no session cookie');
    assert.equal(await expiry(), apiBefore, 'POST /account leaves D1 expiry intact');
    // An account-aware public page must not silently extend the D1 session.
    const start = await request(runtime, jar, '/start');
    assert.deepEqual(sessionCookies(start), []);
    assert.equal(await expiry(), apiBefore, '/start leaves D1 expiry intact');
    const jwks = await request(runtime, jar, '/account/.well-known/jwks.json');
    assert.equal(jwks.status, 200);
    assert.equal(jwks.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(jwks.headers.has('set-cookie'), false);
    assert.equal(await expiry(), apiBefore, 'public JWKS leaves D1 expiry intact');

    const api = await request(runtime, jar, '/api/auth/get-session');
    expectRotation(api, apiBefore, await expiry(), 'Better Auth HTTP');
    await api.body?.cancel();

    await expiry('POST');
    const logout = await request(runtime, jar, '/account/logout', { method: 'POST' });
    assert.equal(logout.status, 303);
    assert.deepEqual(sessionCookies(logout), [{ maxAge: 0, httpOnly: true }], 'logout only clears the session cookie');
    assert.equal(await expiry(), null, 'logout still revokes the D1 session');
    const anonymous = await request(runtime, jar, '/account/sites');
    assert.equal(anonymous.status, 303);
    assert.deepEqual(sessionCookies(anonymous), []);

    for (const [label, accountState] of [['disabled', 'disabled'], ['missing', 'missing']]) {
      const blockedEmail = `${label}-session@example.test`;
      const blocked = await signup(runtime, blockedEmail);
      const blockedBefore = await expiryFor(blockedEmail, 'POST', accountState);
      assert.ok(blockedBefore, `${label} fixture keeps a D1 session row before the request`);
      const denied = await request(runtime, blocked.jar, '/account/sites');
      assert.equal(denied.status, 303, `${label} merchant is redirected to sign-in`);
      assert.equal(denied.headers.get('location'), '/account/sign-in?callbackURL=%2Faccount%2Fsites');
      assert.deepEqual(denied.headers.getSetCookie(), [], `${label} merchant emits no Set-Cookie`);
      assert.equal(await expiryFor(blockedEmail), blockedBefore, `${label} merchant does not refresh D1 session expiry`);
    }
  } finally {
    await stopRuntime(runtime);
  }
});

test('resolveLogin checks active merchant status before refreshing or forwarding cookies', async () => {
  const makeDb = row => ({
    prepare: () => ({
      bind: () => ({
        first: async () => row,
      }),
    }),
  });
  const sessionResult = {
    user: { id: 'user-1', email: 'merchant@example.test' },
    session: { id: 'sess-1' },
  };
  const req = new Request('https://dinkuskit.com/account/sites', { headers: { cookie: 'dk-merchant.session_token=tok' } });

  // Disabled and missing merchant accounts: disableRefresh: false is never called and no cookie is forwarded.
  for (const [label, row] of [
    ['disabled', { user_id: 'user-1', subject: 'sub-1', disabled: 1 }],
    ['missing', null],
  ]) {
    const calls = [];
    const forwarded = [];
    const auth = {
      api: {
        getSession: async opts => {
          calls.push(opts);
          if (opts.returnHeaders) throw new Error(`${label}: refreshing getSession must not be called`);
          return sessionResult;
        },
      },
    };
    const result = await resolveLogin(auth, makeDb(row), req, cookies => forwarded.push(...cookies));
    assert.equal(result, null, `${label} account resolves to null`);
    assert.equal(calls.length, 1, `${label} account performs only the non-refreshing read`);
    assert.equal(calls[0].query?.disableRefresh, true, `${label} account passes disableRefresh: true`);
    assert.equal(calls[0].returnHeaders, undefined);
    assert.deepEqual(forwarded, [], `${label} account forwards no cookies`);
  }

  // Internal read without forwardCookies: single disableRefresh: true call only.
  {
    const calls = [];
    const auth = {
      api: {
        getSession: async opts => {
          calls.push(opts);
          return sessionResult;
        },
      },
    };
    const result = await resolveLogin(auth, makeDb({ user_id: 'user-1', subject: 'sub-1', disabled: 0 }), req);
    assert.deepEqual(result, { userId: 'user-1', email: 'merchant@example.test', sessionId: 'sess-1' });
    assert.equal(calls.length, 1, 'internal resolveLogin makes only one getSession call');
    assert.equal(calls[0].query?.disableRefresh, true);
    assert.equal(calls[0].returnHeaders, undefined);
  }

  // Active account with forwardCookies: verifies first with disableRefresh: true, then refreshes and forwards cookies.
  {
    const calls = [];
    const forwarded = [];
    const auth = {
      api: {
        getSession: async opts => {
          calls.push(opts);
          if (opts.returnHeaders) {
            const headers = new Headers();
            headers.append('Set-Cookie', 'dk-merchant.session_token=renewed; Max-Age=604800; Path=/; HttpOnly');
            return { headers, response: sessionResult };
          }
          return sessionResult;
        },
      },
    };
    const result = await resolveLogin(auth, makeDb({ user_id: 'user-1', subject: 'sub-1', disabled: 0 }), req, cookies => forwarded.push(...cookies));
    assert.deepEqual(result, { userId: 'user-1', email: 'merchant@example.test', sessionId: 'sess-1' });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].query?.disableRefresh, true);
    assert.equal(calls[0].returnHeaders, undefined);
    assert.equal(calls[1].query?.disableRefresh, false);
    assert.equal(calls[1].returnHeaders, true);
    assert.deepEqual(forwarded, ['dk-merchant.session_token=renewed; Max-Age=604800; Path=/; HttpOnly']);
  }

  // Defensive re-verification: if the refreshing read returns a mismatched user or null, do not forward cookies.
  for (const refreshedResponse of [null, { user: { id: 'user-2', email: 'other@example.test' }, session: { id: 'sess-2' } }]) {
    const forwarded = [];
    const auth = {
      api: {
        getSession: async opts => {
          if (opts.returnHeaders) {
            const headers = new Headers();
            headers.append('Set-Cookie', 'dk-merchant.session_token=bad; Max-Age=604800; Path=/; HttpOnly');
            return { headers, response: refreshedResponse };
          }
          return sessionResult;
        },
      },
    };
    const result = await resolveLogin(auth, makeDb({ user_id: 'user-1', subject: 'sub-1', disabled: 0 }), req, cookies => forwarded.push(...cookies));
    assert.equal(result, null);
    assert.deepEqual(forwarded, []);
  }
});

test('a store with nothing left on leaves Your stores for the archive', async () => {
  const runtime = await startMerchantTestRuntime();
  const owner = new Map();
  try {
    await signup(runtime, 'archive-owner@example.com', owner);
    const connect = async (label) => {
      const origin = `https://${label}.stores.example`;
      const verifier = randomBytes(32).toString('base64url');
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const callback = `${origin}/_emdash/admin/plugins/dinkus-inventory/inventory`;
      const started = await request(runtime, new Map(), '/api/store-connections', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 2, client_id: 'dinkus-inventory-emdash', service: 'inventory', site_origin: origin,
          callback_uri: callback, code_challenge: challenge, code_challenge_method: 'S256',
        }),
      });
      assert.equal(started.status, 200);
      const body = await started.json();
      assert.equal((await request(runtime, new Map(), '/__proof/receipt', {
        method: 'POST',
        body: JSON.stringify({
          version: 2, connection_id: body.connection_id, challenge: body.challenge, client_id: 'dinkus-inventory-emdash',
          service: 'inventory', site_id: body.site_id, site_origin: origin, callback_uri: callback,
          code_challenge: challenge, expires_at: body.expires_at,
        }),
      })).status, 200);
      const approved = await request(runtime, owner, `/account/connect?connection_id=${body.connection_id}`, {
        method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: await accountForm(runtime, owner, 'action=approve'),
      });
      assert.equal(approved.headers.get('location'), callback);
      return { origin, siteId: body.site_id };
    };
    const kept = await connect('kept');
    const retired = await connect('retired');
    const before = await page(runtime, owner, '/account/sites');
    assert.match(before, /kept\.stores\.example/);
    assert.match(before, /retired\.stores\.example/);
    assert.match(before, /Revoke inventory/);
    // Dashboard layout: wide store cards with structured rows, never the narrow account form.
    assert.doesNotMatch(before, /account-form store-setup/, 'store cards are not squeezed into .account-form');
    assert.match(before, /class="account-panel store-dashboard-panel/);
    assert.match(before, /<article class="store-card[^"]*" id="store-/);
    assert.match(before, /class="store-card-head[^"]*"[^>]*>\s*<h3[^>]*>https:\/\/\w+\.stores\.example<\/h3>\s*<p class="store-id[^"]*"[^>]*>Store ID: <code[^>]*>/);
    assert.match(before, /<ul aria-label="Connected plugins" class="store-rows/);
    assert.match(before, /<ul aria-label="Services" class="store-rows/);
    assert.match(before, /<li class="store-row/);
    assert.match(before, /class="store-rows binding-rows/);
    const shipping = await page(runtime, owner, `/account/sites?store=${encodeURIComponent(kept.siteId)}&tab=shipping`);
    assert.match(shipping, /<fieldset class="checkout-fieldset[^"]*"[^>]*>\s*<legend[^>]*>Shipping charge<\/legend>/);
    assert.match(shipping, /class="checkout-help[^"]*"[^>]*>Needs Commerce 0\.7\.0 or later; an older Commerce charges the flat amount\.<\/p>/);
    assert.match(shipping, /aria-label="Flat charge in dollars"/);
    const payments = await page(runtime, owner, `/account/sites?store=${encodeURIComponent(kept.siteId)}&tab=payments`);
    assert.match(payments, /<fieldset class="checkout-fieldset[^"]*"[^>]*>\s*<legend[^>]*>Payments<\/legend>/);
    assert.doesNotMatch(before, /press Connect in the store to connect again/);
    const revoke = await request(runtime, owner, '/account/sites', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: await accountForm(runtime, owner, `action=revoke&site_id=${retired.siteId}&service=inventory`),
    });
    assert.equal(revoke.status, 303);
    assert.equal(revoke.headers.get('location'), '/account/sites/archive');
    const live = await page(runtime, owner, '/account/sites');
    assert.match(live, /kept\.stores\.example/);
    assert.match(live, /Revoke inventory/);
    assert.doesNotMatch(live, /retired\.stores\.example/);
    assert.doesNotMatch(live, /press Connect in the store to connect again/);
    assert.match(live, /href="\/account\/sites\/archive"/);
    const home = await page(runtime, owner, '/account');
    assert.match(home, /kept\.stores\.example/);
    assert.doesNotMatch(home, /retired\.stores\.example/);
    const archive = await page(runtime, owner, '/account/sites/archive');
    assert.match(archive, /<h1[^>]*>Archived stores<\/h1>/);
    assert.match(archive, /retired\.stores\.example/);
    assert.doesNotMatch(archive, /kept\.stores\.example/);
    assert.match(archive, /revoked; press Connect in the store to connect again/);
    assert.match(archive, /Set up Commerce/);
    assert.match(archive, new RegExp(retired.siteId));
    assert.doesNotMatch(archive, /<button[^>]*>\s*(Remove|Delete|Revoke)/);
    assert.equal((await request(runtime, owner, '/account/sites/nope')).status, 404);
  } finally {
    await stopRuntime(runtime);
  }
});

test('the retired Inventory overview pages are gone for a signed-in owner', async () => {
  const runtime = await startMerchantTestRuntime();
  try {
    const owner = await signup(runtime, 'retired-inventory@example.com');
    const orgId = (await (await request(runtime, owner.jar, '/api/account/organizations')).json()).organizations[0].organizationId;
    assert.equal((await request(runtime, owner.jar, '/account')).status, 200, 'the owner is signed in with a business');
    for (const path of ['/account/inventory', `/account/operator/inventory?organization_id=${encodeURIComponent(orgId)}`]) {
      const response = await request(runtime, owner.jar, path, { redirect: 'manual' });
      assert.equal(response.status, 404, `${path} no longer exists`);
      assert.doesNotMatch(visibleText(await response.text()), /Pool and site counts|Inventory overview/i);
    }
  } finally {
    await stopRuntime(runtime);
  }
});
