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
export type StoreSnapshot = {
  feed_hash: string | null; validated_at: number | null;
  /** Start token of the refresh last accepted; 0 or null on rows stored before migration 0004. */
  accepted_seq?: number | null;
  /** On a snapshot taken when a refresh begins, that refresh's own strictly increasing start token. */
  refresh_seq?: number | null;
  /** Row-lifetime identity taken when the refresh began; a refresh from an older lifetime never commits. */
  row_generation?: number | null;
};
type SeqRow = { refresh_seq: number; accepted_seq: number; generation: number };
/**
 * True only when migration 0004 is fully applied: the durable ordering table
 * with its ordering columns, and both ordering columns on the store row.
 * A database holding migrations 0001-0003 only (or a partly applied 0004)
 * reports false, and every statement on that path uses the pre-0004 schema:
 * no statement names the ordering table or its columns. Transient database
 * errors propagate rather than degrading to the un-sequenced path.
 */
async function hasRefreshOrder(db: D1Database): Promise<boolean> {
  const table = await db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'catalog_store_seq'`)
    .first<{ name: string }>();
  if (!table) return false;
  const storeColumns = await db.prepare('PRAGMA table_info(catalog_store)').all<{ name: string }>();
  const storeNames = (storeColumns.results ?? []).map(column => column.name);
  if (!storeNames.includes('refresh_seq') || !storeNames.includes('accepted_seq')) return false;
  const seqColumns = await db.prepare('PRAGMA table_info(catalog_store_seq)').all<{ name: string }>();
  const seqNames = (seqColumns.results ?? []).map(column => column.name);
  return seqNames.includes('refresh_seq') && seqNames.includes('accepted_seq') && seqNames.includes('generation');
}
async function readSeq(db: D1Database, siteId: string): Promise<SeqRow | null> {
  const row = await db.prepare('SELECT refresh_seq, accepted_seq, generation FROM catalog_store_seq WHERE site_id = ?')
    .bind(siteId).first<SeqRow>();
  return row ?? null;
}
export type StoredVariant = {
  id: string; storeItemId: string; title: string; options: { name: string; label: string }[]; priceMinor: number; sellable: boolean;
};

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

/** The store row as the in-flight read saw it, before the fetch replied. On a pre-0004 database the read names only pre-0004 columns. */
async function readSnapshot(db: D1Database, siteId: string, ordered?: boolean): Promise<StoreSnapshot | null> {
  const hasOrder = ordered ?? await hasRefreshOrder(db);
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
 * Claims this refresh's start token and reads the baseline row. `validated_at`
 * keeps epoch seconds (the caller floors to seconds), so overlapping
 * refreshes can share `now`; the token is handed out by the database itself,
 * strictly increasing per store in the order refreshes begin, so same-second
 * starts still order strictly. A row stored before migration 0004 holds 0 (or
 * null), below the first claimed token, so its next refresh is accepted
 * exactly as before. Claiming touches neither `validated_at` nor `feed_hash`,
 * so freshness and the baseline are unchanged.
 * When migration 0004 is applied, that never-deleted table is the only
 * statement that allocates `{refresh_seq, generation}`. Before 0004 lands,
 * no token is claimed and no statement names the ordering table or columns;
 * the older baseline gate orders the writes instead. The accepted snapshot
 * is read, not inserted: a first claim must not leave `validated_at` null,
 * or a concurrent `expireStale` would delete it and advance the generation
 * under the in-flight read. The token returned is the one this statement
 * allocated (`seq.refresh_seq`), never a counter read back off the shared
 * snapshot row.
 */
async function claimRefreshStart(db: D1Database, store: ListedStore): Promise<(StoreSnapshot & { refresh_seq: number; row_generation: number }) | null> {
  if (await hasRefreshOrder(db)) {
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
  // Pre-0004: no token exists and no row is written here. The baseline is the
  // stored row when one is held, else empty; token 0 keeps every later write
  // on the pre-0004 gates, and claiming leaves no placeholder to expire.
  const row = await readSnapshot(db, store.siteId, false);
  return {
    feed_hash: row?.feed_hash ?? null,
    validated_at: row?.validated_at ?? null,
    accepted_seq: null,
    refresh_seq: 0,
    row_generation: 0,
  };
}

/**
 * Writes one store's feed over what the catalog held for that store.
 * When `baseline` is given (the row as the in-flight read saw it before the
 * fetch replied), the whole snapshot wins only if no later-started refresh
 * was accepted meanwhile. Start order is the token claimed when the refresh
 * began (`baseline.refresh_seq`, recorded as `accepted_seq` on the row the
 * winner leaves), not the wall clock: `now` is floored to seconds, so two
 * overlapping refreshes can share it and must not be treated as the same
 * refresh. The store row therefore moves only while the accepted token is
 * below this refresh's token, and every offer/text/variant write rides on
 * that row holding the new `feedHash`/`now`/token inside the same batch. A
 * baseline without a token (a snapshot read without claiming one) falls
 * back to the older gate: the row still equals `baseline`, or holds an
 * earlier `validated_at` than `now`. A stale completion therefore touches
 * nothing and returns -1 so the caller can leave the newer snapshot
 * (and `validated_at`) untouched.
 */
export async function storeFeed(
  db: D1Database, store: ListedStore, feed: ParsedFeed, feedHash: string, now: number,
  baseline?: StoreSnapshot | null,
): Promise<number> {
  const guarded = baseline !== undefined;
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  // The start token this refresh claimed, when the baseline carries one.
  // Pre-0004 rows read back as 0 here only on stored rows, never as a claim:
  // claimRefreshStart is the sole writer of baseline tokens and starts at 1.
  let startSeq: number | null = guarded && typeof baseline?.refresh_seq === 'number' && baseline.refresh_seq > 0 ? baseline.refresh_seq : null;
  const startGeneration: number | null = guarded && typeof baseline?.row_generation === 'number' ? baseline.row_generation : null;
  const seqPresent = startSeq !== null ? await hasRefreshOrder(db) : false;
  // A baseline carrying a token on a pre-0004 database still writes with the
  // pre-0004 gates only; the token means nothing until migration 0004 lands.
  if (startSeq !== null && !seqPresent) startSeq = null;
  const useGen = startSeq !== null && startGeneration !== null && seqPresent;
  // A refresh from a row lifetime that has since been deleted never commits:
  // it must not recreate the row, restore products, or move validated_at.
  if (useGen) {
    const seq = await readSeq(db, store.siteId);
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
  // Build the store-row statement, with the start-order gate when guarded.
  // The generation predicate has to be on the INSERT itself. ON CONFLICT's
  // WHERE applies only to the update, so a `removeStore` that lands after
  // `readSeq` and before this batch (the row is gone, generation advanced)
  // would otherwise recreate a populated `feed_hash` with no offers.
  // `refresh_seq` on the snapshot moves only forward to this token. Claims
  // allocate the high-water on `catalog_store_seq`, not on this row.
  const upsert = useGen && startGeneration !== null
    ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error, refresh_seq, accepted_seq)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?
      WHERE EXISTS (SELECT 1 FROM catalog_store_seq WHERE site_id = ? AND generation = ? AND COALESCE(accepted_seq, 0) < ?)
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL,
        refresh_seq = MAX(COALESCE(catalog_store.refresh_seq, 0), excluded.refresh_seq),
        accepted_seq = excluded.accepted_seq
      WHERE COALESCE(catalog_store.accepted_seq, 0) < ? AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), ?) = ?`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now, startSeq, startSeq, store.siteId, startGeneration, startSeq, startSeq, store.siteId, startGeneration, startGeneration)
    : startSeq !== null
      ? db.prepare(`INSERT INTO catalog_store (site_id, site_origin, store_name, policies, feed_hash, read_at, validated_at, changed_at, last_error, refresh_seq, accepted_seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
      ON CONFLICT(site_id) DO UPDATE SET site_origin = excluded.site_origin, store_name = excluded.store_name,
        policies = excluded.policies, feed_hash = excluded.feed_hash, read_at = excluded.read_at,
        validated_at = excluded.validated_at, changed_at = excluded.changed_at, last_error = NULL,
        accepted_seq = excluded.accepted_seq
      WHERE COALESCE(catalog_store.accepted_seq, 0) < ?`)
        .bind(store.siteId, store.siteOrigin, feed.storeName, JSON.stringify(feed.policies), feedHash, now, now, now, startSeq, startSeq, startSeq)
    : guarded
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
  // The durable high-water table mirrors the accepted token in the same
  // batch, so a later removeStore starts the next lifetime from it.
  if (seqPresent && startSeq !== null) {
    statements.push(useGen && startGeneration !== null
      ? db.prepare('UPDATE catalog_store_seq SET accepted_seq = ? WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND generation = ?')
        .bind(startSeq, store.siteId, startSeq, startGeneration)
      : db.prepare('UPDATE catalog_store_seq SET accepted_seq = ? WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ?')
        .bind(startSeq, store.siteId, startSeq));
  }
  statements.push(deleteText, deleteVariant, deleteOffer);
  for (const offer of feed.offers) {
    const id = offerId(store.siteId, offer.storeProductId);
    const { upid, basis } = await universalProductId({ ...offer, siteId: store.siteId });
    const variants: StoredVariant[] = [];
    for (const variant of offer.variants) variants.push({ ...variant, id: await variantId(store.siteId, variant.storeItemId) });
    const prices = variants.map(variant => variant.priceMinor);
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
  if (after.feed_hash === feedHash && after.validated_at === now && (startSeq === null || (after.accepted_seq ?? 0) === startSeq)) return feed.offers.length;
  return -1;
}

