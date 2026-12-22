import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import Database from 'better-sqlite3';
import { createLocalJWKSet, decodeJwt, jwtVerify } from 'jose';
import { checkoutSettingsJson } from '../src/account/commerce-settings.ts';
import { ACCOUNT_ISSUER, PAYMENTS_ORIGIN } from '../src/account/config.ts';
import { exchangeStoreConnectionToken } from '../src/account/connect.ts';
import { createLocalTestKeys, signServicePass } from '../src/account/jwt.ts';
import { handlePassService } from '../src/account/pass-service.ts';
import { proofUrlFor } from '../src/account/proof-fetch.ts';
import { shipDestination, SHIP_SANDBOX_ORIGIN } from '../src/account/ship-recipient.ts';

const STORE = 'https://store.example.test';
const ISSUER = 'https://passes.example.test';
const COMMERCE = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_selfhostedcomm01/settings' };
const SELF_HOSTED_COMMERCE_CALLBACK = STORE + COMMERCE.callback;
const FOREIGN_COMMERCE_CALLBACK = 'https://store.example.test/_emdash/admin/plugins/r_unknown000000001/settings';
const PAYMENTS = { client_id: 'dinkus-payments-emdash', service: 'payments', callback: '/_emdash/admin/plugins/r_3brsc2on3bu673rn/status' };
const SHIP = { client_id: 'dinkus-ship-emdash', service: 'ship', callback: '/_emdash/admin/plugins/r_ehdlg5cxkb3ffqvr/shipping' };
const ALLOWED_PROOF_PATHS = new Set([
  '/_emdash/api/plugins/r_selfhostedcomm01/store-proof',
  '/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof',
  '/_emdash/api/plugins/r_ehdlg5cxkb3ffqvr/store-proof',
]);

function wrapDb(sqlite) {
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
  return db;
}

function openDb(existingSqlite) {
  const sqlite = existingSqlite ?? new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  return { db: wrapDb(sqlite), sqlite, close: () => sqlite.close() };
}

// Stored authority state: connections, identities, grants, keys and settings.
// Snapshots are canonical (rows sorted by their JSON form) so equality means
// the stored rows are byte-identical. Logs carry only counts and a digest.
const AUTHORITY_TABLES = [
  'dinkuskit_store_connection',
  'dinkuskit_store_identity',
  'dinkuskit_service_grant',
  'dinkuskit_store_key',
  'dinkuskit_plugin_key',
  'dinkuskit_commerce_settings',
];

function snapshotAuthority(sqlite) {
  const tables = {};
  for (const table of AUTHORITY_TABLES) {
    let rows = null;
    try { rows = sqlite.prepare(`SELECT * FROM "${table}"`).all(); } catch { rows = null; }
    tables[table] = rows === null ? null : rows.map(row => JSON.stringify(row)).sort();
  }
  const canonical = JSON.stringify(tables);
  const counts = Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows === null ? null : rows.length]));
  return { canonical, counts, digest: createHash('sha256').update(canonical).digest('hex') };
}

function logRedactedSnapshot(label, snapshot) {
  console.log(`[d1-redacted] ${label} counts=${JSON.stringify(snapshot.counts)} digest=${snapshot.digest.slice(0, 16)}`);
}

function assertNoAuthorityWrites(sqlite, before, label) {
  const after = snapshotAuthority(sqlite);
  logRedactedSnapshot(`${label} after`, after);
  assert.deepEqual(after.counts, before.counts, `${label}: stored row counts changed`);
  assert.equal(after.canonical, before.canonical, `${label}: stored authority rows changed`);
  return after;
}

const sha256Hex = value => createHash('sha256').update(value).digest('hex');

async function boot(existingSqlite) {
  const { db, sqlite, close } = openDb(existingSqlite);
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
  return { env, close, call, owner, proofCalls, sqlite, remember: (started, request) => { receipt = started && {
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

    const beforeWrongOwner = snapshotAuthority(pass.sqlite);
    logRedactedSnapshot('wrong owner token before', beforeWrongOwner);
    const refused = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: 'Bearer wrong-owner-token-0000' },
      body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
    });
    assert.deepEqual([refused.status, await refused.json()], [401, { error: 'invalid_owner_token' }]);
    assertNoAuthorityWrites(pass.sqlite, beforeWrongOwner, 'wrong owner token consent');
    assert.deepEqual(
      pass.sqlite.prepare('SELECT status, consented_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(pending.connection_id),
      { status: 'pending', consented_at: null },
      'wrong owner token must leave the stored connection pending',
    );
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
    const beforeSecondWrong = snapshotAuthority(pass.sqlite);
    logRedactedSnapshot('second wrong owner token before', beforeSecondWrong);
    const wrong = await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: 'Bearer rotated-owner-token-00000000' },
      body: JSON.stringify({ connection_id: secondStart.connection_id, action: 'approve' }),
    });
    assert.deepEqual([wrong.status, await wrong.json()], [401, { error: 'invalid_owner_token' }]);
    assertNoAuthorityWrites(pass.sqlite, beforeSecondWrong, 'second wrong owner token consent');
    assert.deepEqual(
      pass.sqlite.prepare('SELECT status, consented_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(secondStart.connection_id),
      { status: 'pending', consented_at: null },
    );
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
    const beforeRotatedOut = snapshotAuthority(pass.sqlite);
    logRedactedSnapshot('rotated-out owner token before', beforeRotatedOut);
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
    assertNoAuthorityWrites(pass.sqlite, beforeRotatedOut, 'rotated-out owner token consent and settings');
    assert.deepEqual(
      pass.sqlite.prepare('SELECT status, consented_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(nextBody.connection_id),
      { status: 'pending', consented_at: null },
      'rotated-out token must leave the stored connection pending',
    );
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

test('replaced and cancelled plugin keys gain no new authority, with stored-state proof', async () => {
  const pass = await boot();
  try {
    const connect = async () => {
      const body = connectBody(COMMERCE);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const exchanged = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      assert.equal(exchanged.status, 200);
      return exchanged.json();
    };
    const trade = (key, siteId) => pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${key}` },
      body: JSON.stringify({ site_id: siteId, scope: 'store:connection', audience: 'dinkuskit' }),
    });
    const readConnection = token => pass.call('/api/store-connection', { headers: { authorization: `Bearer ${token}` } });
    const storedKeyHashes = siteId => pass.sqlite
      .prepare('SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?')
      .all(siteId, 'commerce').map(row => row.key_hash);

    const first = await connect();
    const firstTrade = await trade(first.store_key, first.site_id);
    assert.equal(firstTrade.status, 200);
    const firstPass = (await firstTrade.json()).access_token;
    assert.equal(decodeJwt(firstPass).exp - decodeJwt(firstPass).iat, 300, 'issued pass follows the documented 300-second lifetime');
    assert.equal((await readConnection(firstPass)).status, 200);

    // Reconnecting replaces the stored key in place: one row, new hash.
    const second = await connect();
    assert.notEqual(second.store_key, first.store_key);
    assert.equal(second.site_id, first.site_id);
    assert.deepEqual(storedKeyHashes(first.site_id), [sha256Hex(second.store_key)], 'only the replacement key hash is stored');
    logRedactedSnapshot('after key replacement', snapshotAuthority(pass.sqlite));

    let before = snapshotAuthority(pass.sqlite);
    const replacedTrade = await trade(first.store_key, first.site_id);
    assert.deepEqual([replacedTrade.status, await replacedTrade.json()], [401, { error: 'invalid_store_key' }]);
    assertNoAuthorityWrites(pass.sqlite, before, 'replaced key trade');
    const replacedRead = await readConnection(firstPass);
    assert.deepEqual([replacedRead.status, await replacedRead.json()], [401, { error: 'invalid_pass' }]);
    assertNoAuthorityWrites(pass.sqlite, before, 'replaced key pass read');

    const secondTrade = await trade(second.store_key, second.site_id);
    assert.equal(secondTrade.status, 200);
    const secondPass = (await secondTrade.json()).access_token;
    assert.equal((await readConnection(secondPass)).status, 200);

    // Cancelling (uninstall) deletes the stored key row.
    assert.equal((await pass.call('/api/store-keys/cancel', {
      method: 'POST', headers: { authorization: `Bearer ${second.store_key}` },
      body: JSON.stringify({ site_id: second.site_id }),
    })).status, 200);
    assert.deepEqual(storedKeyHashes(second.site_id), [], 'cancel deletes the stored plugin key');
    logRedactedSnapshot('after key cancel', snapshotAuthority(pass.sqlite));

    before = snapshotAuthority(pass.sqlite);
    const cancelledTrade = await trade(second.store_key, second.site_id);
    assert.deepEqual([cancelledTrade.status, await cancelledTrade.json()], [401, { error: 'invalid_store_key' }]);
    assertNoAuthorityWrites(pass.sqlite, before, 'cancelled key trade');
    const cancelledRead = await readConnection(secondPass);
    assert.deepEqual([cancelledRead.status, await cancelledRead.json()], [401, { error: 'invalid_pass' }]);
    assertNoAuthorityWrites(pass.sqlite, before, 'cancelled key pass read');

    // A fresh Connect mints a new key; the cancelled one stays dead.
    const third = await connect();
    assert.deepEqual(storedKeyHashes(third.site_id), [sha256Hex(third.store_key)]);
    assert.equal((await trade(third.store_key, third.site_id)).status, 200);
    before = snapshotAuthority(pass.sqlite);
    const staleTrade = await trade(second.store_key, second.site_id);
    assert.deepEqual([staleTrade.status, await staleTrade.json()], [401, { error: 'invalid_store_key' }]);
    assertNoAuthorityWrites(pass.sqlite, before, 'cancelled key after reconnect');
  } finally { pass.close(); }
});

test('a pre-upgrade database keeps its connections, keys and settings byte-identical under the upgraded worker', async () => {
  // Realistic stored state, created through the real Connect and settings flow.
  const source = await boot();
  let upgraded = null;
  try {
    const connectOn = async (runtime, install) => {
      const body = connectBody(install);
      const started = await (await runtime.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      runtime.remember(started, body.request);
      assert.equal((await runtime.call('/api/store-connections/consent', {
        method: 'POST', headers: runtime.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const exchanged = await runtime.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      assert.equal(exchanged.status, 200);
      return exchanged.json();
    };
    const commerceKey = await connectOn(source, COMMERCE);
    await connectOn(source, PAYMENTS);
    const saved = await source.call('/api/commerce-settings', {
      method: 'POST', headers: { ...source.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerceKey.site_id, shipping_mode: 'flat', shipping_amount: '5.00', payments_mode: 'test' }),
    });
    assert.deepEqual(await saved.json(), { saved: true, shipping_revision: 1 });

    // Pre-upgrade database: built only from the on-disk migration SQL files
    // (the schema that predates this worker), then populated with the rows above.
    const preSqlite = new Database(':memory:');
    const migrationsDir = new URL('../migrations/merchant/', import.meta.url);
    const migrationFiles = readdirSync(migrationsDir).filter(name => name.endsWith('.sql')).sort();
    assert.ok(migrationFiles.length >= 16, `expected the full pre-upgrade migration set, got ${migrationFiles.length}`);
    for (const name of migrationFiles) preSqlite.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
    preSqlite.pragma('foreign_keys = OFF');
    const tableNames = source.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('dinkuskit_schema_migrations', 'dinkuskit_pass_service_owner') ORDER BY name")
      .all().map(row => row.name);
    for (const table of tableNames) {
      const rows = source.sqlite.prepare(`SELECT * FROM "${table}"`).all();
      if (rows.length === 0) continue;
      const columns = Object.keys(rows[0]);
      const insert = preSqlite.prepare(
        `INSERT INTO "${table}" (${columns.map(column => `"${column}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      );
      for (const row of rows) insert.run(...columns.map(column => row[column]));
    }
    preSqlite.pragma('foreign_keys = ON');
    const beforeUpgrade = snapshotAuthority(preSqlite);
    logRedactedSnapshot('pre-upgrade database before upgraded worker', beforeUpgrade);
    assert.ok(beforeUpgrade.counts.dinkuskit_store_connection >= 2, 'seeded connections present');
    assert.ok(beforeUpgrade.counts.dinkuskit_plugin_key >= 2, 'seeded plugin keys present');
    assert.equal(beforeUpgrade.counts.dinkuskit_commerce_settings, 1, 'seeded settings present');

    // Upgraded worker on that database: a fresh wrapper reruns the migration check via a DB-backed route.
    upgraded = await boot(preSqlite);
    assert.equal((await upgraded.call('/.well-known/jwks.json')).status, 200);
    const lookupAfterUpgrade = await upgraded.call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
        site_origin: STORE, callback_uri: SELF_HOSTED_COMMERCE_CALLBACK,
      }),
    });
    assert.deepEqual([lookupAfterUpgrade.status, await lookupAfterUpgrade.json()], [200, { finish_setup: true }]);
    const afterUpgrade = snapshotAuthority(preSqlite);
    logRedactedSnapshot('pre-upgrade database after upgraded worker', afterUpgrade);
    assert.deepEqual(afterUpgrade.counts, beforeUpgrade.counts, 'upgrade must not add or drop authority rows');
    assert.equal(afterUpgrade.canonical, beforeUpgrade.canonical, 'existing connections, keys and settings must be byte-identical after upgrade');

    // The preserved key still trades and the preserved settings still read back.
    const traded = await upgraded.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerceKey.store_key}` },
      body: JSON.stringify({ site_id: commerceKey.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    const issued = await traded.json();
    assert.equal(traded.status, 200, 'pre-upgrade plugin key must still trade after upgrade');
    assert.equal(issued.expires_in, 300);
    const settings = await upgraded.call('/api/commerce-settings', { headers: { authorization: `Bearer ${issued.access_token}` } });
    assert.equal(settings.status, 200);
    assert.equal(JSON.parse(await settings.text()).shipping.amount.minor, '500', 'pre-upgrade settings survive the upgrade');
  } finally {
    upgraded?.close();
    source.close();
  }
});

test('an issuer with a path publishes keys only at that path', async () => {
  const pass = await boot();
  pass.env.PASS_ISSUER = `${ISSUER}/account`;
  try {
    assert.equal((await pass.call('/account/.well-known/jwks.json')).status, 200);
    assert.equal((await pass.call('/.well-known/jwks.json')).status, 404);
  } finally { pass.close(); }
});

test('security regression 1: owner token stays strictly scoped to pass-owner-org and never takes over a second org in D1', async () => {
  const pass = await boot();
  try {
    // Bootstrap the pass service DB with pass-owner-org via a normal Connect.
    const commerce = connectBody(COMMERCE);
    const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(started, commerce.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
    })).status, 200);

    // Seed a second business + store in the same D1 database.
    const now = Math.floor(Date.now() / 1000);
    pass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('second-user', 'Second', 'second@example.test', now, now);
    pass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('second-user', 'second-person', now, now);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run('second-org', 'Second Business', 'second-user', 'second-business', 'second-user', now, now);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run('second-org', 'second-user', now, now);
    pass.sqlite.prepare('INSERT INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run('second-user', 'second-org', now);
    pass.sqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)').run('second-site', 'https://second.example.test', 'second-business', now);
    pass.sqlite.prepare('INSERT INTO dinkuskit_plugin_key (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count) VALUES (?, ?, ?, ?, ?, NULL, 0, 0)')
      .run('second-site', 'commerce', sha256Hex(`dk_store_${'z'.repeat(43)}`), 'second-user', now);
    // Seed a pending Payments connection for second-site to prove /finish cannot bypass single-org fencing.
    const finishVerifier = randomBytes(32).toString('base64url');
    const finishChallenge = createHash('sha256').update(finishVerifier).digest('base64url');
    const finishExpires = Date.now() + 300_000;
    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 2, ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run('conn-second-finish', PAYMENTS.client_id, PAYMENTS.service, 'second-site', 'https://second.example.test',
        `https://second.example.test${PAYMENTS.callback}`, finishChallenge, 'chal-second', finishExpires, now);

    // Ambiguous multi-org DB fails closed on settings AND automatic /finish (and other self-hosted API routes).
    const ambiguous = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: 'second-site', shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    });
    assert.deepEqual([ambiguous.status, await ambiguous.json()], [403, { error: 'owner_unavailable' }]);
    const finishBlocked = await pass.call('/api/store-connections/finish', {
      method: 'POST',
      body: JSON.stringify({ client_id: PAYMENTS.client_id, connection_id: 'conn-second-finish', code_verifier: finishVerifier }),
    });
    assert.deepEqual([finishBlocked.status, await finishBlocked.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get('conn-second-finish').status,
      'pending',
      'multi-org /finish must leave the second business connection pending',
    );
    const startBlocked = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([startBlocked.status, await startBlocked.json()], [403, { error: 'owner_unavailable' }]);

    // Disabling the issuer's dedicated org must never fall over to second-org.
    const primaryOrg = pass.sqlite.prepare("SELECT organization_id, owner_user_id FROM dinkuskit_organization WHERE organization_id <> 'second-org'").get();
    assert.ok(primaryOrg && primaryOrg.organization_id.startsWith('pass-owner-org-'));
    pass.sqlite.prepare("UPDATE dinkuskit_organization SET status = 'suspended' WHERE organization_id = ?").run(primaryOrg.organization_id);
    pass.sqlite.prepare('UPDATE dinkuskit_account SET disabled = 1 WHERE user_id = ?').run(primaryOrg.owner_user_id);
    const takeoverSettings = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: 'second-site', shipping_mode: 'flat', shipping_amount: '9.00', payments_mode: 'live' }),
    });
    assert.deepEqual([takeoverSettings.status, await takeoverSettings.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_commerce_settings WHERE site_id = ?').get('second-site').count, 0);

    // A single-org DB whose only org is not this issuer's dedicated org also fails closed (no fallover, no org creation).
    pass.sqlite.prepare('DELETE FROM dinkuskit_user_selection WHERE user_id = ?').run(primaryOrg.owner_user_id);
    pass.sqlite.prepare('DELETE FROM dinkuskit_membership WHERE organization_id = ?').run(primaryOrg.organization_id);
    pass.sqlite.prepare('DELETE FROM dinkuskit_organization WHERE organization_id = ?').run(primaryOrg.organization_id);
    const foreignOrg = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: 'second-site', shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    });
    assert.deepEqual([foreignOrg.status, await foreignOrg.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 1);
  } finally { pass.close(); }
});

test('security regression 2 & 7: preflight JWKS publishes active key with no-store, rotation revokes immediately, and self-hosted never mutates dinkuskit_jwks', async () => {
  const pass = await boot();
  try {
    // Regression 7 & R1-4: before any pass is signed, JWKS immediately includes the active public JWK with cache-control: no-store.
    const preflightRes = await pass.call('/.well-known/jwks.json');
    assert.equal(preflightRes.status, 200);
    assert.equal(preflightRes.headers.get('cache-control'), 'no-store');
    const preflightJwks = await preflightRes.json();
    const initialPrivate = JSON.parse(pass.env.MERCHANT_JWT_PRIVATE_JWK);
    assert.equal(preflightJwks.keys.length, 1);
    assert.equal(preflightJwks.keys[0].kid, initialPrivate.kid);
    assert.equal(preflightJwks.keys[0].d, undefined, 'JWKS must never expose private d parameter');

    // R1-1 & R2-4: cold JWKS/404 never runs migrations or touches D1; pre-existing hosted keys in dinkuskit_jwks are never deleted, published, or trusted.
    // First bootstrap schema via a normal Connect, then verify foreign key row survives cold 404/JWKS.
    const connect = async install => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      return (await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      })).json();
    };
    const commerce = await connect(COMMERCE);
    await connect(PAYMENTS);
    const foreignKeys = await createLocalTestKeys();
    pass.sqlite.prepare('INSERT INTO dinkuskit_jwks (kid, public_jwk, created_at) VALUES (?, ?, ?)')
      .run(foreignKeys.kid, JSON.stringify(foreignKeys.publicJwk), Math.floor(Date.now() / 1000));
    assert.equal((await pass.call('/nonexistent-cold-route')).status, 404);
    const jwksWithForeignRow = await pass.call('/.well-known/jwks.json');
    assert.equal(jwksWithForeignRow.status, 200);
    assert.equal(jwksWithForeignRow.headers.get('cache-control'), 'no-store');
    assert.deepEqual((await jwksWithForeignRow.json()).keys.map(key => key.kid), [initialPrivate.kid]);
    assert.deepEqual(
      pass.sqlite.prepare('SELECT kid FROM dinkuskit_jwks').all().map(row => row.kid),
      [foreignKeys.kid],
      'self-hosted pass-service must never wipe existing dinkuskit_jwks rows or write new ones on JWKS/404',
    );
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerce.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    })).status, 200);

    const oldSettingsPass = (await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).json()).access_token;
    const oldConnPass = (await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'store:connection', audience: 'dinkuskit' }),
    })).json()).access_token;

    // Pass signed with key 1 verifies against preflight JWKS and works on both endpoints.
    await jwtVerify(oldSettingsPass, createLocalJWKSet(preflightJwks), { issuer: ISSUER, audience: 'dinkuskit' });
    assert.equal((await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${oldSettingsPass}` } })).status, 200);
    assert.equal((await pass.call('/api/store-connection', { headers: { authorization: `Bearer ${oldConnPass}` } })).status, 200);
    // R1-2: self-hosted signing (token exchange, store-passes, readPaymentsBinding) never writes retired rows to dinkuskit_jwks.
    assert.deepEqual(
      pass.sqlite.prepare('SELECT kid FROM dinkuskit_jwks').all().map(row => row.kid),
      [foreignKeys.kid],
      'self-hosted signing must not write public keys to dinkuskit_jwks',
    );

    // Regression 2: rotate MERCHANT_JWT_PRIVATE_JWK to a new kid.
    const nextKeys = await createLocalTestKeys();
    assert.notEqual(nextKeys.kid, initialPrivate.kid);
    pass.env.MERCHANT_JWT_PRIVATE_JWK = JSON.stringify(nextKeys.privateJwk);

    // Even if an old/foreign row is present in dinkuskit_jwks, old-key passes stop verifying immediately on commerce-settings and store-connection.
    const staleSettings = await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${oldSettingsPass}` } });
    assert.deepEqual([staleSettings.status, await staleSettings.json()], [401, { error: 'invalid_pass' }]);
    const staleConn = await pass.call('/api/store-connection', { headers: { authorization: `Bearer ${oldConnPass}` } });
    assert.deepEqual([staleConn.status, await staleConn.json()], [401, { error: 'invalid_pass' }]);

    // JWKS publishes ONLY the new active key with cache-control: no-store.
    const rotatedJwksRes = await pass.call('/.well-known/jwks.json');
    assert.equal(rotatedJwksRes.headers.get('cache-control'), 'no-store');
    const rotatedJwks = await rotatedJwksRes.json();
    assert.deepEqual(rotatedJwks.keys.map(key => key.kid), [nextKeys.kid]);

    // A fresh pass forged with the compromised old private key (or the foreign D1 key) is also rejected.
    const ownerSubject = pass.sqlite.prepare('SELECT authority_subject FROM dinkuskit_organization').get().authority_subject;
    for (const staleKey of [initialPrivate, foreignKeys.privateJwk]) {
      const forged = await signServicePass({
        subject: ownerSubject, siteId: commerce.site_id, audience: 'dinkuskit', scope: 'commerce:settings',
        privateJwkJson: JSON.stringify(staleKey),
        pass: { issuer: ISSUER, paymentsOrigin: pass.env.PAYMENTS_ORIGIN, couponsOrigin: pass.env.COUPONS_ORIGIN, shipOrigin: pass.env.SHIP_ORIGIN },
      });
      assert.equal(forged.ok, true);
      const forgedRes = await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${forged.token}` } });
      assert.deepEqual([forgedRes.status, await forgedRes.json()], [401, { error: 'invalid_pass' }]);
    }

    // Fresh passes minted under the rotated key verify and succeed.
    const newPass = (await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).json()).access_token;
    await jwtVerify(newPass, createLocalJWKSet(rotatedJwks), { issuer: ISSUER, audience: 'dinkuskit' });
    assert.equal((await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${newPass}` } })).status, 200);
  } finally { pass.close(); }
});

test('security regression 3: self-hosted Commerce callback mismatch never falls through to hosted registry IDs', async () => {
  const pass = await boot();
  try {
    const hostedCallbacks = [
      { origin: 'https://evil.example.com', path: '/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings' },
      { origin: 'https://evil.example.com', path: '/_emdash/admin/plugins/r_fjzjvld3ssb4j63o/settings' },
      { origin: STORE, path: '/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings' },
    ];
    for (const candidate of hostedCallbacks) {
      const verifier = randomBytes(32).toString('base64url');
      const body = {
        protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
        site_origin: candidate.origin, callback_uri: `${candidate.origin}${candidate.path}`,
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      };
      const started = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body) });
      assert.deepEqual([started.status, await started.json()], [400, { error: 'invalid_callback' }]);
      const lookedUp = await pass.call('/api/store-connections/lookup', {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
          site_origin: candidate.origin, callback_uri: `${candidate.origin}${candidate.path}`,
        }),
      });
      assert.deepEqual([lookedUp.status, await lookedUp.json()], [400, { error: 'invalid_callback' }]);
    }
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_connection').get().count, 0);

    // Even when SELF_HOSTED_COMMERCE_CALLBACK is unset, hosted Commerce IDs must still be rejected.
    pass.env.SELF_HOSTED_COMMERCE_CALLBACK = '';
    const verifier = randomBytes(32).toString('base64url');
    const unsetRes = await pass.call('/api/store-connections', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
        site_origin: 'https://evil.example.com',
        callback_uri: 'https://evil.example.com/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings',
        code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      }),
    });
    assert.deepEqual([unsetRes.status, await unsetRes.json()], [400, { error: 'invalid_callback' }]);

    // R1-5: SELF_HOSTED_COMMERCE_CALLBACK with bare ?, bare #, or non-canonical spelling fails config validation closed.
    for (const badCallback of [
      `${SELF_HOSTED_COMMERCE_CALLBACK}?`,
      `${SELF_HOSTED_COMMERCE_CALLBACK}#`,
      `${SELF_HOSTED_COMMERCE_CALLBACK}?a=1`,
      `https://STORE.EXAMPLE.TEST${COMMERCE.callback}`,
    ]) {
      pass.env.SELF_HOSTED_COMMERCE_CALLBACK = badCallback;
      const badCfgRes = await pass.call('/.well-known/jwks.json');
      assert.deepEqual([badCfgRes.status, await badCfgRes.json()], [503, { error: 'pass_service_not_configured' }], badCallback);
    }
  } finally { pass.close(); }
});

test('security regression 4: PASS_ISSUER with trailing slash or non-canonical form fails closed so signed iss matches verbatim', async () => {
  const pass = await boot();
  try {
    for (const badIssuer of [`${ISSUER}/`, `${ISSUER}/account/`, 'https://PASSES.EXAMPLE.TEST']) {
      pass.env.PASS_ISSUER = badIssuer;
      const res = await pass.call('/.well-known/jwks.json');
      assert.deepEqual([res.status, await res.json()], [503, { error: 'pass_service_not_configured' }], badIssuer);
    }
    // Canonical issuer with path succeeds and signs the exact configured string.
    pass.env.PASS_ISSUER = `${ISSUER}/account`;
    const commerce = connectBody(COMMERCE);
    const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(started, commerce.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
    })).status, 200);
    const exchanged = await (await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: commerce.verifier }),
    })).json();
    const traded = await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${exchanged.store_key}` },
      body: JSON.stringify({ site_id: exchanged.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).json();
    assert.equal(decodeJwt(traded.access_token).iss, `${ISSUER}/account`);
  } finally { pass.close(); }
});

test('security regression 5: readLimited enforces 8192 UTF-8 bytes on streamed bodies without Content-Length and aborts early', async () => {
  const pass = await boot();
  try {
    // Streamed request without Content-Length: abort immediately after > 8192 bytes without draining the full stream.
    let pulled = 0;
    let cancelled = false;
    const stream = new ReadableStream({
      pull(controller) {
        pulled += 1;
        if (pulled > 100) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(1024).fill(97));
      },
      cancel() {
        cancelled = true;
      },
    });
    const streamedReq = new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: stream, duplex: 'half' });
    assert.equal(streamedReq.headers.get('content-length'), null);
    const streamedRes = await handlePassService(streamedReq, pass.env);
    assert.deepEqual([streamedRes.status, await streamedRes.json()], [413, { error: 'request_too_large' }]);
    assert.equal(cancelled, true, 'oversized stream must be cancelled instead of drained');
    assert.ok(pulled <= 10, `expected early abort around 9 chunks, got ${pulled}`);

    // Multibyte UTF-8 body: 3000 '€' chars = 3000 UTF-16 code units (<= 8192) but 9000 UTF-8 bytes (> 8192).
    const multibyte = new TextEncoder().encode(`{"pad":"${'€'.repeat(3000)}"}`);
    assert.ok(multibyte.byteLength > 8192);
    const multibyteStream = new ReadableStream({
      start(controller) {
        controller.enqueue(multibyte);
        controller.close();
      },
    });
    const multibyteReq = new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: multibyteStream, duplex: 'half' });
    const multibyteRes = await handlePassService(multibyteReq, pass.env);
    assert.deepEqual([multibyteRes.status, await multibyteRes.json()], [413, { error: 'request_too_large' }]);

    // Exact 8192-byte body passes the size check (rejected as invalid_request, not 413).
    const exactPrefix = '{"pad":"';
    const exactSuffix = '"}';
    const exactPayload = `${exactPrefix}${'a'.repeat(8192 - exactPrefix.length - exactSuffix.length)}${exactSuffix}`;
    assert.equal(Buffer.byteLength(exactPayload, 'utf8'), 8192);
    const exactRes = await pass.call('/api/store-connections', { method: 'POST', body: exactPayload });
    assert.equal(exactRes.status, 400);
  } finally { pass.close(); }
});

test('security regression 6: empty {}, malformed, or mismatched-component signing key fails config validation and Commerce token exchange enforces a valid signing key', async () => {
  const pass = await boot();
  try {
    const validKey = pass.env.MERCHANT_JWT_PRIVATE_JWK;
    const keyA = await createLocalTestKeys();
    const keyB = await createLocalTestKeys();
    const mismatchedPrivateJwk = JSON.stringify({ ...keyA.privateJwk, d: keyB.privateJwk.d });
    for (const badJwk of ['{}', '{"kty":"EC","crv":"P-256","x":"bad","y":"bad","d":"bad","kid":"k1"}', mismatchedPrivateJwk, 'not-json']) {
      pass.env.MERCHANT_JWT_PRIVATE_JWK = badJwk;
      const res = await pass.call('/.well-known/jwks.json');
      assert.deepEqual([res.status, await res.json()], [503, { error: 'pass_service_not_configured' }], badJwk);
    }

    // Restore valid key to create and approve a Commerce connection, then invoke exchangeStoreConnectionToken with {}, mismatched EC key, and undefined.
    pass.env.MERCHANT_JWT_PRIVATE_JWK = validKey;
    const commerce = connectBody(COMMERCE);
    const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(started, commerce.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
    })).status, 200);

    const extraRegistered = [{
      clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: STORE, callbackPath: COMMERCE.callback,
      proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
      plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
    }];
    const selfHostedPass = {
      issuer: ISSUER, paymentsOrigin: pass.env.PAYMENTS_ORIGIN, couponsOrigin: pass.env.COUPONS_ORIGIN, shipOrigin: pass.env.SHIP_ORIGIN,
    };
    const ownerOrg = pass.sqlite.prepare('SELECT organization_id FROM dinkuskit_organization').get();
    for (const badExchangeJwk of ['{}', mismatchedPrivateJwk]) {
      const badExchange = await exchangeStoreConnectionToken({
        db: pass.env.MERCHANT_DB,
        body: { client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: commerce.verifier },
        jwtPrivateJwk: badExchangeJwk,
        proofFetch: async () => ({ ok: false, reason: 'unused', transport: 'simulation' }),
        pass: selfHostedPass,
        extraRegistered,
        expectedOrganizationId: ownerOrg.organization_id,
      });
      assert.deepEqual([badExchange.status, await badExchange.json()], [503, { error: 'invalid_signing_key' }]);
    }
    const missingExchange = await exchangeStoreConnectionToken({
      db: pass.env.MERCHANT_DB,
      body: { client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: commerce.verifier },
      jwtPrivateJwk: undefined,
      proofFetch: async () => ({ ok: false, reason: 'unused', transport: 'simulation' }),
      pass: selfHostedPass,
      extraRegistered,
      expectedOrganizationId: ownerOrg.organization_id,
    });
    assert.deepEqual([missingExchange.status, await missingExchange.json()], [503, { error: 'signing_key_unavailable' }]);
    // Connection remains approved and no store key was issued or overwritten.
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(started.connection_id).status,
      'approved',
    );
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_plugin_key').get().count, 0);

    // R2-6 & R3-5: Hosted key-only (grants: false, pass omitted) exchange with omitted, empty, or whitespace jwtPrivateJwk still succeeds without signing a JWT.
    const nowSec = Math.floor(Date.now() / 1000);
    pass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('hosted-u', 'Hosted', 'hosted@example.test', nowSec, nowSec);
    pass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('hosted-u', 'hosted-p', nowSec, nowSec);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES ('hosted-org', 'Hosted Biz', 'active', 'hosted-u', 'hosted-biz', 'admitted', 'hosted-u', ?, ?)`).run(nowSec, nowSec);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('hosted-org', 'hosted-u', 'owner', 'active', '[]', ?, ?)`).run(nowSec, nowSec);
    pass.sqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
      .run('hosted-site', 'https://hosted-keyonly.example.test', 'hosted-biz', nowSec);
    const hostedExtra = [{
      clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: 'https://hosted-keyonly.example.test', callbackPath: COMMERCE.callback,
      proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
      plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
    }];
    let idx = 0;
    for (const blankSigner of [undefined, '', '   ']) {
      idx += 1;
      const nextCommerce = connectBody(COMMERCE);
      const connId = `hosted-keyonly-conn-${idx}`;
      pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES (?, ?, 'commerce', 'hosted-site', 'https://hosted-keyonly.example.test', ?, ?, 'chal', 2, ?, 5, 'approved', 'hosted-biz', ?, NULL, ?, 'hosted-org')`)
        .run(connId, COMMERCE.client_id, `https://hosted-keyonly.example.test${COMMERCE.callback}`, nextCommerce.request.code_challenge, Date.now() + 60_000, nowSec + idx, nowSec);
      const hostedKeyOnly = await exchangeStoreConnectionToken({
        db: pass.env.MERCHANT_DB,
        body: { client_id: COMMERCE.client_id, connection_id: connId, code_verifier: nextCommerce.verifier },
        jwtPrivateJwk: blankSigner,
        proofFetch: async () => ({ ok: false, reason: 'unused', transport: 'simulation' }),
        extraRegistered: hostedExtra,
      });
      assert.equal(hostedKeyOnly.status, 200);
      const hostedIssued = await hostedKeyOnly.json();
      assert.match(hostedIssued.store_key, /^dk_store_[A-Za-z0-9_-]{43}$/);
      assert.equal(hostedIssued.access_token, undefined);
    }
  } finally { pass.close(); }
});

