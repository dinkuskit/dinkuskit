import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import test from 'node:test';
import { accountForm, cookieHeader, request, signup, startMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';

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
    const expiryPath = `/__proof/session-expiry?email=${encodeURIComponent(email)}`;
    const sessionRow = async (method = 'GET') => {
      const response = await request(runtime, new Map(), expiryPath, { method });
      assert.equal(response.status, 200);
      return response.json();
    };
    // Report cookie attributes, not signed cookie values, even on failure.
    const sessionCookies = response => response.headers.getSetCookie()
      .filter(cookie => /^[^=]*\.session_token=/.test(cookie))
      .map(cookie => ({ maxAge: Number(/;\s*Max-Age=(\d+)/i.exec(cookie)?.[1]), httpOnly: /;\s*HttpOnly\b/i.test(cookie) }));
    const expectRotation = (response, expiresBefore, expiresAfter, lane) => {
      const cookies = sessionCookies(response);
      t.diagnostic(`${lane}: HTTP ${response.status}; D1 expiry ${expiresBefore} → ${expiresAfter}; session Set-Cookie ${JSON.stringify(cookies)}`);
      assert.equal(response.status, 200);
      assert.ok(Date.parse(expiresAfter) - Date.parse(expiresBefore) > 86_400_000, `${lane} extends the stored expiry`);
      assert.deepEqual(cookies, [{ maxAge: 604800, httpOnly: true }], `${lane} returns one renewed session cookie on that response`);
    };

    const created = await sessionRow();
    const fresh = await request(runtime, jar, '/account/sites');
    assert.equal(fresh.status, 200);
    assert.deepEqual(sessionCookies(fresh), [], 'a fresh session does not churn the cookie');
    assert.match(await fresh.text(), /Your stores/);
    const stillFresh = await sessionRow();
    assert.equal(stillFresh.expiresAt, created.expiresAt, 'a fresh session does not extend D1');
    assert.equal(stillFresh.id, created.id);

    const aged = await sessionRow('POST');
    assert.equal(aged.id, created.id, 'an already stored session row is what gets aged');
    assert.ok(Date.parse(created.expiresAt) - Date.parse(aged.expiresAt) > 86_400_000);
    const sites = await request(runtime, jar, '/account/sites');
    const renewed = await sessionRow();
    expectRotation(sites, aged.expiresAt, renewed.expiresAt, 'Your stores GET');
    assert.equal(renewed.id, created.id, 'renewal keeps the stored session row');
    assert.match(sites.headers.get('cache-control') ?? '', /private.*no-store/);
    assert.equal(sites.headers.get('x-robots-tag'), 'noindex, nofollow');
    assert.match(await sites.text(), /Your stores/);
    const quiet = await request(runtime, jar, '/account/sites');
    assert.deepEqual(sessionCookies(quiet), [], 'no cookie churn before update age');
    assert.equal((await sessionRow()).expiresAt, renewed.expiresAt, 'a second visit does not extend D1 again');
    await quiet.body?.cancel();

    const headBefore = await sessionRow('POST');
    const head = await request(runtime, jar, '/account/sites', { method: 'HEAD' });
    const headAfter = await sessionRow();
    expectRotation(head, headBefore.expiresAt, headAfter.expiresAt, 'Your stores HEAD');
    assert.equal(headAfter.id, created.id);
    assert.match(head.headers.get('cache-control') ?? '', /private.*no-store/);
    assert.equal(head.headers.get('x-robots-tag'), 'noindex, nofollow');
    await head.body?.cancel();

    const accountBefore = await sessionRow('POST');
    const account = await request(runtime, jar, '/account');
    const accountAfter = await sessionRow();
    expectRotation(account, accountBefore.expiresAt, accountAfter.expiresAt, 'account GET');
    assert.match(await account.text(), /Signed in as rolling-session@example\.test/);

    const held = await sessionRow('POST');
    const posted = await request(runtime, jar, '/account', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=noop',
    });
    assert.equal(posted.status, 303);
    assert.deepEqual(sessionCookies(posted), [], 'an account POST does not renew the cookie');
    const start = await request(runtime, jar, '/start');
    assert.equal(start.status, 200);
    assert.deepEqual(sessionCookies(start), [], 'the start page does not renew the cookie');
    await start.body?.cancel();
    const organizations = await request(runtime, jar, '/api/account/organizations');
    assert.equal(organizations.status, 200);
    assert.deepEqual(sessionCookies(organizations), [], 'an account API read does not renew the cookie');
    await organizations.body?.cancel();
    const jwks = await request(runtime, jar, '/account/.well-known/jwks.json');
    assert.equal(jwks.status, 200);
    assert.equal(jwks.headers.get('cache-control'), 'public, max-age=60');
    assert.equal(jwks.headers.has('set-cookie'), false);
    await jwks.body?.cancel();
    assert.equal((await sessionRow()).expiresAt, held.expiresAt, 'internal reads leave the aged D1 expiry intact');

    const api = await request(runtime, jar, '/api/auth/get-session');
    const apiAfter = await sessionRow();
    expectRotation(api, held.expiresAt, apiAfter.expiresAt, 'Better Auth HTTP');
    await api.body?.cancel();

    await sessionRow('POST');
    const logout = await request(runtime, jar, '/account/logout', { method: 'POST' });
    assert.equal(logout.status, 303);
    assert.deepEqual(sessionCookies(logout), [{ maxAge: 0, httpOnly: true }], 'logout only clears the session cookie');
    assert.equal((await sessionRow()).expiresAt, null, 'logout still revokes the D1 session');
    const anonymous = await request(runtime, jar, '/account/sites');
    assert.equal(anonymous.status, 303);
    assert.deepEqual(sessionCookies(anonymous), []);
  } finally {
    await stopRuntime(runtime);
  }
});

