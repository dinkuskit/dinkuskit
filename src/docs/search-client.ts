import { searchDocs, type SearchArticle } from './search.ts';

export const DOCS_SEARCH_ENDPOINT = '/docs/search.json';
export const DOCS_SEARCH_LOADING_MESSAGE = 'Loading documentation search…';
export const DOCS_SEARCH_ERROR_MESSAGE = 'Search is temporarily unavailable. Try again to retry.';
export const DOCS_SEARCH_EMPTY_MESSAGE = 'No matching articles. Try product, checkout, or add-on.';

export type SearchFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>;

export interface SearchIndexLoader {
  peek(): SearchArticle[] | null;
  load(): Promise<SearchArticle[]>;
}

export interface SearchInputLike {
  value: string;
  focus(): void;
  select?: () => void;
  addEventListener(type: string, listener: (event: unknown) => void): void;
}

export interface SearchResultsLike {
  hidden: boolean | string;
  replaceChildren(...nodes: unknown[]): void;
  append(...nodes: unknown[]): void;
}

export interface SearchStatusLike {
  textContent: string | null;
}

export interface SearchVisibilityLike {
  hidden: boolean | string;
}

export interface SearchLinkLike {
  href: string;
  textContent: string | null;
}

export interface SearchElementLike {
  textContent: string | null;
  append(...nodes: unknown[]): void;
}

export interface SearchDocumentLike {
  activeElement?: unknown;
  createElement(tag: 'li'): SearchElementLike;
  createElement(tag: 'a'): SearchLinkLike;
  createElement(tag: 'span'): SearchElementLike;
  addEventListener(type: string, listener: (event: KeyboardShortcutEvent) => void): void;
}

export interface KeyboardShortcutEvent {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  defaultPrevented?: boolean;
  target?: unknown;
  preventDefault(): void;
}

export interface DocsSearchElements {
  input: SearchInputLike;
  results: SearchResultsLike;
  status: SearchStatusLike;
  nav: SearchVisibilityLike;
  search: SearchVisibilityLike;
}

export interface DocsSearchOptions {
  loader?: SearchIndexLoader;
  doc?: SearchDocumentLike;
  openDrawer?: () => void;
  isModalBlocked?: () => boolean;
}

function isSearchArticle(value: unknown): value is SearchArticle {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === 'string'
    && typeof record.title === 'string'
    && typeof record.summary === 'string'
    && typeof record.url === 'string'
    && record.url.startsWith('/')
    && !record.url.startsWith('//')
    && typeof record.text === 'string'
  );
}

/**
 * Deduplicates concurrent fetches of `/docs/search.json`, caches the resolved
 * index in memory, and clears rejected in-flight promises so transient errors
 * can retry cleanly.
 */
export function createSearchIndexLoader(
  fetcher: SearchFetcher = globalThis.fetch.bind(globalThis),
  endpoint = DOCS_SEARCH_ENDPOINT,
): SearchIndexLoader {
  let cached: SearchArticle[] | null = null;
  let inFlight: Promise<SearchArticle[]> | null = null;

  return {
    peek() {
      return cached;
    },
    load() {
      if (cached !== null) return Promise.resolve(cached);
      if (inFlight !== null) return inFlight;

      let responsePromise: Promise<Pick<Response, 'ok' | 'status' | 'json'>>;
      try {
        responsePromise = Promise.resolve(fetcher(endpoint, { headers: { accept: 'application/json' } }));
      } catch (error) {
        return Promise.reject(error);
      }

      const request = responsePromise
        .then(async response => {
          if (!response.ok) {
            throw new Error(`Docs search index failed: HTTP ${response.status}`);
          }
          const payload: unknown = await response.json();
          if (!Array.isArray(payload) || !payload.every(isSearchArticle)) {
            throw new Error('Docs search index response is invalid');
          }
          cached = payload;
          return cached;
        })
        .finally(() => {
          if (inFlight === request) inFlight = null;
        });

      inFlight = request;
      return request;
    },
  };
}

function isEditableTarget(target: unknown): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as {
    tagName?: string;
    isContentEditable?: boolean;
    closest?: (selector: string) => unknown;
  };
  if (el.isContentEditable) return true;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (typeof el.closest === 'function') {
    return Boolean(el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]'));
  }
  return false;
}

