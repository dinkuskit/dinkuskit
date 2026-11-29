import { FEED_PATH, parseAgentCatalogFeed, type ParsedFeed } from './feed.ts';
import { offerId, universalProductId, variantId } from './ids.ts';
import { forgetStore, indexStore, type Meaning } from './meaning.ts';

/**
 * Keeps the catalog in step with each listed store (GrillTrack
 * agent-catalog-freshness-20261113): every listed store's feed is re-read on a
 * short timer, and a store whose feed has not been read and found valid within
 * FRESH_SECONDS leaves the catalog, so a price or availability here is never more
 * than 10 minutes old, whether a store went quiet or the timer itself stopped.
 */
export const REFRESH_SECONDS = 300, FRESH_SECONDS = 600;
const FEED_TIMEOUT_MS = 10_000, FEED_MAX_BYTES = 8 * 1024 * 1024;
/** Full product detail re-reads a store's feed unless it was read this recently; this many stores at a time, each given this long. */
export const LIVE_SECONDS = 30;
const LIVE_STORES = 8, LIVE_TIMEOUT_MS = 3000;

export type ListedStore = { siteId: string; siteOrigin: string };
export type StoreSnapshot = { feed_hash: string | null; validated_at: number | null };
export type StoredVariant = {
  id: string; storeItemId: string; title: string; options: { name: string; label: string }[]; priceMinor: number; sellable: boolean;
};

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The store row as the in-flight read saw it, before the fetch replied. */
async function readSnapshot(db: D1Database, siteId: string): Promise<StoreSnapshot | null> {
  const row = await db.prepare('SELECT feed_hash, validated_at FROM catalog_store WHERE site_id = ?')
    .bind(siteId).first<StoreSnapshot>();
  return row ?? null;
}

/**
 * Writes one store's feed over what the catalog held for that store.
 * When `baseline` is given (the row as the in-flight read saw it before the
 * fetch replied), the whole snapshot wins only if no refresh that started
 * at or after this one was accepted meanwhile. `validated_at` records the
 * start (`now`) of the refresh last accepted, so the store row moves when
 * the row still equals `baseline` or holds an earlier-started refresh
 * (`validated_at < now`); an equal start loses to the row that moved first.
 * Every offer/text/variant write rides on that row holding the new
 * `feedHash`/`now` inside the same batch. A stale completion therefore
 * touches nothing and returns -1 so the caller can leave the newer snapshot
 * (and `validated_at`) untouched.
 */