test('security regression 8: HTML approval and settings pages send anti-clickjacking headers and working same-origin forms', async () => {
  const pass = await boot();
  try {
    const commerce = connectBody(COMMERCE);
    const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(started, commerce.request);

    const expectedCsp = "frame-ancestors 'none'; base-uri 'self'; form-action 'self'";
    const connectPage = await pass.call(`/account/connect?connection_id=${started.connection_id}`);
    assert.equal(connectPage.status, 200);
    assert.equal(connectPage.headers.get('x-frame-options'), 'DENY');
    assert.equal(connectPage.headers.get('content-security-policy'), expectedCsp);
    const connectHtml = await connectPage.text();
    assert.match(connectHtml, /<form method="post" action="\/account\/connect">/);

    // Form POST works with same-origin action and carries the same clickjacking headers.
    const approveForm = await pass.call('/account/connect', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ connection_id: started.connection_id, action: 'approve', owner_token: pass.env.PASS_OWNER_TOKEN }).toString(),
    });
    assert.equal(approveForm.status, 200);
    assert.equal(approveForm.headers.get('x-frame-options'), 'DENY');
    assert.equal(approveForm.headers.get('content-security-policy'), expectedCsp);

    const settingsPage = await pass.call('/account/settings');
    assert.equal(settingsPage.status, 200);
    assert.equal(settingsPage.headers.get('x-frame-options'), 'DENY');
    assert.equal(settingsPage.headers.get('content-security-policy'), expectedCsp);
    const settingsHtml = await settingsPage.text();
    assert.match(settingsHtml, /<form method="post" action="\/account\/settings">/);
  } finally { pass.close(); }
});

