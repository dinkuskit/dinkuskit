import { fuseRanks } from './meaning.ts';
import { FRESH_SECONDS } from './schema.ts';
import { toProduct, type OfferRow, type UcpProduct, type VariantFilter } from './ucp.ts';

/**
 * Finding products (GrillTrack agent-catalog-ranking-20261113): best match first,
 * only products that can be bought now unless the agent asks otherwise, no paid
 * placement and no cap per store.
 */
export const DEFAULT_LIMIT = 10, MAX_LIMIT = 50, MAX_DEPTH = 1000, MAX_LOOKUP_IDS = 50;

const OFFER_COLUMNS = `o.offer_id, o.upid, o.upid_basis, o.site_id, o.store_product_id, o.title, o.description, o.url, o.brand, o.gtin, o.mpn,
  o.images, o.options, o.variants, o.highlights, o.price_min, o.price_max, o.currency, o.sellable, o.updated_at,
  s.site_origin, s.store_name, s.policies, COALESCE(o.category_id, cv.category_id) AS category_id,
  CASE WHEN o.category_id IS NULL THEN cv.category_name ELSE o.category_name END AS category_name, o.category_id IS NULL AS category_inferred`;
/** The store's own category, or else the one the catalog worked out (agent-catalog-store-category-20261124). */
const CATEGORY = 'COALESCE(o.category_id, cv.category_id)';
const OFFER_SOURCE = `catalog_offer o JOIN catalog_store s ON s.site_id = o.site_id LEFT JOIN catalog_vector cv ON cv.offer_id = o.offer_id`;
const CANDIDATE_LIMIT = 300;

export type SearchInput = {
  query?: string;
  available: boolean;
  priceMin?: number;
  priceMax?: number;
  shops?: string[];
  /** Shopify Standard Product Taxonomy ids; a category also matches everything beneath it. */
  categories?: string[];
  /** Products never to return, such as the one a "similar to this" search started from. */
  exclude?: string[];
  limit: number;
  offset: number;
  /** Optional epoch seconds to enforce live row freshness independent of cron cleanup. */
  now?: number;
};
export type SearchOutput = { products: UcpProduct[]; hasNextPage: boolean; nextOffset: number; totalCount: number };

/** Words from the shopper's request as a full-text query; nothing they type reaches the query language. */
export function matchExpression(query: string): string | null {
  const words = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [])].slice(0, 12);
  return words.length ? words.map(word => `"${word}"`).join(' OR ') : null;
}

async function rowsForUpids(db: D1Database, upids: string[], now?: number): Promise<Map<string, OfferRow[]>> {
  const grouped = new Map<string, OfferRow[]>();
  if (!upids.length) return grouped;
  const freshClause = now !== undefined ? ' AND s.validated_at IS NOT NULL AND s.validated_at >= ?' : '';
  const sql = `SELECT ${OFFER_COLUMNS} FROM ${OFFER_SOURCE}
    WHERE o.upid IN (SELECT value FROM json_each(?))${freshClause} ORDER BY o.price_min, o.offer_id`;
  const rows = now !== undefined
    ? await db.prepare(sql).bind(JSON.stringify(upids), now - FRESH_SECONDS).all<OfferRow>()
    : await db.prepare(sql).bind(JSON.stringify(upids)).all<OfferRow>();
  for (const row of rows.results ?? []) grouped.set(row.upid, [...(grouped.get(row.upid) ?? []), row]);
  return grouped;
}

/**
 * `nearest` is the best-first list of products closest in meaning (or in looks) to the
 * request, when the catalog has one. Words and meaning are then ranked together.
 */