export async function storeFeed(
  db: D1Database, store: ListedStore, feed: ParsedFeed, feedHash: string, now: number,
  baseline?: StoreSnapshot | null,
): Promise<number> {
  const guarded = baseline !== undefined;
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  const guardedExists = `EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ?)`;
  // Build the store-row statement, with the baseline gate when guarded.
  const upsert = guarded
    ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL
      WHERE (catalog_store.feed_hash IS ? AND catalog_store.validated_at IS ?) OR catalog_store.validated_at < ?`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now, baselineHash, baselineValidated, now)
    : db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now);
  const deleteText = guarded
    ? db.prepare(`DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)
        AND ${guardedExists}`).bind(store.siteId, store.siteId, feedHash, now)
    : db.prepare('DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(store.siteId);
  const deleteVariant = guarded
    ? db.prepare(`DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)
        AND ${guardedExists}`).bind(store.siteId, store.siteId, feedHash, now)
    : db.prepare('DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(store.siteId);
  const deleteOffer = guarded
    ? db.prepare(`DELETE FROM catalog_offer WHERE site_id = ? AND ${guardedExists}`).bind(store.siteId, store.siteId, feedHash, now)
    : db.prepare('DELETE FROM catalog_offer WHERE site_id = ?').bind(store.siteId);
  const statements: D1PreparedStatement[] = [upsert, deleteText, deleteVariant, deleteOffer];
  for (const offer of feed.offers) {
    const id = offerId(store.siteId, offer.storeProductId);
    const { upid, basis } = await universalProductId({ ...offer, siteId: store.siteId });
    const variants: StoredVariant[] = [];
    for (const variant of offer.variants) variants.push({ ...variant, id: await variantId(store.siteId, variant.storeItemId) });
    const prices = variants.map(variant => variant.priceMinor);
    const guardValues: [string, string, number] = [store.siteId, feedHash, now];
    if (guarded) {
      statements.push(
        db.prepare(`INSERT INTO catalog_offer (offer_id, upid, upid_basis, site_id, store_product_id, title, description, url, brand, gtin, mpn,
          images, options, variants, highlights, price_min, price_max, currency, sellable, updated_at, category_id, category_name)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE ${guardedExists}`)
          .bind(id, upid, basis, store.siteId, offer.storeProductId, offer.title, offer.description, offer.url, offer.brand, offer.gtin, offer.mpn,
            JSON.stringify(offer.images), JSON.stringify(offer.options), JSON.stringify(variants), JSON.stringify(offer.highlights),
            Math.min(...prices), Math.max(...prices), offer.currency, variants.some(variant => variant.sellable) ? 1 : 0, now,
            offer.category?.id ?? null, offer.category?.name ?? null, ...guardValues),
        db.prepare(`INSERT INTO catalog_text (offer_id, title, brand, body) SELECT ?, ?, ?, ? WHERE ${guardedExists}`)
          .bind(id, offer.title, offer.brand ?? '', [offer.description, ...offer.highlights, ...offer.options.flatMap(option => option.values)].join(' '), ...guardValues),
        ...variants.map(variant => db.prepare(`INSERT OR REPLACE INTO catalog_variant (variant_id, offer_id) SELECT ?, ? WHERE ${guardedExists}`)
          .bind(variant.id, id, ...guardValues)),
      );
    } else {
      statements.push(
        db.prepare(`INSERT INTO catalog_offer (offer_id, upid, upid_basis, site_id, store_product_id, title, description, url, brand, gtin, mpn,
          images, options, variants, highlights, price_min, price_max, currency, sellable, updated_at, category_id, category_name)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .bind(id, upid, basis, store.siteId, offer.storeProductId, offer.title, offer.description, offer.url, offer.brand, offer.gtin, offer.mpn,
            JSON.stringify(offer.images), JSON.stringify(offer.options), JSON.stringify(variants), JSON.stringify(offer.highlights),
            Math.min(...prices), Math.max(...prices), offer.currency, variants.some(variant => variant.sellable) ? 1 : 0, now,
            offer.category?.id ?? null, offer.category?.name ?? null),
        db.prepare('INSERT INTO catalog_text (offer_id, title, brand, body) VALUES (?, ?, ?, ?)')
          .bind(id, offer.title, offer.brand ?? '', [offer.description, ...offer.highlights, ...offer.options.flatMap(option => option.values)].join(' ')),
        ...variants.map(variant => db.prepare('INSERT OR REPLACE INTO catalog_variant (variant_id, offer_id) VALUES (?, ?)').bind(variant.id, id)),
      );
    }
  }
  await db.batch(statements);
  if (!guarded) return feed.offers.length;
  // The batch is atomic: the offers moved only if the store row now holds this
  // snapshot. A stale completion left the newer row in place.
  const after = await readSnapshot(db, store.siteId);
  if (!after) return -1;
  if (after.feed_hash === feedHash && after.validated_at === now) return feed.offers.length;
  return -1;
}

/** A store that is no longer listed leaves the catalog at once. */
export async function removeStore(db: D1Database, siteId: string): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_offer WHERE site_id = ?').bind(siteId),
    db.prepare('DELETE FROM catalog_store WHERE site_id = ?').bind(siteId),
  ]);
}

export type RefreshResult = { siteId: string; outcome: 'updated' | 'unchanged' | 'failed'; products?: number; error?: string };

/**
 * Stores whose feed has not been read and found valid within FRESH_SECONDS leave the
 * catalog. Run before every answer, so nothing older is ever shown; the store returns
 * with its next good read.
 */
export async function expireStale(db: D1Database, now: number, meaning?: Meaning): Promise<string[]> {
  const stale = await db.prepare('SELECT site_id FROM catalog_store WHERE validated_at IS NULL OR validated_at < ?')
    .bind(now - FRESH_SECONDS).all<{ site_id: string }>();
  const gone = (stale.results ?? []).map(row => row.site_id);
  for (const siteId of gone) {
    await removeStore(db, siteId);
    if (meaning) await forgetStore(db, meaning, siteId).catch(() => undefined);
  }
  return gone;
}

/**
 * Reads one store's feed. A store that cannot be read keeps its last good products, for
 * at most FRESH_SECONDS since its last good read, and records why.
 * The row is read before the fetch and every write is gated on that row and
 * on this refresh's start (`now`, which `validated_at` records for the
 * refresh last accepted), so an older in-flight response never overwrites a
 * newer accepted snapshot or moves `validated_at` backward, while a
 * later-started response still lands after an earlier-started one finished.
 */
