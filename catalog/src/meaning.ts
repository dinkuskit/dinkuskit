/**
 * Search by meaning, by photo and by "similar to this", and each product's category.
 * One vector per product holds its words and first picture together, so a typed request
 * and a photo are compared against the same thing. Indexing and tombstone cleanup run
 * in bounded SQL-driven slices decoupled from feed refresh, using immutable staged
 * vector IDs and lease/revision fencing.
 */
import { isReservedOrPrivateHostname } from '../../src/account/proof-fetch.ts';
import { FRESH_SECONDS, probeCatalogSchema, type CatalogSchema } from './schema.ts';

export const EMBEDDING_MODEL = '@cf/google/embeddinggemma-2';
export const VECTOR_DIMENSIONS = 768;
export const TAXONOMY = 'shopify';
/** The Shopify Standard Product Taxonomy version stores pick from; the category index is filled from it. */
export const TAXONOMY_VERSION = '2026-11';
export const CATEGORY_MATCHES = 8;

const IMAGE_MAX_BYTES = 4 * 1024 * 1024, IMAGE_TIMEOUT_MS = 8000, VECTOR_BATCH = 50;
const PUBLISH_RESERVE_MS = 15_000;
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

export const DEFAULT_INDEX_SLICE = 30;
export const DEFAULT_EMBEDDING_BUDGET = 150;
export const DEFAULT_INDEX_SUBREQUEST_BUDGET = 400;
export const DEFAULT_IMAGE_CONCURRENCY = 3;
export const DEFAULT_CATEGORY_CONCURRENCY = 4;
export const DEFAULT_IMAGE_BYTES_CAP = 8 * 1024 * 1024;
export const DEFAULT_LEASE_SECONDS = 60;
export const TOMBSTONE_BATCH = 100;
export const TOMBSTONE_RECONCILE_WINDOW_S = 120;
export const TOMBSTONE_RESWEEP_DELAY_S = 30;
const MAX_RETRY_BACKOFF_S = 3600;
const BASE_RETRY_BACKOFF_S = 120;

export type Picture = { contentType: string; base64: string };
export type EmbedInput = { text?: string; picture?: Picture };
/** Turns words, a picture, or both into one vector each. */
export type Embedder = (inputs: EmbedInput[]) => Promise<number[][]>;
/** The part of a Vectorize index the catalog uses. */
export type VectorStore = {
  upsert(vectors: { id: string; values: number[]; metadata?: Record<string, string> }[]): Promise<unknown>;
  query(vector: number[], options: { topK: number; returnMetadata?: 'none' | 'all' }): Promise<{ matches: { id: string; score: number; metadata?: Record<string, unknown> }[] }>;
  getByIds(ids: string[]): Promise<{ id: string; values?: number[] | Float32Array | Float64Array; metadata?: Record<string, unknown> }[]>;
  deleteByIds(ids: string[]): Promise<unknown>;
};
export type Meaning = { embed: Embedder; products: VectorStore; categories?: VectorStore };

type AiBinding = { run(model: string, input: unknown): Promise<unknown> };

/** Workers AI behind the catalog's embedder. */
export function workersAiEmbedder(ai: AiBinding): Embedder {
  return async inputs => {
    const messages = inputs.map(input => [{
      role: 'user',
      content: input.picture
        ? [
            ...(input.text ? [{ type: 'text', text: input.text }] : []),
            { type: 'image_url', image_url: { url: `data:${input.picture.contentType};base64,${input.picture.base64}` } },
          ]
        : input.text ?? '',
    }]);
    const response = await ai.run(EMBEDDING_MODEL, { messages }) as { data?: { embedding?: number[] }[] };
    const vectors = (response.data ?? []).map(row => row.embedding ?? []);
    if (vectors.length !== inputs.length || vectors.some(vector => vector.length !== VECTOR_DIMENSIONS)) throw new Error('embedding_failed');
    return vectors;
  };
}

export const queryText = (query: string) => `task: search result | query: ${query}`;
export const documentText = (title: string, body: string) => `title: ${title} | text: ${body}`.slice(0, 6000);

async function sha256(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
}

export const embeddingHash = (text: string, image: string | null) => sha256(`${EMBEDDING_MODEL}\n${text}\n${image ?? ''}`);

const parseJsonArray = (text: string): unknown[] => { try { return JSON.parse(text) as unknown[]; } catch { return []; } };

export type OfferHashInput = {
  title: string;
  description: string;
  brand: string | null;
  highlights: string[] | string;
  images: string[] | string;
};

export type OfferHashes = {
  text: string;
  image: string | null;
  textHash: string;
  fullHash: string;
};

/** Computes canonical document text, first image URL, text-only hash, and full text+image hash. */
export async function computeOfferHashes(offer: OfferHashInput): Promise<OfferHashes> {
  const images = typeof offer.images === 'string' ? parseJsonArray(offer.images) : offer.images;
  const highlights = typeof offer.highlights === 'string' ? parseJsonArray(offer.highlights) : offer.highlights;
  const image = images.find((item): item is string => typeof item === 'string') ?? null;
  const body = [offer.brand ?? '', offer.description, ...highlights.filter((item): item is string => typeof item === 'string')].join(' ').trim();
  const text = documentText(offer.title, body);
  const textHash = await embeddingHash(text, null);
  const fullHash = image ? await embeddingHash(text, image) : textHash;
  return { text, image, textHash, fullHash };
}

/**
 * Generates an immutable Vectorize ID within the 64-byte limit (`4 + 48 = 52` bytes)
 * bound to store, offer, lifetime generation, accepted feed sequence, and a unique
 * staging-attempt token so delayed expired-lease upserts cannot overwrite newer revisions.
 */
export async function stagedVectorId(
  siteId: string,
  offerId: string,
  generation: number,
  acceptedSeq: number,
  attemptToken: string,
): Promise<string> {
  const digest = await sha256(`${siteId}\n${offerId}\n${generation}\n${acceptedSeq}\n${attemptToken}`);
  return `dko_${digest.slice(0, 48)}`;
}

/** Exponential backoff with bounded jitter for transient image fetch failures. */
export function retryBackoffSeconds(retryCount: number, random: () => number = Math.random): number {
  const base = Math.min(MAX_RETRY_BACKOFF_S, BASE_RETRY_BACKOFF_S * 2 ** Math.max(0, retryCount - 1));
  const jitter = 0.85 + random() * 0.3;
  return Math.max(60, Math.round(base * jitter));
}

type PictureResult = { picture: Picture; bytes: number } | { retry: boolean };

async function readBodyCapped(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (maxBytes <= 0) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader && /^\d+$/.test(contentLengthHeader.trim()) && Number(contentLengthHeader.trim()) > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length > 0 && bytes.length <= maxBytes ? bytes : null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || !value.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  if (total === 0) return null;
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** A usable picture, or whether another scheduled read might recover it. */
async function fetchPicture(url: string, fetcher: typeof fetch, maxBytes = IMAGE_MAX_BYTES, timeoutMs = IMAGE_TIMEOUT_MS): Promise<PictureResult> {
  if (maxBytes <= 0) return { retry: false };
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || isReservedOrPrivateHostname(parsed.hostname)) {
      return { retry: false };
    }
  } catch {
    return { retry: false };
  }
  const effectiveTimeoutMs = Math.max(1, Math.min(IMAGE_TIMEOUT_MS, Math.floor(timeoutMs)));
  try {
    const response = await fetcher(url, { redirect: 'manual', signal: AbortSignal.timeout(effectiveTimeoutMs) });
    if (!response.ok) return { retry: response.status === 408 || response.status === 429 || response.status >= 500 };
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    if (!IMAGE_TYPES.has(contentType)) return { retry: false };
    const bytes = await readBodyCapped(response, maxBytes);
    if (!bytes) return { retry: false };
    let binary = '';
    for (let index = 0; index < bytes.length; index += 0x8000) binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
    return { picture: { contentType, base64: btoa(binary) }, bytes: bytes.length };
  } catch {
    return { retry: true };
  }
}

