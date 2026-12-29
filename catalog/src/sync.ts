import { FEED_PATH, parseAgentCatalogFeed, type ParsedFeed } from './feed.ts';
import { offerId, universalProductId, variantId } from './ids.ts';
import {
  computeOfferHashes,
  drainTombstones,
  forgetStore,
  indexCatalogBudgeted,
  indexStore,
  TOMBSTONE_RECONCILE_WINDOW_S,
  type BudgetedIndexOptions,
  type IndexStopReason,
  type Meaning,
  type OfferHashes,
  type StoreIndexFailure,
} from './meaning.ts';
import { FRESH_SECONDS, probeCatalogSchema, REFRESH_SECONDS, type CatalogSchema } from './schema.ts';

/**
 * Keeps the catalog in step with each listed store: every listed store's feed is
 * re-read on a short timer, and a store whose feed has not been read and found valid
 * within FRESH_SECONDS leaves the catalog, so a price or availability here is never
 * more than 10 minutes old, whether a store went quiet or the timer itself stopped.
 */
export { FRESH_SECONDS, REFRESH_SECONDS };
export const FEED_TIMEOUT_MS = 10_000, FEED_MAX_BYTES = 8 * 1024 * 1024;
/** Full product detail re-reads a store's feed unless it was read this recently; this many stores at a time, each given this long. */
export const LIVE_SECONDS = 30;
const LIVE_STORES = 8, LIVE_TIMEOUT_MS = 3000;

export const DEFAULT_FEED_CONCURRENCY = 4;
export const DEFAULT_RETAINED_BYTES_CAP = 24 * 1024 * 1024;
export const DEFAULT_PHASE1_ADMISSION_CUTOFF_MS = 165_000;
export const DEFAULT_PHASE1_DRAIN_DEADLINE_MS = 180_000;
export const DEFAULT_PHASE2_INDEX_BUDGET_MS = 90_000;
export const DEFAULT_TOTAL_CRON_CUTOFF_MS = 210_000;
export const DEFAULT_RECOVERY_PROBE_RESERVE = 2;
const WARN_STALE_AGE_SECONDS = 480;

export type ListedStore = { siteId: string; siteOrigin: string };
export type StoreSnapshot = {
  feed_hash: string | null; validated_at: number | null;
  /** Start token of the refresh last accepted; 0 or null on rows stored before migration 0004. */
  accepted_seq?: number | null;
  /** On a snapshot taken when a refresh begins, that refresh's own strictly increasing start token. */
  refresh_seq?: number | null;
  /** Row-lifetime identity taken when the refresh began; a refresh from an older lifetime never commits. */
  row_generation?: number | null;
};
type SeqRow = { refresh_seq: number; accepted_seq: number; generation: number; failure_count?: number; backoff_until?: number; last_probe_at?: number };

export type StoredVariant = {
  id: string; storeItemId: string; title: string; options: { name: string; label: string }[]; priceMinor: number; sellable: boolean;
};

/** Backoff seconds between feed retries for consecutive failures (tier 1 probes on the next 5-minute tick). */
export function feedBackoffSeconds(failureCount: number): number {
  if (failureCount <= 0) return 0;
  if (failureCount === 1) return 240;
  return Math.min(3600, 300 * 2 ** (failureCount - 2));
}

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

type CappedFeedRead = { text: string; bytes: number } | { tooLarge: true };

async function readFeedTextCapped(response: Response, maxBytes: number): Promise<CappedFeedRead> {
  if (maxBytes <= 0) {
    await response.body?.cancel().catch(() => undefined);
    return { tooLarge: true };
  }
  const contentLengthHeader = response.headers?.get('content-length');
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim()) && Number(contentLengthHeader.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return { tooLarge: true };
  }
  if (!response.body) {
    if (typeof response.arrayBuffer === 'function') {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) return { tooLarge: true };
      return { text: new TextDecoder('utf-8').decode(bytes), bytes: bytes.byteLength };
    }
    const text = await response.text();
    const bytes = new TextEncoder().encode(text).byteLength;
    if (bytes > maxBytes) return { tooLarge: true };
    return { text, bytes };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const parts: string[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return { tooLarge: true };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
  } finally {
    reader.releaseLock();
  }
  parts.push(decoder.decode());
  return { text: parts.join(''), bytes: total };
}

async function readSeq(db: D1Database, siteId: string, hasIndexing: boolean): Promise<SeqRow | null> {
  const cols = hasIndexing
    ? 'refresh_seq, accepted_seq, generation, COALESCE(failure_count, 0) AS failure_count, COALESCE(backoff_until, 0) AS backoff_until, COALESCE(last_probe_at, 0) AS last_probe_at'
    : 'refresh_seq, accepted_seq, generation';
  const row = await db.prepare(`SELECT ${cols} FROM catalog_store_seq WHERE site_id = ?`).bind(siteId).first<SeqRow>();
  return row ?? null;
}

/** The store row as the in-flight read saw it, before the fetch replied. On a pre-0004 database the read names only pre-0004 columns. */
async function readSnapshot(db: D1Database, siteId: string, ordered?: boolean): Promise<StoreSnapshot | null> {
  const hasOrder = ordered ?? (await probeCatalogSchema(db)).hasRefreshOrder;
  if (!hasOrder) {
    const row = await db.prepare('SELECT feed_hash, validated_at FROM catalog_store WHERE site_id = ?')
      .bind(siteId).first<{ feed_hash: string | null; validated_at: number | null }>();
    return row ? { feed_hash: row.feed_hash, validated_at: row.validated_at, accepted_seq: null, refresh_seq: null } : null;
  }
  const row = await db.prepare('SELECT feed_hash, validated_at, COALESCE(accepted_seq, 0) AS accepted_seq, COALESCE(refresh_seq, 0) AS refresh_seq FROM catalog_store WHERE site_id = ?')
    .bind(siteId).first<StoreSnapshot>();
  return row ?? null;
}

/**
 * Claims this refresh's start token and reads the baseline row.
 */