test('security regression 9: self-hosted Ship always uses configured SHIP_ORIGIN and rejects SHIP_SANDBOX_REGISTRATION override', async () => {
  const pass = await boot();
  try {
    // Connect Commerce, Payments, and Ship on self-hosted pass-service.
    const connect = async install => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      return (await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      })).json();
    };
    const commerce = await connect(COMMERCE);
    await connect(PAYMENTS);
    await connect(SHIP);
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerce.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    })).status, 200);
    const traded = await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).json();
    const doc = JSON.parse(await (await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${traded.access_token}` } })).text());
    assert.deepEqual(doc.ship, { origin: 'https://ship.example.test', audience: 'dinkus-ship' });

    // Setting hosted SHIP_SANDBOX_REGISTRATION on self-hosted pass-service fails closed.
    pass.env.SHIP_SANDBOX_REGISTRATION = JSON.stringify({ siteId: commerce.site_id, generation: 'gen-1' });
    const blocked = await pass.call('/api/commerce-settings', { headers: { authorization: `Bearer ${traded.access_token}` } });
    assert.deepEqual([blocked.status, await blocked.json()], [503, { error: 'pass_service_not_configured' }]);

    // Even direct checkoutSettingsJson / shipDestination with self-hosted pass config honors SHIP_ORIGIN, never ship.sm0ky.dev.
    const selfHostedDoc = JSON.parse(checkoutSettingsJson({
      siteId: commerce.site_id, siteOrigin: STORE,
      binding: { providerId: 'stripe', bindingRef: 'bind_test', stripeAccountId: 'acct_teststore', ready: true },
      settings: { shippingMode: 'free', shippingMinor: 0, shippingRevision: 1, live: false },
      coupons: false, ship: true,
      registration: { siteId: commerce.site_id, generation: 'gen-1' },
      pass: { issuer: ISSUER, paymentsOrigin: pass.env.PAYMENTS_ORIGIN, couponsOrigin: pass.env.COUPONS_ORIGIN, shipOrigin: 'https://ship.example.test' },
    }));
    assert.deepEqual(selfHostedDoc.ship, { origin: 'https://ship.example.test', audience: 'dinkus-ship' });
    assert.deepEqual(
      shipDestination({ recipient: 'ship-sandbox', generation: 'gen-1', mode: 'test' }, 'https://ship.example.test'),
      { origin: 'https://ship.example.test', audience: 'dinkus-ship' },
    );
    assert.equal(
      shipDestination({ recipient: 'ship-sandbox', generation: 'gen-1', mode: 'test' }).origin,
      SHIP_SANDBOX_ORIGIN,
    );
  } finally { pass.close(); }
});

test('security regression R2-1..R2-5: issuer-scoped org isolation, atomic bootstrap, /token body-before-ownership + org scoping, zero cold JWKS/404 migration, and HTTPS-only ingress', async () => {
  const prod = await boot();
  const stagingKeys = await createLocalTestKeys();
  try {
    // R2-5: Plaintext http:// requests never serve owner-token forms or accept API calls.
    const httpConnectGet = await handlePassService(new Request('http://passes.example.test/account/connect?connection_id=abc'), prod.env);
    assert.equal(httpConnectGet.status, 403);
    assert.equal(httpConnectGet.headers.get('x-frame-options'), 'DENY');
    assert.doesNotMatch(await httpConnectGet.text(), /<form/i);
    const httpSettingsGet = await handlePassService(new Request('http://passes.example.test/account/settings'), prod.env);
    assert.equal(httpSettingsGet.status, 403);
    assert.doesNotMatch(await httpSettingsGet.text(), /<form/i);
    const httpConsent = await handlePassService(new Request('http://passes.example.test/api/store-connections/consent', {
      method: 'POST', headers: prod.owner, body: JSON.stringify({ connection_id: 'abc', action: 'approve' }),
    }), prod.env);
    assert.deepEqual([httpConsent.status, await httpConsent.json()], [403, { error: 'https_required' }]);

    // R2-4: Cold JWKS and 404 neither migrate nor touch D1 (even if D1 throws on every query).
    const brokenDb = {
      prepare() { throw new Error('db_must_not_be_touched_for_jwks_or_404'); },
      async batch() { throw new Error('db_must_not_be_touched_for_jwks_or_404'); },
    };
    const coldEnv = { ...prod.env, MERCHANT_DB: brokenDb };
    const coldJwks = await handlePassService(new Request(`${ISSUER}/.well-known/jwks.json`), coldEnv);
    assert.equal(coldJwks.status, 200);
    assert.equal(coldJwks.headers.get('cache-control'), 'no-store');
    assert.equal((await coldJwks.json()).keys.length, 1);
    const cold404 = await handlePassService(new Request(`${ISSUER}/not-a-route`), coldEnv);
    assert.deepEqual([cold404.status, await cold404.json()], [404, { error: 'not_found' }]);

    // Bootstrap production self-hosted store and save initial checkout settings.
    const commerce = connectBody(COMMERCE);
    const started = await (await prod.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    prod.remember(started, commerce.request);
    assert.equal((await prod.call('/api/store-connections/consent', {
      method: 'POST', headers: prod.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
    })).status, 200);
    const exchanged = await (await prod.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: commerce.verifier }),
    })).json();
    assert.equal((await prod.call('/api/commerce-settings', {
      method: 'POST', headers: { ...prod.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: exchanged.site_id, shipping_mode: 'flat', shipping_amount: '5.00', payments_mode: 'test' }),
    })).status, 200);

    // R2-1: A staging Worker with a different PASS_ISSUER mistakenly bound to production's D1 cannot mutate production settings.
    const stagingEnv = {
      ...prod.env,
      MERCHANT_DB: wrapDb(prod.sqlite),
      MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(stagingKeys.privateJwk),
      PASS_ISSUER: 'https://staging-passes.example.test',
      PASS_BASE_URL: 'https://staging-passes.example.test',
      PASS_OWNER_TOKEN: 'staging-owner-token-0123456789abcd',
    };
    const stagingTakeover = await handlePassService(new Request('https://staging-passes.example.test/api/commerce-settings', {
      method: 'POST',
      headers: { authorization: `Bearer ${stagingEnv.PASS_OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: exchanged.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'live' }),
    }), stagingEnv);
    assert.deepEqual([stagingTakeover.status, await stagingTakeover.json()], [403, { error: 'owner_unavailable' }]);
    assert.deepEqual(
      prod.sqlite.prepare('SELECT shipping_mode, shipping_minor, live FROM dinkuskit_commerce_settings WHERE site_id = ?').get(exchanged.site_id),
      { shipping_mode: 'flat', shipping_minor: 500, live: 0 },
    );

    // R2-3 & R3-6: /token reads body before DB ownership check; inject 2nd org inside ReadableStream.pull() AFTER handlePassService starts reading.
    const payments = connectBody(PAYMENTS);
    const payStart = await (await prod.call('/api/store-connections', { method: 'POST', body: JSON.stringify(payments.request) })).json();
    prod.remember(payStart, payments.request);
    assert.equal((await prod.call('/api/store-connections/consent', {
      method: 'POST', headers: prod.owner, body: JSON.stringify({ connection_id: payStart.connection_id, action: 'approve' }),
    })).status, 200);
    const tokenPayloadBytes = new TextEncoder().encode(JSON.stringify({
      client_id: PAYMENTS.client_id, connection_id: payStart.connection_id, code_verifier: payments.verifier,
    }));
    let pulledInStream = false;
    const racingStream = new ReadableStream({
      pull(controller) {
        if (!pulledInStream) {
          pulledInStream = true;
          // Commit a 2nd organization only when readLimited actually pulls the stream body.
          const now = Math.floor(Date.now() / 1000);
          prod.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('race-user', 'Race', 'race@example.test', now, now);
          prod.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('race-user', 'race-person', now, now);
          prod.sqlite.prepare(`INSERT INTO dinkuskit_organization
            (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
            VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run('race-org', 'Race Org', 'race-user', 'race-business', 'race-user', now, now);
          controller.enqueue(tokenPayloadBytes);
          controller.close();
        }
      },
    }, { highWaterMark: 0 });
    assert.equal(pulledInStream, false, 'highWaterMark: 0 must defer pull() until readLimited calls reader.read()');
    assert.equal(prod.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 1, 'must still be single-org before handlePassService starts');
    const racingTokenRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, { method: 'POST', body: racingStream, duplex: 'half' }),
      prod.env,
    );
    assert.equal(pulledInStream, true);
    assert.deepEqual([racingTokenRes.status, await racingTokenRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      prod.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(payStart.connection_id).status,
      'approved',
    );
    assert.equal(
      prod.sqlite.prepare("SELECT COUNT(*) AS count FROM dinkuskit_plugin_key WHERE plugin = 'payments'").get().count,
      0,
    );
  } finally { prod.close(); }

  // R2-2: Atomic SQL-guarded owner bootstrap commits zero rows if a competing org commits after the count check.
  const atomic = await boot();
  try {
    const commerce = connectBody(COMMERCE);
    const started = await (await atomic.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    atomic.remember(started, commerce.request);
    let injected = false;
    const baseDb = atomic.env.MERCHANT_DB;
    const racingDb = {
      prepare(sql) { return baseDb.prepare(sql); },
      async batch(queries) {
        if (!injected && queries.length >= 5) {
          injected = true;
          const now = Math.floor(Date.now() / 1000);
          atomic.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('competing-user', 'Competing', 'competing@example.test', now, now);
          atomic.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('competing-user', 'competing-person', now, now);
          atomic.sqlite.prepare(`INSERT INTO dinkuskit_organization
            (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
            VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run('competing-org', 'Competing Business', 'competing-user', 'competing-business', 'competing-user', now, now);
        }
        return baseDb.batch(queries);
      },
    };
    const raceReceipt = {
      version: 2, connection_id: started.connection_id, challenge: started.challenge, client_id: commerce.request.client_id,
      service: commerce.request.service, site_id: started.site_id, site_origin: STORE, callback_uri: commerce.request.callback_uri,
      code_challenge: commerce.request.code_challenge, expires_at: started.expires_at,
    };
    const raceConsent = await handlePassService(new Request(`${ISSUER}/api/store-connections/consent`, {
      method: 'POST', headers: atomic.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
    }), { ...atomic.env, MERCHANT_DB: racingDb }, {
      proofFetch: async () => ({ ok: true, transport: 'simulation', receipt: raceReceipt }),
    });
    assert.deepEqual([raceConsent.status, await raceConsent.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(injected, true);
    assert.deepEqual(
      atomic.sqlite.prepare('SELECT organization_id FROM dinkuskit_organization').all().map(row => row.organization_id),
      ['competing-org'],
      'atomic bootstrap must commit zero rows when a competing organization already exists',
    );
  } finally { atomic.close(); }
});

test('security regression R3-1..R3-4: non-merchant D1 refusal, invalid GET connect pre-DB validation, atomic pass/cancel scoping, uninitialized staging consent/settings guard, and expired redemption error fidelity', async () => {
  // R3-1: Populated foreign non-merchant D1 (no dinkuskit_organization table) fails closed without running migrations;
  // malformed GET /account/connect rejects with 400 before touching D1 at all.
  const foreignSqlite = new Database(':memory:');
  foreignSqlite.exec('CREATE TABLE posts (id TEXT PRIMARY KEY, title TEXT NOT NULL)');
  const foreignPass = await boot(foreignSqlite);
  try {
    const brokenEnv = {
      ...foreignPass.env,
      MERCHANT_DB: {
        prepare() { throw new Error('must_not_touch_db_on_bad_connect_query'); },
        async batch() { throw new Error('must_not_touch_db_on_bad_connect_query'); },
      },
    };
    const badConnectQuery = await handlePassService(new Request(`${ISSUER}/account/connect`), brokenEnv);
    assert.equal(badConnectQuery.status, 400);

    const nonMerchantConnect = await foreignPass.call('/account/connect?connection_id=valid_id_123');
    assert.equal(nonMerchantConnect.status, 403);
    const nonMerchantApi = await foreignPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([nonMerchantApi.status, await nonMerchantApi.json()], [403, { error: 'owner_unavailable' }]);
    const remainingTables = foreignSqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all().map(row => row.name);
    assert.deepEqual(remainingTables, ['posts'], 'foreign non-merchant D1 must not be migrated');
  } finally { foreignPass.close(); }

  // R3-3: On an uninitialized production D1 (0 orgs, 1 pending production Connect), a staging Worker cannot hijack D1 via invalid consent or settings POST.
  const uninit = await boot();
  const stagingKeys = await createLocalTestKeys();
  try {
    const prodCommerce = connectBody(COMMERCE);
    const prodPending = await (await uninit.call('/api/store-connections', { method: 'POST', body: JSON.stringify(prodCommerce.request) })).json();
    uninit.remember(prodPending, prodCommerce.request);
    assert.equal(uninit.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0);

    const stagingEnv = {
      ...uninit.env,
      MERCHANT_DB: wrapDb(uninit.sqlite),
      MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(stagingKeys.privateJwk),
      PASS_ISSUER: 'https://staging-passes.example.test',
      PASS_BASE_URL: 'https://staging-passes.example.test',
      PASS_OWNER_TOKEN: 'staging-owner-token-0123456789abcd',
      SELF_HOSTED_COMMERCE_CALLBACK: 'https://staging-store.example.test/_emdash/admin/plugins/r_stagingcomm00001/settings',
    };
    // Staging consent with unknown connection_id OR production's non-matching connection_id must NOT create an org.
    const stagingUnknown = await handlePassService(new Request('https://staging-passes.example.test/api/store-connections/consent', {
      method: 'POST',
      headers: { authorization: `Bearer ${stagingEnv.PASS_OWNER_TOKEN}` },
      body: JSON.stringify({ connection_id: 'nonexistent-conn', action: 'approve' }),
    }), stagingEnv);
    assert.deepEqual([stagingUnknown.status, await stagingUnknown.json()], [403, { error: 'owner_unavailable' }]);
    const stagingMismatch = await handlePassService(new Request('https://staging-passes.example.test/api/store-connections/consent', {
      method: 'POST',
      headers: { authorization: `Bearer ${stagingEnv.PASS_OWNER_TOKEN}` },
      body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'approve' }),
    }), stagingEnv);
    assert.deepEqual([stagingMismatch.status, await stagingMismatch.json()], [403, { error: 'owner_unavailable' }]);
    // R4-1: Staging starting its own Connect on an ownerless D1 that already has production's pending connection fails closed.
    const stagingConnect = {
      protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
      site_origin: 'https://staging-store.example.test', callback_uri: stagingEnv.SELF_HOSTED_COMMERCE_CALLBACK,
      code_challenge: createHash('sha256').update(randomBytes(32).toString('base64url')).digest('base64url'), code_challenge_method: 'S256',
    };
    const stagingStartRes = await handlePassService(new Request('https://staging-passes.example.test/api/store-connections', {
      method: 'POST', body: JSON.stringify(stagingConnect),
    }), stagingEnv);
    assert.deepEqual([stagingStartRes.status, await stagingStartRes.json()], [403, { error: 'owner_unavailable' }]);
    // Staging settings POST on uninitialized D1 must NEVER bootstrap an org.
    const stagingSettings = await handlePassService(new Request('https://staging-passes.example.test/api/commerce-settings', {
      method: 'POST',
      headers: { authorization: `Bearer ${stagingEnv.PASS_OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: prodPending.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    }), stagingEnv);
    assert.deepEqual([stagingSettings.status, await stagingSettings.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(uninit.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0, 'staging must leave uninitialized D1 with 0 orgs');

    // R4-1: Deny on an ownerless D1 denies the connection WITHOUT bootstrapping an org, and failed proof on Approve leaves 0 orgs.
    const denyTarget = connectBody(COMMERCE);
    const denyPending = await (await uninit.call('/api/store-connections', { method: 'POST', body: JSON.stringify(denyTarget.request) })).json();
    const deniedRes = await uninit.call('/api/store-connections/consent', {
      method: 'POST', headers: uninit.owner, body: JSON.stringify({ connection_id: denyPending.connection_id, action: 'deny' }),
    });
    assert.deepEqual([deniedRes.status, await deniedRes.json()], [200, { approved: false }]);
    assert.equal(uninit.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0, 'deny must never bootstrap an organization');
    const failedProofTarget = connectBody(COMMERCE);
    const failedProofPending = await (await uninit.call('/api/store-connections', { method: 'POST', body: JSON.stringify(failedProofTarget.request) })).json();
    const failedProofRes = await handlePassService(new Request(`${ISSUER}/api/store-connections/consent`, {
      method: 'POST', headers: uninit.owner, body: JSON.stringify({ connection_id: failedProofPending.connection_id, action: 'approve' }),
    }), uninit.env, { proofFetch: async () => ({ ok: false, reason: 'proof_unavailable', transport: 'simulation' }) });
    assert.deepEqual([failedProofRes.status, await failedProofRes.json()], [403, { error: 'proof_unavailable' }]);
    assert.equal(uninit.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0, 'failed proof must never bootstrap an organization');

    // Production can still approve its pending store cleanly!
    assert.equal((await uninit.call('/api/store-connections/consent', {
      method: 'POST', headers: uninit.owner, body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'approve' }),
    })).status, 200);

    // R3-4: A connection that expires right before scoped redemption returns 400 expired_token (not 403 owner_unavailable).
    const baseDb = uninit.env.MERCHANT_DB;
    let expiredInjected = false;
    const expiringDb = {
      prepare(sql) { return baseDb.prepare(sql); },
      async batch(queries) {
        if (!expiredInjected) {
          expiredInjected = true;
          uninit.sqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = ?')
            .run(Date.now() - 1000, prodPending.connection_id);
        }
        return baseDb.batch(queries);
      },
    };
    const expiredRes = await handlePassService(new Request(`${ISSUER}/api/store-connections/token`, {
      method: 'POST',
      body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: prodPending.connection_id, code_verifier: prodCommerce.verifier }),
    }), { ...uninit.env, MERCHANT_DB: expiringDb });
    assert.deepEqual([expiredRes.status, await expiredRes.json()], [400, { error: 'expired_token' }]);

    // R3-2: Atomic SQL scoping in issueStorePass & cancelPluginKey refuses a foreign store's key even if committed mid-flight.
    const foreignKey = `dk_store_${'q'.repeat(43)}`;
    const now = Math.floor(Date.now() / 1000);
    const injectForeignStore = () => {
      uninit.sqlite.prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('mid-user', 'Mid', 'mid@example.test', now, now);
      uninit.sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('mid-user', 'mid-person', now, now);
      uninit.sqlite.prepare(`INSERT OR IGNORE INTO dinkuskit_organization
        (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
        VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run('mid-org', 'Mid Business', 'mid-user', 'mid-business', 'mid-user', now, now);
      uninit.sqlite.prepare(`INSERT OR IGNORE INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run('mid-org', 'mid-user', now, now);
      uninit.sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)').run('mid-site', 'https://mid.example.test', 'mid-business', now);
      uninit.sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_plugin_key (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count) VALUES (?, ?, ?, ?, ?, NULL, 0, 0)')
        .run('mid-site', 'commerce', sha256Hex(foreignKey), 'mid-user', now);
    };
    const { issueStorePass, cancelPluginKey } = await import('../src/account/store-passes.ts');
    injectForeignStore();
    const ownerOrg = uninit.sqlite.prepare("SELECT organization_id, authority_subject FROM dinkuskit_organization WHERE organization_id <> 'mid-org'").get();
    const foreignPassRes = await issueStorePass({
      db: uninit.env.MERCHANT_DB,
      authorization: `Bearer ${foreignKey}`,
      body: { site_id: 'mid-site', scope: 'commerce:settings', audience: 'dinkuskit' },
      privateJwkJson: uninit.env.MERCHANT_JWT_PRIVATE_JWK,
      pass: { issuer: ISSUER, paymentsOrigin: uninit.env.PAYMENTS_ORIGIN, couponsOrigin: uninit.env.COUPONS_ORIGIN, shipOrigin: uninit.env.SHIP_ORIGIN },
      expectedSubject: ownerOrg.authority_subject,
      expectedOrganizationId: ownerOrg.organization_id,
    });
    assert.deepEqual([foreignPassRes.status, await foreignPassRes.json()], [403, { error: 'owner_unavailable' }]);
    const foreignCancelRes = await cancelPluginKey({
      db: uninit.env.MERCHANT_DB,
      authorization: `Bearer ${foreignKey}`,
      body: { site_id: 'mid-site' },
      expectedSubject: ownerOrg.authority_subject,
      expectedOrganizationId: ownerOrg.organization_id,
    });
    assert.deepEqual([foreignCancelRes.status, await foreignCancelRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(uninit.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_plugin_key WHERE site_id = ?').get('mid-site').count, 1, 'foreign plugin key must remain untouched');
  } finally { uninit.close(); }
});

test('security regression R4-2..R4-6: acf_orders wildcard refusal, atomic key+grant pass check, atomic readPaymentsBinding org fence, and SQLite live-clock redemption deadline', async () => {
  // R4-2: Foreign D1 whose sole table is acf_orders (matches SQLite LIKE '_cf_%' wildcard!) must NOT be migrated.
  const acfSqlite = new Database(':memory:');
  acfSqlite.exec('CREATE TABLE acf_orders (id TEXT PRIMARY KEY)');
  const acfPass = await boot(acfSqlite);
  try {
    const res = await acfPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
    const tables = acfSqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all().map(row => row.name);
    assert.deepEqual(tables, ['acf_orders'], 'acf_orders foreign D1 must never receive merchant migrations');
  } finally { acfPass.close(); }

  // R4-3 & R4-4: Atomic key+grant check in issueStorePass + atomic single-org fence in readPaymentsBinding.
  const pass = await boot();
  try {
    const connect = async install => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      return (await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      })).json();
    };
    const commerce = await connect(COMMERCE);
    await connect(PAYMENTS);
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: { ...pass.owner, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerce.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    })).status, 200);

    // R4-3: Replace Commerce key and enable Ship between rate-limit UPDATE and store/grant SELECT in issueStorePass.
    const { issueStorePass } = await import('../src/account/store-passes.ts');
    const baseDb = pass.env.MERCHANT_DB;
    let swapped = false;
    const swapDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        if (!swapped && sql.includes('FROM dinkuskit_store_identity i') && sql.includes('JOIN dinkuskit_plugin_key k')) {
          swapped = true;
          const now = Math.floor(Date.now() / 1000);
          pass.sqlite.prepare("UPDATE dinkuskit_plugin_key SET key_hash = ? WHERE site_id = ? AND plugin = 'commerce'")
            .run(sha256Hex(`dk_store_${'r'.repeat(43)}`), commerce.site_id);
          pass.sqlite.prepare("INSERT OR REPLACE INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at) VALUES (?, 'ship', 0, ?, NULL)")
            .run(commerce.site_id, now);
        }
        return q;
      },
      batch: queries => baseDb.batch(queries),
    };
    const ownerOrg = pass.sqlite.prepare('SELECT organization_id, authority_subject FROM dinkuskit_organization').get();
    const swappedRes = await issueStorePass({
      db: swapDb,
      authorization: `Bearer ${commerce.store_key}`,
      body: { site_id: commerce.site_id, scope: 'ship:orders', audience: 'dinkus-ship' },
      privateJwkJson: pass.env.MERCHANT_JWT_PRIVATE_JWK,
      pass: { issuer: ISSUER, paymentsOrigin: pass.env.PAYMENTS_ORIGIN, couponsOrigin: pass.env.COUPONS_ORIGIN, shipOrigin: pass.env.SHIP_ORIGIN },
      expectedSubject: ownerOrg.authority_subject,
      expectedOrganizationId: ownerOrg.organization_id,
    });
    assert.equal(swapped, true);
    assert.deepEqual([swappedRes.status, await swappedRes.json()], [401, { error: 'invalid_store_key' }]);

    // Restore original Commerce key to mint a commerce:settings pass for R4-4.
    pass.sqlite.prepare("UPDATE dinkuskit_plugin_key SET key_hash = ? WHERE site_id = ? AND plugin = 'commerce'")
      .run(sha256Hex(commerce.store_key), commerce.site_id);
    const settingsPass = (await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).json()).access_token;

    // R4-4: Commit a 2nd organization right before readPaymentsBinding's grant query -> 403 owner_unavailable & 0 fetchStatus calls.
    let statusCalls = 0;
    let orgInjectedBeforeGrant = false;
    const grantRaceDb = {
      prepare(sql) {
        if (!orgInjectedBeforeGrant && sql.includes('FROM dinkuskit_service_grant g JOIN dinkuskit_store_identity i')) {
          orgInjectedBeforeGrant = true;
          const now = Math.floor(Date.now() / 1000);
          pass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('grant-race-u', 'Race', 'grant-race@example.test', now, now);
          pass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('grant-race-u', 'grant-race-p', now, now);
          pass.sqlite.prepare(`INSERT INTO dinkuskit_organization
            (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
            VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run('grant-race-org', 'Race Org', 'grant-race-u', 'grant-race-b', 'grant-race-u', now, now);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const settingsRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${settingsPass}` } }),
      { ...pass.env, MERCHANT_DB: grantRaceDb },
      { fetchStatus: async () => { statusCalls += 1; return { status: 200, body: {} }; } },
    );
    assert.equal(orgInjectedBeforeGrant, true);
    assert.deepEqual([settingsRaceRes.status, await settingsRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(statusCalls, 0, 'Payments /v1/status must never be called when a 2nd org commits before grant check');
  } finally { pass.close(); }
});

test('security regression R5-1..R5-8: issuer-stamped pending connections, atomic approve+bootstrap, migration preflight, exact subsec expiry, admission_status check, and atomic sandbox key+test-mode check', async () => {
  const stagingKeys = await createLocalTestKeys();

  // R5-1 & R5-2: Same-callback staging issuer cannot hijack prod's pending connection; Deny during proof fetch commits 0 owner rows.
  const sameCb = await boot();
  try {
    const prodCommerce = connectBody(COMMERCE);
    const prodPending = await (await sameCb.call('/api/store-connections', { method: 'POST', body: JSON.stringify(prodCommerce.request) })).json();
    sameCb.remember(prodPending, prodCommerce.request);

    // Staging has a DIFFERENT PASS_ISSUER but the EXACT SAME SELF_HOSTED_COMMERCE_CALLBACK as production.
    const stagingSameCbEnv = {
      ...sameCb.env,
      MERCHANT_DB: wrapDb(sameCb.sqlite),
      MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(stagingKeys.privateJwk),
      PASS_ISSUER: 'https://staging-passes.example.test',
      PASS_BASE_URL: 'https://staging-passes.example.test',
      PASS_OWNER_TOKEN: 'staging-owner-token-0123456789abcd',
    };
    const stagingGet = await handlePassService(
      new Request(`https://staging-passes.example.test/account/connect?connection_id=${encodeURIComponent(prodPending.connection_id)}`),
      stagingSameCbEnv,
    );
    assert.equal(stagingGet.status, 403);
    const stagingApprove = await handlePassService(
      new Request('https://staging-passes.example.test/api/store-connections/consent', {
        method: 'POST',
        headers: { authorization: `Bearer ${stagingSameCbEnv.PASS_OWNER_TOKEN}` },
        body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'approve' }),
      }),
      stagingSameCbEnv,
      { proofFetch: async () => { throw new Error('staging_must_never_fetch_proof_for_prod_connection'); } },
    );
    assert.deepEqual([stagingApprove.status, await stagingApprove.json()], [403, { error: 'owner_unavailable' }]);
    const stagingDeny = await handlePassService(
      new Request('https://staging-passes.example.test/api/store-connections/consent', {
        method: 'POST',
        headers: { authorization: `Bearer ${stagingSameCbEnv.PASS_OWNER_TOKEN}` },
        body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'deny' }),
      }),
      stagingSameCbEnv,
    );
    assert.deepEqual([stagingDeny.status, await stagingDeny.json()], [403, { error: 'owner_unavailable' }]);
    const stagingStart = await handlePassService(
      new Request('https://staging-passes.example.test/api/store-connections', {
        method: 'POST',
        body: JSON.stringify(connectBody(COMMERCE).request),
      }),
      stagingSameCbEnv,
    );
    assert.deepEqual([stagingStart.status, await stagingStart.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(sameCb.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0);

    // R5-2: Deny commits while first Approve's proof fetch is in flight -> ZERO user/account/org/store rows committed.
    const denyRaceReceipt = {
      version: 2, connection_id: prodPending.connection_id, challenge: prodPending.challenge, client_id: prodCommerce.request.client_id,
      service: prodCommerce.request.service, site_id: prodPending.site_id, site_origin: STORE, callback_uri: prodCommerce.request.callback_uri,
      code_challenge: prodCommerce.request.code_challenge, expires_at: prodPending.expires_at,
    };
    const approveVsDeny = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: sameCb.owner, body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'approve' }),
      }),
      sameCb.env,
      {
        proofFetch: async () => {
          const denyNow = await sameCb.call('/api/store-connections/consent', {
            method: 'POST', headers: sameCb.owner, body: JSON.stringify({ connection_id: prodPending.connection_id, action: 'deny' }),
          });
          assert.deepEqual([denyNow.status, await denyNow.json()], [200, { approved: false }]);
          return { ok: true, transport: 'simulation', receipt: denyRaceReceipt };
        },
      },
    );
    assert.deepEqual([approveVsDeny.status, await approveVsDeny.json()], [409, { error: 'approval_failed' }]);
    assert.equal(sameCb.sqlite.prepare('SELECT COUNT(*) AS count FROM "user"').get().count, 0);
    assert.equal(sameCb.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_account').get().count, 0);
    assert.equal(sameCb.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0);
    assert.equal(sameCb.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_identity').get().count, 0);
    assert.equal(
      sameCb.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(prodPending.connection_id).status,
      'denied',
    );

    // R5-3: Atomic startStoreConnection refuses concurrent foreign issuer insert, and expired foreign pending row does not lock out DB.
    const baseDb = sameCb.env.MERCHANT_DB;
    let foreignInsertedBeforeStart = false;
    const racingStartDb = {
      prepare(sql) {
        if (!foreignInsertedBeforeStart && sql.includes('INSERT INTO dinkuskit_store_connection')) {
          foreignInsertedBeforeStart = true;
          const nowSec = Math.floor(Date.now() / 1000);
          sameCb.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
            (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
             expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
            VALUES ('conn-foreign-race', 'dinkus-commerce', 'commerce', 'foreign-site', 'https://foreign.example.test',
              'https://foreign.example.test/_emdash/admin/plugins/r_foreign00000001/settings', ?, 'chal-foreign', 2,
              ?, 5, 'pending', NULL, NULL, NULL, ?, 'pass-owner-org-foreign000000')`)
            .run(createHash('sha256').update('v'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const racedStart = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...sameCb.env, MERCHANT_DB: racingStartDb },
    );
    assert.equal(foreignInsertedBeforeStart, true);
    assert.deepEqual([racedStart.status, await racedStart.json()], [403, { error: 'owner_unavailable' }]);
    // Once the foreign pending connection expires, the ownerless DB is no longer locked out.
    sameCb.sqlite.prepare("UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = 'conn-foreign-race'")
      .run(Date.now() - 1000);
    const afterExpiryStart = await sameCb.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(afterExpiryStart.status, 200);
  } finally { sameCb.close(); }

  // R5-4: Existing merchant DB with 0 orgs + foreign pending connection refuses BEFORE running pending migration 16.
  const pre16Sqlite = new Database(':memory:');
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const pre16Pass = await boot(pre16Sqlite);
  try {
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) {
      pre16Sqlite.exec(migration.sql);
    }
    assert.equal(
      pre16Sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
      0,
      'migration 16 must be pending before test call',
    );
    pre16Sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('hosted-pending-1', 'dinkus-commerce', 'commerce', 'hosted-site', 'https://hosted.example.test',
        'https://hosted.example.test/_emdash/admin/plugins/r_hosted000000001/settings', ?, 'chal-hosted', 2,
        ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(createHash('sha256').update('h'.repeat(43)).digest('base64url'), Date.now() + 60_000, Math.floor(Date.now() / 1000));
    const pre16Res = await pre16Pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([pre16Res.status, await pre16Res.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      pre16Sqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
      0,
      'foreign zero-org merchant DB must not be migrated before refusal',
    );
  } finally { pre16Pass.close(); }

  // R5-5 & R5-7: Exact integer millisecond boundary on approveConnectionAndBind AND redeemStoreConnection (no Julian-day rounding down).
  const deadline = await boot();
  try {
    // Verify SQLite round(unixepoch('subsec') * 1000) preserves exact integer ms at 1796169600004.
    const exactMs = deadline.sqlite.prepare("SELECT CAST(round(1796169600.004 * 1000) AS INTEGER) AS ms").get().ms;
    assert.equal(exactMs, 1796169600004);

    // R5-5: Batch queued across exact approval expiry millisecond commits ZERO org/store/approval rows and returns 400 expired_token.
    const expApproveBody = connectBody(COMMERCE);
    const expApprovePending = await (await deadline.call('/api/store-connections', { method: 'POST', body: JSON.stringify(expApproveBody.request) })).json();
    deadline.remember(expApprovePending, expApproveBody.request);
    const baseDb = deadline.env.MERCHANT_DB;
    let expiredBeforeApproveBatch = false;
    const approveExpireDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        if (!expiredBeforeApproveBatch) {
          expiredBeforeApproveBatch = true;
          deadline.sqlite.prepare("UPDATE dinkuskit_store_connection SET expires_at = CAST(round(unixepoch('subsec') * 1000) AS INTEGER) WHERE connection_id = ?")
            .run(expApprovePending.connection_id);
        }
        return baseDb.batch(queries);
      },
    };
    const approveReceipt = {
      version: 2, connection_id: expApprovePending.connection_id, challenge: expApprovePending.challenge, client_id: expApproveBody.request.client_id,
      service: expApproveBody.request.service, site_id: expApprovePending.site_id, site_origin: STORE, callback_uri: expApproveBody.request.callback_uri,
      code_challenge: expApproveBody.request.code_challenge, expires_at: expApprovePending.expires_at,
    };
    const expiredApproveRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: deadline.owner, body: JSON.stringify({ connection_id: expApprovePending.connection_id, action: 'approve' }),
      }),
      { ...deadline.env, MERCHANT_DB: approveExpireDb },
      { proofFetch: async () => ({ ok: true, transport: 'simulation', receipt: approveReceipt }) },
    );
    assert.equal(expiredBeforeApproveBatch, true);
    assert.deepEqual([expiredApproveRes.status, await expiredApproveRes.json()], [400, { error: 'expired_token' }]);
    assert.equal(deadline.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0);
    assert.equal(deadline.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_identity').get().count, 0);
    assert.equal(
      deadline.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(expApprovePending.connection_id).status,
      'pending',
    );

    // Approve a fresh connection cleanly, then test exact millisecond boundary on redeemStoreConnection (R5-7).
    const freshCommerce = connectBody(COMMERCE);
    const freshPending = await (await deadline.call('/api/store-connections', { method: 'POST', body: JSON.stringify(freshCommerce.request) })).json();
    deadline.remember(freshPending, freshCommerce.request);
    assert.equal((await deadline.call('/api/store-connections/consent', {
      method: 'POST', headers: deadline.owner, body: JSON.stringify({ connection_id: freshPending.connection_id, action: 'approve' }),
    })).status, 200);
    let expiredAtExactRedeemMs = false;
    const redeemExactExpireDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        if (!expiredAtExactRedeemMs) {
          expiredAtExactRedeemMs = true;
          deadline.sqlite.prepare("UPDATE dinkuskit_store_connection SET expires_at = CAST(round(unixepoch('subsec') * 1000) AS INTEGER) WHERE connection_id = ?")
            .run(freshPending.connection_id);
        }
        return baseDb.batch(queries);
      },
    };
    const exactRedeemRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST',
        body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: freshPending.connection_id, code_verifier: freshCommerce.verifier }),
      }),
      { ...deadline.env, MERCHANT_DB: redeemExactExpireDb },
    );
    assert.equal(expiredAtExactRedeemMs, true);
    assert.deepEqual([exactRedeemRes.status, await exactRedeemRes.json()], [400, { error: 'expired_token' }]);
    assert.equal(deadline.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_plugin_key').get().count, 0);

    // R5-6: Organization moved to pending_operator AFTER selectOwner cannot commit commerce settings.
    const liveCommerce = connectBody(COMMERCE);
    const liveStart = await (await deadline.call('/api/store-connections', { method: 'POST', body: JSON.stringify(liveCommerce.request) })).json();
    deadline.remember(liveStart, liveCommerce.request);
    assert.equal((await deadline.call('/api/store-connections/consent', {
      method: 'POST', headers: deadline.owner, body: JSON.stringify({ connection_id: liveStart.connection_id, action: 'approve' }),
    })).status, 200);
    const liveExchanged = await (await deadline.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: liveStart.connection_id, code_verifier: liveCommerce.verifier }),
    })).json();
    let movedToPendingOperator = false;
    const pendingOpDb = {
      prepare(sql) {
        if (!movedToPendingOperator && sql.includes('INSERT INTO dinkuskit_commerce_settings')) {
          movedToPendingOperator = true;
          deadline.sqlite.prepare("UPDATE dinkuskit_organization SET admission_status = 'pending_operator'").run();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const pendingOpRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST',
        headers: { ...deadline.owner, 'content-type': 'application/json' },
        body: JSON.stringify({ site_id: liveExchanged.site_id, shipping_mode: 'flat', shipping_amount: '9.00', payments_mode: 'live' }),
      }),
      { ...deadline.env, MERCHANT_DB: pendingOpDb },
    );
    assert.equal(movedToPendingOperator, true);
    assert.deepEqual([pendingOpRes.status, await pendingOpRes.json()], [403, { error: 'forbidden' }]);
    assert.equal(deadline.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_commerce_settings').get().count, 0);

    // R5-8: Hosted sandbox issueStorePass reads key currency and dinkuskit_commerce_settings.live in ONE atomic SQL query.
    const nowSec = Math.floor(Date.now() / 1000);
    const hostedSandboxKey = `dk_store_${'a'.repeat(43)}`;
    deadline.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('sb-u', 'SB', 'sb@example.test', nowSec, nowSec);
    deadline.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('sb-u', 'sb-p', nowSec, nowSec);
    deadline.sqlite.prepare(`INSERT INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES ('hosted-sb-org', 'Hosted SB', 'active', 'sb-u', 'hosted-sb-biz', 'admitted', 'sb-u', ?, ?)`).run(nowSec, nowSec);
    deadline.sqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('hosted-sb-org', 'sb-u', 'owner', 'active', '[]', ?, ?)`).run(nowSec, nowSec);
    deadline.sqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
      .run('hosted-sb-site', 'https://hosted-sb.example.test', 'hosted-sb-biz', nowSec);
    deadline.sqlite.prepare("INSERT INTO dinkuskit_plugin_key (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count) VALUES ('hosted-sb-site', 'commerce', ?, 'sb-u', ?, NULL, 0, 0)")
      .run(sha256Hex(hostedSandboxKey), nowSec);
    deadline.sqlite.prepare("INSERT OR REPLACE INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at) VALUES ('hosted-sb-site', 'ship', 0, ?, NULL)")
      .run(nowSec);
    deadline.sqlite.prepare("INSERT OR REPLACE INTO dinkuskit_commerce_settings (site_id, shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live, updated_by_user_id, updated_at) VALUES ('hosted-sb-site', 'free', 0, NULL, 1, 1, 'sb-u', ?)")
      .run(nowSec);
    const { issueStorePass } = await import('../src/account/store-passes.ts');
    let sandboxRaceTriggered = false;
    let separateCommerceSettingsReads = 0;
    const sandboxRaceDb = {
      prepare(sql) {
        if (sql.includes('SELECT live FROM dinkuskit_commerce_settings')) separateCommerceSettingsReads += 1;
        if (!sandboxRaceTriggered && sql.includes('LEFT JOIN dinkuskit_commerce_settings cs ON cs.site_id = i.site_id')) {
          sandboxRaceTriggered = true;
          // Simultaneously replace Commerce key AND enter test mode (live = 0) before the single atomic SELECT.
          deadline.sqlite.prepare("UPDATE dinkuskit_plugin_key SET key_hash = ? WHERE site_id = 'hosted-sb-site' AND plugin = 'commerce'")
            .run(sha256Hex(`dk_store_${'s'.repeat(43)}`));
          deadline.sqlite.prepare("UPDATE dinkuskit_commerce_settings SET live = 0 WHERE site_id = 'hosted-sb-site'")
            .run();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const sandboxRaceRes = await issueStorePass({
      db: sandboxRaceDb,
      authorization: `Bearer ${hostedSandboxKey}`,
      body: { site_id: 'hosted-sb-site', scope: 'ship:orders', audience: 'dinkus-ship-sandbox', generation: 'gen-1' },
      privateJwkJson: deadline.env.MERCHANT_JWT_PRIVATE_JWK,
      registration: { siteId: 'hosted-sb-site', generation: 'gen-1' },
    });
    assert.equal(sandboxRaceTriggered, true);
    assert.equal(separateCommerceSettingsReads, 0, 'issueStorePass must not query dinkuskit_commerce_settings separately from key currency');
    assert.deepEqual([sandboxRaceRes.status, await sandboxRaceRes.json()], [401, { error: 'invalid_store_key' }]);
  } finally { deadline.close(); }
});

test('security regression R6-1..R6-6: single-clock bootstrap batch, hosted refusal of self-hosted keys, zero-org pre-16 DDL refusal, unconditional foreign-pending insert guard, atomic suspend guard on deny/cancel, and concurrent immediate redemption', async () => {
  // R6-1: Bootstrap batch evaluates SQLITE_NOW_MS only in Statement 0 (UPDATE); expiring between statements never leaves a half-bootstrapped org.
  const singleClock = await boot();
  try {
    const commerce = connectBody(COMMERCE);
    const pending = await (await singleClock.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    singleClock.remember(pending, commerce.request);
    const seenBatchSql = [];
    let expiredMidBatch = false;
    const baseSqlite = singleClock.sqlite;
    const inspectDb = {
      prepare(sql) {
        const stmt = baseSqlite.prepare(sql);
        let values = [];
        const ran = () => (stmt.reader
          ? { success: true, results: stmt.all(...values) }
          : { success: true, meta: { changes: stmt.run(...values).changes } });
        return {
          sql,
          bind(...args) { values = args; return this; },
          async first() { return stmt.get(...values) ?? null; },
          async all() { return { success: true, results: stmt.all(...values) }; },
          async run() { return ran(); },
          execute() { return ran(); },
        };
      },
      async batch(queries) {
        const isApprovalBatch = queries.some(q => q.sql.includes("SET status = 'approved'"));
        if (isApprovalBatch) {
          seenBatchSql.push(...queries.map(q => q.sql));
          // Simulate wall-clock passing expires_at right after Statement 0 (UPDATE) runs, before membership/selection inserts!
          return baseSqlite.transaction(() => queries.map((q, index) => {
            const res = q.execute();
            if (index === 0 && !expiredMidBatch) {
              expiredMidBatch = true;
              baseSqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = 1 WHERE connection_id = ?').run(pending.connection_id);
            }
            return res;
          }))();
        }
        return baseSqlite.transaction(() => queries.map(q => q.execute()))();
      },
    };
    const receipt = {
      version: 2, connection_id: pending.connection_id, challenge: pending.challenge, client_id: commerce.request.client_id,
      service: commerce.request.service, site_id: pending.site_id, site_origin: STORE, callback_uri: commerce.request.callback_uri,
      code_challenge: commerce.request.code_challenge, expires_at: pending.expires_at,
    };
    const approved = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: singleClock.owner, body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
      }),
      { ...singleClock.env, MERCHANT_DB: inspectDb },
      { proofFetch: async () => ({ ok: true, transport: 'simulation', receipt }) },
    );
    assert.equal(expiredMidBatch, true);
    assert.deepEqual([approved.status, await approved.json()], [200, { approved: true }]);
    assert.ok(seenBatchSql.length >= 8, 'expected single atomic approve+bootstrap batch');
    assert.ok(seenBatchSql[0].includes('SET status = ?, account_subject = ?'), 'Statement 0 must perform the atomic pending->attemptStatus transition');
    assert.ok(seenBatchSql.at(-1).includes("SET status = 'approved'"), 'final statement must finalize attemptStatus->approved');
    for (const sql of seenBatchSql.slice(1)) {
      assert.equal(sql.includes('unixepoch'), false, 'subsequent batch statements must not re-evaluate SQLite live clock');
    }
    assert.equal(baseSqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 1);
    assert.equal(baseSqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_membership').get().count, 1);
    assert.equal(baseSqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_user_selection').get().count, 1);
    assert.equal(baseSqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_identity').get().count, 1);
  } finally { singleClock.close(); }

  // R6-3: Pre-existing schema-15 merchant DB with 0 orgs and EVEN 0 pending connections must NEVER be auto-migrated (eliminates DDL TOCTOU).
  const emptyPre16 = new Database(':memory:');
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const emptyPre16Pass = await boot(emptyPre16);
  try {
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) {
      emptyPre16.exec(migration.sql);
    }
    const res = await emptyPre16Pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      emptyPre16.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
      0,
      'pre-16 zero-org merchant DB must never receive migration 16 DDL',
    );
  } finally { emptyPre16Pass.close(); }

  // R6-2, R6-4, R6-5, R6-6 on a real self-hosted pass service.
  const pass = await boot();
  try {
    const first = connectBody(COMMERCE);
    const firstStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(first.request) })).json();
    pass.remember(firstStart, first.request);

    // R6-6: Immediate concurrent /token redemption right after approval batch commits must still return 200 { approved: true } to owner.
    const baseDb = pass.env.MERCHANT_DB;
    let immediateTokenStatus = 0;
    let immediateStoreKey = '';
    const immediateRedeemDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        const res = await baseDb.batch(queries);
        if (immediateTokenStatus === 0 && queries.length >= 6) {
          const tokRes = await pass.call('/api/store-connections/token', {
            method: 'POST',
            body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: firstStart.connection_id, code_verifier: first.verifier }),
          });
          immediateTokenStatus = tokRes.status;
          immediateStoreKey = (await tokRes.json()).store_key ?? '';
        }
        return res;
      },
    };
    const firstReceipt = {
      version: 2, connection_id: firstStart.connection_id, challenge: firstStart.challenge, client_id: first.request.client_id,
      service: first.request.service, site_id: firstStart.site_id, site_origin: STORE, callback_uri: first.request.callback_uri,
      code_challenge: first.request.code_challenge, expires_at: firstStart.expires_at,
    };
    const ownerApproveRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: firstStart.connection_id, action: 'approve' }),
      }),
      { ...pass.env, MERCHANT_DB: immediateRedeemDb },
      { proofFetch: async () => ({ ok: true, transport: 'simulation', receipt: firstReceipt }) },
    );
    assert.equal(immediateTokenStatus, 200);
    assert.ok(immediateStoreKey.startsWith('dk_store_'));
    assert.deepEqual([ownerApproveRes.status, await ownerApproveRes.json()], [200, { approved: true }]);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(firstStart.connection_id).status,
      'redeemed',
    );

    // R6-2: Hosted /api/store-passes, /api/store-keys/cancel, and /api/store-connections/lookup reject self-hosted keys/stores on shared D1.
    const { issueStorePass, cancelPluginKey } = await import('../src/account/store-passes.ts');
    const { lookupStoreConnection } = await import('../src/account/connect.ts');
    const hostedPassAttempt = await issueStorePass({
      db: pass.env.MERCHANT_DB,
      authorization: `Bearer ${immediateStoreKey}`,
      body: { site_id: firstStart.site_id, scope: 'commerce:settings', audience: 'dinkuskit' },
      privateJwkJson: pass.env.MERCHANT_JWT_PRIVATE_JWK,
    });
    assert.deepEqual([hostedPassAttempt.status, await hostedPassAttempt.json()], [401, { error: 'invalid_store_key' }]);
    const hostedCancelAttempt = await cancelPluginKey({
      db: pass.env.MERCHANT_DB,
      authorization: `Bearer ${immediateStoreKey}`,
      body: { site_id: firstStart.site_id },
    });
    assert.deepEqual([hostedCancelAttempt.status, await hostedCancelAttempt.json()], [401, { error: 'invalid_store_key' }]);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_plugin_key WHERE site_id = ?').get(firstStart.site_id).count, 1);
    const hostedLookup = await lookupStoreConnection(pass.env.MERCHANT_DB, {
      protocol_version: 2, client_id: PAYMENTS.client_id, service: PAYMENTS.service,
      site_origin: STORE, callback_uri: `${STORE}${PAYMENTS.callback}`,
    });
    assert.deepEqual([hostedLookup.status, await hostedLookup.json()], [200, { finish_setup: false }]);

    // R6-4: Active issuer org still refuses insertStoreConnection when a live hosted (organization_id IS NULL) pending row exists.
    let hostedPendingInjected = false;
    const hostedPendingDb = {
      prepare(sql) {
        if (!hostedPendingInjected && sql.includes('INSERT INTO dinkuskit_store_connection')) {
          hostedPendingInjected = true;
          pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
            (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
             expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
            VALUES ('hosted-null-pending', 'dinkus-commerce', 'commerce', 'h-site', 'https://h.example.test',
              'https://h.example.test/_emdash/admin/plugins/r_hosted000000001/settings', ?, 'chal-h', 2,
              ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
            .run(createHash('sha256').update('x'.repeat(43)).digest('base64url'), Date.now() + 60_000, Math.floor(Date.now() / 1000));
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const startWithHostedPending = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(PAYMENTS).request) }),
      { ...pass.env, MERCHANT_DB: hostedPendingDb },
    );
    assert.equal(hostedPendingInjected, true);
    assert.deepEqual([startWithHostedPending.status, await startWithHostedPending.json()], [403, { error: 'owner_unavailable' }]);
    pass.sqlite.prepare("DELETE FROM dinkuskit_store_connection WHERE connection_id = 'hosted-null-pending'").run();

    // R6-5: Suspended / pending_operator org cannot Deny connection or cancel/delete plugin key atomically after precheck.
    const denyConn = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(PAYMENTS).request) })).json();
    let suspendedBeforeDeny = false;
    const suspendDenyDb = {
      prepare(sql) {
        if (!suspendedBeforeDeny && sql.includes("SET status = 'denied'")) {
          suspendedBeforeDeny = true;
          pass.sqlite.prepare("UPDATE dinkuskit_organization SET admission_status = 'pending_operator'").run();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const denyWhileSuspended = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: denyConn.connection_id, action: 'deny' }),
      }),
      { ...pass.env, MERCHANT_DB: suspendDenyDb },
    );
    assert.equal(suspendedBeforeDeny, true);
    assert.deepEqual([denyWhileSuspended.status, await denyWhileSuspended.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(denyConn.connection_id).status,
      'pending',
    );

    // Restore org, then suspend right before cancelPluginKey batch -> 403 owner_unavailable and key stays intact.
    pass.sqlite.prepare("UPDATE dinkuskit_organization SET admission_status = 'admitted'").run();
    let suspendedBeforeCancel = false;
    const suspendCancelDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        if (!suspendedBeforeCancel) {
          suspendedBeforeCancel = true;
          pass.sqlite.prepare("UPDATE dinkuskit_organization SET status = 'suspended'").run();
        }
        return baseDb.batch(queries);
      },
    };
    const cancelWhileSuspended = await handlePassService(
      new Request(`${ISSUER}/api/store-keys/cancel`, {
        method: 'POST',
        headers: { authorization: `Bearer ${immediateStoreKey}` },
        body: JSON.stringify({ site_id: firstStart.site_id }),
      }),
      { ...pass.env, MERCHANT_DB: suspendCancelDb },
    );
    assert.equal(suspendedBeforeCancel, true);
    assert.deepEqual([cancelWhileSuspended.status, await cancelWhileSuspended.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_plugin_key WHERE site_id = ?').get(firstStart.site_id).count, 1);
  } finally { pass.close(); }
});