async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  if (!items.length) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

export type DrainTombstonesOptions = {
  batchSize?: number;
  subrequestBudget?: number;
  deadlineMs?: number;
  nowMs?: () => number;
};

export type DrainTombstonesResult = {
  drained: number;
  subrequests: number;
  oldestPendingAgeSec: number | null;
};

/**
 * Drains durable vector tombstones in background batches, filtering out any ID
 * currently active or staged in `catalog_vector` and retaining staged-attempt
 * tombstones across `reconcile_until` so delayed upserts are swept after landing.
 */
export async function drainTombstones(
  db: D1Database,
  meaning: Meaning,
  now: number,
  options: DrainTombstonesOptions = {},
): Promise<DrainTombstonesResult> {
  const batchSize = options.batchSize ?? TOMBSTONE_BATCH;
  const subrequestBudget = options.subrequestBudget ?? Infinity;
  const deadlineMs = options.deadlineMs ?? Infinity;
  const nowMs = options.nowMs ?? Date.now;
  let drained = 0;
  let subrequests = 0;

  while (subrequests < subrequestBudget && nowMs() < deadlineMs) {
    const due = await db.prepare(
      `SELECT vector_id, reconcile_until, first_deleted_at
       FROM catalog_vector_tombstone
       WHERE not_before <= ?
         AND (first_deleted_at IS NULL OR ? >= COALESCE(last_deleted_at, 0) + ?)
       ORDER BY created_at ASC, vector_id ASC
       LIMIT ?`,
    ).bind(now, now, TOMBSTONE_RESWEEP_DELAY_S, batchSize)
      .all<{ vector_id: string; reconcile_until: number; first_deleted_at: number | null }>();
    const rows = due.results ?? [];
    if (!rows.length) break;

    const candidateJson = JSON.stringify(rows.map(row => row.vector_id));
    const active = await db.prepare(
      `SELECT vector_id AS id FROM catalog_vector WHERE vector_id IN (SELECT value FROM json_each(?))
       UNION
       SELECT staged_vector_id AS id FROM catalog_vector WHERE staged_vector_id IN (SELECT value FROM json_each(?))`,
    ).bind(candidateJson, candidateJson).all<{ id: string }>();
    const stillActive = new Set((active.results ?? []).map(row => row.id));

    const keepAlive = rows.filter(row => stillActive.has(row.vector_id)).map(row => row.vector_id);
    const toDelete = rows.filter(row => !stillActive.has(row.vector_id));

    if (keepAlive.length) {
      await db.prepare('DELETE FROM catalog_vector_tombstone WHERE vector_id IN (SELECT value FROM json_each(?))')
        .bind(JSON.stringify(keepAlive)).run();
    }
    if (!toDelete.length) continue;

    await meaning.products.deleteByIds(toDelete.map(row => row.vector_id));
    subrequests += 1;

    const finished = toDelete.filter(row => now >= row.reconcile_until).map(row => row.vector_id);
    const retainForReconcile = toDelete.filter(row => now < row.reconcile_until).map(row => row.vector_id);
    const statements: D1PreparedStatement[] = [];
    if (finished.length) {
      statements.push(
        db.prepare('DELETE FROM catalog_vector_tombstone WHERE vector_id IN (SELECT value FROM json_each(?))')
          .bind(JSON.stringify(finished)),
      );
      drained += finished.length;
    }
    if (retainForReconcile.length) {
      statements.push(
        db.prepare(
          `UPDATE catalog_vector_tombstone
           SET first_deleted_at = COALESCE(first_deleted_at, ?),
               last_deleted_at = ?,
               delete_attempts = delete_attempts + 1
           WHERE vector_id IN (SELECT value FROM json_each(?))`,
        ).bind(now, now, JSON.stringify(retainForReconcile)),
      );
    }
    if (statements.length) await db.batch(statements);
    if (rows.length < batchSize || retainForReconcile.length === rows.length) break;
  }

  const oldest = await db.prepare('SELECT MIN(created_at) AS oldest FROM catalog_vector_tombstone')
    .first<{ oldest: number | null }>();
  const oldestPendingAgeSec = typeof oldest?.oldest === 'number' ? Math.max(0, now - oldest.oldest) : null;
  return { drained, subrequests, oldestPendingAgeSec };
}

export type IndexStopReason = 'complete' | 'time_budget' | 'embedding_budget' | 'subrequest_budget';

export type BudgetedIndexOptions = {
  sliceSize?: number;
  embeddingBudget?: number;
  subrequestBudget?: number;
  imageConcurrency?: number;
  categoryConcurrency?: number;
  imageBytesCap?: number;
  leaseSeconds?: number;
  deadlineMs?: number;
  nowMs?: () => number;
  siteIds?: string[];
  /** Test hook invoked right after Vectorize upsert and before D1 publication. */
  beforePublish?: (siteId: string) => Promise<void>;
  random?: () => number;
};

export type StoreIndexFailure = { siteId: string; error: string };

export type BudgetedIndexResult = {
  indexed: number;
  embeddingsUsed: number;
  subrequestsUsed: number;
  stopReason: IndexStopReason;
  failedStores: StoreIndexFailure[];
};

type CandidateStoreRow = {
  site_id: string;
  last_indexed_at: number;
  index_cursor: string | null;
  accepted_seq: number;
  generation: number;
};

type PendingOfferRow = {
  offer_id: string;
  title: string;
  description: string;
  brand: string | null;
  highlights: string;
  images: string;
  full_hash: string | null;
  text_hash: string | null;
  store_category_id: string | null;
  vector_id: string | null;
  content_hash: string | null;
  staged_vector_id: string | null;
  attempted_full_hash: string | null;
  failed_image_url: string | null;
  retry_count: number | null;
  next_retry_at: number | null;
};

const IMMEDIATE_PENDING_SQL = `(
  o.full_hash IS NULL OR o.text_hash IS NULL
  OR v.offer_id IS NULL OR v.content_hash = ''
  OR (v.content_hash != o.full_hash AND v.content_hash != o.text_hash)
  OR v.attempted_full_hash IS NULL OR v.attempted_full_hash != o.full_hash
)`;

const PENDING_SELECT_COLS = `o.offer_id, o.title, o.description, o.brand, o.highlights, o.images,
  o.full_hash, o.text_hash, o.category_id AS store_category_id,
  v.vector_id, v.content_hash, v.staged_vector_id, v.attempted_full_hash,
  v.failed_image_url, v.retry_count, v.next_retry_at`;

/**
 * Discovers unleased dirty stores and stores with due retries (via the partial
 * `next_retry_at` index), then processes round-robin slices least-recently-indexed
 * first under time, embedding, and subrequest budgets. Clean stores with no due
 * retries incur zero offer scans or network calls.
 */
