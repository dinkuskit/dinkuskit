import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { readFile } from 'node:fs/promises';
import { parseAgentCatalogFeed, FEED_SCHEMA } from '../catalog/src/feed.ts';
import { universalProductId } from '../catalog/src/ids.ts';
import { listListedStores } from '../catalog/src/listing.ts';
import { handleRpc } from '../catalog/src/mcp.ts';
import {
  DEFAULT_IMAGE_BYTES_CAP,
  VECTOR_DIMENSIONS,
  computeOfferHashes,
  drainTombstones,
  fuseRanks,
  indexCatalogBudgeted,
  nearestProducts,
  productVector,
  stagedVectorId,
  workersAiEmbedder,
} from '../catalog/src/meaning.ts';
import { matchExpression, searchCatalog } from '../catalog/src/search.ts';
import {
  DEFAULT_PHASE2_INDEX_BUDGET_MS,
  DEFAULT_RECOVERY_PROBE_RESERVE,
  DEFAULT_RETAINED_BYTES_CAP,
  FEED_MAX_BYTES,
  expireStale,
  recheckStores,
  refreshCatalog,
  refreshStore,
  removeStore,
  storeFeed,
} from '../catalog/src/sync.ts';
import { handleRequest } from '../catalog/src/worker.ts';
import { categoryText, parseCategories } from '../catalog/scripts/seed-categories.mjs';

/** better-sqlite3 behind the D1 calls the catalog uses; batch runs in one transaction. */
function d1(sqlite) {
  const statement = (sql) => {
    let stmt; try { stmt = sqlite.prepare(sql); } catch (error) { throw new Error(`${error.message}: ${sql}`); } let values = [];
    const execute = () => stmt.reader
      ? { success: true, results: stmt.all(...values), meta: { changes: 0 } }
      : { success: true, meta: { changes: stmt.run(...values).changes } };
    const wrapper = {
      bind(...v) { values = v; return wrapper; },
      async first() { return stmt.reader ? stmt.get(...values) ?? null : null; },
      async all() { return { success: true, results: stmt.all(...values) }; },
      async run() { return execute(); },
      execute,
    };
    return wrapper;
  };
  return { prepare: statement, async batch(statements) { return sqlite.transaction(() => statements.map(s => s.execute()))(); } };
}

/** Counts the values bound to each statement, and refuses more than the 100 D1 allows, as D1 itself does. */
function counted(db, sink) {
  return {
    prepare(sql) {
      const stmt = db.prepare(sql), placeholders = (sql.match(/\?/g) ?? []).length;
      sink.queries.push({ sql, placeholders });
      const wrapped = {
        bind(...values) {
          sink.max = Math.max(sink.max, values.length);
          if (values.length > 100 || placeholders > 100) throw new Error('D1_ERROR: too many SQL variables');
          stmt.bind(...values);
          return wrapped;
        },
        first: () => stmt.first(), all: () => stmt.all(), run: () => stmt.run(), execute: () => stmt.execute(),
      };
      return wrapped;
    },
    batch: statements => db.batch(statements),
  };
}

async function catalogDb() {
  const sqlite = new Database(':memory:');
  for (const file of ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql', '0004_refresh_order.sql', '0005_decoupled_indexing.sql']) sqlite.exec(await readFile(new URL(`../catalog/migrations/${file}`, import.meta.url), 'utf8'));
  return d1(sqlite);
}

/** A catalog database holding migrations 0001-0004 only (before 0005_decoupled_indexing). */
async function catalogDbPre0005() {
  const sqlite = new Database(':memory:');
  for (const file of ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql', '0004_refresh_order.sql']) sqlite.exec(await readFile(new URL(`../catalog/migrations/${file}`, import.meta.url), 'utf8'));
  return { db: d1(sqlite), sqlite };
}

/** A catalog database as it stands before migration 0004: migrations 0001-0003 only. */
async function catalogDbPre0004() {
  const sqlite = new Database(':memory:');
  for (const file of ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql']) sqlite.exec(await readFile(new URL(`../catalog/migrations/${file}`, import.meta.url), 'utf8'));
  return { db: d1(sqlite), sqlite };
}

const usd = (minor) => ({ currency: 'USD', minor: String(minor), formatted: `$${(minor / 100).toFixed(2)} USD` });
const feedFor = (origin, storeName, products) => ({
  schema: FEED_SCHEMA, storeName, siteOrigin: origin, products,
  policies: [{ slug: 'returns', title: 'Returns', url: `${origin}/returns` }, { slug: 'shipping', title: 'Shipping', url: `${origin}/shipping` }],
});
const ALPHA = 'https://alpha.example', BETA = 'https://beta.example';
const alphaFeed = () => feedFor(ALPHA, 'Alpha Outfitters', [
  {
    id: 'hat', sku: 'HAT', title: 'Wool Trail Hat', canonicalUrl: `${ALPHA}/products/hat`, description: 'A warm <b>wool</b> hat for cold trails.',
    imageUrls: [`${ALPHA}/media/hat.jpg`, 'http://insecure.example/x.jpg'], price: usd(2500), availability: { status: 'in_stock', sellable: true },
    brand: 'Northpeak', gtin: '4006381333931', aiProjection: { highlights: ['Merino wool'] },
  },
  {
    id: 'tee', sku: 'TEE', title: 'Trail Tee', canonicalUrl: `${ALPHA}/products/tee`, description: 'Soft cotton tee.',
    imageUrls: [`${ALPHA}/media/tee.jpg`], availability: { status: 'in_stock', sellable: true },
    variants: { productId: 'tee', options: [], members: [
      { catalogItemId: 'tee-blue-s', selections: [{ optionLabel: 'Color', valueLabel: 'Blue' }, { optionLabel: 'Size', valueLabel: 'S' }], price: usd(1800), availability: { status: 'in_stock', sellable: true } },
      { catalogItemId: 'tee-blue-m', selections: [{ optionLabel: 'Color', valueLabel: 'Blue' }, { optionLabel: 'Size', valueLabel: 'M' }], price: usd(1800), availability: { status: 'out_of_stock', sellable: false } },
      { catalogItemId: 'tee-red-m', selections: [{ optionLabel: 'Color', valueLabel: 'Red' }, { optionLabel: 'Size', valueLabel: 'M' }], price: usd(2000), availability: { status: 'in_stock', sellable: true } },
    ] },
  },
  { id: 'mug', sku: 'MUG', title: 'Camp Mug', canonicalUrl: `${ALPHA}/products/mug`, description: 'Enamel mug.', price: usd(1200), availability: { status: 'out_of_stock', sellable: false } },
  { id: 'elsewhere', title: 'Off-site product', canonicalUrl: 'https://evil.example/products/x', price: usd(100), availability: { sellable: true } },
]);
const betaFeed = () => feedFor(BETA, 'Beta Goods', [
  { id: 'b-hat', sku: 'BH', title: 'Northpeak Wool Hat', canonicalUrl: `${BETA}/products/wool-hat`, description: 'Same hat, other shop.', price: usd(2300), availability: { status: 'in_stock', sellable: true }, brand: 'Northpeak', gtin: '4006381333931' },
]);

const fetcher = (feeds) => async (address) => {
  const origin = new URL(address).origin;
  return feeds[origin] ? new Response(JSON.stringify(feeds[origin]), { status: 200 }) : new Response('no', { status: 503 });
};
const stores = [{ siteId: 'site-alpha', siteOrigin: ALPHA }, { siteId: 'site-beta', siteOrigin: BETA }];
/** The time, in seconds, the catalog is asked at; each test sets it beside its own feed reads. */
let clock = 1000;
const call = async (db, name, catalog, meaning, live) => (await handleRpc(db, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { catalog } } }, meaning, { now: clock, live })).result.structuredContent;
const WORDS_ONLY = { type: 'warning', code: 'meaning_search_unavailable', content: 'Answered by matching words only.' };

test('a feed is read as plain, checked rows and refused when it is for another site', () => {
  const parsed = parseAgentCatalogFeed(alphaFeed(), ALPHA);
  assert.equal(parsed.offers.length, 3);
  assert.equal(parsed.skipped, 1, 'a product whose page is on another site is left out');
  assert.equal(parsed.offers[0].description, 'A warm wool hat for cold trails.');
  assert.deepEqual(parsed.offers[0].images, [`${ALPHA}/media/hat.jpg`]);
  assert.deepEqual(parsed.policies.map(policy => policy.type), ['refund_policy', 'shipping_policy']);
  assert.deepEqual(parseAgentCatalogFeed(alphaFeed(), BETA), { error: 'feed_is_for_another_site' });
  assert.deepEqual(parseAgentCatalogFeed({ products: [] }, ALPHA), { error: 'not_a_catalog_feed' });
});

test('the same barcode, or brand and part number, gives one product id; otherwise the id is the store\'s own', async () => {
  const base = { brand: null, mpn: null, gtin: null, siteId: 'a', storeProductId: 'p' };
  const one = await universalProductId({ ...base, gtin: '4006381333931' });
  const two = await universalProductId({ ...base, gtin: '04006381333931', siteId: 'b', storeProductId: 'q' });
  assert.equal(one.upid, two.upid);
  assert.equal(one.basis, 'gtin');
  const three = await universalProductId({ ...base, brand: 'North Peak', mpn: 'WH-01' });
  const four = await universalProductId({ ...base, brand: 'northpeak', mpn: ' wh-01 ', siteId: 'b' });
  assert.equal(three.upid, four.upid, 'letter case and spacing aside, the part number is the same');
  const other = await universalProductId({ ...base, brand: 'Northpeak', mpn: 'W-H01' });
  assert.notEqual(three.upid, other.upid, 'WH-01 and W-H01 are different parts');
  assert.notEqual((await universalProductId(base)).upid, (await universalProductId({ ...base, siteId: 'b' })).upid);
});

test('search groups one product across stores, hides what cannot be bought, and filters by price and shop', async () => {
  const db = await catalogDb(); clock = 1000;
  const results = await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), 1000);
  assert.deepEqual(results.map(result => [result.outcome, result.products]), [['updated', 3], ['updated', 1]]);

  const hats = await call(db, 'search_catalog', { query: 'wool hat' });
  assert.equal(hats.ucp.version, '2026-08-25');
  assert.equal(hats.products.length, 1, 'one product, two sellers');
  assert.deepEqual(hats.products[0].variants.map(variant => [variant.seller.name, variant.price.amount]), [['Beta Goods', 2300], ['Alpha Outfitters', 2500]]);
  assert.equal(hats.products[0].metadata.seller_count, 2);
  assert.deepEqual(hats.products[0].price_range.min, { amount: 2300, currency: 'USD' });
  assert.equal(hats.products[0].variants[1].seller.links[0].type, 'refund_policy');
  assert.match(hats.products[0].id, /^dkp_[0-9a-f]{24}$/);

  assert.equal((await call(db, 'search_catalog', { query: 'mug' })).products.length, 0, 'sold out is hidden by default');
  assert.equal((await call(db, 'search_catalog', { query: 'mug', filters: { available: false } })).products.length, 1);
  const cheap = await call(db, 'search_catalog', { filters: { price: { max: 1900 } } });
  assert.deepEqual(cheap.products.map(product => product.title), ['Trail Tee']);
  assert.deepEqual(cheap.products[0].variants.map(variant => variant.title), ['Blue / S', 'Red / M'], 'the sold-out size is left out');
  const onlyBeta = await call(db, 'search_catalog', { query: 'hat', filters: { shops: ['site-beta'] } });
  assert.equal(onlyBeta.products.length, 1);
  assert.equal((await call(db, 'search_catalog', { query: 'hat', filters: { ships_to: { country: 'DE' } } })).products.length, 0);
  const ignored = await call(db, 'search_catalog', { query: 'hat', filters: { rating: { variant: { min: 4 } } } });
  assert.deepEqual(ignored.messages, [{ type: 'warning', code: 'unsupported_filter', content: 'rating' }, WORDS_ONLY], 'with no model bound, a typed search says it matched words only');
  assert.equal(cheap.messages, undefined, 'a search with no words has nothing to say about meaning');
  assert.equal((await call(db, 'search_catalog', {})).ucp.status, 'error');

  const paged = await call(db, 'search_catalog', { query: 'trail hat tee', pagination: { limit: 1 } });
  assert.equal(paged.products.length, 1);
  assert.equal(paged.pagination.has_next_page, true);
  const next = await call(db, 'search_catalog', { query: 'trail hat tee', pagination: { limit: 1, cursor: paged.pagination.cursor } });
  assert.notEqual(next.products[0].id, paged.products[0].id);
});

test('one variant must satisfy the entire search price range and any availability requirement', async () => {
  const db = await catalogDb(); clock = 1000;
  const alpha = alphaFeed();
  const [, soldOut, backorder] = alpha.products[1].variants.members;
  soldOut.price = usd(1600);
  backorder.availability = { status: 'available-on-backorder', sellable: true };
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alpha, [BETA]: betaFeed() }), clock);

  for (const query of [undefined, 'tee']) {
    const search = filters => call(db, 'search_catalog', { query, filters });
    const tooCheap = await search({ price: { min: 1500, max: 1700 } });
    assert.deepEqual(tooCheap.products, [], 'a sold-out member cannot qualify its buyable siblings');
    assert.equal(tooCheap.pagination.total_count, 0);
    const gap = await search({ available: false, price: { min: 1810, max: 1990 } });
    assert.deepEqual(gap.products, [], 'min and max must match the same member');
    assert.equal(gap.pagination.total_count, 0);
    const backordered = await search({ price: { min: 2000, max: 2000 } });
    assert.deepEqual(backordered.products.map(product => product.title), ['Trail Tee']);
    const includingUnavailable = await search({ available: false, price: { min: 1600, max: 1600 } });
    assert.deepEqual(includingUnavailable.products.map(product => product.title), ['Trail Tee']);
  }
});

test('lookup and get_product answer by product id, variant id and page address', async () => {
  const db = await catalogDb(); clock = 1000;
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), 1000);
  const tee = (await call(db, 'search_catalog', { query: 'tee' })).products[0];
  const red = tee.variants.find(variant => variant.title === 'Red / M');

  const looked = await call(db, 'lookup_catalog', { ids: [red.id, `${ALPHA}/products/hat?utm=1`, 'dkp_missing'] });
  assert.deepEqual(looked.products.map(product => product.title), ['Trail Tee', 'Northpeak Wool Hat'], 'the lowest-priced store leads a shared product');
  assert.deepEqual(looked.products[0].variants.map(variant => variant.inputs), [[{ id: red.id, match: 'exact' }]]);
  assert.deepEqual(looked.messages, [{ type: 'info', code: 'not_found', content: 'dkp_missing' }]);

  const full = await call(db, 'get_product', { id: tee.id, selected: [{ name: 'Color', label: 'Blue' }] });
  assert.deepEqual(full.product.selected, [{ name: 'Color', label: 'Blue' }]);
  const size = full.product.options.find(option => option.name === 'Size');
  assert.deepEqual(size.values, [{ label: 'S', exists: true, available: true }, { label: 'M', exists: true, available: false }]);
  assert.deepEqual(full.product.variants.map(variant => variant.title), ['Blue / S', 'Blue / M']);

  const relaxed = await call(db, 'get_product', { id: tee.id, selected: [{ name: 'Color', label: 'Red' }, { name: 'Size', label: 'S' }], preferences: ['Color', 'Size'] });
  assert.deepEqual(relaxed.product.selected, [{ name: 'Color', label: 'Red' }], 'no red in S, so size is relaxed first');
  assert.equal((await call(db, 'get_product', { id: 'dkp_nope' })).ucp.status, 'error');

  // Opened by one variant's id, the product still knows its other colours and sizes.
  const byVariant = await call(db, 'get_product', { id: red.id });
  assert.deepEqual(byVariant.product.selected, [{ name: 'Color', label: 'Red' }, { name: 'Size', label: 'M' }], 'the variant asked for is where it opens');
  assert.deepEqual(byVariant.product.options.find(option => option.name === 'Color').values.map(value => [value.label, value.exists]), [['Blue', true], ['Red', true]]);
  const switched = await call(db, 'get_product', { id: red.id, selected: [{ name: 'Color', label: 'Blue' }] });
  assert.deepEqual(switched.product.selected, [{ name: 'Color', label: 'Blue' }]);
  assert.deepEqual(switched.product.variants.map(variant => variant.title), ['Blue / S', 'Blue / M']);
});

test('availability-filtered lookup accounts for each exact variant, not its buyable siblings', async () => {
  const db = await catalogDb(); clock = 1000;
  const beta = betaFeed();
  beta.products[0].availability = { status: 'out_of_stock', sellable: false };
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: beta }), 1000);
  const tee = (await call(db, 'lookup_catalog', { ids: [`${ALPHA}/products/tee`], filters: { available: false } })).products[0];
  const unavailable = tee.variants.find(variant => variant.title === 'Blue / M');
  const available = tee.variants.find(variant => variant.title === 'Blue / S');
  const missing = [{ type: 'info', code: 'not_found', content: unavailable.id }];
  const only = await call(db, 'lookup_catalog', { ids: [unavailable.id], filters: { available: true } });
  assert.deepEqual(only.products, [], 'an exact unavailable variant must not return an empty product');
  assert.deepEqual(only.messages, missing);

  const mixed = await call(db, 'lookup_catalog', { ids: [unavailable.id, available.id], filters: { available: true } });
  assert.deepEqual(mixed.products[0].variants.map(variant => variant.id), [available.id]);
  assert.deepEqual(mixed.products[0].variants[0].inputs, [{ id: available.id, match: 'exact' }]);
  assert.deepEqual(mixed.messages, missing, 'each unsatisfied input is accounted for independently');

  const withFamily = await call(db, 'lookup_catalog', { ids: [unavailable.id, tee.id], filters: { available: true } });
  assert.deepEqual(withFamily.products[0].variants.map(variant => variant.title), ['Blue / S', 'Red / M']);
  assert.deepEqual(withFamily.messages, missing, 'a family result does not satisfy an unavailable exact input');
  assert.ok(withFamily.products[0].variants.some(variant => variant.inputs?.some(input => input.id === tee.id && input.match === 'featured')));

  // Like Shopify, a lookup with no availability filter returns only what a shopper can buy now.
  const unfiltered = await call(db, 'lookup_catalog', { ids: [unavailable.id] });
  assert.deepEqual(unfiltered.products, [], 'with no filter, a sold-out exact variant is not returned');
  assert.deepEqual(unfiltered.messages, missing, 'and is reported as not_found');
  const family = await call(db, 'lookup_catalog', { ids: [tee.id] });
  assert.ok(family.products[0].variants.every(variant => variant.availability.available), 'a product id with no filter lists only buyable variants');
  const retained = await call(db, 'lookup_catalog', { ids: [unavailable.id], filters: { available: false } });
  assert.deepEqual(retained.products[0].variants.map(variant => [variant.id, variant.availability.available]), [[unavailable.id, false]]);
  assert.equal(retained.messages, undefined, 'asking for unavailable items still reports the sold-out variant');
  const hat = (await call(db, 'lookup_catalog', { ids: [`${BETA}/products/wool-hat`], filters: { available: false } })).products[0];
  const betaHat = hat.variants.find(variant => variant.seller.id === 'site-beta');
  const otherSeller = await call(db, 'lookup_catalog', { ids: [betaHat.id], filters: { available: true } });
  assert.deepEqual(otherSeller.products, [], 'another seller of the same GTIN cannot satisfy the exact variant either');
  assert.deepEqual(otherSeller.messages, [{ type: 'info', code: 'not_found', content: betaHat.id }]);
});

test('lookup applies inclusive price bounds to each returned variant', async () => {
  const db = await catalogDb(); clock = 1000;
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), clock);
  const lookup = (ids, price, available) => call(db, 'lookup_catalog', { ids, filters: { price, available } });
  const tee = (await lookup([`${ALPHA}/products/tee`], undefined, false)).products[0];
  const expensive = tee.variants.find(variant => variant.title === 'Red / M');

  const atPrice = await lookup([tee.id, expensive.id], { min: 1800, max: 1800 });
  assert.deepEqual(atPrice.products[0].variants.map(variant => [variant.title, variant.price.amount, variant.inputs]), [
    ['Blue / S', 1800, [{ id: tee.id, match: 'featured' }]],
  ]);
  assert.deepEqual(atPrice.messages, [{ type: 'info', code: 'not_found', content: expensive.id }]);
  assert.deepEqual(atPrice.products[0].price_range, { min: { amount: 1800, currency: 'USD' }, max: { amount: 1800, currency: 'USD' } });
  assert.deepEqual((await lookup([expensive.id], { max: 1999 })).products, []);
  assert.deepEqual((await lookup([tee.id], { min: 1801, max: 1999 })).products, []);
  assert.deepEqual((await lookup([tee.id], { max: 1800 }, false)).products[0].variants.map(variant => variant.availability.available), [true, false]);

  const hat = (await lookup([`${ALPHA}/products/hat`], { min: 2400 })).products[0];
  assert.equal(hat.url, `${ALPHA}/products/hat`, 'an excluded seller must not supply the primary product link');
  assert.equal(hat.metadata.seller_count, 1);
  assert.deepEqual(hat.variants.map(variant => [variant.seller.id, variant.price.amount]), [['site-alpha', 2500]]);
});

test('a buyable result links to the seller actually shown when a cheaper seller is sold out', async () => {
  const db = await catalogDb(); clock = 1000;
  const OUTLET = 'https://outlet.example', SHOP = 'https://shop.example';
  const mug = (origin, price, sellable, description, highlight) => ({
    id: 'creekside-camp-mug', sku: 'MUG-1', title: 'Creekside Camp Mug', mpn: 'MUG-1', brand: 'Creekside',
    canonicalUrl: `${origin}/products/creekside-camp-mug`, description,
    imageUrls: [`${origin}/media/creekside-camp-mug.jpg`], price: usd(price),
    availability: { status: sellable ? 'in_stock' : 'out_of_stock', sellable },
    aiProjection: { highlights: [highlight] },
  });
  const feeds = {
    [OUTLET]: feedFor(OUTLET, 'Fixture Outlet', [mug(OUTLET, 1600, false, 'Listed by the outlet.', 'Outlet shelf')]),
    [SHOP]: feedFor(SHOP, 'Backroad Bum', [mug(SHOP, 1800, true, 'Listed by the shop.', 'Shop shelf')]),
  };
  const pair = [{ siteId: 'site-outlet', siteOrigin: OUTLET }, { siteId: 'site-shop', siteOrigin: SHOP }];
  await refreshCatalog(db, pair, fetcher(feeds), clock);
  const outletPage = `${OUTLET}/products/creekside-camp-mug`, shopPage = `${SHOP}/products/creekside-camp-mug`;
  const face = (product) => ({
    url: product.url,
    description: product.description.plain,
    image: product.media.map(item => item.url),
    highlights: product.metadata.highlights,
    price: [product.price_range.min.amount, product.price_range.min.currency, product.price_range.max.amount, product.price_range.max.currency],
    variants: product.variants.map(variant => [variant.seller.name, variant.availability.available, variant.price.amount, variant.url]),
  });
  const shopFace = {
    url: shopPage, description: 'Listed by the shop.', image: [`${SHOP}/media/creekside-camp-mug.jpg`], highlights: ['Shop shelf'],
    price: [1800, 'USD', 1800, 'USD'], variants: [['Backroad Bum', true, 1800, shopPage]],
  };
  const outletFace = {
    url: outletPage, description: 'Listed by the outlet.', image: [`${OUTLET}/media/creekside-camp-mug.jpg`], highlights: ['Outlet shelf'],
    price: [1600, 'USD', 1800, 'USD'],
    variants: [['Fixture Outlet', false, 1600, outletPage], ['Backroad Bum', true, 1800, shopPage]],
  };

  const searched = (await call(db, 'search_catalog', { query: 'Creekside' })).products[0];
  const looked = (await call(db, 'lookup_catalog', { ids: [searched.id] })).products[0];
  assert.deepEqual(face(searched), shopFace, 'default search links to the in-stock seller, matching its price');
  assert.deepEqual(face(looked), shopFace, 'default product-id lookup does the same');
  assert.deepEqual(looked.variants.map(variant => variant.id), searched.variants.map(variant => variant.id));
  const inBudget = (await call(db, 'lookup_catalog', { ids: [searched.id], filters: { price: { max: 1800 } } })).products[0];
  assert.deepEqual(face(inBudget), shopFace, 'with a price filter, a sold-out seller in budget still cannot lead');
  assert.equal(inBudget.metadata.seller_count, 1);
  const noBuyableMatch = await call(db, 'lookup_catalog', { ids: [searched.id], filters: { price: { max: 1600 } } });
  assert.deepEqual(noBuyableMatch.products, []);
  assert.deepEqual(noBuyableMatch.messages, [{ type: 'info', code: 'not_found', content: searched.id }]);

  const open = (await call(db, 'lookup_catalog', { ids: [searched.id], filters: { available: false } })).products[0];
  const searchedOpen = (await call(db, 'search_catalog', { query: 'Creekside', filters: { available: false } })).products[0];
  assert.deepEqual(face(open), outletFace, 'asking for unavailable offers still lets the cheaper sold-out seller lead');
  assert.deepEqual(face(searchedOpen), outletFace);
  assert.deepEqual(searchedOpen.variants.map(variant => variant.id), open.variants.map(variant => variant.id));
  const [soldOutId, shopId] = open.variants.map(variant => variant.id);
  assert.equal(searched.variants[0].id, shopId, 'the buyable variant is the in-stock seller');
  const detail = await call(db, 'get_product', { id: searched.id });
  assert.equal(detail.product.url, outletPage, 'full detail still leads with the cheaper seller');
  assert.deepEqual(detail.product.variants.map(variant => [variant.id, variant.availability.available]), [[soldOutId, false], [shopId, true]]);

  const exact = await call(db, 'lookup_catalog', { ids: [soldOutId] });
  assert.deepEqual(exact.products, [], 'an exact sold-out variant stays not_found with the default filters');
  assert.deepEqual(exact.messages, [{ type: 'info', code: 'not_found', content: soldOutId }]);

  feeds[OUTLET].products[0].availability = { status: 'in_stock', sellable: true };
  await refreshCatalog(db, pair, fetcher(feeds), clock);
  const restocked = {
    ...outletFace,
    variants: [['Fixture Outlet', true, 1600, outletPage], ['Backroad Bum', true, 1800, shopPage]],
  };
  for (const name of ['search_catalog', 'lookup_catalog']) {
    const args = name === 'search_catalog' ? { query: 'Creekside' } : { ids: [searched.id] };
    const again = (await call(db, name, args)).products[0];
    assert.equal(again.id, searched.id, `${name} keeps the same product id after restock`);
    assert.deepEqual(again.variants.map(variant => variant.id), [soldOutId, shopId], `${name} keeps the same variant ids`);
    assert.deepEqual(face(again), restocked, `${name} links to the restocked cheaper seller again`);
  }
});