/** A store that is no longer listed leaves the catalog at once. The durable ordering table is never deleted: it keeps the token high-water and advances the row-lifetime generation, so a held refresh from the deleted lifetime can never commit over the next lifetime. */
export async function removeStore(db: D1Database, siteId: string): Promise<void> {
  const statements: D1PreparedStatement[] = [
    db.prepare('DELETE FROM catalog_text WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_variant WHERE offer_id IN (SELECT offer_id FROM catalog_offer WHERE site_id = ?)').bind(siteId),
    db.prepare('DELETE FROM catalog_offer WHERE site_id = ?').bind(siteId),
    db.prepare('DELETE FROM catalog_store WHERE site_id = ?').bind(siteId),
  ];
  if (await hasRefreshOrder(db)) {
    statements.push(db.prepare(`INSERT INTO catalog_store_seq (site_id, refresh_seq, accepted_seq, generation) VALUES (?, 0, 0, 1)
      ON CONFLICT(site_id) DO UPDATE SET generation = COALESCE(catalog_store_seq.generation, 0) + 1`).bind(siteId));
  }
  await db.batch(statements);
}

export type RefreshResult = { siteId: string; outcome: 'updated' | 'unchanged' | 'failed'; products?: number; error?: string };

/**
 * Stores whose feed has not been read and found valid within FRESH_SECONDS leave the
 * catalog. Run before every answer, so nothing older is ever shown; the store returns
 * with its next good read. A refresh that has only claimed a token has no
 * `catalog_store` row yet, so this cannot invalidate that in-flight first read.
 * A row that was never validated (`validated_at` null) is not an accepted snapshot
 * and still expires; a row whose `validated_at` is inside the window does not.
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
 * Before the fetch, the refresh claims its start token from the ordering table
 * and reads the accepted snapshot when one is stored. Every write is gated on that token rather than on the
 * second-floored `now`, so an older in-flight response never overwrites a
 * newer accepted snapshot or moves `validated_at` backward, while a
 * later-started response still lands after an earlier-started one finished,
 * even when both began within the same wall-clock second.
 */