export async function indexCatalogBudgeted(
  db: D1Database,
  meaning: Meaning,
  fetcher: typeof fetch,
  now: number,
  options: BudgetedIndexOptions = {},
): Promise<BudgetedIndexResult> {
  const sliceSize = options.sliceSize ?? DEFAULT_INDEX_SLICE;
  const embeddingBudget = options.embeddingBudget ?? DEFAULT_EMBEDDING_BUDGET;
  const subrequestBudget = options.subrequestBudget ?? DEFAULT_INDEX_SUBREQUEST_BUDGET;
  const imageConcurrency = options.imageConcurrency ?? DEFAULT_IMAGE_CONCURRENCY;
  const categoryConcurrency = options.categoryConcurrency ?? DEFAULT_CATEGORY_CONCURRENCY;
  const imageBytesCap = options.imageBytesCap ?? DEFAULT_IMAGE_BYTES_CAP;
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const deadlineMs = options.deadlineMs ?? Infinity;
  const nowMs = options.nowMs ?? Date.now;
  const startMs = nowMs();
  const totalBudgetMs = Number.isFinite(deadlineMs) ? Math.max(0, deadlineMs - startMs) : Infinity;
  const publishReserveMs = Number.isFinite(deadlineMs)
    ? Math.min(PUBLISH_RESERVE_MS, Math.floor(totalBudgetMs / 4))
    : 0;
  const imageDeadlineMs = Number.isFinite(deadlineMs) ? deadlineMs - publishReserveMs : Infinity;
  const currentNow = () => now + Math.floor(Math.max(0, nowMs() - startMs) / 1000);
  const random = options.random ?? Math.random;

  const initNow = currentNow();
  const dirtyRows = await db.prepare(
    `SELECT s.site_id, s.last_indexed_at, s.index_cursor, COALESCE(s.accepted_seq, 0) AS accepted_seq,
            COALESCE(q.generation, 0) AS generation
     FROM catalog_store s
     LEFT JOIN catalog_store_seq q ON q.site_id = s.site_id
     WHERE s.index_dirty = 1 AND (s.index_lease_token IS NULL OR s.index_lease_until < ?)
     ORDER BY s.last_indexed_at ASC, s.site_id ASC
     LIMIT 100`,
  ).bind(initNow).all<CandidateStoreRow>();

  const retryStores = await db.prepare(
    `SELECT DISTINCT s.site_id, s.last_indexed_at, s.index_cursor, COALESCE(s.accepted_seq, 0) AS accepted_seq,
            COALESCE(q.generation, 0) AS generation
     FROM catalog_vector v
     JOIN catalog_store s ON s.site_id = v.site_id
     LEFT JOIN catalog_store_seq q ON q.site_id = s.site_id
     WHERE v.next_retry_at IS NOT NULL AND v.next_retry_at <= ?
       AND (s.index_lease_token IS NULL OR s.index_lease_until < ?)
     ORDER BY s.last_indexed_at ASC, s.site_id ASC
     LIMIT 100`,
  ).bind(initNow, initNow).all<CandidateStoreRow>();

  const filterSet = options.siteIds ? new Set(options.siteIds) : null;
  const candidateMap = new Map<string, CandidateStoreRow>();
  for (const row of [...(dirtyRows.results ?? []), ...(retryStores.results ?? [])]) {
    if (filterSet && !filterSet.has(row.site_id)) continue;
    if (!candidateMap.has(row.site_id)) candidateMap.set(row.site_id, row);
  }
  const queue = [...candidateMap.values()].sort((a, b) => a.last_indexed_at - b.last_indexed_at || a.site_id.localeCompare(b.site_id));

  let indexed = 0;
  let embeddingsUsed = 0;
  let subrequestsUsed = 0;
  let stopReason: IndexStopReason = 'complete';
  const failedStores: StoreIndexFailure[] = [];

  while (queue.length > 0) {
    if (nowMs() >= imageDeadlineMs || stopReason === 'time_budget') { stopReason = 'time_budget'; break; }
    if (embeddingsUsed >= embeddingBudget) { stopReason = 'embedding_budget'; break; }
    if (subrequestsUsed >= subrequestBudget) { stopReason = 'subrequest_budget'; break; }

    const candidate = queue.shift()!;
    const siteId = candidate.site_id;
    const leaseToken = crypto.randomUUID();
    const acquireNow = currentNow();
    let leaseUntil = acquireNow + leaseSeconds;

    await db.prepare(
      `UPDATE catalog_store SET index_lease_token = ?, index_lease_until = ?
       WHERE site_id = ? AND (index_lease_token IS NULL OR index_lease_until < ?)`,
    ).bind(leaseToken, leaseUntil, siteId, acquireNow).run();

    const storeState = await db.prepare(
      `SELECT s.index_lease_token, s.index_cursor, COALESCE(s.accepted_seq, 0) AS accepted_seq,
              COALESCE(q.generation, 0) AS generation
       FROM catalog_store s
       LEFT JOIN catalog_store_seq q ON q.site_id = s.site_id
       WHERE s.site_id = ?`,
    ).bind(siteId).first<{ index_lease_token: string | null; index_cursor: string | null; accepted_seq: number; generation: number }>();

    if (!storeState || storeState.index_lease_token !== leaseToken) continue;

    try {
      const sliceNow = currentNow();
      const cursor = storeState.index_cursor;
      const firstPart = (await db.prepare(
        `SELECT ${PENDING_SELECT_COLS}
         FROM catalog_offer o
         LEFT JOIN catalog_vector v ON v.offer_id = o.offer_id
         WHERE o.site_id = ? AND ${IMMEDIATE_PENDING_SQL} AND o.offer_id > COALESCE(?, '')
         ORDER BY o.offer_id ASC
         LIMIT ?`,
      ).bind(siteId, cursor ?? '', sliceSize).all<PendingOfferRow>()).results ?? [];

      let wrapPart: PendingOfferRow[] = [];
      if (firstPart.length < sliceSize && cursor) {
        wrapPart = (await db.prepare(
          `SELECT ${PENDING_SELECT_COLS}
           FROM catalog_offer o
           LEFT JOIN catalog_vector v ON v.offer_id = o.offer_id
           WHERE o.site_id = ? AND ${IMMEDIATE_PENDING_SQL} AND o.offer_id <= ?
           ORDER BY o.offer_id ASC
           LIMIT ?`,
        ).bind(siteId, cursor, sliceSize - firstPart.length).all<PendingOfferRow>()).results ?? [];
      }
      const immediateRows = [...firstPart, ...wrapPart];

      const retryQuota = immediateRows.length > 0 ? Math.max(2, Math.floor(sliceSize / 4)) : sliceSize;
      const retryRows = (await db.prepare(
        `SELECT ${PENDING_SELECT_COLS}
         FROM catalog_vector v
         JOIN catalog_offer o ON o.offer_id = v.offer_id
         WHERE v.site_id = ?
           AND v.next_retry_at IS NOT NULL AND v.next_retry_at <= ?
           AND o.full_hash IS NOT NULL AND o.text_hash IS NOT NULL
           AND o.full_hash != o.text_hash
           AND v.content_hash = o.text_hash
           AND v.attempted_full_hash = o.full_hash
         ORDER BY v.next_retry_at ASC, o.offer_id ASC
         LIMIT ?`,
      ).bind(siteId, sliceNow, retryQuota).all<PendingOfferRow>()).results ?? [];

      const storeFenceWhere = `EXISTS (
          SELECT 1 FROM catalog_store s
          WHERE s.site_id = ? AND s.index_lease_token = ? AND s.index_lease_until >= ?
            AND COALESCE(s.accepted_seq, 0) = ?
        ) AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), 0) = ?`;
      const storeFenceArgsAt = (ts: number) => [siteId, leaseToken, ts, storeState.accepted_seq, siteId, storeState.generation];
      let leaseLost = false;
      let renewInFlight: Promise<boolean> | null = null;
      const renewThreshold = Math.max(1, Math.floor(leaseSeconds / 2));
      const renewLeaseIfNeeded = async (): Promise<boolean> => {
        if (leaseLost) return false;
        const ts = currentNow();
        if (ts > leaseUntil) {
          leaseLost = true;
          return false;
        }
        if (leaseUntil - ts > renewThreshold) return true;
        if (renewInFlight) return renewInFlight;
        renewInFlight = (async () => {
          try {
            const renewTs = currentNow();
            if (renewTs > leaseUntil) {
              leaseLost = true;
              return false;
            }
            const renewedUntil = renewTs + leaseSeconds;
            await db.prepare(
              `UPDATE catalog_store SET index_lease_until = ?
               WHERE site_id = ? AND index_lease_token = ? AND index_lease_until >= ?`,
            ).bind(renewedUntil, siteId, leaseToken, renewTs).run();
            const check = await db.prepare('SELECT index_lease_token, index_lease_until FROM catalog_store WHERE site_id = ?')
              .bind(siteId).first<{ index_lease_token: string | null; index_lease_until: number }>();
            if (check?.index_lease_token === leaseToken && check.index_lease_until >= renewedUntil) {
              leaseUntil = check.index_lease_until;
              return true;
            }
            leaseLost = true;
            return false;
          } finally {
            renewInFlight = null;
          }
        })();
        return renewInFlight;
      };

      // Handle any legacy pre-0005 rows whose hashes were null without re-embedding when already matching.
      const backfillStatements: D1PreparedStatement[] = [];
      const processedImmediateIds = new Set<string>();
      type PreparedWork = {
        row: PendingOfferRow;
        isImmediate: boolean;
        text: string;
        image: string | null;
        textHash: string;
        fullHash: string;
      };
      const workQueue: PreparedWork[] = [];

      const normalizeRow = async (row: PendingOfferRow, isImmediate: boolean) => {
        const computed = await computeOfferHashes({
          title: row.title, description: row.description, brand: row.brand,
          highlights: row.highlights, images: row.images,
        });
        if (row.full_hash === null || row.text_hash === null || row.full_hash !== computed.fullHash || row.text_hash !== computed.textHash) {
          const alreadyValid = row.content_hash === computed.fullHash;
          const ts = currentNow();
          backfillStatements.push(
            db.prepare(
              `UPDATE catalog_offer SET full_hash = ?, text_hash = ?, pending_since = CASE WHEN ? THEN NULL ELSE COALESCE(pending_since, ?) END
               WHERE offer_id = ? AND ${storeFenceWhere}`,
            ).bind(computed.fullHash, computed.textHash, alreadyValid ? 1 : 0, ts, row.offer_id, ...storeFenceArgsAt(ts)),
          );
          if (alreadyValid) {
            backfillStatements.push(
              db.prepare(
                `UPDATE catalog_vector SET site_id = ?, attempted_full_hash = ? WHERE offer_id = ? AND ${storeFenceWhere}`,
              ).bind(siteId, computed.fullHash, row.offer_id, ...storeFenceArgsAt(ts)),
            );
            if (isImmediate) processedImmediateIds.add(row.offer_id);
            return;
          }
        }
        workQueue.push({
          row, isImmediate, text: computed.text, image: computed.image,
          textHash: computed.textHash, fullHash: computed.fullHash,
        });
      };

      for (const row of immediateRows) await normalizeRow(row, true);
      for (const row of retryRows) await normalizeRow(row, false);
      if (backfillStatements.length) await db.batch(backfillStatements);

      let sliceProgress = backfillStatements.length > 0;
      if (workQueue.length > 0) {
        const maxEmbeds = Math.max(0, embeddingBudget - embeddingsUsed);
        // Fetch images with bounded concurrency, pre-reserved byte cap, and in-loop lease renewal.
        const effectiveImageBytesCap = Math.max(0, imageBytesCap);
        const perImageMaxBytes = Math.min(IMAGE_MAX_BYTES, effectiveImageBytesCap);
        let reservedImageBytes = 0;
        let retainedImageBytes = 0;
        let inFlightImageFetches = 0;
        let imageCapReached = false;
        const imageWaiters: (() => void)[] = [];
        const notifyImageWaiters = () => {
          while (imageWaiters.length) imageWaiters.shift()!();
        };
        const isAllowedImageUrl = (url: string): boolean => {
          try {
            const parsed = new URL(url);
            return parsed.protocol === 'https:' && !parsed.username && !parsed.password && !isReservedOrPrivateHostname(parsed.hostname);
          } catch {
            return false;
          }
        };
        type FetchedWork = PreparedWork & {
          queueIndex: number;
          picture: Picture | null;
          embeddedHash: string;
          nextRetryCount: number;
          nextRetryAt: number | null;
          failedImageUrl: string | null;
          needsEmbed: boolean;
        };
        const fetchedItems: FetchedWork[] = [];
        let workIdx = 0;
        const imageWorkers = Array.from({ length: Math.min(imageConcurrency, workQueue.length) }, async () => {
          while (true) {
            if (leaseLost || imageCapReached) break;
            if (nowMs() >= imageDeadlineMs) { stopReason = 'time_budget'; notifyImageWaiters(); break; }
            if (subrequestsUsed >= subrequestBudget) { stopReason = 'subrequest_budget'; notifyImageWaiters(); break; }
            if (workIdx >= workQueue.length) break;
            if (!(await renewLeaseIfNeeded())) { notifyImageWaiters(); break; }
            if (leaseLost || imageCapReached || workIdx >= workQueue.length) break;
            if (nowMs() >= imageDeadlineMs) { stopReason = 'time_budget'; notifyImageWaiters(); break; }
            if (subrequestsUsed >= subrequestBudget) { stopReason = 'subrequest_budget'; notifyImageWaiters(); break; }

            const peek = workQueue[workIdx]!;
            const fetchNow = currentNow();
            const preservedBackoff = Boolean(
              peek.isImmediate && peek.image && peek.row.failed_image_url === peek.image
              && peek.row.next_retry_at !== null && fetchNow < peek.row.next_retry_at,
            );
            const allowedHost = Boolean(peek.image && !preservedBackoff && isAllowedImageUrl(peek.image));
            const remainingImageMs = Number.isFinite(imageDeadlineMs) ? imageDeadlineMs - nowMs() : IMAGE_TIMEOUT_MS;

            if (allowedHost) {
              if (remainingImageMs <= 0) {
                stopReason = 'time_budget';
                notifyImageWaiters();
                break;
              }
              if (perImageMaxBytes <= 0 || retainedImageBytes + perImageMaxBytes > effectiveImageBytesCap) {
                imageCapReached = true;
                notifyImageWaiters();
                break;
              }
              if (reservedImageBytes + retainedImageBytes + perImageMaxBytes > effectiveImageBytesCap) {
                if (inFlightImageFetches > 0) {
                  await new Promise<void>(resolve => imageWaiters.push(resolve));
                  continue;
                }
                imageCapReached = true;
                notifyImageWaiters();
                break;
              }
            }

            const idx = workIdx++;
            const item = workQueue[idx]!;
            const existingRetryCount = item.row.retry_count ?? 0;
            let pictureResult: PictureResult | null = null;
            if (item.image) {
              if (preservedBackoff) {
                pictureResult = { retry: true };
              } else if (!allowedHost) {
                pictureResult = { retry: false };
              } else {
                subrequestsUsed += 1;
                const reservation = perImageMaxBytes;
                reservedImageBytes += reservation;
                inFlightImageFetches += 1;
                const photoTimeoutMs = Math.max(1, Math.min(IMAGE_TIMEOUT_MS, Math.floor(remainingImageMs)));
                try {
                  pictureResult = await fetchPicture(item.image, fetcher, perImageMaxBytes, photoTimeoutMs);
                } finally {
                  reservedImageBytes = Math.max(0, reservedImageBytes - reservation);
                  inFlightImageFetches -= 1;
                  if (pictureResult && 'picture' in pictureResult) retainedImageBytes += pictureResult.bytes;
                  notifyImageWaiters();
                }
                if (!(await renewLeaseIfNeeded())) { notifyImageWaiters(); break; }
              }
            }
            if (leaseLost) break;
            const picture = pictureResult && 'picture' in pictureResult ? pictureResult.picture : null;
            const transientFailure = Boolean(pictureResult && 'retry' in pictureResult && pictureResult.retry);
            const embeddedHash = picture ? item.fullHash : item.textHash;
            let nextRetryCount = 0;
            let nextRetryAt: number | null = null;
            let failedImageUrl: string | null = null;
            if (transientFailure && item.image) {
              if (preservedBackoff) {
                nextRetryCount = existingRetryCount;
                nextRetryAt = item.row.next_retry_at;
                failedImageUrl = item.image;
              } else {
                nextRetryCount = existingRetryCount + 1;
                nextRetryAt = fetchNow + retryBackoffSeconds(nextRetryCount, random);
                failedImageUrl = item.image;
              }
            }
            const needsEmbed = embeddedHash !== item.row.content_hash;
            fetchedItems.push({
              ...item, queueIndex: idx, picture, embeddedHash, nextRetryCount, nextRetryAt, failedImageUrl, needsEmbed,
            });
          }
        });
        await Promise.all(imageWorkers);

        if (!leaseLost) {
          // Preserve workQueue order (contiguous immediate prefix before retries), honoring embedding budget.
          fetchedItems.sort((a, b) => a.queueIndex - b.queueIndex);
          const retryStateUpdates: FetchedWork[] = [];
          const toEmbed: FetchedWork[] = [];
          for (const item of fetchedItems) {
            if (!item.needsEmbed) {
              retryStateUpdates.push(item);
            } else if (toEmbed.length < maxEmbeds) {
              toEmbed.push(item);
            } else {
              stopReason = 'embedding_budget';
            }
          }

          if (retryStateUpdates.length) {
            const ts = currentNow();
            const fenceArgs = storeFenceArgsAt(ts);
            const stmts: D1PreparedStatement[] = [];
            for (const item of retryStateUpdates) {
              stmts.push(
                db.prepare(
                  `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
                   SELECT staged_vector_id, ?, 'abandoned_stage', ?, ?, ?
                   FROM catalog_vector
                   WHERE offer_id = ? AND staged_vector_id IS NOT NULL AND ${storeFenceWhere}
                   ON CONFLICT(vector_id) DO UPDATE SET
                     reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
                     first_deleted_at = NULL`,
                ).bind(siteId, ts, ts, ts + TOMBSTONE_RECONCILE_WINDOW_S, item.row.offer_id, ...fenceArgs),
                db.prepare(
                  `UPDATE catalog_vector
                   SET attempted_full_hash = ?, failed_image_url = ?, retry_count = ?, next_retry_at = ?,
                       staged_vector_id = NULL, staged_lease_token = NULL, staged_at = NULL
                   WHERE offer_id = ? AND ${storeFenceWhere}`,
                ).bind(item.fullHash, item.failedImageUrl, item.nextRetryCount, item.nextRetryAt, item.row.offer_id, ...fenceArgs),
                db.prepare(`UPDATE catalog_offer SET pending_since = NULL WHERE offer_id = ? AND full_hash = ? AND ${storeFenceWhere}`)
                  .bind(item.row.offer_id, item.fullHash, ...fenceArgs),
              );
            }
            await db.batch(stmts);
            const updatedCheck = await db.prepare(
              `SELECT offer_id, attempted_full_hash FROM catalog_vector WHERE offer_id IN (SELECT value FROM json_each(?))`,
            ).bind(JSON.stringify(retryStateUpdates.map(item => item.row.offer_id)))
              .all<{ offer_id: string; attempted_full_hash: string | null }>();
            const updatedMap = new Map((updatedCheck.results ?? []).map(row => [row.offer_id, row.attempted_full_hash]));
            for (const item of retryStateUpdates) {
              if (updatedMap.get(item.row.offer_id) === item.fullHash) {
                sliceProgress = true;
                if (item.isImmediate) processedImmediateIds.add(item.row.offer_id);
              }
            }
          }

          if (toEmbed.length > 0 && nowMs() < deadlineMs && subrequestsUsed < subrequestBudget) {
            for (let start = 0; start < toEmbed.length; start += VECTOR_BATCH) {
              if (nowMs() >= deadlineMs) { stopReason = 'time_budget'; break; }
              if (subrequestsUsed >= subrequestBudget) { stopReason = 'subrequest_budget'; break; }
              if (embeddingsUsed >= embeddingBudget) { stopReason = 'embedding_budget'; break; }

              const slice = toEmbed.slice(start, start + Math.min(VECTOR_BATCH, embeddingBudget - embeddingsUsed));
              if (!slice.length) break;

              if (!(await renewLeaseIfNeeded())) break;
              const stageNow = currentNow();
              const stageFenceArgs = storeFenceArgsAt(stageNow);
              const staged = await Promise.all(slice.map(async item => ({
                item,
                stagedId: await stagedVectorId(siteId, item.row.offer_id, storeState.generation, storeState.accepted_seq, crypto.randomUUID()),
              })));

              // Stage in D1 before calling Workers AI or Vectorize, tombstoning any prior unpublished staged ID.
              const stageStatements: D1PreparedStatement[] = [];
              for (const entry of staged) {
                const offerFence = `${storeFenceWhere} AND EXISTS (SELECT 1 FROM catalog_offer o WHERE o.offer_id = ? AND o.full_hash = ?)`;
                const offerFenceArgs = [...stageFenceArgs, entry.item.row.offer_id, entry.item.fullHash];
                stageStatements.push(
                  db.prepare(
                    `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
                     SELECT staged_vector_id, ?, 'stale_stage', ?, ?, ?
                     FROM catalog_vector
                     WHERE offer_id = ? AND staged_vector_id IS NOT NULL AND ${offerFence}
                     ON CONFLICT(vector_id) DO UPDATE SET
                       reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
                       first_deleted_at = NULL`,
                  ).bind(siteId, stageNow, stageNow, stageNow + TOMBSTONE_RECONCILE_WINDOW_S, entry.item.row.offer_id, ...offerFenceArgs),
                  db.prepare(
                    `INSERT INTO catalog_vector (offer_id, site_id, vector_id, content_hash, staged_vector_id, staged_lease_token, staged_at)
                     SELECT ?, ?, ?, '', ?, ?, ? WHERE ${offerFence}
                     ON CONFLICT(offer_id) DO UPDATE SET
                       site_id = excluded.site_id,
                       staged_vector_id = excluded.staged_vector_id,
                       staged_lease_token = excluded.staged_lease_token,
                       staged_at = excluded.staged_at
                     WHERE ${offerFence}`,
                  ).bind(
                    entry.item.row.offer_id, siteId, `pending:${entry.stagedId}`, entry.stagedId, leaseToken, stageNow,
                    ...offerFenceArgs, ...offerFenceArgs,
                  ),
                );
              }
              await db.batch(stageStatements);

              const stagedCheck = await db.prepare(
                `SELECT offer_id, vector_id, staged_vector_id, staged_lease_token
                 FROM catalog_vector
                 WHERE offer_id IN (SELECT value FROM json_each(?))`,
              ).bind(JSON.stringify(staged.map(entry => entry.item.row.offer_id)))
                .all<{ offer_id: string; vector_id: string; staged_vector_id: string | null; staged_lease_token: string | null }>();
              const stagedMap = new Map((stagedCheck.results ?? []).map(row => [row.offer_id, row]));
              const ready = staged.filter(entry => {
                const current = stagedMap.get(entry.item.row.offer_id);
                return current?.staged_vector_id === entry.stagedId && current?.staged_lease_token === leaseToken;
              });
              if (!ready.length) break;

              subrequestsUsed += 1;
              const vectors = await meaning.embed(ready.map(entry => ({
                text: entry.item.text,
                ...(entry.item.picture ? { picture: entry.item.picture } : {}),
              })));
              embeddingsUsed += ready.length;

              const categories = await mapBounded(
                ready.map((_, idx) => idx),
                categoryConcurrency,
                async idx => {
                  if (!meaning.categories || subrequestsUsed >= subrequestBudget) return null;
                  subrequestsUsed += 1;
                  const top = (await meaning.categories.query(vectors[idx]!, { topK: 1, returnMetadata: 'all' })).matches[0];
                  const name = typeof top?.metadata?.name === 'string' ? top.metadata.name : '';
                  return top && name ? { id: top.id, name } : null;
                },
              );

              subrequestsUsed += 1;
              await meaning.products.upsert(ready.map((entry, idx) => ({
                id: entry.stagedId,
                values: vectors[idx]!,
                metadata: { site_id: siteId, hash: entry.item.embeddedHash },
              })));

              if (options.beforePublish) await options.beforePublish(siteId);

              // Atomic conditional publication fenced on live lease, generation, accepted_seq, offer hash, and staged attempt.
              const publishNow = currentNow();
              const publishFenceArgs = storeFenceArgsAt(publishNow);
              const publishStatements: D1PreparedStatement[] = [];
              for (const [idx, entry] of ready.entries()) {
                const category = categories[idx] ?? null;
                const publishFence = `${storeFenceWhere}
                  AND EXISTS (SELECT 1 FROM catalog_offer o WHERE o.offer_id = ? AND o.full_hash = ?)
                  AND staged_vector_id = ? AND staged_lease_token = ?`;
                const publishArgs = [...publishFenceArgs, entry.item.row.offer_id, entry.item.fullHash, entry.stagedId, leaseToken];

                publishStatements.push(
                  db.prepare(
                    `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
                     SELECT vector_id, ?, 'superseded', ?, ?, ?
                     FROM catalog_vector
                     WHERE offer_id = ? AND vector_id != ? AND vector_id NOT LIKE 'pending:%' AND ${publishFence}
                     ON CONFLICT(vector_id) DO UPDATE SET
                       reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
                       first_deleted_at = NULL`,
                  ).bind(siteId, publishNow, publishNow, publishNow, entry.item.row.offer_id, entry.stagedId, ...publishArgs),
                  db.prepare(
                    `UPDATE catalog_vector
                     SET site_id = ?, vector_id = ?, content_hash = ?,
                         category_id = ?, category_name = ?,
                         staged_vector_id = NULL, staged_lease_token = NULL, staged_at = NULL,
                         attempted_full_hash = ?, failed_image_url = ?, retry_count = ?, next_retry_at = ?
                     WHERE offer_id = ? AND ${publishFence}`,
                  ).bind(
                    siteId, entry.stagedId, entry.item.embeddedHash,
                    category?.id ?? null, category?.name ?? null,
                    entry.item.fullHash, entry.item.failedImageUrl, entry.item.nextRetryCount, entry.item.nextRetryAt,
                    entry.item.row.offer_id, ...publishArgs,
                  ),
                  db.prepare(
                    `UPDATE catalog_offer SET pending_since = NULL
                     WHERE offer_id = ? AND full_hash = ?
                       AND EXISTS (SELECT 1 FROM catalog_vector v WHERE v.offer_id = ? AND v.vector_id = ?)
                       AND ${storeFenceWhere}`,
                  ).bind(entry.item.row.offer_id, entry.item.fullHash, entry.item.row.offer_id, entry.stagedId, ...publishFenceArgs),
                );
              }
              await db.batch(publishStatements);

              // Verify publication; tombstone any staged IDs fenced out by a concurrent revision, expired lease, or takeover.
              const publishedCheck = await db.prepare(
                'SELECT offer_id, vector_id FROM catalog_vector WHERE offer_id IN (SELECT value FROM json_each(?))',
              ).bind(JSON.stringify(ready.map(entry => entry.item.row.offer_id)))
                .all<{ offer_id: string; vector_id: string }>();
              const publishedMap = new Map((publishedCheck.results ?? []).map(row => [row.offer_id, row.vector_id]));
              const orphanedStaged: string[] = [];
              for (const entry of ready) {
                if (publishedMap.get(entry.item.row.offer_id) === entry.stagedId) {
                  indexed += 1;
                  sliceProgress = true;
                  if (entry.item.isImmediate) processedImmediateIds.add(entry.item.row.offer_id);
                } else {
                  orphanedStaged.push(entry.stagedId);
                }
              }
              if (orphanedStaged.length) {
                const tombNow = currentNow();
                await db.batch(orphanedStaged.map(id => db.prepare(
                  `INSERT INTO catalog_vector_tombstone (vector_id, site_id, reason, created_at, not_before, reconcile_until)
                   VALUES (?, ?, 'fenced_stage', ?, ?, ?)
                   ON CONFLICT(vector_id) DO UPDATE SET
                     reconcile_until = MAX(catalog_vector_tombstone.reconcile_until, excluded.reconcile_until),
                     first_deleted_at = NULL`,
                ).bind(id, siteId, tombNow, tombNow, tombNow + TOMBSTONE_RECONCILE_WINDOW_S)));
              }
            }
          }
        }
      }

      if (!leaseLost) {
        // Advance the rotating cursor only up to the furthest contiguous processed immediate offer.
        let lastImmediate = storeState.index_cursor;
        for (const row of immediateRows) {
          if (!processedImmediateIds.has(row.offer_id)) break;
          lastImmediate = row.offer_id;
        }
        const remaining = await db.prepare(
          `SELECT 1 AS has_more FROM catalog_offer o
           LEFT JOIN catalog_vector v ON v.offer_id = o.offer_id
           WHERE o.site_id = ? AND ${IMMEDIATE_PENDING_SQL}
           LIMIT 1`,
        ).bind(siteId).first<{ has_more: number }>();

        const clearDirty = !remaining?.has_more;
        const finalNow = currentNow();
        await db.prepare(
          `UPDATE catalog_store
           SET last_indexed_at = ?,
               index_cursor = ?,
               index_dirty = CASE WHEN ? THEN 0 ELSE index_dirty END
           WHERE site_id = ? AND index_lease_token = ? AND index_lease_until >= ? AND COALESCE(accepted_seq, 0) = ?
             AND COALESCE((SELECT generation FROM catalog_store_seq WHERE site_id = ?), 0) = ?`,
        ).bind(
          finalNow, lastImmediate, clearDirty ? 1 : 0,
          siteId, leaseToken, finalNow, storeState.accepted_seq, siteId, storeState.generation,
        ).run();

        if (!clearDirty && sliceProgress && stopReason === 'complete') {
          queue.push({ ...candidate, last_indexed_at: finalNow, index_cursor: lastImmediate });
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failedStores.push({ siteId, error: message });
      const failNow = currentNow();
      await db.prepare(
        `UPDATE catalog_store
         SET last_indexed_at = ?, index_dirty = 1
         WHERE site_id = ? AND index_lease_token = ?`,
      ).bind(failNow, siteId, leaseToken).run().catch(() => undefined);
    } finally {
      await db.prepare(
        'UPDATE catalog_store SET index_lease_token = NULL, index_lease_until = 0 WHERE site_id = ? AND index_lease_token = ?',
      ).bind(siteId, leaseToken).run().catch(() => undefined);
    }
  }

  return { indexed, embeddingsUsed, subrequestsUsed, stopReason, failedStores };
}

/**
 * Legacy / direct store indexing helper. On 0005+ schemas it delegates to the
 * budgeted SQL-driven indexer scoped to `siteId` and drains tombstones; on older
 * pre-0005 schemas it runs the direct per-store path.
 */
export async function indexStore(
  db: D1Database,
  meaning: Meaning,
  siteId: string,
  fetcher: typeof fetch,
  now = Math.floor(Date.now() / 1000),
  schema?: CatalogSchema,
): Promise<number> {
  const resolved = schema ?? await probeCatalogSchema(db);
  if (resolved.hasIndexing) {
    await db.prepare('UPDATE catalog_store SET index_dirty = 1 WHERE site_id = ?').bind(siteId).run();
    let total = 0;
    while (true) {
      const pass = await indexCatalogBudgeted(db, meaning, fetcher, now, {
        siteIds: [siteId],
        embeddingBudget: 500,
        subrequestBudget: 2000,
      });
      total += pass.indexed;
      if (pass.stopReason === 'complete') break;
      if (pass.indexed === 0 && pass.embeddingsUsed === 0) break;
    }
    await drainTombstones(db, meaning, now);
    return total;
  }

  const offers = await db.prepare(`SELECT o.offer_id, o.title, o.description, o.brand, o.highlights, o.images, o.options, v.content_hash
    FROM catalog_offer o LEFT JOIN catalog_vector v ON v.offer_id = o.offer_id WHERE o.site_id = ?`).bind(siteId)
    .all<{ offer_id: string; title: string; description: string; brand: string | null; highlights: string; images: string; options: string; content_hash: string | null }>();
  const gone = await db.prepare(`SELECT v.offer_id, v.vector_id FROM catalog_vector v
    WHERE v.offer_id LIKE ? ESCAPE '\\' AND NOT EXISTS (SELECT 1 FROM catalog_offer o WHERE o.offer_id = v.offer_id)`)
    .bind(`${siteId.replace(/[\\%_]/g, '\\$&')}|%`).all<{ offer_id: string; vector_id: string }>();
  if (gone.results?.length) {
    await meaning.products.deleteByIds(gone.results.map(row => row.vector_id));
    await db.batch(gone.results.map(row => db.prepare('DELETE FROM catalog_vector WHERE offer_id = ?').bind(row.offer_id)));
  }
  const stale: { offerId: string; previousHash: string | null; hash: string; text: string; image: string | null }[] = [];
  for (const offer of offers.results ?? []) {
    const computed = await computeOfferHashes(offer);
    if (computed.fullHash !== offer.content_hash) {
      stale.push({ offerId: offer.offer_id, previousHash: offer.content_hash, hash: computed.fullHash, text: computed.text, image: computed.image });
    }
  }
  let indexed = 0;
  for (let start = 0; start < stale.length; start += VECTOR_BATCH) {
    const batch: { offerId: string; hash: string; input: EmbedInput }[] = [];
    for (const item of stale.slice(start, start + VECTOR_BATCH)) {
      const result = item.image ? await fetchPicture(item.image, fetcher) : null;
      const picture = result && 'picture' in result ? result.picture : null;
      const hash = result && 'retry' in result && result.retry ? await embeddingHash(item.text, null) : item.hash;
      if (hash !== item.previousHash) batch.push({ offerId: item.offerId, hash, input: { text: item.text, ...(picture ? { picture } : {}) } });
    }
    if (!batch.length) continue;
    const vectors = await meaning.embed(batch.map(item => item.input));
    const rows: { id: string; values: number[]; offerId: string; hash: string; category: { id: string; name: string } | null }[] = [];
    for (const [index, item] of batch.entries()) {
      const values = vectors[index]!;
      const top = meaning.categories ? (await meaning.categories.query(values, { topK: 1, returnMetadata: 'all' })).matches[0] : undefined;
      const name = typeof top?.metadata?.name === 'string' ? top.metadata.name : '';
      rows.push({
        id: `dko_${(await sha256(item.offerId)).slice(0, 32)}`, values, offerId: item.offerId, hash: item.hash,
        category: top && name ? { id: top.id, name } : null,
      });
    }
    await meaning.products.upsert(rows.map(row => ({ id: row.id, values: row.values, metadata: { site_id: siteId, hash: row.hash } })));
    await db.batch(rows.map(row => db.prepare(`INSERT INTO catalog_vector (offer_id, vector_id, content_hash, category_id, category_name) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(offer_id) DO UPDATE SET vector_id = excluded.vector_id, content_hash = excluded.content_hash,
        category_id = excluded.category_id, category_name = excluded.category_name`)
      .bind(row.offerId, row.id, row.hash, row.category?.id ?? null, row.category?.name ?? null)));
    indexed += batch.length;
  }
  return indexed;
}

/** A Shopify category id below the top level, as stores save it. */
const CATEGORY_ID = /^[a-z]{2}(?:-\d{1,4}){1,10}$/;

/**
 * The categories nearest in meaning to some words: a typed search such as "tee", or a
 * product's name and description for a suggestion. Best first, at most CATEGORY_MATCHES.
 */
export async function nearestCategories(meaning: Meaning, words: string): Promise<{ id: string; name: string }[]> {
  if (!meaning.categories) return [];
  const root = /^[a-z]{2}$/.test(words) ? await meaning.categories.getByIds([words]) : [];
  const found = root.length ? root : CATEGORY_ID.test(words) ? await meaning.categories.getByIds([words]) : (await meaning.categories.query(
    (await meaning.embed([{ text: queryText(words) }]))[0]!, { topK: CATEGORY_MATCHES, returnMetadata: 'all' })).matches;
  return found.flatMap(match => typeof match.metadata?.name === 'string' ? [{ id: match.id, name: match.metadata.name }] : []);
}

/** Every vector of a store that left the catalog (pre-0005 direct cleanup or 0005 tombstone + drain). */
export async function forgetStore(db: D1Database, meaning: Meaning, siteId: string, now = Math.floor(Date.now() / 1000), schema?: CatalogSchema): Promise<void> {
  const resolved = schema ?? await probeCatalogSchema(db);
  const likePattern = `${siteId.replace(/[\\%_]/g, '\\$&')}|%`;
  if (resolved.hasIndexing) {
    await db.batch([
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
    ]);
    await drainTombstones(db, meaning, now);
    return;
  }
  const rows = await db.prepare(`SELECT offer_id, vector_id FROM catalog_vector WHERE offer_id LIKE ? ESCAPE '\\'`)
    .bind(likePattern).all<{ offer_id: string; vector_id: string }>();
  if (!rows.results?.length) return;
  await meaning.products.deleteByIds(rows.results.map(row => row.vector_id));
  await db.batch(rows.results.map(row => db.prepare('DELETE FROM catalog_vector WHERE offer_id = ?').bind(row.offer_id)));
}

export type NearestProductsOptions = {
  now?: number;
  schema?: CatalogSchema;
  onRejected?: (count: number) => void;
};

/**
 * Products nearest in meaning to a vector, best first, as universal product ids.
 * On 0005+ schemas, candidates are hydrated against live D1 rows and rejected if
 * the store is stale, the candidate ID is not the active vector_id, or the vector's
 * embedded hash matches neither `full_hash` nor `text_hash`.
 */
export async function nearestProducts(
  db: D1Database,
  meaning: Meaning,
  vector: number[],
  topK = 100,
  options: NearestProductsOptions = {},
): Promise<string[]> {
  const found = await meaning.products.query(vector, { topK });
  const ids = found.matches.map(match => match.id);
  if (!ids.length) return [];
  const schema = options.schema ?? await probeCatalogSchema(db);
  const cutoff = options.now !== undefined ? options.now - FRESH_SECONDS : null;

  if (!schema.hasIndexing) {
    const sql = cutoff !== null
      ? `SELECT v.vector_id, o.upid FROM catalog_vector v
         JOIN catalog_offer o ON o.offer_id = v.offer_id
         JOIN catalog_store s ON s.site_id = o.site_id
         WHERE v.vector_id IN (SELECT value FROM json_each(?))
           AND s.validated_at IS NOT NULL AND s.validated_at >= ?`
      : `SELECT v.vector_id, o.upid FROM catalog_vector v
         JOIN catalog_offer o ON o.offer_id = v.offer_id
         WHERE v.vector_id IN (SELECT value FROM json_each(?))`;
    const rows = cutoff !== null
      ? await db.prepare(sql).bind(JSON.stringify(ids), cutoff).all<{ vector_id: string; upid: string }>()
      : await db.prepare(sql).bind(JSON.stringify(ids)).all<{ vector_id: string; upid: string }>();
    const upidOf = new Map((rows.results ?? []).map(row => [row.vector_id, row.upid]));
    const rejected = ids.filter(id => !upidOf.has(id)).length;
    if (rejected > 0) options.onRejected?.(rejected);
    return [...new Set(ids.flatMap(id => upidOf.get(id) ?? []))];
  }

  const sql = cutoff !== null
    ? `SELECT v.vector_id, v.content_hash, o.upid, o.full_hash, o.text_hash
       FROM catalog_vector v
       JOIN catalog_offer o ON o.offer_id = v.offer_id
       JOIN catalog_store s ON s.site_id = o.site_id
       WHERE v.vector_id IN (SELECT value FROM json_each(?))
         AND v.content_hash != ''
         AND s.validated_at IS NOT NULL AND s.validated_at >= ?`
    : `SELECT v.vector_id, v.content_hash, o.upid, o.full_hash, o.text_hash
       FROM catalog_vector v
       JOIN catalog_offer o ON o.offer_id = v.offer_id
       WHERE v.vector_id IN (SELECT value FROM json_each(?))
         AND v.content_hash != ''`;
  const rows = cutoff !== null
    ? await db.prepare(sql).bind(JSON.stringify(ids), cutoff).all<{ vector_id: string; content_hash: string; upid: string; full_hash: string | null; text_hash: string | null }>()
    : await db.prepare(sql).bind(JSON.stringify(ids)).all<{ vector_id: string; content_hash: string; upid: string; full_hash: string | null; text_hash: string | null }>();

  const rowByVectorId = new Map((rows.results ?? []).map(row => [row.vector_id, row]));
  const accepted: string[] = [];
  const seen = new Set<string>();
  let rejected = 0;

  for (const match of found.matches) {
    const row = rowByVectorId.get(match.id);
    if (!row) { rejected += 1; continue; }
    const metaHash = typeof match.metadata?.hash === 'string' ? match.metadata.hash : null;
    if (row.full_hash !== null && row.text_hash !== null) {
      const contentMatches = row.content_hash === row.full_hash || row.content_hash === row.text_hash;
      const metaMatches = metaHash === null || metaHash === row.full_hash || metaHash === row.text_hash;
      if (!contentMatches || !metaMatches) {
        rejected += 1;
        continue;
      }
    }
    if (!seen.has(row.upid)) {
      seen.add(row.upid);
      accepted.push(row.upid);
    }
  }
  if (rejected > 0) options.onRejected?.(rejected);
  return accepted;
}

/** The stored vector of a product, to find others like it. */
export async function productVector(
  db: D1Database,
  meaning: Meaning,
  upid: string,
  options: { now?: number; schema?: CatalogSchema } = {},
): Promise<number[] | null> {
  const schema = options.schema ?? await probeCatalogSchema(db);
  const cutoff = options.now !== undefined ? options.now - FRESH_SECONDS : null;
  const sql = cutoff !== null
    ? `SELECT v.vector_id, v.content_hash${schema.hasIndexing ? ', o.full_hash, o.text_hash' : ''}
       FROM catalog_vector v
       JOIN catalog_offer o ON o.offer_id = v.offer_id
       JOIN catalog_store s ON s.site_id = o.site_id
       WHERE o.upid = ? AND v.content_hash != '' AND s.validated_at IS NOT NULL AND s.validated_at >= ?
       ORDER BY o.price_min, o.offer_id LIMIT 1`
    : `SELECT v.vector_id, v.content_hash${schema.hasIndexing ? ', o.full_hash, o.text_hash' : ''}
       FROM catalog_vector v
       JOIN catalog_offer o ON o.offer_id = v.offer_id
       WHERE o.upid = ? AND v.content_hash != ''
       ORDER BY o.price_min, o.offer_id LIMIT 1`;
  const row = cutoff !== null
    ? await db.prepare(sql).bind(upid, cutoff).first<{ vector_id: string; content_hash: string; full_hash?: string | null; text_hash?: string | null }>()
    : await db.prepare(sql).bind(upid).first<{ vector_id: string; content_hash: string; full_hash?: string | null; text_hash?: string | null }>();
  if (!row) return null;
  if (schema.hasIndexing && row.full_hash && row.text_hash && row.content_hash !== row.full_hash && row.content_hash !== row.text_hash) {
    return null;
  }
  const values = (await meaning.products.getByIds([row.vector_id]))[0]?.values;
  return values ? Array.from(values) : null;
}

/** Two best-first lists as one, so a product found by words and by meaning rises (reciprocal rank fusion). */
export function fuseRanks(lists: string[][]): string[] {
  const score = new Map<string, number>();
  for (const list of lists) list.forEach((id, index) => score.set(id, (score.get(id) ?? 0) + 1 / (60 + index)));
  return [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([id]) => id);
}