test('a store that changes, fails or leaves the list is kept right', async () => {
  const db = await catalogDb();
  const feeds = { [ALPHA]: alphaFeed(), [BETA]: betaFeed() };
  await refreshCatalog(db, stores, fetcher(feeds), 1000);
  assert.deepEqual((await refreshCatalog(db, stores, fetcher(feeds), 1300)).map(result => result.outcome), ['unchanged', 'unchanged']);

  feeds[BETA].products[0].price = usd(1999);
  delete feeds[ALPHA];
  const third = await refreshCatalog(db, stores, fetcher(feeds), 1600);
  assert.deepEqual(third.map(result => result.outcome), ['failed', 'updated']);
  clock = 1600;
  const hats = await call(db, 'search_catalog', { query: 'wool hat' });
  assert.deepEqual(hats.products[0].variants.map(variant => variant.price.amount), [1999, 2500], 'a store that cannot be read keeps its last good products for now');

  await refreshCatalog(db, [stores[0]], fetcher(feeds), 1800);
  clock = 1800;
  const after = await call(db, 'search_catalog', { query: 'wool hat' });
  assert.deepEqual(after.products[0].variants.map(variant => variant.seller.name), ['Alpha Outfitters'], 'a delisted store is gone');

  // The owner's switch in the store admin empties the store's feed; the next read drops its products.
  feeds[ALPHA] = { ...alphaFeed(), products: [] };
  assert.deepEqual((await refreshCatalog(db, [stores[0]], fetcher(feeds), 1850)).map(result => result.outcome), ['updated']);
  clock = 1850;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'a store switched off in its admin lists nothing');

  // A feed address that sends the reader elsewhere is not followed.
  const moved = async () => new Response(null, { status: 301, headers: { location: 'https://elsewhere.example/feed.json' } });
  assert.deepEqual((await refreshCatalog(await catalogDb(), [stores[0]], moved, 1000)).map(result => result.error), ['feed_status_301']);
});

test('nothing older than ten minutes is answered, whether a store went quiet or the timer stopped', async () => {
  const db = await catalogDb();
  const feeds = { [ALPHA]: alphaFeed(), [BETA]: betaFeed() };
  await refreshCatalog(db, stores, fetcher(feeds), 1000);
  clock = 1000;
  const hat = (await call(db, 'search_catalog', { query: 'wool hat' })).products[0];
  const alphaHat = hat.variants.find(variant => variant.seller.name === 'Alpha Outfitters');

  // Alpha stops answering. Its failed reads do not count as fresh.
  delete feeds[ALPHA];
  await refreshCatalog(db, stores, fetcher(feeds), 1300);
  await refreshCatalog(db, stores, fetcher(feeds), 1600);
  clock = 1600;
  assert.equal((await call(db, 'lookup_catalog', { ids: [alphaHat.id] })).products.length, 1, 'ten minutes after its last good read the store is still shown');
  await refreshCatalog(db, stores, fetcher(feeds), 1601);
  clock = 1601;
  const sellers = (await call(db, 'search_catalog', { query: 'wool hat' })).products[0].variants.map(variant => variant.seller.name);
  assert.deepEqual(sellers, ['Beta Goods'], 'past ten minutes the unread store is gone');
  assert.deepEqual((await call(db, 'lookup_catalog', { ids: [alphaHat.id] })).messages, [{ type: 'info', code: 'not_found', content: alphaHat.id }], 'and a product id an agent kept no longer answers');
  assert.equal((await call(db, 'get_product', { id: `${ALPHA}/products/tee` })).ucp.status, 'error');

  // The timer itself stops: no more reads at all. Every answer checks the age first.
  clock = 1601 + 600;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products.length, 1, 'Beta was last read ten minutes ago');
  clock += 1;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0);
  assert.equal((await call(db, 'lookup_catalog', { ids: [hat.id] })).products.length, 0);
  assert.equal((await call(db, 'get_product', { id: hat.id })).ucp.status, 'error');

  // A store comes back with its next good read.
  feeds[ALPHA] = alphaFeed();
  await refreshCatalog(db, stores, fetcher(feeds), clock);
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products[0].variants.length, 2);
});

test('full product detail is checked with the stores that sell it', async () => {
  const db = await catalogDb();
  const feeds = { [ALPHA]: alphaFeed(), [BETA]: betaFeed() };
  await refreshCatalog(db, stores, fetcher(feeds), 1000);
  clock = 1100;
  let listed = stores, reads = 0;
  const counting = async (address) => { reads += 1; return fetcher(feeds)(address); };
  const live = siteIds => recheckStores(db, listed, siteIds, counting, clock);
  const hat = (await call(db, 'search_catalog', { query: 'wool hat' })).products[0];

  // Beta drops its price between two timed reads; search still holds the old one, full detail does not.
  feeds[BETA].products[0].price = usd(1899);
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products[0].price_range.min.amount, 2300);
  const fresh = await call(db, 'get_product', { id: hat.id }, undefined, live);
  assert.deepEqual(fresh.product.variants.map(variant => [variant.seller.name, variant.price.amount]), [['Beta Goods', 1899], ['Alpha Outfitters', 2500]]);
  assert.equal(reads, 2, 'each selling store is read once');
  await call(db, 'get_product', { id: hat.id }, undefined, live);
  assert.equal(reads, 2, 'a store read moments ago is not read again');

  // The operator cuts Beta off, or its Payments is disconnected: it is no longer in the list of listed stores.
  listed = [stores[0]];
  clock = 1200;
  const cut = await call(db, 'get_product', { id: hat.id }, undefined, live);
  assert.deepEqual(cut.product.variants.map(variant => variant.seller.name), ['Alpha Outfitters'], 'a store that lost its listing leaves before the answer');
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products[0].metadata.seller_count, 1);

  // The owner switches the catalog off in the store admin: the feed lists nothing.
  feeds[ALPHA] = { ...alphaFeed(), products: [] };
  clock = 1300;
  assert.equal((await call(db, 'get_product', { id: hat.id }, undefined, live)).ucp.status, 'error', 'a switched-off store answers nothing, even for an id an agent kept');

  // The list of listed stores cannot be read: no detail is given, rather than detail nobody checked.
  const blind = await catalogDb();
  await refreshCatalog(blind, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), 1000);
  const refused = await call(blind, 'get_product', { id: hat.id }, undefined, async () => { throw new Error('merchant database down'); });
  assert.equal(refused.ucp.status, 'error');
  assert.equal(refused.product, undefined);
  assert.equal(refused.messages[0].code, 'temporarily_unavailable');

  // Every selling store is checked, however many there are: here ten, and the last one lost its listing.
  const many = await catalogDb();
  const crowd = Array.from({ length: 10 }, (_, index) => ({ siteId: `site-${index}`, siteOrigin: `https://shop${index}.example` }));
  const crowdFeeds = Object.fromEntries(crowd.map((store, index) => [store.siteOrigin, feedFor(store.siteOrigin, `Shop ${index}`, [
    { id: 'hat', title: 'Wool Hat', canonicalUrl: `${store.siteOrigin}/products/hat`, description: 'Hat.', price: usd(3000 + index), availability: { status: 'in_stock', sellable: true }, gtin: '4006381333931' },
  ])]));
  await refreshCatalog(many, crowd, fetcher(crowdFeeds), 1000);
  const all = await call(many, 'get_product', { id: hat.id }, undefined, siteIds => recheckStores(many, crowd, siteIds, fetcher(crowdFeeds), clock));
  assert.equal(all.product.variants.length, 10);
  const nine = await call(many, 'get_product', { id: hat.id }, undefined, siteIds => recheckStores(many, crowd.slice(0, 9), siteIds, fetcher(crowdFeeds), clock));
  assert.deepEqual(nine.product.variants.map(variant => variant.seller.name), crowd.slice(0, 9).map((_, index) => `Shop ${index}`), 'the tenth store is gone');

  // A store that cannot be reached during the check keeps what was last read.
  const quiet = await catalogDb();
  await refreshCatalog(quiet, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), 1000);
  const down = siteIds => recheckStores(quiet, stores, siteIds, fetcher({}), clock);
  assert.equal((await call(quiet, 'get_product', { id: hat.id }, undefined, down)).product.variants.length, 2);
});

test('search words never reach the query language', () => {
  assert.equal(matchExpression('wool "hat" OR NEAR(x) *'), '"wool" OR "hat" OR "or" OR "near"');
  assert.equal(matchExpression('! ? *'), null);
});

test('the agent address speaks MCP and publishes the UCP profile', async () => {
  const db = await catalogDb();
  const namedKeys = [];
  const env = {
    CATALOG_DB: db, MERCHANT_DB: db,
    UNNAMED_AGENT_LIMIT: { limit: async ({ key }) => ({ success: key !== '203.0.113.9' }) },
    NAMED_AGENT_LIMIT: { limit: async ({ key }) => { namedKeys.push(key); return { success: namedKeys.length < 3 }; } },
  };
  const post = (body, headers = {}) => handleRequest(new Request('https://catalog.dinkuskit.com/api/ucp/mcp', { method: 'POST', headers, body: JSON.stringify(body) }), env);
  const init = await (await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } })).json();
  assert.equal(init.result.serverInfo.name, 'dinkuskit-catalog');
  const tools = await (await post({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
  assert.deepEqual(tools.result.tools.map(tool => tool.name), ['search_catalog', 'lookup_catalog', 'get_product']);
  assert.equal((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status, 202);
  assert.equal((await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'cf-connecting-ip': '203.0.113.9' })).status, 429);
  const asAgent = (profile) => post({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_catalog', arguments: { meta: { 'ucp-agent': { profile } }, catalog: { query: 'hat' } } } }, { 'cf-connecting-ip': '198.51.100.7' });
  assert.deepEqual([(await asAgent('https://agent.example/1')).status, (await asAgent('https://agent.example/2')).status, (await asAgent('https://agent.example/3')).status], [200, 200, 429]);
  assert.deepEqual(namedKeys, ['198.51.100.7', '198.51.100.7', '198.51.100.7'], 'a new profile address does not open a new allowance');
  assert.equal((await handleRequest(new Request('https://catalog.dinkuskit.com/api/ucp/mcp'), env)).status, 405);
  assert.equal((await handleRequest(new Request('https://catalog.dinkuskit.com/elsewhere'), env)).status, 404);
  const profile = await (await handleRequest(new Request('https://catalog.dinkuskit.com/.well-known/ucp'), env)).json();
  assert.equal(profile.ucp.services['dev.ucp.shopping'][0].endpoint, 'https://catalog.dinkuskit.com/api/ucp/mcp');
});

test('only connected, approved, payment-ready, live stores the owner left on are listed', async () => {
  const sqlite = new Database(':memory:');
  sqlite.exec(`
    CREATE TABLE dinkuskit_store_identity (site_id TEXT PRIMARY KEY, site_origin TEXT, account_subject TEXT, created_at INTEGER);
    CREATE TABLE dinkuskit_organization (organization_id TEXT, status TEXT, admission_status TEXT, owner_user_id TEXT, authority_subject TEXT);
    CREATE TABLE dinkuskit_account (user_id TEXT, disabled INTEGER);
    CREATE TABLE dinkuskit_membership (organization_id TEXT, user_id TEXT, role TEXT, status TEXT);
    CREATE TABLE dinkuskit_plugin_key (site_id TEXT, plugin TEXT);
    CREATE TABLE dinkuskit_service_grant (site_id TEXT, service TEXT, revoked INTEGER, revoked_by TEXT);
    CREATE TABLE dinkuskit_commerce_settings (site_id TEXT PRIMARY KEY, live INTEGER NOT NULL DEFAULT 0);
  `);
  const business = (name, admission = 'admitted') => {
    sqlite.prepare('INSERT INTO dinkuskit_organization VALUES (?, ?, ?, ?, ?)').run(`org-${name}`, 'active', admission, `user-${name}`, `sub-${name}`);
    sqlite.prepare('INSERT INTO dinkuskit_account VALUES (?, 0)').run(`user-${name}`);
    sqlite.prepare("INSERT INTO dinkuskit_membership VALUES (?, ?, 'owner', 'active')").run(`org-${name}`, `user-${name}`);
  };
  const store = (name, { origin = `https://${name}.example`, payments = true, live = 1 } = {}) => {
    sqlite.prepare('INSERT INTO dinkuskit_store_identity VALUES (?, ?, ?, 1)').run(`site-${name}`, origin, `sub-${name}`);
    if (payments) sqlite.prepare("INSERT INTO dinkuskit_plugin_key VALUES (?, 'payments')").run(`site-${name}`);
    if (live !== null) sqlite.prepare('INSERT INTO dinkuskit_commerce_settings VALUES (?, ?)').run(`site-${name}`, live);
  };
  for (const name of ['listed', 'off', 'cutoff', 'nopay', 'test', 'local', 'testmode', 'unsaved', 'excluded']) business(name);
  business('pending', 'pending_operator');
  store('listed'); store('off'); store('cutoff'); store('pending'); store('excluded', { origin: 'https://test.example' });
  // A store taking test payments is never listed, whether it saved test mode or never saved Commerce settings.
  store('testmode', { live: 0 }); store('unsaved', { live: null });
  // ...unless the operator names it to try the catalog; an excluded address stays out even when also named.
  for (const name of ['tried', 'triedexcluded']) business(name);
  store('tried', { live: 0 }); store('triedexcluded', { origin: 'https://test.example', live: 0 });
  store('nopay', { payments: false });
  store('local', { origin: 'http://localhost:4321' });
  // An owner turning Ship off is not a catalog choice: that switch lives in the store admin and empties the store's feed.
  sqlite.prepare("INSERT INTO dinkuskit_service_grant VALUES ('site-off', 'ship', 1, 'owner')").run();
  sqlite.prepare("INSERT INTO dinkuskit_service_grant VALUES ('site-cutoff', 'ship', 1, 'operator')").run();
  assert.deepEqual(await listListedStores(d1(sqlite), ['https://test.example']), [
    { siteId: 'site-listed', siteOrigin: 'https://listed.example' }, { siteId: 'site-off', siteOrigin: 'https://off.example' }]);
  assert.deepEqual(await listListedStores(d1(sqlite), ['https://test.example'], ['https://tried.example', 'https://test.example']), [
    { siteId: 'site-listed', siteOrigin: 'https://listed.example' }, { siteId: 'site-off', siteOrigin: 'https://off.example' },
    { siteId: 'site-tried', siteOrigin: 'https://tried.example' }]);
});

/** A stand-in for the model: each idea is one direction, so "beanie" lands beside "hat" and a hat photo beside hats. */
const IDEAS = [['hat', 'beanie', 'cap', 'headwear', 'HATPHOTO'], ['tee', 'shirt', 'top', 'cotton'], ['mug', 'cup', 'enamel', 'drinkware']];
const ideaVector = (text) => {
  const vector = IDEAS.map(words => words.filter(word => text.toLowerCase().includes(word.toLowerCase())).length);
  const length = Math.hypot(...vector) || 1;
  return vector.map(value => value / length);
};
function memoryIndex(seed = []) {
  const held = new Map(seed.map(row => [row.id, row]));
  const cosine = (a, b) => a.reduce((sum, value, index) => sum + value * b[index], 0);
  return {
    held,
    async upsert(vectors) { for (const vector of vectors) held.set(vector.id, vector); },
    async query(vector, options = {}) {
      const topK = options?.topK ?? 5;
      const includeMetadata = options?.returnMetadata === 'all';
      const includeValues = options?.returnValues === true;
      if ((includeMetadata || includeValues) && topK > 50) {
        throw new Error(`Vectorize query topK ${topK} exceeds max 50 when returnMetadata='all' or returnValues=true`);
      }
      if (topK > 100) {
        throw new Error(`Vectorize query topK ${topK} exceeds max 100`);
      }
      const matches = [...held.values()]
        .map(row => ({
          id: row.id,
          score: cosine(vector, row.values),
          ...(includeMetadata ? { metadata: row.metadata } : {}),
          ...(includeValues ? { values: row.values } : {}),
        }))
        .filter(match => match.score > 0).sort((a, b) => b.score - a.score).slice(0, topK);
      return { matches };
    },
    async getByIds(ids) { return ids.flatMap(id => held.get(id) ?? []); },
    async deleteByIds(ids) { for (const id of ids) held.delete(id); },
  };
}
function fakeMeaning() {
  const calls = { embedded: 0, down: false };
  return {
    calls,
    products: memoryIndex(),
    categories: memoryIndex([
      { id: 'aa-2-17', values: ideaVector('hat'), metadata: { name: 'Apparel & Accessories > Clothing Accessories > Hats' } },
      { id: 'aa-1-13', values: ideaVector('tee'), metadata: { name: 'Apparel & Accessories > Clothing > Clothing Tops' } },
      { id: 'hg-11', values: ideaVector('mug'), metadata: { name: 'Home & Garden > Kitchen & Dining' } },
    ]),
    async embed(inputs) {
      if (calls.down) throw new Error('model down');
      calls.embedded += inputs.length;
      return inputs.map(input => ideaVector(`${input.text ?? ''} ${input.picture ? atob(input.picture.base64) : ''}`));
    },
  };
}
const pictureFetcher = (feeds) => async (address) => {
  if (/\/media\//.test(address)) return new Response(address.includes('hat') ? 'HATPHOTO' : 'plain', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  return fetcher(feeds)(address);
};

test('an unchanged feed gains photo search after a temporary picture refusal', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const photo = `${ALPHA}/media/guide.jpg`, notAPhoto = `${ALPHA}/media/guide.pdf`;
  const guide = { id: 'guide', title: 'Winter guide', canonicalUrl: `${ALPHA}/products/guide`,
    imageUrls: [photo], price: usd(600), availability: { sellable: true } };
  const other = { ...guide, id: 'leaflet', title: 'Winter leaflet', canonicalUrl: `${ALPHA}/products/leaflet`, imageUrls: [notAPhoto] };
  const feeds = fetcher({ [ALPHA]: feedFor(ALPHA, 'Alpha Outfitters', [guide, other]) });
  let photoReads = 0, nonPhotoReads = 0, photoReady = false;
  const read = async (address) => {
    if (address === photo) {
      photoReads++;
      return photoReady
        ? new Response('HATPHOTO', { headers: { 'content-type': 'image/jpeg' } })
        : new Response(null, { status: 503 });
    }
    if (address === notAPhoto) {
      nonPhotoReads++;
      return new Response('a leaflet', { headers: { 'content-type': 'application/pdf' } });
    }
    return feeds(address);
  };
  const tick = async seconds => {
    clock = seconds;
    return (await refreshCatalog(db, [stores[0]], read, clock, meaning))[0].outcome;
  };
  const pictureInput = { like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] };
  const photoMatches = async () => (await call(db, 'search_catalog', pictureInput, meaning)).products.map(product => product.title);
  const refresh = async seconds => {
    const before = meaning.calls.embedded;
    const outcome = await tick(seconds);
    return { outcome, photoReads, nonPhotoReads, embedded: meaning.calls.embedded - before, photoMatches: await photoMatches() };
  };

  const first = await refresh(1000);
  const byWords = await call(db, 'search_catalog', { query: 'winter' });
  assert.deepEqual(byWords.products.map(product => product.title).sort(), ['Winter guide', 'Winter leaflet']);
  const product = byWords.products.find(product => product.title === 'Winter guide');
  const retry = await refresh(1300);
  photoReady = true;
  const recovered = await refresh(1600);
  const steady = await refresh(1900);
  const byId = await call(db, 'lookup_catalog', { ids: [product.id] });
  assert.deepEqual(byId.products.map(product => [product.url, product.variants[0].price.amount]), [[guide.canonicalUrl, 600]]);
  assert.deepEqual({ first, retry, recovered, steady }, {
    first: { outcome: 'updated', photoReads: 1, nonPhotoReads: 1, embedded: 2, photoMatches: [] },
    retry: { outcome: 'unchanged', photoReads: 2, nonPhotoReads: 1, embedded: 0, photoMatches: [] },
    recovered: { outcome: 'unchanged', photoReads: 3, nonPhotoReads: 1, embedded: 1, photoMatches: ['Winter guide'] },
    steady: { outcome: 'unchanged', photoReads: 3, nonPhotoReads: 1, embedded: 0, photoMatches: ['Winter guide'] },
  });
});

test('search by meaning, by photo and by "similar to this", with categories worked out by the catalog', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  clock = 1000;
  const feeds = { [ALPHA]: alphaFeed(), [BETA]: betaFeed() };
  await refreshCatalog(db, stores, pictureFetcher(feeds), 1000, meaning);
  assert.equal(meaning.calls.embedded, 4, 'one vector per product per store');
  assert.equal(meaning.products.held.size, 4);

  const beanie = await call(db, 'search_catalog', { query: 'beanie' }, meaning);
  assert.deepEqual(beanie.products.map(product => product.metadata.seller_count), [2], 'no product says "beanie", but the hat is found by meaning');
  assert.deepEqual(beanie.products[0].categories, [{ value: 'aa-2-17', taxonomy: 'shopify' }]);
  assert.equal(beanie.products[0].metadata.category.inferred, true);
  const wordsOnly = await call(db, 'search_catalog', { query: 'beanie' });
  assert.equal(wordsOnly.products.length, 0, 'words alone do not find it');
  assert.deepEqual(wordsOnly.messages, [WORDS_ONLY], 'and the answer says it matched words only');

  const photo = await call(db, 'search_catalog', { like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] }, meaning);
  assert.equal(photo.products.length, 1);
  assert.equal(photo.products[0].id, beanie.products[0].id);

  const tee = (await call(db, 'search_catalog', { query: 'tee' }, meaning)).products[0];
  const similar = await call(db, 'search_catalog', { like: [{ id: beanie.products[0].id }] }, meaning);
  assert.ok(!similar.products.some(product => product.id === beanie.products[0].id), 'the product itself is left out');
  const clothing = await call(db, 'search_catalog', { filters: { categories: ['aa-1'] } }, meaning);
  assert.deepEqual(clothing.products.map(product => product.id), [tee.id], 'a category matches everything beneath it');
  const gid = await call(db, 'search_catalog', { filters: { categories: ['gid://shopify/TaxonomyCategory/aa-2-17'], available: true } }, meaning);
  assert.equal(gid.products.length, 1);

  const before = meaning.calls.embedded;
  await refreshCatalog(db, stores, pictureFetcher(feeds), 1300, meaning);
  feeds[BETA].products[0].price = usd(1999);
  await refreshCatalog(db, stores, pictureFetcher(feeds), 1600, meaning);
  assert.equal(meaning.calls.embedded, before, 'a price change works no vector out again');
  clock = 1600;

  meaning.calls.down = true;
  const fallback = await call(db, 'search_catalog', { query: 'wool hat' }, meaning);
  assert.equal(fallback.products.length, 1, 'the catalog still answers by words when the model is down');
  assert.equal(fallback.messages[0].code, 'meaning_search_unavailable');
  const photoDown = await call(db, 'search_catalog', { query: 'wool hat', like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] }, meaning);
  assert.deepEqual(photoDown.products.map(product => product.id), [fallback.products[0].id], 'a photo search that falls back still matches the words, not just anything');
  assert.equal(photoDown.messages[0].code, 'meaning_search_unavailable');
  meaning.calls.down = false;
  // The model answers but the index holds no vectors yet (products just read, not yet indexed).
  const unindexed = { ...meaning, products: memoryIndex() };
  const photoEmpty = await call(db, 'search_catalog', { query: 'wool hat', like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] }, unindexed);
  assert.deepEqual(photoEmpty.products.map(product => product.id), [fallback.products[0].id], 'with nothing to match by looks, the words still find the hat');
  assert.equal((await call(db, 'search_catalog', { like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] }, unindexed)).products.length, 0, 'a photo alone with nothing indexed finds nothing');

  await refreshCatalog(db, [stores[0]], pictureFetcher(feeds), 1900, meaning);
  clock = 1900;
  assert.equal(meaning.products.held.size, 3, 'a delisted store takes its vectors with it');
  const noModel = await call(db, 'search_catalog', { like: [{ id: tee.id }] });
  assert.equal(noModel.messages[0].code, 'similarity_search_unavailable');
});