test('security regression R7-1..R7-7: hosted claim/approve/start isolation, zero-write losing approval batch, hosted cancel suspension guard, hosted deny actor binding, atomic empty-DB claim, and live settings form preservation', async () => {
  // R7-5: Empty-table snapshot race with concurrent hosted schema-15 initialization applies ZERO migration 16 DDL.
  const raceSqlite = new Database(':memory:');
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const racePass = await boot(raceSqlite);
  try {
    const baseDb = racePass.env.MERCHANT_DB;
    let hostedInitRaced = false;
    const racingEmptyDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        if (!hostedInitRaced && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
          hostedInitRaced = true;
          for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) {
            raceSqlite.exec(migration.sql);
          }
        }
        return q;
      },
      batch: queries => baseDb.batch(queries),
    };
    const racedRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...racePass.env, MERCHANT_DB: racingEmptyDb },
    );
    assert.equal(hostedInitRaced, true);
    assert.deepEqual([racedRes.status, await racedRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      raceSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
      0,
      'atomic empty-DB claim must abort cleanly without applying migration 16 to raced hosted schema-15 DB',
    );
  } finally { racePass.close(); }

  // R7-1, R7-2, R7-6, R7-7 on a self-hosted pass service.
  const pass = await boot();
  try {
    const { claimPendingConnection, approveConnectionAndBind, denyOwnedStoreConnection } = await import('../src/account/store.ts');
    const { startStoreConnection, consentStoreConnection } = await import('../src/account/connect.ts');
    const { cancelPluginKey } = await import('../src/account/store-passes.ts');

    const commerce = connectBody(COMMERCE);
    const pending = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(commerce.request) })).json();
    pass.remember(pending, commerce.request);
    const stampedOrgId = pass.sqlite.prepare('SELECT organization_id FROM dinkuskit_store_connection WHERE connection_id = ?').get(pending.connection_id).organization_id;
    assert.ok(stampedOrgId && stampedOrgId.startsWith('pass-owner-org-'));

    // R7-1: Hosted claimPendingConnection refuses self-hosted pending row and leaves account_subject NULL.
    const claimedByHosted = await claimPendingConnection(pass.env.MERCHANT_DB, pending.connection_id, 'hosted-attacker-sub');
    assert.equal(claimedByHosted, null);
    assert.equal(
      pass.sqlite.prepare('SELECT account_subject FROM dinkuskit_store_connection WHERE connection_id = ?').get(pending.connection_id).account_subject,
      null,
    );

    // R7-6: Hosted startStoreConnection refuses to insert a NULL-org pending row into an ownerless D1 holding a live self-hosted pending row.
    const hostedStartOwnerless = await startStoreConnection(
      pass.env.MERCHANT_DB,
      connectBody(COMMERCE).request,
      'https://dinkuskit.com',
      {
        extraRegistered: [{
          clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: STORE, callbackPath: COMMERCE.callback,
          proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
          plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
        }],
      },
    );
    assert.deepEqual([hostedStartOwnerless.status, await hostedStartOwnerless.json()], [403, { error: 'owner_unavailable' }]);

    // R7-2: Concurrent losing approval batch executes ZERO writes (cannot recreate a removed owner membership or upsert a grant).
    const firstReceipt = {
      version: 2, connection_id: pending.connection_id, challenge: pending.challenge, client_id: commerce.request.client_id,
      service: commerce.request.service, site_id: pending.site_id, site_origin: STORE, callback_uri: commerce.request.callback_uri,
      code_challenge: commerce.request.code_challenge, expires_at: pending.expires_at,
    };
    let loserBatchRan = false;
    const baseDb = pass.env.MERCHANT_DB;
    const losingRaceDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        if (!loserBatchRan && queries.length >= 7) {
          loserBatchRan = true;
          // Winner approves the connection cleanly first...
          assert.equal((await pass.call('/api/store-connections/consent', {
            method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
          })).status, 200);
          // ...then owner membership is removed concurrently BEFORE loser's batch runs!
          pass.sqlite.prepare('DELETE FROM dinkuskit_membership').run();
        }
        return baseDb.batch(queries);
      },
    };
    const loserRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: pending.connection_id, action: 'approve' }),
      }),
      { ...pass.env, MERCHANT_DB: losingRaceDb },
      { proofFetch: async () => ({ ok: true, transport: 'simulation', receipt: firstReceipt }) },
    );
    assert.equal(loserBatchRan, true);
    assert.deepEqual([loserRes.status, await loserRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_membership').get().count,
      0,
      'losing approval batch must execute 0 writes and never recreate removed membership',
    );
    // Restore owner membership so subsequent checks run against a normal active self-hosted org.
    const nowSec = Math.floor(Date.now() / 1000);
    const orgRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();
    pass.sqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run(orgRow.organization_id, orgRow.owner_user_id, nowSec, nowSec);

    // R7-6 (active org): Hosted startStoreConnection ALSO refuses a D1 owned by a self-hosted org.
    const hostedStartOwned = await startStoreConnection(
      pass.env.MERCHANT_DB,
      connectBody(COMMERCE).request,
      'https://dinkuskit.com',
      {
        extraRegistered: [{
          clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: STORE, callbackPath: COMMERCE.callback,
          proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
          plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
        }],
      },
    );
    assert.deepEqual([hostedStartOwned.status, await hostedStartOwned.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_connection WHERE organization_id IS NULL').get().count, 0);

    // R7-7: Settings HTML form defaults Payments to Keep current (""), refuses blank on first save, and preserves live=1 when editing shipping.
    const settingsHtml = await (await pass.call('/account/settings')).text();
    assert.match(settingsHtml, /<option value="" selected>/);
    const firstBlankPayments = await pass.call('/account/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        owner_token: pass.env.PASS_OWNER_TOKEN,
        site_id: pending.site_id,
        shipping_mode: 'free',
        shipping_amount: '0.00',
        shipping_free_over: '',
        payments_mode: '',
      }).toString(),
    });
    assert.equal(firstBlankPayments.status, 400);
    assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_commerce_settings').get().count, 0);

    // Explicitly save Live mode first.
    const saveLive = await pass.call('/account/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        owner_token: pass.env.PASS_OWNER_TOKEN,
        site_id: pending.site_id,
        shipping_mode: 'free',
        shipping_amount: '0.00',
        shipping_free_over: '',
        payments_mode: 'live',
      }).toString(),
    });
    assert.equal(saveLive.status, 200);
    assert.equal(pass.sqlite.prepare('SELECT live FROM dinkuskit_commerce_settings WHERE site_id = ?').get(pending.site_id).live, 1);

    // Edit ONLY shipping charge leaving Payments at default "" -> updates shipping revision while keeping live = 1!
    const editShippingOnly = await pass.call('/account/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        owner_token: pass.env.PASS_OWNER_TOKEN,
        site_id: pending.site_id,
        shipping_mode: 'flat',
        shipping_amount: '7.50',
        shipping_free_over: '',
        payments_mode: '',
      }).toString(),
    });
    assert.equal(editShippingOnly.status, 200);
    assert.deepEqual(
      pass.sqlite.prepare('SELECT shipping_mode, shipping_minor, shipping_revision, live FROM dinkuskit_commerce_settings WHERE site_id = ?').get(pending.site_id),
      { shipping_mode: 'flat', shipping_minor: 750, shipping_revision: 2, live: 1 },
    );

    // R7-1 (hosted approve), R7-3 (hosted cancel during suspension), and R7-4 (hosted deny after ownership transfer).
    const hostedSqlite = new Database(':memory:');
    hostedSqlite.pragma('foreign_keys = ON');
    for (const migration of MERCHANT_MIGRATIONS) hostedSqlite.exec(migration.sql);
    const hostedDb = wrapDb(hostedSqlite);
    try {
      hostedSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('old-owner', 'Old', 'old@example.test', nowSec, nowSec);
      hostedSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('new-owner', 'New', 'new@example.test', nowSec, nowSec);
      hostedSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('old-owner', 'old-p', nowSec, nowSec);
      hostedSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('new-owner', 'new-p', nowSec, nowSec);
      hostedSqlite.prepare(`INSERT INTO dinkuskit_organization
        (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
        VALUES ('hosted-org-1', 'Hosted 1', 'active', 'new-owner', 'hosted-biz-1', 'admitted', 'old-owner', ?, ?)`).run(nowSec, nowSec);
      hostedSqlite.prepare(`INSERT INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES ('hosted-org-1', 'new-owner', 'owner', 'active', '[]', ?, ?)`).run(nowSec, nowSec);
      hostedSqlite.prepare('INSERT INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run('new-owner', 'hosted-org-1', nowSec);
      hostedSqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
        .run('hosted-site-1', 'https://hosted1.example.test', 'hosted-biz-1', nowSec);
      const hostedKey = `dk_store_${'k'.repeat(43)}`;
      hostedSqlite.prepare("INSERT INTO dinkuskit_plugin_key (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count) VALUES ('hosted-site-1', 'commerce', ?, 'new-owner', ?, NULL, 0, 0)")
        .run(sha256Hex(hostedKey), nowSec);
      hostedSqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES ('hosted-pending-deny', 'dinkus-commerce', 'commerce', 'hosted-site-1', 'https://hosted1.example.test',
          'https://hosted1.example.test/_emdash/admin/plugins/r_hosted000000001/settings', ?, 'chal-d', 2,
          ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
        .run(createHash('sha256').update('d'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec);

      // R7-4: Former owner cannot Deny after ownership transferred to new-owner.
      const formerOwnerDeny = await denyOwnedStoreConnection(hostedDb, 'hosted-pending-deny', 'hosted-biz-1', {
        mode: 'hosted',
        organizationId: 'hosted-org-1',
        actorUserId: 'old-owner',
      });
      assert.equal(formerOwnerDeny, 'not_owner');
      assert.equal(
        hostedSqlite.prepare("SELECT status FROM dinkuskit_store_connection WHERE connection_id = 'hosted-pending-deny'").get().status,
        'pending',
      );

      // R7-1: Hosted approveConnectionAndBind and consentStoreConnection refuse a self-hosted-stamped pending row.
      hostedSqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES ('sh-stamped-conn', 'dinkus-commerce', 'commerce', 'hosted-site-1', 'https://hosted1.example.test',
          'https://hosted1.example.test/_emdash/admin/plugins/r_hosted000000001/settings', ?, 'chal-sh', 2,
          ?, 5, 'pending', NULL, NULL, NULL, ?, 'pass-owner-org-deadbeef0000000000000000')`)
        .run(createHash('sha256').update('s'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec);
      const hostedApproveSh = await approveConnectionAndBind(hostedDb, {
        connectionId: 'sh-stamped-conn', subject: 'hosted-biz-1', organizationId: 'hosted-org-1', actorUserId: 'new-owner',
        siteId: 'hosted-site-1', siteOrigin: 'https://hosted1.example.test', service: 'commerce', grant: false,
      });
      assert.deepEqual(hostedApproveSh, { ok: false, reason: 'owner_unavailable' });
      const hostedConsentSh = await consentStoreConnection({
        db: hostedDb,
        merchant: { userId: 'new-owner', email: 'new@example.test', subject: 'hosted-biz-1', accountId: 'acct', organizationId: 'hosted-org-1' },
        organizationId: 'hosted-org-1',
        connectionId: 'sh-stamped-conn',
        action: 'approve',
        proofFetch: async () => { throw new Error('must_not_fetch_proof_for_self_hosted_row'); },
      });
      assert.deepEqual(hostedConsentSh, { ok: false, reason: 'organization_forbidden', status: 403 });
      assert.equal(
        hostedSqlite.prepare("SELECT organization_id FROM dinkuskit_store_connection WHERE connection_id = 'sh-stamped-conn'").get().organization_id,
        'pass-owner-org-deadbeef0000000000000000',
      );

      // R7-3: Hosted cancelPluginKey refuses when the hosted organization is suspended, leaving key & approved connection intact.
      hostedSqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES ('hosted-approved-keep', 'dinkus-commerce', 'commerce', 'hosted-site-1', 'https://hosted1.example.test',
          'https://hosted1.example.test/_emdash/admin/plugins/r_hosted000000001/settings', ?, 'chal-k', 2,
          ?, 5, 'approved', 'hosted-biz-1', ?, NULL, ?, 'hosted-org-1')`)
        .run(createHash('sha256').update('k'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec, nowSec);
      hostedSqlite.prepare("UPDATE dinkuskit_organization SET status = 'suspended' WHERE organization_id = 'hosted-org-1'").run();
      const suspendedCancel = await cancelPluginKey({
        db: hostedDb,
        authorization: `Bearer ${hostedKey}`,
        body: { site_id: 'hosted-site-1' },
      });
      assert.deepEqual([suspendedCancel.status, await suspendedCancel.json()], [403, { error: 'store_suspended' }]);
      assert.equal(hostedSqlite.prepare("SELECT COUNT(*) AS count FROM dinkuskit_plugin_key WHERE site_id = 'hosted-site-1'").get().count, 1);
      assert.equal(
        hostedSqlite.prepare("SELECT status FROM dinkuskit_store_connection WHERE connection_id = 'hosted-approved-keep'").get().status,
        'approved',
      );
    } finally { hostedSqlite.close(); }
  } finally { pass.close(); }
});

test('security regression R8-1..R8-6: shipping_mode form preservation, interrupted-migration recovery, unrelated-table claim rollback, ownerless self-hosted/hosted separation, and cross-org reconnect deny/claim isolation', async () => {
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const { claimPendingConnection, denyOwnedStoreConnection } = await import('../src/account/store.ts');
  const { startStoreConnection, consentStoreConnection } = await import('../src/account/connect.ts');

  // R8-3: Unrelated table (posts / acf_orders) racing into an empty D1 rolls back claimPassServiceDatabase with ZERO tables left behind.
  for (const foreignTable of ['posts', 'acf_orders']) {
    const foreignRaceSqlite = new Database(':memory:');
    const foreignRacePass = await boot(foreignRaceSqlite);
    try {
      const baseDb = foreignRacePass.env.MERCHANT_DB;
      let raced = false;
      const racingDb = {
        prepare(sql) {
          const q = baseDb.prepare(sql);
          if (!raced && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
            raced = true;
            foreignRaceSqlite.exec(`CREATE TABLE ${foreignTable} (id TEXT PRIMARY KEY)`);
          }
          return q;
        },
        batch: queries => baseDb.batch(queries),
      };
      const res = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...foreignRacePass.env, MERCHANT_DB: racingDb },
      );
      assert.equal(raced, true);
      assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
      const remaining = foreignRaceSqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all().map(row => row.name);
      assert.deepEqual(remaining, [foreignTable], `failed claim must leave only ${foreignTable} with zero pass-service or merchant tables`);
    } finally { foreignRacePass.close(); }
  }

  // R8-2: Interrupted initial migration (after claimPassServiceDatabase + v1) recovers cleanly on retry without wedging at 403.
  const interruptedSqlite = new Database(':memory:');
  const interruptedPass = await boot(interruptedSqlite);
  try {
    const baseDb = interruptedPass.env.MERCHANT_DB;
    let failedOnce = false;
    const crashingDb = {
      prepare(sql) {
        if (!failedOnce && sql.includes('CREATE TABLE IF NOT EXISTS dinkuskit_account')) {
          failedOnce = true;
          throw new Error('simulated_mid_migration_crash');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    await assert.rejects(
      () => handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...interruptedPass.env, MERCHANT_DB: crashingDb },
      ),
      /simulated_mid_migration_crash/,
    );
    assert.equal(failedOnce, true);
    // Retry on the partially migrated DB using a fresh wrapper (cold isolate): succeeds and completes migrations!
    const retryRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...interruptedPass.env, MERCHANT_DB: wrapDb(interruptedSqlite) },
    );
    assert.equal(retryRes.status, 200, 'retry after interrupted migration must resume and succeed');
  } finally { interruptedPass.close(); }

  // R8-5: Fully migrated schema-16 hosted DB with 0 orgs and 0 pending rows is NEVER adopted by a misbound self-hosted Worker.
  const hostedEmptySqlite = new Database(':memory:');
  for (const migration of MERCHANT_MIGRATIONS) hostedEmptySqlite.exec(migration.sql);
  const misboundPass = await boot(hostedEmptySqlite);
  try {
    const misboundRes = await misboundPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([misboundRes.status, await misboundRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(hostedEmptySqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_organization').get().count, 0);
    assert.equal(hostedEmptySqlite.prepare('SELECT COUNT(*) AS count FROM dinkuskit_store_connection').get().count, 0);
    // Hosted Start on that same hosted DB still works cleanly!
    const hostedOk = await startStoreConnection(
      wrapDb(hostedEmptySqlite),
      connectBody(COMMERCE).request,
      'https://dinkuskit.com',
      {
        extraRegistered: [{
          clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: STORE, callbackPath: COMMERCE.callback,
          proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
          plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
        }],
      },
    );
    assert.equal(hostedOk.status, 200);
  } finally { misboundPass.close(); }

  // R8-4 & R8-1: Ownerless self-hosted DB after Deny still blocks hosted Start; settings form preserves flat shipping + free-over when toggling live/test.
  const pass = await boot();
  try {
    const c1 = connectBody(COMMERCE);
    const p1 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(c1.request) })).json();
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: p1.connection_id, action: 'deny' }),
    })).status, 200);
    // 0 orgs and 0 live pending rows, yet hosted Start is STILL blocked by dinkuskit_pass_service_owner!
    const hostedIntoOwnerless = await startStoreConnection(
      pass.env.MERCHANT_DB,
      connectBody(COMMERCE).request,
      'https://dinkuskit.com',
      {
        extraRegistered: [{
          clientId: COMMERCE.client_id, service: 'commerce', exactOrigin: STORE, callbackPath: COMMERCE.callback,
          proofPath: '/_emdash/api/plugins/r_selfhostedcomm01/store-proof', audience: 'dinkuskit', scope: 'store:key',
          plugin: 'commerce', grants: false, registersStore: true, turnsOn: false,
        }],
      },
    );
    assert.deepEqual([hostedIntoOwnerless.status, await hostedIntoOwnerless.json()], [403, { error: 'owner_unavailable' }]);

    // Connect a store cleanly for R8-1 settings form tests.
    const c2 = connectBody(COMMERCE);
    const p2 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(c2.request) })).json();
    pass.remember(p2, c2.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: p2.connection_id, action: 'approve' }),
    })).status, 200);

    const formHtml = await (await pass.call('/account/settings')).text();
    assert.equal((formHtml.match(/<option value="" selected>/g) ?? []).length, 2, 'both shipping_mode and payments_mode must default to Keep current');
    const postForm = params => pass.call('/account/settings', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ owner_token: pass.env.PASS_OWNER_TOKEN, site_id: p2.site_id, ...params }).toString(),
    });
    // Both blank -> 400; blank shipping on first save -> 400.
    assert.equal((await postForm({ shipping_mode: '', shipping_amount: '', shipping_free_over: '', payments_mode: '' })).status, 400);
    assert.equal((await postForm({ shipping_mode: '', shipping_amount: '', shipping_free_over: '', payments_mode: 'test' })).status, 400);
    // First explicit save: flat $7.50, free over $50.00, test mode.
    assert.equal((await postForm({ shipping_mode: 'flat', shipping_amount: '7.50', shipping_free_over: '50.00', payments_mode: 'test' })).status, 200);
    // Reject non-empty shipping amount when shipping_mode is left blank.
    assert.equal((await postForm({ shipping_mode: '', shipping_amount: '9.00', shipping_free_over: '', payments_mode: 'live' })).status, 400);
    // Change ONLY payments_mode to live with default blank shipping_mode -> preserves flat $7.50 + $50.00 free-over and shipping_revision=1!
    assert.equal((await postForm({ shipping_mode: '', shipping_amount: '', shipping_free_over: '', payments_mode: 'live' })).status, 200);
    assert.deepEqual(
      pass.sqlite.prepare('SELECT shipping_mode, shipping_minor, shipping_free_over_minor, shipping_revision, live FROM dinkuskit_commerce_settings WHERE site_id = ?').get(p2.site_id),
      { shipping_mode: 'flat', shipping_minor: 750, shipping_free_over_minor: 5000, shipping_revision: 1, live: 1 },
    );
  } finally { pass.close(); }

  // R8-6: Owner of Org B holding an unclaimed reconnect link for Org A's registered store cannot claim or deny it.
  const crossOrgSqlite = new Database(':memory:');
  crossOrgSqlite.pragma('foreign_keys = ON');
  for (const migration of MERCHANT_MIGRATIONS) crossOrgSqlite.exec(migration.sql);
  const crossDb = wrapDb(crossOrgSqlite);
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    for (const [uid, email, psub, oid, bsub] of [
      ['owner-a', 'a@example.test', 'pa', 'org-a', 'biz-a'],
      ['owner-b', 'b@example.test', 'pb', 'org-b', 'biz-b'],
    ]) {
      crossOrgSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run(uid, uid, email, nowSec, nowSec);
      crossOrgSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(uid, psub, nowSec, nowSec);
      crossOrgSqlite.prepare(`INSERT INTO dinkuskit_organization
        (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
        VALUES (?, ?, 'active', ?, ?, 'admitted', ?, ?, ?)`).run(oid, oid, uid, bsub, uid, nowSec, nowSec);
      crossOrgSqlite.prepare(`INSERT INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run(oid, uid, nowSec, nowSec);
      crossOrgSqlite.prepare('INSERT INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run(uid, oid, nowSec);
    }
    crossOrgSqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
      .run('site-a', 'https://store-a.example.test', 'biz-a', nowSec);
    crossOrgSqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('reconnect-a', 'dinkus-commerce', 'commerce', 'site-a', 'https://store-a.example.test',
        'https://store-a.example.test/_emdash/admin/plugins/r_comm00000000001/settings', ?, 'chal-a', 2,
        ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(createHash('sha256').update('a'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec);

    assert.equal(await claimPendingConnection(crossDb, 'reconnect-a', 'biz-b'), null);
    assert.equal(
      await denyOwnedStoreConnection(crossDb, 'reconnect-a', 'biz-b', { mode: 'hosted', organizationId: 'org-b', actorUserId: 'owner-b' }),
      'not_owner',
    );
    const orgBDeny = await consentStoreConnection({
      db: crossDb,
      merchant: { userId: 'owner-b', email: 'b@example.test', subject: 'biz-b', accountId: 'acct-b', organizationId: 'org-b' },
      organizationId: 'org-b',
      connectionId: 'reconnect-a',
      action: 'deny',
    });
    assert.deepEqual(orgBDeny, { ok: false, reason: 'not_owner', status: 403 });
    assert.equal(
      crossOrgSqlite.prepare("SELECT status FROM dinkuskit_store_connection WHERE connection_id = 'reconnect-a'").get().status,
      'pending',
    );
    // Org A's rightful owner can still deny its own store's reconnect cleanly.
    const orgADeny = await consentStoreConnection({
      db: crossDb,
      merchant: { userId: 'owner-a', email: 'a@example.test', subject: 'biz-a', accountId: 'acct-a', organizationId: 'org-a' },
      organizationId: 'org-a',
      connectionId: 'reconnect-a',
      action: 'deny',
    });
    assert.equal(orgADeny.ok, true);
    assert.equal(
      crossOrgSqlite.prepare("SELECT status FROM dinkuskit_store_connection WHERE connection_id = 'reconnect-a'").get().status,
      'denied',
    );
  } finally { crossOrgSqlite.close(); }
});

test('security regression R9-1..R9-4: supersede older approved reconnect, same-issuer concurrent empty-DB claim, atomic markerless backfill rollback, and view-aware empty-DB check', async () => {
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');

  // R9-1: Approving a newer reconnect supersedes any earlier unredeemed approval for the same (site_id, service).
  const pass = await boot();
  try {
    const initial = connectBody(COMMERCE);
    const initStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(initial.request) })).json();
    pass.remember(initStart, initial.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: initStart.connection_id, action: 'approve' }),
    })).status, 200);
    assert.equal((await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: initStart.connection_id, code_verifier: initial.verifier }),
    })).status, 200);

    // Approve reconnect #1 without redeeming, then approve reconnect #2.
    const r1 = connectBody(COMMERCE);
    const s1 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(r1.request) })).json();
    pass.remember(s1, r1.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: s1.connection_id, action: 'approve' }),
    })).status, 200);

    const r2 = connectBody(COMMERCE);
    const s2 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(r2.request) })).json();
    pass.remember(s2, r2.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: s2.connection_id, action: 'approve' }),
    })).status, 200);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(s1.connection_id).status,
      'denied',
      'approving a newer reconnect must atomically deny earlier unredeemed approvals for the same store and service',
    );

    const k2Res = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: s2.connection_id, code_verifier: r2.verifier }),
    });
    assert.equal(k2Res.status, 200);
    const k2 = (await k2Res.json()).store_key;

    // Older superseded approval can no longer redeem or overwrite k2.
    const staleRedeem = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: s1.connection_id, code_verifier: r1.verifier }),
    });
    assert.deepEqual([staleRedeem.status, await staleRedeem.json()], [400, { error: 'access_denied' }]);
    const tradeWithK2 = await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${k2}` },
      body: JSON.stringify({ site_id: initStart.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    assert.equal(tradeWithK2.status, 200, 'live key from newer reconnect must stay active');
  } finally { pass.close(); }

  // R9-2: Concurrent first requests from the same issuer on an empty D1 both succeed cleanly.
  const sameIssuerSqlite = new Database(':memory:');
  const sameIssuerPass = await boot(sameIssuerSqlite);
  try {
    const baseDb = sameIssuerPass.env.MERCHANT_DB;
    let firstWinnerRan = false;
    const racingSameIssuerDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        if (!firstWinnerRan && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
          firstWinnerRan = true;
          // Simulate Request A from the exact same issuer winning the claim & schema init first.
          const winnerDb = wrapDb(sameIssuerSqlite);
          return {
            ...q,
            execute() {
              // Run synchronously inside batch? No — we trigger winner right before batch() runs below.
              return q.execute();
            },
          };
        }
        return q;
      },
      async batch(queries) {
        if (firstWinnerRan && queries.length === 2) {
          firstWinnerRan = false;
          const winnerRes = await handlePassService(
            new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
            { ...sameIssuerPass.env, MERCHANT_DB: wrapDb(sameIssuerSqlite) },
          );
          assert.equal(winnerRes.status, 200);
        }
        return baseDb.batch(queries);
      },
    };
    const loserSameIssuerRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...sameIssuerPass.env, MERCHANT_DB: racingSameIssuerDb },
    );
    assert.equal(loserSameIssuerRes.status, 200, 'second concurrent first request from the same issuer must succeed after matching marker re-read');
  } finally { sameIssuerPass.close(); }

  // R9-3: Markerless pre-upgrade compat backfill rolls back CREATE TABLE when sole org disappears after preflight.
  const compatSource = await boot();
  const compatSqlite = new Database(':memory:');
  try {
    const c = connectBody(COMMERCE);
    const s = await (await compatSource.call('/api/store-connections', { method: 'POST', body: JSON.stringify(c.request) })).json();
    compatSource.remember(s, c.request);
    assert.equal((await compatSource.call('/api/store-connections/consent', {
      method: 'POST', headers: compatSource.owner, body: JSON.stringify({ connection_id: s.connection_id, action: 'approve' }),
    })).status, 200);
    for (const migration of MERCHANT_MIGRATIONS) compatSqlite.exec(migration.sql);
    compatSqlite.pragma('foreign_keys = OFF');
    for (const table of ['user', 'dinkuskit_account', 'dinkuskit_organization', 'dinkuskit_membership', 'dinkuskit_user_selection']) {
      for (const row of compatSource.sqlite.prepare(`SELECT * FROM "${table}"`).all()) {
        const cols = Object.keys(row);
        compatSqlite.prepare(`INSERT INTO "${table}" (${cols.map(col => `"${col}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
          .run(...cols.map(col => row[col]));
      }
    }
    compatSqlite.pragma('foreign_keys = ON');
    const compatPass = await boot(compatSqlite);
    try {
      const baseDb = compatPass.env.MERCHANT_DB;
      let removedOrgBeforeBackfill = false;
      const racingCompatDb = {
        prepare(sql) {
          const q = baseDb.prepare(sql);
          if (!removedOrgBeforeBackfill && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
            removedOrgBeforeBackfill = true;
            compatSqlite.pragma('foreign_keys = OFF');
            compatSqlite.prepare('DELETE FROM dinkuskit_organization').run();
            compatSqlite.pragma('foreign_keys = ON');
          }
          return q;
        },
        batch: queries => baseDb.batch(queries),
      };
      const res = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...compatPass.env, MERCHANT_DB: racingCompatDb },
      );
      assert.equal(removedOrgBeforeBackfill, true);
      assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        compatSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_pass_service_owner'").get().count,
        0,
        'failed markerless backfill must roll back CREATE TABLE so no empty marker table is left behind',
      );
    } finally { compatPass.close(); }
  } finally {
    compatSqlite.close();
    compatSource.close();
  }

  // R9-4: Foreign D1 with existing view OR concurrently created view is never treated as empty.
  const viewSqlite = new Database(':memory:');
  viewSqlite.exec('CREATE VIEW app_view AS SELECT 1 AS ok');
  const viewPass = await boot(viewSqlite);
  try {
    const res = await viewPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
    const objs = viewSqlite
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    assert.deepEqual(objs, [{ type: 'view', name: 'app_view' }], 'foreign D1 with a view must never be migrated');
  } finally { viewPass.close(); }

  const racedViewSqlite = new Database(':memory:');
  const racedViewPass = await boot(racedViewSqlite);
  try {
    const baseDb = racedViewPass.env.MERCHANT_DB;
    let viewRaced = false;
    const racingViewDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        if (!viewRaced && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
          viewRaced = true;
          racedViewSqlite.exec('CREATE VIEW raced_view AS SELECT 1 AS ok');
        }
        return q;
      },
      batch: queries => baseDb.batch(queries),
    };
    const res = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...racedViewPass.env, MERCHANT_DB: racingViewDb },
    );
    assert.equal(viewRaced, true);
    assert.deepEqual([res.status, await res.json()], [403, { error: 'owner_unavailable' }]);
    const objs = racedViewSqlite
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY name")
      .all();
    assert.deepEqual(objs, [{ type: 'view', name: 'raced_view' }], 'raced view must roll back dinkuskit_pass_service_owner cleanly');
  } finally { racedViewPass.close(); }
});

