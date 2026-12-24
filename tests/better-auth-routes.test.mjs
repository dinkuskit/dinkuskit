import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  completeLink,
  completeProofMail,
  request,
  signup,
  startMerchantTestRuntime,
  startProductionWorker,
  stopRuntime,
  takeMail,
  testSecret,
} from './helpers/merchant-harness.mjs';
import { startProductionEntry } from './helpers/production-entry.mjs';

const ALICE = 'alice@merchant.example';
const BOB = 'bob@merchant.example';

/** The built site exactly as it deploys, with its own D1 (tests/helpers/production-entry.mjs). */
async function withProductionEntry(run) {
  const persistTo = await mkdtemp(join(tmpdir(), 'dk-late-email-'));
  let runtime;
  try {
    runtime = await startProductionEntry({ persistTo });
    await run(runtime);
  } finally {
    await runtime?.stop();
    await rm(persistTo, { recursive: true, force: true });
  }
}
/** Ages every waiting link and sign-up, as if its email had taken that long to arrive. */
async function arrivesAfter(runtime, minutes) {
  for (const { id, expiresAt } of await runtime.rows('SELECT id, expiresAt FROM verification')) {
    await runtime.rows('UPDATE verification SET expiresAt = ? WHERE id = ?', new Date(Date.parse(expiresAt) - minutes * 60_000).toISOString(), id);
  }
  await runtime.rows('UPDATE dinkuskit_signup_attempt SET expires_at = expires_at - ?', minutes * 60);
}

test('built workerd Astro routes: signup, isolation, persistence, CSRF, disable', async (t) => {
  const first = await startMerchantTestRuntime();
  const aliceJar = new Map();
  const bobJar = new Map();
  try {
    const signupPage = await request(first, aliceJar, '/account/signup');
    assert.equal(signupPage.status, 200);
    assert.match(await signupPage.text(), /Create your account/);

    const protectedPage = await request(first, aliceJar, '/account', { redirect: 'manual' });
    assert.equal(protectedPage.status, 303);
    assert.equal(protectedPage.headers.get('location'), '/account/sign-in');

    const alice = await signup(first, ALICE, aliceJar);
    assert.equal(alice.posted.status, 303);
    assert.equal(alice.mail.hasToken, true);

    const aliceAccount = await request(first, aliceJar, '/account');
    assert.equal(aliceAccount.status, 200);
    const aliceHtml = await aliceAccount.text();
    assert.match(aliceHtml, /Signed in as alice@merchant\.example/);
    assert.match(aliceHtml, /alice@merchant\.example/);
    assert.doesNotMatch(aliceHtml, /Account:/);

    await signup(first, BOB, bobJar);
    const bobHtml = await (await request(first, bobJar, '/account')).text();
    assert.match(bobHtml, /bob@merchant\.example/);
    assert.doesNotMatch(bobHtml, /alice@merchant\.example/);

    const reused = await completeLink(first, new Map(), 'not-a-real-token');
    assert.ok([302, 303, 307].includes(reused.status));

    const foreignSignup = await request(first, new Map(), '/account/signup', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent('eve@merchant.example')}`,
    });
    assert.equal(foreignSignup.status, 403);

    const missingOriginSignup = await request(first, new Map(), '/account/signup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent('eve@merchant.example')}`,
      omitOrigin: true,
    });
    assert.equal(missingOriginSignup.status, 403);

    const foreignDisable = await request(first, aliceJar, '/account', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=disable',
    });
    assert.equal(foreignDisable.status, 403);
    assert.equal((await request(first, aliceJar, '/account')).status, 200);

    const missingOriginDisable = await request(first, aliceJar, '/account', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=disable',
      omitOrigin: true,
    });
    assert.equal(missingOriginDisable.status, 403);
    assert.equal((await request(first, aliceJar, '/account')).status, 200);

    const noAction = await request(first, aliceJar, '/account', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'ignored=1',
    });
    assert.ok([200, 303].includes(noAction.status));
    assert.equal((await request(first, aliceJar, '/account')).status, 200);

    const tokens = await request(first, aliceJar, '/account/tokens', { method: 'POST', body: '{}' });
    assert.equal(tokens.status, 403);

    assert.equal((await request(first, aliceJar, '/account', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'action=disable',
    })).status, 303);
    assert.equal((await request(first, aliceJar, '/account', { redirect: 'manual' })).status, 200);

    assert.equal((await request(first, new Map(), '/account/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: `email=${encodeURIComponent(ALICE)}`,
    })).status, 303);
    assert.ok(await takeMail(first, ALICE));

    await first.worker.stop();
    const restarted = await startMerchantTestRuntime({ persistTo: first.persistTo, secret: first.secret });
    try {
      assert.equal((await request(restarted, bobJar, '/account')).status, 200);
      assert.equal((await request(restarted, bobJar, '/account/logout', { method: 'POST' })).status, 303);
      assert.equal((await request(restarted, bobJar, '/account', { redirect: 'manual' })).status, 303);

      await t.test('expired verification is rejected', async () => {
        assert.equal((await request(restarted, new Map(), '/account/recover', {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: `email=${encodeURIComponent(BOB)}`,
        })).status, 303);
        // No body: the route never reads one, and an unread body can make the dev proxy drop the next request.
        await request(restarted, new Map(), '/__proof/expire-verification', { method: 'POST' });
        const expired = await completeProofMail(restarted, new Map(), BOB);
        assert.match(expired.headers.get('location') ?? '', /error=/);
      });
    } finally {
      await stopRuntime({ ...restarted, ownedPersist: true });
    }
  } finally {
    try { await first.worker.stop(); } catch {}
  }
});

