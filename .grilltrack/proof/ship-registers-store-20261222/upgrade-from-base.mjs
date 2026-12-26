// The Worker built from the commit before this change writes the rows through its own routes; the
// Worker built from this checkout then opens the same local D1. Both run their unmodified
// production entry (tests/helpers/production-entry.mjs). Prints no key, pass or secret.
//
//   node --experimental-strip-types <this file> <dist/server built from the earlier commit>
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProductionEntry } from '../../../tests/helpers/production-entry.mjs';

const serverDir = process.argv[2]; assert.ok(serverDir, 'pass the earlier build\'s dist/server');
const site = 'https://upgrade-ship.example.test', gone = 'https://upgrade-gone.example.test';
const TABLES = {
  dinkuskit_schema_migrations: '*', dinkuskit_organization: '*', dinkuskit_membership: '*', dinkuskit_store_identity: '*', dinkuskit_store_connection: '*',
  dinkuskit_service_grant: '*', dinkuskit_commerce_settings: '*', dinkuskit_plugin_disconnect: '*',
  // Every column except the use counters, which each trade moves.
  dinkuskit_plugin_key: 'site_id, plugin, key_hash, created_by_user_id, created_at',
};
const snapshot = async runtime => Object.fromEntries(await Promise.all(Object.entries(TABLES)
  .map(async ([table, columns]) => [table, await runtime.rows(`SELECT ${columns} FROM ${table} ORDER BY 1, 2`)])));
const counts = rows => Object.entries(rows).map(([table, list]) => `${table.replace('dinkuskit_', '')}=${list.length}`).join(' ');
const answer = ({ status, body }) => `${status} ${body.error ?? 'pass issued'}`;

const persistTo = await mkdtemp(join(tmpdir(), 'dk-upgrade-from-base-')); let runtime;
try {
  runtime = await startProductionEntry({ persistTo, serverDir });
  const owner = await runtime.signIn('upgrade-owner@example.test');
  const first = await runtime.start('ship', site); assert.deepEqual([first.status, first.body], [409, { error: 'connect_commerce_first' }]);
  console.log(`before  Ship connects a new store        -> ${answer(first)}`);
  const connect = async (service, origin) => {
    const c = await runtime.start(service, origin); assert.equal(await c.approve(owner), c.callback);
    const picked = await c.pickUp(); assert.equal(picked.status, 200); return { siteId: c.siteId, key: picked.body.store_key };
  };
  const commerce = await connect('commerce', site); await connect('payments', site); const ship = await connect('ship', site);
  await connect('commerce', gone); const goneShip = await connect('ship', gone);
  assert.equal((await runtime.disconnect(owner, goneShip.siteId, 'ship')).status, 303);
  await runtime.form(owner, '/account/sites', { action: 'checkout_settings', site_id: ship.siteId, shipping_mode: 'flat', shipping_amount: '4.50', shipping_free_over: '50', payments_mode: 'test' });
  const trade = (key, siteId, scope) => runtime.trade(key, siteId, scope, 'dinkus-ship');
  const report = async (label, expected) => {
    const results = [await trade(ship.key, ship.siteId, 'ship:admin'), await trade(ship.key, ship.siteId, 'ship:orders'), await trade(commerce.key, ship.siteId, 'ship:orders'), await trade(goneShip.key, goneShip.siteId, 'ship:orders')];
    ['Ship key, ship:admin', 'Ship key, ship:orders', 'Commerce key, ship:orders', 'disconnected Ship key, ship:orders'].forEach((name, i) => console.log(`${label}  ${name.padEnd(32)} -> ${answer(results[i])}`));
    assert.deepEqual(results.map(r => r.status), expected);
  };
  await report('before', [200, 403, 200, 401]);
  const before = await snapshot(runtime); assert.equal(before.dinkuskit_commerce_settings.length, 1);
  console.log(`before  rows ${counts(before)}`);

  await runtime.stop();
  runtime = await startProductionEntry({ persistTo, from: runtime });
  await report('after ', [200, 200, 200, 401]);
  const after = await snapshot(runtime); assert.deepEqual(after, before);
  console.log(`after   rows ${counts(after)}`);
  console.log('after   every row identical, no new connection, no new key');
} finally { await runtime?.stop(); await rm(persistTo, { recursive: true, force: true }); }
