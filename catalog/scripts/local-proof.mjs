#!/usr/bin/env node
/**
 * Runs the catalog Worker as it is built for Cloudflare, inside the Workers runtime on
 * this machine, and walks through what an agent sees: a listed store reaching search,
 * then each way a store leaves (owner's switch, operator cut-off, checkout back in test
 * mode, Payments disconnect, a store that stops answering) and the same product ids asked for again.
 *
 * Real here: the bundled Worker, its HTTP address, its timer, both D1 databases with
 * the repository's own migrations, and the rate limits. Stand-ins: the two stores (their
 * feeds are served to the Worker's outbound requests) and the clock for "ten minutes
 * later" (the stored read time is moved back). Workers AI and Vectorize have no local
 * form, so this run answers by words and says so.
 *
 *   npm run proof:catalog
 */
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const root = fileURLToPath(new URL('../..', import.meta.url));
const ADDRESS = 'https://catalog.dinkuskit.com/api/ucp/mcp';
const ALPHA = 'https://alpha-outfitters.example', BETA = 'https://beta-goods.example', PLAYGROUND = 'https://playground.example';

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
  variants: { productId: 'tee', options: [], members: [['Blue', 'S'], ['Blue', 'M'], ['Red', 'M']].map(([color, size]) => ({
    catalogItemId: `tee-${color}-${size}`.toLowerCase(), price: usd(1800), availability: { status: 'in_stock', sellable: true },
    selections: [{ optionLabel: 'Color', valueLabel: color }, { optionLabel: 'Size', valueLabel: size }],
  })) },
});
/** What each store's feed address answers right now; `null` is a store that is down. */
const feeds = {
  [ALPHA]: feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500), tee(ALPHA)]),
  [BETA]: feed(BETA, 'Beta Goods', [hat(BETA, 'Northpeak Wool Hat', 2300)]),
  [PLAYGROUND]: feed(PLAYGROUND, 'Playground', [hat(PLAYGROUND, 'Test Hat', 100)]),
};

const statements = sql => sql.replace(/^\s*--.*$/gm, '').split(/;\s*(?:\n|$)/).map(text => text.trim()).filter(Boolean);
async function migrate(db, directory) {
  for (const file of (await readdir(directory)).filter(name => name.endsWith('.sql')).sort()) {
    for (const sql of statements(await readFile(join(directory, file), 'utf8'))) await db.prepare(sql).run();
  }
}
/** Inserts a row, filling the table's other required columns with plain values. */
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

