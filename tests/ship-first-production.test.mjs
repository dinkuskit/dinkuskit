// ship-registers-store-20261222, proved through the built Worker's own entry point and a real
// local D1: no test entry, no injected transports (tests/helpers/production-entry.mjs).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { newStoreKey } from '../src/account/store-passes.ts';
import { request } from './helpers/merchant-harness.mjs';
import { startProductionEntry } from './helpers/production-entry.mjs';

const SHIP_PASSES = [['ship:admin', 'dinkus-ship'], ['ship:orders', 'dinkus-ship'], ['store:connection', 'dinkuskit']];
const SANDBOX = { generation: 'test-generation-1' };
const waiting = { status: 400, body: { error: 'authorization_pending', interval: 5 } };
const refused = (status, error) => ({ status, body: { error } });
const sha256 = value => createHash('sha256').update(value).digest('hex');

async function withPersist(name, run) {
  const persistTo = await mkdtemp(join(tmpdir(), name)); const live = {};
  try { await run(persistTo, live); } finally { await live.runtime?.stop(); await rm(persistTo, { recursive: true, force: true }); }
}
const stored = async runtime => ({
  stores: await runtime.rows('SELECT site_id, site_origin, account_subject FROM dinkuskit_store_identity ORDER BY site_id'),
  keys: await runtime.rows('SELECT site_id, plugin, key_hash FROM dinkuskit_plugin_key ORDER BY site_id, plugin'),
  grants: await runtime.rows('SELECT site_id, service, revoked, revoked_by FROM dinkuskit_service_grant ORDER BY site_id, service'),
});
/** Counts what the D1 write boundary let through since `before`; nothing, for a refusal. */
async function assertNothingWritten(runtime, before, label) {
  const after = await stored(runtime);
  assert.deepEqual(after, before, `${label}: no store, key or grant written`);
  return 'storesWritten=0 keysWritten=0 grantsWritten=0';
}
/** Tries every pass Ship's service answers to with a key that must get none. */
async function assertNoShipPass(runtime, key, siteId, expected, passes = SHIP_PASSES) {
  let issued = 0;
  for (const [scope, audience] of passes) {
    const answer = await runtime.trade(key, siteId, scope, audience);
    if ('access_token' in answer.body) issued += 1;
    assert.deepEqual(answer, expected, scope);
  }
  assert.equal(issued, 0);
  return `${passes.map(([scope]) => scope).join(', ')} -> ${expected.status} ${expected.body.error} passesIssued=${issued}`;
}

