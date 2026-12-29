import { listListedStores } from './listing.ts';
import { agentProfile, handleRpc } from './mcp.ts';
import { nearestCategories, TAXONOMY, TAXONOMY_VERSION, workersAiEmbedder, type Meaning, type VectorStore } from './meaning.ts';
import { recheckStores, refreshCatalog } from './sync.ts';
import { LOOKUP_CAPABILITY, SEARCH_CAPABILITY, UCP_VERSION } from './ucp.ts';

/**
 * catalog.dinkuskit.com: one catalog across every listed DinkusKit store, for shoppers'
 * AI agents. It reads each listed store's public feed, answers UCP's catalog tools, and
 * never holds a cart or takes money (GrillTrack agent-catalog-*-20261113).
 */
type RateLimit = { limit(input: { key: string }): Promise<{ success: boolean }> };
export type CatalogEnv = {
  CATALOG_DB: D1Database;
  MERCHANT_DB: D1Database;
  /** Workers AI and the two search indexes: products, and Shopify's category list. Without them the catalog answers by words only. */
  AI?: { run(model: string, input: unknown): Promise<unknown> };
  PRODUCT_INDEX?: VectorStore;
  CATEGORY_INDEX?: VectorStore;
  /** Space-separated store addresses that are never listed, such as the playground. */
  CATALOG_EXCLUDED_ORIGINS?: string;
  /** Space-separated addresses of test-mode stores listed anyway, so the operator can try the catalog before a store goes live. */
  CATALOG_TEST_STORE_ORIGINS?: string;
  /** Agents that name themselves: 5 requests a second per address. */
  NAMED_AGENT_LIMIT?: RateLimit;
  /** Agents that do not: a low limit per address. */
  UNNAMED_AGENT_LIMIT?: RateLimit;
};

export function meaningFor(env: CatalogEnv): Meaning | undefined {
  return env.AI && env.PRODUCT_INDEX ? { embed: workersAiEmbedder(env.AI), products: env.PRODUCT_INDEX, categories: env.CATEGORY_INDEX } : undefined;
}

const MCP_PATH = '/api/ucp/mcp', CATEGORIES_PATH = '/api/categories', MAX_BODY_BYTES = 12 * 1024 * 1024, MAX_CATEGORY_WORDS = 2000;
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
});

function profile(origin: string) {
  return {
    ucp: {
      version: UCP_VERSION,
      services: {
        'dev.ucp.shopping': [{
          version: UCP_VERSION, spec: `https://ucp.dev/${UCP_VERSION}/specification/overview`, transport: 'mcp',
          schema: `https://ucp.dev/${UCP_VERSION}/services/shopping/mcp.openrpc.json`, endpoint: `${origin}${MCP_PATH}`,
        }],
      },
      capabilities: {
        [SEARCH_CAPABILITY]: [{ version: UCP_VERSION, spec: `https://ucp.dev/${UCP_VERSION}/specification/shopping/catalog/search`, schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/catalog_search.json` }],
        [LOOKUP_CAPABILITY]: [{ version: UCP_VERSION, spec: `https://ucp.dev/${UCP_VERSION}/specification/shopping/catalog/lookup`, schema: `https://ucp.dev/${UCP_VERSION}/schemas/shopping/catalog_lookup.json` }],
      },
      payment_handlers: {},
    },
  };
}

const origins = (value: string | undefined) => (value ?? '').split(/\s+/).filter(Boolean);
const listed = (env: CatalogEnv) => listListedStores(env.MERCHANT_DB, origins(env.CATALOG_EXCLUDED_ORIGINS), origins(env.CATALOG_TEST_STORE_ORIGINS));

export async function handleRequest(request: Request, env: CatalogEnv, fetcher: typeof fetch = fetch): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/.well-known/ucp' && request.method === 'GET') return json(200, profile(url.origin), { 'cache-control': 'public, max-age=300' });
  if (url.pathname === CATEGORIES_PATH) return categories(request, url, env);
  if (url.pathname !== MCP_PATH) return json(404, { error: 'not_found' });
  if (request.method !== 'POST') return json(405, { error: 'method_not_allowed' }, { allow: 'POST' });
  if (Number(request.headers.get('content-length') ?? '0') > MAX_BODY_BYTES) return json(413, { error: 'request_too_large' });
  let body: unknown;
  try { body = await request.json(); } catch { return json(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
  if (Array.isArray(body)) return json(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Send one request at a time' } });
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown', named = agentProfile(body);
  // The profile an agent sends is not checked, so it only chooses the limit; both limits count by address alone.
  const limiter = named ? env.NAMED_AGENT_LIMIT : env.UNNAMED_AGENT_LIMIT;
  if (limiter && !(await limiter.limit({ key: address })).success) {
    return json(429, { jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Too many requests. Slow down, or name your agent with meta["ucp-agent"].profile for a higher limit.' } }, { 'retry-after': '10' });
  }
  const now = Math.floor(Date.now() / 1000);
  const answer = await handleRpc(env.CATALOG_DB, body, meaningFor(env), {
    now, live: async siteIds => recheckStores(env.CATALOG_DB, await listed(env), siteIds, fetcher, now),
  });
  return answer ? json(200, answer) : new Response(null, { status: 202 });
}

/**
 * GET /api/categories?q=words: Shopify Standard Product Taxonomy categories nearest in
 * meaning to the words, best first. A store's Product category box uses it to search the
 * list and to suggest a category from a product's name and description
 * (template-product-category-pick-20261124). It reads only the public list, keeps nothing
 * it is sent, and shares the unnamed agents' limit.
 */
async function categories(request: Request, url: URL, env: CatalogEnv): Promise<Response> {
  if (request.method !== 'GET') return json(405, { error: 'method_not_allowed' }, { allow: 'GET' });
  const words = (url.searchParams.get('q') ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words) return json(400, { error: 'missing_q' });
  if (words.length > MAX_CATEGORY_WORDS) return json(413, { error: 'q_too_long' });
  const meaning = meaningFor(env);
  if (!meaning?.categories) return json(503, { error: 'categories_unavailable' });
  const address = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (env.UNNAMED_AGENT_LIMIT && !(await env.UNNAMED_AGENT_LIMIT.limit({ key: address })).success) {
    return json(429, { error: 'too_many_requests' }, { 'retry-after': '10' });
  }
  try {
    return json(200, { taxonomy: TAXONOMY, version: TAXONOMY_VERSION, categories: await nearestCategories(meaning, words) });
  } catch {
    return json(503, { error: 'categories_unavailable' });
  }
}

export default {
  fetch: (request: Request, env: CatalogEnv) => handleRequest(request, env),
  async scheduled(_controller: unknown, env: CatalogEnv) {
    await refreshCatalog(env.CATALOG_DB, await listed(env), fetch, Math.floor(Date.now() / 1000), meaningFor(env), {
      onSummary(summary) {
        console.log(JSON.stringify({ event: 'catalog_cron_run', ...summary }));
        if (summary.warnings.length) {
          console.warn(JSON.stringify({
            event: 'catalog_cron_warning',
            warnings: summary.warnings,
            maxValidationAgeSec: summary.maxValidationAgeSec,
            ...(summary.indexFailedStores.length ? { indexFailedStores: summary.indexFailedStores } : {}),
          }));
        }
      },
    });
  },
};
