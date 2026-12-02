import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';
import { createLocalTestKeys } from '../src/account/jwt.ts';

const root = join(import.meta.dirname, '..');
const ISSUER = 'https://passes.example.test';
const STORE = 'https://store.example.test';
const COMMERCE = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_selfhostedcomm01/settings' };
const SELF_HOSTED_COMMERCE_CALLBACK = STORE + COMMERCE.callback;
const PAYMENTS = { client_id: 'dinkus-payments-emdash', service: 'payments', callback: '/_emdash/admin/plugins/r_3brsc2on3bu673rn/status' };
const ALLOWED_PROOF_PATHS = new Set([
  '/_emdash/api/plugins/r_selfhostedcomm01/store-proof',
  '/_emdash/api/plugins/r_3brsc2on3bu673rn/store-proof',
]);

// Stored authority state in the bundled Worker's real D1 database.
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
const sha256Hex = value => createHash('sha256').update(value).digest('hex');

async function snapshotD1(mf) {
  const db = await mf.getD1Database('MERCHANT_DB');
  const tables = {};
  for (const table of AUTHORITY_TABLES) {
    let rows = null;
    try { rows = (await db.prepare(`SELECT * FROM "${table}"`).all()).results ?? []; } catch { rows = null; }
    tables[table] = rows === null ? null : rows.map(row => JSON.stringify(row)).sort();
  }
  const canonical = JSON.stringify(tables);
  const counts = Object.fromEntries(Object.entries(tables).map(([table, rows]) => [table, rows === null ? null : rows.length]));
  return { canonical, counts, digest: createHash('sha256').update(canonical).digest('hex') };
}

function logRedactedSnapshot(label, snapshot) {
  console.log(`[d1-redacted] ${label} counts=${JSON.stringify(snapshot.counts)} digest=${snapshot.digest.slice(0, 16)}`);
}

async function assertNoAuthorityWrites(mf, before, label) {
  const after = await snapshotD1(mf);
  logRedactedSnapshot(`${label} after`, after);
  assert.deepEqual(after.counts, before.counts, `${label}: stored D1 row counts changed`);
  assert.equal(after.canonical, before.canonical, `${label}: stored D1 authority rows changed`);
  return after;
}

async function storedRows(mf, sql, ...binds) {
  const db = await mf.getD1Database('MERCHANT_DB');
  return (await db.prepare(sql).bind(...binds).all()).results ?? [];
}

// One persisted D1 directory across Worker restarts, so rotation and upgrade
// run over the same stored rows instead of a fresh database.
function bundledWorker(persistDir, worker) {
  const options = convertV4MiniflareOptions({ workers: [worker] });
  options.resourcePersistencePath = persistDir;
  return new Miniflare(options);
}

