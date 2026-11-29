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
const COMMERCE = { client_id: 'dinkus-commerce-emdash', service: 'commerce', callback: '/_emdash/admin/plugins/r_gshdrqaldna3r7sn/settings' };
const PAYMENTS = { client_id: 'dinkus-payments-emdash', service: 'payments', callback: '/_emdash/admin/plugins/r_3brsc2on3bu673rn/status' };

test('the pass-service bundle connects a store and refuses a bad store key', async () => {
  const outDir = await mkdtemp(join(tmpdir(), 'dinkuskit-pass-service-'));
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
  const receipts = new Map();
  const ownerToken = 'owner-token-0123456789abcd';
  let mf;
  try {
    mf = new Miniflare(convertV4MiniflareOptions({
      workers: [{
        name: 'dinkuskit-pass-service', modules: true, modulesRoot: outDir, scriptPath: join(outDir, script),
        compatibilityDate: '2026-09-29', compatibilityFlags: ['nodejs_compat'],
        d1Databases: { MERCHANT_DB: 'pass' },
        bindings: {
          PASS_ISSUER: ISSUER, PASS_BASE_URL: ISSUER,
          PAYMENTS_ORIGIN: 'https://payments.example.test', SHIP_ORIGIN: 'https://ship.example.test', COUPONS_ORIGIN: 'https://coupons.example.test',
          PASS_OWNER_TOKEN: ownerToken, PASS_OWNER_EMAIL: 'owner@example.test',
          MERCHANT_JWT_PRIVATE_JWK: JSON.stringify(keys.privateJwk),
        },
        outboundService(request) {
          const url = new URL(request.url);
          if (url.pathname === '/v1/status') {
            return Response.json({ state: 'ready', bindingRef: 'bind_test', connectionEvidence: { provider: 'stripe', accountRef: 'acct_teststore' } });
          }
          const receipt = receipts.get(url.searchParams.get('connection_id') ?? '');
          if (!url.pathname.endsWith('/store-proof') || !receipt) return new Response('missing', { status: 404 });
          return Response.json(receipt);
        },
      }],
    }));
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
  } finally {
    await mf?.dispose();
    await rm(outDir, { recursive: true, force: true });
  }
});
