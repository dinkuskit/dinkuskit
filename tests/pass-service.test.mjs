import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import Database from 'better-sqlite3';
import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';
import { checkoutSettingsJson } from '../src/account/commerce-settings.ts';
import { ACCOUNT_ISSUER, PAYMENTS_ORIGIN } from '../src/account/config.ts';
import { createLocalTestKeys, signServicePass } from '../src/account/jwt.ts';
import { handlePassService } from '../src/account/pass-service.ts';
import { proofUrlFor } from '../src/account/proof-fetch.ts';

const STORE = 'https://store.example.test';
const ISSUER = 'https://passes.example.test';
const COMMERCE = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_selfhostedcomm01/settings' };
const SELF_HOSTED_COMMERCE_CALLBACK = STORE + COMMERCE.callback;
const FOREIGN_COMMERCE_CALLBACK = 'https://store.example.test/_emdash/admin/plugins/r_unknown000000001/settings';
const PAYMENTS = { client_id: 'dinkus-payments-emdash', service: 'payments', callback: '/_emdash/admin/plugins/r_3brsc2on3bu673rn/status' };
const ALLOWED_PROOF_PATHS = new Set([
  '/_emdash/api/plugins/r_selfhostedcomm01/store-proof',
  '/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof',
]);

function openDb() {
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  const db = {
    // D1 prepares lazily. better-sqlite3 compiles immediately and rejects a
    // missing table, which the migration probe expects to fail inside batch.
    prepare(sql) {
      let args = [];
      let stmt;
      const compiled = () => (stmt ??= sqlite.prepare(sql));
      const ran = () => {
        const ready = compiled();
        return ready.reader
          ? { success: true, results: ready.all(...args) }
          : { success: true, meta: { changes: ready.run(...args).changes } };
      };
      const query = {
        bind(...values) { args = values; return query; },
        async first() { return compiled().get(...args) ?? null; },
        async all() { return { success: true, results: compiled().all(...args) }; },
        async run() { return ran(); },
        execute() { return ran(); },
      };
      return query;
    },
    async batch(queries) { return sqlite.transaction(() => queries.map(query => query.execute()))(); },
  };
  return { db, close: () => sqlite.close() };
}

async function boot() {
  const { db, close } = openDb();
  const keys = await createLocalTestKeys();
  let receipt = null;
  const proofCalls = [];
  const env = {
    MERCHANT_DB: db,
    MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(keys.privateJwk),
    PASS_ISSUER: ISSUER,
    PASS_BASE_URL: ISSUER,
    PAYMENTS_ORIGIN: 'https://payments.example.test',
    SHIP_ORIGIN: 'https://ship.example.test',
    COUPONS_ORIGIN: 'https://coupons.example.test',
    PASS_OWNER_TOKEN: 'owner-token-0123456789abcd',
    PASS_OWNER_EMAIL: 'owner@example.test',
    SELF_HOSTED_COMMERCE_CALLBACK,
  };
  const deps = {
    proofFetch: async input => {
      proofCalls.push(input);
      const url = proofUrlFor(input.siteOrigin, input.connectionId, input.clientId, input.service, input.callbackUri, input.extraRegistered);
      if (url.pathname === '/_emdash/api/plugins/plugins/store-proof' || !ALLOWED_PROOF_PATHS.has(url.pathname)) {
        return { ok: false, reason: 'proof_unavailable', transport: 'simulation' };
      }
      return { ok: true, transport: 'simulation', receipt };
    },
    fetchStatus: async () => ({ status: 200, body: { state: 'ready', bindingRef: 'bind_test', connectionEvidence: { provider: 'stripe', accountRef: 'acct_teststore' } } }),
  };
  const call = (path, init = {}) => handlePassService(new Request(`${ISSUER}${path}`, init), env, deps);
  const owner = { authorization: `Bearer ${env.PASS_OWNER_TOKEN}` };
  return { env, close, call, owner, proofCalls, remember: (started, request) => { receipt = started && {
    version: 2, connection_id: started.connection_id, challenge: started.challenge, client_id: request.client_id,
    service: request.service, site_id: started.site_id, site_origin: STORE, callback_uri: request.callback_uri,
    code_challenge: request.code_challenge, expires_at: started.expires_at,
  }; } };
}

function connectBody(install) {
  const verifier = randomBytes(32).toString('base64url');
  const request = {
    protocol_version: 2, client_id: install.client_id, service: install.service, site_origin: STORE,
    callback_uri: STORE + install.callback, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  };
  return { verifier, request };
}

test('a pass service with no settings fails closed', async () => {
  const response = await handlePassService(new Request(`${ISSUER}/api/store-passes`, { method: 'POST', body: '{}' }), {});
  assert.deepEqual([response.status, await response.json()], [503, { error: 'pass_service_not_configured' }]);
});

