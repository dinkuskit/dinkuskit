import { getEmDashCollection, type CollectionResult } from 'emdash';
import { selectArticles, type DocArticle, type DocsEntry } from './catalog.ts';
import { docsSite } from './site.ts';

/** The EmDash collection the seed defines. */
export const DOCS_COLLECTION = 'docs';

export type DocsCollectionLoader = (
  collection: string,
  filter: { status: 'published' | 'draft' },
) => Promise<Pick<CollectionResult<Record<string, unknown>>, 'entries' | 'error'>>;

function isDevBuild(): boolean {
  return typeof import.meta.env !== 'undefined' && Boolean(import.meta.env.DEV);
}

async function load(
  status: 'published' | 'draft',
  getCollection: DocsCollectionLoader = getEmDashCollection,
) {
  const { entries, error } = await getCollection(DOCS_COLLECTION, { status });
  // A site without the collection yet has no docs.
  return error ? [] : (entries as unknown as DocsEntry[]);
}

export async function loadPublicDocs(
  getCollection: DocsCollectionLoader = getEmDashCollection,
): Promise<DocArticle[]> {
  return selectArticles(docsSite, await load('published', getCollection));
}

export async function loadVisibleDocs(
  dev: boolean,
  getCollection: DocsCollectionLoader = getEmDashCollection,
): Promise<DocArticle[]> {
  if (!dev) return loadPublicDocs(getCollection);
  const [published, draft] = await Promise.all([
    load('published', getCollection),
    load('draft', getCollection),
  ]);
  return selectArticles(docsSite, [...published, ...draft], true);
}

export async function getPublicDocs(): Promise<DocArticle[]> {
  return loadPublicDocs(getEmDashCollection);
}

// There is deliberately no request parameter or deployment environment override.
// Draft previews exist only in Astro's local development server.
export async function getVisibleDocs(): Promise<DocArticle[]> {
  return loadVisibleDocs(isDevBuild(), getEmDashCollection);
}

/**
 * Reports whether any visible docs articles exist for the current environment.
 *
 * EmDash 1.7.1 `getEmDashCollection` always selects all columns (`SELECT *, ...`),
 * buckets `limit < 10` up to 10 (SQL `LIMIT 11`), and runs before `selectArticles`
 * checks `title`, `section`, and `Array.isArray(body)` on the application side.
 * Because EmDash lacks a supported bounded query preserving `selectArticles`
 * visibility, production falls back to a single `getPublicDocs()` read per request
 * and DEV retains draft-inclusive visibility.
 */
export async function checkVisibleDocs(
  dev: boolean,
  getCollection: DocsCollectionLoader = getEmDashCollection,
): Promise<boolean> {
  return (await loadVisibleDocs(dev, getCollection)).length > 0;
}

export async function hasVisibleDocs(): Promise<boolean> {
  return (await getVisibleDocs()).length > 0;
}