async function claimRefreshStart(
  db: D1Database,
  store: ListedStore,
  schema?: CatalogSchema,
): Promise<(StoreSnapshot & { refresh_seq: number; row_generation: number }) | null> {
  const resolved = schema ?? await probeCatalogSchema(db);
  if (resolved.hasRefreshOrder) {
    const seq = await db.prepare(`INSERT INTO catalog_store_seq (site_id, refresh_seq, accepted_seq, generation) VALUES (?, 1, 0, 0)
      ON CONFLICT(site_id) DO UPDATE SET refresh_seq = COALESCE(catalog_store_seq.refresh_seq, 0) + 1
      RETURNING refresh_seq, accepted_seq, generation`)
      .bind(store.siteId).first<SeqRow>();
    if (!seq) return null;
    const row = await readSnapshot(db, store.siteId, true);
    return {
      feed_hash: row?.feed_hash ?? null,
      validated_at: row?.validated_at ?? null,
      accepted_seq: row?.accepted_seq ?? 0,
      refresh_seq: seq.refresh_seq,
      row_generation: seq.generation,
    };
  }
  const row = await readSnapshot(db, store.siteId, false);
  return {
    feed_hash: row?.feed_hash ?? null,
    validated_at: row?.validated_at ?? null,
    accepted_seq: null,
    refresh_seq: 0,
    row_generation: 0,
  };
}

export type StoreFeedOptions = {
  schema?: CatalogSchema;
  precomputedHashes?: OfferHashes[];
  onBatchMetrics?: (ms: number, error: boolean) => void;
};

/**
 * Writes one store's feed over what the catalog held for that store.
 * On 0005+ schemas it also persists per-offer `full_hash` / `text_hash`,
 * tombstones removed offers' active & staged vector IDs atomically before
 * deleting `catalog_vector` rows, preserves `index_cursor` across replacements,
 * and marks the store dirty only when unindexed work exists.
 */