export async function refreshStore(db: D1Database, store: ListedStore, fetcher: typeof fetch, now: number, timeoutMs = FEED_TIMEOUT_MS): Promise<RefreshResult> {
  const baseline = await readSnapshot(db, store.siteId);
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  const fail = async (error: string): Promise<RefreshResult> => {
    await db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, read_at, last_error) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(site_id) DO UPDATE SET read_at = excluded.read_at, last_error = excluded.last_error
      WHERE (catalog_store.feed_hash IS ? AND catalog_store.validated_at IS ?) OR catalog_store.validated_at < ?`)
      .bind(store.siteId, store.siteOrigin, new URL(store.siteOrigin).hostname, now, error, baselineHash, baselineValidated, now).run();
    return { siteId: store.siteId, outcome: 'failed', error };
  };
  let text: string;
  try {
    const response = await fetcher(`${store.siteOrigin}${FEED_PATH}`, {
      headers: { accept: 'application/json', 'user-agent': 'DinkusKitCatalog/1.0 (+https://catalog.dinkuskit.com)' },
      // A feed that moved is not followed: the answer is then not `ok` and the read fails. (Workers has no redirect: 'error'.)
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return fail(`feed_status_${response.status}`);
    text = await response.text();
  } catch {
    return fail('feed_unreachable');
  }
  if (text.length > FEED_MAX_BYTES) return fail('feed_too_large');
  const feedHash = await sha256(text);
  const known = await db.prepare('SELECT feed_hash FROM catalog_store WHERE site_id = ? AND site_origin = ?')
    .bind(store.siteId, store.siteOrigin).first<{ feed_hash: string | null }>();
  if (known?.feed_hash === feedHash) {
    // Advance only while the row still holds this feed and no later-started
    // refresh has been accepted; an earlier-started completion may move first.
    await db.prepare('UPDATE catalog_store SET read_at = ?, validated_at = ?, last_error = NULL WHERE site_id = ? AND feed_hash = ? AND validated_at <= ?')
      .bind(now, now, store.siteId, feedHash, now).run();
    return { siteId: store.siteId, outcome: 'unchanged' };
  }
  let body: unknown;
  try { body = JSON.parse(text); } catch { return fail('feed_not_json'); }
  const feed = parseAgentCatalogFeed(body, store.siteOrigin);
  if ('error' in feed) return fail(feed.error);
  const products = await storeFeed(db, store, feed, feedHash, now, baseline);
  if (products === -1) return { siteId: store.siteId, outcome: 'unchanged' };
  return { siteId: store.siteId, outcome: 'updated', products };
}

/** One pass over every listed store; stores that left the list are removed. With `meaning`, search vectors and categories follow. */
export async function refreshCatalog(db: D1Database, listed: ListedStore[], fetcher: typeof fetch, now: number, meaning?: Meaning): Promise<RefreshResult[]> {
  const held = await db.prepare('SELECT site_id FROM catalog_store').all<{ site_id: string }>();
  const keep = new Set(listed.map(store => store.siteId));
  for (const row of held.results ?? []) {
    if (keep.has(row.site_id)) continue;
    await removeStore(db, row.site_id);
    if (meaning) await forgetStore(db, meaning, row.site_id).catch(() => undefined);
  }
  const results: RefreshResult[] = [];
  for (const store of listed) {
    const result = await refreshStore(db, store, fetcher, now);
    // A product that could not get its vector this time is tried again on the next pass; word search already has it.
    if (meaning && result.outcome !== 'failed') await indexStore(db, meaning, store.siteId, fetcher).catch(() => undefined);
    results.push(result);
  }
  await expireStale(db, now, meaning);
  return results;
}

/**
 * The check behind full product detail: each store selling the product is looked up
 * again in the list of listed stores and its feed read again, unless it was read within
 * LIVE_SECONDS. A store that is no longer listed leaves at once; one that cannot be read
 * keeps its last good products until they expire. The list itself must be current: the
 * caller fails, and full detail is refused, when it cannot be read.
 */
export async function recheckStores(db: D1Database, listed: ListedStore[], siteIds: string[], fetcher: typeof fetch, now: number): Promise<void> {
  const wanted = [...new Set(siteIds)];
  if (!wanted.length) return;
  const stores = new Map(listed.map(store => [store.siteId, store]));
  // Every selling store is checked against the list; none is skipped, however many sell the product.
  const still: ListedStore[] = [];
  for (const siteId of wanted) {
    const store = stores.get(siteId);
    if (store) still.push(store); else await removeStore(db, siteId);
  }
  const held = await db.prepare('SELECT site_id, validated_at FROM catalog_store').all<{ site_id: string; validated_at: number | null }>();
  const readAt = new Map((held.results ?? []).map(row => [row.site_id, row.validated_at ?? 0]));
  const due = still.filter(store => (readAt.get(store.siteId) ?? 0) <= now - LIVE_SECONDS);
  // Feeds are read a few at a time; that paces the reads and leaves no store out.
  for (let start = 0; start < due.length; start += LIVE_STORES) {
    await Promise.all(due.slice(start, start + LIVE_STORES).map(store => refreshStore(db, store, fetcher, now, LIVE_TIMEOUT_MS)));
  }
}