test('an email that arrives late still works for the 15 minutes it promises, then says the link ran out', async () => {
  await withProductionEntry(async runtime => {
    const text = async (jar, path) => (await request(runtime, jar, path)).text();
    const email = 'late-mail@merchant.example', jar = new Map();
    const mail = await runtime.emailLink(jar, email);
    assert.match(mail.text, /works once and expires in 15 minutes\./);
    assert.match(await text(jar, '/account/check-email'), /works once and expires in 15 minutes\./);
    assert.match(mail.sent.headers.getSetCookie().find(cookie => cookie.startsWith('dk-signup-attempt=')), /; Max-Age=900;/);
    await arrivesAfter(runtime, 14);
    assert.equal((await request(runtime, jar, mail.path)).headers.get('location'), `${runtime.origin}/account`);
    const { organizations } = await (await request(runtime, jar, '/api/account/organizations')).json();
    assert.equal(organizations.length, 1, 'the sign-up details last as long as the link, so the account gets its business');

    for (const page of ['signup', 'sign-in', 'recover']) {
      const late = await runtime.emailLink(new Map(), email, page);
      await arrivesAfter(runtime, 16);
      const back = new URL((await request(runtime, new Map(), late.path)).headers.get('location'), runtime.origin);
      assert.equal(back.pathname, `/account/${page}`);
      assert.match(await text(new Map(), back.pathname + back.search), /role="alert"[^>]*>That link ran out or was already used\. Enter your email to get a new one\.</);
    }
    assert.match(await text(new Map(), '/account/sign-in?error=invalid_email'), /role="alert"[^>]*>Enter a valid email\.</);
    assert.match(await text(new Map(), '/account/signup?error=missing_intake'), /role="alert"[^>]*>Enter your email, a phone number/);
  });
});

