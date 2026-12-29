import { getEmDashEntry } from 'emdash';
import { readStoredPage, type StoredPageResult } from './stored-content.ts';

/**
 * Loads a CMS page entry in the top-level Astro route frontmatter and applies
 * its unavailable HTTP status (503) before streaming starts.
 */
export async function loadContentPage(
  slug: string,
  response?: { status?: number },
): Promise<StoredPageResult> {
  const { entry } = await getEmDashEntry('pages', slug);
  const loaded = readStoredPage(entry);
  if (!loaded.available && response) response.status = loaded.status;
  return loaded;
}
