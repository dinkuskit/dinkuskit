/**
 * Shared freshness constants and one-shot schema capability detection for the
 * catalog database. Probing runs once per top-level sync or read call and never
 * caches negative results or swallows database errors.
 */
export const REFRESH_SECONDS = 300, FRESH_SECONDS = 600;

export type CatalogSchema = {
  hasRefreshOrder: boolean;
  hasIndexing: boolean;
};

/**
 * Resolves which additive migrations (`0004_refresh_order.sql`,
 * `0005_decoupled_indexing.sql`) are present on `db`. Transient database
 * errors propagate rather than degrading to an older schema path.
 */
export async function probeCatalogSchema(db: D1Database): Promise<CatalogSchema> {
  const tables = await db.prepare(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('catalog_store_seq', 'catalog_vector_tombstone')`,
  ).all<{ name: string }>();
  const tableNames = new Set((tables.results ?? []).map(row => row.name));
  const hasSeqTable = tableNames.has('catalog_store_seq');
  const hasTombstoneTable = tableNames.has('catalog_vector_tombstone');

  const storeCols = await db.prepare('PRAGMA table_info(catalog_store)').all<{ name: string }>();
  const storeNames = new Set((storeCols.results ?? []).map(col => col.name));

  let hasRefreshOrder = false;
  let seqNames = new Set<string>();
  if (hasSeqTable && storeNames.has('refresh_seq') && storeNames.has('accepted_seq')) {
    const seqCols = await db.prepare('PRAGMA table_info(catalog_store_seq)').all<{ name: string }>();
    seqNames = new Set((seqCols.results ?? []).map(col => col.name));
    hasRefreshOrder = seqNames.has('refresh_seq') && seqNames.has('accepted_seq') && seqNames.has('generation');
  }
  if (!hasRefreshOrder || !hasTombstoneTable) {
    return { hasRefreshOrder, hasIndexing: false };
  }

  const hasStore0005 = storeNames.has('index_dirty') && storeNames.has('last_indexed_at')
    && storeNames.has('index_cursor') && storeNames.has('index_lease_token') && storeNames.has('index_lease_until');
  const hasSeq0005 = seqNames.has('failure_count') && seqNames.has('backoff_until') && seqNames.has('last_probe_at');
  if (!hasStore0005 || !hasSeq0005) {
    return { hasRefreshOrder, hasIndexing: false };
  }

  const offerCols = await db.prepare('PRAGMA table_info(catalog_offer)').all<{ name: string }>();
  const offerNames = new Set((offerCols.results ?? []).map(col => col.name));
  const hasOffer0005 = offerNames.has('full_hash') && offerNames.has('text_hash') && offerNames.has('pending_since');
  if (!hasOffer0005) {
    return { hasRefreshOrder, hasIndexing: false };
  }

  const vectorCols = await db.prepare('PRAGMA table_info(catalog_vector)').all<{ name: string }>();
  const vectorNames = new Set((vectorCols.results ?? []).map(col => col.name));
  const hasVector0005 = vectorNames.has('site_id') && vectorNames.has('staged_vector_id')
    && vectorNames.has('staged_lease_token') && vectorNames.has('staged_at')
    && vectorNames.has('attempted_full_hash') && vectorNames.has('failed_image_url')
    && vectorNames.has('retry_count') && vectorNames.has('next_retry_at');

  return { hasRefreshOrder, hasIndexing: hasVector0005 };
}