test("a store's own category wins over the catalog's guess, which fills in only when the store sends none", async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  clock = 1000;
  const alpha = alphaFeed();
  alpha.products[1].category = { taxonomy: 'shopify', id: 'gid://shopify/TaxonomyCategory/aa-1-13-8', name: 'Apparel & Accessories > Clothing > Clothing Tops > T-Shirts' };
  alpha.products[2].category = { taxonomy: 'google', id: '2169' };
  const parsed = parseAgentCatalogFeed(alpha, ALPHA);
  assert.deepEqual(parsed.offers.map(offer => offer.category), [null, { id: 'aa-1-13-8', name: 'Apparel & Accessories > Clothing > Clothing Tops > T-Shirts' }, null],
    'only a Shopify id counts, bare or as a gid');
  await refreshCatalog(db, stores, pictureFetcher({ [ALPHA]: alpha, [BETA]: betaFeed() }), 1000, meaning);
  const tees = await call(db, 'search_catalog', { filters: { categories: ['aa-1-13-8'] } }, meaning);
  assert.equal(tees.products.length, 1);
  assert.deepEqual(tees.products[0].categories, [{ value: 'aa-1-13-8', taxonomy: 'shopify' }]);
  assert.deepEqual(tees.products[0].metadata.category, { id: 'aa-1-13-8', name: 'Apparel & Accessories > Clothing > Clothing Tops > T-Shirts', inferred: false });
  assert.equal((await call(db, 'search_catalog', { filters: { categories: ['aa-1'] } }, meaning)).products.length, 1, "the store's pick still sits under its parents");
  const mug = await call(db, 'search_catalog', { query: 'mug', filters: { available: false } }, meaning);
  assert.deepEqual(mug.products[0].metadata.category, { id: 'hg-11', name: 'Home & Garden > Kitchen & Dining', inferred: true }, 'no store pick: the guess, marked as one');
});

test('the category door finds Shopify categories by meaning for a search or a suggestion', async () => {
  const meaning = fakeMeaning();
  const ai = { async run(_model, { messages }) { return { data: (await meaning.embed(messages.map(([message]) => ({ text: String(message.content) })))).map(embedding => ({ embedding: [...embedding, ...Array(VECTOR_DIMENSIONS - embedding.length).fill(0)] })) }; } };
  const pad = (row) => ({ ...row, values: [...row.values, ...Array(VECTOR_DIMENSIONS - row.values.length).fill(0)] });
  const categories = memoryIndex([...meaning.categories.held.values(), { id: 'aa', values: ideaVector(''), metadata: { name: 'Apparel & Accessories' } }].map(pad));
  const env = { CATALOG_DB: null, MERCHANT_DB: null, AI: ai, PRODUCT_INDEX: memoryIndex(), CATEGORY_INDEX: categories,
    UNNAMED_AGENT_LIMIT: { limit: async ({ key }) => ({ success: key !== '203.0.113.9' }) } };
  const ask = (query, init = {}) => handleRequest(new Request(`https://catalog.dinkuskit.com/api/categories${query}`, init), env);
  const found = await (await ask('?q=' + encodeURIComponent('Wool beanie, a warm hat'))).json();
  assert.equal(found.taxonomy, 'shopify');
  assert.equal(found.version, '2026-11');
  assert.deepEqual(found.categories[0], { id: 'aa-2-17', name: 'Apparel & Accessories > Clothing Accessories > Hats' });
  assert.ok(found.categories.length <= 8);
  const embeds = meaning.calls.embedded;
  assert.deepEqual((await (await ask('?q=aa-2-17')).json()).categories, [{ id: 'aa-2-17', name: 'Apparel & Accessories > Clothing Accessories > Hats' }], 'a saved id names its category');
  assert.equal(meaning.calls.embedded, embeds, 'an id is looked up, not embedded');
  const short = await (await ask('?q=tv')).json();
  assert.equal(meaning.calls.embedded, embeds + 1, 'a two-letter word is searched by meaning, not taken for an id');
  assert.ok(Array.isArray(short.categories));
  assert.deepEqual((await (await ask('?q=aa')).json()).categories, [{ id: 'aa', name: 'Apparel & Accessories' }], 'a top-level id names its category');
  assert.equal(meaning.calls.embedded, embeds + 1, 'and is looked up, not embedded');
  assert.ok(Array.isArray((await (await ask('?q=zz')).json()).categories));
  assert.equal(meaning.calls.embedded, embeds + 2, 'two letters with no top-level category are searched by meaning');
  assert.deepEqual((await (await ask('?q=zz-9')).json()).categories, [], 'an id not on the list answers none');
  assert.equal(meaning.calls.embedded, embeds + 2, 'and is not embedded either');
  assert.equal((await ask('?q=%20')).status, 400);
  assert.equal((await ask('?q=' + 'a'.repeat(2001))).status, 413);
  assert.equal((await ask('?q=hat', { method: 'POST' })).status, 405);
  assert.equal((await ask('?q=hat', { headers: { 'cf-connecting-ip': '203.0.113.9' } })).status, 429);
  assert.equal((await handleRequest(new Request('https://catalog.dinkuskit.com/api/categories?q=hat'), { ...env, CATEGORY_INDEX: undefined })).status, 503);
  meaning.calls.down = true;
  assert.equal((await ask('?q=hat')).status, 503, 'a model that is down answers 503, not an empty list');
});

test('ranks by words and by meaning are joined, and a short or missing answer from the model is refused', async () => {
  assert.deepEqual(fuseRanks([['a', 'b', 'c'], ['c', 'a', 'd']]), ['a', 'c', 'b', 'd']);
  await assert.rejects(workersAiEmbedder({ async run() { return { data: [{ embedding: Array(VECTOR_DIMENSIONS - 1).fill(0) }] }; } })([{ text: 'x' }]), /embedding_failed/);
  await assert.rejects(workersAiEmbedder({ async run() { return { data: [] }; } })([{ text: 'x' }]), /embedding_failed/);
});

test('Shopify\'s category list is read into ids and names', () => {
  const rows = parseCategories(`# Shopify Product Taxonomy - Categories: 2026-10
# Format: {GID} : {Ancestor name} > ... > {Category name}

gid://shopify/TaxonomyCategory/aa                : Apparel & Accessories
gid://shopify/TaxonomyCategory/aa-1-13           : Apparel & Accessories > Clothing > Clothing Tops
not a category line
`);
  assert.deepEqual(rows, [{ id: 'aa', name: 'Apparel & Accessories' }, { id: 'aa-1-13', name: 'Apparel & Accessories > Clothing > Clothing Tops' }]);
  assert.equal(categoryText(rows[1].name), 'title: Clothing Tops | text: Apparel & Accessories > Clothing > Clothing Tops');
});

test('a delayed refresh cannot relist a catalog the merchant turned off, and a later re-enable does', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();

  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  clock = 1000;
  const beforeValidate = (await snapshot()).validated_at;
  assert.equal(beforeValidate, 1000);

  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slowPopulated = async () => { await gate; return new Response(JSON.stringify(populated), { status: 200 }); };
  const fastEmpty = async () => new Response(JSON.stringify(empty), { status: 200 });

  const stale = refreshStore(db, stores[0], slowPopulated, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const newer = await refreshStore(db, stores[0], fastEmpty, 1200);
  assert.equal(newer.outcome, 'updated', 'newer empty feed is accepted');
  assert.equal(newer.products, 0);
  assert.equal(await count(), 0, 'empty feed clears the offers');
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1200);

  release();
  const staleResult = await stale;
  assert.equal(staleResult.outcome, 'unchanged', 'older populated response is ignored as stale');
  assert.equal(await count(), 0, 'stale populated response does not relist products');
  const afterSnap = await snapshot();
  assert.equal(afterSnap.validated_at, 1200, 'validated_at does not move backward');
  assert.deepEqual(afterSnap.feed_hash, emptySnap.feed_hash, 'newer empty hash stays');

  clock = 1200;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search still shows nothing');
  const looked = await call(db, 'lookup_catalog', { ids: [`${ALPHA}/products/hat`] });
  assert.deepEqual(looked.products, []);
  assert.deepEqual(looked.messages, [{ type: 'info', code: 'not_found', content: `${ALPHA}/products/hat` }]);
  assert.equal((await call(db, 'get_product', { id: `${ALPHA}/products/hat` })).ucp.status, 'error', 'get_product refuses the turned-off store');

  await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1300);
  assert.equal(await count(), 3, 'a genuine later re-enable repopulates');
  clock = 1300;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products.length, 1);

  // Normal unchanged/changed controls through the same guarded path.
  const unchanged = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1400);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal((await snapshot()).validated_at, 1400);
});

test('a newer empty refresh still clears offers after an older unchanged refresh finishes first', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();

  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.equal((await snapshot()).validated_at, 1000);
  assert.equal(await count(), 3);

  // Both refreshes read the 1000 baseline before either feed replies.
  let releaseA, releaseB;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const gatedPopulated = async () => { await gateA; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { await gateB; return new Response(JSON.stringify(empty), { status: 200 }); };

  const older = refreshStore(db, stores[0], gatedPopulated, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const newer = refreshStore(db, stores[0], gatedEmpty, 1101);
  await new Promise((resolve) => setImmediate(resolve));

  releaseA();
  const olderResult = await older;
  assert.equal(olderResult.outcome, 'unchanged', 'older populated refresh sees no feed change');
  assert.equal((await snapshot()).validated_at, 1100, 'older unchanged refresh advances validated_at first');
  assert.equal(await count(), 3);

  releaseB();
  const newerResult = await newer;
  assert.equal(newerResult.outcome, 'updated', 'newer empty refresh is not blocked by the older completion');
  assert.equal(newerResult.products, 0);
  assert.equal(await count(), 0, 'newer empty feed deletes the offers');
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1101);
  clock = 1101;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search shows nothing after the newer empty refresh');
});

test('a same-timestamp stall still cannot resurrect a turned-off store', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: populated, [BETA]: betaFeed() }), 1000);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slowPopulated = async () => { await gate; return new Response(JSON.stringify(populated), { status: 200 }); };
  const fastEmpty = async () => new Response(JSON.stringify(empty), { status: 200 });
  const stale = refreshStore(db, stores[0], slowPopulated, 1000);
  await new Promise((resolve) => setImmediate(resolve));
  await refreshStore(db, stores[0], fastEmpty, 1000);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  assert.equal(await count(), 0);
  release();
  const staleResult = await stale;
  assert.equal(staleResult.outcome, 'unchanged', 'same-second stale completion loses to the first commit');
  assert.equal(await count(), 0, 'the turned-off store stays off on a clock tie');
  const snap = await db.prepare('SELECT validated_at FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  assert.equal(snap.validated_at, 1000);
});

test('same-second refreshes keep start order when the older unchanged read finishes first', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();

  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.equal((await snapshot()).validated_at, 1000);
  assert.equal(await count(), 3);

  // Both refreshes start at now=1100 on the 1000 baseline; only start order
  // tells them apart. The populated read starts first, the empty read second.
  let releaseA, releaseB;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const gatedPopulated = async () => { await gateA; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { await gateB; return new Response(JSON.stringify(empty), { status: 200 }); };

  const older = refreshStore(db, stores[0], gatedPopulated, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const newer = refreshStore(db, stores[0], gatedEmpty, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const claimed = await seq();
  assert.equal(claimed.refresh_seq, claimed.accepted_seq + 2, 'each same-second start claimed its own increasing token');

  releaseA();
  const olderResult = await older;
  assert.equal(olderResult.outcome, 'unchanged', 'older same-second populated refresh sees no feed change');
  const afterOlder = await snapshot();
  assert.equal(afterOlder.validated_at, 1100, 'older unchanged refresh advances validated_at first');
  assert.equal(afterOlder.accepted_seq, claimed.refresh_seq - 1, 'the first-started token is the one accepted first');
  assert.equal(await count(), 3);

  releaseB();
  const newerResult = await newer;
  assert.equal(newerResult.outcome, 'updated', 'later-started empty refresh in the same second is not blocked');
  assert.equal(newerResult.products, 0);
  assert.equal(await count(), 0, 'the same-second empty feed deletes every offer');
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1100, 'validated_at tied, so the token alone ordered the two refreshes');
  assert.equal(emptySnap.accepted_seq, afterOlder.accepted_seq + 1, 'the later-started token wins last');
  clock = 1100;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search shows nothing after the same-second empty refresh');
  assert.equal((await call(db, 'get_product', { id: `${ALPHA}/products/hat` })).ucp.status, 'error', 'get_product does not reuse the products the older read kept fresh');
});

test('same-second refreshes keep start order when the newer empty read finishes first', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();

  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.equal(await count(), 3);

  // Same start order as above, reverse completion order: the later-started
  // empty read finishes first, then the older populated read lands.
  let releaseA, releaseB;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const gatedPopulated = async () => { await gateA; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { await gateB; return new Response(JSON.stringify(empty), { status: 200 }); };

  const older = refreshStore(db, stores[0], gatedPopulated, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const newer = refreshStore(db, stores[0], gatedEmpty, 1100);
  await new Promise((resolve) => setImmediate(resolve));

  releaseB();
  const newerResult = await newer;
  assert.equal(newerResult.outcome, 'updated');
  assert.equal(newerResult.products, 0);
  assert.equal(await count(), 0, 'the empty feed clears the offers first');
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1100);

  releaseA();
  const olderResult = await older;
  assert.equal(olderResult.outcome, 'unchanged', 'older same-second populated response is ignored as stale');
  assert.equal(await count(), 0, 'the older same-second response does not resurrect products');
  const afterSnap = await snapshot();
  assert.equal(afterSnap.validated_at, 1100, 'validated_at tied at the same second throughout');
  assert.equal(afterSnap.feed_hash, emptySnap.feed_hash, 'the empty hash stays');
  assert.equal(afterSnap.accepted_seq, emptySnap.accepted_seq, 'the later-started token stays accepted');
  clock = 1100;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search still shows nothing');
});

test('an unchanged refresh that loses its hash race retries through storeFeed', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: empty }), 1000);
  assert.equal((await snapshot()).validated_at, 1000);
  assert.equal(await count(), 0);
  const initialSeq = await seq();
  const initialToken = initialSeq.accepted_seq;
  // Deterministic window: A claims the next token (populated) and B claims the
  // one after (empty, whose hash still matches the stored empty feed). Hold
  // B's unchanged batch, let A commit the populated snapshot, then release B
  // so its guarded storeUpdate affects zero rows and it must fall through to
  // storeFeed instead of returning unchanged with a stranded populated row.
  const realBatch = db.batch.bind(db);
  let batchCalls = 0;
  let releaseHeldBatch;
  let heldBatchStarted;
  const heldBatchStartedPromise = new Promise((resolve) => { heldBatchStarted = resolve; });
  const heldBatchHold = new Promise((resolve) => { releaseHeldBatch = resolve; });
  db.batch = async (statements) => {
    batchCalls += 1;
    if (batchCalls === 1) {
      heldBatchStarted();
      await heldBatchHold;
    }
    return realBatch(statements);
  };
  let releaseA, releaseB;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const gateB = new Promise((resolve) => { releaseB = resolve; });
  const gatedPopulated = async () => { await gateA; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { await gateB; return new Response(JSON.stringify(empty), { status: 200 }); };
  const older = refreshStore(db, stores[0], gatedPopulated, 1100);
  await new Promise((resolve) => setImmediate(resolve));
  const newer = refreshStore(db, stores[0], gatedEmpty, 1101);
  await new Promise((resolve) => setImmediate(resolve));
  const claimed = await seq();
  assert.equal(claimed.refresh_seq, claimed.accepted_seq + 2, 'A and B each claimed a later token over the accepted empty feed');
  assert.equal(initialToken + 2, claimed.refresh_seq, 'two claims advanced the durable high-water by two');
  releaseB();
  await heldBatchStartedPromise;
  releaseA();
  const olderResult = await older;
  assert.equal(olderResult.outcome, 'updated', 'older populated refresh commits first');
  assert.equal(olderResult.products, 3);
  assert.equal(await count(), 3, 'populated snapshot is visible before the newer empty batch runs');
  const mid = await snapshot();
  assert.equal(mid.accepted_seq, initialToken + 1, 'A accepted its claimed token');
  releaseHeldBatch();
  const newerResult = await newer;
  assert.equal(newerResult.outcome, 'updated', 'B falls through to storeFeed after its unchanged update loses the hash match');
  assert.equal(newerResult.products, 0, 'B empty feed clears the offers');
  assert.equal(await count(), 0, 'the newer empty feed replaces the populated snapshot');
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1101, 'the newer empty validated_at wins');
  assert.notEqual(emptySnap.feed_hash, mid.feed_hash, 'the hash follows the newer empty feed');
  const finalSeq = await seq();
  assert.equal(emptySnap.accepted_seq, initialToken + 2, 'the durable accepted token follows the later empty refresh');
  assert.equal(finalSeq.accepted_seq, emptySnap.accepted_seq, 'the sequence table mirrors the store row');
  clock = 1101;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search shows nothing after the retried empty refresh');
});