export async function refreshStore(db: D1Database, store: ListedStore, fetcher: typeof fetch, now: number, timeoutMs = FEED_TIMEOUT_MS): Promise<RefreshResult> {
  const claimed = await claimRefreshStart(db, store);
  const baseline: StoreSnapshot | null = claimed ?? await readSnapshot(db, store.siteId);
  let startSeq: number | null = claimed && claimed.refresh_seq > 0 ? claimed.refresh_seq : null;
  const startGeneration: number | null = claimed && typeof claimed.row_generation === 'number' ? claimed.row_generation : null;
  const baselineHash: string | null = baseline?.feed_hash ?? null;
  const baselineValidated: number | null = baseline?.validated_at ?? null;
  const seqPresent = startSeq !== null ? await hasRefreshOrder(db) : false;
  if (startSeq !== null && !seqPresent) startSeq = null;
  const useGen = startSeq !== null && startGeneration !== null && seqPresent;
  const fail = async (error: string): Promise<RefreshResult> => {
    // A failure records why without becoming the accepted snapshot: it sets
    // neither feed_hash/validated_at nor accepted_seq, so an earlier-started
    // good read still in flight can still land after it. From an older row
    // lifetime it records nothing, so it cannot stamp the recreated row.
    if (useGen && startGeneration !== null) {
      const seq = await readSeq(db, store.siteId);
      if (!seq || seq.generation !== startGeneration) {
        return { siteId: store.siteId, outcome: 'failed', error };
      }
    }
    if (startSeq !== null) {
      if (useGen && startGeneration !== null) {
        // Update only. An INSERT here would create a validated_at NULL row for
        // a store that has no accepted snapshot, and expireStale would treat
        // that placeholder as already stale.
        await db.prepare(`UPDATE catalog_store SET read_at = ?, last_error = ?
          WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), ?) = ?`)
          .bind(now, error, store.siteId, startSeq, store.siteId, startGeneration, startGeneration).run();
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
    // refresh has been accepted; an earlier-started completion may move
    // first. The token check is what orders two refreshes that share `now`:
    // recording this token as accepted must not block a refresh that
    // started later in the same second, and must not overwrite one.
    // A refresh from an older row lifetime never advances the recreated row.
    if (useGen && startGeneration !== null) {
      const seq = await readSeq(db, store.siteId);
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
        const seqUpdate = useGen && startGeneration !== null
          ? db.prepare('UPDATE catalog_store_seq SET accepted_seq = ? WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND generation = ? AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)')
            .bind(startSeq, store.siteId, startSeq, startGeneration, store.siteId, feedHash, now, startSeq)
          : db.prepare('UPDATE catalog_store_seq SET accepted_seq = ? WHERE site_id = ? AND COALESCE(accepted_seq, 0) < ? AND EXISTS (SELECT 1 FROM catalog_store WHERE site_id = ? AND feed_hash = ? AND validated_at = ? AND COALESCE(accepted_seq, 0) = ?)')
            .bind(startSeq, store.siteId, startSeq, store.siteId, feedHash, now, startSeq);
        await db.batch([storeUpdate, seqUpdate]);
        const after = await readSnapshot(db, store.siteId, true);
        if (!after || after.feed_hash !== feedHash || after.validated_at !== now || (after.accepted_seq ?? 0) !== startSeq) {
          // Concurrent commit changed the row (for example an earlier-started
          // populated snapshot landed while this refresh held the same hash):
          // the durable token was not advanced and the newer feed falls through
          // to the guarded storeFeed path below.
        } else {
          return { siteId: store.siteId, outcome: 'unchanged' };
        }
      } else {
        await storeUpdate.run();
        const after = await readSnapshot(db, store.siteId, false);
        if (!after || after.feed_hash !== feedHash || after.validated_at !== now || (after.accepted_seq ?? 0) !== startSeq) {
          // Same loss as above on a pre-0004-shaped row: fall through.
        } else {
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
      // Hash mismatch (a concurrent commit won): fall through to storeFeed.
    }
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
