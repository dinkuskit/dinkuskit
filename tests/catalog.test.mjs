import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import { readFile } from 'node:fs/promises';
import { parseAgentCatalogFeed, FEED_SCHEMA } from '../catalog/src/feed.ts';
import { universalProductId } from '../catalog/src/ids.ts';
import { listListedStores } from '../catalog/src/listing.ts';
import { handleRpc } from '../catalog/src/mcp.ts';
import { VECTOR_DIMENSIONS, fuseRanks, nearestProducts, workersAiEmbedder } from '../catalog/src/meaning.ts';
import { matchExpression, searchCatalog } from '../catalog/src/search.ts';
import { recheckStores, refreshCatalog } from '../catalog/src/sync.ts';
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
  for (const file of ['0001_catalog.sql', '0002_meaning_and_categories.sql', '0003_store_category.sql']) sqlite.exec(await readFile(new URL(`../catalog/migrations/${file}`, import.meta.url), 'utf8'));
  return d1(sqlite);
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
    async query(vector, { topK }) {
      const matches = [...held.values()].map(row => ({ id: row.id, score: cosine(vector, row.values), metadata: row.metadata }))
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