test('omitted pass config still signs and names dinkuskit.com', async () => {
  const keys = await createLocalTestKeys();
  const signed = await signServicePass({
    subject: 'business', siteId: 'site', audience: 'dinkuskit', scope: 'commerce:settings', privateJwkJson: JSON.stringify(keys.privateJwk),
  });
  assert.equal(signed.ok, true);
  assert.equal(decodeJwt(signed.token).iss, ACCOUNT_ISSUER);
  const hosted = JSON.parse(checkoutSettingsJson({
    siteId: 'site', siteOrigin: STORE,
    binding: { providerId: 'stripe', bindingRef: 'bind_test', stripeAccountId: 'acct_teststore', ready: true },
    settings: { shippingMode: 'flat', shippingMinor: 500, shippingRevision: 1, live: false },
    coupons: false, ship: false,
  }));
  assert.equal(hosted.issuer, ACCOUNT_ISSUER);
  assert.equal(hosted.paymentsOrigin, PAYMENTS_ORIGIN);
});

test('a self-hosted store connects, verifies its key, and reads checkout settings with a 5-minute pass', async () => {
  const pass = await boot();
  try {
    const commerce = connectBody(COMMERCE);
    const started = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) });
    const pending = await started.json();
    assert.equal(started.status, 200);
    assert.equal(pending.verification_uri, `${ISSUER}/account/connect?connection_id=${pending.connection_id}`);
    const page = await pass.call(`/account/connect?connection_id=${pending.connection_id}`);
    const form = await page.text();
    assert.equal(page.status, 200);
    assert.match(form, new RegExp(pending.connection_id));
    assert.doesNotMatch(form, new RegExp(pass.env.PASS_OWNER_TOKEN));

    const refused = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: 'Bearer wrong-owner-token-0000' },
      body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
    });
    assert.deepEqual([refused.status, await refused.json()], [401, { error: 'invalid_owner_token' }]);
    pass.remember(pending, commerce.request);
    const early = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: pending.connection_id, code_verifier: commerce.verifier }),
    });
    assert.deepEqual(await early.json(), { error: 'authorization_pending', interval: 5 });

    const approved = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
    });
    assert.deepEqual([approved.status, await approved.json()], [200, { approved: true }]);
    const exchanged = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: pending.connection_id, code_verifier: commerce.verifier }),
    });
    const commerceKey = await exchanged.json();
    assert.equal(exchanged.status, 200);
    assert.match(commerceKey.store_key, /^dk_store_[A-Za-z0-9_-]{43}$/);
    assert.equal(commerceKey.access_token, undefined);

    const payments = connectBody(PAYMENTS);
    const payStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(payments.request) })).json();
    pass.remember(payStart, payments.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: payStart.connection_id, action: 'approve' }),
    })).status, 200);
    const payToken = await (await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: PAYMENTS.client_id, connection_id: payStart.connection_id, code_verifier: payments.verifier }),
    })).json();
    assert.match(payToken.store_key, /^dk_store_/);
    const admin = decodeJwt(payToken.access_token);
    assert.equal(admin.iss, ISSUER);
    assert.equal(admin.exp - admin.iat, 300);

    const saved = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerceKey.site_id, shipping_mode: 'flat', shipping_amount: '5.00', payments_mode: 'test' }),
    });
    assert.deepEqual(await saved.json(), { saved: true, shipping_revision: 1 });

    const trade = (key, scope, audience, siteId = commerceKey.site_id) => pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ site_id: siteId, scope, audience }),
    });
    assert.deepEqual(await (await trade('nope', 'commerce:settings', 'dinkuskit')).json(), { error: 'invalid_store_key' });
    const unknown = `dk_store_${'a'.repeat(43)}`;
    assert.equal((await trade(unknown, 'commerce:settings', 'dinkuskit')).status, 401);
    assert.deepEqual(await (await trade(commerceKey.store_key, 'commerce:settings', 'dinkuskit', 'other-store')).json(), { error: 'site_mismatch' });
    assert.deepEqual(await (await trade(payToken.store_key, 'commerce:settings', 'dinkuskit')).json(), { error: 'scope_not_allowed' });

    const traded = await trade(commerceKey.store_key, 'commerce:settings', 'dinkuskit');
    const issued = await traded.json();
    assert.equal(traded.status, 200);
    assert.equal(issued.expires_in, 300);
    assert.equal(issued.token_type, 'Bearer');
    const jwks = await (await pass.call('/.well-known/jwks.json')).json();
    const { payload } = await jwtVerify(issued.access_token, createLocalJWKSet(jwks), { issuer: ISSUER, audience: 'dinkuskit' });
    assert.equal(payload.scope, 'commerce:settings');
    assert.equal(payload.site_id, commerceKey.site_id);
    assert.equal(payload.exp - payload.iat, 300);

    const settings = await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${issued.access_token}` } });
    const document = JSON.parse(await settings.text());
    assert.equal(settings.status, 200);
    assert.equal(document.issuer, ISSUER);
    assert.equal(document.paymentsOrigin, 'https://payments.example.test');
    assert.equal(document.siteId, commerceKey.site_id);
    assert.equal(document.commerceOrigin, STORE);
    assert.equal(document.mode, 'test');
    assert.equal(document.shipping.amount.minor, '500');
    const presentedKey = await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${commerceKey.store_key}` } });
    assert.deepEqual([presentedKey.status, await presentedKey.json()], [401, { error: 'invalid_pass' }]);

    // The self-hosted Commerce callback is exact: a foreign callback stays rejected, and a wrong owner token stays rejected.
    const foreign = connectBody({ client_id: COMMERCE.client_id, service: COMMERCE.service, callback: '/_emdash/admin/plugins/r_unknown000000001/settings' });
    const foreignStarted = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(foreign.request) });
    assert.deepEqual([foreignStarted.status, await foreignStarted.json()], [400, { error: 'invalid_callback' }]);
    // Wrong/rotated owner token still rejected on a fresh self-hosted pending connection.
    const second = connectBody(COMMERCE);
    const secondStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(second.request) })).json();
    pass.remember(secondStart, second.request);
    const wrong = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: 'Bearer rotated-owner-token-00000000' },
      body: JSON.stringify({ connection_id: secondStart.connection_id, action: 'approve' }),
    });
    assert.deepEqual([wrong.status, await wrong.json()], [401, { error: 'invalid_owner_token' }]);
    // The minted key is valid after correct approval with the right owner token.
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: secondStart.connection_id, action: 'approve' }),
    })).status, 200);
    const secondToken = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: secondStart.connection_id, code_verifier: second.verifier }),
    });
    const secondIssued = await secondToken.json();
    assert.match(secondIssued.store_key, /^dk_store_/);
  } finally { pass.close(); }
});