test('a link that waited 14 minutes works once, and not at all for an account disabled meanwhile', async t => {
  await withProductionEntry(async runtime => {
    // Every row that opening a link can add or use up.
    const written = async () => (await runtime.rows(`SELECT (SELECT COUNT(*) FROM session) AS sessions, (SELECT COUNT(*) FROM "user") AS users,
      (SELECT COUNT(*) FROM dinkuskit_signup_profile) AS signups, (SELECT COUNT(*) FROM dinkuskit_organization) AS businesses,
      (SELECT COUNT(*) FROM dinkuskit_signup_attempt WHERE consumed_at IS NOT NULL) AS usedDetails`))[0];
    const open = async (label, jar, path) => {
      const before = await written(), response = await request(runtime, jar, path), after = await written();
      const added = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
      const { pathname, search } = new URL(response.headers.get('location'), runtime.origin);
      const signedIn = response.headers.getSetCookie().some(cookie => /^dk-merchant\.session_token=[^;]/.test(cookie));
      t.diagnostic(`${label} -> ${pathname}${search} signedIn=${signedIn} added=${JSON.stringify(added)}`);
      return { to: pathname + search, signedIn, added };
    };
    const refused = error => ({ to: `/account/signup?error=${error}`, signedIn: false, added: { sessions: 0, users: 0, signups: 0, businesses: 0, usedDetails: 0 } });

    const owner = new Map(), mail = await runtime.emailLink(owner, 'late-once@merchant.example');
    await arrivesAfter(runtime, 14);
    assert.deepEqual(await open('first use, 14 minutes late', owner, mail.path), { to: '/account', signedIn: true, added: { sessions: 1, users: 1, signups: 1, businesses: 1, usedDetails: 1 } });
    assert.deepEqual(await open('same link again, same browser', owner, mail.path), refused('INVALID_TOKEN'));
    assert.deepEqual(await open('same link again, another browser', new Map(), mail.path), refused('INVALID_TOKEN'));

    // Signed up on a laptop but opened on a phone: a login with no business, which its owner may disable.
    const email = 'late-disabled@merchant.example', phone = new Map();
    assert.equal((await open('opened on another device', phone, (await runtime.emailLink(new Map(), email)).path)).signedIn, true);
    const waiting = await runtime.emailLink(phone, email);
    await request(runtime, phone, '/account', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'action=disable' });
    assert.deepEqual(await runtime.rows('SELECT a.disabled FROM dinkuskit_account a JOIN "user" u ON u.id = a.user_id WHERE u.email = ?', email), [{ disabled: 1 }]);
    await arrivesAfter(runtime, 14);
    assert.deepEqual(await open('account disabled after the email was sent', phone, waiting.path), refused('failed_to_create_session'));
  });
});

test('production worker does not expose proof routes', async () => {
  const runtime = await startProductionWorker({ vars: { MERCHANT_PROOF_SINK: '1' } });
  try {
    const take = await runtime.worker.fetch(new URL('/__proof/mail/take', runtime.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: runtime.origin },
      body: JSON.stringify({ email: 'anyone@merchant.example' }),
    });
    assert.notEqual(take.status, 200);
    const signup = await runtime.worker.fetch(new URL('/account/signup', runtime.origin), { redirect: 'manual' });
    assert.equal(signup.status, 503);
  } finally {
    await runtime.worker.stop();
    await stopRuntime({ ...runtime, ownedPersist: false });
  }
});