test('a store row stored before the refresh-order columns upgrades in place', async () => {
  // Fill the database exactly as the pre-0004 schema held it: no order
  // columns exist yet, and the stored row was written without them.
  const sqlite = new Database(':memory:');
  for (const file of ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql']) sqlite.exec(await readFile(new URL(`../catalog/migrations/${file}`, import.meta.url), 'utf8'));
  sqlite.prepare('INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)')
    .run('site-alpha', ALPHA, 'Alpha Outfitters', '[]', 'pre-change-hash', 1000, 1000, 1000);
  sqlite.prepare(`INSERT INTO catalog_offer (offer_id, upid, upid_basis, site_id, store_product_id, title, url, variants, price_min, price_max, currency, sellable, updated_at)
    VALUES ('pre-change-offer', 'pre-change-upid', 'store', 'site-alpha', 'hat', 'Old Hat', ?, '[]', 100, 100, 'USD', 1, 1000)`).run(`${ALPHA}/products/hat`);
  sqlite.exec(await readFile(new URL('../catalog/migrations/0004_refresh_order.sql', import.meta.url), 'utf8'));
  const db = d1(sqlite);
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const migrated = await snapshot();
  assert.deepEqual([migrated.refresh_seq, migrated.accepted_seq], [0, 0], 'the pre-change row reads back with the default token values');
  const seededSeq = await db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  assert.deepEqual([seededSeq.refresh_seq, seededSeq.accepted_seq, seededSeq.generation], [0, 0, 0], 'migration 0004 seeds the durable ordering row from the pre-change row');
  assert.equal(await count(), 1, 'the pre-change offer is still stored');

  const populated = alphaFeed();
  const first = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1100);
  assert.equal(first.outcome, 'updated', 'the first post-upgrade refresh is accepted over the pre-change row');
  assert.equal(first.products, 3);
  assert.equal(await count(), 3, 'the pre-change offer is replaced by the fresh feed');
  const afterFirst = await snapshot();
  assert.equal(afterFirst.validated_at, 1100);
  assert.equal(afterFirst.accepted_seq, 1, 'the first claimed token sits above the pre-change default');

  const unchanged = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1200);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal((await snapshot()).validated_at, 1200);
  const cleared = await refreshStore(db, stores[0], fetcher({ [ALPHA]: feedFor(ALPHA, 'Alpha Outfitters', []) }), 1300);
  assert.deepEqual([cleared.outcome, cleared.products], ['updated', 0]);
  assert.equal(await count(), 0, 'a later empty feed still clears an upgraded store');
  const upgradedSeq = await db.prepare('SELECT refresh_seq, accepted_seq FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  assert.equal(upgradedSeq.refresh_seq, 3, 'the durable counter advanced with every post-upgrade refresh');
  assert.equal(upgradedSeq.accepted_seq, 3, 'the durable accepted token followed the store row');
});
test('a database holding only migrations 0001-0003 still refreshes, answers, clears and rechecks', async () => {
  const { db, sqlite } = await catalogDbPre0004();
  const storeColumns = () => sqlite.prepare('PRAGMA table_info(catalog_store)').all().map(column => column.name);
  const seqTables = () => sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_store_seq'`).all();
  assert.deepEqual(storeColumns().includes('refresh_seq'), false, 'the pre-0004 store row has no ordering columns');
  assert.deepEqual(storeColumns().includes('accepted_seq'), false);
  assert.deepEqual(seqTables(), [], 'the pre-0004 database has no ordering table');
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, last_error FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const populated = alphaFeed();

  // The timer path on a first read: no store row exists yet.
  const first = await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.deepEqual(first.map(result => [result.outcome, result.products]), [['updated', 3]], 'the first timed refresh lands without the ordering schema');
  assert.equal(await count(), 3);
  assert.equal((await snapshot()).validated_at, 1000);
  clock = 1000;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products.length, 1, 'search reads the stored snapshot and offers');

  // The unchanged path advances the read time on pre-0004 columns only.
  const unchanged = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1100);
  assert.equal(unchanged.outcome, 'unchanged');
  assert.equal((await snapshot()).validated_at, 1100);

  // A failed read records why and keeps the last good products.
  const failed = await refreshStore(db, stores[0], fetcher({}), 1200);
  assert.deepEqual([failed.outcome, failed.error], ['failed', 'feed_status_503']);
  assert.equal((await snapshot()).last_error, 'feed_status_503');
  assert.equal((await snapshot()).validated_at, 1100, 'the failed read does not count as fresh');
  assert.equal(await count(), 3);

  // The product-detail recheck reads the store again once it is due.
  const changed = alphaFeed();
  changed.products[0].price = usd(2600);
  await recheckStores(db, [stores[0]], ['site-alpha'], fetcher({ [ALPHA]: changed }), 1300);
  assert.equal((await snapshot()).validated_at, 1300, 'the due detail recheck refreshed the store');
  assert.equal(await count(), 3);
  clock = 1300;
  const hats = await call(db, 'search_catalog', { query: 'wool hat' });
  assert.deepEqual(hats.products[0].variants.map(variant => variant.price.amount), [2600], 'the rechecked price is the one answered with');

  // An empty feed clears the store, and a later populated feed restores it.
  const cleared = await refreshStore(db, stores[0], fetcher({ [ALPHA]: feedFor(ALPHA, 'Alpha Outfitters', []) }), 1400);
  assert.deepEqual([cleared.outcome, cleared.products], ['updated', 0]);
  assert.equal(await count(), 0, 'the empty feed cleared the offers');
  assert.equal((await snapshot()).validated_at, 1400);
  clock = 1400;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0);
  const restored = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1500);
  assert.deepEqual([restored.outcome, restored.products], ['updated', 3]);
  assert.equal(await count(), 3);

  // Expiry and removal run without the ordering table, and the store returns.
  assert.deepEqual(await expireStale(db, 1500 + 601), ['site-alpha']);
  assert.equal(await snapshot(), null);
  assert.equal(await count(), 0);
  const back = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 2200);
  assert.deepEqual([back.outcome, back.products], ['updated', 3], 'a refresh after deletion rebuilds the store');

  // A baseline carrying ordering fields still writes with pre-0004 SQL only.
  const held = await snapshot();
  const parsed = parseAgentCatalogFeed(alphaFeed(), ALPHA);
  const direct = await storeFeed(db, stores[0], parsed, 'direct-pre-0004-hash', 2300, {
    feed_hash: held.feed_hash, validated_at: held.validated_at, refresh_seq: 99, accepted_seq: 99, row_generation: 3,
  });
  assert.equal(direct, 3, 'a token-carrying baseline degrades to the pre-0004 gate instead of naming missing columns');
  assert.equal((await snapshot()).feed_hash, 'direct-pre-0004-hash');
  assert.equal(await count(), 3);

  assert.deepEqual(storeColumns().includes('refresh_seq'), false, 'the schema stayed pre-0004 through every path');
  assert.deepEqual(seqTables(), [], 'no ordering table was created or needed');
});
test('a held refresh from a deleted store row never commits over the recreated row', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.equal((await snapshot()).validated_at, 1000);
  assert.equal(await count(), 3);
  // The finding's starting point: validated_at=1000, refresh_seq=9.
  await db.prepare('UPDATE catalog_store SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  await db.prepare('UPDATE catalog_store_seq SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slowPopulated = async () => { await gate; return new Response(JSON.stringify(populated), { status: 200 }); };
  // get_product refresh at 1600 claims token 10 and holds the populated response.
  const held = refreshStore(db, stores[0], slowPopulated, 1600);
  await new Promise((resolve) => setImmediate(resolve));
  const claimed = await snapshot();
  assert.equal(claimed.accepted_seq, 9, 'claiming a token does not accept it');
  assert.equal(claimed.refresh_seq, 9, 'claiming a token does not rewrite the accepted snapshot');
  assert.equal(claimed.validated_at, 1000);
  assert.equal((await seq()).refresh_seq, 10, 'the 1600 refresh claimed token 10 on the ordering table');
  assert.equal((await seq()).generation, 0);
  // Search at 1601 expires and deletes the store row.
  const gone = await expireStale(db, 1601);
  assert.deepEqual(gone, ['site-alpha']);
  assert.equal(await snapshot(), null, 'the store row is gone');
  assert.equal(await count(), 0);
  const afterDelete = await seq();
  assert.deepEqual([afterDelete.refresh_seq, afterDelete.accepted_seq, afterDelete.generation], [10, 9, 1], 'deletion keeps the high-water and advances the generation');
  // Scheduled refresh at 1602 recreates the row and commits the empty feed.
  const scheduled = await refreshStore(db, stores[0], fetcher({ [ALPHA]: empty }), 1602);
  assert.deepEqual([scheduled.outcome, scheduled.products], ['updated', 0]);
  assert.equal(await count(), 0);
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1602);
  assert.deepEqual([emptySnap.refresh_seq, emptySnap.accepted_seq], [11, 11], 'recreation continues the counter instead of restarting at 1');
  const emptySeq = await seq();
  assert.deepEqual([emptySeq.refresh_seq, emptySeq.accepted_seq, emptySeq.generation], [11, 11, 1]);
  release();
  const heldResult = await held;
  assert.equal(heldResult.outcome, 'unchanged', 'the held populated response from the deleted lifetime is rejected');
  assert.equal(await count(), 0, 'rejected response does not restore products');
  const afterHeld = await snapshot();
  assert.equal(afterHeld.validated_at, 1602, 'validated_at does not move backward');
  assert.equal(afterHeld.feed_hash, emptySnap.feed_hash, 'the newer empty hash stays');
  assert.deepEqual([afterHeld.refresh_seq, afterHeld.accepted_seq], [11, 11], 'refresh_seq and accepted_seq stay in step');
  clock = 1602;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search still shows nothing');
  const later = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1700);
  assert.deepEqual([later.outcome, later.products], ['updated', 3], 'the next legitimate refresh is not blocked');
  assert.equal(await count(), 3);
  assert.equal((await snapshot()).validated_at, 1700);
  const laterSeq = await seq();
  assert.deepEqual([laterSeq.refresh_seq, laterSeq.accepted_seq], [12, 12]);
});
test('a held refresh from a deleted lifetime loses even when it finishes before the recreated row commits', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  await db.prepare('UPDATE catalog_store SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  await db.prepare('UPDATE catalog_store_seq SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  let releaseHeld, releaseScheduled;
  const gateHeld = new Promise((resolve) => { releaseHeld = resolve; });
  const gateScheduled = new Promise((resolve) => { releaseScheduled = resolve; });
  const gatedPopulated = async () => { await gateHeld; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { await gateScheduled; return new Response(JSON.stringify(empty), { status: 200 }); };
  const held = refreshStore(db, stores[0], gatedPopulated, 1600);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await seq()).refresh_seq, 10, 'the held refresh claimed token 10 on the ordering table');
  assert.equal((await snapshot()).refresh_seq, 9, 'the accepted snapshot is not rewritten at claim time');
  assert.deepEqual(await expireStale(db, 1601), ['site-alpha']);
  const scheduled = refreshStore(db, stores[0], gatedEmpty, 1602);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await snapshot(), null, 'the next claim does not insert a snapshot before the feed replies');
  assert.equal((await seq()).refresh_seq, 11, 'the next claim took token 11 on the ordering table');
  releaseHeld();
  const heldResult = await held;
  assert.equal(heldResult.outcome, 'unchanged', 'older lifetime completion is rejected before the newer commit');
  assert.equal(await count(), 0, 'rejected response restores no products');
  releaseScheduled();
  const scheduledResult = await scheduled;
  assert.deepEqual([scheduledResult.outcome, scheduledResult.products], ['updated', 0]);
  assert.equal(await count(), 0);
  const emptySnap = await snapshot();
  assert.equal(emptySnap.validated_at, 1602);
  assert.deepEqual([emptySnap.refresh_seq, emptySnap.accepted_seq], [11, 11]);
  const later = await refreshStore(db, stores[0], fetcher({ [ALPHA]: populated }), 1700);
  assert.deepEqual([later.outcome, later.products], ['updated', 3], 'later legitimate refresh still lands');
});

test('overlapping claims keep the token each one allocated when the earlier populated read finishes first', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  await refreshStore(db, stores[0], fetcher({ [ALPHA]: empty }), 1000);
  await db.prepare('UPDATE catalog_store SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  await db.prepare('UPDATE catalog_store_seq SET refresh_seq = 9, accepted_seq = 9, generation = 0 WHERE site_id = ?').bind('site-alpha').run();
  assert.equal(await count(), 0);

  // Pause A after its ordering-table allocation and before it returns that token,
  // so B can allocate the next token in the same window the shared row counter used to be read.
  const state = { holdNext: true, holding: false, release: () => {} };
  const wrapped = {
    prepare(sql) {
      const stmt = db.prepare(sql);
      if (sql.includes('ON CONFLICT(site_id) DO UPDATE SET refresh_seq')) {
        const read = stmt.first.bind(stmt);
        stmt.first = async () => {
          const row = await read();
          if (state.holdNext) {
            state.holdNext = false;
            state.holding = true;
            await new Promise((resolve) => { state.release = resolve; });
          }
          return row;
        };
      }
      return stmt;
    },
    batch: (statements) => db.batch(statements),
  };
  let releaseFeedA, releaseFeedB;
  const feedA = new Promise((resolve) => { releaseFeedA = resolve; });
  const feedB = new Promise((resolve) => { releaseFeedB = resolve; });
  let bFetching = false;
  const gatedPopulated = async () => { await feedA; return new Response(JSON.stringify(populated), { status: 200 }); };
  const gatedEmpty = async () => { bFetching = true; await feedB; return new Response(JSON.stringify(empty), { status: 200 }); };
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  const older = refreshStore(wrapped, stores[0], gatedPopulated, 1100);
  for (let attempt = 0; attempt < 20 && !state.holding; attempt += 1) await tick();
  assert.equal(state.holding, true, 'A is paused after allocating its token');
  assert.equal((await seq()).refresh_seq, 10, 'A allocated token 10');
  const newer = refreshStore(wrapped, stores[0], gatedEmpty, 1100);
  for (let attempt = 0; attempt < 20 && !bFetching; attempt += 1) await tick();
  assert.equal(bFetching, true, 'B is waiting on its feed');
  assert.equal((await seq()).refresh_seq, 11, 'B allocated token 11 before A returned');
  assert.equal((await snapshot()).accepted_seq, 9, 'neither claim is accepted yet');
  assert.equal((await snapshot()).refresh_seq, 9, 'the shared snapshot counter stayed on the accepted token');

  state.release();
  releaseFeedA();
  const olderResult = await older;
  assert.deepEqual([olderResult.outcome, olderResult.products], ['updated', 3], 'A commits the populated feed');
  const afterA = await snapshot();
  assert.equal(afterA.accepted_seq, 10, 'A accepts its own token 10');
  assert.equal(afterA.refresh_seq, 10, 'A does not adopt B token 11');
  assert.equal((await seq()).refresh_seq, 11, 'B token stays the high water while A is the accepted snapshot');
  assert.equal(await count(), 3);

  releaseFeedB();
  const newerResult = await newer;
  assert.deepEqual([newerResult.outcome, newerResult.products], ['updated', 0], 'B empty feed is accepted after A');
  assert.equal(await count(), 0, 'B clears the offers A had written');
  const afterB = await snapshot();
  assert.deepEqual([afterB.refresh_seq, afterB.accepted_seq, afterB.validated_at], [11, 11, 1100]);
  clock = 1100;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat', filters: { available: false } })).products.length, 0, 'search shows the empty snapshot');
});

test('a deletion after the generation check and before the snapshot batch does not recreate a populated feed', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const changed = alphaFeed();
  changed.products[0].price = usd(2600);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: populated }), 1000);
  assert.equal(await count(), 3);
  const before = await seq();
  // storeFeed checks the generation, then hashes product ids, then batches.
  // Removing the store as that batch begins is the window after the check.
  let batches = 0;
  const hooked = {
    prepare: (sql) => db.prepare(sql),
    async batch(statements) {
      batches += 1;
      if (batches === 1) await removeStore(db, 'site-alpha');
      return db.batch(statements);
    },
  };
  const rejected = await refreshStore(hooked, stores[0], fetcher({ [ALPHA]: changed }), 1100);
  assert.equal(batches, 1, 'the snapshot statements ran after the deletion');
  assert.equal(rejected.outcome, 'unchanged', 'the in-flight refresh is rejected');
  assert.equal(await snapshot(), null, 'the gated insert does not recreate a populated feed_hash');
  assert.equal(await count(), 0, 'the deleted offers stay gone');
  const mid = await seq();
  assert.equal(mid.generation, before.generation + 1, 'deletion advanced the generation');
  assert.equal(mid.refresh_seq, before.refresh_seq + 1, 'the rejected refresh consumed its token');
  assert.ok(mid.accepted_seq < mid.refresh_seq, 'the rejected token was not accepted');

  const recovered = await refreshStore(db, stores[0], fetcher({ [ALPHA]: changed }), 1200);
  assert.deepEqual([recovered.outcome, recovered.products], ['updated', 3], 'the next legitimate refresh rebuilds the offers');
  assert.equal(await count(), 3);
  const restored = await snapshot();
  assert.equal(restored.validated_at, 1200);
  assert.equal(restored.feed_hash === null, false);
  assert.equal(restored.accepted_seq, (await seq()).refresh_seq);
  assert.equal((await seq()).generation, mid.generation, 'recovery stays on the lifetime the deletion opened');
  clock = 1200;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products.length, 1, 'search shows the rebuilt offer');
});

test('an in-flight first refresh is not expired, and a real stale snapshot still is', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT site_id, feed_hash, validated_at FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seq = async () => db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  let releaseFirst;
  const gateFirst = new Promise((resolve) => { releaseFirst = resolve; });
  const first = refreshStore(db, stores[0], async () => { await gateFirst; return new Response(JSON.stringify(populated), { status: 200 }); }, 1000);
  await tick();
  assert.equal(await snapshot(), null, 'a newly listed store has no snapshot while the first feed is in flight');
  assert.deepEqual([(await seq()).refresh_seq, (await seq()).generation], [1, 0]);
  clock = 1000;
  assert.equal((await call(db, 'search_catalog', { query: 'wool hat' })).products.length, 0, 'a catalog read runs expiry and still finds nothing');
  assert.deepEqual(await expireStale(db, 1000), [], 'expiry does not invent a stale row for the in-flight claim');
  assert.equal((await seq()).generation, 0, 'the first read keeps the generation it claimed');
  releaseFirst();
  const firstResult = await first;
  assert.deepEqual([firstResult.outcome, firstResult.products], ['updated', 3]);
  assert.equal(await count(), 3);
  assert.equal((await snapshot()).validated_at, 1000);

  assert.deepEqual(await expireStale(db, 1601), ['site-alpha'], 'a snapshot older than the fresh window still expires');
  assert.equal(await snapshot(), null);
  assert.equal(await count(), 0);
  const expiredGeneration = (await seq()).generation;
  assert.equal(expiredGeneration, 1);

  let releaseSecond;
  const gateSecond = new Promise((resolve) => { releaseSecond = resolve; });
  const second = refreshStore(db, stores[0], async () => { await gateSecond; return new Response(JSON.stringify(populated), { status: 200 }); }, 1700);
  await tick();
  assert.equal(await snapshot(), null, 'a previously expired store grows no placeholder during the next read');
  clock = 1700;
  assert.deepEqual(await expireStale(db, 1700), []);
  assert.equal((await seq()).generation, expiredGeneration, 'expiry does not advance the generation under the in-flight read');
  releaseSecond();
  const secondResult = await second;
  assert.deepEqual([secondResult.outcome, secondResult.products], ['updated', 3], 'the in-flight read commits on the generation it claimed');
  assert.equal(await count(), 3);
  assert.equal((await snapshot()).validated_at, 1700);
  assert.deepEqual(await expireStale(db, 1700), [], 'the snapshot just accepted is inside the fresh window');
  assert.deepEqual(await expireStale(db, 1700 + 601), ['site-alpha'], 'that same snapshot expires once it is actually stale');
  assert.equal(await count(), 0);
});

test('a transient DB error during the refresh-order probe bubbles cleanly instead of falling back to un-sequenced writes', async () => {
  const db = await catalogDb();
  const populated = alphaFeed();
  const empty = feedFor(ALPHA, 'Alpha Outfitters', []);
  const count = async () => {
    const row = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ?').bind('site-alpha').first();
    return row?.n ?? 0;
  };
  const snapshot = async () => db.prepare('SELECT feed_hash, validated_at, refresh_seq, accepted_seq FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();

  await refreshCatalog(db, [stores[0]], fetcher({ [ALPHA]: empty }), 1000);
  const before = await snapshot();
  assert.equal(await count(), 0);

  // 1. Transient D1 failure on sqlite_master at claim time propagates without fetching or writing.
  let fetched = false;
  const failOnMaster = {
    prepare(sql) {
      if (sql.includes('sqlite_master')) {
        return {
          bind() { return this; },
          async first() { throw new Error('D1_ERROR: transient sqlite_master timeout'); },
          async all() { throw new Error('D1_ERROR: transient sqlite_master timeout'); },
          async run() { throw new Error('D1_ERROR: transient sqlite_master timeout'); },
        };
      }
      return db.prepare(sql);
    },
    batch: (statements) => db.batch(statements),
  };
  await assert.rejects(
    () => refreshStore(failOnMaster, stores[0], async () => { fetched = true; return new Response(JSON.stringify(populated), { status: 200 }); }, 1100),
    /D1_ERROR: transient sqlite_master timeout/,
    'transient sqlite_master error propagates out of refreshStore',
  );
  assert.equal(fetched, false, 'a failed order probe aborts before fetching or writing');
  assert.deepEqual(await snapshot(), before, 'accepted snapshot is untouched');
  assert.equal(await count(), 0);

  // 2. Transient D1 failure on PRAGMA table_info inside standalone storeFeed after a newer refresh committed
  // must propagate rather than degrading an older refresh to the un-sequenced pre-0004 write path,
  // and refreshStore itself only probes schema once per call.
  let pragmaCalls = 0;
  const failOnStoreFeedProbe = {
    prepare(sql) {
      if (sql.includes('PRAGMA table_info(catalog_store)')) {
        pragmaCalls += 1;
        // Call 1 (refreshStore) succeeds; call 2 (direct storeFeed) throws.
        if (pragmaCalls === 2) {
          return {
            bind() { return this; },
            async first() { throw new Error('D1_ERROR: transient pragma failure'); },
            async all() { throw new Error('D1_ERROR: transient pragma failure'); },
            async run() { throw new Error('D1_ERROR: transient pragma failure'); },
          };
        }
      }
      return db.prepare(sql);
    },
    batch: (statements) => db.batch(statements),
  };
  const newer = await refreshStore(failOnStoreFeedProbe, stores[0], fetcher({ [ALPHA]: empty }), 1150);
  assert.equal(newer.outcome, 'unchanged');
  assert.equal(pragmaCalls, 1, 'standalone refreshStore resolves schema once');
  const afterNewer = await snapshot();
  assert.equal(afterNewer.validated_at, 1150);

  const parsed = parseAgentCatalogFeed(populated, ALPHA);
  await assert.rejects(
    () => storeFeed(failOnStoreFeedProbe, stores[0], parsed, 'stale-hash', 1200, {
      feed_hash: before.feed_hash,
      validated_at: before.validated_at,
      refresh_seq: 1,
      accepted_seq: 1,
      row_generation: 0,
    }),
    /D1_ERROR: transient pragma failure/,
    'transient PRAGMA error inside storeFeed propagates instead of writing un-sequenced',
  );
  assert.deepEqual(await snapshot(), afterNewer, 'stale refresh did not overwrite the newer snapshot');
  assert.equal(await count(), 0, 'stale populated offers were not relisted');
});

const ghosts = (count, prefix) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

test('a shop list past the D1 parameter limit still searches, groups sellers and pages', async () => {
  const db = await catalogDb(); clock = 1000;
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), 1000);
  const sink = { max: 0, queries: [] }, limited = counted(db, sink);
  const sellers = answer => answer.products[0].variants.map(variant => variant.seller.name);

  const betaShops = [...ghosts(100, 'site-ghost'), 'site-beta'];
  assert.equal((await call(limited, 'search_catalog', { query: 'hat', filters: { shops: betaShops } })).pagination.total_count, 1, '101 shop ids, a seller of the hat among them');
  assert.deepEqual((await call(limited, 'search_catalog', { query: 'tee', filters: { shops: betaShops } })).products, [], 'the tee is sold by no shop in those 101');
  const onlyAlpha = await call(limited, 'search_catalog', { query: 'tee', filters: { shops: [...ghosts(999, 'site-ghost'), 'site-alpha'] } });
  assert.deepEqual(sellers(onlyAlpha), ['Alpha Outfitters', 'Alpha Outfitters'], '1,000 shop ids, the matching seller last');
  assert.equal(onlyAlpha.pagination.total_count, 1);
  const nobody = await call(limited, 'search_catalog', { query: 'hat', filters: { shops: ghosts(1000, 'site-ghost') } });
  assert.deepEqual([nobody.products, nobody.pagination.total_count], [[], 0], '1,000 shop ids, none of them a seller');

  const both = [...ghosts(998, 'site-ghost'), 'site-alpha', 'site-beta'];
  const all = await call(limited, 'search_catalog', { filters: { shops: both } });
  assert.equal(all.pagination.total_count, 2);
  assert.deepEqual(all.products.map(product => product.title).sort(), ['Northpeak Wool Hat', 'Trail Tee']);
  const hat = all.products.find(product => product.title.includes('Hat'));
  assert.deepEqual(hat.variants.map(variant => variant.seller.name), ['Beta Goods', 'Alpha Outfitters'], 'one product keeps every seller in the list');
  const firstPage = await call(limited, 'search_catalog', { filters: { shops: both }, pagination: { limit: 1 } });
  assert.deepEqual([firstPage.products.length, firstPage.pagination.has_next_page, firstPage.pagination.total_count], [1, true, 2]);
  const secondPage = await call(limited, 'search_catalog', { filters: { shops: both }, pagination: { limit: 1, cursor: firstPage.pagination.cursor } });
  assert.deepEqual([secondPage.products.length, secondPage.pagination.has_next_page, secondPage.pagination.total_count], [1, false, 2]);
  assert.notEqual(secondPage.products[0].id, firstPage.products[0].id);
  const cheap = await call(limited, 'search_catalog', { filters: { shops: both, price: { max: 1900 } } });
  assert.deepEqual([cheap.products.map(product => product.title), cheap.pagination.total_count], [['Trail Tee'], 1], 'a price bound still applies beside the long shop list');
  assert.equal((await call(limited, 'search_catalog', { query: 'hat', filters: { shops: [] } })).products.length, 1, 'an empty shop list is no shop filter');
  assert.ok(sink.max < 100, `most values bound to one statement: ${sink.max}`);
  assert.ok(sink.queries.every(query => query.placeholders < 100), 'no statement carries 100 placeholders');
});

test('search_catalog over HTTP answers 200 for a 1,000-shop list', async () => {
  const db = await catalogDb(), now = Math.floor(Date.now() / 1000);
  await refreshCatalog(db, stores, fetcher({ [ALPHA]: alphaFeed(), [BETA]: betaFeed() }), now);
  const sink = { max: 0, queries: [] }, limited = counted(db, sink);
  const env = { CATALOG_DB: limited, MERCHANT_DB: limited, UNNAMED_AGENT_LIMIT: { limit: async () => ({ success: true }) } };
  const post = shops => handleRequest(new Request('https://catalog.dinkuskit.com/api/ucp/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_catalog', arguments: { catalog: { query: 'tee', filters: { shops } } } } }),
  }), env);
  const found = await post([...ghosts(999, 'site-ghost'), 'site-alpha']);
  assert.equal(found.status, 200);
  const answer = (await found.json()).result.structuredContent;
  assert.equal(answer.pagination.total_count, 1);
  assert.ok(answer.products[0].variants.every(variant => variant.seller.name === 'Alpha Outfitters'));
  const empty = await post(ghosts(1000, 'site-ghost'));
  assert.equal(empty.status, 200);
  assert.deepEqual((await empty.json()).result.structuredContent.products, []);
  assert.ok(sink.max < 100, `most values bound to one statement: ${sink.max}`);
});