test('rotating the configured owner token retires the old one, and a same-path different-origin request is refused without proof fetching', async () => {
  const pass = await boot();
  try {
    const initialToken = pass.env.PASS_OWNER_TOKEN;
    const rotatedToken = 'owner-token-rotated-9876543210fedcba';
    assert.notEqual(rotatedToken, initialToken);

    // The initial token is allowed: a store connects, approves and exchanges through the worker entry point.
    const commerce = connectBody(COMMERCE);
    const startedBody = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(startedBody, commerce.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: startedBody.connection_id, action: 'approve' }),
    })).status, 200);
    assert.equal((await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: startedBody.connection_id, code_verifier: commerce.verifier }),
    })).status, 200);
    assert.ok(pass.proofCalls.length >= 1, 'legitimate approval fetches proof');

    // Rotate the configured secret. The same database now serves the new value.
    pass.env.PASS_OWNER_TOKEN = rotatedToken;
    const next = connectBody(COMMERCE);
    const nextBody = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(next.request) })).json();
    pass.remember(nextBody, next.request);
    const rotatedConsent = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${initialToken}` },
      body: JSON.stringify({ connection_id: nextBody.connection_id, action: 'approve' }),
    });
    assert.deepEqual([rotatedConsent.status, await rotatedConsent.json()], [401, { error: 'invalid_owner_token' }]);
    const rotatedSettings = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { authorization: `Bearer ${initialToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: nextBody.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    });
    assert.deepEqual([rotatedSettings.status, await rotatedSettings.json()], [401, { error: 'invalid_owner_token' }]);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedToken}` },
      body: JSON.stringify({ connection_id: nextBody.connection_id, action: 'approve' }),
    })).status, 200);
    assert.equal((await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: nextBody.connection_id, code_verifier: next.verifier }),
    })).status, 200);

    // Same path, different origin than the configured callback: refused, and no proof is fetched.
    const before = pass.proofCalls.length;
    const otherOrigin = 'https://other.example.com';
    const otherVerifier = randomBytes(32).toString('base64url');
    const otherRequest = {
      protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service, site_origin: otherOrigin,
      callback_uri: otherOrigin + COMMERCE.callback,
      code_challenge: createHash('sha256').update(otherVerifier).digest('base64url'), code_challenge_method: 'S256',
    };
    const rejected = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(otherRequest) });
    assert.deepEqual([rejected.status, await rejected.json()], [400, { error: 'invalid_callback' }]);
    assert.equal(pass.proofCalls.length, before, 'proof fetching must not run for the refused origin');
  } finally { pass.close(); }
});

test('an issuer with a path publishes keys only at that path', async () => {
  const pass = await boot();
  pass.env.PASS_ISSUER = `${ISSUER}/account`;
  try {
    assert.equal((await pass.call('/account/.well-known/jwks.json')).status, 200);
    assert.equal((await pass.call('/.well-known/jwks.json')).status, 404);
  } finally { pass.close(); }
});