test('configured trailing-slash baseURL accepts the browser origin; foreign, missing, and malformed stay closed', async () => {
  const secret = testSecret();
  const runtime = await startProductionWorker({ secret, origin: 'https://dinkuskit.com/' });
  try {
    const valid = await request(runtime, new Map(), '/account/sign-in', {
      method: 'POST',
      headers: { origin: 'https://dinkuskit.com', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=unknown-origin-probe%40merchant.example',
    });
    assert.equal(valid.status, 303);
    assert.equal(valid.headers.get('location'), '/account/check-email');

    const foreign = await request(runtime, new Map(), '/account/sign-in', {
      method: 'POST',
      headers: { origin: 'https://evil.example', 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=unknown-origin-probe%40merchant.example',
    });
    assert.equal(foreign.status, 403);
    assert.equal((await foreign.json()).error, 'invalid_origin');

    const missing = await request(runtime, new Map(), '/account/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'email=unknown-origin-probe%40merchant.example',
      omitOrigin: true,
    });
    assert.equal(missing.status, 403);
    assert.equal((await missing.json()).error, 'invalid_origin');
  } finally {
    await stopRuntime(runtime);
  }

  for (const origin of [
    'https://dinkuskit.com/account',
    'ftp://dinkuskit.com',
    'https://' + 'user:x@dinkuskit.com/',
    'https://dinkuskit.com/?q=1',
    'https://dinkuskit.com/#frag',
  ]) {
    const malformed = await startProductionWorker({ secret, origin });
    try {
      const signup = await malformed.worker.fetch(new URL('/account/signup', malformed.origin), { redirect: 'manual' });
      assert.equal(signup.status, 503, origin);
    } finally {
      await stopRuntime(malformed);
    }
  }

  const captured = await startMerchantTestRuntime({ trailingSlashBaseURL: true });
  try {
    const result = await signup(captured, 'slash@merchant.example');
    assert.equal(result.posted.status, 303);
    assert.equal(result.mail.hasToken, true);
    assert.equal(result.completed.status, 303);
    assert.equal((await request(captured, result.jar, '/account')).status, 200);
  } finally {
    await stopRuntime(captured);
  }
});

test('production entry ignores rogue simulation bindings', async () => {
  const runtime = await startProductionWorker({ rogueTestBindings: true });
  try {
    const take = await runtime.worker.fetch(new URL('/__proof/mail/take', runtime.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: runtime.origin },
      body: JSON.stringify({ email: 'rogue@merchant.example' }),
    });
    assert.notEqual(take.status, 200);
    const receipt = await runtime.worker.fetch(new URL('/__proof/receipt', runtime.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: runtime.origin },
      body: JSON.stringify({ connection_id: 'rogue', version: 1 }),
    });
    assert.notEqual(receipt.status, 200);
    const signup = await runtime.worker.fetch(new URL('/account/signup', runtime.origin), { redirect: 'manual' });
    assert.equal(signup.status, 503);
  } finally {
    await stopRuntime({ ...runtime, ownedPersist: false });
  }
});

test('production entry denies CMS namespace and ignores rogue unlock bindings', async () => {
  const runtime = await startProductionWorker({
    rogueTestBindings: true,
    vars: { MERCHANT_PROOF_SINK: '1', ASTRO_DEV: '1' },
  });
  try {
    const denied = [
      '/_emdash/admin',
      '/_emdash/admin/setup',
      '/_emdash/admin/setup?dev=1',
      '/_emdash/api/setup',
      '/_emdash/api/media/file/missing',
      '/%5F%65%6D%64%61%73%68/admin',
      '//_emdash/admin/setup',
    ];
    for (const path of denied) {
      const response = await runtime.worker.fetch(`${runtime.origin}${path}`, {
        redirect: 'manual',
        headers: {
          Host: 'localhost',
          origin: 'http://localhost',
          cookie: 'emdash_session=fake; cms_proof=1',
        },
      });
      assert.equal(response.status, 404, path);
      assert.equal(response.headers.get('location'), null, path);
    }
    const setup = await runtime.worker.fetch(new URL('/_emdash/api/setup/admin', runtime.origin), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', origin: runtime.origin },
      body: JSON.stringify({ email: 'rogue-cms@example.test', name: 'Rogue' }),
    });
    assert.equal(setup.status, 404);
    const take = await runtime.worker.fetch(new URL('/__proof/mail/take', runtime.origin), {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: runtime.origin },
      body: JSON.stringify({ email: 'rogue-cms@example.test' }),
    });
    assert.notEqual(take.status, 200);
  } finally {
    await stopRuntime({ ...runtime, ownedPersist: false });
  }
});