test('the pass-service bundle connects a store and refuses a bad store key', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'dinkuskit-pass-service-'));
  const persistDir = await mkdtemp(join(tmpdir(), 'dinkuskit-pass-persist-'));
  const wrangler = join(root, 'node_modules', '.bin', 'wrangler');
  let built;
  try {
    built = execFileSync(wrangler, ['deploy', '--dry-run', '--outdir', outDir, '-c', 'pass-service/wrangler.jsonc'], {
      cwd: root, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CLOUDFLARE_ACCOUNT_ID: '0'.repeat(32) },
    });
  } catch (error) {
    const stderr = error instanceof Error && 'stderr' in error ? String(error.stderr) : '';
    assert.fail(`wrangler dry-run failed\n${stderr.slice(0, 2000)}`);
  }
  assert.match(built, /dinkuskit-pass-service|--dry-run|Total Upload|worker/i);
  const names = await readdir(outDir);
  const script = names.includes('worker.js') ? 'worker.js' : names.find(name => name.endsWith('.js'));
  assert.ok(script, `dry-run wrote ${names.join(', ')}`);

  const keys = await createLocalTestKeys();
  const keySet = createLocalJWKSet({ keys: [keys.publicJwk] });
  const receipts = new Map();
  let paymentsStatusVerified = 0;
  const ownerToken = 'owner-token-0123456789abcd';
  let mf;
  try {
    mf = bundledWorker(persistDir, {
        name: 'dinkuskit-pass-service', modules: true, modulesRoot: outDir, scriptPath: join(outDir, script),
        compatibilityDate: '2026-09-29', compatibilityFlags: ['nodejs_compat'],
        d1Databases: { MERCHANT_DB: 'pass' },
        bindings: {
          PASS_ISSUER: ISSUER, PASS_BASE_URL: ISSUER,
          PAYMENTS_ORIGIN: 'https://payments.example.test', SHIP_ORIGIN: 'https://ship.example.test', COUPONS_ORIGIN: 'https://coupons.example.test',
          PASS_OWNER_TOKEN: ownerToken, PASS_OWNER_EMAIL: 'owner@example.test',
          MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(keys.privateJwk),
          SELF_HOSTED_COMMERCE_CALLBACK,
        },
        async outboundService(request) {
          const url = new URL(request.url);
          if (url.pathname === '/v1/status') {
            if (url.origin !== 'https://payments.example.test') return new Response('wrong_origin', { status: 403 });
            const bearer = request.headers.get('authorization')?.match(/^Bearer ([^\s]+)$/i)?.[1];
            const siteHeader = request.headers.get('x-dinkus-site');
            if (!bearer || !siteHeader) return new Response('missing_auth', { status: 401 });
            try {
              const { payload } = await jwtVerify(bearer, keySet, {
                issuer: ISSUER, audience: 'dinkus-payments', algorithms: ['ES256'],
              });
              if (payload.scope !== 'payments:admin' || payload.site_id !== siteHeader) {
                return new Response('bad_claims', { status: 403 });
              }
            } catch {
              return new Response('invalid_jwt', { status: 401 });
            }
            paymentsStatusVerified += 1;
            return Response.json({ state: 'ready', bindingRef: 'bind_test', connectionEvidence: { provider: 'stripe', accountRef: 'acct_teststore' } });
          }
          const receipt = receipts.get(url.searchParams.get('connection_id') ?? '');
          if (url.pathname === '/_emdash/api/plugins/plugins/store-proof' || !ALLOWED_PROOF_PATHS.has(url.pathname) || !receipt) return new Response('missing', { status: 404 });
          return Response.json(receipt);
        },
    });
    const call = (path, init = {}) => mf.dispatchFetch(`${ISSUER}${path}`, init);
    const start = async install => {
      const verifier = randomBytes(32).toString('base64url');
      const request = {
        protocol_version: 2, client_id: install.client_id, service: install.service, site_origin: STORE,
        callback_uri: STORE + install.callback, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      };
      const response = await call('/api/store-connections', { method: 'POST', body: JSON.stringify(request) });
      const body = await response.json();
      assert.equal(response.status, 200, install.service);
      receipts.set(body.connection_id, {
        version: 2, connection_id: body.connection_id, challenge: body.challenge, client_id: request.client_id,
        service: request.service, site_id: body.site_id, site_origin: STORE, callback_uri: request.callback_uri,
        code_challenge: request.code_challenge, expires_at: body.expires_at,
      });
      const approved = await call('/api/store-connections/consent', {
        method: 'POST', headers: { authorization: `Bearer ${ownerToken}` },
        body: JSON.stringify({ connection_id: body.connection_id, action: 'approve' }),
      });
      assert.equal(approved.status, 200, `${install.service} approve`);
      const token = await call('/api/store-connections/token', {
        method: 'POST', body: JSON.stringify({ client_id: install.client_id, connection_id: body.connection_id, code_verifier: verifier }),
      });
      const issued = await token.json();
      assert.equal(token.status, 200, `${install.service} token`);
      return issued;
    };
    const commerce = await start(COMMERCE);
    assert.match(commerce.store_key, /^dk_store_[A-Za-z0-9_-]{43}$/);
    const payments = await start(PAYMENTS);
    assert.match(payments.store_key, /^dk_store_/);
    const saved = await call('/api/commerce-settings', {
      method: 'POST', headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: commerce.site_id, shipping_mode: 'flat', shipping_amount: '5.00', payments_mode: 'test' }),
    });
    assert.equal(saved.status, 200);
    const traded = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    const issued = await traded.json();
    assert.equal(issued.expires_in, 300);
    const jwks = await (await call('/.well-known/jwks.json')).json();
    const { payload } = await jwtVerify(issued.access_token, createLocalJWKSet(jwks), { issuer: ISSUER, audience: 'dinkuskit' });
    assert.equal(payload.exp - payload.iat, 300);
    const settings = await call('/api/commerce-settings', { headers: { authorization: `Bearer ${issued.access_token}` } });
    assert.equal(settings.status, 200);
    assert.equal(paymentsStatusVerified, 1, 'bundled Worker must verify Payments destination origin and payments:admin ES256 bearer');
    const document = JSON.parse(await settings.text());
    assert.equal(document.issuer, ISSUER);
    assert.equal(document.shipping.amount.minor, '500');
    const bad = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer dk_store_${'b'.repeat(43)}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    assert.deepEqual([bad.status, await bad.json()], [401, { error: 'invalid_store_key' }]);
    const mismatch = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: 'other-store', scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    assert.deepEqual([mismatch.status, await mismatch.json()], [403, { error: 'site_mismatch' }]);
    // Self-hosted Commerce is exact: an unregistered foreign callback is rejected with invalid_callback.
    const foreignVerifier = randomBytes(32).toString('base64url');
    const foreignRequest = {
      protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service, site_origin: STORE,
      callback_uri: STORE + '/_emdash/admin/plugins/r_unknown000000001/settings',
      code_challenge: createHash('sha256').update(foreignVerifier).digest('base64url'), code_challenge_method: 'S256',
    };
    const foreignStarted = await call('/api/store-connections', { method: 'POST', body: JSON.stringify(foreignRequest) });
    assert.deepEqual([foreignStarted.status, await foreignStarted.json()], [400, { error: 'invalid_callback' }]);
    // Wrong/rotated owner token still rejected for the self-hosted Commerce pending connection.
    const secondVerifier = randomBytes(32).toString('base64url');
    const secondRequest = {
      protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service, site_origin: STORE,
      callback_uri: STORE + COMMERCE.callback,
      code_challenge: createHash('sha256').update(secondVerifier).digest('base64url'), code_challenge_method: 'S256',
    };
    const secondStartBody = await (await call('/api/store-connections', { method: 'POST', body: JSON.stringify(secondRequest) })).json();
    receipts.set(secondStartBody.connection_id, {
      version: 2, connection_id: secondStartBody.connection_id, challenge: secondStartBody.challenge, client_id: secondRequest.client_id,
      service: secondRequest.service, site_id: secondStartBody.site_id, site_origin: STORE, callback_uri: secondRequest.callback_uri,
      code_challenge: secondRequest.code_challenge, expires_at: secondStartBody.expires_at,
    });
    const beforeWrongOwner = await snapshotD1(mf);
    logRedactedSnapshot('bundled wrong owner token before', beforeWrongOwner);
    const wrong = await call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: 'Bearer rotated-owner-token-00000000' },
      body: JSON.stringify({ connection_id: secondStartBody.connection_id, action: 'approve' }),
    });
    assert.deepEqual([wrong.status, await wrong.json()], [401, { error: 'invalid_owner_token' }]);
    await assertNoAuthorityWrites(mf, beforeWrongOwner, 'bundled wrong owner token consent');
    assert.deepEqual(
      await storedRows(mf, 'SELECT status, consented_at FROM dinkuskit_store_connection WHERE connection_id = ?', secondStartBody.connection_id),
      [{ status: 'pending', consented_at: null }],
      'wrong owner token must leave the stored D1 connection pending',
    );
    assert.equal((await call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ connection_id: secondStartBody.connection_id, action: 'approve' }),
    })).status, 200);
    const secondToken = await call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: secondStartBody.connection_id, code_verifier: secondVerifier }),
    });
    assert.equal(secondToken.status, 200);
    const secondIssued = await secondToken.json();
    assert.match(secondIssued.store_key, /^dk_store_/);
    // The replacement key carries the only authority: the key it replaced is refused at once.
    assert.notEqual(secondIssued.store_key, commerce.store_key);
    assert.deepEqual(
      (await storedRows(mf, 'SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?', commerce.site_id, 'commerce')).map(row => row.key_hash),
      [sha256Hex(secondIssued.store_key)],
      'only the replacement key hash is stored in D1',
    );
    const beforeReplaced = await snapshotD1(mf);
    logRedactedSnapshot('bundled replaced key before', beforeReplaced);
    const replaced = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${commerce.store_key}` },
      body: JSON.stringify({ site_id: commerce.site_id, scope: 'commerce:settings', audience: 'dinkuskit' }),
    });
    assert.deepEqual([replaced.status, await replaced.json()], [401, { error: 'invalid_store_key' }]);
    await assertNoAuthorityWrites(mf, beforeReplaced, 'bundled replaced key trade');

    // Real secret rotation through the bundled worker: restart with a new PASS_OWNER_TOKEN.
    const rotatedToken = 'owner-token-rotated-9876543210fedcba';
    assert.notEqual(rotatedToken, ownerToken);
    const beforeRestart = await snapshotD1(mf);
    logRedactedSnapshot('bundled worker before persisted restart', beforeRestart);
    await mf.dispose();
    const outboundHosts = [];
    mf = bundledWorker(persistDir, {
        name: 'dinkuskit-pass-service', modules: true, modulesRoot: outDir, scriptPath: join(outDir, script),
        compatibilityDate: '2026-09-29', compatibilityFlags: ['nodejs_compat'],
        d1Databases: { MERCHANT_DB: 'pass' },
        bindings: {
          PASS_ISSUER: ISSUER, PASS_BASE_URL: ISSUER,
          PAYMENTS_ORIGIN: 'https://payments.example.test', SHIP_ORIGIN: 'https://ship.example.test', COUPONS_ORIGIN: 'https://coupons.example.test',
          PASS_OWNER_TOKEN: rotatedToken, PASS_OWNER_EMAIL: 'owner@example.test',
          MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(keys.privateJwk),
          SELF_HOSTED_COMMERCE_CALLBACK,
        },
        outboundService(request) {
          const url = new URL(request.url);
          outboundHosts.push(url.host);
          if (url.pathname === '/v1/status') {
            return Response.json({ state: 'ready', bindingRef: 'bind_test', connectionEvidence: { provider: 'stripe', accountRef: 'acct_teststore' } });
          }
          const receipt = receipts.get(url.searchParams.get('connection_id') ?? '');
          if (url.pathname === '/_emdash/api/plugins/plugins/store-proof' || !ALLOWED_PROOF_PATHS.has(url.pathname) || !receipt) return new Response('missing', { status: 404 });
          return Response.json(receipt);
        },
    });
    // Restarting the upgraded bundled Worker over the persisted D1 database
    // preserves existing connections, keys and settings byte-identical across D1-backed access.
    assert.equal((await call('/.well-known/jwks.json')).status, 200);
    const restartedLookup = await call('/api/store-connections/lookup', {
      method: 'POST',
      body: JSON.stringify({
        protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service,
        site_origin: STORE, callback_uri: SELF_HOSTED_COMMERCE_CALLBACK,
      }),
    });
    assert.deepEqual([restartedLookup.status, await restartedLookup.json()], [200, { finish_setup: true }]);
    const afterRestart = await snapshotD1(mf);
    logRedactedSnapshot('bundled worker after persisted restart', afterRestart);
    assert.deepEqual(afterRestart.counts, beforeRestart.counts, 'restart must not add or drop authority rows');
    assert.equal(afterRestart.canonical, beforeRestart.canonical, 'existing connections, keys and settings must be byte-identical after restart');
    const rotatedStart = async () => {
      const verifier = randomBytes(32).toString('base64url');
      const request = {
        protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service, site_origin: STORE,
        callback_uri: STORE + COMMERCE.callback, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      };
      const response = await call('/api/store-connections', { method: 'POST', body: JSON.stringify(request) });
      const body = await response.json();
      assert.equal(response.status, 200, 'start after rotation');
      receipts.set(body.connection_id, {
        version: 2, connection_id: body.connection_id, challenge: body.challenge, client_id: request.client_id,
        service: request.service, site_id: body.site_id, site_origin: STORE, callback_uri: request.callback_uri,
        code_challenge: request.code_challenge, expires_at: body.expires_at,
      });
      return { verifier, body };
    };
    // The rotated-out token is rejected for approval and settings writes; the new token works.
    const pending = await rotatedStart();
    const beforeRotatedOut = await snapshotD1(mf);
    logRedactedSnapshot('bundled rotated-out owner token before', beforeRotatedOut);
    const staleConsent = await call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${ownerToken}` },
      body: JSON.stringify({ connection_id: pending.body.connection_id, action: 'approve' }),
    });
    assert.deepEqual([staleConsent.status, await staleConsent.json()], [401, { error: 'invalid_owner_token' }]);
    const staleSettings = await call('/api/commerce-settings', {
      method: 'POST', headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ site_id: pending.body.site_id, shipping_mode: 'free', shipping_amount: '', payments_mode: 'test' }),
    });
    assert.deepEqual([staleSettings.status, await staleSettings.json()], [401, { error: 'invalid_owner_token' }]);
    await assertNoAuthorityWrites(mf, beforeRotatedOut, 'bundled rotated-out owner token consent and settings');
    assert.deepEqual(
      await storedRows(mf, 'SELECT status, consented_at FROM dinkuskit_store_connection WHERE connection_id = ?', pending.body.connection_id),
      [{ status: 'pending', consented_at: null }],
      'rotated-out token must leave the stored D1 connection pending',
    );
    assert.deepEqual(
      await storedRows(mf, 'SELECT shipping_mode, shipping_minor, shipping_revision FROM dinkuskit_commerce_settings WHERE site_id = ?', pending.body.site_id),
      [{ shipping_mode: 'flat', shipping_minor: 500, shipping_revision: 1 }],
      'rotated-out token must not change the stored D1 settings row',
    );
    assert.equal((await call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedToken}` },
      body: JSON.stringify({ connection_id: pending.body.connection_id, action: 'approve' }),
    })).status, 200);
    const rotatedExchange = await call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: pending.body.connection_id, code_verifier: pending.verifier }),
    });
    const rotatedIssued = await rotatedExchange.json();
    assert.equal(rotatedExchange.status, 200);
    assert.match(rotatedIssued.store_key, /^dk_store_/);
    // Same path, different origin: refused, and proof fetching never targets that origin.
    const otherVerifier = randomBytes(32).toString('base64url');
    const otherRequest = {
      protocol_version: 2, client_id: COMMERCE.client_id, service: COMMERCE.service, site_origin: 'https://other.example.com',
      callback_uri: `https://other.example.com${COMMERCE.callback}`,
      code_challenge: createHash('sha256').update(otherVerifier).digest('base64url'), code_challenge_method: 'S256',
    };
    const otherStarted = await call('/api/store-connections', { method: 'POST', body: JSON.stringify(otherRequest) });
    assert.deepEqual([otherStarted.status, await otherStarted.json()], [400, { error: 'invalid_callback' }]);
    assert.ok(outboundHosts.includes('store.example.test'), 'legitimate proof fetch reaches the configured origin');
    assert.ok(!outboundHosts.includes('other.example.com'), 'no proof fetch targets the refused origin');
    // Issued credentials obey the documented 300-second lifetime, and die with their key.
    const tradedRotated = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedIssued.store_key}` },
      body: JSON.stringify({ site_id: rotatedIssued.site_id, scope: 'store:connection', audience: 'dinkuskit' }),
    });
    const rotatedPass = await tradedRotated.json();
    assert.equal(tradedRotated.status, 200);
    assert.equal(rotatedPass.expires_in, 300);
    const rotatedJwks = await (await call('/.well-known/jwks.json')).json();
    const rotatedPayload = (await jwtVerify(rotatedPass.access_token, createLocalJWKSet(rotatedJwks), { issuer: ISSUER, audience: 'dinkuskit' })).payload;
    assert.equal(rotatedPayload.exp - rotatedPayload.iat, 300);
    assert.equal((await call('/api/store-connection', { headers: { authorization: `Bearer ${rotatedPass.access_token}` } })).status, 200);
    assert.equal((await call('/api/store-keys/cancel', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedIssued.store_key}` },
      body: JSON.stringify({ site_id: rotatedIssued.site_id }),
    })).status, 200);
    assert.deepEqual(
      await storedRows(mf, 'SELECT key_hash FROM dinkuskit_plugin_key WHERE site_id = ? AND plugin = ?', rotatedIssued.site_id, 'commerce'),
      [],
      'cancel must delete the stored D1 plugin key',
    );
    const beforeCancelled = await snapshotD1(mf);
    logRedactedSnapshot('bundled cancelled key before', beforeCancelled);
    const cancelledTrade = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedIssued.store_key}` },
      body: JSON.stringify({ site_id: rotatedIssued.site_id, scope: 'store:connection', audience: 'dinkuskit' }),
    });
    assert.deepEqual([cancelledTrade.status, await cancelledTrade.json()], [401, { error: 'invalid_store_key' }]);
    const cancelledRead = await call('/api/store-connection', { headers: { authorization: `Bearer ${rotatedPass.access_token}` } });
    assert.deepEqual([cancelledRead.status, await cancelledRead.json()], [401, { error: 'invalid_pass' }]);
    await assertNoAuthorityWrites(mf, beforeCancelled, 'bundled cancelled key trade and pass read');
    // Reconnecting mints a fresh key; the cancelled one acquires no new authority.
    const reconnect = await rotatedStart();
    assert.equal((await call('/api/store-connections/consent', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedToken}` },
      body: JSON.stringify({ connection_id: reconnect.body.connection_id, action: 'approve' }),
    })).status, 200);
    const reconnected = await (await call('/api/store-connections/token', {
      method: 'POST', body: JSON.stringify({ client_id: COMMERCE.client_id, connection_id: reconnect.body.connection_id, code_verifier: reconnect.verifier }),
    })).json();
    assert.match(reconnected.store_key, /^dk_store_/);
    assert.notEqual(reconnected.store_key, rotatedIssued.store_key);
    const beforeStaleAgain = await snapshotD1(mf);
    logRedactedSnapshot('bundled cancelled key after reconnect before', beforeStaleAgain);
    const staleAgain = await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${rotatedIssued.store_key}` },
      body: JSON.stringify({ site_id: rotatedIssued.site_id, scope: 'store:connection', audience: 'dinkuskit' }),
    });
    assert.deepEqual([staleAgain.status, await staleAgain.json()], [401, { error: 'invalid_store_key' }]);
    await assertNoAuthorityWrites(mf, beforeStaleAgain, 'bundled cancelled key after reconnect');
    assert.equal((await call('/api/store-passes', {
      method: 'POST', headers: { authorization: `Bearer ${reconnected.store_key}` },
      body: JSON.stringify({ site_id: reconnected.site_id, scope: 'store:connection', audience: 'dinkuskit' }),
    })).status, 200);
  } finally {
    await mf?.dispose();
    await rm(outDir, { recursive: true, force: true });
    await rm(persistDir, { recursive: true, force: true });
  }
});