test('security regression R10-1..R10-4: pre-rollout approved reconnect ordering, spoofed owner view rejection, monotonic SQLite rate-limit bucket, and claim recheck after foreign registration', async () => {
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const { claimPendingConnection } = await import('../src/account/store.ts');

  // R10-1 & R10-3 on a real self-hosted pass service.
  const pass = await boot();
  try {
    const init = connectBody(COMMERCE);
    const initStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(init.request) })).json();
    pass.remember(initStart, init.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: initStart.connection_id, action: 'approve' }),
    })).status, 200);
    const initKey = (await (await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: initStart.connection_id, code_verifier: init.verifier }),
    })).json()).store_key;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, authority_subject FROM dinkuskit_organization').get();

    // R10-1: Seed two pre-rollout already-approved reconnects created after the initial connection.
    const older = connectBody(COMMERCE);
    const newer = connectBody(COMMERCE);
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET consented_at = ?, redeemed_at = ? WHERE connection_id = ?')
      .run(nowSec - 10, nowSec - 10, initStart.connection_id);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('pre-older', ?, 'commerce', ?, ?, ?, ?, 'chal-o', 2, ?, 5, 'approved', ?, ?, NULL, ?, ?)`)
      .run(COMMERCE.client_id, initStart.site_id, STORE, older.request.callback_uri, older.request.code_challenge,
        nowMs + 120_000, ownerRow.authority_subject, nowSec - 5, nowSec - 5, ownerRow.organization_id);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('pre-newer', ?, 'commerce', ?, ?, ?, ?, 'chal-n', 2, ?, 5, 'approved', ?, ?, NULL, ?, ?)`)
      .run(COMMERCE.client_id, initStart.site_id, STORE, newer.request.callback_uri, newer.request.code_challenge,
        nowMs + 125_000, ownerRow.authority_subject, nowSec, nowSec, ownerRow.organization_id);

    // Older approval cannot redeem while newer approval exists.
    const olderBeforeNewer = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: 'pre-older', code_verifier: older.verifier }),
    });
    assert.deepEqual([olderBeforeNewer.status, await olderBeforeNewer.json()], [400, { error: 'invalid_grant' }]);

    // Newer approval redeems cleanly and atomically supersedes pre-older.
    const newerRedeem = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: 'pre-newer', code_verifier: newer.verifier }),
    });
    assert.equal(newerRedeem.status, 200);
    const newerKey = (await newerRedeem.json()).store_key;
    assert.equal(
      pass.sqlite.prepare("SELECT status FROM dinkuskit_store_connection WHERE connection_id = 'pre-older'").get().status,
      'denied',
    );
    // Even if another older pre-rollout approved row stayed 'approved' with the same consented_at second and earlier expires_at, it still cannot redeem after pre-newer.
    const olderSameSec = connectBody(COMMERCE);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('pre-older-same-sec', ?, 'commerce', ?, ?, ?, ?, 'chal-os', 2, ?, 5, 'approved', ?, ?, NULL, ?, ?)`)
      .run(COMMERCE.client_id, initStart.site_id, STORE, olderSameSec.request.callback_uri, olderSameSec.request.code_challenge,
        nowMs + 121_000, ownerRow.authority_subject, nowSec, nowSec, ownerRow.organization_id);
    const olderAfterNewer = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: 'pre-older-same-sec', code_verifier: olderSameSec.verifier }),
    });
    assert.deepEqual([olderAfterNewer.status, await olderAfterNewer.json()], [400, { error: 'invalid_grant' }]);
    // Live key from newer reconnect remains active (not overwritten!).
    assert.equal((await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${newerKey}` },
      body: JSON.stringify({ site_id: initStart.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).status, 200);
    assert.notEqual(newerKey, initKey);

    // R10-3: Monotonic SQLite minute bucket never rewinds window_start or resets window_count.
    const { STORE_PASS_LIMIT_PER_MINUTE } = await import('../src/account/config.ts');
    const futureMinute = Math.floor(Date.now() / 60_000) + 5;
    pass.sqlite.prepare("UPDATE dinkuskit_plugin_key SET window_start = ?, window_count = ? WHERE site_id = ? AND plugin = 'commerce'")
      .run(futureMinute, STORE_PASS_LIMIT_PER_MINUTE, initStart.site_id);
    const limited = await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${newerKey}` },
      body: JSON.stringify({ site_id: initStart.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    assert.deepEqual([limited.status, await limited.json()], [429, { error: 'rate_limited' }]);
    assert.deepEqual(
      pass.sqlite.prepare("SELECT window_start, window_count FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(initStart.site_id),
      { window_start: futureMinute, window_count: STORE_PASS_LIMIT_PER_MINUTE + 1 },
      'window_start must never rewind and window_count must not reset',
    );

    // R10-2: Racing view named dinkuskit_pass_service_owner returning the exact expected org ID is rejected.
    const spoofSqlite = new Database(':memory:');
    const spoofPass = await boot(spoofSqlite);
    try {
      const baseDb = spoofPass.env.MERCHANT_DB;
      let viewInjected = false;
      const spoofDb = {
        prepare(sql) {
          const q = baseDb.prepare(sql);
          if (!viewInjected && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
            viewInjected = true;
            spoofSqlite.exec(
              `CREATE VIEW dinkuskit_pass_service_owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`,
            );
          }
          return q;
        },
        batch: queries => baseDb.batch(queries),
      };
      const spoofRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...spoofPass.env, MERCHANT_DB: spoofDb },
      );
      assert.equal(viewInjected, true);
      assert.deepEqual([spoofRes.status, await spoofRes.json()], [403, { error: 'owner_unavailable' }]);
      const tables = spoofSqlite
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all();
      assert.deepEqual(tables, [], 'spoofed owner view must never trigger merchant migrations');
    } finally { spoofPass.close(); }
  } finally { pass.close(); }

  // R10-4: claimPendingConnection returns null if another org registered the origin after an earlier claim.
  const claimSqlite = new Database(':memory:');
  claimSqlite.pragma('foreign_keys = ON');
  for (const migration of MERCHANT_MIGRATIONS) claimSqlite.exec(migration.sql);
  const claimDb = wrapDb(claimSqlite);
  try {
    const nowSec = Math.floor(Date.now() / 1000);
    claimSqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('claim-recheck', 'dinkus-commerce', 'commerce', 'site-x', 'https://claim-x.example.test',
        'https://claim-x.example.test/_emdash/admin/plugins/r_comm00000000001/settings', ?, 'chal-x', 2,
        ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(createHash('sha256').update('c'.repeat(43)).digest('base64url'), Date.now() + 60_000, nowSec);
    assert.ok(await claimPendingConnection(claimDb, 'claim-recheck', 'biz-b'));
    // Another business registers the origin after biz-b's earlier claim.
    claimSqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
      .run('site-other', 'https://claim-x.example.test', 'biz-a', nowSec);
    assert.equal(await claimPendingConnection(claimDb, 'claim-recheck', 'biz-b'), null);
  } finally { claimSqlite.close(); }
});

test('security regression R11-1..R11-4: same-second redeemed key beats higher-expiry stale approval, zero-write losing exchange, existing-marker view swap refusal, and lost-claim foreign-org pre-migration refusal', async () => {
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');

  // R11-1 & R11-2 on a real self-hosted pass service.
  const pass = await boot();
  try {
    const connect = async () => {
      const body = connectBody(COMMERCE);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      assert.equal(tokRes.status, 200);
      return { started, body, exchanged: await tokRes.json() };
    };
    // Rapid back-to-back reconnects inside the same second both succeed thanks to strictly monotonic consented_at.
    const first = await connect();
    const second = await connect();
    assert.notEqual(second.exchanged.store_key, first.exchanged.store_key);

    // R11-1: Pre-rollout stale A started AFTER B (higher expires_at) in the SAME consented_at second as already-redeemed B cannot overwrite B's key!
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, authority_subject FROM dinkuskit_organization').get();
    const bRow = pass.sqlite.prepare('SELECT consented_at, expires_at FROM dinkuskit_store_connection WHERE connection_id = ?')
      .get(second.started.connection_id);
    const staleA = connectBody(COMMERCE);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('stale-a-higher-expiry', ?, 'commerce', ?, ?, ?, ?, 'chal-sa', 2, ?, 5, 'approved', ?, ?, NULL, ?, ?)`)
      .run(
        COMMERCE.client_id, first.started.site_id, STORE, staleA.request.callback_uri, staleA.request.code_challenge,
        bRow.expires_at + 30_000, ownerRow.authority_subject, bRow.consented_at, bRow.consented_at, ownerRow.organization_id,
      );
    const staleAttempt = await pass.call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: 'stale-a-higher-expiry', code_verifier: staleA.verifier }),
    });
    assert.deepEqual([staleAttempt.status, await staleAttempt.json()], [400, { error: 'invalid_grant' }]);
    assert.equal((await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${second.exchanged.store_key}` },
      body: JSON.stringify({ site_id: first.started.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    })).status, 200, 'redeemed key from B must remain intact');

    // R11-2: Losing concurrent /token exchange executes ZERO writes and never denies a later approval.
    const c1 = connectBody(COMMERCE);
    const s1 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(c1.request) })).json();
    pass.remember(s1, c1.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: s1.connection_id, action: 'approve' }),
    })).status, 200);
    const baseDb = pass.env.MERCHANT_DB;
    let loserInjected = false;
    let laterConnId = '';
    const losingExchangeDb = {
      prepare: sql => baseDb.prepare(sql),
      async batch(queries) {
        if (!loserInjected && queries.length >= 3) {
          loserInjected = true;
          // Winner redeems s1 first...
          assert.equal((await pass.call('/api/store-connections/token', {
            method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: s1.connection_id, code_verifier: c1.verifier }),
          })).status, 200);
          // ...then a newer connection is approved (even if its consented_at were <= s1's) BEFORE loser's batch runs!
          const c2 = connectBody(COMMERCE);
          const s2 = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(c2.request) })).json();
          laterConnId = s2.connection_id;
          pass.remember(s2, c2.request);
          assert.equal((await pass.call('/api/store-connections/consent', {
            method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: s2.connection_id, action: 'approve' }),
          })).status, 200);
          // Force s2's consented_at equal to s1's to prove loser's supersedeOlder runs 0 writes even on matching tuple!
          const s1Consent = pass.sqlite.prepare('SELECT consented_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(s1.connection_id).consented_at;
          pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET consented_at = ? WHERE connection_id = ?').run(s1Consent, laterConnId);
        }
        return baseDb.batch(queries);
      },
    };
    const loserExchangeRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: s1.connection_id, code_verifier: c1.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: losingExchangeDb },
    );
    assert.equal(loserInjected, true);
    assert.deepEqual([loserExchangeRes.status, await loserExchangeRes.json()], [400, { error: 'already_redeemed' }]);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(laterConnId).status,
      'approved',
      'losing concurrent exchange must never deny a later approval',
    );

    // R11-3: Existing-marker path rejects a view swapped in for dinkuskit_pass_service_owner after sqlite_master inventory.
    const swapSqlite = new Database(':memory:');
    swapSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    swapSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    const swapPass = await boot(swapSqlite);
    try {
      const swapBase = swapPass.env.MERCHANT_DB;
      let swappedToView = false;
      const swapDb = {
        prepare(sql) {
          if (!swappedToView && sql.includes('SELECT singleton, organization_id FROM dinkuskit_pass_service_owner')) {
            swappedToView = true;
            swapSqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
            swapSqlite.exec(`CREATE VIEW dinkuskit_pass_service_owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`);
          }
          return swapBase.prepare(sql);
        },
        batch: queries => swapBase.batch(queries),
      };
      const swapRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...swapPass.env, MERCHANT_DB: swapDb },
      );
      assert.equal(swappedToView, true);
      assert.deepEqual([swapRes.status, await swapRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.deepEqual(
        swapSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all(),
        [],
        'swapped owner view must never trigger merchant migrations',
      );
    } finally { swapPass.close(); }

    // R11-4: Lost same-issuer empty-DB claim re-verifies org state before running pending migrations.
    const mixedSqlite = new Database(':memory:');
    const mixedPass = await boot(mixedSqlite);
    try {
      const mixedBase = mixedPass.env.MERCHANT_DB;
      let mixedInjected = false;
      const mixedDb = {
        prepare(sql) {
          const q = mixedBase.prepare(sql);
          if (!mixedInjected && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
            mixedInjected = true;
            // Same-issuer marker + schema v1..v15 + a foreign organization commit before our losing claim retries!
            mixedSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
            mixedSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
            for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) mixedSqlite.exec(migration.sql);
            const now = Math.floor(Date.now() / 1000);
            mixedSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('mix-u', 'Mix', 'mix@example.test', now, now);
            mixedSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('mix-u', 'mix-p', now, now);
            mixedSqlite.prepare(`INSERT INTO dinkuskit_organization
              (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
              VALUES ('foreign-mixed-org', 'Foreign', 'active', 'mix-u', 'mix-biz', 'admitted', 'mix-u', ?, ?)`).run(now, now);
          }
          return q;
        },
        batch: queries => mixedBase.batch(queries),
      };
      const mixedRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...mixedPass.env, MERCHANT_DB: mixedDb },
      );
      assert.equal(mixedInjected, true);
      assert.deepEqual([mixedRes.status, await mixedRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        mixedSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
        0,
        'lost claim with foreign org must never apply migration 16',
      );
    } finally { mixedPass.close(); }
  } finally { pass.close(); }
});

test('security regression R12-1..R12-6: ambiguous same-second hosted approvals fail closed, atomic migration guard blocks late foreign org, markerless backfill rejects foreign pending rows, warm view-swap refusal, warm/cold foreign-pending parity, and redeemed_at >= consented_at', async () => {
  const { MERCHANT_MIGRATIONS, backfillPassServiceOwner } = await import('../src/account/migrate.ts');
  const {
    approveConnectionAndBind, denyOwnedStoreConnection, insertStoreConnection, redeemStoreConnection,
  } = await import('../src/account/store.ts');

  // R12-1: Two pre-rollout hosted approvals sharing exact consented_at = T both fail closed without
  // overwriting the earlier live key or denying each other; a fresh approval supersedes both and redeems.
  const hostedSqlite = new Database(':memory:');
  const hostedDb = wrapDb(hostedSqlite);
  try {
    for (const migration of MERCHANT_MIGRATIONS) hostedSqlite.exec(migration.sql);
    const nowSec = Math.floor(Date.now() / 1000);
    const futureMs = Date.now() + 300_000;
    const earlierT = nowSec - 10;
    const sharedT = nowSec - 2;
    hostedSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('hosted-u1', 'Owner', 'hosted@example.test', nowSec, nowSec);
    hostedSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('hosted-u1', 'hosted-person-1', nowSec, nowSec);
    hostedSqlite.prepare(`INSERT INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES ('hosted-org-r12', 'Hosted', 'active', 'hosted-u1', 'hosted-biz-1', 'admitted', 'hosted-u1', ?, ?)`).run(nowSec, nowSec);
    hostedSqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('hosted-org-r12', 'hosted-u1', 'owner', 'active', '[]', ?, ?)`).run(nowSec, nowSec);
    hostedSqlite.prepare('INSERT INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run('hosted-u1', 'hosted-org-r12', nowSec);
    hostedSqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)').run('hosted-site-1', STORE, 'hosted-biz-1', earlierT);
    hostedSqlite.prepare('INSERT INTO dinkuskit_service_grant (site_id, service, revoked, granted_at, revoked_at) VALUES (?, ?, 0, ?, NULL)').run('hosted-site-1', 'payments', earlierT);
    hostedSqlite.prepare(`INSERT INTO dinkuskit_plugin_key
      (site_id, plugin, key_hash, created_by_user_id, created_at, last_used_at, window_start, window_count)
      VALUES ('hosted-site-1', 'payments', 'live-key-hash-earlier', 'hosted-u1', ?, NULL, 0, 0)`).run(earlierT);
    const seedHostedConn = (id, status, consentedAt, redeemedAt = null) => {
      hostedSqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES (?, ?, 'payments', 'hosted-site-1', ?, ?, 'cc', 'ch', 2, ?, 5, ?, 'hosted-biz-1', ?, ?, ?, 'hosted-org-r12')`)
        .run(id, PAYMENTS.client_id, STORE, STORE + PAYMENTS.callback, futureMs, status, consentedAt, redeemedAt, earlierT);
    };
    seedHostedConn('hosted-live-0', 'redeemed', earlierT, earlierT);
    seedHostedConn('hosted-ambig-a', 'approved', sharedT);
    seedHostedConn('hosted-ambig-b', 'approved', sharedT);

    const resA = await redeemStoreConnection(hostedDb, {
      connectionId: 'hosted-ambig-a', subject: 'hosted-biz-1', siteId: 'hosted-site-1', siteOrigin: STORE, service: 'payments',
      key: { plugin: 'payments', hash: 'hash-a', createdByUserId: 'hosted-u1' },
    });
    assert.equal(resA, 'not_approved', 'ambiguous same-second hosted approval A must fail closed');
    assert.equal(hostedSqlite.prepare('SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?').get('hosted-site-1', 'payments').key_hash, 'live-key-hash-earlier');
    assert.equal(hostedSqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get('hosted-ambig-b').status, 'approved', 'failed redemption A must not deny peer B');

    const resB = await redeemStoreConnection(hostedDb, {
      connectionId: 'hosted-ambig-b', subject: 'hosted-biz-1', siteId: 'hosted-site-1', siteOrigin: STORE, service: 'payments',
      key: { plugin: 'payments', hash: 'hash-b', createdByUserId: 'hosted-u1' },
    });
    assert.equal(resB, 'not_approved', 'ambiguous same-second hosted approval B must also fail closed');
    assert.equal(hostedSqlite.prepare('SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?').get('hosted-site-1', 'payments').key_hash, 'live-key-hash-earlier');

    // A fresh hosted approval cleanly supersedes both ambiguous approvals and redeems.
    seedHostedConn('hosted-fresh-c', 'pending', null);
    hostedSqlite.prepare('UPDATE dinkuskit_store_connection SET account_subject = NULL, organization_id = NULL WHERE connection_id = ?').run('hosted-fresh-c');
    const approvedC = await approveConnectionAndBind(hostedDb, {
      connectionId: 'hosted-fresh-c', subject: 'hosted-biz-1', actorUserId: 'hosted-u1', organizationId: 'hosted-org-r12',
      siteId: 'hosted-site-1', siteOrigin: STORE, service: 'payments',
    });
    assert.deepEqual(approvedC, { ok: true });
    assert.equal(hostedSqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get('hosted-ambig-a').status, 'denied');
    assert.equal(hostedSqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get('hosted-ambig-b').status, 'denied');
    const resC = await redeemStoreConnection(hostedDb, {
      connectionId: 'hosted-fresh-c', subject: 'hosted-biz-1', siteId: 'hosted-site-1', siteOrigin: STORE, service: 'payments',
      key: { plugin: 'payments', hash: 'hash-c', createdByUserId: 'hosted-u1' },
    });
    assert.equal(resC, 'ok');
    assert.equal(hostedSqlite.prepare('SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?').get('hosted-site-1', 'payments').key_hash, 'hash-c');
  } finally { hostedSqlite.close(); }

  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(commerce.exchanged.status, 200);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();

    // R12-2: Lost empty-DB claim where a foreign org commits AFTER verifyExistingOwnerMarkerState
    // and RIGHT BEFORE migration 16's db.batch executes -> atomic migration guard rolls back migration 16.
    const lateRaceSqlite = new Database(':memory:');
    const lateRacePass = await boot(lateRaceSqlite);
    try {
      const lateBase = lateRacePass.env.MERCHANT_DB;
      let claimSeeded = false;
      let lateForeignOrgInjected = false;
      const lateRaceDb = {
        prepare(sql) {
          const q = lateBase.prepare(sql);
          q._sql = sql;
          if (!claimSeeded && sql.includes('CREATE TABLE dinkuskit_pass_service_owner')) {
            claimSeeded = true;
            // Concurrent same-issuer claim + clean schema v1..v15 (0 orgs, 0 pending rows) so verifyExistingOwnerMarkerState passes!
            lateRaceSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
            lateRaceSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
            for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) lateRaceSqlite.exec(migration.sql);
          }
          return q;
        },
        batch(queries) {
          if (!lateForeignOrgInjected && queries.some(q => typeof q._sql === 'string' && q._sql.includes('CREATE TABLE dinkuskit_plugin_disconnect'))) {
            lateForeignOrgInjected = true;
            const now = Math.floor(Date.now() / 1000);
            lateRaceSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('late-u', 'Late', 'late@example.test', now, now);
            lateRaceSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('late-u', 'late-p', now, now);
            lateRaceSqlite.prepare(`INSERT INTO dinkuskit_organization
              (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
              VALUES ('foreign-late-org', 'Foreign Late', 'active', 'late-u', 'late-biz', 'admitted', 'late-u', ?, ?)`).run(now, now);
          }
          return lateBase.batch(queries);
        },
      };
      const lateRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...lateRacePass.env, MERCHANT_DB: lateRaceDb },
      );
      assert.equal(claimSeeded, true);
      assert.equal(lateForeignOrgInjected, true);
      assert.deepEqual([lateRes.status, await lateRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        lateRaceSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
        0,
        'atomic migration guard must roll back migration 16 when foreign org commits right before batch',
      );
      assert.equal(
        lateRaceSqlite.prepare('SELECT MAX(version) AS v FROM dinkuskit_schema_migrations').get().v,
        15,
        'schema ledger must remain at version 15 after rolled-back migration 16',
      );
    } finally { lateRacePass.close(); }

    // R12-3: Markerless pre-upgrade schema-15 DB with sole matching org + existing live foreign pending
    // connection (no race) fails closed without creating dinkuskit_pass_service_owner or running migration 16.
    const backfillSqlite = new Database(':memory:');
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) backfillSqlite.exec(migration.sql);
    const nowSec = Math.floor(Date.now() / 1000);
    backfillSqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run(ownerRow.owner_user_id, 'Owner', 'owner@example.test', nowSec, nowSec);
    backfillSqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(ownerRow.owner_user_id, 'person-r12', nowSec, nowSec);
    backfillSqlite.prepare(`INSERT INTO dinkuskit_organization
      (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES (?, 'Owner', 'active', ?, ?, 'admitted', ?, ?, ?)`).run(ownerRow.organization_id, ownerRow.owner_user_id, ownerRow.authority_subject, ownerRow.owner_user_id, nowSec, nowSec);
    backfillSqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('hosted-pending-preupgrade', 'dinkus-commerce-emdash', 'commerce', 'other-site', 'https://other.example.test',
       'https://other.example.test/_emdash/admin/plugins/r_other/settings', 'cc', 'ch', 2, ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(Date.now() + 60_000, nowSec);
    const backfillPass = await boot(backfillSqlite);
    try {
      assert.equal(await backfillPassServiceOwner(backfillPass.env.MERCHANT_DB, ownerRow.organization_id), 'failed');
      const backfillRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        backfillPass.env,
      );
      assert.deepEqual([backfillRes.status, await backfillRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        backfillSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE name IN ('dinkuskit_pass_service_owner', 'dinkuskit_plugin_disconnect')").get().count,
        0,
        'markerless backfill with live foreign pending connection must create neither marker table nor migration 16',
      );
    } finally { backfillPass.close(); }

    // R12-4: Warm isolate (cached migrated binding) on ownerless DB where dinkuskit_pass_service_owner
    // is swapped to a view refuses both HTTP routes and direct SQL ownerless writes.
    const warmViewPass = await boot();
    try {
      const startBody = connectBody(COMMERCE);
      const initStart = await warmViewPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(startBody.request) });
      assert.equal(initStart.status, 200);
      const { connection_id: pendingConnId, site_id: warmSiteId } = await initStart.json();
      assert.equal(warmViewPass.sqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_organization').get().c, 0);

      // Replace marker table with a view returning the exact same singleton on the already-warm isolate!
      warmViewPass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
      warmViewPass.sqlite.exec(`CREATE VIEW dinkuskit_pass_service_owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`);

      const warmStart = await warmViewPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
      assert.deepEqual([warmStart.status, await warmStart.json()], [403, { error: 'owner_unavailable' }]);
      const warmApprove = await warmViewPass.call('/api/store-connections/consent', {
        method: 'POST', headers: warmViewPass.owner, body: JSON.stringify({ connection_id: pendingConnId, action: 'approve' }),
      });
      assert.deepEqual([warmApprove.status, await warmApprove.json()], [403, { error: 'owner_unavailable' }]);
      const warmDeny = await warmViewPass.call('/api/store-connections/consent', {
        method: 'POST', headers: warmViewPass.owner, body: JSON.stringify({ connection_id: pendingConnId, action: 'deny' }),
      });
      assert.deepEqual([warmDeny.status, await warmDeny.json()], [403, { error: 'owner_unavailable' }]);

      // Even direct store.ts SQL writes against the spoofed view fail closed atomically!
      assert.equal(await insertStoreConnection(warmViewPass.env.MERCHANT_DB, {
        connectionId: 'direct-view-conn', protocolVersion: 2, clientId: COMMERCE.client_id, service: 'commerce',
        siteId: warmSiteId, siteOrigin: STORE, callbackUri: SELF_HOSTED_COMMERCE_CALLBACK,
        codeChallenge: 'cc', challenge: 'ch', expiresAt: Date.now() + 60_000, intervalSeconds: 5,
        status: 'pending', accountSubject: null, consentedAt: null, redeemedAt: null, createdAt: nowSec,
      }, { singleOrganizationId: ownerRow.organization_id }), 'owner_unavailable');
      assert.equal(await denyOwnedStoreConnection(warmViewPass.env.MERCHANT_DB, pendingConnId, ownerRow.authority_subject, {
        mode: 'self-hosted', organizationId: ownerRow.organization_id, actorUserId: ownerRow.owner_user_id, allowOwnerless: true,
      }), 'owner_unavailable');
      const directBoot = await approveConnectionAndBind(warmViewPass.env.MERCHANT_DB, {
        connectionId: pendingConnId, subject: ownerRow.authority_subject, actorUserId: ownerRow.owner_user_id,
        organizationId: ownerRow.organization_id, siteId: warmSiteId, siteOrigin: STORE, service: 'commerce',
        singleOrganization: true,
        bootstrapOwner: {
          userId: ownerRow.owner_user_id, email: 'owner@example.test', personSubject: 'person-view',
          businessSubject: ownerRow.authority_subject, organizationId: ownerRow.organization_id, organizationName: 'Owner',
        },
      });
      assert.equal(directBoot.ok, false);
      assert.equal(warmViewPass.sqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_organization').get().c, 0);
    } finally { warmViewPass.close(); }

    // R12-5: Warm and cold Workers behave identically (both 403 owner_unavailable) when an active owner
    // and a live foreign pending connection coexist; both recover to 200 once the foreign row expires.
    const commercePassRes = await pass.call('/api/store-passes', {
      method: 'POST',
      headers: { authorization: `Bearer ${commerce.token.store_key}` },
      body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
    });
    assert.equal(commercePassRes.status, 200);
    const { access_token: commercePass } = await commercePassRes.json();
    const saveRes = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
    });
    assert.equal(saveRes.status, 200);

    pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
      VALUES ('r12-foreign-live', 'dinkus-commerce-emdash', 'commerce', 'other-site', 'https://other.example.test',
       'https://other.example.test/_emdash/admin/plugins/r_other/settings', 'cc', 'ch', 2, ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
      .run(Date.now() + 60_000, nowSec);
    const settingsDeps = { fetchStatus: async () => ({ status: 200, body: { state: 'ready', bindingRef: 'bind_r12', connectionEvidence: { provider: 'stripe', accountRef: 'acct_r12' } } }) };
    const warmSettingsGet = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      pass.env, settingsDeps,
    );
    const coldSettingsGet = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      { ...pass.env, MERCHANT_DB: wrapDb(pass.sqlite) }, settingsDeps,
    );
    const warmSettingsPost = await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
    });
    const coldSettingsPost = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
      }),
      { ...pass.env, MERCHANT_DB: wrapDb(pass.sqlite) },
    );
    assert.deepEqual([warmSettingsGet.status, await warmSettingsGet.json()], [403, { error: 'owner_unavailable' }]);
    assert.deepEqual([coldSettingsGet.status, await coldSettingsGet.json()], [403, { error: 'owner_unavailable' }]);
    assert.deepEqual([warmSettingsPost.status, await warmSettingsPost.json()], [403, { error: 'owner_unavailable' }]);
    assert.deepEqual([coldSettingsPost.status, await coldSettingsPost.json()], [403, { error: 'owner_unavailable' }]);
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = 'r12-foreign-live'").run(Date.now() - 1000);
    const recoveredGet = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      pass.env, settingsDeps,
    );
    assert.equal(recoveredGet.status, 200);

    // R12-6: Monotonic same-second reconnect consent (consented_at = T+1 redeemed in second T)
    // persists redeemed_at >= consented_at so redemption never precedes consent in the audit log.
    const futureConsent = Math.floor(Date.now() / 1000) + 5;
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET consented_at = ? WHERE service = 'commerce' AND status = 'redeemed'").run(futureConsent);
    const rapidReconnect = await connectPlugin(COMMERCE);
    assert.equal(rapidReconnect.exchanged.status, 200);
    const rapidRow = pass.sqlite.prepare('SELECT consented_at, redeemed_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(rapidReconnect.started.connection_id);
    assert.equal(rapidRow.consented_at, futureConsent + 1);
    assert.ok(rapidRow.redeemed_at >= rapidRow.consented_at, `expected redeemed_at (${rapidRow.redeemed_at}) >= consented_at (${rapidRow.consented_at})`);
  } finally { pass.close(); }
});

test('security regression R13-1..R13-8: atomic settings+grant snapshot, interrupted v3 recovery, <=50 D1 init budget, concurrent same-issuer ALTER TABLE race, post-preflight foreign-pending SQL guards, trigger-proof view abort, hosted view refusal, and key created_at >= consented_at', async () => {
  const { MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const { startStoreConnection } = await import('../src/account/connect.ts');

  // R13-3: Fresh empty-DB initialization stays well within Cloudflare Workers Free's 50-query D1 budget.
  const budgetSqlite = new Database(':memory:');
  const budgetPass = await boot(budgetSqlite);
  try {
    let d1Calls = 0;
    const baseDb = budgetPass.env.MERCHANT_DB;
    const countingDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        return {
          bind(...v) { q.bind(...v); return this; },
          first() { d1Calls += 1; return q.first(); },
          all() { d1Calls += 1; return q.all(); },
          run() { d1Calls += 1; return q.run(); },
          execute() { return q.execute(); },
        };
      },
      batch(queries) {
        d1Calls += 1;
        return baseDb.batch(queries);
      },
    };
    const firstStart = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...budgetPass.env, MERCHANT_DB: countingDb },
    );
    assert.equal(firstStart.status, 200);
    assert.ok(d1Calls <= 20, `expected fresh init to use <= 20 D1 calls (Workers Free limit 50), got ${d1Calls}`);
  } finally { budgetPass.close(); }

  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(commerce.exchanged.status, 200);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();
    const nowSec = Math.floor(Date.now() / 1000);

    // R13-8: Replacement plugin key records created_at === redeemed_at >= consented_at on same-second reconnect.
    const futureConsent = nowSec + 5;
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET consented_at = ? WHERE service = 'commerce' AND status = 'redeemed'").run(futureConsent);
    const rapidReconnect = await connectPlugin(COMMERCE);
    assert.equal(rapidReconnect.exchanged.status, 200);
    const rapidConn = pass.sqlite.prepare('SELECT consented_at, redeemed_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(rapidReconnect.started.connection_id);
    const rapidKey = pass.sqlite.prepare("SELECT created_at FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId);
    assert.equal(rapidConn.consented_at, futureConsent + 1);
    assert.equal(rapidConn.redeemed_at, rapidConn.consented_at);
    assert.equal(rapidKey.created_at, rapidConn.redeemed_at, 'plugin key created_at must never predate recorded consent/redemption');

    // R13-1: Atomic settings + service_grant snapshot prevents splicing stale Live with a later Payments reconnect.
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'live' }),
    })).status, 200);
    const commercePass = (await (await pass.call('/api/store-passes', {
      method: 'POST',
      headers: { authorization: `Bearer ${rapidReconnect.token.store_key}` },
      body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
    })).json()).access_token;
    // Payments is currently disabled while settings are Live.
    pass.sqlite.prepare("UPDATE dinkuskit_service_grant SET revoked = 1, revoked_by = 'owner' WHERE site_id = ? AND service = 'payments'").run(siteId);
    let spliceStatusCalls = 0;
    let splicedAfterSnapshot = false;
    const baseDb = pass.env.MERCHANT_DB;
    const spliceDb = {
      prepare(sql) {
        const q = baseDb.prepare(sql);
        if (sql.includes('AS payments_granted_at') && sql.includes('LEFT JOIN dinkuskit_commerce_settings')) {
          return {
            bind(...v) { q.bind(...v); return this; },
            async first() {
              const row = await q.first();
              if (!splicedAfterSnapshot) {
                splicedAfterSnapshot = true;
                // Owner switches to Test and reconnects Payments right after the snapshot query!
                pass.sqlite.prepare('UPDATE dinkuskit_commerce_settings SET live = 0 WHERE site_id = ?').run(siteId);
                pass.sqlite.prepare("UPDATE dinkuskit_service_grant SET revoked = 0, revoked_by = NULL WHERE site_id = ? AND service = 'payments'").run(siteId);
              }
              return row;
            },
            all: () => q.all(),
            run: () => q.run(),
            execute: () => q.execute(),
          };
        }
        return q;
      },
      batch: queries => baseDb.batch(queries),
    };
    const spliceRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      { ...pass.env, MERCHANT_DB: spliceDb },
      { fetchStatus: async () => { spliceStatusCalls += 1; return { status: 200, body: { state: 'ready', bindingRef: 'bind_splice', connectionEvidence: { provider: 'stripe', accountRef: 'acct_splice' } } }; } },
    );
    assert.equal(splicedAfterSnapshot, true);
    assert.deepEqual([spliceRes.status, await spliceRes.json()], [409, { error: 'payments_not_connected' }]);
    assert.equal(spliceStatusCalls, 0, 'Payments status must not be fetched when payments grant was off in the atomic snapshot');

    // R13-2: Interrupted migration after v3 (dinkuskit_store_connection exists without organization_id):
    // clean empty table repairs to v16 (200); pre-v4 row present stays refused (403) with zero DDL.
    const v3CleanSqlite = new Database(':memory:');
    v3CleanSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    v3CleanSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 3)) v3CleanSqlite.exec(migration.sql);
    const v3CleanPass = await boot(v3CleanSqlite);
    try {
      const repairRes = await v3CleanPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
      assert.equal(repairRes.status, 200, 'interrupted v3 DB with 0 connection rows must repair cleanly to v16');
      assert.equal(v3CleanSqlite.prepare('SELECT MAX(version) AS v FROM dinkuskit_schema_migrations').get().v, 16);
    } finally { v3CleanPass.close(); }

    const v3DirtySqlite = new Database(':memory:');
    v3DirtySqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    v3DirtySqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 3)) v3DirtySqlite.exec(migration.sql);
    v3DirtySqlite.prepare(`INSERT INTO dinkuskit_store_connection
      (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge,
       expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at)
      VALUES ('pre-v4-foreign', 'dinkus-commerce-emdash', 'commerce', 'other', 'https://other.example.test',
       'https://other.example.test/_emdash/admin/plugins/r_other/settings', 'cc', 'ch', ?, 5, 'pending', NULL, NULL, NULL, ?)`)
      .run(Date.now() + 60_000, nowSec);
    const v3DirtyPass = await boot(v3DirtySqlite);
    try {
      const dirtyRes = await v3DirtyPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
      assert.deepEqual([dirtyRes.status, await dirtyRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        v3DirtySqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_organization'").get().count,
        0,
        'interrupted v3 DB with foreign connection row must apply zero v4+ DDL',
      );
    } finally { v3DirtyPass.close(); }

    // R13-4: Two concurrent same-issuer initializers on interrupted v3 DB: second recovers cleanly after
    // first legitimately commits migration 4..16 (never replays ALTER TABLE or returns 403 owner_unavailable).
    const concV3Sqlite = new Database(':memory:');
    concV3Sqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    concV3Sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 3)) concV3Sqlite.exec(migration.sql);
    const concV3Pass = await boot(concV3Sqlite);
    try {
      const concBase = concV3Pass.env.MERCHANT_DB;
      let firstCommittedAhead = false;
      const concDb = {
        prepare(sql) {
          const q = concBase.prepare(sql);
          q._sql = sql;
          return q;
        },
        batch(queries) {
          if (!firstCommittedAhead && queries.some(q => typeof q._sql === 'string' && q._sql.includes('ADD COLUMN organization_id'))) {
            firstCommittedAhead = true;
            for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version >= 4)) concV3Sqlite.exec(migration.sql);
          }
          return concBase.batch(queries);
        },
      };
      const concRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...concV3Pass.env, MERCHANT_DB: concDb },
      );
      assert.equal(firstCommittedAhead, true);
      assert.equal(concRes.status, 200, 'second concurrent same-issuer initializer must succeed after first legitimately advanced schema');
    } finally { concV3Pass.close(); }

    // R13-5: Live foreign pending row committed AFTER preflight is blocked atomically inside SQL for
    // saveCommerceSettings, readPaymentsBinding, and redeemStoreConnection.
    const insertForeignPending = (id) => {
      pass.sqlite.prepare(`INSERT INTO dinkuskit_store_connection
        (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
         expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
        VALUES (?, 'dinkus-commerce-emdash', 'commerce', 'other-site', 'https://other.example.test',
         'https://other.example.test/_emdash/admin/plugins/r_other/settings', 'cc', 'ch', 2, ?, 5, 'pending', NULL, NULL, NULL, ?, NULL)`)
        .run(id, Date.now() + 60_000, nowSec);
    };
    const clearForeignPending = (id) => {
      pass.sqlite.prepare('DELETE FROM dinkuskit_store_connection WHERE connection_id = ?').run(id);
    };

    // 5a) saveCommerceSettings
    let injectedSave = false;
    const saveRaceDb = {
      prepare(sql) {
        if (!injectedSave && sql.includes('INSERT INTO dinkuskit_commerce_settings')) {
          injectedSave = true;
          insertForeignPending('r13-fp-save');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const saveRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'flat', shipping_amount: '9.00', payments_mode: 'live' }),
      }),
      { ...pass.env, MERCHANT_DB: saveRaceDb },
    );
    assert.equal(injectedSave, true);
    assert.deepEqual([saveRaceRes.status, await saveRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT live FROM dinkuskit_commerce_settings WHERE site_id = ?').get(siteId).live, 0);
    clearForeignPending('r13-fp-save');

    // 5b) readPaymentsBinding
    let injectedPayments = false;
    let paymentsRaceCalls = 0;
    const paymentsRaceDb = {
      prepare(sql) {
        if (!injectedPayments && sql.includes('FROM dinkuskit_service_grant g JOIN dinkuskit_store_identity i')) {
          injectedPayments = true;
          insertForeignPending('r13-fp-pay');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const payRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      { ...pass.env, MERCHANT_DB: paymentsRaceDb },
      { fetchStatus: async () => { paymentsRaceCalls += 1; return { status: 200, body: {} }; } },
    );
    assert.equal(injectedPayments, true);
    assert.deepEqual([payRaceRes.status, await payRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(paymentsRaceCalls, 0);
    clearForeignPending('r13-fp-pay');

    // 5c) redeemStoreConnection
    const r13Body = connectBody(COMMERCE);
    const r13Start = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(r13Body.request) })).json();
    pass.remember(r13Start, r13Body.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: r13Start.connection_id, action: 'approve' }),
    })).status, 200);
    const keyHashBefore = pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash;
    let injectedRedeem = false;
    const redeemRaceDb = {
      prepare(sql) {
        if (!injectedRedeem && sql.includes("SET status = 'redeemed'")) {
          injectedRedeem = true;
          insertForeignPending('r13-fp-redeem');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const redeemRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: r13Start.connection_id, code_verifier: r13Body.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: redeemRaceDb },
    );
    assert.equal(injectedRedeem, true);
    assert.deepEqual([redeemRaceRes.status, await redeemRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash, keyHashBefore);
    clearForeignPending('r13-fp-redeem');

    // R13-6: View with an INSTEAD OF INSERT trigger swapped in for dinkuskit_pass_service_owner right before
    // migration 16's batch STILL aborts the batch via trigger-proof SQLite evaluation error with zero DDL committed.
    const trigSqlite = new Database(':memory:');
    trigSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    trigSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) trigSqlite.exec(migration.sql);
    const trigPass = await boot(trigSqlite);
    try {
      const trigBase = trigPass.env.MERCHANT_DB;
      let triggerViewSwapped = false;
      const trigDb = {
        prepare(sql) {
          const q = trigBase.prepare(sql);
          q._sql = sql;
          return q;
        },
        batch(queries) {
          if (!triggerViewSwapped && queries.some(q => typeof q._sql === 'string' && q._sql.includes('CREATE TABLE dinkuskit_plugin_disconnect'))) {
            triggerViewSwapped = true;
            trigSqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
            trigSqlite.exec(`CREATE VIEW dinkuskit_pass_service_owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`);
            trigSqlite.exec(`CREATE TRIGGER swallow_owner_insert INSTEAD OF INSERT ON dinkuskit_pass_service_owner BEGIN SELECT 1; END`);
          }
          return trigBase.batch(queries);
        },
      };
      const trigRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...trigPass.env, MERCHANT_DB: trigDb },
      );
      assert.equal(triggerViewSwapped, true);
      assert.deepEqual([trigRes.status, await trigRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(
        trigSqlite.prepare("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().count,
        0,
        'INSTEAD OF INSERT view trigger must never bypass migration guard or commit migration 16',
      );
    } finally { trigPass.close(); }

    // R13-7: Hosted startStoreConnection refuses an ownerless DB carrying a same-named dinkuskit_pass_service_owner VIEW.
    const hostedViewSqlite = new Database(':memory:');
    for (const migration of MERCHANT_MIGRATIONS) hostedViewSqlite.exec(migration.sql);
    hostedViewSqlite.exec(`CREATE VIEW dinkuskit_pass_service_owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`);
    try {
      const hostedCommerce = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings' };
      const hostedStartRes = await startStoreConnection(
        wrapDb(hostedViewSqlite),
        connectBody(hostedCommerce).request,
        'https://dinkuskit.com',
      );
      assert.deepEqual([hostedStartRes.status, await hostedStartRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(hostedViewSqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_store_connection').get().c, 0);
    } finally { hostedViewSqlite.close(); }
  } finally { pass.close(); }
});

test('security regression R14-1..R14-7: Live+bindingA->Test+bindingB fetchStatus bracket, terminal FK check failure, v3/bootstrap race recovery, incomplete migration non-caching, post-preflight marker change SQL guards, mixed-case marker view hosted refusal, and last_used_at >= created_at', async () => {
  const { applyPendingMerchantMigrations, MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const { startStoreConnection } = await import('../src/account/connect.ts');

  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(commerce.exchanged.status, 200);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();
    const nowSec = Math.floor(Date.now() / 1000);

    // R14-7: Immediate trade after same-second reconnect (created_at = T+6) keeps last_used_at >= created_at.
    const futureConsent = nowSec + 5;
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET consented_at = ? WHERE service = 'commerce' AND status = 'redeemed'").run(futureConsent);
    const rapidCommerce = await connectPlugin(COMMERCE);
    assert.equal(rapidCommerce.exchanged.status, 200);
    const tradeRes = await pass.call('/api/store-passes', {
      method: 'POST',
      headers: { authorization: `Bearer ${rapidCommerce.token.store_key}` },
      body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
    });
    assert.equal(tradeRes.status, 200);
    const { access_token: commercePass } = await tradeRes.json();
    const keyAudit = pass.sqlite.prepare("SELECT created_at, last_used_at FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId);
    assert.equal(keyAudit.created_at, futureConsent + 1);
    assert.ok(keyAudit.last_used_at >= keyAudit.created_at, `expected last_used_at (${keyAudit.last_used_at}) >= created_at (${keyAudit.created_at})`);

    // R14-1: Payments starts ENABLED (binding A) with settings = Live. During /v1/status, owner saves Test
    // and reconnects binding B before /v1/status returns binding B -> response NEVER pairs Live with binding B!
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'live' }),
    })).status, 200);
    let fetchAttempt = 0;
    const switchedRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      pass.env,
      {
        fetchStatus: async () => {
          fetchAttempt += 1;
          if (fetchAttempt === 1) {
            // Owner switches Live -> Test and rotates Payments key/binding to B while /v1/status is in flight!
            pass.sqlite.prepare('UPDATE dinkuskit_commerce_settings SET live = 0, updated_at = updated_at + 1 WHERE site_id = ?').run(siteId);
            pass.sqlite.prepare("UPDATE dinkuskit_plugin_key SET key_hash = 'binding-b-key-hash' WHERE site_id = ? AND plugin = 'payments'").run(siteId);
            pass.sqlite.prepare("UPDATE dinkuskit_service_grant SET granted_at = granted_at + 1 WHERE site_id = ? AND service = 'payments'").run(siteId);
          }
          return { status: 200, body: { state: 'ready', bindingRef: 'bind_B', connectionEvidence: { provider: 'stripe', accountRef: 'acct_BindingB' } } };
        },
      },
    );
    assert.equal(fetchAttempt, 2, 'serveCommerceSettings must detect mid-flight Live->Test + binding switch and re-read cleanly');
    assert.equal(switchedRes.status, 200);
    const switchedDoc = await switchedRes.json();
    assert.equal(switchedDoc.mode, 'test', 'must NEVER pair stale Live with newly connected binding B');
    assert.equal(switchedDoc.bindingRef, 'bind_B');

    // Continuous concurrent mutation across both attempts fails closed with 409 checkout_settings_changed.
    let mutCount = 0;
    const thrashRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${commercePass}` } }),
      pass.env,
      {
        fetchStatus: async () => {
          mutCount += 1;
          pass.sqlite.prepare('UPDATE dinkuskit_commerce_settings SET live = ?, updated_at = updated_at + 1 WHERE site_id = ?').run(mutCount % 2, siteId);
          return { status: 200, body: { state: 'ready', bindingRef: `bind_${mutCount}`, connectionEvidence: { provider: 'stripe', accountRef: `acct_Thrash${mutCount}` } } };
        },
      },
    );
    assert.deepEqual([thrashRes.status, await thrashRes.json()], [409, { error: 'checkout_settings_changed' }]);

    // R14-2: PRAGMA foreign_key_check violations after migration 6 are terminal (never swallowed by retry loop).
    const fkSqlite = new Database(':memory:');
    try {
      for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 5)) fkSqlite.exec(migration.sql);
      fkSqlite.pragma('foreign_keys = OFF');
      fkSqlite.prepare(`INSERT INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES ('ghost-org', 'ghost-user', 'owner', 'active', '[]', 1, 1)`).run();
      fkSqlite.pragma('foreign_keys = ON');
      await assert.rejects(
        () => applyPendingMerchantMigrations(wrapDb(fkSqlite)),
        /merchant_migration_foreign_key_check_failed/,
        'FK violation after v6 must fail terminally and never retry to v16',
      );
      assert.equal(
        fkSqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().c,
        0,
        'v16 must never be applied after a v6 foreign_key_check failure',
      );
    } finally { fkSqlite.close(); }

    // R14-3a: v3 preflight sees concurrent same-issuer upgrade + valid pending row -> re-reads sqlite_master and returns 200.
    const v3RaceSqlite = new Database(':memory:');
    v3RaceSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    v3RaceSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 3)) v3RaceSqlite.exec(migration.sql);
    const v3RacePass = await boot(v3RaceSqlite);
    try {
      const v3Base = v3RacePass.env.MERCHANT_DB;
      let upgradedDuringV3Preflight = false;
      const v3RaceDb = {
        prepare(sql) {
          if (!upgradedDuringV3Preflight && sql.includes('SELECT 1 AS any_row FROM dinkuskit_store_connection')) {
            upgradedDuringV3Preflight = true;
            for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version >= 4)) v3RaceSqlite.exec(migration.sql);
            v3RaceSqlite.prepare(`INSERT INTO dinkuskit_store_connection
              (connection_id, client_id, service, site_id, site_origin, callback_uri, code_challenge, challenge, protocol_version,
               expires_at, interval_seconds, status, account_subject, consented_at, redeemed_at, created_at, organization_id)
              VALUES ('same-issuer-winner', ?, 'commerce', 'site-win', ?, ?, 'cc', 'ch', 2, ?, 5, 'pending', NULL, NULL, NULL, ?, ?)`)
              .run(COMMERCE.client_id, STORE, SELF_HOSTED_COMMERCE_CALLBACK, Date.now() + 60_000, nowSec, ownerRow.organization_id);
          }
          return v3Base.prepare(sql);
        },
        batch: queries => v3Base.batch(queries),
      };
      const v3WinnerRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...v3RacePass.env, MERCHANT_DB: v3RaceDb },
      );
      assert.equal(upgradedDuringV3Preflight, true);
      assert.equal(v3WinnerRes.status, 200, 'concurrent same-issuer v3->v16 upgrade with valid pending row must not cause false 403');
    } finally { v3RacePass.close(); }

    // R14-3b: First-owner bootstrap commits between selectOwner and organizationCount -> allowSelfHostedDb re-reads selectOwner (200).
    const bootRacePass = await boot();
    try {
      const s1 = connectBody(COMMERCE);
      const p1 = await (await bootRacePass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(s1.request) })).json();
      bootRacePass.remember(p1, s1.request);
      const bootBase = bootRacePass.env.MERCHANT_DB;
      let bootstrappedBetweenChecks = false;
      const bootRaceDb = {
        prepare(sql) {
          if (!bootstrappedBetweenChecks && sql.includes('SELECT COUNT(*) AS count FROM dinkuskit_organization')) {
            bootstrappedBetweenChecks = true;
            // Concurrent first-owner approval commits our sole owner before organizationCount reads 1!
            bootRacePass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run(ownerRow.owner_user_id, 'Owner', 'owner@example.test', nowSec, nowSec);
            bootRacePass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(ownerRow.owner_user_id, 'person-boot-race', nowSec, nowSec);
            bootRacePass.sqlite.prepare(`INSERT INTO dinkuskit_organization
              (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
              VALUES (?, 'Owner', 'active', ?, ?, 'admitted', ?, ?, ?)`).run(ownerRow.organization_id, ownerRow.owner_user_id, ownerRow.authority_subject, ownerRow.owner_user_id, nowSec, nowSec);
            bootRacePass.sqlite.prepare(`INSERT INTO dinkuskit_membership
              (organization_id, user_id, role, status, permissions, created_at, updated_at)
              VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run(ownerRow.organization_id, ownerRow.owner_user_id, nowSec, nowSec);
            bootRacePass.sqlite.prepare('INSERT INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run(ownerRow.owner_user_id, ownerRow.organization_id, nowSec);
          }
          return bootBase.prepare(sql);
        },
        batch: queries => bootBase.batch(queries),
      };
      const raceRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
        { ...bootRacePass.env, MERCHANT_DB: bootRaceDb },
      );
      assert.equal(bootstrappedBetweenChecks, true);
      assert.equal(raceRes.status, 200, 'concurrent first-owner bootstrap between selectOwner and organizationCount must not cause false 403');
    } finally { bootRacePass.close(); }

    // R14-4: Partial concurrent progress across both retry attempts throws merchant_migration_incomplete (never returns < 16).
    const incSqlite = new Database(':memory:');
    try {
      const incBase = wrapDb(incSqlite);
      let step = 0;
      const incDb = {
        prepare: sql => incBase.prepare(sql),
        async batch(queries) {
          if (queries.length > 5) {
            step += 1;
            // Advance only 1 migration and simulate a concurrent conflict each time so neither attempt finishes v16.
            incSqlite.exec(MERCHANT_MIGRATIONS[step - 1].sql);
            throw new Error('simulated concurrent migration conflict');
          }
          return incBase.batch(queries);
        },
      };
      await assert.rejects(
        () => applyPendingMerchantMigrations(incDb),
        /merchant_migration_incomplete/,
        'migrator must never return a schema version below 16 as success',
      );
    } finally { incSqlite.close(); }

    // R14-5: Ownership marker change AFTER preflight (while active org stays) blocks saveCommerceSettings,
    // readPaymentsBinding, and redeemStoreConnection atomically inside SQL.
    const baseDb = pass.env.MERCHANT_DB;
    const swapMarker = (orgId) => pass.sqlite.prepare('UPDATE dinkuskit_pass_service_owner SET organization_id = ? WHERE singleton = 1').run(orgId);

    // 5a) saveCommerceSettings
    let markerSwappedSave = false;
    const saveMarkerDb = {
      prepare(sql) {
        if (!markerSwappedSave && sql.includes('INSERT INTO dinkuskit_commerce_settings')) {
          markerSwappedSave = true;
          swapMarker('pass-owner-org-other-issuer');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const prevRev = pass.sqlite.prepare('SELECT shipping_revision FROM dinkuskit_commerce_settings WHERE site_id = ?').get(siteId).shipping_revision;
    const saveMarkerRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'flat', shipping_amount: '7.00', payments_mode: 'live' }),
      }),
      { ...pass.env, MERCHANT_DB: saveMarkerDb },
    );
    assert.equal(markerSwappedSave, true);
    assert.deepEqual([saveMarkerRes.status, await saveMarkerRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT shipping_revision FROM dinkuskit_commerce_settings WHERE site_id = ?').get(siteId).shipping_revision, prevRev);
    swapMarker(ownerRow.organization_id);

    // 5b) redeemStoreConnection
    const r14Body = connectBody(COMMERCE);
    const r14Start = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(r14Body.request) })).json();
    pass.remember(r14Start, r14Body.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: r14Start.connection_id, action: 'approve' }),
    })).status, 200);
    const keyHashBefore = pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash;
    let markerSwappedRedeem = false;
    const redeemMarkerDb = {
      prepare(sql) {
        if (!markerSwappedRedeem && sql.includes("SET status = 'redeemed'")) {
          markerSwappedRedeem = true;
          swapMarker('pass-owner-org-other-issuer');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const redeemMarkerRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: r14Start.connection_id, code_verifier: r14Body.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: redeemMarkerDb },
    );
    assert.equal(markerSwappedRedeem, true);
    assert.deepEqual([redeemMarkerRes.status, await redeemMarkerRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash, keyHashBefore);
    swapMarker(ownerRow.organization_id);

    // R14-6: Mixed-case DinkusKit_Pass_Service_Owner view still blocks hosted startStoreConnection on ownerless DB.
    const mixedCaseSqlite = new Database(':memory:');
    for (const migration of MERCHANT_MIGRATIONS) mixedCaseSqlite.exec(migration.sql);
    mixedCaseSqlite.exec(`CREATE VIEW DinkusKit_Pass_Service_Owner AS SELECT 1 AS singleton, '${ownerRow.organization_id}' AS organization_id`);
    try {
      const hostedCommerce = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings' };
      const hostedMixedRes = await startStoreConnection(
        wrapDb(mixedCaseSqlite),
        connectBody(hostedCommerce).request,
        'https://dinkuskit.com',
      );
      assert.deepEqual([hostedMixedRes.status, await hostedMixedRes.json()], [403, { error: 'owner_unavailable' }]);
      assert.equal(mixedCaseSqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_store_connection').get().c, 0);
    } finally { mixedCaseSqlite.close(); }
  } finally { pass.close(); }
});

test('security regression R15-1..R15-6: non-bypassable v6 FK check across retries/PRAGMA errors, concurrent same-owner approve/deny bootstrap recovery, overstated v16 ledger repair, owner-transfer refusal during redemption, dropped-marker 403 mapping, and granted_at >= consented_at', async () => {
  const { applyPendingMerchantMigrations, MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');

  // R15-1: Failed v6 FK check blocks BOTH retry AND a subsequent invocation, and a PRAGMA D1 error is also terminal.
  const fkSqlite = new Database(':memory:');
  try {
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 5)) fkSqlite.exec(migration.sql);
    fkSqlite.pragma('foreign_keys = OFF');
    fkSqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('ghost-org', 'ghost-user', 'owner', 'active', '[]', 1, 1)`).run();
    fkSqlite.pragma('foreign_keys = ON');
    await assert.rejects(() => applyPendingMerchantMigrations(wrapDb(fkSqlite)), /merchant_migration_foreign_key_check_failed/);
    assert.ok((fkSqlite.prepare('SELECT MAX(version) AS v FROM dinkuskit_schema_migrations').get()?.v ?? 0) < 6, 'version 6 must not be recorded before FK check passes');
    // Second invocation MUST ALSO fail on FK check instead of bypassing into v7..v16!
    await assert.rejects(() => applyPendingMerchantMigrations(wrapDb(fkSqlite)), /merchant_migration_foreign_key_check_failed/);
    assert.equal(fkSqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().c, 0);
  } finally { fkSqlite.close(); }

  const pragmaErrSqlite = new Database(':memory:');
  try {
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 5)) pragmaErrSqlite.exec(migration.sql);
    const pragmaBase = wrapDb(pragmaErrSqlite);
    const pragmaErrDb = {
      prepare(sql) {
        if (sql === 'PRAGMA foreign_key_check') {
          return {
            bind() { return this; },
            async all() { throw new Error('simulated D1 PRAGMA error'); },
            async first() { throw new Error('simulated D1 PRAGMA error'); },
            async run() { throw new Error('simulated D1 PRAGMA error'); },
            execute() { throw new Error('simulated D1 PRAGMA error'); },
          };
        }
        return pragmaBase.prepare(sql);
      },
      batch: queries => pragmaBase.batch(queries),
    };
    await assert.rejects(() => applyPendingMerchantMigrations(pragmaErrDb), /merchant_migration_foreign_key_check_failed/);
    assert.equal(pragmaErrSqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().c, 0);
  } finally { pragmaErrSqlite.close(); }

  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(commerce.exchanged.status, 200);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();
    const nowSec = Math.floor(Date.now() / 1000);

    // R15-6: Same-second Payments reconnect keeps dinkuskit_service_grant.granted_at >= consented_at.
    const futureConsent = nowSec + 5;
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET consented_at = ? WHERE service = 'payments' AND status = 'redeemed'").run(futureConsent);
    const rapidPay = await connectPlugin(PAYMENTS);
    assert.equal(rapidPay.exchanged.status, 200);
    const payConn = pass.sqlite.prepare('SELECT consented_at FROM dinkuskit_store_connection WHERE connection_id = ?').get(rapidPay.started.connection_id);
    const payGrant = pass.sqlite.prepare("SELECT granted_at FROM dinkuskit_service_grant WHERE site_id = ? AND service = 'payments'").get(siteId);
    assert.equal(payConn.consented_at, futureConsent + 1);
    assert.ok(payGrant.granted_at >= payConn.consented_at, `expected granted_at (${payGrant.granted_at}) >= consented_at (${payConn.consented_at})`);

    // R15-3: Overstated v16 ledger with missing dinkuskit_plugin_disconnect table repairs migration 16 before caching readiness.
    const gapSqlite = new Database(':memory:');
    gapSqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    gapSqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) gapSqlite.exec(migration.sql);
    // Overstate ledger to 16 while v16 table dinkuskit_plugin_disconnect is missing!
    gapSqlite.prepare("INSERT OR IGNORE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (16, '0016_plugin_disconnect.sql', ?)").run(nowSec);
    const gapPass = await boot(gapSqlite);
    try {
      const gapBody = connectBody(COMMERCE);
      const gapStartRes = await gapPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(gapBody.request) });
      assert.equal(gapStartRes.status, 200);
      const gapStart = await gapStartRes.json();
      gapPass.remember(gapStart, gapBody.request);
      assert.equal(
        gapSqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().c,
        1,
        'overstated v16 ledger must not prevent migration 16 from creating dinkuskit_plugin_disconnect',
      );
      const gapApprove = await gapPass.call('/api/store-connections/consent', {
        method: 'POST', headers: gapPass.owner, body: JSON.stringify({ connection_id: gapStart.connection_id, action: 'approve' }),
      });
      assert.equal(gapApprove.status, 200);
    } finally { gapPass.close(); }

    // R15-2a: Concurrent same-owner bootstrap during consentStoreConnection (approve) recovers via membership re-read (200).
    const seedOwnerRows = (sqlite) => {
      sqlite.prepare('INSERT OR IGNORE INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run(ownerRow.owner_user_id, 'Owner', 'owner@example.test', nowSec, nowSec);
      sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run(ownerRow.owner_user_id, 'person-r15', nowSec, nowSec);
      sqlite.prepare(`INSERT OR IGNORE INTO dinkuskit_organization
        (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
        VALUES (?, 'Owner', 'active', ?, ?, 'admitted', ?, ?, ?)`).run(ownerRow.organization_id, ownerRow.owner_user_id, ownerRow.authority_subject, ownerRow.owner_user_id, nowSec, nowSec);
      sqlite.prepare(`INSERT OR IGNORE INTO dinkuskit_membership
        (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, ?, 'owner', 'active', '[]', ?, ?)`).run(ownerRow.organization_id, ownerRow.owner_user_id, nowSec, nowSec);
      sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES (?, ?, ?)').run(ownerRow.owner_user_id, ownerRow.organization_id, nowSec);
    };
    const approveRacePass = await boot();
    try {
      const aBody = connectBody(COMMERCE);
      const aStart = await (await approveRacePass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(aBody.request) })).json();
      approveRacePass.remember(aStart, aBody.request);
      const aBase = approveRacePass.env.MERCHANT_DB;
      let sawAuthOrg = false;
      let bootstrappedBeforeCount = false;
      const aRaceDb = {
        prepare(sql) {
          if (sql.includes('FROM dinkuskit_organization o JOIN dinkuskit_membership m') && sql.includes('WHERE m.organization_id = ? AND m.user_id = ?')) {
            sawAuthOrg = true;
          } else if (sawAuthOrg && !bootstrappedBeforeCount && sql.includes('SELECT COUNT(*) AS count FROM dinkuskit_organization')) {
            bootstrappedBeforeCount = true;
            seedOwnerRows(approveRacePass.sqlite);
          }
          return aBase.prepare(sql);
        },
        batch: queries => aBase.batch(queries),
      };
      const approveRaceRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections/consent`, {
          method: 'POST', headers: approveRacePass.owner,
          body: JSON.stringify({ connection_id: aStart.connection_id, action: 'approve' }),
        }),
        { ...approveRacePass.env, MERCHANT_DB: aRaceDb },
        { proofFetch: async () => ({ ok: true, transport: 'simulation', receipt: {
          version: 2, connection_id: aStart.connection_id, challenge: aStart.challenge, client_id: COMMERCE.client_id,
          service: 'commerce', site_id: aStart.site_id, site_origin: STORE, callback_uri: SELF_HOSTED_COMMERCE_CALLBACK,
          code_challenge: aBody.request.code_challenge, expires_at: aStart.expires_at,
        } }) },
      );
      assert.equal(bootstrappedBeforeCount, true);
      assert.deepEqual([approveRaceRes.status, await approveRaceRes.json()], [200, { approved: true }]);
    } finally { approveRacePass.close(); }

    // R15-2b: Concurrent same-owner bootstrap during ownerless Deny falls back cleanly to owned Deny (200).
    const denyRacePass = await boot();
    try {
      const dBody = connectBody(COMMERCE);
      const dStart = await (await denyRacePass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(dBody.request) })).json();
      const dBase = denyRacePass.env.MERCHANT_DB;
      let bootstrappedBeforeDeny = false;
      const dRaceDb = {
        prepare(sql) {
          if (!bootstrappedBeforeDeny && sql.includes("SET status = 'denied'")) {
            bootstrappedBeforeDeny = true;
            seedOwnerRows(denyRacePass.sqlite);
          }
          return dBase.prepare(sql);
        },
        batch: queries => dBase.batch(queries),
      };
      const denyRaceRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections/consent`, {
          method: 'POST', headers: denyRacePass.owner,
          body: JSON.stringify({ connection_id: dStart.connection_id, action: 'deny' }),
        }),
        { ...denyRacePass.env, MERCHANT_DB: dRaceDb },
      );
      assert.equal(bootstrappedBeforeDeny, true);
      assert.deepEqual([denyRaceRes.status, await denyRaceRes.json()], [200, { approved: false }]);
      assert.equal(denyRacePass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(dStart.connection_id).status, 'denied');
    } finally { denyRacePass.close(); }

    // R15-4: Organization ownership transfer to another active user after preflight is rejected during redemption.
    const xferBody = connectBody(COMMERCE);
    const xferStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(xferBody.request) })).json();
    pass.remember(xferStart, xferBody.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: xferStart.connection_id, action: 'approve' }),
    })).status, 200);
    const keyBeforeXfer = pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash;
    const baseDb = pass.env.MERCHANT_DB;
    let transferredBeforeRedeem = false;
    const xferDb = {
      prepare(sql) {
        if (!transferredBeforeRedeem && sql.includes("SET status = 'redeemed'")) {
          transferredBeforeRedeem = true;
          pass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('replacement-owner-u', 'Other', 'other@example.test', nowSec, nowSec);
          pass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('replacement-owner-u', 'person-other-owner', nowSec, nowSec);
          pass.sqlite.prepare("UPDATE dinkuskit_membership SET role = 'member' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
          pass.sqlite.prepare(`INSERT INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
            VALUES (?, 'replacement-owner-u', 'owner', 'active', '[]', ?, ?)`).run(ownerRow.organization_id, nowSec, nowSec);
          pass.sqlite.prepare("UPDATE dinkuskit_organization SET owner_user_id = 'replacement-owner-u' WHERE organization_id = ?").run(ownerRow.organization_id);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const xferRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: xferStart.connection_id, code_verifier: xferBody.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: xferDb },
    );
    assert.equal(transferredBeforeRedeem, true);
    assert.deepEqual([xferRes.status, await xferRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(xferStart.connection_id).status, 'approved');
    assert.equal(pass.sqlite.prepare("SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).key_hash, keyBeforeXfer);
    // Restore original owner for R15-5.
    pass.sqlite.prepare("DELETE FROM dinkuskit_membership WHERE organization_id = ? AND user_id = 'replacement-owner-u'").run(ownerRow.organization_id);
    pass.sqlite.prepare("UPDATE dinkuskit_membership SET role = 'owner' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
    pass.sqlite.prepare('UPDATE dinkuskit_organization SET owner_user_id = ? WHERE organization_id = ?').run(ownerRow.owner_user_id, ownerRow.organization_id);

    // R15-5: Dropping dinkuskit_pass_service_owner after preflight returns clean 403 owner_unavailable (not unhandled error)
    // on both saveCommerceSettings and redeemStoreConnection.
    const restoreMarker = () => {
      pass.sqlite.exec('CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)');
      pass.sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    };
    let droppedForSave = false;
    const dropSaveDb = {
      prepare(sql) {
        if (!droppedForSave && sql.includes('INSERT INTO dinkuskit_commerce_settings')) {
          droppedForSave = true;
          pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const dropSaveRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
      }),
      { ...pass.env, MERCHANT_DB: dropSaveDb },
    );
    assert.equal(droppedForSave, true);
    assert.deepEqual([dropSaveRes.status, await dropSaveRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreMarker();

    let droppedForRedeem = false;
    const dropRedeemDb = {
      prepare(sql) {
        if (!droppedForRedeem && sql.includes("SET status = 'redeemed'")) {
          droppedForRedeem = true;
          pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const dropRedeemRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: xferStart.connection_id, code_verifier: xferBody.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: dropRedeemDb },
    );
    assert.equal(droppedForRedeem, true);
    assert.deepEqual([dropRedeemRes.status, await dropRedeemRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreMarker();
  } finally { pass.close(); }
});

test('security regression R16-1..R16-4: premature v16 ledger row cannot skip v6 FK check, post-preflight owner transfer blocked on cancel/pass/payments, missing v15 column repaired despite v16 table, and dropped marker on owned Deny returns owner_unavailable', async () => {
  const { applyPendingMerchantMigrations, MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');

  // R16-1: Physical v5 with orphaned FK row + premature v16 ledger row (no v6 row) fails FK check on BOTH 1st and 2nd calls.
  const premFkSqlite = new Database(':memory:');
  try {
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 5)) premFkSqlite.exec(migration.sql);
    premFkSqlite.prepare("INSERT OR IGNORE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (16, '0016_plugin_disconnect.sql', 1)").run();
    premFkSqlite.pragma('foreign_keys = OFF');
    premFkSqlite.prepare(`INSERT INTO dinkuskit_membership
      (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('ghost-org', 'ghost-user', 'owner', 'active', '[]', 1, 1)`).run();
    premFkSqlite.pragma('foreign_keys = ON');
    await assert.rejects(() => applyPendingMerchantMigrations(wrapDb(premFkSqlite)), /merchant_migration_foreign_key_check_failed/);
    await assert.rejects(() => applyPendingMerchantMigrations(wrapDb(premFkSqlite)), /merchant_migration_foreign_key_check_failed/);
    assert.equal(premFkSqlite.prepare("SELECT COUNT(*) AS c FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get().c, 0);
  } finally { premFkSqlite.close(); }

  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(commerce.exchanged.status, 200);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();
    const nowSec = Math.floor(Date.now() / 1000);
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
    })).status, 200);
    const settingsPass = (await (await pass.call('/api/store-passes', {
      method: 'POST',
      headers: { authorization: `Bearer ${commerce.token.store_key}` },
      body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
    })).json()).access_token;

    // R16-3: Missing v15 shipping_free_over_minor column while v16 dinkuskit_plugin_disconnect table & v16 ledger exist
    // -> migrator detects gap at v14, runs missing migration 15 cleanly without crashing on existing v16 table.
    const gapV15Sqlite = new Database(':memory:');
    gapV15Sqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
    gapV15Sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
    for (const migration of MERCHANT_MIGRATIONS.filter(m => m.version <= 14 || m.version === 16)) gapV15Sqlite.exec(migration.sql);
    for (const migration of MERCHANT_MIGRATIONS) {
      gapV15Sqlite.prepare('INSERT OR IGNORE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(migration.version, migration.name, nowSec);
    }
    const gapV15Pass = await boot(gapV15Sqlite);
    try {
      const gapStart = await gapV15Pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
      assert.equal(gapStart.status, 200);
      const cols = gapV15Sqlite.prepare('PRAGMA table_info("dinkuskit_commerce_settings")').all().map(c => c.name);
      assert.ok(cols.includes('shipping_free_over_minor'), 'missing v15 shipping_free_over_minor column must be repaired even when v16 table already exists');
    } finally { gapV15Pass.close(); }

    // R16-2: Post-preflight owner transfer blocks key cancel, pass issuance, and Payments status authorization.
    pass.sqlite.prepare('INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)').run('r16-other-u', 'Other', 'r16-other@example.test', nowSec, nowSec);
    pass.sqlite.prepare('INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES (?, ?, 0, ?, ?)').run('r16-other-u', 'r16-other-p', nowSec, nowSec);
    const transferOwner = () => {
      pass.sqlite.prepare("UPDATE dinkuskit_membership SET role = 'member' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
      pass.sqlite.prepare(`INSERT OR REPLACE INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, 'r16-other-u', 'owner', 'active', '[]', ?, ?)`).run(ownerRow.organization_id, nowSec, nowSec);
      pass.sqlite.prepare("UPDATE dinkuskit_organization SET owner_user_id = 'r16-other-u' WHERE organization_id = ?").run(ownerRow.organization_id);
    };
    const restoreOwner = () => {
      pass.sqlite.prepare("DELETE FROM dinkuskit_membership WHERE organization_id = ? AND user_id = 'r16-other-u'").run(ownerRow.organization_id);
      pass.sqlite.prepare("UPDATE dinkuskit_membership SET role = 'owner' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
      pass.sqlite.prepare('UPDATE dinkuskit_organization SET owner_user_id = ? WHERE organization_id = ?').run(ownerRow.owner_user_id, ownerRow.organization_id);
    };
    const baseDb = pass.env.MERCHANT_DB;

    // 2a) cancelPluginKey
    let xferCancel = false;
    const cancelRaceDb = {
      prepare(sql) {
        if (!xferCancel && sql.includes('DELETE FROM dinkuskit_plugin_key')) { xferCancel = true; transferOwner(); }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const cancelRes = await handlePassService(
      new Request(`${ISSUER}/api/store-keys/cancel`, {
        method: 'POST', headers: { authorization: `Bearer ${commerce.token.store_key}` },
        body: JSON.stringify({ site_id: siteId }),
      }),
      { ...pass.env, MERCHANT_DB: cancelRaceDb },
    );
    assert.equal(xferCancel, true);
    assert.deepEqual([cancelRes.status, await cancelRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = 'commerce'").get(siteId).c, 1);
    restoreOwner();

    // 2b) issueStorePass
    let xferPass = false;
    const passRaceDb = {
      prepare(sql) {
        if (!xferPass && sql.includes('UPDATE dinkuskit_plugin_key SET')) { xferPass = true; transferOwner(); }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const passRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-passes`, {
        method: 'POST', headers: { authorization: `Bearer ${commerce.token.store_key}` },
        body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
      }),
      { ...pass.env, MERCHANT_DB: passRaceDb },
    );
    assert.equal(xferPass, true);
    assert.deepEqual([passRaceRes.status, await passRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreOwner();

    // 2c) readPaymentsBinding (/v1/status)
    let xferPay = false;
    let xferStatusCalls = 0;
    const payRaceDb = {
      prepare(sql) {
        if (!xferPay && sql.includes('FROM dinkuskit_service_grant g JOIN dinkuskit_store_identity i')) { xferPay = true; transferOwner(); }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const payRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${settingsPass}` } }),
      { ...pass.env, MERCHANT_DB: payRaceDb },
      { fetchStatus: async () => { xferStatusCalls += 1; return { status: 200, body: {} }; } },
    );
    assert.equal(xferPay, true);
    assert.deepEqual([payRaceRes.status, await payRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(xferStatusCalls, 0);
    restoreOwner();

    // R16-4: Dropping dinkuskit_pass_service_owner after preflight on Deny with an established owner
    // returns 403 owner_unavailable (not 403 not_owner).
    const denyStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) })).json();
    let droppedForOwnedDeny = false;
    const dropOwnedDenyDb = {
      prepare(sql) {
        if (!droppedForOwnedDeny && sql.includes("SET status = 'denied'")) {
          droppedForOwnedDeny = true;
          pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const dropOwnedDenyRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ connection_id: denyStart.connection_id, action: 'deny' }),
      }),
      { ...pass.env, MERCHANT_DB: dropOwnedDenyDb },
    );
    assert.equal(droppedForOwnedDeny, true);
    assert.deepEqual([dropOwnedDenyRes.status, await dropOwnedDenyRes.json()], [403, { error: 'owner_unavailable' }]);
  } finally { pass.close(); }
});

test('security regression R17-1..R17-5: premature v6 ledger clearing, complete milestone checks, Connect owner binding, pending cap & covering index, and atomic Deny diagnostics', async () => {
  const { applyPendingMerchantMigrations, MERCHANT_MIGRATIONS } = await import('../src/account/migrate.ts');
  const {
    MAX_SELF_HOSTED_PENDING_CONNECTIONS, MAX_SELF_HOSTED_PENDING_PER_INSTALLATION,
    MAX_SELF_HOSTED_PENDING_UNREGISTERED, NO_FOREIGN_PENDING_SQL,
  } = await import('../src/account/store.ts');
  const nowSec = Math.floor(Date.now() / 1000);

  // R17-1: Physical v5 with BOTH premature v6 and v16 ledger rows + orphaned FK clears v6 from ledger
  // inside the v6 DDL batch so both the first call AND retry fail foreign_key_check without running v7..16.
  const v5Premature = new Database(':memory:');
  try {
    for (const m of MERCHANT_MIGRATIONS.filter(m => m.version <= 5)) v5Premature.exec(m.sql);
    v5Premature.exec('PRAGMA foreign_keys = OFF');
    v5Premature.prepare(`INSERT INTO dinkuskit_organization (organization_id, name, status, owner_user_id, authority_subject, admission_status, created_by_user_id, created_at, updated_at)
      VALUES ('r17-org', 'Org', 'active', 'missing-user', 'r17-sub', 'admitted', 'missing-user', ?, ?)`).run(nowSec, nowSec);
    v5Premature.prepare(`INSERT INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('r17-org', 'missing-user', 'owner', 'active', '[]', ?, ?)`).run(nowSec, nowSec);
    v5Premature.prepare(`INSERT OR REPLACE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (6, '0006_organization_approvals.sql', ?), (16, '0016_plugin_disconnect.sql', ?)`).run(nowSec, nowSec);
    v5Premature.exec('PRAGMA foreign_keys = ON');
    const v5Db = wrapDb(v5Premature);
    await assert.rejects(() => applyPendingMerchantMigrations(v5Db), /merchant_migration_foreign_key_check_failed/);
    assert.equal(
      v5Premature.prepare('SELECT version FROM dinkuskit_schema_migrations WHERE version = 6').get(),
      undefined,
      'premature v6 ledger row must be cleared inside the v6 DDL batch before foreign_key_check runs',
    );
    await assert.rejects(() => applyPendingMerchantMigrations(v5Db), /merchant_migration_foreign_key_check_failed/);
    assert.equal(
      v5Premature.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_store_identity'").get(),
      undefined,
      'v7+ migrations must never run over orphaned v6 data on retry',
    );
  } finally { v5Premature.close(); }

  // R17-2: Restored v16 DB missing dinkuskit_store_identity does NOT report settled v16,
  // repairs migration 7 cleanly without crashing on existing protocol_version/dinkuskit_service_grant,
  // and lets Connect succeed immediately. Also rejects orphaned child rows across retries.
  const missingIdSqlite = new Database(':memory:');
  try {
    const seeded = await boot(missingIdSqlite);
    const seedStart = await seeded.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(seedStart.status, 200);
    // Drop dinkuskit_store_identity on a restored DB while keeping all 16 ledger rows and dinkuskit_service_grant.
    missingIdSqlite.exec('PRAGMA foreign_keys = OFF; DROP TABLE dinkuskit_store_identity; PRAGMA foreign_keys = ON;');
    assert.equal(
      missingIdSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_store_identity'").get(),
      undefined,
    );
    // R18-1 (R17-2 warm binding): Warm cached Worker ALSO detects missing dinkuskit_store_identity,
    // evicts its cache, repairs migration 7 cleanly, and lets Connect succeed immediately!
    const warmAfterRepair = await seeded.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(warmAfterRepair.status, 200);
    assert.ok(
      missingIdSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_store_identity'").get(),
      'warm binding must detect missing dinkuskit_store_identity and restore it via migration 7 gap repair',
    );
    // Drop again and verify a cold Worker also detects and repairs it cleanly.
    missingIdSqlite.exec('PRAGMA foreign_keys = OFF; DROP TABLE dinkuskit_store_identity; PRAGMA foreign_keys = ON;');
    const cold = await boot(missingIdSqlite);
    const afterRepair = await cold.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(afterRepair.status, 200);
    assert.ok(
      missingIdSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_store_identity'").get(),
      'dinkuskit_store_identity must be restored by migration 7 gap repair',
    );

    // If dinkuskit_service_grant held an orphaned row when dinkuskit_store_identity was missing,
    // pre-migration FK check rejects IMMEDIATELY, and even if dinkuskit_store_identity is recreated
    // with ledger {1..6, 8..17} (size 16, missing v7), retry STILL rejects with FK failure (R18-2)!
    missingIdSqlite.exec("PRAGMA foreign_keys = OFF; INSERT INTO dinkuskit_service_grant (site_id, service, revoked, granted_at) VALUES ('orphan-site', 'payments', 0, 1); DROP TABLE dinkuskit_store_identity; PRAGMA foreign_keys = ON;");
    const orphanDb = wrapDb(missingIdSqlite);
    await assert.rejects(() => applyPendingMerchantMigrations(orphanDb), /merchant_migration_foreign_key_check_failed/);
    missingIdSqlite.exec(`PRAGMA foreign_keys = OFF;
      CREATE TABLE dinkuskit_store_identity (site_id TEXT NOT NULL PRIMARY KEY, site_origin TEXT NOT NULL UNIQUE, account_subject TEXT NOT NULL, created_at INTEGER NOT NULL);
      DELETE FROM dinkuskit_schema_migrations WHERE version = 7;
      PRAGMA foreign_keys = ON;`);
    missingIdSqlite.prepare(`INSERT OR REPLACE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (17, '0017_extra.sql', ?)`).run(nowSec);
    assert.equal(missingIdSqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_schema_migrations').get().c, 16);
    await assert.rejects(() => applyPendingMerchantMigrations(orphanDb), /merchant_migration_foreign_key_check_failed/);
  } finally { missingIdSqlite.close(); }

  // R17-3, R17-4, R17-5 on an established self-hosted pass service:
  const pass = await boot();
  try {
    const connectPlugin = async (install) => {
      const body = connectBody(install);
      const started = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(body.request) })).json();
      pass.remember(started, body.request);
      assert.equal((await pass.call('/api/store-connections/consent', {
        method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: started.connection_id, action: 'approve' }),
      })).status, 200);
      const tokRes = await pass.call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: started.connection_id, code_verifier: body.verifier }),
      });
      return { started, body, exchanged: tokRes, token: await tokRes.json() };
    };
    const commerce = await connectPlugin(COMMERCE);
    const ownerRow = pass.sqlite.prepare('SELECT organization_id, owner_user_id, authority_subject FROM dinkuskit_organization').get();

    // R17-4a: Covering index dinkuskit_store_connection_status_org_idx exists and is used by NO_FOREIGN_PENDING_SQL.
    const idxRow = pass.sqlite.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'dinkuskit_store_connection_status_org_idx'").get();
    assert.ok(idxRow, 'self-hosted migrations must create dinkuskit_store_connection_status_org_idx');
    const plan = pass.sqlite.prepare(`EXPLAIN QUERY PLAN SELECT 1 WHERE ${NO_FOREIGN_PENDING_SQL}`).all(ownerRow.organization_id);
    assert.equal(
      plan.some(step => String(step.detail).includes('COVERING INDEX dinkuskit_store_connection_status_org_idx')),
      true,
      `NO_FOREIGN_PENDING_SQL must use COVERING INDEX dinkuskit_store_connection_status_org_idx, got: ${JSON.stringify(plan)}`,
    );

    // R17-4b: Pre-upgrade already-settled v16 self-hosted DB missing the index creates it on cold start.
    pass.sqlite.exec('DROP INDEX dinkuskit_store_connection_status_org_idx');
    const coldUpgrade = await boot(pass.sqlite);
    const upgradeLookup = await coldUpgrade.call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: COMMERCE.client_id, service: 'commerce',
        site_origin: STORE, callback_uri: SELF_HOSTED_COMMERCE_CALLBACK,
      }),
    });
    assert.equal(upgradeLookup.status, 200);
    assert.ok(
      pass.sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'dinkuskit_store_connection_status_org_idx'").get(),
      'cold start on pre-upgrade self-hosted v16 DB must backfill dinkuskit_store_connection_status_org_idx',
    );

    // R17-3: Post-preflight org ownership transfer to a replacement active owner right before
    // insertStoreConnection fails closed with 403 owner_unavailable and inserts 0 rows.
    pass.sqlite.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('r17-new-owner', 'New', 'r17-new@example.test', 1, ?, ?)`).run(nowSec, nowSec);
    pass.sqlite.prepare(`INSERT INTO dinkuskit_account (user_id, subject, disabled, created_at, updated_at) VALUES ('r17-new-owner', 'r17-new-person', 0, ?, ?)`).run(nowSec, nowSec);
    const transferOwner = () => {
      pass.sqlite.prepare('UPDATE dinkuskit_organization SET owner_user_id = ? WHERE organization_id = ?').run('r17-new-owner', ownerRow.organization_id);
      pass.sqlite.prepare("UPDATE dinkuskit_membership SET status = 'suspended' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
      pass.sqlite.prepare(`INSERT OR REPLACE INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
        VALUES (?, 'r17-new-owner', 'owner', 'active', '[]', ?, ?)`).run(ownerRow.organization_id, nowSec, nowSec);
      pass.sqlite.prepare(`INSERT OR REPLACE INTO dinkuskit_user_selection (user_id, organization_id, updated_at) VALUES ('r17-new-owner', ?, ?)`).run(ownerRow.organization_id, nowSec);
    };
    const restoreOwner = () => {
      pass.sqlite.prepare('DELETE FROM dinkuskit_user_selection WHERE user_id = ?').run('r17-new-owner');
      pass.sqlite.prepare('DELETE FROM dinkuskit_membership WHERE organization_id = ? AND user_id = ?').run(ownerRow.organization_id, 'r17-new-owner');
      pass.sqlite.prepare('UPDATE dinkuskit_organization SET owner_user_id = ? WHERE organization_id = ?').run(ownerRow.owner_user_id, ownerRow.organization_id);
      pass.sqlite.prepare("UPDATE dinkuskit_membership SET status = 'active' WHERE organization_id = ? AND user_id = ?").run(ownerRow.organization_id, ownerRow.owner_user_id);
    };
    const baseDb = pass.env.MERCHANT_DB;
    const beforePendingCount = pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_store_connection WHERE status = 'pending'").get().c;
    let xferConnect = false;
    const connectRaceDb = {
      prepare(sql) {
        if (!xferConnect && sql.includes('INSERT INTO dinkuskit_store_connection')) {
          xferConnect = true;
          transferOwner();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const xferConnectRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections`, { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) }),
      { ...pass.env, MERCHANT_DB: connectRaceDb },
    );
    assert.equal(xferConnect, true);
    assert.deepEqual([xferConnectRes.status, await xferConnectRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_store_connection WHERE status = 'pending'").get().c, beforePendingCount);
    restoreOwner();

    // R17-5a / R18-7: Owned Deny when dinkuskit_pass_service_owner is dropped right before the Deny
    // UPDATE batch specifically AND a concurrent cold Worker immediately backfills it before
    // consentStoreConnection resumes STILL returns 403 owner_unavailable (never 403 not_owner)!
    const denyBackfillStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) })).json();
    let droppedAndBackfilled = false;
    let denyThrewMissingMarker = false;
    let backfilledMarker = false;
    const backfillRaceDb = {
      prepare(sql) {
        return Object.assign(baseDb.prepare(sql), { _sql: sql });
      },
      async batch(queries) {
        if (!droppedAndBackfilled && queries.some(q => typeof q._sql === 'string' && q._sql.includes("SET status = 'denied'"))) {
          droppedAndBackfilled = true;
          pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
          try {
            return await baseDb.batch(queries);
          } catch (error) {
            denyThrewMissingMarker = true;
            // Simulate a concurrent cold Worker backfilling the marker immediately after the missing-table error!
            pass.sqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
            pass.sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
            backfilledMarker = true;
            throw error;
          }
        }
        return baseDb.batch(queries);
      },
    };
    const backfillRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ connection_id: denyBackfillStart.connection_id, action: 'deny' }),
      }),
      { ...pass.env, MERCHANT_DB: backfillRaceDb },
    );
    assert.equal(droppedAndBackfilled, true);
    assert.equal(denyThrewMissingMarker, true);
    assert.equal(backfilledMarker, true);
    assert.deepEqual([backfillRaceRes.status, await backfillRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    assert.equal(
      pass.sqlite.prepare('SELECT status FROM dinkuskit_store_connection WHERE connection_id = ?').get(denyBackfillStart.connection_id).status,
      'pending',
    );

    // R18-3 / R21-6: Owned Deny when a pending connection expires right after consentStoreConnection's precheck
    // AND another Connect prunes the expired row before the Deny batch runs returns 400 expired_token (not 400 not_pending).
    // Uses production's 100% UNMODIFIED queries & expectedExpiresAt bindings (zero SQL rebuilding, zero wall-clock race!).
    const prunedDenyStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) })).json();
    let prunedBeforeDeny = false;
    let clockArmed = false;
    let clockTicks = 0;
    const realDateNow = Date.now;
    const prunedDenyDb = {
      prepare(sql) {
        const inner = baseDb.prepare(sql);
        if (!clockArmed && sql.includes('FROM dinkuskit_organization o JOIN dinkuskit_membership m')) {
          return {
            bind(...args) {
              const bound = inner.bind(...args);
              return {
                ...bound,
                async first() {
                  const res = await bound.first();
                  // Arm deterministic 2-tick clock right after authorizeOrganization returns:
                  // tick 1 (consentStoreConnection precheck) returns realNow -> enters denyOwnedStoreConnection;
                  // tick 2 (denyOwnedStoreConnection's own Date.now()) returns expires_at + 1000!
                  clockArmed = true;
                  return res;
                },
              };
            },
          };
        }
        return Object.assign(inner, { _sql: sql });
      },
      async batch(queries) {
        if (!prunedBeforeDeny && queries.some(q => typeof q._sql === 'string' && q._sql.includes("SET status = 'denied'"))) {
          prunedBeforeDeny = true;
          const savedNow = Date.now;
          Date.now = realDateNow;
          try {
            pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = ?')
              .run(realDateNow() - 1000, prunedDenyStart.connection_id);
            const otherRes = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
            assert.equal(otherRes.status, 200);
            assert.equal(
              pass.sqlite.prepare('SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ?').get(prunedDenyStart.connection_id),
              undefined,
              'expired connection must be pruned by the concurrent Connect before Deny runs',
            );
          } finally {
            Date.now = savedNow;
          }
          // Execute production's 100% UNMODIFIED Deny batch (including production's own bound expectedExpiresAt & nowMs).
          return baseDb.batch(queries);
        }
        return baseDb.batch(queries);
      },
    };
    let prunedDenyRes;
    try {
      Date.now = () => {
        if (!clockArmed) return realDateNow();
        clockTicks += 1;
        return clockTicks === 1 ? realDateNow() : prunedDenyStart.expires_at + 1000;
      };
      prunedDenyRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections/consent`, {
          method: 'POST', headers: pass.owner,
          body: JSON.stringify({ connection_id: prunedDenyStart.connection_id, action: 'deny' }),
        }),
        { ...pass.env, MERCHANT_DB: prunedDenyDb },
      );
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(clockArmed, true);
    assert.equal(clockTicks >= 2, true);
    assert.equal(prunedBeforeDeny, true);
    assert.deepEqual([prunedDenyRes.status, await prunedDenyRes.json()], [400, { error: 'expired_token' }]);

    // R19-7 / R20-6: Owned Deny when the connection expires and is pruned BETWEEN pass-service.ts's initial
    // loadStoreConnection and consentStoreConnection still returns 400 expired_token (NOT 404 unknown_connection),
    // tested deterministically with zero wall-clock race!
    const preBatchPruneStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) })).json();
    let prunedBeforeConsent = false;
    const preBatchPruneDb = {
      prepare(sql) {
        const inner = baseDb.prepare(sql);
        if (!prunedBeforeConsent && sql.includes('FROM dinkuskit_organization o JOIN dinkuskit_membership m')) {
          return {
            bind(...args) {
              const bound = inner.bind(...args);
              return {
                ...bound,
                async first() {
                  if (!prunedBeforeConsent) {
                    prunedBeforeConsent = true;
                    pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = ?')
                      .run(realDateNow() - 1000, preBatchPruneStart.connection_id);
                    const otherRes = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
                    assert.equal(otherRes.status, 200);
                    assert.equal(
                      pass.sqlite.prepare('SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ?').get(preBatchPruneStart.connection_id),
                      undefined,
                    );
                    Date.now = () => preBatchPruneStart.expires_at + 1000;
                  }
                  return bound.first();
                },
              };
            },
          };
        }
        return inner;
      },
      batch: queries => baseDb.batch(queries),
    };
    let preBatchPruneRes;
    try {
      preBatchPruneRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections/consent`, {
          method: 'POST', headers: pass.owner,
          body: JSON.stringify({ connection_id: preBatchPruneStart.connection_id, action: 'deny' }),
        }),
        { ...pass.env, MERCHANT_DB: preBatchPruneDb },
      );
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(prunedBeforeConsent, true);
    assert.deepEqual([preBatchPruneRes.status, await preBatchPruneRes.json()], [400, { error: 'expired_token' }]);

    // R17-5b: Owned Deny when connection expires while Deny update is queued returns 400 expired_token (not 403 not_owner).
    let expiredForDeny = false;
    const expireDenyDb = {
      prepare(sql) {
        if (!expiredForDeny && sql.includes("SET status = 'denied'")) {
          expiredForDeny = true;
          pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = ?')
            .run(Date.now() - 1000, denyBackfillStart.connection_id);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const expireDenyRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ connection_id: denyBackfillStart.connection_id, action: 'deny' }),
      }),
      { ...pass.env, MERCHANT_DB: expireDenyDb },
    );
    assert.equal(expiredForDeny, true);
    assert.deepEqual([expireDenyRes.status, await expireDenyRes.json()], [400, { error: 'expired_token' }]);

    // R17-5c: Owned Deny when a concurrent Approve transitions connection out of pending returns 400 not_pending (not 403 not_owner).
    const concurrentStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) })).json();
    let approvedBeforeDeny = false;
    const approveBeforeDenyDb = {
      prepare(sql) {
        if (!approvedBeforeDeny && sql.includes("SET status = 'denied'")) {
          approvedBeforeDeny = true;
          pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET status = 'approved', account_subject = ?, consented_at = ? WHERE connection_id = ?")
            .run(ownerRow.authority_subject, nowSec, concurrentStart.connection_id);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const concurrentDenyRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ connection_id: concurrentStart.connection_id, action: 'deny' }),
      }),
      { ...pass.env, MERCHANT_DB: approveBeforeDenyDb },
    );
    assert.equal(approvedBeforeDeny, true);
    assert.deepEqual([concurrentDenyRes.status, await concurrentDenyRes.json()], [400, { error: 'not_pending' }]);

    // R18-5: Missing owner table with immediate concurrent backfill preserves 403 owner_unavailable
    // on BOTH POST /api/commerce-settings (saveOwnedCommerceSettings) and GET /api/commerce-settings (serveCommerceSettings)!
    const payments = await connectPlugin(PAYMENTS);
    assert.equal(payments.exchanged.status, 200);
    const siteId = commerce.started.site_id;
    assert.equal((await pass.call('/api/commerce-settings', {
      method: 'POST', headers: pass.owner,
      body: JSON.stringify({ site_id: siteId, shipping_mode: 'free', payments_mode: 'test' }),
    })).status, 200);
    const settingsPass = (await (await pass.call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.token.store_key}` },
      body: JSON.stringify({ audience: 'dinkuskit', scope: 'commerce:settings', site_id: siteId }),
    })).json()).access_token;

    // 5a) POST /api/commerce-settings with missing marker + immediate backfill -> 403 owner_unavailable (not 403 forbidden)
    let saveDropFired = false, saveThrewMissing = false, saveBackfilled = false;
    const saveBackfillDb = {
      prepare(sql) { return Object.assign(baseDb.prepare(sql), { _sql: sql }); },
      async batch(queries) {
        if (!saveDropFired && queries.some(q => typeof q._sql === 'string' && q._sql.includes('INSERT INTO dinkuskit_commerce_settings'))) {
          saveDropFired = true;
          pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
          try {
            return await baseDb.batch(queries);
          } catch (error) {
            saveThrewMissing = true;
            pass.sqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
            pass.sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
            saveBackfilled = true;
            throw error;
          }
        }
        return baseDb.batch(queries);
      },
    };
    const saveBackfillRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'flat', shipping_amount: '5.00', payments_mode: 'test' }),
      }),
      { ...pass.env, MERCHANT_DB: saveBackfillDb },
    );
    assert.equal(saveDropFired, true);
    assert.equal(saveThrewMissing, true);
    assert.equal(saveBackfilled, true);
    assert.deepEqual([saveBackfillRes.status, await saveBackfillRes.json()], [403, { error: 'owner_unavailable' }]);

    // 5b) GET /api/commerce-settings with missing marker + immediate backfill -> 403 owner_unavailable (not 401 invalid_pass)
    let snapDropFired = false, snapThrewMissing = false, snapBackfilled = false;
    const snapBackfillDb = {
      prepare(sql) {
        const inner = baseDb.prepare(sql);
        if (!snapDropFired && sql.includes('AS payments_granted_at') && sql.includes('LEFT JOIN dinkuskit_commerce_settings')) {
          return {
            bind(...args) {
              const bound = inner.bind(...args);
              return {
                ...bound,
                async first() {
                  if (!snapDropFired) {
                    snapDropFired = true;
                    pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
                    try {
                      return await bound.first();
                    } catch (error) {
                      snapThrewMissing = true;
                      pass.sqlite.exec(`CREATE TABLE dinkuskit_pass_service_owner (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), organization_id TEXT NOT NULL)`);
                      pass.sqlite.prepare('INSERT INTO dinkuskit_pass_service_owner (singleton, organization_id) VALUES (1, ?)').run(ownerRow.organization_id);
                      snapBackfilled = true;
                      throw error;
                    }
                  }
                  return bound.first();
                },
              };
            },
          };
        }
        return inner;
      },
      batch: queries => baseDb.batch(queries),
    };
    const snapBackfillRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, { headers: { authorization: `Bearer ${settingsPass}` } }),
      { ...pass.env, MERCHANT_DB: snapBackfillDb },
    );
    assert.equal(snapDropFired, true);
    assert.equal(snapThrewMissing, true);
    assert.equal(snapBackfilled, true);
    assert.deepEqual([snapBackfillRes.status, await snapBackfillRes.json()], [403, { error: 'owner_unavailable' }]);

    // R18-6a / R19-1: Post-preflight same-org owner transfer right before joinableStore on BOTH
    // /lookup AND /finish returns 403 owner_unavailable (not 200 finish_setup:false or 409 owner_approval_required).
    let xferLookup = false;
    const lookupRaceDb = {
      prepare(sql) {
        if (!xferLookup && sql.includes('FROM dinkuskit_store_identity i') && sql.includes('dinkuskit_plugin_key')) {
          xferLookup = true;
          transferOwner();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const lookupRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/lookup`, {
        method: 'POST',
        body: JSON.stringify({
          protocol_version: 2, client_id: SHIP.client_id, service: 'ship',
          site_origin: STORE, callback_uri: STORE + SHIP.callback,
        }),
      }),
      { ...pass.env, MERCHANT_DB: lookupRaceDb },
    );
    assert.equal(xferLookup, true);
    assert.deepEqual([lookupRaceRes.status, await lookupRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreOwner();

    const finishXferBody = connectBody(SHIP);
    const finishXferStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(finishXferBody.request) })).json();
    let xferFinish = false;
    const finishRaceDb = {
      prepare(sql) {
        if (!xferFinish && sql.includes('FROM dinkuskit_store_identity i') && sql.includes('dinkuskit_plugin_key')) {
          xferFinish = true;
          transferOwner();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const finishRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/finish`, {
        method: 'POST',
        body: JSON.stringify({
          client_id: SHIP.client_id, connection_id: finishXferStart.connection_id, code_verifier: finishXferBody.verifier,
        }),
      }),
      { ...pass.env, MERCHANT_DB: finishRaceDb },
    );
    assert.equal(xferFinish, true);
    assert.deepEqual([finishRaceRes.status, await finishRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreOwner();

    // R18-6b: Post-preflight same-org owner transfer right before approveConnectionAndBind returns 403 owner_unavailable (not 409 approval_failed).
    const approveXferBody = connectBody(SHIP);
    const approveXferStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(approveXferBody.request) })).json();
    pass.remember(approveXferStart, approveXferBody.request);
    let xferApprove = false;
    const approveRaceDb = {
      prepare(sql) {
        if (!xferApprove && sql.includes('SET status = ?, account_subject = ?, organization_id = ?, consented_at =')) {
          xferApprove = true;
          transferOwner();
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const approveRaceRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/consent`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ connection_id: approveXferStart.connection_id, action: 'approve' }),
      }),
      { ...pass.env, MERCHANT_DB: approveRaceDb },
      {
        proofFetch: async () => ({
          ok: true, transport: 'simulation',
          receipt: {
            version: 2, connection_id: approveXferStart.connection_id, challenge: approveXferStart.challenge,
            client_id: SHIP.client_id, service: 'ship', site_id: approveXferStart.site_id, site_origin: STORE,
            callback_uri: STORE + SHIP.callback, code_challenge: approveXferBody.request.code_challenge, expires_at: approveXferStart.expires_at,
          },
        }),
      },
    );
    assert.equal(xferApprove, true);
    assert.deepEqual([approveRaceRes.status, await approveRaceRes.json()], [403, { error: 'owner_unavailable' }]);
    restoreOwner();

    // R17-4c / R18-4 / R21-1: Retired Inventory wildcard is disabled on self-hosted pass service (400),
    // live pending rows are NEVER evicted before expiry (preserving valid merchant /token polls as authorization_pending),
    // per-plugin cap (16) isolates Commerce/Payments/Ship from starving each other, global cap (64) bounds D1 storage,
    // and expired rows are pruned atomically on the next Connect start.
    const INVENTORY = { client_id: 'dinkus-inventory-emdash', service: 'inventory', callback: '/_emdash/admin/plugins/dinkus-inventory/inventory' };
    const connectBodyFor = (install, origin) => {
      const b = connectBody(install);
      return { ...b, request: { ...b.request, site_origin: origin, callback_uri: origin + install.callback } };
    };
    const retiredInventoryRes = await pass.call('/api/store-connections', {
      method: 'POST', body: JSON.stringify(connectBodyFor(INVENTORY, 'https://spam-0.example.test').request),
    });
    assert.deepEqual([retiredInventoryRes.status, await retiredInventoryRes.json()], [400, { error: 'invalid_callback' }]);

    pass.sqlite.prepare("DELETE FROM dinkuskit_store_connection WHERE status = 'pending'").run();
    // 1) Merchant starts Connect for Commerce; even 15 subsequent starts NEVER evict the merchant's live pending row!
    const merchantBody = connectBody(COMMERCE);
    const merchantStartRes = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(merchantBody.request) });
    assert.equal(merchantStartRes.status, 200);
    const merchantStart = await merchantStartRes.json();
    for (let i = 1; i < MAX_SELF_HOSTED_PENDING_PER_INSTALLATION; i += 1) {
      const res = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
      assert.equal(res.status, 200);
    }
    const perPluginCapped = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(perPluginCapped.status, 429);
    assert.equal(perPluginCapped.headers.get('retry-after'), '60');
    assert.deepEqual(await perPluginCapped.json(), { error: 'too_many_pending_connections' });
    // Merchant's live pending row is STILL intact (never evicted -> /token poll returns authorization_pending, NOT invalid_grant)!
    const merchantPoll = await pass.call('/api/store-connections/token', {
      method: 'POST',
      body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: merchantStart.connection_id, code_verifier: merchantBody.verifier }),
    });
    assert.equal(merchantPoll.status, 400);
    assert.equal((await merchantPoll.json()).error, 'authorization_pending');
    // Payments and Ship each still have their own full 16-slot budget without being starved by Commerce!
    for (const install of [PAYMENTS, SHIP]) {
      const res = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(install).request) });
      assert.equal(res.status, 200, `${install.service} must not be starved by Commerce pending cap`);
    }
    // 2) Global cap (64) across registered stores rejects the 65th row with 429!
    const existingLive = pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_store_connection WHERE status = 'pending'").get().c;
    const needed = MAX_SELF_HOSTED_PENDING_CONNECTIONS - existingLive;
    for (let i = 0; i < needed; i += 1) {
      const extraOrigin = `https://reg-${i}.example.test`;
      pass.sqlite.prepare('INSERT INTO dinkuskit_store_identity (site_id, site_origin, account_subject, created_at) VALUES (?, ?, ?, ?)')
        .run(`reg-site-${i}`, extraOrigin, ownerRow.authority_subject, nowSec);
      pass.sqlite.prepare(`INSERT INTO dinkuskit_plugin_key (site_id, plugin, key_hash, created_by_user_id, created_at, window_start, window_count)
        VALUES (?, 'commerce', ?, ?, ?, 0, 0)`)
        .run(`reg-site-${i}`, sha256Hex(`reg-key-${i}`), ownerRow.owner_user_id, nowSec);
      const res = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBodyFor(PAYMENTS, extraOrigin).request) });
      assert.equal(res.status, 200);
    }
    const globalCapped = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(SHIP).request) });
    assert.equal(globalCapped.status, 429);
    assert.equal(globalCapped.headers.get('retry-after'), '60');
    assert.deepEqual(await globalCapped.json(), { error: 'too_many_pending_connections' });
    assert.equal(
      pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_store_connection WHERE status = 'pending'").get().c,
      MAX_SELF_HOSTED_PENDING_CONNECTIONS,
    );

    // Expire all 64 pending rows: the next Connect atomically prunes all 64 expired rows and succeeds (leaving 1 live row).
    pass.sqlite.prepare("UPDATE dinkuskit_store_connection SET expires_at = ? WHERE status = 'pending'").run(Date.now() - 1000);
    const afterPrune = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(afterPrune.status, 200);
    assert.equal(
      pass.sqlite.prepare("SELECT COUNT(*) AS c FROM dinkuskit_store_connection WHERE status = 'pending'").get().c,
      1,
      'expired same-org pending rows must be pruned atomically on the next Connect start',
    );
    assert.ok(commerce.token.store_key);

    // R19-6: Atomic read-back of shipping_revision inside saveOwnedCommerceSettings batch —
    // a concurrent save right after the batch commits cannot alter the first response's acknowledged revision!
    const beforeRev = pass.sqlite.prepare('SELECT shipping_revision FROM dinkuskit_commerce_settings WHERE site_id = ?').get(siteId).shipping_revision;
    let postBatchConcurrentRan = false;
    let postBatchSettingsReads = 0;
    const atomicRevDb = {
      prepare(sql) {
        if (postBatchConcurrentRan && sql.includes('FROM dinkuskit_commerce_settings')) postBatchSettingsReads += 1;
        return Object.assign(baseDb.prepare(sql), { _sql: sql });
      },
      async batch(queries) {
        const res = await baseDb.batch(queries);
        if (!postBatchConcurrentRan && queries.some(q => typeof q._sql === 'string' && q._sql.includes('INSERT INTO dinkuskit_commerce_settings'))) {
          postBatchConcurrentRan = true;
          // Simulate another save committing immediately after this batch's transaction finishes.
          pass.sqlite.prepare('UPDATE dinkuskit_commerce_settings SET shipping_minor = 999, shipping_revision = shipping_revision + 1 WHERE site_id = ?').run(siteId);
        }
        return res;
      },
    };
    const atomicRevRes = await handlePassService(
      new Request(`${ISSUER}/api/commerce-settings`, {
        method: 'POST', headers: pass.owner,
        body: JSON.stringify({ site_id: siteId, shipping_mode: 'flat', shipping_amount: '7.50', payments_mode: 'test' }),
      }),
      { ...pass.env, MERCHANT_DB: atomicRevDb },
    );
    assert.equal(postBatchConcurrentRan, true);
    assert.equal(postBatchSettingsReads, 0, 'saveOwnedCommerceSettings must read back shipping_revision inside the write batch');
    assert.deepEqual([atomicRevRes.status, await atomicRevRes.json()], [200, { saved: true, shipping_revision: beforeRev + 1 }]);

    // R19-5: Warm vs cold marker backfill parity — dropping only dinkuskit_pass_service_owner on a warm
    // eligible sole-org binding automatically backfills the marker and returns 200 (not stuck 403).
    pass.sqlite.exec('DROP TABLE dinkuskit_pass_service_owner');
    const warmBackfillLookup = await pass.call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: SHIP.client_id, service: 'ship',
        site_origin: STORE, callback_uri: STORE + SHIP.callback,
      }),
    });
    assert.deepEqual([warmBackfillLookup.status, await warmBackfillLookup.json()], [200, { finish_setup: true }]);
    assert.deepEqual(
      pass.sqlite.prepare('SELECT singleton, organization_id FROM dinkuskit_pass_service_owner').all(),
      [{ singleton: 1, organization_id: ownerRow.organization_id }],
    );

    // R19-4: Extra version 17 ledger row does NOT break readiness on subsequent probes after repair!
    pass.sqlite.prepare(`INSERT OR REPLACE INTO dinkuskit_schema_migrations (version, name, applied_at) VALUES (17, '0017_extra.sql', ?)`).run(nowSec);
    const warmV17Res = await pass.call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: SHIP.client_id, service: 'ship',
        site_origin: STORE, callback_uri: STORE + SHIP.callback,
      }),
    });
    assert.deepEqual([warmV17Res.status, await warmV17Res.json()], [200, { finish_setup: true }]);
    const coldV17 = await boot(pass.sqlite);
    const coldV17Res = await coldV17.call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: SHIP.client_id, service: 'ship',
        site_origin: STORE, callback_uri: STORE + SHIP.callback,
      }),
    });
    assert.deepEqual([coldV17Res.status, await coldV17Res.json()], [200, { finish_setup: true }]);

    // R20-3: Shipping-only HTML form save is UPDATE-only — if the settings row disappears between
    // loadCommerceSettings and saveOwnedCommerceSettings, it returns 400 and NEVER recreates the row with stale Live mode!
    pass.sqlite.prepare('UPDATE dinkuskit_commerce_settings SET live = 1 WHERE site_id = ?').run(siteId);
    let deletedBeforeShipUpdate = false;
    const shipDeleteRaceDb = {
      prepare(sql) {
        if (!deletedBeforeShipUpdate && sql.includes('UPDATE dinkuskit_commerce_settings')) {
          deletedBeforeShipUpdate = true;
          pass.sqlite.prepare('DELETE FROM dinkuskit_commerce_settings WHERE site_id = ?').run(siteId);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const shipOnlyFormRes = await handlePassService(
      new Request(`${ISSUER}/account/settings`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          owner_token: pass.env.PASS_OWNER_TOKEN,
          site_id: siteId,
          shipping_mode: 'flat',
          shipping_amount: '6.00',
          payments_mode: '',
        }).toString(),
      }),
      { ...pass.env, MERCHANT_DB: shipDeleteRaceDb },
    );
    assert.equal(deletedBeforeShipUpdate, true);
    assert.equal(shipOnlyFormRes.status, 400);
    assert.equal(
      pass.sqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_commerce_settings WHERE site_id = ?').get(siteId).c,
      0,
      'shipping-only edit must never INSERT a disappeared settings row with stale Live mode',
    );

    // R20-5: Finish passes preloadedConnection to approveConnectionAndBind — if another Connect prunes
    // the expired row after proof validation, Finish returns 400 expired_token (NOT 409 unsupported_protocol)!
    const finishPruneBody = connectBody(SHIP);
    const finishPruneStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(finishPruneBody.request) })).json();
    let prunedAfterFinishProof = false;
    let finishPruneRes;
    try {
      finishPruneRes = await handlePassService(
        new Request(`${ISSUER}/api/store-connections/finish`, {
          method: 'POST',
          body: JSON.stringify({
            client_id: SHIP.client_id, connection_id: finishPruneStart.connection_id, code_verifier: finishPruneBody.verifier,
          }),
        }),
        pass.env,
        {
          proofFetch: async () => {
            prunedAfterFinishProof = true;
            pass.sqlite.prepare('UPDATE dinkuskit_store_connection SET expires_at = ? WHERE connection_id = ?')
              .run(realDateNow() - 1000, finishPruneStart.connection_id);
            const otherRes = await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
            assert.equal(otherRes.status, 200);
            assert.equal(
              pass.sqlite.prepare('SELECT 1 FROM dinkuskit_store_connection WHERE connection_id = ?').get(finishPruneStart.connection_id),
              undefined,
            );
            const receipt = {
              version: 2, connection_id: finishPruneStart.connection_id, challenge: finishPruneStart.challenge,
              client_id: SHIP.client_id, service: 'ship', site_id: finishPruneStart.site_id, site_origin: STORE,
              callback_uri: STORE + SHIP.callback, code_challenge: finishPruneBody.request.code_challenge, expires_at: finishPruneStart.expires_at,
            };
            Date.now = () => finishPruneStart.expires_at + 1000;
            return { ok: true, transport: 'simulation', receipt };
          },
        },
      );
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(prunedAfterFinishProof, true);
    assert.deepEqual([finishPruneRes.status, await finishPruneRes.json()], [400, { error: 'expired_token' }]);

    // R20-4: Finish when the sole organization disappears between preflight selectOwner and joinableStore
    // returns 403 owner_unavailable (NOT 409 owner_approval_required)!
    const finishDropOrgBody = connectBody(SHIP);
    const finishDropOrgStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(finishDropOrgBody.request) })).json();
    let droppedSoleOrg = false;
    const dropOrgFinishDb = {
      prepare(sql) {
        if (!droppedSoleOrg && sql.includes('FROM dinkuskit_store_identity i') && sql.includes('dinkuskit_plugin_key')) {
          droppedSoleOrg = true;
          pass.sqlite.exec('PRAGMA foreign_keys = OFF; DELETE FROM dinkuskit_organization; PRAGMA foreign_keys = ON;');
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const dropOrgFinishRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/finish`, {
        method: 'POST',
        body: JSON.stringify({
          client_id: SHIP.client_id, connection_id: finishDropOrgStart.connection_id, code_verifier: finishDropOrgBody.verifier,
        }),
      }),
      { ...pass.env, MERCHANT_DB: dropOrgFinishDb },
    );
    assert.equal(droppedSoleOrg, true);
    assert.deepEqual([dropOrgFinishRes.status, await dropOrgFinishRes.json()], [403, { error: 'owner_unavailable' }]);
    // R21-5: Suspending the sole organization immediately before redeemStoreConnection returns
    // 403 owner_unavailable (NOT 400 invalid_grant)!
    const redeemSuspBody = connectBody(SHIP);
    const redeemSuspStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(redeemSuspBody.request) })).json();
    pass.remember(redeemSuspStart, redeemSuspBody.request);
    assert.equal((await pass.call('/api/store-connections/consent', {
      method: 'POST', headers: pass.owner, body: JSON.stringify({ connection_id: redeemSuspStart.connection_id, action: 'approve' }),
    })).status, 200);
    let suspendedBeforeRedeem = false;
    const suspendRedeemDb = {
      prepare(sql) {
        if (!suspendedBeforeRedeem && sql.includes("SET status = 'redeemed'")) {
          suspendedBeforeRedeem = true;
          pass.sqlite.prepare("UPDATE dinkuskit_organization SET status = 'suspended' WHERE organization_id = ?").run(ownerRow.organization_id);
        }
        return baseDb.prepare(sql);
      },
      batch: queries => baseDb.batch(queries),
    };
    const suspendRedeemRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/token`, {
        method: 'POST',
        body: JSON.stringify({ client_id: SHIP.client_id, connection_id: redeemSuspStart.connection_id, code_verifier: redeemSuspBody.verifier }),
      }),
      { ...pass.env, MERCHANT_DB: suspendRedeemDb },
    );
    assert.equal(suspendedBeforeRedeem, true);
    assert.deepEqual([suspendRedeemRes.status, await suspendRedeemRes.json()], [403, { error: 'owner_unavailable' }]);
    pass.sqlite.prepare("UPDATE dinkuskit_organization SET status = 'active' WHERE organization_id = ?").run(ownerRow.organization_id);

    // R21-4: Finish when the sole organization disappears AFTER join (during proof fetch, before approval)
    // returns 403 owner_unavailable (NOT 409 owner_approval_required)!
    const finishProofDropBody = connectBody(SHIP);
    const finishProofDropStart = await (await pass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(finishProofDropBody.request) })).json();
    let droppedOrgDuringProof = false;
    const finishProofDropRes = await handlePassService(
      new Request(`${ISSUER}/api/store-connections/finish`, {
        method: 'POST',
        body: JSON.stringify({
          client_id: SHIP.client_id, connection_id: finishProofDropStart.connection_id, code_verifier: finishProofDropBody.verifier,
        }),
      }),
      pass.env,
      {
        proofFetch: async () => {
          droppedOrgDuringProof = true;
          pass.sqlite.exec('PRAGMA foreign_keys = OFF; DELETE FROM dinkuskit_organization; PRAGMA foreign_keys = ON;');
          return {
            ok: true, transport: 'simulation',
            receipt: {
              version: 2, connection_id: finishProofDropStart.connection_id, challenge: finishProofDropStart.challenge,
              client_id: SHIP.client_id, service: 'ship', site_id: finishProofDropStart.site_id, site_origin: STORE,
              callback_uri: STORE + SHIP.callback, code_challenge: finishProofDropBody.request.code_challenge, expires_at: finishProofDropStart.expires_at,
            },
          };
        },
      },
    );
    assert.equal(droppedOrgDuringProof, true);
    assert.deepEqual([finishProofDropRes.status, await finishProofDropRes.json()], [403, { error: 'owner_unavailable' }]);
  } finally { pass.close(); }

  // R20-2, R21-2, R21-3: Partial-restore FK & column completeness checks!
  const zeroMilestoneSqlite = new Database(':memory:');
  try {
    zeroMilestoneSqlite.exec(`PRAGMA foreign_keys = OFF;
      CREATE TABLE dinkuskit_membership (
        organization_id TEXT NOT NULL REFERENCES dinkuskit_organization (organization_id),
        user_id TEXT NOT NULL REFERENCES "user" (id),
        role TEXT NOT NULL DEFAULT 'member',
        status TEXT NOT NULL DEFAULT 'active',
        permissions TEXT NOT NULL DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (organization_id, user_id)
      );
      INSERT INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('orphan-org', 'orphan-user', 'owner', 'active', '[]', 1, 1);`);
    await assert.rejects(
      () => applyPendingMerchantMigrations(wrapDb(zeroMilestoneSqlite)),
      /merchant_migration_foreign_key_check_failed|FOREIGN KEY constraint failed/,
    );
    assert.equal(
      zeroMilestoneSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get(),
      undefined,
      'zero-milestone partial restore with orphan rows must never advance to v16',
    );
  } finally { zeroMilestoneSqlite.close(); }

  // R21-2: Restore with all 16 ledger entries, missing v16 table, and orphaned membership must fail verifyForeignKeys!
  const missingV16OrphanSqlite = new Database(':memory:');
  try {
    for (const m of MERCHANT_MIGRATIONS) missingV16OrphanSqlite.exec(m.sql);
    missingV16OrphanSqlite.exec(`PRAGMA foreign_keys = OFF;
      DROP TABLE dinkuskit_plugin_disconnect;
      INSERT INTO dinkuskit_membership (organization_id, user_id, role, status, permissions, created_at, updated_at)
      VALUES ('orphan-org-r21', 'orphan-user-r21', 'owner', 'active', '[]', 1, 1);
      PRAGMA foreign_keys = ON;`);
    await assert.rejects(
      () => applyPendingMerchantMigrations(wrapDb(missingV16OrphanSqlite)),
      /merchant_migration_foreign_key_check_failed/,
    );
    assert.equal(
      missingV16OrphanSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get(),
      undefined,
      'missing v16 table must not be recreated while an orphaned membership row exists',
    );
  } finally { missingV16OrphanSqlite.close(); }

  // R21-3: Restored dinkuskit_commerce_settings retaining shipping_free_over_minor but lacking live must NOT report v16!
  const missingLiveColSqlite = new Database(':memory:');
  try {
    for (const m of MERCHANT_MIGRATIONS) missingLiveColSqlite.exec(m.sql);
    missingLiveColSqlite.exec(`PRAGMA foreign_keys = OFF;
      DROP TABLE dinkuskit_commerce_settings;
      CREATE TABLE dinkuskit_commerce_settings (
        site_id TEXT NOT NULL PRIMARY KEY,
        shipping_mode TEXT NOT NULL,
        shipping_minor INTEGER NOT NULL DEFAULT 0,
        shipping_revision INTEGER NOT NULL DEFAULT 1,
        shipping_free_over_minor INTEGER,
        updated_by_user_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      PRAGMA foreign_keys = ON;`);
    const { settledMerchantSchemaVersion } = await import('../src/account/migrate.ts');
    assert.equal(await settledMerchantSchemaVersion(wrapDb(missingLiveColSqlite)), null);
    await assert.rejects(
      () => applyPendingMerchantMigrations(wrapDb(missingLiveColSqlite)),
      /merchant_migration_schema_mismatch/,
    );
  } finally { missingLiveColSqlite.close(); }

  // R19-2: Direct insertStoreConnection with configuredStoreOrigin exempts the configured origin
  // from the 16-row unregistered quota even before first approval (0 rows in dinkuskit_store_identity).
  const freshUnregPass = await boot();
  try {
    const { insertStoreConnection } = await import('../src/account/store.ts');
    const initStart = await freshUnregPass.call('/api/store-connections', { method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request) });
    assert.equal(initStart.status, 200);
    const ownerOrgId = freshUnregPass.sqlite.prepare('SELECT organization_id FROM dinkuskit_pass_service_owner').get().organization_id;
    freshUnregPass.sqlite.prepare("DELETE FROM dinkuskit_store_connection WHERE status = 'pending'").run();
    for (let i = 0; i < MAX_SELF_HOSTED_PENDING_UNREGISTERED; i += 1) {
      const inserted = await insertStoreConnection(freshUnregPass.env.MERCHANT_DB, {
        connectionId: `unreg-flood-${i}`, protocolVersion: 2, clientId: 'dinkus-inventory-emdash', service: 'inventory',
        siteId: `unreg-site-${i}`, siteOrigin: `https://flood-${i}.example.test`, callbackUri: `https://flood-${i}.example.test/_emdash/admin/plugins/dinkus-inventory/inventory`,
        codeChallenge: 'a'.repeat(43), challenge: `ch-${i}`, expiresAt: Date.now() + 60_000, intervalSeconds: 5,
        status: 'pending', accountSubject: null, consentedAt: null, redeemedAt: null, createdAt: nowSec, organizationId: ownerOrgId,
      }, { singleOrganizationId: ownerOrgId, configuredStoreOrigin: STORE });
      assert.equal(inserted, 'ok');
    }
    const overUnreg = await insertStoreConnection(freshUnregPass.env.MERCHANT_DB, {
      connectionId: 'unreg-flood-over', protocolVersion: 2, clientId: 'dinkus-inventory-emdash', service: 'inventory',
      siteId: 'unreg-site-over', siteOrigin: 'https://flood-over.example.test', callbackUri: 'https://flood-over.example.test/_emdash/admin/plugins/dinkus-inventory/inventory',
      codeChallenge: 'a'.repeat(43), challenge: 'ch-over', expiresAt: Date.now() + 60_000, intervalSeconds: 5,
      status: 'pending', accountSubject: null, consentedAt: null, redeemedAt: null, createdAt: nowSec, organizationId: ownerOrgId,
    }, { singleOrganizationId: ownerOrgId, configuredStoreOrigin: STORE });
    assert.equal(overUnreg, 'too_many_pending');
    // Explicitly configured Commerce origin still succeeds with 200 even with 0 rows in dinkuskit_store_identity!
    assert.equal(freshUnregPass.sqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_store_identity').get().c, 0);
    const configuredInitRes = await freshUnregPass.call('/api/store-connections', {
      method: 'POST', body: JSON.stringify(connectBody(COMMERCE).request),
    });
    assert.equal(configuredInitRes.status, 200);
  } finally { freshUnregPass.close(); }

  // R19-3: Physical v1..v15 with v6 recorded, v7 missing from ledger, and orphaned dinkuskit_service_grant
  // must run verifyForeignKeys BEFORE running v16 or backfilling v7!
  const v15GapLedgerSqlite = new Database(':memory:');
  try {
    for (const m of MERCHANT_MIGRATIONS.filter(m => m.version <= 15)) v15GapLedgerSqlite.exec(m.sql);
    v15GapLedgerSqlite.exec('PRAGMA foreign_keys = OFF');
    v15GapLedgerSqlite.prepare('DELETE FROM dinkuskit_schema_migrations WHERE version = 7').run();
    v15GapLedgerSqlite.prepare(`INSERT INTO dinkuskit_service_grant (site_id, service, revoked, granted_at) VALUES ('missing-site-r19', 'payments', 0, ?)`).run(nowSec);
    v15GapLedgerSqlite.exec('PRAGMA foreign_keys = ON');
    await assert.rejects(
      () => applyPendingMerchantMigrations(wrapDb(v15GapLedgerSqlite)),
      /merchant_migration_foreign_key_check_failed/,
    );
    assert.equal(
      v15GapLedgerSqlite.prepare('SELECT version FROM dinkuskit_schema_migrations WHERE version = 7').get(),
      undefined,
      'missing v7 ledger row must not be backfilled when orphaned foreign keys exist',
    );
    assert.equal(
      v15GapLedgerSqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'dinkuskit_plugin_disconnect'").get(),
      undefined,
      'v16 must not run while a missing prior ledger version has orphaned foreign keys',
    );
  } finally { v15GapLedgerSqlite.close(); }
});

