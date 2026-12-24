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
  const persistTo = await mkdtemp(join(tmpdir(), 'dk-late-email-'));
  let runtime;
  try {
    runtime = await startProductionEntry({ persistTo });
    const text = async (jar, path) => (await request(runtime, jar, path)).text();
    // Ages every waiting link and sign-up, as if its email had taken that long to arrive.
    const arrivesAfter = async minutes => {
      for (const { id, expiresAt } of await runtime.rows('SELECT id, expiresAt FROM verification')) {
        await runtime.rows('UPDATE verification SET expiresAt = ? WHERE id = ?', new Date(Date.parse(expiresAt) - minutes * 60_000).toISOString(), id);
      }
      await runtime.rows('UPDATE dinkuskit_signup_attempt SET expires_at = expires_at - ?', minutes * 60);
    };

    const email = 'late-mail@merchant.example', jar = new Map();
    const mail = await runtime.emailLink(jar, email);
    assert.match(mail.text, /works once and expires in 15 minutes\./);
    assert.match(await text(jar, '/account/check-email'), /works once and expires in 15 minutes\./);
    assert.match(mail.sent.headers.getSetCookie().find(cookie => cookie.startsWith('dk-signup-attempt=')), /; Max-Age=900;/);
    await arrivesAfter(14);
    assert.equal((await request(runtime, jar, mail.path)).headers.get('location'), `${runtime.origin}/account`);
    const { organizations } = await (await request(runtime, jar, '/api/account/organizations')).json();
    assert.equal(organizations.length, 1, 'the sign-up details last as long as the link, so the account gets its business');

    for (const page of ['signup', 'sign-in', 'recover']) {
      const late = await runtime.emailLink(new Map(), email, page);
      await arrivesAfter(16);
      const back = new URL((await request(runtime, new Map(), late.path)).headers.get('location'), runtime.origin);
      assert.equal(back.pathname, `/account/${page}`);
      assert.match(await text(new Map(), back.pathname + back.search), /role="alert"[^>]*>That link ran out or was already used\. Enter your email to get a new one\.</);
    }
    assert.match(await text(new Map(), '/account/sign-in?error=invalid_email'), /role="alert"[^>]*>Enter a valid email\.</);
    assert.match(await text(new Map(), '/account/signup?error=missing_intake'), /role="alert"[^>]*>Enter your email, a phone number/);
  } finally {
    await runtime?.stop();
    await rm(persistTo, { recursive: true, force: true });
  }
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