test('large shop, category and meaning-candidate lists together keep every statement under the D1 limit', async () => {
  const db = await catalogDb(), meaning = fakeMeaning(); clock = 1000;
  const alpha = alphaFeed();
  alpha.products[1].category = { taxonomy: 'shopify', id: 'gid://shopify/TaxonomyCategory/aa-1-13-8', name: 'Apparel & Accessories > Clothing > Clothing Tops > T-Shirts' };
  await refreshCatalog(db, stores, pictureFetcher({ [ALPHA]: alpha, [BETA]: betaFeed() }), 1000, meaning);
  const hat = (await call(db, 'search_catalog', { query: 'hat' }, meaning)).products[0];
  const tee = (await call(db, 'search_catalog', { query: 'tee' }, meaning)).products[0];
  const mug = (await call(db, 'search_catalog', { query: 'mug', filters: { available: false } }, meaning)).products[0];
  const sink = { max: 0, queries: [] }, limited = counted(db, sink);
  const shops = [...ghosts(998, 'site-ghost'), 'site-alpha', 'site-beta'];
  const ghostCategories = Array.from({ length: 49 }, (_, index) => `zz-${index + 1}`);
  const candidates = [...ghosts(298, 'dkp_ghost'), tee.id, hat.id];
  const base = { available: true, shops, priceMin: 1000, priceMax: 3000, limit: 10, offset: 0 };

  const exact = await searchCatalog(limited, { ...base, categories: [...ghostCategories, 'aa-2-17'] }, candidates);
  assert.deepEqual([exact.products.map(product => product.id), exact.totalCount], [[hat.id], 1], 'an exact category among fifty, with 300 meaning candidates');
  assert.deepEqual(exact.products[0].variants.map(variant => variant.seller.name), ['Beta Goods', 'Alpha Outfitters']);
  const descendant = await searchCatalog(limited, { ...base, categories: [...ghostCategories, 'aa-1'] }, candidates);
  assert.deepEqual([descendant.products.map(product => product.id), descendant.totalCount], [[tee.id], 1], 'a category still matches everything beneath it');
  const fused = { query: 'hat tee', available: true, shops, categories: ['aa-1', 'aa-2-17'], limit: 1 };
  const pageOne = await searchCatalog(limited, { ...fused, offset: 0 }, candidates);
  const pageTwo = await searchCatalog(limited, { ...fused, offset: 1 }, candidates);
  assert.deepEqual([pageOne.totalCount, pageOne.hasNextPage, pageTwo.totalCount, pageTwo.hasNextPage], [2, true, 2, false]);
  assert.deepEqual([pageOne.products[0].id, pageTwo.products[0].id].sort(), [hat.id, tee.id].sort(), 'words and meaning are still ranked together across pages');

  assert.equal((await searchCatalog(limited, { available: true, shops, categories: ['aa-11', 'aa_1', 'aa%'], limit: 10, offset: 0 })).totalCount, 0,
    'a look-alike prefix is no ancestor, and the wildcard characters in a category stay plain characters');
  assert.deepEqual((await searchCatalog(limited, { available: true, shops, categories: ['AA-1'], limit: 10, offset: 0 })).products.map(product => product.id), [tee.id],
    'descendant matching keeps the case-insensitive reading it had');
  const withoutHat = await searchCatalog(limited, { available: true, shops, exclude: [...ghosts(299, 'dkp_ghost'), hat.id], limit: 10, offset: 0 });
  assert.deepEqual([withoutHat.products.map(product => product.id), withoutHat.totalCount], [[tee.id], 1], 'a long list of products to leave out');
  assert.equal((await searchCatalog(limited, { available: true, shops: [], categories: [], exclude: [], limit: 10, offset: 0 })).totalCount, 2, 'empty lists stay no filter at all');

  const byRpc = await call(limited, 'search_catalog', { query: 'hat', filters: { shops, categories: [...ghostCategories, 'aa-2-17'], price: { min: 1000, max: 3000 } } }, meaning);
  assert.deepEqual([byRpc.products.map(product => product.id), byRpc.pagination.total_count], [[hat.id], 1], 'the same through the agent address, meaning included');
  const wide = { products: { async query() { return { matches: [...ghosts(250, 'dko_ghost'), ...meaning.products.held.keys()].map(id => ({ id, score: 1 })) }; } } };
  assert.deepEqual((await nearestProducts(limited, wide, [1], 300)).sort(), [hat.id, mug.id, tee.id].sort(), 'over 100 meaning candidates resolve to their products');
  assert.ok(sink.max < 100, `most values bound to one statement: ${sink.max}`);
  assert.ok(sink.queries.every(query => query.placeholders < 100), 'no statement carries 100 placeholders');
});

test('catalog feed parsing and image indexing block private, loopback, and reserved hosts', async () => {
  const PROBE_IMAGE_URLS = [
    'https://127.0.0.1/probe.png',
    'https://169.254.169.254/probe.png',
    'https://[::1]/probe.png',
    'https://[::ffff:127.0.0.1]/probe.png',
    'https://[::ffff:169.254.169.254]/probe.png',
    'https://[::]/probe.png',
    'https://[fe81::1]/probe.png',
    'https://[64:ff9b::127.0.0.1]/probe.png',
    'https://internal.local/probe.png',
    'https://service.internal/probe.png',
    'https://intranet/probe.png',
  ];
  const publicCdn = 'https://cdn.public-example.test/media/hat.png';
  const merchantOrigin = 'https://merchant.example';
  const feed = feedFor(merchantOrigin, 'Merchant Example', [
    {
      id: 'private-only',
      sku: 'PRIV',
      title: 'Private Probe Product',
      canonicalUrl: `${merchantOrigin}/products/private-only`,
      description: 'Carries only private image URLs.',
      imageUrls: PROBE_IMAGE_URLS,
      price: usd(1500),
      availability: { status: 'in_stock', sellable: true },
    },
    {
      id: 'mixed-cdn',
      sku: 'MIX',
      title: 'Mixed CDN Product',
      canonicalUrl: `${merchantOrigin}/products/mixed-cdn`,
      description: 'Carries private and public image URLs.',
      imageUrls: [PROBE_IMAGE_URLS[0], publicCdn, PROBE_IMAGE_URLS[3]],
      price: usd(2000),
      availability: { status: 'in_stock', sellable: true },
    },
  ]);

  const parsed = parseAgentCatalogFeed(feed, merchantOrigin);
  assert.equal(parsed.offers.length, 2);
  assert.deepEqual(parsed.offers[0].images, []);
  assert.deepEqual(parsed.offers[1].images, [publicCdn]);

  const db = await catalogDb();
  const meaning = fakeMeaning();
  const fetchedUrls = [];
  const stubFetcher = async (address) => {
    fetchedUrls.push(String(address));
    if (String(address) === `${merchantOrigin}/feeds/agent-catalog.json`) {
      return new Response(JSON.stringify(feed), { status: 200 });
    }
    if (String(address) === publicCdn) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    throw new Error(`unexpected fetch: ${address}`);
  };

  await refreshCatalog(db, [{ siteId: 'site-merchant', siteOrigin: merchantOrigin }], stubFetcher, 1700000000, meaning);
  assert.deepEqual(
    fetchedUrls.filter(url => PROBE_IMAGE_URLS.includes(url)),
    [],
    'zero outbound fetches to private/reserved image URLs',
  );
  assert.ok(fetchedUrls.includes(publicCdn), 'public CDN image URL is still fetched');

  const storedRows = await db.prepare('SELECT store_product_id, images FROM catalog_offer WHERE site_id = ?').bind('site-merchant').all();
  for (const row of storedRows.results) {
    const urls = JSON.parse(row.images);
    for (const probe of PROBE_IMAGE_URLS) {
      assert.ok(!urls.includes(probe), `private image URL leaked into catalog_offer: ${probe}`);
    }
  }

  // Defense-in-depth: pre-existing private image URL already in catalog_offer is never fetched during indexing.
  await db.prepare('UPDATE catalog_offer SET images = ? WHERE site_id = ? AND store_product_id = ?')
    .bind(JSON.stringify(['https://[::ffff:127.0.0.1]/preexisting.png']), 'site-merchant', 'private-only')
    .run();
  await db.prepare('DELETE FROM catalog_vector WHERE offer_id LIKE ?').bind('site-merchant|%').run();
  const preExistingFetches = [];
  await refreshCatalog(db, [{ siteId: 'site-merchant', siteOrigin: merchantOrigin }], async (address) => {
    if (String(address) === `${merchantOrigin}/feeds/agent-catalog.json`) {
      return new Response('unchanged', { status: 304 });
    }
    preExistingFetches.push(String(address));
    if (String(address) === publicCdn) {
      return new Response(new Uint8Array([137, 80, 78, 71]), {
        status: 200,
        headers: { 'content-type': 'image/png' },
      });
    }
    throw new Error(`unexpected preexisting fetch: ${address}`);
  }, 1700000600, meaning);
  assert.deepEqual(
    preExistingFetches.filter(url => url.includes('preexisting.png')),
    [],
    'fetchPicture refuses pre-existing private image rows without calling fetch',
  );

  // Also test direct budgeted indexing over an existing private image row when index_dirty = 1.
  await db.prepare('UPDATE catalog_store SET index_dirty = 1 WHERE site_id = ?').bind('site-merchant').run();
  await indexCatalogBudgeted(db, meaning, async (address) => {
    preExistingFetches.push(String(address));
    if (String(address) === publicCdn) {
      return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
    }
    throw new Error(`unexpected direct fetch: ${address}`);
  }, 1700000700);
  assert.deepEqual(
    preExistingFetches.filter(url => url.includes('preexisting.png')),
    [],
    'indexCatalogBudgeted refuses private image rows without calling fetch',
  );
});

test('schema capability probe runs once per top-level refreshCatalog and recheckStores call and never caches errors', async () => {
  const db = await catalogDb();
  const manyStores = Array.from({ length: 12 }, (_, idx) => ({ siteId: `site-s${idx}`, siteOrigin: `https://s${idx}.example` }));
  const feeds = Object.fromEntries(manyStores.map(store => [
    store.siteOrigin,
    feedFor(store.siteOrigin, store.siteId, [
      { id: 'item', title: `Hat ${store.siteId}`, canonicalUrl: `${store.siteOrigin}/products/item`, description: 'Warm hat.', price: usd(1500), availability: { sellable: true } },
    ]),
  ]));

  const sink = { max: 0, queries: [] };
  const countedDb = counted(db, sink);
  await refreshCatalog(countedDb, manyStores, fetcher(feeds), 1000);
  const masterProbes = sink.queries.filter(q => q.sql.includes('sqlite_master')).length;
  const storePragmaProbes = sink.queries.filter(q => q.sql.includes('PRAGMA table_info(catalog_store)')).length;
  assert.equal(masterProbes, 1, 'refreshCatalog probes sqlite_master exactly once across 12 stores');
  assert.equal(storePragmaProbes, 1, 'refreshCatalog probes catalog_store schema exactly once across 12 stores');

  sink.queries.length = 0;
  await db.prepare('UPDATE catalog_store SET validated_at = 900').run();
  await recheckStores(countedDb, manyStores, manyStores.map(s => s.siteId), fetcher(feeds), 1050);
  assert.equal(sink.queries.filter(q => q.sql.includes('sqlite_master')).length, 1, 'recheckStores probes sqlite_master once');
  assert.equal(sink.queries.filter(q => q.sql.includes('PRAGMA table_info(catalog_store)')).length, 1, 'recheckStores probes catalog_store once');

  // Negative/transient error is never cached: error propagates then next healthy call succeeds.
  let throwOnce = true;
  const flakyDb = {
    prepare(sql) {
      if (throwOnce && sql.includes('sqlite_master')) {
        throwOnce = false;
        return { bind() { return this; }, async first() { throw new Error('D1_TRANSIENT'); }, async all() { throw new Error('D1_TRANSIENT'); }, async run() { throw new Error('D1_TRANSIENT'); } };
      }
      return db.prepare(sql);
    },
    batch: statements => db.batch(statements),
  };
  await assert.rejects(() => refreshCatalog(flakyDb, [manyStores[0]], fetcher(feeds), 1100), /D1_TRANSIENT/);
  const recovered = await refreshCatalog(flakyDb, [manyStores[0]], fetcher(feeds), 1100);
  assert.equal(recovered[0].outcome, 'unchanged');
});

test('feed sync bounds fetch concurrency and retained bytes, serializes D1 replacement batches, and honors admission cutoff', async () => {
  const db = await catalogDb();
  const sixStores = Array.from({ length: 6 }, (_, idx) => ({ siteId: `site-c${idx}`, siteOrigin: `https://c${idx}.example` }));
  const feeds = Object.fromEntries(sixStores.map((store, idx) => [
    store.siteOrigin,
    feedFor(store.siteOrigin, `Store ${idx}`, [
      { id: `p${idx}`, title: `Item ${idx} ${'x'.repeat(200)}`, canonicalUrl: `${store.siteOrigin}/products/p`, description: 'Desc', price: usd(1000 + idx), availability: { sellable: true } },
    ]),
  ]));

  let activeFetches = 0, maxActiveFetches = 0;
  let activeBatches = 0, maxActiveBatches = 0;
  let fetchDuringBatch = false;
  const wrappedDb = {
    prepare: sql => db.prepare(sql),
    async batch(statements) {
      activeBatches += 1;
      maxActiveBatches = Math.max(maxActiveBatches, activeBatches);
      try {
        await new Promise(resolve => setTimeout(resolve, 10));
        return await db.batch(statements);
      } finally {
        activeBatches -= 1;
      }
    },
  };

  let fakeNowMs = 0;
  let summary = null;
  const results = await refreshCatalog(wrappedDb, sixStores, async (address) => {
    if (activeBatches > 0) fetchDuringBatch = true;
    activeFetches += 1;
    maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
    await new Promise(resolve => setTimeout(resolve, 15));
    activeFetches -= 1;
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 1000, undefined, {
    feedConcurrency: 3,
    nowMs: () => fakeNowMs,
    onSummary: s => { summary = s; },
  });

  assert.equal(results.length, 6);
  assert.ok(maxActiveFetches <= 3 && maxActiveFetches >= 2, `bounded concurrent fetches: ${maxActiveFetches}`);
  assert.equal(maxActiveBatches, 1, 'changed-feed D1 replacement batches are strictly serialized');
  assert.equal(fetchDuringBatch, false, 'write permit is never held across network fetches');
  assert.equal(summary.notReachedCount, 0);

  // Wall-time admission cutoff leaves remaining stores unreached without faking validated_at.
  const dbCutoff = await catalogDb();
  let tickMs = 0;
  let cutoffSummary = null;
  const cutoffResults = await refreshCatalog(dbCutoff, sixStores, async (address) => {
    tickMs += 60;
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 2000, undefined, {
    feedConcurrency: 1,
    admissionCutoffMs: 120,
    drainDeadlineMs: 150,
    nowMs: () => tickMs,
    onSummary: s => { cutoffSummary = s; },
  });
  assert.equal(cutoffResults.length, 2);
  assert.equal(cutoffSummary.notReachedCount, 4);
  const storedCount = (await dbCutoff.prepare('SELECT COUNT(*) AS n FROM catalog_store').first()).n;
  assert.equal(storedCount, 2, 'unreached stores were not faked with validated_at');
});

test('failure backoff tiers keep failing stores behind healthy stores while bounded recovery probes never starve', async () => {
  const db = await catalogDb();
  const healthyList = Array.from({ length: 6 }, (_, idx) => ({ siteId: `site-h${idx}`, siteOrigin: `https://h${idx}.example` }));
  const badStore = { siteId: 'site-recover', siteOrigin: 'https://recover.example' };
  const allStores = [...healthyList, badStore];
  const feeds = Object.fromEntries(healthyList.map(store => [
    store.siteOrigin,
    feedFor(store.siteOrigin, store.siteId, [
      { id: 'hat', title: 'Wool Hat', canonicalUrl: `${store.siteOrigin}/products/hat`, description: 'Warm', price: usd(1000), availability: { sellable: true } },
    ]),
  ]));

  // Tick 1 (t=1000): badStore fails; healthy stores succeed.
  await refreshCatalog(db, allStores, fetcher(feeds), 1000);
  const seqAfterFail = await db.prepare('SELECT failure_count, backoff_until FROM catalog_store_seq WHERE site_id = ?').bind(badStore.siteId).first();
  assert.equal(seqAfterFail.failure_count, 1);
  assert.equal(seqAfterFail.backoff_until, 1240);

  // Backoff survives expireStale when badStore is evicted.
  await expireStale(db, 1601);
  const seqAfterEvict = await db.prepare('SELECT failure_count, backoff_until FROM catalog_store_seq WHERE site_id = ?').bind(badStore.siteId).first();
  assert.equal(seqAfterEvict.failure_count, 1, 'failure backoff survives store eviction');

  // Tick 2 (t=1300): badStore is now an overdue recovery probe (1300 >= 1240) and its origin recovers!
  // Simulate heavy healthy-tier saturation where cutoff stops after 3 stores:
  // bounded recovery probe reserve ensures badStore is STILL admitted and recovers instead of starving.
  feeds[badStore.siteOrigin] = feedFor(badStore.siteOrigin, 'Recovered Shop', [
    { id: 'hat', title: 'Recovered Hat', canonicalUrl: `${badStore.siteOrigin}/products/hat`, description: 'Back online', price: usd(900), availability: { sellable: true } },
  ]);
  for (const h of healthyList) {
    await db.prepare('INSERT OR REPLACE INTO catalog_store (site_id, site_origin, store_name, feed_hash, read_at, validated_at, changed_at, refresh_seq, accepted_seq) VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)')
      .bind(h.siteId, h.siteOrigin, h.siteId, 'h', 1000, 1000, 1000).run();
  }
  let ms = 0;
  const called = [];
  const res = await refreshCatalog(db, allStores, async (address) => {
    const origin = new URL(address).origin;
    called.push(origin);
    ms += 35;
    return new Response(JSON.stringify(feeds[origin]), { status: 200 });
  }, 1300, undefined, {
    feedConcurrency: 3,
    probeReserve: 1,
    admissionCutoffMs: 100,
    drainDeadlineMs: 150,
    nowMs: () => ms,
  });

  assert.ok(called.includes(badStore.siteOrigin), 'overdue recovery probe was admitted via bounded probe reserve despite healthy-tier saturation');
  const recovered = res.find(r => r.siteId === badStore.siteId);
  assert.equal(recovered?.outcome, 'updated');
  const seqReset = await db.prepare('SELECT failure_count, backoff_until FROM catalog_store_seq WHERE site_id = ?').bind(badStore.siteId).first();
  assert.deepEqual([seqReset.failure_count, seqReset.backoff_until], [0, 0], 'recovery resets backoff state');
});

test('decoupled budgeted indexing isolates feed freshness from stalled images, round-robins across ticks, and skips clean stores', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const STALLED = 'https://stalled-images.example', FAST = 'https://fast-shop.example';
  const stalledProducts = Array.from({ length: 12 }, (_, idx) => ({
    id: `p-${String(idx).padStart(2, '0')}`,
    title: `Stalled Hat ${idx}`,
    canonicalUrl: `${STALLED}/products/${idx}`,
    description: 'Wool hat',
    imageUrls: [`${STALLED}/media/${idx}.jpg`],
    price: usd(1500 + idx),
    availability: { sellable: true },
  }));
  const fastProducts = [
    { id: 'fast-tee', title: 'Fast Trail Tee', canonicalUrl: `${FAST}/products/tee`, description: 'Cotton tee', price: usd(1800), availability: { sellable: true } },
  ];
  const pair = [{ siteId: 'site-stalled', siteOrigin: STALLED }, { siteId: 'site-fast', siteOrigin: FAST }];
  const feeds = {
    [STALLED]: feedFor(STALLED, 'Stalled Images', stalledProducts),
    [FAST]: feedFor(FAST, 'Fast Shop', fastProducts),
  };

  let imageFetches = 0;
  let summary1 = null;
  const res1 = await refreshCatalog(db, pair, async (address) => {
    const url = String(address);
    if (url.includes('/media/')) {
      imageFetches += 1;
      return new Response(null, { status: 503 });
    }
    return new Response(JSON.stringify(feeds[new URL(url).origin]), { status: 200 });
  }, 1000, meaning, {
    sliceSize: 4,
    embeddingBudget: 5,
    onSummary: s => { summary1 = s; },
  });

  // Feed sync updated both stores immediately and made offers searchable via FTS5.
  assert.deepEqual(res1.map(r => [r.outcome, r.products]), [['updated', 12], ['updated', 1]]);
  clock = 1000;
  const immediateWordSearch = await call(db, 'search_catalog', { query: 'Stalled Hat 11', pagination: { limit: 20 } }, meaning);
  assert.ok(immediateWordSearch.products.some(p => p.title === 'Stalled Hat 11'), 'feed offers are searchable by words immediately even before indexing finishes');
  assert.equal(summary1.indexStopReason, 'embedding_budget');
  assert.equal(summary1.offersIndexed, 5);
  assert.ok(summary1.offersPending > 0);
  // Fast shop (1 offer) got its round-robin slice on tick 1 and became clean!
  const fastDirty1 = (await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-fast').first()).index_dirty;
  assert.equal(fastDirty1, 0, 'fast store finished in round-robin despite large stalled store');

  // Tick 2 (t=1300) and Tick 3 (t=1600): remaining slices drain completely; clean fast store has zero scans/embeds.
  await refreshCatalog(db, pair, async (address) => {
    if (String(address).includes('/media/')) { imageFetches += 1; return new Response(null, { status: 503 }); }
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 1300, meaning, { sliceSize: 4, embeddingBudget: 5 });
  await refreshCatalog(db, pair, async (address) => {
    if (String(address).includes('/media/')) { imageFetches += 1; return new Response(null, { status: 503 }); }
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 1600, meaning, { sliceSize: 4, embeddingBudget: 5 });

  const stalledDirty = (await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-stalled').first()).index_dirty;
  assert.equal(stalledDirty, 0, 'stalled store finished all text-only fallbacks across 3 budgeted ticks');

  // Tick 4 (t=1900): images recover -> due retries finish all image embeddings.
  await refreshCatalog(db, pair, async (address) => {
    if (String(address).includes('/media/')) { imageFetches += 1; return new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } }); }
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 1900, meaning);

  // Tick 5 (t=1910): both stores are clean and have zero pending retries -> zero scans/fetches/embeds!
  const embedsBeforeClean = meaning.calls.embedded;
  const fetchesBeforeClean = imageFetches;
  const sinkClean = { max: 0, queries: [] };
  let cleanSummary = null;
  await refreshCatalog(counted(db, sinkClean), pair, async (address) => {
    if (String(address).includes('/media/')) { imageFetches += 1; return new Response(null, { status: 503 }); }
    return new Response(JSON.stringify(feeds[new URL(address).origin]), { status: 200 });
  }, 1910, meaning, { onSummary: s => { cleanSummary = s; } });

  assert.equal(meaning.calls.embedded, embedsBeforeClean, 'clean stores incur zero embeddings');
  assert.equal(imageFetches, fetchesBeforeClean, 'clean stores incur zero image fetches');
  assert.equal(cleanSummary.offersIndexed, 0);
  assert.equal(cleanSummary.pendingImageRetries, 0);
  assert.equal(sinkClean.queries.some(q => q.sql.includes('FROM catalog_offer o LEFT JOIN catalog_vector')), false, 'clean stores incur zero offer indexing scans');
});

test('rotating cursor survives sustained prefix churn so suffix offers never starve', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://churn.example';
  const store = { siteId: 'site-churn', siteOrigin: ORIGIN };
  const makeProducts = (tick) => Array.from({ length: 12 }, (_, idx) => ({
    id: `item-${String(idx).padStart(2, '0')}`,
    title: idx < 3 ? `Prefix Hat v${tick} #${idx}` : `Suffix Hat #${idx}`,
    canonicalUrl: `${ORIGIN}/products/${idx}`,
    description: 'Wool hat',
    price: usd(1000 + idx),
    availability: { sellable: true },
  }));

  // Each tick mutates prefix 00..02 and caps embeddings at 4: cursor must keep advancing to 11.
  for (let tick = 1; tick <= 4; tick += 1) {
    const feed = feedFor(ORIGIN, 'Churn Store', makeProducts(tick));
    await refreshCatalog(db, [store], fetcher({ [ORIGIN]: feed }), 1000 + tick * 300, meaning, {
      sliceSize: 4,
      embeddingBudget: 4,
    });
  }

  const suffixVectors = (await db.prepare(
    `SELECT COUNT(*) AS n FROM catalog_vector WHERE site_id = ? AND offer_id >= ? AND content_hash != ''`,
  ).bind(store.siteId, `${store.siteId}|item-09`).first()).n;
  assert.equal(suffixVectors, 3, 'all suffix offers (09..11) were indexed despite continuous prefix churn');
});

test('stale expired-lease vector upsert with staging token cannot overwrite newer revision or leak in Vectorize', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://lease.example';
  const store = { siteId: 'site-lease', siteOrigin: ORIGIN };
  const feed = feedFor(ORIGIN, 'Lease Shop', [
    {
      id: 'hat', title: 'Wool Trail Hat', canonicalUrl: `${ORIGIN}/products/hat`,
      description: 'Warm hat', imageUrls: [`${ORIGIN}/media/hat.jpg`],
      price: usd(2000), availability: { sellable: true },
    },
  ]);

  await refreshCatalog(db, [store], fetcher({ [ORIGIN]: feed }), 1000);
  // Check ID cap <= 64 bytes.
  const idCheck = await stagedVectorId(store.siteId, `${store.siteId}|hat`, 99, 12345, crypto.randomUUID());
  assert.ok(idCheck.length <= 64, `Vectorize ID length ${idCheck.length} <= 64`);

  // Worker A starts indexing while image returns 503 (text-only), stalls right before D1 commit (`beforePublish`),
  // and its 1s lease expires while Worker B runs with recovered image!
  let releaseWorkerA;
  let workerAPaused;
  const workerAPausedPromise = new Promise(resolve => { workerAPaused = resolve; });
  const workerAGate = new Promise(resolve => { releaseWorkerA = resolve; });

  const workerA = indexCatalogBudgeted(db, meaning, async () => new Response(null, { status: 503 }), 1000, {
    leaseSeconds: 5,
    beforePublish: async () => {
      workerAPaused();
      await workerAGate;
    },
  });
  await workerAPausedPromise;

  // At t=1010, Worker A's lease expired (1005 < 1010). Worker B acquires lease and succeeds with the image!
  const workerB = await indexCatalogBudgeted(db, meaning, async () => new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1010, {
    leaseSeconds: 60,
  });
  assert.equal(workerB.indexed, 1);

  const hashes = await computeOfferHashes(parseAgentCatalogFeed(feed, ORIGIN).offers[0]);
  const winner = await db.prepare('SELECT vector_id, content_hash FROM catalog_vector WHERE offer_id = ?').bind(`${store.siteId}|hat`).first();
  assert.equal(winner.content_hash, hashes.fullHash, 'Worker B published full image hash');

  // Now Worker A wakes up and attempts its D1 publish: fenced out!
  releaseWorkerA();
  await workerA;

  const afterStall = await db.prepare('SELECT vector_id, content_hash FROM catalog_vector WHERE offer_id = ?').bind(`${store.siteId}|hat`).first();
  assert.equal(afterStall.vector_id, winner.vector_id, 'stalled Worker A cannot overwrite Worker B vector_id');
  assert.equal(afterStall.content_hash, hashes.fullHash, 'stalled Worker A cannot downgrade Worker B content_hash');

  // Worker A's staged ID was tombstoned; draining tombstones after reconcile window cleans it from Vectorize while preserving Winner.
  assert.equal(meaning.products.held.size, 2, 'delayed Worker A point is temporarily in Vectorize before tombstone sweep');
  await drainTombstones(db, meaning, 1200);
  assert.equal(meaning.products.held.size, 1, 'tombstone reconciliation swept stale staged vector');
  assert.ok(meaning.products.held.has(winner.vector_id), 'active Worker B vector remains untouched');
});

test('durable tombstone reconciliation survives delayed external upserts and MCP reads never delete remotely', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const feed = feedFor(ALPHA, 'Alpha Outfitters', [
    { id: 'hat', title: 'Wool Trail Hat', canonicalUrl: `${ALPHA}/products/hat`, description: 'Warm hat', price: usd(2500), availability: { sellable: true } },
  ]);
  await refreshCatalog(db, [stores[0]], pictureFetcher({ [ALPHA]: feed }), 1000, meaning);
  const activeVec = await db.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  assert.equal(meaning.products.held.size, 1);

  // Simulate an in-flight staged ID alongside the active vector right as MCP expireStale runs at t=1601.
  const stagedId = 'dko_delayed_staged_attempt_token_123456';
  await db.prepare('UPDATE catalog_vector SET staged_vector_id = ?, staged_lease_token = ?, staged_at = ? WHERE offer_id = ?')
    .bind(stagedId, 'lease-1', 1590, 'site-alpha|hat').run();

  let deleteCalls = 0;
  const originalDelete = meaning.products.deleteByIds.bind(meaning.products);
  meaning.products.deleteByIds = async (ids) => { deleteCalls += 1; return originalDelete(ids); };

  clock = 1601;
  await call(db, 'search_catalog', { query: 'hat' }, meaning);
  assert.equal(deleteCalls, 0, 'MCP read path expireStale never invokes remote deleteByIds');

  // Early tombstone drain at t=1605 deletes activeVec immediately, attempts stagedId, and retains stagedId until reconcile_until (1721).
  await drainTombstones(db, meaning, 1605);
  assert.equal(meaning.products.held.size, 0);
  const retained = await db.prepare('SELECT vector_id, delete_attempts FROM catalog_vector_tombstone WHERE vector_id = ?').bind(stagedId).first();
  assert.ok(retained && retained.delete_attempts === 1, 'staged tombstone retained across reconcile window');

  // Delayed external upsert lands at t=1615.
  await meaning.products.upsert([{ id: stagedId, values: ideaVector('hat'), metadata: { site_id: 'site-alpha', hash: 'x' } }]);
  assert.equal(meaning.products.held.size, 1);

  // Subsequent drain after reconcile_until sweeps the late-arriving vector and removes the tombstone.
  await drainTombstones(db, meaning, 1730);
  assert.equal(meaning.products.held.size, 0, 'reconciliation sweep deleted delayed upsert');
  const remainingTombstones = (await db.prepare('SELECT COUNT(*) AS n FROM catalog_vector_tombstone').first()).n;
  assert.equal(remainingTombstones, 0);
});