// ship-registers-store-20261222 on a self-hosted pass service.
test('self-hosted: Ship registers the one configured store with no Commerce, and no other address', async () => {
  const pass = await boot();
  const post = (path, body, headers = {}) => pass.call(path, { method: 'POST', headers, body: JSON.stringify(body) });
  const elsewhere = 'https://elsewhere.example.test';
  const other = connectBody(SHIP).request;
  other.site_origin = elsewhere; other.callback_uri = elsewhere + SHIP.callback;
  try {
    const refused = await post('/api/store-connections', other);
    assert.deepEqual([refused.status, await refused.json()], [409, { error: 'connect_commerce_first' }]);

    const { verifier, request } = connectBody(SHIP);
    const started = await (await post('/api/store-connections', request)).json();
    pass.remember(started, request);
    const consent = await post('/api/store-connections/consent', { connection_id: started.connection_id, action: 'approve' }, pass.owner);
    assert.deepEqual([consent.status, await consent.json()], [200, { approved: true }], 'the first approval on a new pass service can be Ship');
    const token = await post('/api/store-connections/token', { client_id: SHIP.client_id, connection_id: started.connection_id, code_verifier: verifier });
    assert.equal(token.status, 200);
    const { store_key: key, site_id: siteId } = await token.json();
    assert.deepEqual(pass.sqlite.prepare('SELECT site_origin FROM dinkuskit_store_identity').all(), [{ site_origin: STORE }]);
    const trade = async (scope, audience) => {
      const response = await post('/api/store-passes', { site_id: siteId, scope, audience }, { authorization: `Bearer ${key}` });
      return [response.status, (await response.json()).error];
    };
    for (const scope of ['ship:admin', 'ship:orders']) assert.deepEqual(await trade(scope, 'dinkus-ship'), [200, undefined], scope);
    for (const [scope, audience] of [['payments:checkout', 'dinkus-payments'], ['commerce:settings', 'dinkuskit']]) assert.deepEqual(await trade(scope, audience), [403, 'scope_not_allowed'], scope);
    assert.deepEqual([(await post('/api/store-connections', connectBody(PAYMENTS).request)).status], [409], 'Payments still waits for Commerce');
    assert.equal((await post('/api/store-connections', other)).status, 409, 'an owner changes nothing for another address');

    // No configured store: Ship registers nothing, and a connection started before the setting went away is not approved.
    const late = connectBody(SHIP);
    const lateStart = await (await post('/api/store-connections', late.request)).json();
    pass.sqlite.prepare('DELETE FROM dinkuskit_plugin_key').run();
    pass.remember(lateStart, late.request);
    delete pass.env.SELF_HOSTED_COMMERCE_CALLBACK;
    assert.equal((await post('/api/store-connections', connectBody(SHIP).request)).status, 409);
    const lateConsent = await post('/api/store-connections/consent', { connection_id: lateStart.connection_id, action: 'approve' }, pass.owner);
    assert.deepEqual([lateConsent.status, await lateConsent.json()], [409, { error: 'connect_commerce_first' }]);
  } finally { pass.close(); }
});