test('expired session cookie never renews on account pages', async t => {
  const runtime = await startMerchantTestRuntime();
  try {
    const email = 'expired-rejection@example.test';
    const { jar } = await signup(runtime, email);
    const expiryPath = `/__proof/session-expiry?email=${encodeURIComponent(email)}`;
    const sessionRow = async (method = 'GET', mode = '') => {
      const path = mode ? `${expiryPath}&${mode}` : expiryPath;
      const response = await request(runtime, new Map(), path, { method });
      assert.equal(response.status, 200);
      return response.json();
    };
    const sessionCookies = response => response.headers.getSetCookie()
      .filter(cookie => /^[^=]*\.session_token=/.test(cookie))
      .map(cookie => ({ maxAge: Number(/;\s*Max-Age=(\d+)/i.exec(cookie)?.[1]), httpOnly: /;\s*HttpOnly\b/i.test(cookie) }));
    const assertRejection = async (lane, path, method) => {
      const before = await sessionRow();
      // Expired rows are pruned by Better Auth on first read, so later lanes may start from a deleted row.
      const wasExpired = before.expiresAt !== null && Date.parse(before.expiresAt) < Date.now() - 3_600_000;
      const wasDeleted = before.expiresAt === null && before.id === null;
      assert.ok(wasExpired || wasDeleted, `${lane} starts expired or deleted`);
      const response = await request(runtime, jar, path, { method, redirect: 'manual' });
      const cookies = sessionCookies(response);
      const after = await sessionRow();
      t.diagnostic(`${lane}: HTTP ${response.status}; Location=${response.headers.get('location')}; D1 ${before.expiresAt} → ${after.expiresAt}; session Set-Cookie ${JSON.stringify(cookies)}`);
      assert.notEqual(response.status, 200, `${lane} must not return protected content`);
      assert.ok(response.status === 303 || response.status === 302, `${lane} redirects to sign-in`);
      assert.ok(String(response.headers.get('location') ?? '').includes('/account/sign-in'), `${lane} redirects to sign-in`);
      assert.ok(!String(response.headers.get('location') ?? '').includes('organization_required'), `${lane} must not grant facility access`);
      assert.deepEqual(cookies, [], `${lane} must not emit a renewal Max-Age=604800 cookie`);
      // Better Auth either prunes the expired row or leaves it expired; both are rejection, never extension.
      if (wasDeleted) {
        assert.equal(after.expiresAt, null, `${lane} stays deleted`);
        assert.equal(after.id, null, `${lane} stays deleted`);
        assert.equal(after.count, 0, `${lane} keeps session count 0`);
      } else {
        const pruned = after.expiresAt === null && after.id === null && after.count === 0;
        const unchanged = after.expiresAt === before.expiresAt && after.id === before.id;
        assert.ok(pruned || unchanged, `${lane} must not extend D1 expiry (pruned or unchanged)`);
        assert.ok(after.expiresAt === null || Date.parse(after.expiresAt) <= Date.parse(before.expiresAt), `${lane} never extends D1`);
      }
      if (method !== 'HEAD') {
        const text = await response.text();
        assert.doesNotMatch(text, /Your stores|Signed in as/i, `${lane} leaks no protected content`);
      } else {
        await response.body?.cancel();
      }
    };

    await sessionRow('POST', 'mode=expire');
    const expiredInitial = await sessionRow();
    assert.ok(Date.parse(expiredInitial.expiresAt) < Date.now() - 3_600_000);
    await assertRejection('expired GET /account/sites', '/account/sites', 'GET');
    await assertRejection('expired HEAD /account/sites', '/account/sites', 'HEAD');
    await assertRejection('expired GET /account', '/account', 'GET');
  } finally {
    await stopRuntime(runtime);
  }
});

