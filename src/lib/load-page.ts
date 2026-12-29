import { getEmDashEntry } from 'emdash';
import { loadSiteShell, type SiteShellData } from './site-shell.ts';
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

/**
 * Overlaps a CMS page load with the request-scoped site shell load while
 * preserving pre-streaming 503 status and page-outcome error precedence.
 */
export async function loadContentPageWithShell(
  slug: string,
  response: { status?: number } | undefined,
  locals: object | undefined,
  deps?: {
    loadPage?: (slug: string, response?: { status?: number }) => Promise<StoredPageResult>;
    loadShell?: (locals: object | undefined) => Promise<SiteShellData>;
  },
): Promise<{ loaded: StoredPageResult; shell: SiteShellData }> {
  const loadPage = deps?.loadPage ?? loadContentPage;
  const loadShell = deps?.loadShell ?? loadSiteShell;

  const shellPromise = (() => {
    try {
      return loadShell(locals);
    } catch (error) {
      return Promise.reject(error);
    }
  })();
  shellPromise.catch(() => {});

  const loaded = await loadPage(slug, response);
  const shell = await shellPromise;
  return { loaded, shell };
}

/**
 * Resolves cookie-backed merchant login before starting speculative CMS work
 * on `/start`, then overlaps the page and shell loads concurrently.
 */
export async function loadStartPage(options: {
  request: Request;
  response?: { status?: number };
  locals: object | undefined;
  resolveSignedInAs: (request: Request) => Promise<string | null>;
  loadPage?: (slug: string, response?: { status?: number }) => Promise<StoredPageResult>;
  loadShell?: (locals: object | undefined) => Promise<SiteShellData>;
}): Promise<{ signedInAs: string | null; loaded: StoredPageResult; shell: SiteShellData }> {
  let signedInAs: string | null = null;
  if (options.request.headers.get('cookie')) {
    try {
      signedInAs = await options.resolveSignedInAs(options.request);
    } catch {
      signedInAs = null;
    }
  }
  const { loaded, shell } = await loadContentPageWithShell('start', options.response, options.locals, {
    loadPage: options.loadPage,
    loadShell: options.loadShell,
  });
  return { signedInAs, loaded, shell };
}