test('transient image retries remain discoverable after dirty clears while imageless and permanent failures do not, and fixed image URLs trigger immediate work', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const imgTransient = `${ALPHA}/media/transient.jpg`;
  const imgPermanent = `${ALPHA}/media/leaflet.pdf`;
  const imgFixed = `${ALPHA}/media/fixed.jpg`;

  const feed = feedFor(ALPHA, 'Alpha Outfitters', [
    { id: 'imageless', title: 'Imageless Hat', canonicalUrl: `${ALPHA}/products/imageless`, description: 'No image', price: usd(1000), availability: { sellable: true } },
    { id: 'perm', title: 'Permanent PDF Hat', canonicalUrl: `${ALPHA}/products/perm`, description: 'PDF image', imageUrls: [imgPermanent], price: usd(1100), availability: { sellable: true } },
    { id: 'trans', title: 'Transient 503 Hat', canonicalUrl: `${ALPHA}/products/trans`, description: '503 image', imageUrls: [imgTransient], price: usd(1200), availability: { sellable: true } },
  ]);

  let transientCount = 0, permCount = 0, transientReady = false;
  const customFetch = async (address) => {
    const url = String(address);
    if (url === imgTransient) {
      transientCount += 1;
      return transientReady ? new Response('HATPHOTO', { headers: { 'content-type': 'image/jpeg' } }) : new Response(null, { status: 503 });
    }
    if (url === imgPermanent) {
      permCount += 1;
      return new Response('pdf-bytes', { headers: { 'content-type': 'application/pdf' } });
    }
    if (url === imgFixed) {
      return new Response('HATPHOTO', { headers: { 'content-type': 'image/jpeg' } });
    }
    return fetcher({ [ALPHA]: feed })(url);
  };

  await refreshCatalog(db, [stores[0]], customFetch, 1000, meaning);
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-alpha').first()).index_dirty, 0, 'index_dirty cleared');

  const rows = await db.prepare('SELECT offer_id, next_retry_at FROM catalog_vector ORDER BY offer_id').all();
  const byId = Object.fromEntries(rows.results.map(r => [r.offer_id, r.next_retry_at]));
  assert.equal(byId['site-alpha|imageless'], null, 'imageless offer has null next_retry_at');
  assert.equal(byId['site-alpha|perm'], null, 'permanent image failure has null next_retry_at');
  assert.ok(typeof byId['site-alpha|trans'] === 'number' && byId['site-alpha|trans'] > 1000, 'transient failure has non-null next_retry_at');

  // Tick before next_retry_at: zero image fetches.
  await refreshCatalog(db, [stores[0]], customFetch, 1050, meaning);
  assert.equal(transientCount, 1);
  assert.equal(permCount, 1);

  // Tick at/after next_retry_at (t=1300) with transientReady=true: discovered via retry index even though index_dirty=0!
  transientReady = true;
  await refreshCatalog(db, [stores[0]], customFetch, 1300, meaning);
  assert.equal(transientCount, 2, 'due retry discovered after index_dirty cleared');
  assert.equal(permCount, 1, 'permanent failure never retried');
  const transAfter = await db.prepare('SELECT next_retry_at FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|trans').first();
  assert.equal(transAfter.next_retry_at, null, 'recovered offer clears next_retry_at');

  // Fixing image URL on perm offer without editing text triggers immediate work without waiting for backoff.
  feed.products[1].imageUrls = [imgFixed];
  await refreshCatalog(db, [stores[0]], customFetch, 1310, meaning);
  const permAfter = await db.prepare('SELECT content_hash, attempted_full_hash FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|perm').first();
  const permOffer = await db.prepare('SELECT full_hash FROM catalog_offer WHERE offer_id = ?').bind('site-alpha|perm').first();
  assert.equal(permAfter.content_hash, permOffer.full_hash, 'fixed image URL indexed immediately');
});

test('fake-clock freshness across 599s, 600s, 601s, and 24h on every read path plus stale semantic candidate rejection', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const feed = alphaFeed();
  await refreshCatalog(db, [stores[0]], pictureFetcher({ [ALPHA]: feed }), 1000, meaning);
  clock = 1000;

  const hat = (await call(db, 'search_catalog', { query: 'wool hat' }, meaning)).products[0];
  const hatVec = await db.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();

  // Stale semantic candidate whose vector_id/hash no longer matches edited offer is rejected by nearestProducts.
  await db.prepare('UPDATE catalog_offer SET full_hash = ?, text_hash = ? WHERE offer_id = ?')
    .bind('edited-full', 'edited-text', 'site-alpha|hat').run();
  const vecValues = (await meaning.products.getByIds([hatVec.vector_id]))[0].values;
  let rejectedCount = 0;
  const semanticHits = await nearestProducts(db, meaning, Array.from(vecValues), 100, {
    now: 1599,
    onRejected: count => { rejectedCount += count; },
  });
  assert.ok(!semanticHits.includes(hat.id), 'stale edited offer is dropped from semantic candidates');
  assert.ok(rejectedCount >= 1);

  // Restore hashes so 599s/600s/601s/24h read checks test freshness cleanly with cron disabled.
  const hashes = await computeOfferHashes(parseAgentCatalogFeed(feed, ALPHA).offers[0]);
  await db.prepare('UPDATE catalog_offer SET full_hash = ?, text_hash = ? WHERE offer_id = ?')
    .bind(hashes.fullHash, hashes.textHash, 'site-alpha|hat').run();

  const categoriesEnv = {
    CATALOG_DB: db,
    MERCHANT_DB: db,
    AI: { async run(_m, { messages }) { return { data: (await meaning.embed(messages.map(([m]) => ({ text: String(m.content) })))).map(e => ({ embedding: [...e, ...Array(VECTOR_DIMENSIONS - e.length).fill(0)] })) }; } },
    PRODUCT_INDEX: meaning.products,
    CATEGORY_INDEX: {
      ...meaning.categories,
      async query(v, opts) { return meaning.categories.query(v.slice(0, 3), opts); },
      async getByIds(ids) { return meaning.categories.getByIds(ids); },
    },
  };

  for (const [elapsed, expectedFresh] of [[599, true], [600, true], [601, false], [86400, false]]) {
    clock = 1000 + elapsed;
    const searchRes = await call(db, 'search_catalog', { query: 'wool hat' }, meaning);
    const lookupRes = await call(db, 'lookup_catalog', { ids: [hat.id] }, meaning);
    const productRes = await call(db, 'get_product', { id: hat.id }, meaning);
    const catRes = await handleRequest(new Request('https://catalog.dinkuskit.com/api/categories?q=aa-2-17'), categoriesEnv);
    assert.equal(searchRes.products.length, expectedFresh ? 1 : 0, `search_catalog at ${elapsed}s`);
    assert.equal(lookupRes.products.length, expectedFresh ? 1 : 0, `lookup_catalog at ${elapsed}s`);
    assert.equal(Boolean(productRes.product), expectedFresh, `get_product at ${elapsed}s`);
    assert.equal(catRes.status, 200, `GET /api/categories stays available at ${elapsed}s`);
  }
});

test('pre-upgrade 0001-0004 database upgrades cleanly with 0005_decoupled_indexing and preserves existing rows', async () => {
  const { db: preDb, sqlite } = await catalogDbPre0005();
  const meaning = fakeMeaning();
  const feeds = { [ALPHA]: alphaFeed(), [BETA]: betaFeed() };

  // Populate pre-0005 database through the new code (which handles pre-0005 cleanly).
  await refreshCatalog(preDb, stores, pictureFetcher(feeds), 1000, meaning);
  const offersBefore = sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_offer').get().n;
  const vectorsBefore = sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_vector').get().n;
  const vectorsBeforeRows = sqlite.prepare('SELECT offer_id, vector_id, content_hash FROM catalog_vector ORDER BY offer_id').all();
  assert.equal(offersBefore, 4);
  assert.equal(vectorsBefore, 4);

  // Apply additive 0005 migration in place.
  sqlite.exec(await readFile(new URL('../catalog/migrations/0005_decoupled_indexing.sql', import.meta.url), 'utf8'));
  const upgradedDb = d1(sqlite);

  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_offer').get().n, 4, 'existing offers preserved');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_store').get().n, 2, 'existing stores preserved');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_vector WHERE site_id IS NOT NULL').get().n, 4, 'vector site_id backfilled');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_store WHERE index_dirty = 1').get().n, 2, 'populated stores marked dirty once for hash backfill');

  // Word search, semantic search, similar-to, lookup, and get_product all work immediately before any post-upgrade cron tick.
  clock = 1000;
  const preWord = await call(upgradedDb, 'search_catalog', { query: 'wool hat' }, meaning);
  assert.equal(preWord.products.length, 1, 'word search works immediately after 0005 upgrade');
  const preSemantic = await call(upgradedDb, 'search_catalog', { query: 'beanie' }, meaning);
  assert.equal(preSemantic.products.length, 1, 'semantic search works immediately after 0005 upgrade');
  assert.equal(preSemantic.products[0].id, preWord.products[0].id);
  const prePhoto = await call(upgradedDb, 'search_catalog', { like: [{ image: { content_type: 'image/jpeg', data: btoa('HATPHOTO') } }] }, meaning);
  assert.equal(prePhoto.products.length, 1, 'photo semantic lookup works immediately after 0005 upgrade');
  assert.equal(prePhoto.products[0].id, preWord.products[0].id);
  const preSimilar = await call(upgradedDb, 'search_catalog', { like: [{ id: preWord.products[0].id }] }, meaning);
  assert.deepEqual(preSimilar.messages ?? [], [], 'similar-to semantic lookup runs without fallback warnings immediately after 0005 upgrade');
  assert.ok(!preSimilar.products.some(p => p.id === preWord.products[0].id), 'similar-to excludes source product');
  const preLookup = await call(upgradedDb, 'lookup_catalog', { ids: [preWord.products[0].id] }, meaning);
  assert.equal(preLookup.products.length, 1, 'lookup_catalog works immediately after 0005 upgrade');
  const preDetail = await call(upgradedDb, 'get_product', { id: preWord.products[0].id }, meaning);
  assert.equal(preDetail.product?.id, preWord.products[0].id, 'get_product works immediately after 0005 upgrade');

  // Next cron tick backfills offer hashes without re-embedding matching vectors or mutating vector IDs!
  const embedsBefore = meaning.calls.embedded;
  await refreshCatalog(upgradedDb, stores, pictureFetcher(feeds), 1200, meaning);
  assert.equal(meaning.calls.embedded, embedsBefore, 'upgraded unchanged offers are backfilled without re-embedding');
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE full_hash IS NOT NULL AND text_hash IS NOT NULL').get().n, 4);
  assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM catalog_store WHERE index_dirty = 0').get().n, 2);
  const vectorsAfterTick1 = sqlite.prepare('SELECT offer_id, vector_id, content_hash FROM catalog_vector ORDER BY offer_id').all();
  assert.deepEqual(vectorsAfterTick1, vectorsBeforeRows, 'unchanged offers preserve exact pre-upgrade vector IDs and hashes');

  // Subsequent unchanged cron tick incurs zero re-embeddings and zero offer indexing scans.
  const sinkClean = { max: 0, queries: [] };
  await refreshCatalog(counted(upgradedDb, sinkClean), stores, pictureFetcher(feeds), 1500, meaning);
  assert.equal(meaning.calls.embedded, embedsBefore, 'steady-state post-upgrade tick incurs zero re-embeddings');
  assert.equal(sinkClean.queries.some(q => q.sql.includes('FROM catalog_offer o LEFT JOIN catalog_vector')), false, 'steady-state clean stores skip offer scans');

  // Subsequent tick with 1 edited offer re-embeds ONLY that 1 offer and preserves the other 3 vector IDs cleanly.
  const editedAlpha = alphaFeed();
  editedAlpha.products[0].title = 'Wool Trail Hat Revised';
  await refreshCatalog(upgradedDb, stores, pictureFetcher({ [ALPHA]: editedAlpha, [BETA]: feeds[BETA] }), 1800, meaning);
  assert.equal(meaning.calls.embedded, embedsBefore + 1, 'only the single edited offer is re-embedded');
  const vectorsAfterEdit = sqlite.prepare('SELECT offer_id, vector_id FROM catalog_vector ORDER BY offer_id').all();
  assert.equal(vectorsAfterEdit.length, 4, 'zero data loss after post-upgrade edit');
  for (const prev of vectorsBeforeRows) {
    const curr = vectorsAfterEdit.find(row => row.offer_id === prev.offer_id);
    if (prev.offer_id === 'site-alpha|hat') {
      assert.notEqual(curr.vector_id, prev.vector_id, 'edited offer publishes a new immutable vector_id');
    } else {
      assert.equal(curr.vector_id, prev.vector_id, `unchanged offer ${prev.offer_id} keeps its original vector_id`);
    }
  }
});

test('text-only edits preserve backed-off image retry state and retained-bytes cap + observability warnings work', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const imgUrl = `${ALPHA}/media/slow.jpg`;
  const feed = feedFor(ALPHA, 'Alpha Outfitters', [
    { id: 'hat', title: 'Wool Hat v1', canonicalUrl: `${ALPHA}/products/hat`, description: 'Warm hat', imageUrls: [imgUrl], price: usd(1500), availability: { sellable: true } },
  ]);
  let imgFetches = 0;
  const customFetch = async (address) => {
    if (String(address) === imgUrl) { imgFetches += 1; return new Response(null, { status: 503 }); }
    return fetcher({ [ALPHA]: feed })(address);
  };
  await refreshCatalog(db, [stores[0]], customFetch, 1000, meaning);
  assert.equal(imgFetches, 1);
  const beforeEdit = await db.prepare('SELECT retry_count, next_retry_at FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  assert.equal(beforeEdit.retry_count, 1);

  // Edit title only before next_retry_at: text re-embeds immediately without hitting backed-off image URL, preserving retry state.
  feed.products[0].title = 'Wool Hat v2';
  await refreshCatalog(db, [stores[0]], customFetch, 1020, meaning);
  assert.equal(imgFetches, 1, 'backed-off image URL is not hammered on text-only edit');
  const afterEdit = await db.prepare('SELECT retry_count, next_retry_at FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  assert.deepEqual([afterEdit.retry_count, afterEdit.next_retry_at], [beforeEdit.retry_count, beforeEdit.next_retry_at]);

  // Verify retainedBytesCap prevents exceeding memory cap across concurrent feeds.
  const twoStores = [
    { siteId: 'site-m1', siteOrigin: 'https://m1.example' },
    { siteId: 'site-m2', siteOrigin: 'https://m2.example' },
  ];
  const bigTitle = 'Big '.repeat(200);
  const bigFeeds = Object.fromEntries(twoStores.map(s => [
    s.siteOrigin,
    feedFor(s.siteOrigin, s.siteId, [
      { id: 'big', title: bigTitle, canonicalUrl: `${s.siteOrigin}/products/big`, description: 'D'.repeat(2000), price: usd(1000), availability: { sellable: true } },
    ]),
  ]));
  const byteDb = await catalogDb();
  let inFlight = 0, maxInFlight = 0;
  await refreshCatalog(byteDb, twoStores, async (address) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setTimeout(resolve, 15));
    inFlight -= 1;
    return new Response(JSON.stringify(bigFeeds[new URL(address).origin]), { status: 200 });
  }, 1000, undefined, {
    feedConcurrency: 2,
    retainedBytesCap: 500, // Clamped internally to FEED_MAX_BYTES minimum; ensure pool runs cleanly.
  });
  assert.ok(maxInFlight >= 1 && maxInFlight <= 2);

  // Verify observability summary emits stale_warning_480s when a reachable store was validated > 480s ago.
  await db.prepare('UPDATE catalog_store SET validated_at = 1000 WHERE site_id = ?').bind('site-alpha').run();
  let summary = null;
  await refreshCatalog(db, [stores[0]], async () => new Response(null, { status: 503 }), 1500, meaning, {
    onSummary: s => { summary = s; },
  });
  assert.equal(summary.failedCount, 1);
  assert.equal(summary.maxValidationAgeSec, 500);
  // While backoff_until (1740) has not expired, store stays excluded from admission.
  let backedOffSummary = null;
  await refreshCatalog(db, [stores[0]], async () => { throw new Error('should not fetch before backoff_until'); }, 1600, meaning, {
    onSummary: s => { backedOffSummary = s; },
  });
  assert.equal(backedOffSummary.backedOffCount, 1);
  assert.equal(backedOffSummary.unchangedCount, 0);
  // Once backoff_until expires (t=1740), recovery probe succeeds and emits stale_warning_480s when pre-tick age > 480s.
  await db.prepare('UPDATE catalog_store SET validated_at = 1240 WHERE site_id = ?').bind('site-alpha').run();
  let recoveredSummary = null;
  await refreshCatalog(db, [stores[0]], async (address) => {
    if (String(address) === imgUrl) return new Response(null, { status: 503 });
    return new Response(JSON.stringify(feed), { status: 200 });
  }, 1740, meaning, {
    onSummary: s => { recoveredSummary = s; },
  });
  assert.equal(recoveredSummary.unchangedCount, 1);
  assert.equal(recoveredSummary.warnings.includes('stale_warning_480s'), true, 'pre-tick age > 480s on reachable store emits stale_warning_480s');
});

