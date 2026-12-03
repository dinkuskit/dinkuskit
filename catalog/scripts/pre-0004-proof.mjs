#!/usr/bin/env node
/**
 * Runs the catalog Worker as it is built for Cloudflare, inside the Workers runtime on
 * this machine, against a catalog database holding only migrations 0001-0003 (the state
 * before migration 0004 lands). The built Worker must keep reading stores and answering
 * there: no statement names the refresh-ordering table or columns the older database
 * does not have yet.
 *
 * Real here: the bundled Worker, its HTTP address, its timer, both D1 databases with
 * the repository's own migrations (0001-0003 for the catalog), and the rate limits.
 * Stand-ins: the two stores (their feeds are served to the Worker's outbound requests)
 * and the clock for staleness (the stored read time is moved back).
 *
 *   npm run proof:catalog-pre-0004
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../..', import.meta.url));
const ADDRESS = 'https://catalog.dinkuskit.com/api/ucp/mcp';
const ALPHA = 'https://alpha-outfitters.example', BETA = 'https://beta-goods.example';
const CATALOG_MIGRATIONS = ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql'];

const usd = minor => ({ currency: 'USD', minor: String(minor), formatted: `$${(minor / 100).toFixed(2)} USD` });
const feed = (origin, storeName, products) => ({
  schema: 'dinkuskit.commerce.agent-catalog-feed/v1', storeName, siteOrigin: origin, products,
  policies: [{ slug: 'returns', title: 'Returns', url: `${origin}/returns` }],
});
const hat = (origin, title, price) => ({
  id: 'hat', sku: 'HAT', title, canonicalUrl: `${origin}/products/hat`, description: 'A warm wool hat.', price: usd(price),
  availability: { status: 'in_stock', sellable: true }, brand: 'Northpeak', gtin: '4006381333931',
});
const tee = origin => ({
  id: 'tee', sku: 'TEE', title: 'Trail Tee', canonicalUrl: `${origin}/products/tee`, description: 'Soft cotton tee.', availability: { status: 'in_stock', sellable: true },
  variants: { productId: 'tee', options: [], members: [['Blue', 'S'], ['Red', 'M']].map(([color, size]) => ({
    catalogItemId: `tee-${color}-${size}`.toLowerCase(), price: usd(1800), availability: { status: 'in_stock', sellable: true },
    selections: [{ optionLabel: 'Color', valueLabel: color }, { optionLabel: 'Size', valueLabel: size }],
  })) },
});
const feeds = {
  [ALPHA]: feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500), tee(ALPHA)]),
  [BETA]: feed(BETA, 'Beta Goods', [hat(BETA, 'Northpeak Wool Hat', 2300)]),
};

const statements = sql => sql.replace(/^\s*--.*$/gm, '').split(/;\s*(?:\n|$)/).map(text => text.trim()).filter(Boolean);
async function migrate(db, directory, files) {
  for (const file of files ?? (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    for (const sql of statements(await readFile(join(directory, file), 'utf8'))) await db.prepare(sql).run();
  }
}
async function insert(db, table, values) {
  const columns = (await db.prepare(`PRAGMA table_info("${table}")`).all()).results;
  const row = { ...values };
  for (const column of columns) {
    if (column.name in row || !column.notnull || column.dflt_value !== null) continue;
    row[column.name] = /INT|DATE|TIME/i.test(column.type) ? 1 : `${table}-${column.name}-${values.site_id ?? values.user_id ?? values.id ?? 'x'}`;
  }
  const names = Object.keys(row);
  await db.prepare(`INSERT INTO "${table}" (${names.map(name => `"${name}"`).join(',')}) VALUES (${names.map(() => '?').join(',')})`).bind(...Object.values(row)).run();
}

const outDir = await mkdtemp(join(tmpdir(), 'dinkuskit-catalog-pre-0004-'));
let mf;
const failures = [];
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (!pass) failures.push(label);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}\n      ${JSON.stringify(actual)}${pass ? '' : `\n      expected ${JSON.stringify(expected)}`}`);
};
try {
  execFileSync(join(root, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', outDir, '-c', join(root, 'catalog/wrangler.jsonc')], { cwd: root, stdio: 'pipe' });
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'dinkuskit-catalog', modules: true, modulesRoot: outDir, scriptPath: join(outDir, 'worker.js'), compatibilityDate: '2026-09-29',
      d1Databases: { CATALOG_DB: 'catalog', MERCHANT_DB: 'merchant' },
      ratelimits: {
        NAMED_AGENT_LIMIT: { namespace_id: '2001', simple: { limit: 50, period: 10 } },
        UNNAMED_AGENT_LIMIT: { namespace_id: '2002', simple: { limit: 30, period: 60 } },
      },
      outboundService(request) {
        const url = new URL(request.url), body = feeds[url.origin];
        if (url.pathname !== '/feeds/agent-catalog.json' || !body) return new Response('unavailable', { status: 503 });
        return Response.json(body);
      },
    }],
  }));
  const catalogDb = await mf.getD1Database('CATALOG_DB'), merchantDb = await mf.getD1Database('MERCHANT_DB');
  await migrate(catalogDb, join(root, 'catalog/migrations'), CATALOG_MIGRATIONS);
  await migrate(merchantDb, join(root, 'migrations/merchant'));
  const connect = async (name, origin) => {
    await insert(merchantDb, 'user', { id: `user-${name}`, email: `${name}@example.test` });
    await insert(merchantDb, 'dinkuskit_account', { user_id: `user-${name}`, subject: `sub-${name}`, disabled: 0 });
    await insert(merchantDb, 'dinkuskit_organization', { organization_id: `org-${name}`, owner_user_id: `user-${name}`, authority_subject: `sub-${name}`, status: 'active', admission_status: 'admitted' });
    await insert(merchantDb, 'dinkuskit_membership', { organization_id: `org-${name}`, user_id: `user-${name}`, role: 'owner', status: 'active' });
    await insert(merchantDb, 'dinkuskit_store_identity', { site_id: `site-${name}`, site_origin: origin, account_subject: `sub-${name}` });
    await insert(merchantDb, 'dinkuskit_plugin_key', { site_id: `site-${name}`, plugin: 'payments' });
    await insert(merchantDb, 'dinkuskit_service_grant', { site_id: `site-${name}`, service: 'ship', revoked: 0 });
    await insert(merchantDb, 'dinkuskit_commerce_settings', { site_id: `site-${name}`, shipping_mode: 'free', live: 1 });
  };
  for (const [name, origin] of [['alpha', ALPHA], ['beta', BETA]]) await connect(name, origin);
  const schema = async () => {
    const columns = (await catalogDb.prepare('PRAGMA table_info(catalog_store)').all()).results.map(column => column.name);
    const tables = (await catalogDb.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_store_seq'`).all()).results.map(row => row.name);
    return { orderingColumns: columns.filter(name => name === 'refresh_seq' || name === 'accepted_seq'), orderingTables: tables };
  };

  const worker = await mf.getWorker();
  const timer = () => worker.scheduled({ cron: '*/5 * * * *' });
  let address = 0;
  const post = body => mf.dispatchFetch(ADDRESS, {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `192.0.2.${(address += 1)}` }, body: JSON.stringify(body),
  });
  const tool = async (name, catalog) => (await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { catalog } } })).json()).result.structuredContent;
  const sellers = product => (product?.variants ?? []).map(variant => `${variant.seller.name} ${variant.price.amount}`);
  const search = async () => (await tool('search_catalog', { query: 'wool hat', filters: { available: false } })).products;
  const lookup = async id => sellers((await tool('lookup_catalog', { ids: [id] })).products[0]);
  const detail = async id => { const answer = await tool('get_product', { id }); return answer.product ? sellers(answer.product) : answer.messages[0].code; };
  const offers = async () => (await catalogDb.prepare('SELECT COUNT(*) AS n FROM catalog_offer').first()).n;
  const storeRow = async siteId => catalogDb.prepare('SELECT feed_hash IS NOT NULL AS has_hash, validated_at IS NOT NULL AS has_read, last_error FROM catalog_store WHERE site_id = ?').bind(siteId).first();

  console.log('\n== 1. The catalog database holds migrations 0001-0003 only ==');
  check('no refresh-ordering columns or table exist yet', await schema(), { orderingColumns: [], orderingTables: [] });
  check('before the first read the catalog is empty', (await search()).length, 0);

  console.log('\n== 2. The timer reads every listed store on the older schema ==');
  await timer();
  const product = (await search())[0], productId = product.id;
  const betaVariant = product.variants.find(variant => variant.seller.name === 'Beta Goods').id;
  check('search: one product, both stores, lowest price first', sellers(product), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  check('the three store products are stored', await offers(), 3);
  check('both store rows hold a feed hash and a good read time', [await storeRow('site-alpha'), await storeRow('site-beta')], [
    { has_hash: 1, has_read: 1, last_error: null }, { has_hash: 1, has_read: 1, last_error: null },
  ]);
  check('lookup_catalog by product id', await lookup(productId), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  await timer();
  check('a second timed read of the same feeds still answers', sellers((await search())[0]), ['Beta Goods 2300', 'Alpha Outfitters 2500']);

  console.log('\n== 3. Full product detail re-reads a due store first ==');
  feeds[BETA].products[0].price = usd(1999);
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 60').run();
  check('search still holds the last read', sellers((await search())[0]), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  check('get_product reads the store again first', await detail(productId), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 4. An empty feed clears the store, and the store returns ==');
  feeds[BETA].products = [];
  await timer();
  check('search after the empty feed', sellers((await search())[0]), ['Alpha Outfitters 2500']);
  check('the Beta variant id an agent kept', await lookup(betaVariant), []);
  feeds[BETA].products = [hat(BETA, 'Northpeak Wool Hat', 1999)];
  await timer();
  check('restored, the store returns with the next read', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 5. A store that stops answering is recorded, then expires ==');
  feeds[ALPHA] = null;
  await catalogDb.prepare("UPDATE catalog_store SET validated_at = validated_at - 300 WHERE site_id = 'site-alpha'").run();
  await timer();
  check('the failed read is recorded on the older schema', (await storeRow('site-alpha')).last_error, 'feed_status_503');
  check('inside ten minutes the last good products stay', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);
  await catalogDb.prepare("UPDATE catalog_store SET validated_at = validated_at - 301 WHERE site_id = 'site-alpha'").run();
  check('ten minutes after its last good read, search leaves it out', sellers((await search())[0]), ['Beta Goods 1999']);
  feeds[ALPHA] = feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500), tee(ALPHA)]);
  await timer();
  check('answering again, the store returns', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 6. The schema stayed at migrations 0001-0003 through every path ==');
  check('still no refresh-ordering columns or table', await schema(), { orderingColumns: [], orderingTables: [] });
} finally {
  await mf?.dispose();
  await rm(outDir, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nEvery check passed.');
process.exit(failures.length ? 1 : 0);