test('retained cookie after logout never renews on account pages', async t => {
  const runtime = await startMerchantTestRuntime();
  try {
    const email = 'revoked-replay@example.test';
    const { jar } = await signup(runtime, email);
    const expiryPath = `/__proof/session-expiry?email=${encodeURIComponent(email)}`;
    const sessionRow = async (method = 'GET') => {
      const response = await request(runtime, new Map(), expiryPath, { method });
      assert.equal(response.status, 200);
      return response.json();
    };
    const sessionCookies = response => response.headers.getSetCookie()
      .filter(cookie => /^[^=]*\.session_token=/.test(cookie))
      .map(cookie => ({ maxAge: Number(/;\s*Max-Age=(\d+)/i.exec(cookie)?.[1]), httpOnly: /;\s*HttpOnly\b/i.test(cookie) }));
    const retained = new Map(jar);
    const retainedHeader = cookieHeader(retained);
    assert.ok(retainedHeader.includes('.session_token='), 'retained cookie captures the signed token');
    // Logout with the live jar clears the cookie and deletes the D1 row.
    const logout = await request(runtime, jar, '/account/logout', { method: 'POST' });
    t.diagnostic(`logout: HTTP ${logout.status}; Set-Cookie ${JSON.stringify(sessionCookies(logout))}; retainedBytes=${retainedHeader.length}`);
    assert.equal(logout.status, 303);
    assert.deepEqual(sessionCookies(logout), [{ maxAge: 0, httpOnly: true }]);
    const afterLogout = await sessionRow();
    assert.equal(afterLogout.expiresAt, null);
    assert.equal(afterLogout.id, null);
    assert.equal(afterLogout.count, 0);

    const assertReplayRejection = async (lane, path, method) => {
      const replayJar = new Map(retained);
      assert.ok(cookieHeader(replayJar).length > 0);
      const before = await sessionRow();
      const response = await request(runtime, replayJar, path, { method, redirect: 'manual' });
      const cookies = sessionCookies(response);
      const after = await sessionRow();
      t.diagnostic(`${lane}: HTTP ${response.status}; Location=${response.headers.get('location')}; D1 id=${after.id} count=${after.count}; session Set-Cookie ${JSON.stringify(cookies)}`);
      assert.notEqual(response.status, 200, `${lane} must not return protected content`);
      assert.ok(response.status === 303 || response.status === 302, `${lane} redirects to sign-in`);
      assert.ok(String(response.headers.get('location') ?? '').includes('/account/sign-in'), `${lane} redirects to sign-in`);
      assert.deepEqual(cookies, [], `${lane} must not emit renewal`);
      assert.equal(after.count, 0, `${lane} D1 remains empty`);
      assert.equal(after.expiresAt, null, `${lane} D1 remains deleted`);
      if (method !== 'HEAD') {
        const text = await response.text();
        assert.doesNotMatch(text, /Your stores|Signed in as/i, `${lane} leaks no protected content`);
      } else {
        await response.body?.cancel();
      }
    };

    await assertReplayRejection('replay GET /account/sites', '/account/sites', 'GET');
    await assertReplayRejection('replay HEAD /account/sites', '/account/sites', 'HEAD');
    await assertReplayRejection('replay GET /account', '/account', 'GET');
  } finally {
    await stopRuntime(runtime);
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