function isSearchShortcut(event: KeyboardShortcutEvent): boolean {
  if (event.defaultPrevented) return false;
  const isSlash = event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditableTarget(event.target);
  const isCommandK = (Boolean(event.metaKey) || Boolean(event.ctrlKey))
    && !event.altKey
    && !event.shiftKey
    && event.key.toLowerCase() === 'k';
  return isSlash || isCommandK;
}

/**
 * Progressive-enhancement controller for docs search. Reveals the search box,
 * lazy-loads `/docs/search.json` only on interaction (focus, input, or `/` /
 * `Cmd+K` / `Ctrl+K`), and recovers cleanly after transient fetch errors.
 */
export function initDocsSearch(
  elements: DocsSearchElements,
  options: DocsSearchOptions = {},
): { loader: SearchIndexLoader } {
  const { input, results, status, nav, search } = elements;
  const loader = options.loader ?? createSearchIndexLoader();
  const doc = options.doc ?? (document as unknown as SearchDocumentLike);

  let renderSeq = 0;
  let lastFailed = false;

  const renderMatches = (data: SearchArticle[], query: string) => {
    results.replaceChildren();
    const matches = searchDocs(data, query);
    results.hidden = matches.length === 0;
    status.textContent = matches.length
      ? `${matches.length} article${matches.length === 1 ? '' : 's'} found`
      : DOCS_SEARCH_EMPTY_MESSAGE;
    for (const item of matches) {
      const li = doc.createElement('li');
      const link = doc.createElement('a');
      const summary = doc.createElement('span');
      link.href = item.url;
      link.textContent = item.title;
      summary.textContent = item.summary;
      li.append(link, summary);
      results.append(li);
    }
  };

  const renderQuery = async () => {
    const seq = ++renderSeq;
    const query = input.value.trim();
    results.replaceChildren();
    nav.hidden = query.length > 0;
    results.hidden = true;
    if (!query) {
      status.textContent = '';
      return;
    }

    const cached = loader.peek();
    if (cached) {
      lastFailed = false;
      renderMatches(cached, query);
      return;
    }

    status.textContent = DOCS_SEARCH_LOADING_MESSAGE;
    try {
      const data = await loader.load();
      lastFailed = false;
      if (seq !== renderSeq) return;
      const latestQuery = input.value.trim();
      if (!latestQuery) {
        nav.hidden = false;
        results.hidden = true;
        results.replaceChildren();
        status.textContent = '';
        return;
      }
      renderMatches(data, latestQuery);
    } catch {
      lastFailed = true;
      if (seq !== renderSeq) return;
      results.replaceChildren();
      results.hidden = true;
      status.textContent = DOCS_SEARCH_ERROR_MESSAGE;
    }
  };

  const warmOrRetry = async () => {
    if (input.value.trim()) {
      await renderQuery();
      return;
    }
    if (loader.peek()) {
      lastFailed = false;
      return;
    }
    const seq = renderSeq;
    try {
      await loader.load();
      lastFailed = false;
      if (seq === renderSeq && !input.value.trim() && status.textContent === DOCS_SEARCH_ERROR_MESSAGE) {
        status.textContent = '';
      }
    } catch {
      lastFailed = true;
      if (seq === renderSeq && (!input.value.trim() || doc.activeElement === input)) {
        status.textContent = DOCS_SEARCH_ERROR_MESSAGE;
      }
    }
  };

  search.hidden = false;

  input.addEventListener('focus', () => {
    if (!loader.peek()) void warmOrRetry();
  });

  input.addEventListener('click', () => {
    if (!loader.peek() && lastFailed) void warmOrRetry();
  });

  input.addEventListener('input', () => {
    void renderQuery();
  });

  input.addEventListener('search', () => {
    if (!loader.peek() && input.value.trim()) void renderQuery();
  });

  doc.addEventListener('keydown', event => {
    if (!isSearchShortcut(event)) return;
    if (options.isModalBlocked?.()) return;
    event.preventDefault();
    options.openDrawer?.();
    input.focus();
    if (input.value) input.select?.();
    if (!loader.peek()) void warmOrRetry();
  });

  return { loader };
}