export async function searchCatalog(db: D1Database, input: SearchInput, nearest?: string[]): Promise<SearchOutput> {
  const where: string[] = [], values: unknown[] = [];
  const match = input.query ? matchExpression(input.query) : null;
  const empty = { products: [], hasNextPage: false, nextOffset: input.offset, totalCount: 0 };
  if (input.query && !match && !nearest) return empty;
  if (input.available) where.push('o.sellable = 1');
  if (input.priceMin !== undefined || input.priceMax !== undefined) {
    // An offer's min/max may straddle the budget without any member inside it.
    // The member in budget must also be buyable when availability is requested.
    const member: string[] = [];
    if (input.available) member.push("json_extract(v.value, '$.sellable') = 1");
    if (input.priceMin !== undefined) { member.push("json_extract(v.value, '$.priceMinor') >= ?"); values.push(input.priceMin); }
    if (input.priceMax !== undefined) { member.push("json_extract(v.value, '$.priceMinor') <= ?"); values.push(input.priceMax); }
    where.push(`EXISTS (SELECT 1 FROM json_each(o.variants) v WHERE ${member.join(' AND ')})`);
  }
  // Each list travels as one JSON value read with json_each, so however long a supported
  // list is, a statement never nears D1's limit of 100 bound values.
  if (input.shops?.length) { where.push('o.site_id IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify(input.shops)); }
  if (input.exclude?.length) { where.push('o.upid NOT IN (SELECT value FROM json_each(?))'); values.push(JSON.stringify(input.exclude)); }
  if (input.categories?.length) {
    where.push(`EXISTS (SELECT 1 FROM json_each(?) AS c WHERE ${CATEGORY} = c.value
      OR ${CATEGORY} LIKE replace(replace(replace(c.value, '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '-%' ESCAPE '\\')`);
    values.push(JSON.stringify(input.categories));
  }
  if (input.now !== undefined) { where.push('s.validated_at IS NOT NULL AND s.validated_at >= ?'); values.push(input.now - FRESH_SECONDS); }
  const filter = where.length ? `AND ${where.join(' AND ')}` : '';
  const source = 'catalog_offer o JOIN catalog_store s ON s.site_id = o.site_id LEFT JOIN catalog_vector cv ON cv.offer_id = o.offer_id';
  // The title counts most, then the brand, then the description.
  const byWords = `SELECT o.upid AS upid, MIN(hit.score) AS score
    FROM (SELECT offer_id, bm25(catalog_text, 0.0, 8.0, 4.0, 1.0) AS score FROM catalog_text WHERE catalog_text MATCH ? LIMIT 5000) hit
    JOIN catalog_offer o ON o.offer_id = hit.offer_id JOIN catalog_store s ON s.site_id = o.site_id LEFT JOIN catalog_vector cv ON cv.offer_id = o.offer_id
    WHERE 1 = 1 ${filter} GROUP BY o.upid ORDER BY score, o.upid`;
  const newest = `SELECT o.upid AS upid, MAX(o.updated_at) AS score FROM ${source} WHERE 1 = 1 ${filter} GROUP BY o.upid ORDER BY score DESC, o.upid`;

  let upids: string[], totalCount: number, more: boolean;
  if (nearest) {
    const words = match
      ? ((await db.prepare(`${byWords} LIMIT ?`).bind(match, ...values, CANDIDATE_LIMIT).all<{ upid: string }>()).results ?? []).map(row => row.upid)
      : [];
    const kept = nearest.length
      ? new Set(((await db.prepare(`SELECT DISTINCT o.upid AS upid FROM ${source} WHERE o.upid IN (SELECT value FROM json_each(?)) ${filter}`)
          .bind(JSON.stringify(nearest), ...values).all<{ upid: string }>()).results ?? []).map(row => row.upid))
      : new Set<string>();
    const ranked = fuseRanks([words, nearest.filter(upid => kept.has(upid))]);
    totalCount = ranked.length;
    upids = ranked.slice(input.offset, input.offset + input.limit);
    more = ranked.length > input.offset + input.limit;
  } else {
    const ranked = match ? byWords : newest, bound = match ? [match, ...values] : values;
    totalCount = (await db.prepare(`SELECT COUNT(*) AS total FROM (${ranked})`).bind(...bound).first<{ total: number }>())?.total ?? 0;
    const page = ((await db.prepare(`${ranked} LIMIT ? OFFSET ?`).bind(...bound, input.limit + 1, input.offset).all<{ upid: string }>()).results ?? []).map(row => row.upid);
    upids = page.slice(0, input.limit);
    more = page.length > input.limit;
  }
  const grouped = await rowsForUpids(db, upids, input.now);
  const products = upids.flatMap(upid => toProduct(grouped.get(upid) ?? [], { available: input.available }) ?? []);
  const nextOffset = input.offset + input.limit;
  return { products, hasNextPage: more && nextOffset < MAX_DEPTH, nextOffset, totalCount };
}

/** The universal product id behind a product id, variant id or product page address. */
export async function resolveUpid(db: D1Database, id: string, now?: number): Promise<string | null> {
  const freshJoin = now !== undefined ? ' JOIN catalog_store s ON s.site_id = o.site_id' : '';
  const freshWhere = now !== undefined ? ' AND s.validated_at IS NOT NULL AND s.validated_at >= ?' : '';
  if (id.startsWith('dkp_')) {
    const sql = `SELECT o.upid FROM catalog_offer o${freshJoin} WHERE o.upid = ?${freshWhere} LIMIT 1`;
    const row = now !== undefined
      ? await db.prepare(sql).bind(id, now - FRESH_SECONDS).first<{ upid: string }>()
      : await db.prepare(sql).bind(id).first<{ upid: string }>();
    return row?.upid ?? null;
  }
  if (id.startsWith('dkv_')) {
    const sql = `SELECT o.upid FROM catalog_variant v JOIN catalog_offer o ON o.offer_id = v.offer_id${freshJoin} WHERE v.variant_id = ?${freshWhere}`;
    const row = now !== undefined
      ? await db.prepare(sql).bind(id, now - FRESH_SECONDS).first<{ upid: string }>()
      : await db.prepare(sql).bind(id).first<{ upid: string }>();
    return row?.upid ?? null;
  }
  if (/^https:\/\//.test(id)) {
    const cleanUrl = id.split(/[?#]/)[0];
    const sql = `SELECT o.upid FROM catalog_offer o${freshJoin} WHERE o.url = ?${freshWhere} LIMIT 1`;
    const row = now !== undefined
      ? await db.prepare(sql).bind(cleanUrl, now - FRESH_SECONDS).first<{ upid: string }>()
      : await db.prepare(sql).bind(cleanUrl).first<{ upid: string }>();
    return row?.upid ?? null;
  }
  return null;
}

export type LookupOutput = { products: UcpProduct[]; notFound: string[] };

/** Products for universal product ids, variant ids, or a listed store's product page address. */
export async function lookupCatalog(db: D1Database, ids: string[], filters: VariantFilter, now?: number): Promise<LookupOutput> {
  const wanted = new Map<string, { id: string; match: 'exact' | 'featured' }[]>(), notFound: string[] = [], order: string[] = [];
  const note = (upid: string, id: string, match: 'exact' | 'featured') => {
    if (!wanted.has(upid)) { wanted.set(upid, []); order.push(upid); }
    wanted.get(upid)!.push({ id, match });
  };
  for (const id of ids) {
    const upid = await resolveUpid(db, id, now);
    if (upid) note(upid, id, id.startsWith('dkv_') ? 'exact' : 'featured'); else notFound.push(id);
  }
  const grouped = await rowsForUpids(db, order, now);
  const products: UcpProduct[] = [];
  for (const upid of order) {
    const product = toProduct(grouped.get(upid) ?? [], filters);
    const inputs = wanted.get(upid) ?? [];
    if (!product) { notFound.push(...inputs.map(input => input.id)); continue; }
    const exact = new Set(inputs.filter(input => input.match === 'exact').map(input => input.id));
    // An eligible sibling does not satisfy an exact variant filtered out above.
    for (const id of exact) if (!product.variants.some(variant => variant.id === id)) notFound.push(id);
    const featured = inputs.filter(input => input.match === 'featured');
    const lead = product.variants.find(variant => variant.availability.available) ?? product.variants[0];
    product.variants = product.variants.map(variant => {
      const own = [
        ...(exact.has(variant.id) ? [{ id: variant.id, match: 'exact' as const }] : []),
        ...(variant === lead ? featured : []),
      ];
      return own.length ? { ...variant, inputs: own } : variant;
    }).filter(variant => !exact.size || featured.length || variant.inputs);
    if (product.variants.length) products.push(product);
  }
  return { products, notFound };
}