export async function storeFeed(
  db: D1Database,
  store: ListedStore,
  feed: ParsedFeed,
  feedHash: string,
  now: number,
  baseline?: StoreSnapshot | null,
  options: StoreFeedOptions = {},
): Promise<number> {
  const guarded = baseline !== undefined;
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  let startSeq: number | null = guarded && typeof baseline?.refresh_seq === 'number' && baseline.refresh_seq > 0 ? baseline.refresh_seq : null;
  const startGeneration: number | null = guarded && typeof baseline?.row_generation === 'number' ? baseline.row_generation : null;

  const resolvedSchema = options.schema ?? await probeCatalogSchema(db);
  const seqPresent = resolvedSchema.hasRefreshOrder;
  const indexingPresent = resolvedSchema.hasIndexing;

  if (startSeq !== null && !seqPresent) startSeq = null;
  const useGen = startSeq !== null && startGeneration !== null && seqPresent;
  if (useGen) {
    const seq = await readSeq(db, store.siteId, indexingPresent);
    if (!seq || seq.generation !== startGeneration) return -1;
  }

  const guardedExists = useGen && startGeneration !== null
    ? `EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)
        AND EXISTS (SELECT 1 FROM catalog_store_seq WHERE site_id = ? AND generation = ?)`
    : startSeq !== null
      ? `EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)`
      : `EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ?)`;
  const guardValues: (string | number)[] = useGen && startGeneration !== null
    ? [store.siteId, feedHash, now, startSeq as number, store.siteId, startGeneration]
    : startSeq !== null ? [store.siteId, feedHash, now, startSeq] : [store.siteId, feedHash, now];

  let offerHashes: OfferHashes[] = [];
  let markDirty = false;
  const existingOfferPending = new Map<string, number | null>();
  const existingVectors = new Map<string, { content_hash: string; attempted_full_hash: string | null; staged_vector_id: string | null }>();
  const newOfferIds: string[] = [];

  if (indexingPresent) {
    offerHashes = options.precomputedHashes ?? await Promise.all(feed.offers.map(offer => computeOfferHashes(offer)));
    const existingOffers = await db.prepare('SELECT offer_id, pending_since FROM catalog_offer WHERE site_id = ?')
      .bind(store.siteId).all<{ offer_id: string; pending_since: number | null }>();
    for (const row of existingOffers.results ?? []) existingOfferPending.set(row.offer_id, row.pending_since);

    const existingVecs = await db.prepare(
      `SELECT offer_id, content_hash, attempted_full_hash, staged_vector_id
       FROM catalog_vector WHERE site_id = ? OR offer_id LIKE ? ESCAPE '\\'`,
    ).bind(store.siteId, `${store.siteId.replace(/[\\%_]/g, '\\$&')}|%`)
      .all<{ offer_id: string; content_hash: string; attempted_full_hash: string | null; staged_vector_id: string | null }>();
    for (const row of existingVecs.results ?? []) existingVectors.set(row.offer_id, row);

    for (let idx = 0; idx < feed.offers.length; idx += 1) {
      const offer = feed.offers[idx]!;
      const hashes = offerHashes[idx]!;
      const id = offerId(store.siteId, offer.storeProductId);
      newOfferIds.push(id);
      const vec = existingVectors.get(id);
      const needsImmediate = !vec || !vec.content_hash
        || (vec.content_hash !== hashes.fullHash && vec.content_hash !== hashes.textHash)
        || vec.attempted_full_hash !== hashes.fullHash;
      if (needsImmediate || vec?.staged_vector_id) markDirty = true;
    }
  }

  const upsert = useGen && startGeneration !== null
    ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error, refresh_seq, accepted_seq${indexingPresent ? ', index_dirty' : ''})
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?${indexingPresent ? ', ?' : ''}
      WHERE EXISTS (SELECT 1 FROM catalog_store_seq WHERE site_id = ? AND generation = ? AND COALESCE(accepted_seq, 0) < ?)
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL,
        refresh_seq = MAX(COALESCE(catalog_store.refresh_seq, 0), excluded.refresh_seq),
        accepted_seq = excluded.accepted_seq${indexingPresent ? ', index_dirty = excluded.index_dirty' : ''}
      WHERE COALESCE(catalog_store.accepted_seq, 0) < ? AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), ?) = ?`)
        .bind(
          store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now,
          startSeq, startSeq, ...(indexingPresent ? [markDirty ? 1 : 0] : []),
          store.siteId, startGeneration, startSeq, startSeq, store.siteId, startGeneration, startGeneration,
        )
    : startSeq !== null
      ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error, refresh_seq, accepted_seq${indexingPresent ? ', index_dirty' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?${indexingPresent ? ', ?' : ''})
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL,
        accepted_seq = excluded.accepted_seq${indexingPresent ? ', index_dirty = excluded.index_dirty' : ''}
      WHERE COALESCE(catalog_store.accepted_seq, 0) < ?`)
        .bind(
          store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now,
          startSeq, startSeq, ...(indexingPresent ? [markDirty ? 1 : 0] : []), startSeq,
        )
    : guarded
    ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error${indexingPresent ? ', index_dirty' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL${indexingPresent ? ', ?' : ''})
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL${indexingPresent ? ', index_dirty = excluded.index_dirty' : ''}
      WHERE (catalog_store.feed_hash IS ? AND catalog_store.validated_at IS ?) OR catalog_store.validated_at < ?`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now, ...(indexingPresent ? [markDirty ? 1 : 0] : []), baselineHash, baselineValidated, now)
    : db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error${indexingPresent ? ', index_dirty' : ''})
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL${indexingPresent ? ', ?' : ''})
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL${indexingPresent ? ', index_dirty = excluded.index_dirty' : ''}`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now, ...(indexingPresent ? [markDirty ? 1 : 0] : []));

  const deleteText = guarded
    ? db.prepare(`DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)
        AND ${guardedExists}`).bind(store.siteId, ...guardValues)
    : db.prepare('DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(store.siteId);
  const deleteVariant = guarded
    ? db.prepare(`DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)
        AND ${guardedExists}`).bind(store.siteId, ...guardValues)
    : db.prepare('DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(store.siteId);
  const deleteOffer = guarded
    ? db.prepare(`DELETE FROM catalog_offer WHERE site_id = ? AND ${guardedExists}`).bind(store.siteId, ...guardValues)
    : db.prepare('DELETE FROM catalog_offer WHERE site_id = ?').bind(store.siteId);

  const statements: D1PreparedStatement[] = [upsert];
  if (seqPresent && startSeq !== null) {
    const resetBackoffSql = indexingPresent ? ', failure_count = 0, backoff_until = 0, last_probe_at = 0' : '';
    statements.push(useGen && startGeneration !== null
      ? db.prepare(`UPDATE catalog_store_seq SET accepted_seq = ?${resetBackoffSql}
          WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND generation = ?
            AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)`)
        .bind(startSeq, store.siteId, startSeq, startGeneration, store.siteId, feedHash, now, startSeq)
      : db.prepare(`UPDATE catalog_store_seq SET accepted_seq = ?${resetBackoffSql}
          WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ?
            AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)`)
        .bind(startSeq, store.siteId, startSeq, store.siteId, feedHash, now, startSeq));
  }

  // Atomically tombstone vectors of offers removed from this feed before deleting catalog_vector rows.
  if (indexingPresent) {
    const keepJson = JSON.stringify(newOfferIds);
    const likePattern = `${store.siteId.replace(/[\\%_]/g, '\\$&')}|%`;
    const guardClause = guarded ? `AND ${guardedExists}` : '';
    const guardArgs = guarded ? guardValues : [];
    statements.push(
      db.prepare(
        `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
         SELECT vector_id, ?, 'offer_removed', ?, ?, ?
         FROM catalog_vector
         WHERE (site_id = ? OR offer_id LIKE ? ESCAPE '\\')
           AND vector_id NOT LIKE 'pending:%'
           AND offer_id NOT IN (SELECT value FROM json_each(?)) ${guardClause}
         ON CONFLICT(vector_id) DO UPDATE SET
           reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
           first_deleted_at = NULL`,
      ).bind(store.siteId, now, now, now, store.siteId, likePattern, keepJson, ...guardArgs),
      db.prepare(
        `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
         SELECT staged_vector_id, ?, 'offer_removed_staged', ?, ?, ?
         FROM catalog_vector
         WHERE (site_id = ? OR offer_id LIKE ? ESCAPE '\\')
           AND staged_vector_id IS NOT NULL
           AND offer_id NOT IN (SELECT value FROM json_each(?)) ${guardClause}
         ON CONFLICT(vector_id) DO UPDATE SET
           reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
           first_deleted_at = NULL`,
      ).bind(store.siteId, now, now, now + TOMBSTONE_RECONCILE_WINDOW_S, store.siteId, likePattern, keepJson, ...guardArgs),
      db.prepare(
        `DELETE FROM catalog_vector
         WHERE (site_id = ? OR offer_id LIKE ? ESCAPE '\\')
           AND offer_id NOT IN (SELECT value FROM json_each(?)) ${guardClause}`,
      ).bind(store.siteId, likePattern, keepJson, ...guardArgs),
    );
  }

  statements.push(deleteText, deleteVariant, deleteOffer);

  for (let idx = 0; idx < feed.offers.length; idx += 1) {
    const offer = feed.offers[idx]!;
    const id = offerId(store.siteId, offer.storeProductId);
    const { upid, basis } = await universalProductId({ ...offer, siteId: store.siteId });
    const variants: StoredVariant[] = [];
    for (const variant of offer.variants) variants.push({ ...variant, id: await variantId(store.siteId, variant.storeItemId) });
    const prices = variants.map(variant => variant.priceMinor);
    const hashes = indexingPresent ? offerHashes[idx]! : null;
    const vec = indexingPresent ? existingVectors.get(id) : undefined;
    const needsImmediate = indexingPresent && hashes
      ? (!vec || !vec.content_hash || (vec.content_hash !== hashes.fullHash && vec.content_hash !== hashes.textHash) || vec.attempted_full_hash !== hashes.fullHash)
      : false;
    const pendingSince = needsImmediate ? (existingOfferPending.get(id) ?? now) : null;

    if (guarded) {
      statements.push(
        db.prepare(`INSERT INTO catalog_offer (offer_id, upid, upid_basis, site_id, store_product_id, title, description, url, brand, gtin, mpn,
          images, options, variants, highlights, price_min, price_max, currency, sellable, updated_at, category_id, category_name${indexingPresent ? ', full_hash, text_hash, pending_since' : ''})
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${indexingPresent ? ', ?, ?, ?' : ''} WHERE ${guardedExists}`)
          .bind(
            id, upid, basis, store.siteId, offer.storeProductId, offer.title, offer.description, offer.url, offer.brand, offer.gtin, offer.mpn,
            JSON.stringify(offer.images), JSON.stringify(offer.options), JSON.stringify(variants), JSON.stringify(offer.highlights),
            Math.min(...prices), Math.max(...prices), offer.currency, variants.some(variant => variant.sellable) ? 1 : 0, now,
            offer.category?.id ?? null, offer.category?.name ?? null,
            ...(indexingPresent && hashes ? [hashes.fullHash, hashes.textHash, pendingSince] : []),
            ...guardValues,
          ),
        db.prepare(`INSERT INTO catalog_text (offer_id, title, brand, body) SELECT ?, ?, ?, ? WHERE ${guardedExists}`)
          .bind(id, offer.title, offer.brand ?? '', [offer.description, ...offer.highlights, ...offer.options.flatMap(option => option.values)].join(' '), ...guardValues),
        ...variants.map(variant => db.prepare(`INSERT OR REPLACE INTO catalog_variant (variant_id, offer_id) SELECT ?, ? WHERE ${guardedExists}`)
          .bind(variant.id, id, ...guardValues)),
      );
    } else {
      statements.push(
        db.prepare(`INSERT INTO catalog_offer (offer_id, upid, upid_basis, site_id, store_product_id, title, description, url, brand, gtin, mpn,
          images, options, variants, highlights, price_min, price_max, currency, sellable, updated_at, category_id, category_name${indexingPresent ? ', full_hash, text_hash, pending_since' : ''})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?${indexingPresent ? ', ?, ?, ?' : ''})`)
          .bind(
            id, upid, basis, store.siteId, offer.storeProductId, offer.title, offer.description, offer.url, offer.brand, offer.gtin, offer.mpn,
            JSON.stringify(offer.images), JSON.stringify(offer.options), JSON.stringify(variants), JSON.stringify(offer.highlights),
            Math.min(...prices), Math.max(...prices), offer.currency, variants.some(variant => variant.sellable) ? 1 : 0, now,
            offer.category?.id ?? null, offer.category?.name ?? null,
            ...(indexingPresent && hashes ? [hashes.fullHash, hashes.textHash, pendingSince] : []),
          ),
        db.prepare('INSERT INTO catalog_text (offer_id, title, brand, body) VALUES (?, ?, ?, ?)')
          .bind(id, offer.title, offer.brand ?? '', [offer.description, ...offer.highlights, ...offer.options.flatMap(option => option.values)].join(' ')),
        ...variants.map(variant => db.prepare('INSERT OR REPLACE INTO catalog_variant (variant_id, offer_id) VALUES (?, ?)').bind(variant.id, id)),
      );
    }
  }

  const batchStart = Date.now();
  try {
    await db.batch(statements);
    options.onBatchMetrics?.(Date.now() - batchStart, false);
  } catch (error) {
    options.onBatchMetrics?.(Date.now() - batchStart, true);
    throw error;
  }

  if (!guarded) return feed.offers.length;
  const after = await readSnapshot(db, store.siteId, seqPresent);
  if (!after) return -1;
  if (after.feed_hash === feedHash && after.validated_at === now && (startSeq === null || (after.accepted_seq ?? 0) === startSeq)) return feed.offers.length;
  return -1;
}

/**
 * A store that is no longer listed or expired leaves the catalog at once.
 * On 0005+ schemas, active and staged vector IDs are atomically tombstoned before
 * deleting `catalog_vector` rows (zero remote Vectorize calls on MCP or feed paths).
 */
export async function removeStore(
  db: D1Database,
  siteId: string,
  schema?: CatalogSchema,
  now = Math.floor(Date.now() / 1000),
): Promise<void> {
  const resolved = schema ?? await probeCatalogSchema(db);
  const statements: D1PreparedStatement[] = [];
  if (resolved.hasIndexing) {
    const likePattern = `${siteId.replace(/[\\%_]/g, '\\$&')}|%`;
    statements.push(
      db.prepare(
        `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
         SELECT vector_id, ?, 'store_removed', ?, ?, ?
         FROM catalog_vector
         WHERE (site_id = ? OR offer_id LIKE ? ESCAPE '\\') AND vector_id NOT LIKE 'pending:%'
         ON CONFLICT(vector_id) DO UPDATE SET
           reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
           first_deleted_at = NULL`,
      ).bind(siteId, now, now, now, siteId, likePattern),
      db.prepare(
        `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
         SELECT staged_vector_id, ?, 'store_removed_staged', ?, ?, ?
         FROM catalog_vector
         WHERE (site_id = ? OR offer_id LIKE ? ESCAPE '\\') AND staged_vector_id IS NOT NULL
         ON CONFLICT(vector_id) DO UPDATE SET
           reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
           first_deleted_at = NULL`,
      ).bind(siteId, now, now, now + TOMBSTONE_RECONCILE_WINDOW_S, siteId, likePattern),
      db.prepare(`DELETE FROM catalog_vector WHERE site_id = ? OR offer_id LIKE ? ESCAPE '\\'`)
        .bind(siteId, likePattern),
    );
  }
  statements.push(
    db.prepare('DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_offer WHERE site_id = ?').bind(siteId),
    db.prepare('DELETE FROM catalog_store WHERE site_id = ?').bind(siteId),
  );
  if (resolved.hasRefreshOrder) {
    statements.push(db.prepare(`INSERT INTO catalog_store_seq (site_id, refresh_seq, accepted_seq, generation) VALUES (?, 0, 0, 1)
      ON CONFLICT(site_id) DO UPDATE SET generation = COALESCE(catalog_store_seq.generation, 0) + 1`).bind(siteId));
  }
  await db.batch(statements);
}

export type RefreshResult = { siteId: string; outcome: 'updated' | 'unchanged' | 'failed'; products?: number; error?: string };

/**
 * Stores whose feed has not been read and found valid within FRESH_SECONDS leave the
 * catalog. On 0005+ schemas `removeStore` tombstones vector IDs in D1 without calling
 * Vectorize on the MCP or feed path.
 */
export async function expireStale(
  db: D1Database,
  now: number,
  meaning?: Meaning,
  schema?: CatalogSchema,
): Promise<string[]> {
  const stale = await db.prepare('SELECT site_id FROM catalog_store WHERE validated_at IS NULL OR validated_at < ?')
    .bind(now - FRESH_SECONDS).all<{ site_id: string }>();
  const gone = (stale.results ?? []).map(row => row.site_id);
  if (!gone.length) return [];
  const resolved = schema ?? await probeCatalogSchema(db);
  for (const siteId of gone) {
    await removeStore(db, siteId, resolved, now);
    if (!resolved.hasIndexing && meaning) await forgetStore(db, meaning, siteId, now, resolved).catch(() => undefined);
  }
  return gone;
}

export type RefreshStoreOptions = {
  schema?: CatalogSchema;
  onBodyBytes?: (deltaBytes: number) => void;
  withWritePermit?: <T>(fn: () => Promise<T>) => Promise<T>;
  onBatchMetrics?: (ms: number, error: boolean) => void;
};

/**
 * Reads one store's feed. A store that cannot be read keeps its last good products, for
 * at most FRESH_SECONDS since its last good read, and records why.
 */
export async function refreshStore(
  db: D1Database,
  store: ListedStore,
  fetcher: typeof fetch,
  now: number,
  timeoutMs = FEED_TIMEOUT_MS,
  options: RefreshStoreOptions = {},
): Promise<RefreshResult> {
  const schema = options.schema ?? await probeCatalogSchema(db);
  const claimed = await claimRefreshStart(db, store, schema);
  const baseline: StoreSnapshot | null = claimed ?? await readSnapshot(db, store.siteId, schema.hasRefreshOrder);
  let startSeq: number | null = claimed && claimed.refresh_seq > 0 ? claimed.refresh_seq : null;
  const startGeneration: number | null = claimed && typeof claimed.row_generation === 'number' ? claimed.row_generation : null;
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  const seqPresent = schema.hasRefreshOrder;
  const indexingPresent = schema.hasIndexing;
  if (startSeq !== null && !seqPresent) startSeq = null;
  const useGen = startSeq !== null && startGeneration !== null && seqPresent;

  const fail = async (error: string): Promise<RefreshResult> => {
    const seq = useGen && startGeneration !== null ? await readSeq(db, store.siteId, indexingPresent) : null;
    if (useGen && startSeq !== null && startGeneration !== null && (!seq || seq.generation !== startGeneration || (seq.accepted_seq ?? 0) >= startSeq)) {
      return { siteId: store.siteId, outcome: 'failed', error };
    }
    if (startSeq !== null) {
      if (useGen && startGeneration !== null) {
        const statements: D1PreparedStatement[] = [
          db.prepare(`UPDATE catalog_store SET read_at = ?, last_error = ?
            WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), ?) = ?`)
            .bind(now, error, store.siteId, startSeq, store.siteId, startGeneration, startGeneration),
        ];
        if (indexingPresent) {
          const nextFailures = (seq?.failure_count ?? 0) + 1;
          const backoffUntil = now + feedBackoffSeconds(nextFailures);
          statements.push(
            db.prepare(`UPDATE catalog_store_seq
              SET failure_count = MAX(COALESCE(failure_count, 0), ?),
                  backoff_until = MAX(COALESCE(backoff_until, 0), ?),
                  last_probe_at = MAX(COALESCE(last_probe_at, 0), ?)
              WHERE site_id = ? AND generation = ?
                AND COALESCE(accepted_seq, 0) < ?
                AND COALESCE((SELECT accepted_seq FROM catalog_store WHERE site_id = ?), 0) < ?`)
              .bind(nextFailures, backoffUntil, now, store.siteId, startGeneration, startSeq, store.siteId, startSeq),
          );
        }
        await db.batch(statements);
      } else {
        await db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, read_at, last_error) VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(site_id) DO UPDATE SET read_at = excluded.read_at, last_error = excluded.last_error
          WHERE COALESCE(catalog_store.accepted_seq, 0) < ?`)
          .bind(store.siteId, store.siteOrigin, new URL(store.siteOrigin).hostname, now, error, startSeq).run();
      }
    } else {
      await db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, read_at, last_error) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(site_id) DO UPDATE SET read_at = excluded.read_at, last_error = excluded.last_error
        WHERE (catalog_store.feed_hash IS ? AND catalog_store.validated_at IS ?) OR catalog_store.validated_at < ?`)
        .bind(store.siteId, store.siteOrigin, new URL(store.siteOrigin).hostname, now, error, baselineHash, baselineValidated, now).run();
    }
    return { siteId: store.siteId, outcome: 'failed', error };
  };

  let text = '';
  let retainedBytes = 0;
  const trackBytes = (delta: number) => {
    retainedBytes += delta;
    options.onBodyBytes?.(delta);
  };
  const releaseBytes = () => {
    if (retainedBytes !== 0) {
      const delta = -retainedBytes;
      retainedBytes = 0;
      options.onBodyBytes?.(delta);
    }
  };

  try {
    let read: CappedFeedRead;
    try {
      const response = await fetcher(`${store.siteOrigin}${FEED_PATH}`, {
        headers: { accept: 'application/json', 'user-agent': 'DinkusKitCatalog/1.0 (+https://catalog.dinkuskit.com)' },
        redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return fail(`feed_status_${response.status}`);
      }
      read = await readFeedTextCapped(response, FEED_MAX_BYTES);
    } catch {
      return fail('feed_unreachable');
    }
    if ('tooLarge' in read) return fail('feed_too_large');
    text = read.text;
    trackBytes(read.bytes);

    const feedHash = await sha256(text);
    const known = await db.prepare('SELECT feed_hash FROM catalog_store WHERE site_id = ? AND site_origin = ?')
      .bind(store.siteId, store.siteOrigin).first<{ feed_hash: string | null }>();
    if (known?.feed_hash === feedHash) {
      if (useGen && startGeneration !== null) {
        const seq = await readSeq(db, store.siteId, false);
        if (!seq || seq.generation !== startGeneration) {
          return { siteId: store.siteId, outcome: 'unchanged' };
        }
      }
      if (startSeq !== null) {
        const storeUpdate = useGen && startGeneration !== null
          ? db.prepare('UPDATE catalog_store SET read_at = ?, validated_at = ?, last_error = NULL, accepted_seq = ?, refresh_seq = MAX(COALESCE(refresh_seq, 0), ?) WHERE site_id = ? AND feed_hash = ? AND validated_at <= ? AND COALESCE(accepted_seq, 0) < ? AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), ?) = ?')
            .bind(now, now, startSeq, startSeq, store.siteId, feedHash, now, startSeq, store.siteId, startGeneration, startGeneration)
          : db.prepare('UPDATE catalog_store SET read_at = ?, validated_at = ?, last_error = NULL, accepted_seq = ?, refresh_seq = MAX(COALESCE(refresh_seq, 0), ?) WHERE site_id = ? AND feed_hash = ? AND validated_at <= ? AND COALESCE(accepted_seq, 0) < ?')
            .bind(now, now, startSeq, startSeq, store.siteId, feedHash, now, startSeq);
        if (seqPresent) {
          const resetBackoffSql = indexingPresent ? ', failure_count = 0, backoff_until = 0, last_probe_at = 0' : '';
          const seqUpdate = useGen && startGeneration !== null
            ? db.prepare(`UPDATE catalog_store_seq SET accepted_seq = ?${resetBackoffSql} WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND generation = ? AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)`)
              .bind(startSeq, store.siteId, startSeq, startGeneration, store.siteId, feedHash, now, startSeq)
            : db.prepare(`UPDATE catalog_store_seq SET accepted_seq = ?${resetBackoffSql} WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)`)
              .bind(startSeq, store.siteId, startSeq, store.siteId, feedHash, now, startSeq);
          await db.batch([storeUpdate, seqUpdate]);
          const after = await readSnapshot(db, store.siteId, true);
          if (after && after.feed_hash === feedHash && after.validated_at === now && (after.accepted_seq ?? 0) === startSeq) {
            return { siteId: store.siteId, outcome: 'unchanged' };
          }
        } else {
          await storeUpdate.run();
          const after = await readSnapshot(db, store.siteId, false);
          if (after && after.feed_hash === feedHash && after.validated_at === now && (after.accepted_seq ?? 0) === startSeq) {
            return { siteId: store.siteId, outcome: 'unchanged' };
          }
        }
      } else {
        await db.prepare('UPDATE catalog_store SET read_at = ?, validated_at = ?, last_error = NULL WHERE site_id = ? AND feed_hash = ? AND validated_at <= ?')
          .bind(now, now, store.siteId, feedHash, now).run();
        const after = await readSnapshot(db, store.siteId, false);
        if (after && after.feed_hash === feedHash && after.validated_at === now) {
          return { siteId: store.siteId, outcome: 'unchanged' };
        }
      }
    }

    let body: unknown;
    try { body = JSON.parse(text); } catch { return fail('feed_not_json'); }
    // Release raw feed text right after JSON parsing so memory tracks parsed offers only.
    text = '';
    const feed = parseAgentCatalogFeed(body, store.siteOrigin);
    body = null;
    if ('error' in feed) return fail(feed.error);

    const precomputedHashes = indexingPresent ? await Promise.all(feed.offers.map(offer => computeOfferHashes(offer))) : undefined;
    const runStore = () => storeFeed(db, store, feed, feedHash, now, baseline, {
      schema,
      precomputedHashes,
      onBatchMetrics: options.onBatchMetrics,
    });
    const products = options.withWritePermit ? await options.withWritePermit(runStore) : await runStore();
    if (products === -1) return { siteId: store.siteId, outcome: 'unchanged' };
    return { siteId: store.siteId, outcome: 'updated', products };
  } finally {
    releaseBytes();
  }
}

export type CronRunSummary = {
  phase1Ms: number;
  phase2Ms: number;
  totalMs: number;
  listedCount: number;
  refreshedCount: number;
  unchangedCount: number;
  failedCount: number;
  backedOffCount: number;
  notReachedCount: number;
  maxValidationAgeSec: number | null;
  d1BatchCount: number;
  d1BatchMaxMs: number;
  d1BatchTotalMs: number;
  d1BatchErrors: number;
  offersIndexed: number;
  offersPending: number;
  oldestPendingAgeSec: number | null;
  pendingImageRetries: number;
  tombstonesDrained: number;
  oldestTombstoneAgeSec: number | null;
  evictions: { delisted: number; stale: number };
  indexStopReason: IndexStopReason | 'no_meaning' | 'error';
  indexFailedStores: StoreIndexFailure[];
  warnings: string[];
};

export type RefreshCatalogOptions = BudgetedIndexOptions & {
  schema?: CatalogSchema;
  feedConcurrency?: number;
  feedTimeoutMs?: number;
  retainedBytesCap?: number;
  admissionCutoffMs?: number;
  drainDeadlineMs?: number;
  indexBudgetMs?: number;
  totalCutoffMs?: number;
  probeReserve?: number;
  onSummary?: (summary: CronRunSummary) => void;
};

/**
 * One pass over listed stores:
 * - Phase 1 (feed sync): resolves schema once, drops delisted stores without
 *   awaiting Vectorize, schedules healthy and due recovery-probe stores within a
 *   bounded concurrency/byte pool and admission cutoff, and serializes changed-feed
 *   D1 replacement batches.
 * - Phase 2 (indexing & cleanup): drains vector tombstones and runs budgeted,
 *   resumable SQL-driven indexing in the remaining cron budget.
 */
export async function refreshCatalog(
  db: D1Database,
  listed: ListedStore[],
  fetcher: typeof fetch,
  now: number,
  meaning?: Meaning,
  options: RefreshCatalogOptions = {},
): Promise<RefreshResult[]> {
  const nowMs = options.nowMs ?? Date.now;
  const startMs = nowMs();
  const schema = options.schema ?? await probeCatalogSchema(db);
  const feedConcurrency = Math.max(1, options.feedConcurrency ?? DEFAULT_FEED_CONCURRENCY);
  const feedTimeoutMs = options.feedTimeoutMs ?? FEED_TIMEOUT_MS;
  const retainedBytesCap = Math.max(FEED_MAX_BYTES, options.retainedBytesCap ?? DEFAULT_RETAINED_BYTES_CAP);
  const admissionCutoffMs = options.admissionCutoffMs ?? DEFAULT_PHASE1_ADMISSION_CUTOFF_MS;
  const drainDeadlineMs = options.drainDeadlineMs ?? DEFAULT_PHASE1_DRAIN_DEADLINE_MS;
  const indexBudgetMs = options.indexBudgetMs ?? DEFAULT_PHASE2_INDEX_BUDGET_MS;
  const totalCutoffMs = options.totalCutoffMs ?? DEFAULT_TOTAL_CRON_CUTOFF_MS;
  const probeReserveCap = Math.max(0, options.probeReserve ?? DEFAULT_RECOVERY_PROBE_RESERVE);
  const effectiveCutoffMs = options.admissionCutoffMs !== undefined
    ? Math.min(admissionCutoffMs, drainDeadlineMs)
    : Math.min(admissionCutoffMs, Math.max(0, drainDeadlineMs - feedTimeoutMs));

  const held = await db.prepare('SELECT site_id, validated_at FROM catalog_store').all<{ site_id: string; validated_at: number | null }>();
  const keep = new Set(listed.map(store => store.siteId));
  let delistedCount = 0;
  const existingValidated = new Map<string, number | null>();
  for (const row of held.results ?? []) {
    if (!keep.has(row.site_id)) {
      await removeStore(db, row.site_id, schema, now);
      if (!schema.hasIndexing && meaning) await forgetStore(db, meaning, row.site_id, now, schema).catch(() => undefined);
      delistedCount += 1;
    } else {
      existingValidated.set(row.site_id, row.validated_at);
    }
  }

  const backoffMap = new Map<string, { failureCount: number; backoffUntil: number; lastProbeAt: number }>();
  if (schema.hasIndexing && listed.length > 0) {
    const seqRows = await db.prepare('SELECT site_id, COALESCE(failure_count, 0) AS failure_count, COALESCE(backoff_until, 0) AS backoff_until, COALESCE(last_probe_at, 0) AS last_probe_at FROM catalog_store_seq')
      .all<{ site_id: string; failure_count: number; backoff_until: number; last_probe_at: number }>();
    for (const row of seqRows.results ?? []) {
      backoffMap.set(row.site_id, { failureCount: row.failure_count, backoffUntil: row.backoff_until, lastProbeAt: row.last_probe_at });
    }
  }

  type ScheduledEntry = {
    store: ListedStore;
    index: number;
    validatedAt: number | null;
    failureCount: number;
    backoffUntil: number;
    lastProbeAt: number;
  };
  const rotationOffset = listed.length ? Math.floor(now / REFRESH_SECONDS) % listed.length : 0;
  const rotKey = (idx: number) => (listed.length ? ((idx - rotationOffset) % listed.length + listed.length) % listed.length : 0);

  const healthy: ScheduledEntry[] = [];
  const dueProbes: ScheduledEntry[] = [];
  const backedOff: ScheduledEntry[] = [];

  for (let idx = 0; idx < listed.length; idx += 1) {
    const store = listed[idx]!;
    const health = backoffMap.get(store.siteId);
    const entry: ScheduledEntry = {
      store,
      index: idx,
      validatedAt: existingValidated.get(store.siteId) ?? null,
      failureCount: health?.failureCount ?? 0,
      backoffUntil: health?.backoffUntil ?? 0,
      lastProbeAt: health?.lastProbeAt ?? 0,
    };
    if (entry.failureCount <= 0) healthy.push(entry);
    else if (now >= entry.backoffUntil) dueProbes.push(entry);
    else backedOff.push(entry);
  }

  healthy.sort((a, b) => {
    const aNull = a.validatedAt === null ? 0 : 1;
    const bNull = b.validatedAt === null ? 0 : 1;
    if (aNull !== bNull) return aNull - bNull;
    if ((a.validatedAt ?? 0) !== (b.validatedAt ?? 0)) return (a.validatedAt ?? 0) - (b.validatedAt ?? 0);
    return rotKey(a.index) - rotKey(b.index);
  });

  dueProbes.sort((a, b) => {
    const overdueDiff = (now - b.backoffUntil) - (now - a.backoffUntil);
    if (overdueDiff !== 0) return overdueDiff;
    if (a.lastProbeAt !== b.lastProbeAt) return a.lastProbeAt - b.lastProbeAt;
    return rotKey(a.index) - rotKey(b.index);
  });

  const reserve = Math.min(dueProbes.length, probeReserveCap);
  const firstHealthyCount = healthy.length > 0 ? Math.min(healthy.length, Math.max(1, feedConcurrency - reserve)) : 0;
  // Tier 0 (healthy) + bounded Tier 1 (due recovery probes) admit first; remaining
  // Tier 0 and Tier 1 follow. Stores with active unexpired backoff (now < backoffUntil)
  // stay excluded from admission until backoff_until expires.
  const admitted: ScheduledEntry[] = [
    ...healthy.slice(0, firstHealthyCount),
    ...dueProbes.slice(0, reserve),
    ...healthy.slice(firstHealthyCount),
    ...dueProbes.slice(reserve),
  ];

  // Single-writer mutex serializing changed-feed D1 replacements across the bounded pool.
  let writeChain = Promise.resolve();
  const withWritePermit = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.then(() => undefined, () => undefined);
    return next;
  };

  let d1BatchCount = 0;
  let d1BatchMaxMs = 0;
  let d1BatchTotalMs = 0;
  let d1BatchErrors = 0;
  const onBatchMetrics = (ms: number, error: boolean) => {
    d1BatchCount += 1;
    d1BatchTotalMs += ms;
    if (ms > d1BatchMaxMs) d1BatchMaxMs = ms;
    if (error) d1BatchErrors += 1;
  };

  const feedReservationBytes = FEED_MAX_BYTES;
  let inFlightReservedBytes = 0;
  let retainedBytes = 0;
  const waiters: (() => void)[] = [];
  const hasFeedCapacity = () => inFlightReservedBytes + retainedBytes + feedReservationBytes <= retainedBytesCap;
  const notifyWaiters = () => {
    while (waiters.length && hasFeedCapacity()) {
      waiters.shift()!();
    }
  };

  const resultsByIndex = new Map<number, RefreshResult>();
  let cursor = 0;
  const workerCount = Math.min(feedConcurrency, admitted.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (cursor < admitted.length) {
      if (nowMs() - startMs >= effectiveCutoffMs) break;
      if (!hasFeedCapacity()) {
        await new Promise<void>(resolve => waiters.push(resolve));
        continue;
      }
      if (cursor >= admitted.length || nowMs() - startMs >= effectiveCutoffMs) break;
      const entry = admitted[cursor++]!;
      let storeReserved = feedReservationBytes;
      let storeRetained = 0;
      inFlightReservedBytes += storeReserved;
      const settleBodyBytes = (delta: number) => {
        if (delta > 0) {
          if (storeReserved > 0) {
            inFlightReservedBytes = Math.max(0, inFlightReservedBytes - storeReserved);
            storeReserved = 0;
          }
          storeRetained += delta;
          retainedBytes += delta;
          notifyWaiters();
        } else if (delta < 0) {
          const release = Math.min(storeRetained, -delta);
          storeRetained -= release;
          retainedBytes = Math.max(0, retainedBytes - release);
          if (storeReserved > 0) {
            inFlightReservedBytes = Math.max(0, inFlightReservedBytes - storeReserved);
            storeReserved = 0;
          }
          notifyWaiters();
        }
      };
      try {
        const result = await refreshStore(db, entry.store, fetcher, now, feedTimeoutMs, {
          schema,
          onBodyBytes: settleBodyBytes,
          withWritePermit,
          onBatchMetrics,
        });
        resultsByIndex.set(entry.index, result);
      } finally {
        if (storeReserved > 0) {
          inFlightReservedBytes = Math.max(0, inFlightReservedBytes - storeReserved);
          storeReserved = 0;
        }
        if (storeRetained > 0) {
          retainedBytes = Math.max(0, retainedBytes - storeRetained);
          storeRetained = 0;
        }
        notifyWaiters();
      }
    }
  });
  await Promise.all(workers);

  const notReachedEntries = admitted.slice(cursor);
  const notReachedIds = new Set(notReachedEntries.map(entry => entry.store.siteId));
  const phase1EndMs = nowMs();

  // Expire stale stores; on 0005+ schemas tombstones stay in D1 until Phase 2 drain.
  const staleEvicted = await expireStale(db, now, schema.hasIndexing ? undefined : meaning, schema);

  let offersIndexed = 0;
  let tombstonesDrained = 0;
  let oldestTombstoneAgeSec: number | null = null;
  let indexStopReason: CronRunSummary['indexStopReason'] = meaning ? 'complete' : 'no_meaning';
  let indexFailedStores: StoreIndexFailure[] = [];

  if (meaning) {
    if (schema.hasIndexing) {
      const remainingTotalMs = Math.max(0, totalCutoffMs - (nowMs() - startMs));
      const phase2Budget = Math.min(indexBudgetMs, remainingTotalMs);
      const phase2DeadlineMs = nowMs() + phase2Budget;
      try {
        const drainResult = await drainTombstones(db, meaning, now, {
          deadlineMs: phase2DeadlineMs,
          subrequestBudget: options.subrequestBudget,
          nowMs,
        });
        tombstonesDrained = drainResult.drained;
        oldestTombstoneAgeSec = drainResult.oldestPendingAgeSec;

        const remainingSubrequests = options.subrequestBudget !== undefined
          ? Math.max(0, options.subrequestBudget - drainResult.subrequests)
          : undefined;
        const indexResult = await indexCatalogBudgeted(db, meaning, fetcher, now, {
          ...options,
          subrequestBudget: remainingSubrequests,
          deadlineMs: phase2DeadlineMs,
          nowMs,
        });
        offersIndexed = indexResult.indexed;
        indexStopReason = indexResult.stopReason;
        indexFailedStores = indexResult.failedStores;
      } catch {
        indexStopReason = 'error';
      }
    } else {
      for (const result of resultsByIndex.values()) {
        if (result.outcome !== 'failed') await indexStore(db, meaning, result.siteId, fetcher, now, schema).catch(() => undefined);
      }
    }
  }

  const endMs = nowMs();
  const orderedResults: RefreshResult[] = [];
  let refreshedCount = 0, unchangedCount = 0, failedCount = 0;
  for (let idx = 0; idx < listed.length; idx += 1) {
    const res = resultsByIndex.get(idx);
    if (res) {
      orderedResults.push(res);
      if (res.outcome === 'updated') refreshedCount += 1;
      else if (res.outcome === 'unchanged') unchangedCount += 1;
      else failedCount += 1;
    }
  }

  if (options.onSummary) {
    const storeAges = await db.prepare('SELECT site_id, validated_at FROM catalog_store')
      .all<{ site_id: string; validated_at: number | null }>();
    let maxValidationAgeSec: number | null = null;
    const warnings: string[] = [];
    for (const row of storeAges.results ?? []) {
      if (row.validated_at === null) continue;
      const age = Math.max(0, now - row.validated_at);
      if (maxValidationAgeSec === null || age > maxValidationAgeSec) maxValidationAgeSec = age;
      const preAge = existingValidated.get(row.site_id);
      const preValidatedAge = typeof preAge === 'number' ? Math.max(0, now - preAge) : 0;
      const result = orderedResults.find(r => r.siteId === row.site_id);
      const isReachable = !result || result.outcome !== 'failed';
      if ((age > WARN_STALE_AGE_SECONDS || preValidatedAge > WARN_STALE_AGE_SECONDS) && isReachable && !warnings.includes('stale_warning_480s')) {
        warnings.push('stale_warning_480s');
      }
    }
    for (const siteId of staleEvicted) {
      if (notReachedIds.has(siteId) && !warnings.includes('not_reached_eviction')) warnings.push('not_reached_eviction');
      const health = backoffMap.get(siteId);
      if ((health?.failureCount ?? 0) === 0 && !warnings.includes('healthy_freshness_breach')) {
        warnings.push('healthy_freshness_breach');
      }
    }

    if (indexFailedStores.length > 0 && !warnings.includes('store_index_failure')) {
      warnings.push('store_index_failure');
    }

    let offersPending = 0;
    let oldestPendingAgeSec: number | null = null;
    let pendingImageRetries = 0;
    if (schema.hasIndexing) {
      const pendingStats = await db.prepare(
        `SELECT COUNT(*) AS pending_count, MIN(pending_since) AS oldest_pending FROM catalog_offer WHERE pending_since IS NOT NULL`,
      ).first<{ pending_count: number; oldest_pending: number | null }>();
      offersPending = pendingStats?.pending_count ?? 0;
      oldestPendingAgeSec = typeof pendingStats?.oldest_pending === 'number' ? Math.max(0, now - pendingStats.oldest_pending) : null;
      const retryStats = await db.prepare('SELECT COUNT(*) AS retry_count FROM catalog_vector WHERE next_retry_at IS NOT NULL')
        .first<{ retry_count: number }>();
      pendingImageRetries = retryStats?.retry_count ?? 0;
      if (oldestTombstoneAgeSec === null) {
        const tomb = await db.prepare('SELECT MIN(created_at) AS oldest FROM catalog_vector_tombstone').first<{ oldest: number | null }>();
        oldestTombstoneAgeSec = typeof tomb?.oldest === 'number' ? Math.max(0, now - tomb.oldest) : null;
      }
    }

    options.onSummary({
      phase1Ms: phase1EndMs - startMs,
      phase2Ms: endMs - phase1EndMs,
      totalMs: endMs - startMs,
      listedCount: listed.length,
      refreshedCount,
      unchangedCount,
      failedCount,
      backedOffCount: backedOff.length,
      notReachedCount: notReachedEntries.length,
      maxValidationAgeSec,
      d1BatchCount,
      d1BatchMaxMs,
      d1BatchTotalMs,
      d1BatchErrors,
      offersIndexed,
      offersPending,
      oldestPendingAgeSec,
      pendingImageRetries,
      tombstonesDrained,
      oldestTombstoneAgeSec,
      evictions: { delisted: delistedCount, stale: staleEvicted.length },
      indexStopReason,
      indexFailedStores,
      warnings,
    });
  }

  return orderedResults;
}