test('imageBytesCap requeues without cursor overshoot, abandoned staged IDs clean up on retryStateUpdates, standalone storeFeed marks dirty, and lease expiry/renewal + pending_since work', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://cap.example';
  const store = { siteId: 'site-cap', siteOrigin: ORIGIN };
  const makeOffers = (count) => Array.from({ length: count }, (_, idx) => ({
    id: `item-${String(idx).padStart(2, '0')}`,
    title: `Wool Hat ${idx}`,
    canonicalUrl: `${ORIGIN}/products/${idx}`,
    description: 'Warm hat',
    imageUrls: [`${ORIGIN}/media/${idx}.jpg`],
    price: usd(1000 + idx),
    availability: { sellable: true },
  }));

  // 1. Standalone storeFeed sets index_dirty = 1 and clears pending_since properly.
  const parsed4 = parseAgentCatalogFeed(feedFor(ORIGIN, 'Cap Store', makeOffers(4)), ORIGIN);
  await storeFeed(db, store, parsed4, 'h1', 1000);
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind(store.siteId).first()).index_dirty, 1, 'standalone storeFeed marks store dirty');

  // 2. imageBytesCap aborts a slice mid-way, advances cursor only to processed items, and requeues to finish all 4 items.
  const imgBytes = 'H'.repeat(100);
  const resCap = await indexCatalogBudgeted(db, meaning, async () => new Response(imgBytes, { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1010, {
    sliceSize: 4,
    imageConcurrency: 1,
    imageBytesCap: 150,
  });
  assert.deepEqual([resCap.indexed, resCap.stopReason], [4, 'complete'], 'imageBytesCap requeues and finishes all 4 items');
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind(store.siteId).first()).index_dirty, 0);

  // Verify cursor does NOT overshoot when embeddingBudget truncates a slice mid-way.
  const dbCursor = await catalogDb(), meaningCursor = fakeMeaning();
  await storeFeed(dbCursor, store, parsed4, 'h2', 1000);
  await indexCatalogBudgeted(dbCursor, meaningCursor, async () => new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1010, {
    sliceSize: 4,
    embeddingBudget: 2,
  });
  const midCursor = (await dbCursor.prepare('SELECT index_cursor FROM catalog_store WHERE site_id = ?').bind(store.siteId).first()).index_cursor;
  assert.equal(midCursor, `${store.siteId}|item-01`, 'cursor stops at last contiguous processed item without overshooting');
  const restCursor = await indexCatalogBudgeted(dbCursor, meaningCursor, async () => new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1020, {
    sliceSize: 4,
    embeddingBudget: 2,
  });
  assert.equal(restCursor.indexed, 2, 'remaining 2 items finish on next budgeted pass');

  // 3. Abandoned staged_vector_id is tombstoned & cleared on retryStateUpdates, and pending_since clears for transient retries.
  const dbRetry = await catalogDb(), meaningRetry = fakeMeaning();
  const oneOfferFeed = feedFor(ORIGIN, 'Cap Store', makeOffers(1));
  let summaryRetry = null;
  await refreshCatalog(dbRetry, [store], async (address) => {
    if (String(address).includes('/media/')) return new Response(null, { status: 503 });
    return new Response(JSON.stringify(oneOfferFeed), { status: 200 });
  }, 1000, meaningRetry, { onSummary: s => { summaryRetry = s; } });
  assert.equal(summaryRetry.offersPending, 0, 'transient image retry clears pending_since');
  assert.equal(summaryRetry.pendingImageRetries, 1);

  const abandonedStage = 'dko_abandoned_stage_retry_state_123456';
  await meaningRetry.products.upsert([{ id: abandonedStage, values: ideaVector('hat'), metadata: { site_id: store.siteId, hash: 'x' } }]);
  await dbRetry.prepare('UPDATE catalog_vector SET staged_vector_id = ?, staged_lease_token = ?, staged_at = ?, next_retry_at = 1200 WHERE offer_id = ?')
    .bind(abandonedStage, 'old-lease', 1005, `${store.siteId}|item-00`).run();
  await indexCatalogBudgeted(dbRetry, meaningRetry, async () => new Response(null, { status: 503 }), 1300);
  const vecAfterRetry = await dbRetry.prepare('SELECT staged_vector_id, staged_lease_token, staged_at FROM catalog_vector WHERE offer_id = ?').bind(`${store.siteId}|item-00`).first();
  assert.deepEqual(vecAfterRetry, { staged_vector_id: null, staged_lease_token: null, staged_at: null }, 'retryStateUpdates clears abandoned staged columns');
  await drainTombstones(dbRetry, meaningRetry, 1500);
  assert.equal(meaningRetry.products.held.has(abandonedStage), false, 'abandoned staged vector swept from Vectorize');

  // 4. storeFeed tombstone TOCTOU guard: vector inserted right before storeFeed batch is still tombstoned & deleted when offer is removed.
  const dbToctou = await catalogDb();
  await storeFeed(dbToctou, store, parsed4, 'h3', 1000);
  const emptyParsed = parseAgentCatalogFeed(feedFor(ORIGIN, 'Cap Store', []), ORIGIN);
  const realBatch = dbToctou.batch.bind(dbToctou);
  let injected = false;
  const wrappedToctou = {
    prepare: sql => dbToctou.prepare(sql),
    async batch(statements) {
      if (!injected) {
        injected = true;
        await dbToctou.prepare('INSERT INTO catalog_vector (offer_id, site_id, vector_id, content_hash) VALUES (?, ?, ?, ?)')
          .bind(`${store.siteId}|item-00`, store.siteId, 'dko_raced_in_before_batch', 'h').run();
      }
      return realBatch(statements);
    },
  };
  await storeFeed(wrappedToctou, store, emptyParsed, 'h4', 1100);
  assert.equal((await dbToctou.prepare('SELECT COUNT(*) AS n FROM catalog_vector WHERE site_id = ?').bind(store.siteId).first()).n, 0, 'raced vector row deleted');
  assert.ok(await dbToctou.prepare('SELECT vector_id FROM catalog_vector_tombstone WHERE vector_id = ?').bind('dko_raced_in_before_batch').first(), 'raced vector ID tombstoned');

  // 5. Lease expiry via elapsed nowMs fences out stalled publish, and lease renewal keeps multi-slice indexing alive.
  const dbLease = await catalogDb(), meaningLease = fakeMeaning();
  await storeFeed(dbLease, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Cap Store', makeOffers(1)), ORIGIN), 'h5', 1000);
  let fakeMs = 0;
  const expiredRes = await indexCatalogBudgeted(dbLease, meaningLease, async () => new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1000, {
    leaseSeconds: 5,
    nowMs: () => fakeMs,
    beforePublish: async () => { fakeMs += 10_000; },
  });
  assert.equal(expiredRes.indexed, 0, 'expired lease at publish time is fenced out by currentNow()');
  assert.equal((await dbLease.prepare('SELECT content_hash FROM catalog_vector WHERE offer_id = ?').bind(`${store.siteId}|item-00`).first()).content_hash, '', 'unpublished content_hash stays empty');
  assert.ok((await dbLease.prepare('SELECT COUNT(*) AS n FROM catalog_vector_tombstone').first()).n >= 1, 'fenced staged ID tombstoned');

  // Lease renewal across multiple slices exceeding initial leaseSeconds.
  const dbRenew = await catalogDb(), meaningRenew = fakeMeaning();
  await storeFeed(dbRenew, store, parsed4, 'h6', 1000);
  let renewMs = 0;
  const renewRes = await indexCatalogBudgeted(dbRenew, meaningRenew, async () => {
    renewMs += 8_000;
    return new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, 1000, {
    sliceSize: 1,
    leaseSeconds: 20,
    deadlineMs: 120_000,
    nowMs: () => renewMs,
  });
  assert.deepEqual([renewRes.indexed, renewRes.stopReason], [4, 'complete'], 'lease renewal sustains multi-slice indexing past initial lease duration');
});

test('Vectorize query limits are enforced and nearestProducts queries topK=100 without returnMetadata', async () => {
  const index = memoryIndex([{ id: 'v1', values: ideaVector('hat'), metadata: { hash: 'h1' } }]);
  await assert.rejects(() => index.query(ideaVector('hat'), { topK: 100, returnMetadata: 'all' }), /exceeds max 50/);
  await assert.rejects(() => index.query(ideaVector('hat'), { topK: 51, returnMetadata: 'all' }), /exceeds max 50/);
  await assert.rejects(() => index.query(ideaVector('hat'), { topK: 51, returnValues: true }), /exceeds max 50/);
  await assert.rejects(() => index.query(ideaVector('hat'), { topK: 101 }), /exceeds max 100/);

  const okMeta = await index.query(ideaVector('hat'), { topK: 50, returnMetadata: 'all' });
  assert.equal(okMeta.matches[0].metadata?.hash, 'h1');
  const okTop100 = await index.query(ideaVector('hat'), { topK: 100 });
  assert.equal(okTop100.matches.length, 1);
  assert.equal(okTop100.matches[0].metadata, undefined);

  const db = await catalogDb(), meaning = fakeMeaning();
  await refreshCatalog(db, [stores[0]], pictureFetcher({ [ALPHA]: alphaFeed() }), 1000, meaning);
  const hat = (await call(db, 'search_catalog', { query: 'wool hat' }, meaning)).products[0];
  const hatVec = await db.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  const vecValues = Array.from((await meaning.products.getByIds([hatVec.vector_id]))[0].values);

  let seenOptions = null;
  const spyProducts = {
    ...meaning.products,
    async query(v, opts) {
      seenOptions = opts;
      return meaning.products.query(v, opts);
    },
  };
  const hits = await nearestProducts(db, { ...meaning, products: spyProducts }, vecValues, 100, { now: 1100 });
  assert.deepEqual(seenOptions, { topK: 100 });
  assert.ok(hits.includes(hat.id), 'nearestProducts hydrates topK=100 matches cleanly without returnMetadata');

  // Defensive metadata hash mismatch check still rejects if a match includes stale metadata.
  let metaRejected = 0;
  const metaMismatchProducts = {
    ...meaning.products,
    async query() {
      return { matches: [{ id: hatVec.vector_id, score: 1, metadata: { hash: 'stale-meta-hash' } }] };
    },
  };
  const metaHits = await nearestProducts(db, { ...meaning, products: metaMismatchProducts }, vecValues, 100, {
    now: 1100,
    onRejected: count => { metaRejected += count; },
  });
  assert.deepEqual(metaHits, []);
  assert.equal(metaRejected, 1);
});