const outDir = await mkdtemp(join(tmpdir(), 'dinkuskit-catalog-'));
let mf;
const failures = [];
const check = (label, actual, expected) => {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (!pass) failures.push(label);
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${label}\n      ${JSON.stringify(actual)}${pass ? '' : `\n      expected ${JSON.stringify(expected)}`}`);
};
try {
  execFileSync(join(root, 'node_modules/.bin/wrangler'), ['deploy', '--dry-run', '--outdir', outDir, '-c', join(root, 'catalog/wrangler.jsonc')], { cwd: root, stdio: 'pipe' });
  let alphaGate = null;
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'dinkuskit-catalog', modules: true, modulesRoot: outDir, scriptPath: join(outDir, 'worker.js'), compatibilityDate: '2026-09-29',
      d1Databases: { CATALOG_DB: 'catalog', MERCHANT_DB: 'merchant' },
      ratelimits: {
        NAMED_AGENT_LIMIT: { namespace_id: '2001', simple: { limit: 50, period: 10 } },
        UNNAMED_AGENT_LIMIT: { namespace_id: '2002', simple: { limit: 30, period: 60 } },
      },
      bindings: { CATALOG_EXCLUDED_ORIGINS: PLAYGROUND },
      outboundService(request) {
        const url = new URL(request.url), body = feeds[url.origin];
        if (url.pathname !== '/feeds/agent-catalog.json' || !body) return new Response('unavailable', { status: 503 });
        if (url.origin === ALPHA && alphaGate && !alphaGate.entered) {
          alphaGate.entered = true;
          const captured = body;
          return alphaGate.promise.then(() => Response.json(captured));
        }
        return Response.json(body);
      },
    }],
  }));
  const catalogDb = await mf.getD1Database('CATALOG_DB'), merchantDb = await mf.getD1Database('MERCHANT_DB');
  await migrate(catalogDb, join(root, 'catalog/migrations'));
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
  for (const [name, origin] of [['alpha', ALPHA], ['beta', BETA], ['playground', PLAYGROUND]]) await connect(name, origin);

  const worker = await mf.getWorker();
  const timer = () => worker.scheduled({ cron: '*/5 * * * *' });
  let address = 0;
  const post = (body, from) => mf.dispatchFetch(ADDRESS, {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': from ?? `192.0.2.${(address += 1)}` }, body: JSON.stringify(body),
  });
  const tool = async (name, catalog) => (await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { catalog } } })).json()).result.structuredContent;
  const sellers = product => (product?.variants ?? []).map(variant => `${variant.seller.name} ${variant.price.amount}`);
  const search = async () => (await tool('search_catalog', { query: 'wool hat', filters: { available: false } })).products;
  const lookup = async id => sellers((await tool('lookup_catalog', { ids: [id] })).products[0]);
  const detail = async id => { const answer = await tool('get_product', { id }); return answer.product ? sellers(answer.product) : answer.messages[0].code; };

  console.log('\n== 1. Listed stores reach the public agent address ==');
  const profile = await (await mf.dispatchFetch('https://catalog.dinkuskit.com/.well-known/ucp')).json();
  check('the UCP profile names the agent address', profile.ucp.services['dev.ucp.shopping'][0].endpoint, ADDRESS);
  const tools = await (await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
  check('the three catalog tools are offered', tools.result.tools.map(entry => entry.name), ['search_catalog', 'lookup_catalog', 'get_product']);
  check('before the first read the catalog is empty', (await search()).length, 0);
  await timer();
  const first = await tool('search_catalog', { query: 'wool hat' });
  const product = first.products[0], productId = product.id;
  const alphaVariant = product.variants.find(variant => variant.seller.name === 'Alpha Outfitters').id;
  const betaVariant = product.variants.find(variant => variant.seller.name === 'Beta Goods').id;
  check('search: one product, both stores, lowest price first; the playground store is never listed', sellers(product), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  check('with no model bound the answer says it matched words only', first.messages.map(entry => entry.code), ['meaning_search_unavailable']);
  check('lookup_catalog by product id', await lookup(productId), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  const withinBudget = await tool('lookup_catalog', { ids: [productId, alphaVariant], filters: { price: { max: 2300 } } });
  check('lookup price keeps the product and seller in budget', sellers(withinBudget.products[0]), ['Beta Goods 2300']);
  check('lookup price does not substitute a cheaper seller for an exact id', withinBudget.messages, [{ type: 'info', code: 'not_found', content: alphaVariant }]);
  const overMinimum = (await tool('lookup_catalog', { ids: [productId], filters: { price: { min: 2400 } } })).products[0];
  check('lookup price uses the matching seller for the link and count',
    { sellers: sellers(overMinimum), url: overMinimum.url, sellerCount: overMinimum.metadata.seller_count },
    { sellers: ['Alpha Outfitters 2500'], url: `${ALPHA}/products/hat`, sellerCount: 1 });
  check('get_product by product page address', await detail(`${ALPHA}/products/hat`), ['Beta Goods 2300', 'Alpha Outfitters 2500']);

  const teeProduct = (await tool('search_catalog', { query: 'tee' })).products[0];
  const redTee = teeProduct.variants.find(variant => variant.title === 'Red / M').id;
  const opened = (await tool('get_product', { id: redTee })).product;
  check('get_product by one variant id opens on that variant and still knows the other colour', { selected: opened.selected.map(pick => pick.label), colours: opened.options.find(option => option.name === 'Color').values.map(value => `${value.label}:${value.exists}`) }, { selected: ['Red', 'M'], colours: ['Blue:true', 'Red:true'] });
  const blue = (await tool('get_product', { id: redTee, selected: [{ name: 'Color', label: 'Blue' }] })).product;
  check('and switching to the other colour from there works', blue.variants.map(variant => variant.title), ['Blue / S', 'Blue / M']);
  const photo = await tool('search_catalog', { query: 'wool hat', like: [{ image: { content_type: 'image/jpeg', data: 'AAAA' } }] });
  check('a photo with words, when looks cannot be matched, still matches the words only', { titles: photo.products.map(entry => entry.title), said: photo.messages.map(entry => entry.code) }, { titles: ['Northpeak Wool Hat'], said: ['similarity_search_unavailable'] });

  console.log('\n== 1b. A shop list past the database parameter limit still searches ==');
  const ghostShops = count => Array.from({ length: count }, (_, index) => `site-ghost-${index}`);
  const searched = async catalog => {
    const response = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { catalog } } });
    return { status: response.status, answer: (await response.json()).result.structuredContent };
  };
  const brief = ({ status, answer }) => ({ status, titles: answer.products.map(entry => entry.title).sort(), total: answer.pagination.total_count });
  check('101 shop ids, none of them selling the tee', brief(await searched({ query: 'tee', filters: { shops: [...ghostShops(100), 'site-beta'] } })), { status: 200, titles: [], total: 0 });
  check('1,000 shop ids, the matching seller last', brief(await searched({ query: 'tee', filters: { shops: [...ghostShops(999), 'site-alpha'] } })), { status: 200, titles: ['Trail Tee'], total: 1 });
  check('1,000 shop ids, none of them a seller', brief(await searched({ query: 'hat', filters: { shops: ghostShops(1000) } })), { status: 200, titles: [], total: 0 });
  const bothShops = [...ghostShops(998), 'site-alpha', 'site-beta'];
  check('1,000 shop ids and no words: every buyable product', brief(await searched({ filters: { shops: bothShops } })), { status: 200, titles: ['Northpeak Wool Hat', 'Trail Tee'], total: 2 });
  check('the long shop list beside a price bound', brief(await searched({ filters: { shops: bothShops, price: { max: 1900 } } })), { status: 200, titles: ['Trail Tee'], total: 1 });
  const pageOne = (await searched({ filters: { shops: bothShops }, pagination: { limit: 1 } })).answer;
  const pageTwo = (await searched({ filters: { shops: bothShops }, pagination: { limit: 1, cursor: pageOne.pagination.cursor } })).answer;
  check('paging through the long shop list', { first: [pageOne.products.length, pageOne.pagination.has_next_page, pageOne.pagination.total_count], second: [pageTwo.products.length, pageTwo.pagination.has_next_page, pageTwo.pagination.total_count], different: pageOne.products[0].id !== pageTwo.products[0].id },
    { first: [1, true, 2], second: [1, false, 2], different: true });

  console.log('\n== Exact variant lookup with an availability filter ==');
  const unavailableTee = teeProduct.variants.find(variant => variant.title === 'Blue / M').id;
  const availableTee = teeProduct.variants.find(variant => variant.title === 'Blue / S').id;
  feeds[ALPHA].products[1].variants.members[1].availability = { status: 'out_of_stock', sellable: false };
  await timer();
  const summarizeLookup = answer => ({
    products: answer.products.map(entry => entry.variants.map(variant => `${variant.title}:${variant.availability.available}`)),
    unavailableInputReported: (answer.messages ?? []).some(entry => entry.code === 'not_found' && entry.content === unavailableTee),
  });
  check('unavailable exact id with available:true returns no product and reports its input',
    summarizeLookup(await tool('lookup_catalog', { ids: [unavailableTee], filters: { available: true } })),
    { products: [], unavailableInputReported: true });
  check('mixed exact ids preserve the buyable variant and report only the unavailable input',
    summarizeLookup(await tool('lookup_catalog', { ids: [unavailableTee, availableTee], filters: { available: true } })),
    { products: [['Blue / S:true']], unavailableInputReported: true });
  check('a family lookup does not silently satisfy an unavailable exact input',
    summarizeLookup(await tool('lookup_catalog', { ids: [unavailableTee, teeProduct.id], filters: { available: true } })),
    { products: [['Blue / S:true', 'Red / M:true']], unavailableInputReported: true });
  check('a lookup with no availability filter, like Shopify, reports the sold-out exact variant as not found',
    summarizeLookup(await tool('lookup_catalog', { ids: [unavailableTee] })),
    { products: [], unavailableInputReported: true });
  check('available:false still returns the known unavailable exact variant',
    summarizeLookup(await tool('lookup_catalog', { ids: [unavailableTee], filters: { available: false } })),
    { products: [['Blue / M:false']], unavailableInputReported: false });
  feeds[ALPHA].products[1].variants.members[1].availability = { status: 'in_stock', sellable: true };
  await timer();

  console.log('\n== 2. A price change shows in full detail at once, and in search by the next read ==');
  feeds[BETA].products[0].price = usd(1999);
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 60').run();
  check('search still holds the last read', sellers((await search())[0]), ['Beta Goods 2300', 'Alpha Outfitters 2500']);
  check('get_product reads the store again first', await detail(productId), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 3. The owner switches the catalog off in the store admin (the store\'s feed lists nothing) ==');
  feeds[BETA].products = [];
  await timer();
  check('search', sellers((await search())[0]), ['Alpha Outfitters 2500']);
  check('the Beta variant id an agent kept', await lookup(betaVariant), []);
  feeds[BETA].products = [hat(BETA, 'Northpeak Wool Hat', 1999)];
  await timer();
  check('switched back on, the store returns with the next read', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 4. The operator cuts a store off ==');
  await merchantDb.prepare("UPDATE dinkuskit_service_grant SET revoked = 1, revoked_by = 'operator' WHERE site_id = 'site-beta'").run();
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 60').run();
  check('get_product, before any timed read, already leaves the store out', await detail(productId), ['Alpha Outfitters 2500']);
  check('search', sellers((await search())[0]), ['Alpha Outfitters 2500']);
  check('the Beta variant id an agent kept', await lookup(betaVariant), []);
  await merchantDb.prepare("UPDATE dinkuskit_service_grant SET revoked = 0, revoked_by = NULL WHERE site_id = 'site-beta'").run();
  await timer();
  check('restored, the store returns', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 4b. The owner switches checkout back to test payments on dinkuskit.com ==');
  await merchantDb.prepare("UPDATE dinkuskit_commerce_settings SET live = 0 WHERE site_id = 'site-beta'").run();
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 60').run();
  check('get_product, before any timed read, already leaves the test-mode store out', await detail(productId), ['Alpha Outfitters 2500']);
  await timer();
  check('search', sellers((await search())[0]), ['Alpha Outfitters 2500']);
  check('the Beta variant id an agent kept', await lookup(betaVariant), []);
  await merchantDb.prepare("UPDATE dinkuskit_commerce_settings SET live = 1 WHERE site_id = 'site-beta'").run();
  await timer();
  check('back on live payments, the store returns', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 5. Payments is disconnected ==');
  await merchantDb.prepare("DELETE FROM dinkuskit_plugin_key WHERE site_id = 'site-alpha' AND plugin = 'payments'").run();
  await timer();
  check('search', sellers((await search())[0]), ['Beta Goods 1999']);
  check('the Alpha variant id an agent kept', await lookup(alphaVariant), []);
  check('the Alpha product page address', await detail(`${ALPHA}/products/hat`), 'not_found');
  await insert(merchantDb, 'dinkuskit_plugin_key', { site_id: 'site-alpha', plugin: 'payments' });
  await timer();
  check('connected again, the store returns', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);

  console.log('\n== 6. A store stops answering ==');
  feeds[ALPHA] = null;
  await catalogDb.prepare("UPDATE catalog_store SET validated_at = validated_at - 300 WHERE site_id = 'site-alpha'").run();
  await timer();
  const store = await catalogDb.prepare("SELECT last_error, read_at - validated_at >= 300 AS age_still_counts_from_last_good_read FROM catalog_store WHERE site_id = 'site-alpha'").first();
  check('the failed read is recorded and does not count as fresh', store, { last_error: 'feed_status_503', age_still_counts_from_last_good_read: 1 });
  check('inside ten minutes the last good products stay', sellers((await search())[0]), ['Beta Goods 1999', 'Alpha Outfitters 2500']);
  await catalogDb.prepare("UPDATE catalog_store SET validated_at = validated_at - 301 WHERE site_id = 'site-alpha'").run();
  await catalogDb.prepare("UPDATE catalog_store_seq SET backoff_until = MAX(0, backoff_until - 301) WHERE site_id = 'site-alpha'").run();
  check('ten minutes after its last good read, with no timed read in between, search leaves it out', sellers((await search())[0]), ['Beta Goods 1999']);
  check('the Alpha variant id an agent kept', await lookup(alphaVariant), []);
  await timer();
  check('still down at the next read, still out', sellers((await search())[0]), ['Beta Goods 1999']);

  console.log('\n== 7. The timer itself stops ==');
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 601').run();
  await catalogDb.prepare('UPDATE catalog_store_seq SET backoff_until = MAX(0, backoff_until - 601)').run();
  check('nothing older than ten minutes is answered: search', (await search()).length, 0);
  check('lookup_catalog by the product id', await lookup(productId), []);
  check('get_product by the product id', await detail(productId), 'not_found');

  console.log('\n== 8. Ten stores sell the product and the most expensive one is cut off ==');
  feeds[ALPHA] = feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500)]);
  for (let number = 1; number <= 8; number += 1) {
    const origin = `https://shop-${number}.example`;
    feeds[origin] = feed(origin, `Shop ${number}`, [hat(origin, 'Wool Hat', 3000 + number)]);
    await connect(`shop-${number}`, origin);
  }
  await timer();
  const ten = ['Beta Goods 1999', 'Alpha Outfitters 2500', ...Array.from({ length: 8 }, (_, index) => `Shop ${index + 1} ${3001 + index}`)];
  check('get_product lists all ten sellers', await detail(productId), ten);
  await merchantDb.prepare("UPDATE dinkuskit_service_grant SET revoked = 1, revoked_by = 'operator' WHERE site_id = 'site-shop-8'").run();
  check('the tenth seller, cut off since the last read, is left out of the very next answer', await detail(productId), ten.slice(0, 9));

  console.log('\n== 9. The list of listed stores cannot be read ==');
  await merchantDb.prepare('ALTER TABLE dinkuskit_plugin_key RENAME TO dinkuskit_plugin_key_away').run();
  check('get_product gives no detail it could not check', await detail(productId), 'temporarily_unavailable');
  await merchantDb.prepare('ALTER TABLE dinkuskit_plugin_key_away RENAME TO dinkuskit_plugin_key').run();
  check('readable again, detail returns', await detail(productId), ten.slice(0, 9));

  console.log('\n== 10. Limits count by address; a new agent profile does not open a new allowance ==');
  const asAgent = number => post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { meta: { 'ucp-agent': { profile: `https://agent.example/${number}` } }, catalog: { query: 'hat' } } } }, '198.51.100.7');
  // A limit's window can roll over once while the requests are being sent, so each run sends more than two
  // windows' worth: however the windows fall, at least ten must be refused.
  const named = [];
  for (let number = 1; number <= 110; number += 1) named.push((await asAgent(number)).status);
  const tally = statuses => ({ sent: statuses.length, answered_within_two_windows: statuses.filter(status => status === 200).length <= statuses.length - 10, refused_at_least_ten: statuses.filter(status => status === 429).length >= 10 });
  check('110 requests from one address, each under a different profile, against 50 per 10 seconds', tally(named), { sent: 110, answered_within_two_windows: true, refused_at_least_ten: true });
  const unnamed = [];
  for (let number = 1; number <= 70; number += 1) unnamed.push((await post({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, '198.51.100.8')).status);
  check('70 requests from an agent that does not name itself, against 30 a minute', tally(unnamed), { sent: 70, answered_within_two_windows: true, refused_at_least_ten: true });

  console.log('\n== 11. A held detail read cannot commit over a later lifetime ==');
  const alphaSeq = async () => (await catalogDb.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first());
  const alphaStore = async () => (await catalogDb.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first());
  const alphaOffers = async () => (await catalogDb.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first()).n;
  const beforeSeq = await alphaSeq();
  check('durable ordering is tracked for site-alpha', beforeSeq !== null, true);
  feeds[ALPHA] = feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500)]);
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 61 WHERE site_id = ?').bind('site-alpha').run();
  let heldResolve;
  const heldGatePromise = new Promise((resolve) => { heldResolve = resolve; });
  alphaGate = { promise: heldGatePromise, entered: false };
  const held = tool('get_product', { id: productId });
  for (let attempt = 0; attempt < 50 && !alphaGate.entered; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  check('held detail read claimed its token and holds its feed', alphaGate.entered, true);
  const heldClaim = await alphaSeq();
  check('held claim advanced refresh_seq', heldClaim.refresh_seq > beforeSeq.refresh_seq, true);
  await catalogDb.prepare('UPDATE catalog_store SET validated_at = validated_at - 540 WHERE site_id = ?').bind('site-alpha').run();
  await search();
  check('expiration deleted the store row while the detail read holds', await alphaStore(), null);
  const expiredSeq = await alphaSeq();
  check('deletion kept the high-water and advanced the generation', { refresh_seq: expiredSeq.refresh_seq, generation: expiredSeq.generation }, { refresh_seq: heldClaim.refresh_seq, generation: heldClaim.generation + 1 });
  feeds[ALPHA] = feed(ALPHA, 'Alpha Outfitters', []);
  await timer();
  check('recreated row holds the empty feed', await alphaOffers(), 0);
  const emptyStore = await alphaStore();
  const emptySeq = await alphaSeq();
  check('recreation continued the token instead of restarting', emptySeq.refresh_seq > expiredSeq.refresh_seq, true);
  check('accepted_seq follows refresh_seq on the recreated row', [emptySeq.accepted_seq, emptySeq.refresh_seq], [emptySeq.refresh_seq, emptySeq.refresh_seq]);
  check('recreated validated_at is present', typeof emptyStore.validated_at, 'number');
  const emptyValidated = emptyStore.validated_at;
  heldResolve();
  const heldAnswer = await held;
  check('held populated response did not restore products', await alphaOffers(), 0);
  check('held answer leaves the emptied store out', (heldAnswer.product?.variants ?? []).some(variant => variant.seller.name === 'Alpha Outfitters'), false);
  const afterHeld = await alphaStore();
  check('validated_at did not move backward', afterHeld.validated_at, emptyValidated);
  check('refresh_seq and accepted_seq stay in step', [afterHeld.refresh_seq, emptySeq.refresh_seq], [emptySeq.refresh_seq, emptySeq.refresh_seq]);
  alphaGate = null;
  feeds[ALPHA] = feed(ALPHA, 'Alpha Outfitters', [hat(ALPHA, 'Wool Trail Hat', 2500)]);
  await timer();
  check('a later populated refresh repopulates and is not blocked', await alphaOffers(), 1);
  check('search shows alpha again', sellers((await search())[0]).includes('Alpha Outfitters 2500'), true);
} finally {
  await mf?.dispose();
  await rm(outDir, { recursive: true, force: true });
}
console.log(failures.length ? `\n${failures.length} check(s) failed.` : '\nEvery check passed.');
process.exit(failures.length ? 1 : 0);