export type RecheckStoresOptions = { schema?: CatalogSchema };

/**
 * The check behind full product detail: each store selling the product is looked up
 * again in the list of listed stores and its feed read again, unless it was read within
 * LIVE_SECONDS.
 */
export async function recheckStores(
  db: D1Database,
  listed: ListedStore[],
  siteIds: string[],
  fetcher: typeof fetch,
  now: number,
  options: RecheckStoresOptions = {},
): Promise<void> {
  const wanted = [...new Set(siteIds)];
  if (!wanted.length) return;
  const schema = options.schema ?? await probeCatalogSchema(db);
  const stores = new Map(listed.map(store => [store.siteId, store]));
  const still: ListedStore[] = [];
  for (const siteId of wanted) {
    const store = stores.get(siteId);
    if (store) still.push(store); else await removeStore(db, siteId, schema, now);
  }
  const held = await db.prepare('SELECT site_id, validated_at FROM catalog_store').all<{ site_id: string; validated_at: number | null }>();
  const readAt = new Map((held.results ?? []).map(row => [row.site_id, row.validated_at ?? 0]));
  const due = still.filter(store => (readAt.get(store.siteId) ?? 0) <= now - LIVE_SECONDS);
  for (let start = 0; start < due.length; start += LIVE_STORES) {
    await Promise.all(due.slice(start, start + LIVE_STORES).map(store => refreshStore(db, store, fetcher, now, LIVE_TIMEOUT_MS, { schema })));
  }
}