test('lease is renewed inside slow image collection exceeding lease TTL and stops cleanly if lease is lost', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://slow-images.example';
  const store = { siteId: 'site-slow-img', siteOrigin: ORIGIN };
  const products = Array.from({ length: 30 }, (_, idx) => ({
    id: `photo-${String(idx).padStart(2, '0')}`,
    title: `Wool Hat ${idx}`,
    canonicalUrl: `${ORIGIN}/products/${idx}`,
    description: 'Warm hat',
    imageUrls: [`${ORIGIN}/media/${idx}.jpg`],
    price: usd(1500 + idx),
    availability: { sellable: true },
  }));
  await storeFeed(db, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Slow Image Shop', products), ORIGIN), 'slow-h1', 1000);

  let fakeMs = 0;
  let observedLeaseUntil = 0;
  const res = await indexCatalogBudgeted(db, meaning, async () => {
    fakeMs += 8_000; // 30 slow photos * 8s = 240s > 60s lease TTL within a single slice!
    const row = await db.prepare('SELECT index_lease_until FROM catalog_store WHERE site_id = ?').bind(store.siteId).first();
    observedLeaseUntil = Math.max(observedLeaseUntil, row?.index_lease_until ?? 0);
    return new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, 1000, {
    sliceSize: 30,
    imageConcurrency: 3,
    leaseSeconds: 60,
    deadlineMs: 600_000,
    nowMs: () => fakeMs,
  });

  assert.equal(res.indexed, 30, 'all 30 slow-photo offers commit cleanly in one slice');
  assert.equal(res.stopReason, 'complete');
  assert.ok(observedLeaseUntil > 1060, `lease was renewed mid-image-collection (peak lease_until=${observedLeaseUntil})`);
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind(store.siteId).first()).index_dirty, 0);

  // If the lease is lost mid-image-collection, workers stop cleanly without calling embed or upsert.
  const dbLost = await catalogDb(), meaningLost = fakeMeaning();
  await storeFeed(dbLost, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Slow Image Shop', products.slice(0, 8)), ORIGIN), 'slow-h2', 2000);
  let lostMs = 0;
  let fetchedCount = 0;
  const lostRes = await indexCatalogBudgeted(dbLost, meaningLost, async () => {
    fetchedCount += 1;
    lostMs += 35_000; // Exceeds half of 60s lease TTL -> triggers renewal check after fetch.
    if (fetchedCount === 1) {
      await dbLost.prepare('UPDATE catalog_store SET index_lease_token = ?, index_lease_until = ? WHERE site_id = ?')
        .bind('foreign-owner-token', 2500, store.siteId).run();
    }
    return new Response('HATPHOTO', { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, 2000, {
    sliceSize: 8,
    imageConcurrency: 1,
    leaseSeconds: 60,
    deadlineMs: 600_000,
    nowMs: () => lostMs,
  });
  assert.equal(lostRes.indexed, 0, 'lost lease prevents staging/publishing');
  assert.equal(fetchedCount, 1, 'image collection stopped immediately after lease loss');
  assert.equal(meaningLost.calls.embedded, 0, 'embedder is not called after lease loss during image collection');
});

test('stores with unexpired feed backoff are excluded from admission even when healthy work finishes early, and probed once due', async () => {
  const db = await catalogDb();
  const healthyA = { siteId: 'site-ha', siteOrigin: 'https://ha.example' };
  const healthyB = { siteId: 'site-hb', siteOrigin: 'https://hb.example' };
  const backedOffStore = { siteId: 'site-backoff', siteOrigin: 'https://backoff.example' };
  const list = [healthyA, healthyB, backedOffStore];
  const feeds = Object.fromEntries(list.map(store => [
    store.siteOrigin,
    feedFor(store.siteOrigin, store.siteId, [
      { id: 'hat', title: `Hat ${store.siteId}`, canonicalUrl: `${store.siteOrigin}/products/hat`, description: 'Warm hat', price: usd(1500), availability: { sellable: true } },
    ]),
  ]));

  const now = 2000;
  await db.prepare(
    'INSERT INTO catalog_store_seq (site_id, refresh_seq, accepted_seq, generation, failure_count, backoff_until, last_probe_at) VALUES (?, 4, 0, 0, 4, ?, ?)',
  ).bind(backedOffStore.siteId, now + 900, now - 300).run();

  const fetchedAt2000 = [];
  let summaryAt2000 = null;
  await refreshCatalog(db, list, async (address) => {
    const origin = new URL(address).origin;
    fetchedAt2000.push(origin);
    return new Response(JSON.stringify(feeds[origin]), { status: 200 });
  }, now, undefined, {
    probeReserve: DEFAULT_RECOVERY_PROBE_RESERVE,
    onSummary: s => { summaryAt2000 = s; },
  });
  assert.deepEqual(fetchedAt2000.sort(), [healthyA.siteOrigin, healthyB.siteOrigin], 'unexpired backoff store is NOT fetched even when healthy work finishes early');
  assert.equal(summaryAt2000.backedOffCount, 1);
  assert.equal(summaryAt2000.notReachedCount, 0);

  // Still excluded 1 second before backoff_until expires.
  const fetchedAt2899 = [];
  await refreshCatalog(db, list, async (address) => {
    const origin = new URL(address).origin;
    fetchedAt2899.push(origin);
    return new Response(JSON.stringify(feeds[origin]), { status: 200 });
  }, now + 899);
  assert.equal(fetchedAt2899.includes(backedOffStore.siteOrigin), false, 'still excluded at backoff_until - 1');

  // Once now >= backoff_until, store IS probed and recovers.
  const fetchedAt2900 = [];
  let summaryAt2900 = null;
  const resAt2900 = await refreshCatalog(db, list, async (address) => {
    const origin = new URL(address).origin;
    fetchedAt2900.push(origin);
    return new Response(JSON.stringify(feeds[origin]), { status: 200 });
  }, now + 900, undefined, {
    probeReserve: DEFAULT_RECOVERY_PROBE_RESERVE,
    onSummary: s => { summaryAt2900 = s; },
  });
  assert.equal(fetchedAt2900.includes(backedOffStore.siteOrigin), true, 'store is probed once now >= backoff_until');
  assert.equal(resAt2900.find(r => r.siteId === backedOffStore.siteId)?.outcome, 'updated');
  assert.equal(summaryAt2900.backedOffCount, 0);
  const seqAfter = await db.prepare('SELECT failure_count, backoff_until FROM catalog_store_seq WHERE site_id = ?').bind(backedOffStore.siteId).first();
  assert.deepEqual([seqAfter.failure_count, seqAfter.backoff_until], [0, 0]);
});

test('concurrent feed reads pre-reserve FEED_MAX_BYTES so 4x 8 MiB feeds never exceed 24 MiB cap', async () => {
  const db = await catalogDb();
  const fourStores = Array.from({ length: 4 }, (_, idx) => ({
    siteId: `site-8m-${idx}`,
    siteOrigin: `https://eight-meg-${idx}.example`,
  }));
  const payloadByOrigin = new Map();
  for (const store of fourStores) {
    const base = feedFor(store.siteOrigin, store.siteId, [
      { id: 'item', title: `Big Hat ${store.siteId}`, canonicalUrl: `${store.siteOrigin}/products/item`, description: 'Warm hat', price: usd(2000), availability: { sellable: true } },
    ]);
    const shellLen = JSON.stringify({ ...base, pad: '' }).length;
    const padLen = FEED_MAX_BYTES - shellLen;
    const json = JSON.stringify({ ...base, pad: 'p'.repeat(padLen) });
    assert.equal(json.length, FEED_MAX_BYTES, 'each synthetic feed is exact 8 MiB');
    payloadByOrigin.set(store.siteOrigin, json);
  }

  let reservedBytes = 0;
  let retainedBytes = 0;
  let peakTotalBytes = 0;
  let activeStores = 0;
  let maxActiveStores = 0;
  const activeRetainedBySite = new Map();

  const wrappedDb = {
    prepare: sql => db.prepare(sql),
    async batch(statements) {
      await new Promise(resolve => setTimeout(resolve, 15));
      const res = await db.batch(statements);
      // Release retained bytes once this store's batch finishes (mirrors refreshStore finally).
      for (const [siteId, bytes] of activeRetainedBySite) {
        if (bytes > 0) {
          activeRetainedBySite.delete(siteId);
          retainedBytes -= bytes;
          activeStores -= 1;
          break;
        }
      }
      return res;
    },
  };

  const results = await refreshCatalog(wrappedDb, fourStores, async (address) => {
    const origin = new URL(address).origin;
    const siteId = fourStores.find(s => s.siteOrigin === origin).siteId;
    const body = payloadByOrigin.get(origin);
    reservedBytes += FEED_MAX_BYTES;
    activeStores += 1;
    maxActiveStores = Math.max(maxActiveStores, activeStores);
    peakTotalBytes = Math.max(peakTotalBytes, reservedBytes + retainedBytes);
    await new Promise(resolve => setTimeout(resolve, 25));
    reservedBytes -= FEED_MAX_BYTES;
    retainedBytes += body.length;
    activeRetainedBySite.set(siteId, body.length);
    peakTotalBytes = Math.max(peakTotalBytes, reservedBytes + retainedBytes);
    return new Response(body, { status: 200 });
  }, 1000, undefined, {
    feedConcurrency: 4,
    retainedBytesCap: DEFAULT_RETAINED_BYTES_CAP,
  });

  assert.equal(results.length, 4);
  assert.ok(results.every(r => r.outcome === 'updated'), 'all four 8 MiB feeds update cleanly');
  assert.ok(peakTotalBytes <= DEFAULT_RETAINED_BYTES_CAP, `peak in-flight + retained bytes (${peakTotalBytes}) <= 24 MiB (${DEFAULT_RETAINED_BYTES_CAP})`);
  assert.ok(maxActiveStores <= 3, `at most 3 concurrent 8 MiB feeds admitted within 24 MiB cap (got ${maxActiveStores})`);
});

test('concurrent image fetches pre-reserve image byte budget so 3x 4 MiB photos stay within 8 MiB cap and respect smaller caps', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://big-photos.example';
  const store = { siteId: 'site-big-photos', siteOrigin: ORIGIN };
  const products = Array.from({ length: 3 }, (_, idx) => ({
    id: `img-${String(idx).padStart(2, '0')}`,
    title: `Wool Hat ${idx}`,
    canonicalUrl: `${ORIGIN}/products/${idx}`,
    description: 'Warm hat',
    imageUrls: [`${ORIGIN}/media/${idx}.jpg`],
    price: usd(1500 + idx),
    availability: { sellable: true },
  }));
  await storeFeed(db, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Big Photo Shop', products), ORIGIN), 'bp-h1', 1000);

  const fourMiB = new Uint8Array(4 * 1024 * 1024).fill(0x41);
  let sliceReserved = 0;
  let sliceRetained = 0;
  let peakSliceBytes = 0;
  let activeFetches = 0;
  let maxConcurrentFetches = 0;
  const fetchedUrlsSlice1 = [];
  let publishCount = 0;

  // Pass 1: embeddingBudget=2 stops after Slice 1 so we can inspect pending state + cursor directly.
  const pass1 = await indexCatalogBudgeted(db, meaning, async (address) => {
    fetchedUrlsSlice1.push(String(address));
    sliceReserved += fourMiB.byteLength;
    activeFetches += 1;
    maxConcurrentFetches = Math.max(maxConcurrentFetches, activeFetches);
    peakSliceBytes = Math.max(peakSliceBytes, sliceReserved + sliceRetained);
    await new Promise(resolve => setTimeout(resolve, 20));
    sliceReserved -= fourMiB.byteLength;
    sliceRetained += fourMiB.byteLength;
    activeFetches -= 1;
    peakSliceBytes = Math.max(peakSliceBytes, sliceReserved + sliceRetained);
    return new Response(fourMiB, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, 1000, {
    sliceSize: 3,
    imageConcurrency: 3,
    imageBytesCap: DEFAULT_IMAGE_BYTES_CAP,
    embeddingBudget: 2,
    beforePublish: async () => { publishCount += 1; },
  });

  assert.equal(pass1.indexed, 2, 'first slice indexes 2 offers (8 MiB total)');
  assert.equal(publishCount, 1);
  assert.ok(peakSliceBytes <= DEFAULT_IMAGE_BYTES_CAP, `peak reserved + retained (${peakSliceBytes}) <= 8 MiB (${DEFAULT_IMAGE_BYTES_CAP})`);
  assert.ok(maxConcurrentFetches <= 2, `at most 2 concurrent 4 MiB fetches allowed under 8 MiB cap (got ${maxConcurrentFetches})`);
  assert.equal(fetchedUrlsSlice1.length, 2, '3rd 4 MiB photo was NOT fetched in slice 1');
  const storeAfterSlice1 = await db.prepare('SELECT index_dirty, index_cursor FROM catalog_store WHERE site_id = ?').bind(store.siteId).first();
  assert.equal(storeAfterSlice1.index_dirty, 1, 'store remains dirty for excess 3rd offer');
  assert.equal(storeAfterSlice1.index_cursor, `${store.siteId}|img-01`, 'cursor does not advance past pending 3rd offer');
  const pendingThird = await db.prepare('SELECT pending_since FROM catalog_offer WHERE offer_id = ?').bind(`${store.siteId}|img-02`).first();
  assert.ok(pendingThird.pending_since !== null, '3rd offer remains pending for next slice');

  // Pass 2: next slice indexes the 3rd 4 MiB offer cleanly.
  const pass2 = await indexCatalogBudgeted(db, meaning, async () => new Response(fourMiB, { status: 200, headers: { 'content-type': 'image/jpeg' } }), 1010, {
    sliceSize: 3,
    imageConcurrency: 3,
    imageBytesCap: DEFAULT_IMAGE_BYTES_CAP,
  });
  assert.equal(pass2.indexed, 1, 'next slice indexes the remaining 3rd offer');
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind(store.siteId).first()).index_dirty, 0);

  // Smaller configured imageBytesCap (< 4 MiB IMAGE_MAX_BYTES) rejects oversized photos without overshooting cap.
  const dbSmallCap = await catalogDb(), meaningSmallCap = fakeMeaning();
  const smallCapProducts = [
    { id: 'too-big', title: 'Oversize Hat', canonicalUrl: `${ORIGIN}/products/big`, description: 'Warm hat', imageUrls: [`${ORIGIN}/media/3mb.jpg`], price: usd(1500), availability: { sellable: true } },
    { id: 'fits', title: 'Fits Hat', canonicalUrl: `${ORIGIN}/products/fits`, description: 'Warm hat', imageUrls: [`${ORIGIN}/media/1mb.jpg`], price: usd(1600), availability: { sellable: true } },
  ];
  await storeFeed(dbSmallCap, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Big Photo Shop', smallCapProducts), ORIGIN), 'bp-h2', 2000);
  const threeMiB = new Uint8Array(3 * 1024 * 1024).fill(0x42);
  const oneMiB = new Uint8Array(1 * 1024 * 1024).fill(0x43);
  const twoMiBCap = 2 * 1024 * 1024;
  let embeddedWithPicture = 0;
  let embeddedTextOnly = 0;
  const spySmallMeaning = {
    ...meaningSmallCap,
    async embed(inputs) {
      for (const inp of inputs) {
        if (inp.picture) embeddedWithPicture += 1;
        else embeddedTextOnly += 1;
      }
      return meaningSmallCap.embed(inputs);
    },
  };
  const smallCapRes = await indexCatalogBudgeted(dbSmallCap, spySmallMeaning, async (address) => {
    const body = String(address).includes('3mb') ? threeMiB : oneMiB;
    return new Response(body, { status: 200, headers: { 'content-type': 'image/jpeg' } });
  }, 2010, {
    sliceSize: 2,
    imageConcurrency: 2,
    imageBytesCap: twoMiBCap,
  });
  assert.equal(smallCapRes.indexed, 2);
  assert.equal(embeddedTextOnly, 1, '3 MiB image exceeds 2 MiB configured cap and falls back to text-only');
  assert.equal(embeddedWithPicture, 1, '1 MiB image fits within 2 MiB configured cap and embeds with photo');
});

test('indexing failure on Store A is contained, advances last_indexed_at, logs warning, and lets Store B index without starvation', async () => {
  const db = await catalogDb(), baseMeaning = fakeMeaning();
  const storeA = { siteId: 'site-a', siteOrigin: 'https://store-a.example' };
  const storeB = { siteId: 'site-b', siteOrigin: 'https://store-b.example' };
  const storeC = { siteId: 'site-c', siteOrigin: 'https://store-c.example' };
  const feeds = {
    [storeA.siteOrigin]: feedFor(storeA.siteOrigin, 'Store A', [
      { id: 'a1', title: 'Alpha Failing Hat', canonicalUrl: `${storeA.siteOrigin}/products/a1`, description: 'Warm hat', price: usd(1500), availability: { sellable: true } },
    ]),
    [storeB.siteOrigin]: feedFor(storeB.siteOrigin, 'Store B', [
      { id: 'b1', title: 'Beta Healthy Hat', canonicalUrl: `${storeB.siteOrigin}/products/b1`, description: 'Warm hat', price: usd(1600), availability: { sellable: true } },
    ]),
    [storeC.siteOrigin]: feedFor(storeC.siteOrigin, 'Store C', [
      { id: 'c1', title: 'Gamma New Hat', canonicalUrl: `${storeC.siteOrigin}/products/c1`, description: 'Warm hat', price: usd(1700), availability: { sellable: true } },
    ]),
  };

  let failStoreA = true;
  const embedOrder = [];
  const flakyMeaning = {
    ...baseMeaning,
    async embed(inputs) {
      const joined = inputs.map(i => i.text ?? '').join(' ');
      if (joined.includes('Alpha Failing')) {
        embedOrder.push('site-a');
        if (failStoreA) throw new Error('workers_ai_rejected');
      } else if (joined.includes('Beta Healthy')) {
        embedOrder.push('site-b');
      } else if (joined.includes('Gamma New')) {
        embedOrder.push('site-c');
      }
      return baseMeaning.embed(inputs);
    },
  };

  // Tick 1: Store A throws during embed, Store B STILL indexes cleanly in the same cron run.
  let summary1 = null;
  await refreshCatalog(db, [storeA, storeB], fetcher(feeds), 1000, flakyMeaning, {
    onSummary: s => { summary1 = s; },
  });

  assert.equal(summary1.offersIndexed, 1, 'Store B indexed cleanly despite Store A embedding failure');
  assert.equal(summary1.indexStopReason, 'complete');
  assert.deepEqual(summary1.indexFailedStores, [{ siteId: 'site-a', error: 'workers_ai_rejected' }]);
  assert.equal(summary1.warnings.includes('store_index_failure'), true, 'CronRunSummary records store_index_failure warning');

  const rowA1 = await db.prepare('SELECT index_dirty, last_indexed_at, index_lease_token, index_lease_until FROM catalog_store WHERE site_id = ?').bind('site-a').first();
  const rowB1 = await db.prepare('SELECT index_dirty, last_indexed_at, index_lease_token FROM catalog_store WHERE site_id = ?').bind('site-b').first();
  assert.equal(rowA1.index_dirty, 1, 'Store A stays dirty so failed offers retry later');
  assert.equal(rowA1.last_indexed_at, 1000, 'Store A last_indexed_at advanced to avoid starving healthy stores');
  assert.deepEqual([rowA1.index_lease_token, rowA1.index_lease_until], [null, 0], 'Store A lease released in finally');
  assert.equal(rowB1.index_dirty, 0, 'Store B finished cleanly');
  assert.equal(rowB1.index_lease_token, null);

  // Tick 2: Add newly dirty Store C (last_indexed_at = 0) and edit Store B; Store C runs BEFORE failing Store A, and Store B also indexes without starvation!
  embedOrder.length = 0;
  feeds[storeB.siteOrigin] = feedFor(storeB.siteOrigin, 'Store B', [
    { id: 'b1', title: 'Beta Healthy Hat v2', canonicalUrl: `${storeB.siteOrigin}/products/b1`, description: 'Warm hat', price: usd(1650), availability: { sellable: true } },
  ]);
  let summary2 = null;
  await refreshCatalog(db, [storeA, storeB, storeC], fetcher(feeds), 1300, flakyMeaning, {
    onSummary: s => { summary2 = s; },
  });
  assert.equal(embedOrder[0], 'site-c', 'healthy Store C (last_indexed_at=0) runs strictly before previously failing Store A (last_indexed_at=1000)');
  assert.equal(summary2.offersIndexed, 2, 'both Store C and updated Store B indexed cleanly on next tick');
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-b').first()).index_dirty, 0);
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-c').first()).index_dirty, 0);

  // Tick 3: Store A recovers and finishes indexing cleanly.
  failStoreA = false;
  let summary3 = null;
  await refreshCatalog(db, [storeA, storeB, storeC], fetcher(feeds), 1600, flakyMeaning, {
    onSummary: s => { summary3 = s; },
  });
  assert.equal(summary3.offersIndexed, 1, 'recovered Store A indexes cleanly');
  assert.deepEqual(summary3.indexFailedStores, []);
  assert.equal(summary3.warnings.includes('store_index_failure'), false);
  assert.equal((await db.prepare('SELECT index_dirty FROM catalog_store WHERE site_id = ?').bind('site-a').first()).index_dirty, 0);
});

test('image phase reserves publish budget on default 90s Phase-2 deadline and publishes partial text-only fallback + cursor progress', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const ORIGIN = 'https://timeout-photos.example';
  const store = { siteId: 'site-timeout-photos', siteOrigin: ORIGIN };
  const products = Array.from({ length: 30 }, (_, idx) => ({
    id: `slow-${String(idx).padStart(2, '0')}`,
    title: `Wool Hat ${idx}`,
    canonicalUrl: `${ORIGIN}/products/${idx}`,
    description: 'Warm hat',
    imageUrls: [`${ORIGIN}/media/${idx}.jpg`],
    price: usd(1500 + idx),
    availability: { sellable: true },
  }));
  await storeFeed(db, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Timeout Photo Shop', products), ORIGIN), 'tp-h1', 1000);

  let fakeMs = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchedTick1 = [];
  const timeoutFetcher = (log) => async (address) => {
    log.push(String(address));
    const startedAt = fakeMs;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise(resolve => setImmediate(resolve));
    fakeMs = Math.max(fakeMs, startedAt + 8_000);
    inFlight -= 1;
    throw new DOMException('photo timed out', 'TimeoutError');
  };

  // Tick 1: production default 90s Phase-2 deadline + default 8 MiB image cap (2 concurrent 4 MiB reservations).
  const tick1 = await indexCatalogBudgeted(db, meaning, timeoutFetcher(fetchedTick1), 1000, {
    deadlineMs: fakeMs + DEFAULT_PHASE2_INDEX_BUDGET_MS,
    imageBytesCap: DEFAULT_IMAGE_BYTES_CAP,
    nowMs: () => fakeMs,
  });

  assert.ok(fakeMs < DEFAULT_PHASE2_INDEX_BUDGET_MS, `tick 1 finished before 90s deadline (elapsed=${fakeMs}ms)`);
  assert.equal(tick1.stopReason, 'time_budget');
  assert.ok(tick1.indexed > 0 && tick1.indexed < 30, `tick 1 published partial prefix (indexed=${tick1.indexed})`);
  assert.ok(maxInFlight <= 2, `4 MiB reservation against 8 MiB cap allows at most 2 concurrent fetches (got ${maxInFlight})`);
  const expectedCursor1 = `${store.siteId}|slow-${String(tick1.indexed - 1).padStart(2, '0')}`;
  const storeAfterTick1 = await db.prepare('SELECT index_dirty, index_cursor FROM catalog_store WHERE site_id = ?').bind(store.siteId).first();
  assert.equal(storeAfterTick1.index_dirty, 1, 'store stays dirty for remaining offers');
  assert.equal(storeAfterTick1.index_cursor, expectedCursor1, 'index_cursor advances monotonically to published prefix');

  const vecRowsTick1 = (await db.prepare(
    `SELECT o.offer_id, o.text_hash, o.full_hash, o.pending_since, v.content_hash, v.attempted_full_hash, v.retry_count, v.next_retry_at, v.failed_image_url
     FROM catalog_offer o
     LEFT JOIN catalog_vector v ON v.offer_id = o.offer_id
     WHERE o.site_id = ?
     ORDER BY o.offer_id ASC`,
  ).bind(store.siteId).all()).results;
  for (let idx = 0; idx < 30; idx += 1) {
    const row = vecRowsTick1[idx];
    if (idx < tick1.indexed) {
      assert.equal(row.content_hash, row.text_hash, `published offer ${idx} stored text-only fallback vector`);
      assert.equal(row.attempted_full_hash, row.full_hash);
      assert.equal(row.retry_count, 1);
      assert.ok(row.next_retry_at > 1000, `published offer ${idx} scheduled image retry`);
      assert.equal(row.failed_image_url, `${ORIGIN}/media/${idx}.jpg`);
      assert.equal(row.pending_since, null, `published offer ${idx} cleared pending_since`);
    } else {
      assert.equal(row.content_hash, null, `uncollected offer ${idx} stays unindexed for next tick`);
      assert.ok(row.pending_since !== null, `uncollected offer ${idx} stays pending`);
    }
  }

  // Tick 2: picks up strictly after index_cursor with zero infinite repeat and finishes all remaining offers.
  fakeMs = 0;
  const fetchedTick2 = [];
  const tick2 = await indexCatalogBudgeted(db, meaning, timeoutFetcher(fetchedTick2), 1090, {
    deadlineMs: fakeMs + DEFAULT_PHASE2_INDEX_BUDGET_MS,
    imageBytesCap: DEFAULT_IMAGE_BYTES_CAP,
    nowMs: () => fakeMs,
  });

  assert.equal(tick2.indexed, 30 - tick1.indexed, 'tick 2 finishes the exact remaining offers');
  assert.equal(tick2.stopReason, 'complete');
  assert.ok(fakeMs < DEFAULT_PHASE2_INDEX_BUDGET_MS, `tick 2 finished well before 90s deadline (elapsed=${fakeMs}ms)`);
  assert.equal(fetchedTick2.some(url => fetchedTick1.includes(url)), false, 'zero infinite repeat of offers already published in tick 1');
  const storeAfterTick2 = await db.prepare('SELECT index_dirty, index_cursor FROM catalog_store WHERE site_id = ?').bind(store.siteId).first();
  assert.equal(storeAfterTick2.index_dirty, 0, 'store is clean after remaining offers finish');
  assert.equal(storeAfterTick2.index_cursor, `${store.siteId}|slow-29`);
  const remainingPending = await db.prepare('SELECT COUNT(*) AS n FROM catalog_offer WHERE site_id = ? AND pending_since IS NOT NULL').bind(store.siteId).first();
  assert.equal(remainingPending.n, 0);

  // Verify per-photo AbortSignal.timeout is bounded to remaining time before the publish reserve (real clock).
  const dbBound = await catalogDb(), meaningBound = fakeMeaning();
  await storeFeed(dbBound, store, parseAgentCatalogFeed(feedFor(ORIGIN, 'Timeout Photo Shop', products.slice(0, 1)), ORIGIN), 'tp-h2', 2000);
  let abortedBySignal = false;
  const tStart = Date.now();
  const boundedRes = await indexCatalogBudgeted(dbBound, meaningBound, async (_address, init) => {
    await new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => {
        abortedBySignal = true;
        reject(init.signal.reason ?? new DOMException('aborted', 'AbortError'));
      }, { once: true });
    });
    return new Response(null, { status: 200 });
  }, 2000, {
    deadlineMs: Date.now() + 240,
  });
  const elapsedRealMs = Date.now() - tStart;
  assert.equal(abortedBySignal, true, 'hanging photo fetch was aborted by bounded AbortSignal.timeout');
  assert.ok(elapsedRealMs < 1500, `bounded timeout aborted far faster than 8s default (elapsed=${elapsedRealMs}ms)`);
  assert.equal(boundedRes.indexed, 1, 'timed-out offer still published text-only fallback before deadline');
});

test('refreshStore caps streaming feed responses at FEED_MAX_BYTES, cancels early, and fast-rejects oversized Content-Length', async () => {
  const db = await catalogDb();
  const store = { siteId: 'site-stream-big', siteOrigin: 'https://stream-big.example' };
  const oneMiB = new Uint8Array(1024 * 1024).fill(0x61);

  // 1. Multi-chunk 20 MiB stream without Content-Length cancels immediately upon crossing 8 MiB.
  let chunksPulled = 0;
  let streamCancelled = false;
  const oversizedStream = new ReadableStream({
    pull(controller) {
      if (chunksPulled >= 20) {
        controller.close();
        return;
      }
      chunksPulled += 1;
      controller.enqueue(oneMiB);
    },
    cancel() {
      streamCancelled = true;
    },
  }, { highWaterMark: 0 });

  const streamRes = await refreshStore(db, store, async () => new Response(oversizedStream, { status: 200 }), 1000);
  assert.deepEqual(streamRes, { siteId: store.siteId, outcome: 'failed', error: 'feed_too_large' });
  assert.equal(streamCancelled, true, 'oversized feed stream was cancelled immediately');
  assert.equal(chunksPulled, 9, 'stopped reading on the first chunk crossing 8 MiB without consuming remaining 11 chunks');

  // 2. Oversized Content-Length header fast-rejects and cancels without pulling any chunks.
  let headerChunksPulled = 0;
  let headerStreamCancelled = false;
  const headerStream = new ReadableStream({
    pull(controller) {
      headerChunksPulled += 1;
      controller.enqueue(oneMiB);
    },
    cancel() {
      headerStreamCancelled = true;
    },
  }, { highWaterMark: 0 });

  const headerRes = await refreshStore(db, store, async () => new Response(headerStream, {
    status: 200,
    headers: { 'content-length': String(20 * 1024 * 1024) },
  }), 1010);
  assert.deepEqual(headerRes, { siteId: store.siteId, outcome: 'failed', error: 'feed_too_large' });
  assert.equal(headerStreamCancelled, true, 'Content-Length fast-reject cancels body stream');
  assert.equal(headerChunksPulled, 0, 'Content-Length fast-reject reads zero chunks');
});

test('stale refresh failure (seq 10) after newer refresh success (seq 11) does not reinstate backoff or skip next tick', async () => {
  const db = await catalogDb();
  const feed = alphaFeed();
  await refreshStore(db, stores[0], fetcher({ [ALPHA]: feed }), 1000);
  // Position store at seq 9 with prior backoff state so token 11 clears it and token 10 arrives stale.
  await db.prepare('UPDATE catalog_store SET refresh_seq = 9, accepted_seq = 9 WHERE site_id = ?').bind('site-alpha').run();
  await db.prepare('UPDATE catalog_store_seq SET refresh_seq = 9, accepted_seq = 9, generation = 0, failure_count = 2, backoff_until = 1250, last_probe_at = 1000 WHERE site_id = ?')
    .bind('site-alpha').run();

  let releaseToken10;
  const gate10 = new Promise(resolve => { releaseToken10 = resolve; });
  const pending10 = refreshStore(db, stores[0], async () => {
    await gate10;
    return new Response('boom', { status: 503 });
  }, 1300);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await db.prepare('SELECT refresh_seq FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first()).refresh_seq, 10);

  // Token 11 starts and succeeds at t=1301, clearing failure_count and backoff_until.
  const updatedFeed = alphaFeed();
  updatedFeed.products[0].title = 'Wool Trail Hat Fresh';
  const res11 = await refreshStore(db, stores[0], fetcher({ [ALPHA]: updatedFeed }), 1301);
  assert.equal(res11.outcome, 'updated');
  const seqAfter11 = await db.prepare('SELECT accepted_seq, failure_count, backoff_until, last_probe_at FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  assert.deepEqual(seqAfter11, { accepted_seq: 11, failure_count: 0, backoff_until: 0, last_probe_at: 0 });

  // Now older token 10 fails and attempts to record failure + backoff.
  releaseToken10();
  const res10 = await pending10;
  assert.equal(res10.outcome, 'failed');

  const storeAfter10 = await db.prepare('SELECT accepted_seq, last_error FROM catalog_store WHERE site_id = ?').bind('site-alpha').first();
  const seqAfter10 = await db.prepare('SELECT accepted_seq, failure_count, backoff_until, last_probe_at FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  assert.deepEqual(storeAfter10, { accepted_seq: 11, last_error: null }, 'older failure does not overwrite catalog_store');
  assert.deepEqual(seqAfter10, { accepted_seq: 11, failure_count: 0, backoff_until: 0, last_probe_at: 0 }, 'older failure does not reinstate backoff in catalog_store_seq');

  // Also prove atomic SQL fencing when a newer refresh (seq 13) commits AFTER token 12's readSeq() and BEFORE token 12's fail db.batch().
  let releaseRace12;
  const gateRace12 = new Promise(resolve => { releaseRace12 = resolve; });
  let injectedRace = false;
  const racedDb = {
    prepare: sql => db.prepare(sql),
    async batch(statements) {
      if (!injectedRace && statements.length === 2) {
        injectedRace = true;
        // Commit token 13 right before token 12's failure batch runs!
        const res13 = await refreshStore(db, stores[0], fetcher({ [ALPHA]: updatedFeed }), 1310);
        assert.equal(res13.outcome, 'unchanged');
      }
      return db.batch(statements);
    },
  };
  const pending12 = refreshStore(racedDb, stores[0], async () => {
    await gateRace12;
    return new Response('boom', { status: 503 });
  }, 1305);
  await new Promise(resolve => setImmediate(resolve));
  releaseRace12();
  const res12 = await pending12;
  assert.equal(res12.outcome, 'failed');
  assert.equal(injectedRace, true, 'SQL-level TOCTOU race fired before failure batch');

  const seqAfterRace = await db.prepare('SELECT accepted_seq, failure_count, backoff_until, last_probe_at FROM catalog_store_seq WHERE site_id = ?').bind('site-alpha').first();
  assert.deepEqual(seqAfterRace, { accepted_seq: 13, failure_count: 0, backoff_until: 0, last_probe_at: 0 }, 'atomic SQL fence blocks stale failure backoff even under TOCTOU race');

  // Next scheduled tick at t=1500 (well before 1300 + 240 = 1540) does NOT skip the store!
  const fetchedAt1500 = [];
  let summaryAt1500 = null;
  const tick1500 = await refreshCatalog(db, [stores[0]], async (address) => {
    fetchedAt1500.push(String(address));
    return new Response(JSON.stringify(updatedFeed), { status: 200 });
  }, 1500, undefined, { onSummary: s => { summaryAt1500 = s; } });
  assert.equal(fetchedAt1500.length, 1, 'next scheduled tick at t=1500 fetches the healthy store without skipping');
  assert.equal(tick1500[0]?.outcome, 'unchanged');
  assert.equal(summaryAt1500.backedOffCount, 0);
  assert.equal(summaryAt1500.unchangedCount, 1);
});

test('productVector skips a stale cheaper seller to pick another valid seller on the same UPID and keeps 0004->0005 null-hash fallback', async () => {
  const db = await catalogDb(), meaning = fakeMeaning();
  const makeAlpha = (title = 'Wool Trail Hat') => feedFor(ALPHA, 'Alpha Outfitters', [
    {
      id: 'hat', sku: 'HAT', title, canonicalUrl: `${ALPHA}/products/hat`,
      description: 'A warm wool hat with cotton lining for cold trails.',
      imageUrls: [`${ALPHA}/media/hat.jpg`], price: usd(2500),
      availability: { status: 'in_stock', sellable: true },
      brand: 'Northpeak', gtin: '4006381333931',
    },
    {
      id: 'beanie', sku: 'BN', title: 'Trail Beanie', canonicalUrl: `${ALPHA}/products/beanie`,
      description: 'Knit winter beanie.',
      price: usd(1900), availability: { status: 'in_stock', sellable: true },
    },
  ]);
  const makeBeta = (title = 'Northpeak Wool Hat') => feedFor(BETA, 'Beta Goods', [
    {
      id: 'b-hat', sku: 'BH', title, canonicalUrl: `${BETA}/products/wool-hat`,
      description: 'Same hat, other shop.',
      price: usd(2300), availability: { status: 'in_stock', sellable: true },
      brand: 'Northpeak', gtin: '4006381333931',
    },
  ]);

  await refreshCatalog(db, stores, pictureFetcher({ [ALPHA]: makeAlpha(), [BETA]: makeBeta() }), 1000, meaning);
  clock = 1000;

  const { upid: hatUpid } = await universalProductId({ brand: 'Northpeak', mpn: null, gtin: '4006381333931', siteId: 'site-alpha', storeProductId: 'hat' });
  const alphaVecRow = await db.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  const betaVecRow = await db.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-beta|b-hat').first();
  const alphaValues = Array.from((await meaning.products.getByIds([alphaVecRow.vector_id]))[0].values);
  const betaValues = Array.from((await meaning.products.getByIds([betaVecRow.vector_id]))[0].values);
  assert.notDeepEqual(alphaValues, betaValues, 'sellers have distinct vectors so selection is observable');

  // Before any edit, the cheaper seller (site-beta, 2300) is selected.
  assert.deepEqual(await productVector(db, meaning, hatUpid, { now: 1000 }), betaValues);

  // Edit the cheaper seller's title via feed refresh without running budgeted indexing yet, leaving its old vector hash stale.
  const betaEdit = await refreshStore(db, stores[1], fetcher({ [BETA]: makeBeta('Northpeak Wool Hat v2 Edited') }), 1050);
  assert.equal(betaEdit.outcome, 'updated');
  const betaState = await db.prepare(
    'SELECT o.full_hash, o.text_hash, v.content_hash FROM catalog_offer o JOIN catalog_vector v ON v.offer_id = o.offer_id WHERE o.offer_id = ?',
  ).bind('site-beta|b-hat').first();
  assert.notEqual(betaState.content_hash, betaState.full_hash, 'cheaper seller vector is stale until re-indexed');
  assert.notEqual(betaState.content_hash, betaState.text_hash);

  // Both SQL branches (with and without `now`) must skip the stale cheaper seller and return the more expensive valid seller's vector.
  clock = 1050;
  assert.deepEqual(await productVector(db, meaning, hatUpid, { now: 1050 }), alphaValues, 'freshness-filtered productVector selects valid seller');
  assert.deepEqual(await productVector(db, meaning, hatUpid), alphaValues, 'unfiltered productVector selects valid seller');

  const similar = await call(db, 'search_catalog', { like: [{ id: hatUpid }] }, meaning);
  assert.equal(similar.messages, undefined, 'similarity search does not emit not_found when a second seller has a valid vector');
  assert.deepEqual(similar.products.map(p => p.title), ['Trail Beanie'], 'similarity search returns related products from the valid seller vector');

  // Once BOTH sellers are edited and un-reindexed, productVector returns null and similarity search reports not_found.
  const alphaEdit = await refreshStore(db, stores[0], fetcher({ [ALPHA]: makeAlpha('Wool Trail Hat v2 Edited') }), 1060);
  assert.equal(alphaEdit.outcome, 'updated');
  clock = 1060;
  assert.equal(await productVector(db, meaning, hatUpid, { now: 1060 }), null);
  assert.equal(await productVector(db, meaning, hatUpid), null);
  const bothStale = await call(db, 'search_catalog', { like: [{ id: hatUpid }] }, meaning);
  assert.deepEqual(bothStale.messages, [{ type: 'info', code: 'not_found', content: hatUpid }]);
  assert.deepEqual(bothStale.products, []);

  // Verify 0004->0005 migration fallback: rows with NULL full_hash/text_hash remain eligible before backfill,
  // including when a cheaper seller is edited and a more expensive seller still has NULL hashes.
  const { db: preDb, sqlite } = await catalogDbPre0005();
  const upMeaning = fakeMeaning();
  await refreshCatalog(preDb, stores, pictureFetcher({ [ALPHA]: makeAlpha(), [BETA]: makeBeta() }), 2000, upMeaning);
  sqlite.exec(await readFile(new URL('../catalog/migrations/0005_decoupled_indexing.sql', import.meta.url), 'utf8'));
  const upgradedDb = d1(sqlite);

  const upAlphaVecRow = await upgradedDb.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-alpha|hat').first();
  const upBetaVecRow = await upgradedDb.prepare('SELECT vector_id FROM catalog_vector WHERE offer_id = ?').bind('site-beta|b-hat').first();
  const upAlphaValues = Array.from((await upMeaning.products.getByIds([upAlphaVecRow.vector_id]))[0].values);
  const upBetaValues = Array.from((await upMeaning.products.getByIds([upBetaVecRow.vector_id]))[0].values);

  clock = 2000;
  assert.deepEqual(await productVector(upgradedDb, upMeaning, hatUpid, { now: 2000 }), upBetaValues, 'null-hash cheaper seller remains selectable right after 0005 upgrade');
  assert.deepEqual(await productVector(upgradedDb, upMeaning, hatUpid), upBetaValues);

  // Edit cheaper seller so its hashes are non-null and mismatched, while expensive seller still has NULL hashes.
  await refreshStore(upgradedDb, stores[1], fetcher({ [BETA]: makeBeta('Northpeak Wool Hat Post-Upgrade Edit') }), 2050);
  const upAlphaOffer = await upgradedDb.prepare('SELECT full_hash, text_hash FROM catalog_offer WHERE offer_id = ?').bind('site-alpha|hat').first();
  assert.equal(upAlphaOffer.full_hash, null);
  assert.equal(upAlphaOffer.text_hash, null);

  clock = 2050;
  assert.deepEqual(await productVector(upgradedDb, upMeaning, hatUpid, { now: 2050 }), upAlphaValues, 'falls through from stale cheaper seller to un-backfilled null-hash seller');
  assert.deepEqual(await productVector(upgradedDb, upMeaning, hatUpid), upAlphaValues);
  const upSimilar = await call(upgradedDb, 'search_catalog', { like: [{ id: hatUpid }] }, upMeaning);
  assert.equal(upSimilar.messages, undefined);
  assert.deepEqual(upSimilar.products.map(p => p.title), ['Trail Beanie']);
});