test('Ship registers a new store and trades its own key; another business gets no store and no key', async t => {
  await withPersist('dk-ship-first-', async (persistTo, live) => {
    let runtime = live.runtime = await startProductionEntry({ persistTo });
    const site = 'https://ship-first.example.test';
    const owner = await runtime.signIn('ship-first-owner@example.test'), other = await runtime.signIn('ship-first-other@example.test');
    const empty = await stored(runtime); assert.deepEqual(empty, { stores: [], keys: [], grants: [] });
    assert.deepEqual((await runtime.start('payments', site)).body, { error: 'connect_commerce_first' }, 'Payments still needs Commerce');

    // The owner opened this link, so another business cannot approve it: refused before the store is even asked.
    const ship = await runtime.start('ship', site);
    assert.match(await (await ship.open(owner)).text(), /sending this store's paid orders to Ship/);
    assert.equal(await ship.approve(other), '/account/sites');
    assert.deepEqual(await ship.pickUp(), waiting);
    assert.deepEqual(runtime.storeChecks, []);
    t.diagnostic(`other business approves the owner's link -> refused; ${await assertNothingWritten(runtime, empty, 'foreign link')} storeChecks=0`);

    // Another business's own Connect for the same address loses to the owner's, approved while the store was answering.
    const rival = await runtime.start('ship', site); let key;
    runtime.during.set(rival.id, async () => {
      assert.equal(await ship.approve(owner), ship.callback);
      const registered = await stored(runtime);
      assert.deepEqual([registered.stores.length, registered.keys.length], [1, 0], 'Approve registers the store; the key waits for Ship');
      const picked = await ship.pickUp(); assert.equal(picked.status, 200);
      assert.deepEqual(Object.keys(picked.body).sort(), ['site_id', 'store_key']); assert.equal(picked.body.site_id, ship.siteId);
      key = picked.body.store_key;
    });
    assert.match(await rival.approve(other), /error=origin_id_conflict$/);
    assert.deepEqual(await rival.pickUp(), waiting);
    const connected = await stored(runtime);
    assert.deepEqual(connected.stores.map(row => [row.site_id, row.site_origin]), [[ship.siteId, site]]);
    assert.deepEqual(connected.keys, [{ site_id: ship.siteId, plugin: 'ship', key_hash: sha256(key) }], 'only Ship, and only its hash is stored');
    assert.deepEqual(connected.grants, [{ site_id: ship.siteId, service: 'ship', revoked: 0, revoked_by: null }]);
    assert.deepEqual(runtime.storeChecks, Array(2).fill(`${site}/_emdash/api/plugins/r_ehdlg5cxkb3ffqvr/store-proof`), 'the Worker asked the store itself');
    t.diagnostic('owner approves Ship with no Commerce -> storesWritten=1 keysWritten=1 (ship) grantsWritten=1 (ship)');
    t.diagnostic('other business, mid store check -> origin_id_conflict; its storesWritten=0 keysWritten=0');

    // Nor can it connect Ship to the store afterwards.
    const late = await runtime.start('ship', site); assert.equal(late.siteId, ship.siteId);
    assert.match(await late.approve(other), /error=ownership_conflict$/);
    assert.deepEqual(await late.pickUp(), waiting);
    t.diagnostic(`other business on the registered store -> ownership_conflict; ${await assertNothingWritten(runtime, connected, 'foreign store')}`);

    // The key's passes, checked against the published signing keys as Ship checks them.
    const passes = [];
    for (const [scope, audience] of SHIP_PASSES) {
      const pass = await runtime.trade(key, ship.siteId, scope, audience); assert.equal(pass.status, 200, scope);
      passes.push({ scope, audience, token: pass.body.access_token });
    }
    const jwks = createLocalJWKSet(await (await request(runtime, new Map(), '/account/.well-known/jwks.json')).json());
    const subject = connected.stores[0].account_subject;
    for (const { scope, audience, token } of passes) {
      const { payload } = await jwtVerify(token, jwks, { issuer: 'https://dinkuskit.com/account', audience });
      assert.deepEqual([payload.scope, payload.site_id, payload.site_origin, payload.sub], [scope, ship.siteId, site, subject]);
      t.diagnostic(`Ship key -> ${scope} aud=${audience} -> 200, signature and claims verified`);
    }
    t.diagnostic(`Ship key -> ${await assertNoShipPass(runtime, key, ship.siteId, refused(403, 'scope_not_allowed'), [['payments:checkout', 'dinkus-payments'], ['coupons:checkout', 'dinkus-coupons'], ['commerce:settings', 'dinkuskit']])}`);

    // The same store registered for the isolated sandbox: its audience stays with Commerce's key.
    await runtime.stop();
    runtime = live.runtime = await startProductionEntry({ persistTo, from: runtime, shipSandboxRegistration: { siteId: ship.siteId, ...SANDBOX } });
    assert.deepEqual(await runtime.trade(key, ship.siteId, 'ship:orders', 'dinkus-ship-sandbox', SANDBOX), refused(403, 'scope_not_allowed'));
    assert.equal((await runtime.trade(key, ship.siteId, 'store:connection', 'dinkuskit')).status, 200, 'the key itself is still good');
    t.diagnostic('Ship key -> ship:orders aud=dinkus-ship-sandbox -> 403 scope_not_allowed passesIssued=0');
  });
});

test('a stale, replaced, cut-off or disconnected Ship connection gets no key and no pass', async t => {
  await withPersist('dk-ship-stale-', async (persistTo, live) => {
    const runtime = live.runtime = await startProductionEntry({ persistTo });
    const site = 'https://ship-stale.example.test', owner = await runtime.signIn('ship-stale-owner@example.test');
    const connect = async () => {
      const ship = await runtime.start('ship', site); assert.equal(await ship.approve(owner), ship.callback);
      const picked = await ship.pickUp(); assert.equal(picked.status, 200); return { siteId: ship.siteId, key: picked.body.store_key };
    };
    const works = async key => { for (const pass of SHIP_PASSES) assert.equal((await runtime.trade(key, siteId, ...pass)).status, 200, pass[0]); };
    const { siteId, key: first } = await connect(); await works(first);
    let before = await stored(runtime);

    // Stale: approved, but its ten minutes ran out before Ship picked the key up.
    const stale = await runtime.start('ship', site); assert.equal(await stale.approve(owner), stale.callback);
    await runtime.rows('UPDATE dinkuskit_store_connection SET expires_at = 1 WHERE connection_id = ?', stale.id);
    assert.deepEqual(await stale.pickUp(), refused(400, 'expired_token'));
    t.diagnostic(`stale approval -> 400 expired_token; ${await assertNothingWritten(runtime, before, 'stale')}`);

    // Replaced: a newer Approve ends the older one, and its key ends the older key.
    const older = await runtime.start('ship', site); assert.equal(await older.approve(owner), older.callback);
    const { key: second } = await connect(); before = await stored(runtime);
    assert.deepEqual(await older.pickUp(), refused(400, 'access_denied'));
    t.diagnostic(`replaced approval -> 400 access_denied; ${await assertNothingWritten(runtime, before, 'replaced')}`);
    t.diagnostic(`replaced key -> ${await assertNoShipPass(runtime, first, siteId, refused(401, 'invalid_store_key'))}`);
    await works(second);

    // Cut off: the rows DinkusKit's own Cut off writes (cutOffStore in src/account/operator-admin.ts).
    const cutOff = await runtime.start('ship', site); assert.equal(await cutOff.approve(owner), cutOff.callback);
    await runtime.rows("UPDATE dinkuskit_service_grant SET revoked = 1, revoked_at = unixepoch(), revoked_by = 'operator' WHERE site_id = ? AND service = 'ship'", siteId);
    await runtime.rows("UPDATE dinkuskit_store_connection SET status = 'denied' WHERE site_id = ? AND service = 'ship' AND status = 'approved'", siteId);
    before = await stored(runtime);
    assert.deepEqual(await cutOff.pickUp(), refused(400, 'access_denied'));
    assert.match(await (await runtime.start('ship', site)).approve(owner), /error=grant_revoked$/, 'the owner cannot approve past a cut-off');
    t.diagnostic(`cut-off approval -> 400 access_denied, new Approve -> grant_revoked; ${await assertNothingWritten(runtime, before, 'cut off')}`);
    t.diagnostic(`cut-off key -> ${await assertNoShipPass(runtime, second, siteId, refused(403, 'service_cut_off'), SHIP_PASSES.slice(0, 2))}`);
    await runtime.rows("UPDATE dinkuskit_service_grant SET revoked_by = 'operator_restored' WHERE site_id = ? AND service = 'ship'", siteId);
    const { key: third } = await connect(); await works(third);

    // Disconnected while DinkusKit.com waits on the store: the Approve already under way writes nothing.
    const racing = await runtime.start('ship', site);
    runtime.during.set(racing.id, async () => { assert.equal((await runtime.disconnect(owner, siteId, 'ship')).status, 303); before = await stored(runtime); });
    assert.match(await racing.approve(owner), /error=/);
    assert.deepEqual(await racing.pickUp(), refused(400, 'access_denied'));
    assert.deepEqual([before.keys, before.grants], [[], [{ site_id: siteId, service: 'ship', revoked: 1, revoked_by: 'owner' }]]);
    t.diagnostic(`Disconnect during Approve -> refused; ${await assertNothingWritten(runtime, before, 'racing')}`);
    t.diagnostic(`disconnected key -> ${await assertNoShipPass(runtime, third, siteId, refused(401, 'invalid_store_key'))}`);

    // Disconnected after Approve and before the key was picked up.
    const approved = await runtime.start('ship', site); assert.equal(await approved.approve(owner), approved.callback);
    assert.equal((await runtime.disconnect(owner, siteId, 'ship')).status, 303); before = await stored(runtime);
    assert.deepEqual(await approved.pickUp(), refused(400, 'access_denied'));
    t.diagnostic(`Disconnect before pickup -> 400 access_denied; ${await assertNothingWritten(runtime, before, 'late pickup')}`);
    assert.deepEqual(before.keys, []);
  });
});

test('Finish setup refused after its own approval returns nothing, cannot be picked up later, and takes back only the grant it made', async t => {
  await withPersist('dk-ship-finish-', async (persistTo, live) => {
    const runtime = live.runtime = await startProductionEntry({ persistTo });
    const site = 'https://finish-refused.example.test', owner = await runtime.signIn('finish-refused-owner@example.test');
    const connect = async service => {
      const c = await runtime.start(service, site); assert.equal(await c.approve(owner), c.callback);
      const picked = await c.pickUp(); assert.equal(picked.status, 200); return { siteId: c.siteId, key: picked.body.store_key };
    };
    const { siteId } = await connect('commerce');
    const paymentsGrant = async () => (await stored(runtime)).grants.filter(row => row.service === 'payments').map(row => row.revoked);
    /**
     * Payments' Finish setup, with the owner's Disconnect of Commerce landing after its approval and before
     * its pickup. Both happen inside one request, so a local D1 trigger writes that Disconnect's rows
     * (disconnectPlugin in src/account/store-passes.ts) as the approval commits, and notes the grant it saw.
     */
    await runtime.rows('CREATE TABLE synthetic_seen (connection_id TEXT, payments_on INTEGER)');
    const answers = [], later = []; // every answer the two refused attempts ever got
    const refusedFinish = async () => {
      const c = await runtime.start('payments', site);
      await runtime.rows(`CREATE TRIGGER synthetic_disconnect AFTER UPDATE OF status ON dinkuskit_store_connection
        WHEN NEW.connection_id = '${c.id}' AND NEW.status = 'approved' BEGIN
          INSERT INTO synthetic_seen SELECT NEW.connection_id, COUNT(*) FROM dinkuskit_service_grant WHERE site_id = '${siteId}' AND service = 'payments' AND revoked = 0;
          DELETE FROM dinkuskit_plugin_key WHERE site_id = '${siteId}' AND plugin = 'commerce';
          INSERT INTO dinkuskit_plugin_disconnect VALUES ('${siteId}', 'commerce', unixepoch());
        END`);
      const answer = await c.finish();
      await runtime.rows('DROP TRIGGER synthetic_disconnect');
      assert.deepEqual(answer, refused(409, 'connect_commerce_first'), 'no key and no pass in the answer');
      assert.deepEqual(await runtime.rows('SELECT payments_on FROM synthetic_seen WHERE connection_id = ?', c.id), [{ payments_on: 1 }], 'it had been approved, with Payments on');
      assert.deepEqual(await runtime.rows('SELECT status, redeemed_at FROM dinkuskit_store_connection WHERE connection_id = ?', c.id), [{ status: 'denied', redeemed_at: null }]);
      assert.deepEqual((await stored(runtime)).keys, []);
      answers.push(answer);
      return c;
    };
    /** Once Commerce is back, neither route brings the refused attempt back to life. */
    const staysRefused = async c => {
      await connect('commerce'); const before = await stored(runtime);
      const picked = await c.pickUp(), again = await c.finish(); later.push(picked, again);
      assert.deepEqual(picked, refused(400, 'access_denied')); assert.deepEqual(again, refused(400, 'not_pending'));
      return assertNothingWritten(runtime, before, 'later pickup');
    };

    assert.deepEqual(await paymentsGrant(), []);
    const first = await refusedFinish(), afterFirst = await paymentsGrant();
    assert.deepEqual(afterFirst, [], 'the grant this attempt made is gone');
    t.diagnostic('Finish setup, Commerce disconnected after its approval -> 409 connect_commerce_first; keysReturned=0 passesIssued=0 keysWritten=0');
    t.diagnostic('no Payments grant before; paymentsGrants: 1 at approval -> 0 after the refusal');
    t.diagnostic(`Commerce reconnected, refused attempt picked up -> 400 access_denied, finished again -> 400 not_pending; ${await staysRefused(first)}`);

    // Payments connected with the owner's Approve, then uninstalled: its key goes, the owner's grant stays.
    const { key } = await connect('payments');
    assert.deepEqual(await runtime.cancel(key, siteId), { status: 200, body: { cancelled: true } });
    assert.deepEqual(await paymentsGrant(), [0]);
    const second = await refusedFinish(), afterSecond = await paymentsGrant();
    assert.deepEqual(afterSecond, [0], 'the grant the owner gave is kept');
    t.diagnostic('same refusal over a grant the owner already gave -> 409 connect_commerce_first; paymentsGrants: 1 before -> 1 after');
    t.diagnostic(`Commerce reconnected, refused attempt picked up -> 400 access_denied, finished again -> 400 not_pending; ${await staysRefused(second)}`);

    const all = [...answers, ...later], holding = field => all.filter(answer => field in answer.body).length;
    const summary = [
      `returnedKey=${holding('store_key') ? 'REDACTED' : 'none'}`, `passesIssued=${holding('access_token')}`,
      `laterPickupAfterCommerceReconnect=${later.length === 4 && later.every(answer => answer.status === 400) ? 'refused' : 'ALLOWED'}`,
      `attemptGrantDeleted=${afterFirst.length === 0}`, `existingGrantPreserved=${afterSecond.length === 1 && afterSecond[0] === 0}`,
    ].join(' ');
    assert.equal(summary, 'returnedKey=none passesIssued=0 laterPickupAfterCommerceReconnect=refused attemptGrantDeleted=true existingGrantPreserved=true');
    t.diagnostic(`both refused attempts -> ${summary}`);

    // With nothing in the way, a fresh Finish setup works, so the refusals above are the Disconnect's.
    const joined = await (await runtime.start('payments', site)).finish(); assert.equal(joined.status, 200);
    assert.equal((await runtime.trade(joined.body.store_key, siteId, 'payments:checkout', 'dinkus-payments')).status, 200);
    t.diagnostic('fresh Finish setup with Commerce connected -> 200, its key trades for payments:checkout');
  });
});

test('stores connected before this change keep their keys, grants and settings, and Ship\'s key gains ship:orders with no reconnect', async t => {
  await withPersist('dk-ship-upgrade-', async (persistTo, live) => {
    // The rows the Worker before this change leaves behind; its schema, 16, is still the current one.
    const site = 'https://before-ship.example.test', gone = 'https://before-gone.example.test';
    const keys = Object.fromEntries(['commerce', 'payments', 'ship', 'goneCommerce', 'goneShip'].map(name => [name, newStoreKey()]));
    const key = (siteId, plugin, value) => `INSERT INTO dinkuskit_plugin_key (site_id,plugin,key_hash,created_by_user_id,created_at,last_used_at,window_start,window_count) VALUES ('${siteId}','${plugin}','${sha256(value)}','before-user',2,3,0,1);`;
    const redeemed = (id, siteId, origin, service, status = 'redeemed') => `INSERT INTO dinkuskit_store_connection
      (connection_id,client_id,service,site_id,site_origin,callback_uri,code_challenge,challenge,expires_at,interval_seconds,status,account_subject,consented_at,redeemed_at,created_at,organization_id,protocol_version)
      VALUES ('${id}','dinkus-${service}-emdash','${service}','${siteId}','${origin}','${origin}/_emdash/admin/plugins/synthetic','synthetic','synthetic',600000,5,'${status}','before-subject',2,2,1,'before-org',2);`;
    const directory = 'migrations/merchant', files = (await readdir(directory)).filter(file => file.endsWith('.sql')).sort();
    assert.equal(files.length, 16, 'a new migration needs its own upgrade proof');
    const seed = join(persistTo, 'before.sql');
    await writeFile(seed, [...await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))), `
      INSERT INTO "user" (id,name,email,emailVerified,createdAt,updatedAt) VALUES ('before-user','Synthetic','before-owner@example.test',1,1,1);
      INSERT INTO dinkuskit_account (user_id,subject,created_at,updated_at) VALUES ('before-user','before-person',1,1);
      INSERT INTO dinkuskit_organization (organization_id,name,status,owner_user_id,authority_subject,admission_status,created_by_user_id,created_at,updated_at)
        VALUES ('before-org','Before Goods','active','before-user','before-subject','admitted','before-user',1,1);
      INSERT INTO dinkuskit_membership VALUES ('before-org','before-user','owner','active','[]',1,1);
      INSERT INTO dinkuskit_user_selection VALUES ('before-user','before-org',1);
      INSERT INTO dinkuskit_store_identity VALUES ('before-site','${site}','before-subject',1), ('before-gone','${gone}','before-subject',1);
      ${redeemed('before-1', 'before-site', site, 'commerce')} ${redeemed('before-2', 'before-site', site, 'payments')} ${redeemed('before-3', 'before-site', site, 'ship')}
      ${redeemed('before-4', 'before-gone', gone, 'commerce')} ${redeemed('before-5', 'before-gone', gone, 'ship')}
      ${key('before-site', 'commerce', keys.commerce)} ${key('before-site', 'payments', keys.payments)} ${key('before-site', 'ship', keys.ship)} ${key('before-gone', 'commerce', keys.goneCommerce)}
      INSERT INTO dinkuskit_service_grant (site_id,service,revoked,granted_at,revoked_at,revoked_by) VALUES
        ('before-site','payments',0,2,NULL,NULL), ('before-site','ship',0,2,NULL,NULL), ('before-gone','ship',1,2,4,'owner');
      INSERT INTO dinkuskit_plugin_disconnect VALUES ('before-gone','ship',4);
      INSERT INTO dinkuskit_commerce_settings (site_id,shipping_mode,shipping_minor,shipping_revision,live,updated_by_user_id,updated_at,shipping_free_over_minor)
        VALUES ('before-site','flat',450,3,0,'before-user',2,5000);`].join('\n'), { mode: 0o600 });
    const loaded = spawnSync('node_modules/.bin/wrangler', ['d1', 'execute', 'dinkuskit-merchant-local', '--local', '--persist-to', persistTo, '--config', 'wrangler.jsonc', '--file', seed, '--yes'], { encoding: 'utf8' });
    assert.equal(loaded.status, 0, loaded.stderr || loaded.stdout);

    const runtime = live.runtime = await startProductionEntry({ persistTo });
    // Everything except a key's use counters, which every trade moves.
    const everything = async () => Object.fromEntries(await Promise.all(Object.entries({
      dinkuskit_schema_migrations: '*', dinkuskit_organization: '*', dinkuskit_membership: '*', dinkuskit_store_identity: '*', dinkuskit_store_connection: '*',
      dinkuskit_service_grant: '*', dinkuskit_commerce_settings: '*', dinkuskit_plugin_disconnect: '*', dinkuskit_plugin_key: 'site_id, plugin, key_hash, created_by_user_id, created_at',
    }).map(async ([table, columns]) => [table, await runtime.rows(`SELECT ${columns} FROM ${table} ORDER BY 1, 2`)])));
    const before = await everything();
    assert.deepEqual([before.dinkuskit_store_identity.length, before.dinkuskit_plugin_key.length, before.dinkuskit_service_grant.length, before.dinkuskit_store_connection.length], [2, 4, 3, 5]);

    // Ship's key, untouched since before the change, now trades for ship:orders as well.
    for (const pass of SHIP_PASSES) { assert.equal((await runtime.trade(keys.ship, 'before-site', ...pass)).status, 200, pass[0]); t.diagnostic(`existing Ship key -> ${pass[0]} -> 200, no reconnect`); }
    for (const [name, ...pass] of [['commerce', 'ship:orders', 'dinkus-ship'], ['commerce', 'payments:checkout', 'dinkus-payments'], ['payments', 'payments:checkout', 'dinkus-payments']]) {
      assert.equal((await runtime.trade(keys[name], 'before-site', ...pass)).status, 200); t.diagnostic(`existing ${name} key -> ${pass[0]} -> 200`);
    }
    // Checkout settings, as Commerce reads them.
    runtime.payments.set('before-site', { state: 'ready', bindingRef: 'bind_before', connectionEvidence: { provider: 'stripe', accountRef: 'acct_1Before' } });
    const pass = (await runtime.trade(keys.commerce, 'before-site', 'commerce:settings', 'dinkuskit')).body.access_token;
    const settings = await (await request(runtime, new Map(), '/api/commerce-settings?shipping=free-over', { headers: { authorization: `Bearer ${pass}` } })).json();
    assert.deepEqual([settings.commerceOrigin, settings.mode, settings.bindingRef, settings.ship.audience], [site, 'test', 'bind_before', 'dinkus-ship']);
    assert.deepEqual([settings.shipping.revision, settings.shipping.amount.minor, settings.shipping.freeOver.minor], [3, '450', '5000']);
    t.diagnostic('existing checkout settings -> 200, flat 450 over 5000, revision 3');
    // The existing owner still signs in and sees the store as it was.
    const owner = await runtime.signIn('before-owner@example.test', 'sign-in');
    const page = await (await request(runtime, owner, '/account/sites?store=before-site&tab=plugins')).text();
    for (const plugin of ['Commerce', 'Payments', 'Ship']) assert.match(page, new RegExp(`${plugin} plugin: connected`));

    // The store whose owner disconnected Ship before the change stays disconnected.
    t.diagnostic(`Ship key disconnected before the change -> ${await assertNoShipPass(runtime, keys.goneShip, 'before-gone', refused(401, 'invalid_store_key'))}`);
    assert.deepEqual(await runtime.trade(keys.goneCommerce, 'before-gone', 'ship:orders', 'dinkus-ship'), refused(403, 'service_not_enabled'));
    assert.deepEqual(await everything(), before);
    t.diagnostic('stores=2 keys=4 grants=3 connections=5 settings=1 -> every row unchanged');
    assert.deepEqual(await (await runtime.start('ship', gone)).finish(), refused(409, 'owner_approval_required'));
    t.diagnostic('its Finish setup -> 409 owner_approval_required');
  });
});