test('self-hosted with no configured store: a new pass service lets Ship register nothing, at start, Approve or pickup', async () => {
  const pass = await boot();
  const post = (path, body, headers = {}) => pass.call(path, { method: 'POST', headers, body: JSON.stringify(body) });
  const empty = label => {
    for (const table of ['dinkuskit_organization', 'dinkuskit_store_identity', 'dinkuskit_plugin_key', 'dinkuskit_service_grant']) {
      assert.equal(pass.sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c, 0, `${label}: ${table}`);
    }
  };
  const begin = async () => {
    const { verifier, request } = connectBody(SHIP);
    const started = await (await post('/api/store-connections', request)).json();
    pass.remember(started, request);
    return { started, verifier };
  };
  const approve = c => post('/api/store-connections/consent', { connection_id: c.started.connection_id, action: 'approve' }, pass.owner);
  try {
    const waiting = await begin();
    delete pass.env.SELF_HOSTED_COMMERCE_CALLBACK;
    const refused = await post('/api/store-connections', connectBody(SHIP).request);
    assert.deepEqual([refused.status, await refused.json()], [409, { error: 'connect_commerce_first' }]);
    const consent = await approve(waiting);
    assert.deepEqual([consent.status, await consent.json()], [409, { error: 'connect_commerce_first' }]);
    empty('approve with the setting removed');

    pass.env.SELF_HOSTED_COMMERCE_CALLBACK = SELF_HOSTED_COMMERCE_CALLBACK;
    const approved = await begin();
    assert.equal((await approve(approved)).status, 200);
    const pickup = () => post('/api/store-connections/token', { client_id: SHIP.client_id, connection_id: approved.started.connection_id, code_verifier: approved.verifier });
    for (const callback of [undefined, 'https://moved.example.test/_emdash/admin/plugins/r_selfhostedcomm01/settings']) {
      if (callback) pass.env.SELF_HOSTED_COMMERCE_CALLBACK = callback; else delete pass.env.SELF_HOSTED_COMMERCE_CALLBACK;
      const late = await pickup();
      assert.deepEqual([late.status, await late.json()], [409, { error: 'connect_commerce_first' }]);
      assert.equal(pass.sqlite.prepare('SELECT COUNT(*) AS c FROM dinkuskit_plugin_key').get().c, 0);
    }
    pass.env.SELF_HOSTED_COMMERCE_CALLBACK = SELF_HOSTED_COMMERCE_CALLBACK;
    assert.equal((await pickup()).status, 200, 'the configured store still picks up its key');
  } finally { pass.close(); }
});
