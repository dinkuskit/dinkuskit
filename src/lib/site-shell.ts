import { getMenu, getSiteSettings, type Menu, type SiteSettings } from 'emdash';
import { SOCIAL_MENU, isSocialLink, socialLinks, type SocialLink } from '../components/social-links.ts';
import { docsPath, type DocArticle } from '../docs/catalog.ts';
import { getVisibleDocs, hasVisibleDocs } from '../docs/content.ts';

export const FOOTER_MENUS = ['footer-get-started', 'footer-plugins', SOCIAL_MENU] as const;

export interface SiteShellFooterData {
  title: string;
  tagline: string | undefined;
  social: SocialLink[];
  columns: Menu[];
}

export interface SiteShellData {
  hasDocs: boolean;
  social: SocialLink[];
  footer: SiteShellFooterData;
}

export interface SiteShellDeps {
  getSiteSettings: () => Promise<Partial<SiteSettings>>;
  getMenu: (name: string) => Promise<Menu | null>;
  hasVisibleDocs: () => Promise<boolean>;
}

export interface LoadSiteShellOptions {
  hasDocs?: boolean | Promise<boolean>;
  deps?: Partial<SiteShellDeps>;
}

const DEFAULT_DEPS: SiteShellDeps = {
  getSiteSettings,
  getMenu,
  hasVisibleDocs,
};

interface BaseShellData {
  settings: Partial<SiteSettings>;
  menus: ReadonlyArray<Menu | null>;
}

interface CachedShellEntry {
  base: Promise<BaseShellData>;
  shell?: Promise<SiteShellData>;
  hasDocsInput?: boolean | Promise<boolean>;
}

// Strictly request-scoped via Astro.locals identity; never cross-request.
const requestShellCache = new WeakMap<object, CachedShellEntry>();

function callSafe<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return fn();
  } catch (error) {
    return Promise.reject(error);
  }
}

export function buildSiteShellData(
  settings: Partial<SiteSettings>,
  menus: ReadonlyArray<Menu | null>,
  hasDocs: boolean,
): SiteShellData {
  const socialMenu = menus[FOOTER_MENUS.indexOf(SOCIAL_MENU)];
  const social = socialLinks(socialMenu?.items ?? []);
  const columns = menus
    .filter((menu): menu is Menu => Boolean(menu))
    .map(menu => ({ ...menu, items: menu.items.filter(item => !isSocialLink(item)) }))
    .filter(menu => menu.items.length > 0);
  const title = settings.title?.trim() || 'DinkusKit';
  const tagline = settings.tagline?.trim();
  return {
    hasDocs,
    social,
    footer: {
      title,
      tagline,
      social,
      columns,
    },
  };
}

function resolveHasDocs(
  input: boolean | Promise<boolean> | undefined,
  deps: SiteShellDeps,
): Promise<boolean> {
  if (typeof input === 'boolean') return Promise.resolve(input);
  if (input !== undefined) return input;
  return callSafe(() => deps.hasVisibleDocs());
}

function combineShell(
  basePromise: Promise<BaseShellData>,
  hasDocsPromise: Promise<boolean>,
): Promise<SiteShellData> {
  return Promise.all([basePromise, hasDocsPromise]).then(([base, hasDocs]) =>
    buildSiteShellData(base.settings, base.menus, hasDocs),
  );
}

/**
 * Loads site settings, the three distinct footer menus, and docs availability
 * concurrently, memoized strictly per-request via `WeakMap` keyed on `locals`.
 */
export function loadSiteShell(
  locals: object | undefined,
  options?: LoadSiteShellOptions,
): Promise<SiteShellData> {
  const explicitHasDocs = options?.hasDocs;
  if (explicitHasDocs !== undefined && typeof explicitHasDocs !== 'boolean') {
    // Guard caller-supplied promises before any cache lookup so rejections never leak.
    explicitHasDocs.catch(() => {});
  }

  const deps: SiteShellDeps = {
    ...DEFAULT_DEPS,
    ...options?.deps,
  };

  const isCacheable = Boolean(locals && typeof locals === 'object');
  let entry = isCacheable ? requestShellCache.get(locals!) : undefined;
  if (!entry) {
    const base = Promise.all([
      callSafe(() => deps.getSiteSettings()),
      callSafe(() => deps.getMenu(FOOTER_MENUS[0])),
      callSafe(() => deps.getMenu(FOOTER_MENUS[1])),
      callSafe(() => deps.getMenu(FOOTER_MENUS[2])),
    ]).then(([settings, getStartedMenu, pluginsMenu, dinkuskitMenu]) => ({
      settings,
      menus: [getStartedMenu, pluginsMenu, dinkuskitMenu],
    }));
    base.catch(() => {});
    entry = { base };
    if (isCacheable) {
      requestShellCache.set(locals!, entry);
    }
  }

  if (explicitHasDocs === undefined) {
    if (entry.shell) return entry.shell;
    const shell = combineShell(entry.base, resolveHasDocs(undefined, deps));
    shell.catch(() => {});
    entry.shell = shell;
    return shell;
  }

  if (entry.shell && entry.hasDocsInput === explicitHasDocs) {
    return entry.shell;
  }

  const shell = combineShell(entry.base, resolveHasDocs(explicitHasDocs, deps));
  // Observe rejections synchronously so an aborted page never leaks an unhandledRejection.
  shell.catch(() => {});
  if (!entry.shell) {
    entry.shell = shell;
    entry.hasDocsInput = explicitHasDocs;
  }
  return shell;
}

export async function loadDocsIndex(
  locals: object | undefined,
  response?: { status?: number },
  deps?: {
    getVisibleDocs?: () => Promise<DocArticle[]>;
    loadShell?: (locals: object | undefined, options?: LoadSiteShellOptions) => Promise<SiteShellData>;
  },
): Promise<{ redirectTo: string; shell?: undefined } | { redirectTo: null; shell: SiteShellData }> {
  const getDocs = deps?.getVisibleDocs ?? getVisibleDocs;
  const loadShell = deps?.loadShell ?? loadSiteShell;
  const entries = await getDocs();
  if (entries.length > 0) {
    return { redirectTo: docsPath(entries[0].id) };
  }
  if (response) response.status = 404;
  const shell = await loadShell(locals, { hasDocs: false });
  return { redirectTo: null, shell };
}

export async function loadDocsPageWithShell(
  locals: object | undefined,
  deps?: {
    getVisibleDocs?: () => Promise<DocArticle[]>;
    loadShell?: (locals: object | undefined, options?: LoadSiteShellOptions) => Promise<SiteShellData>;
  },
): Promise<{ entries: DocArticle[]; shell: SiteShellData }> {
  const getDocs = deps?.getVisibleDocs ?? getVisibleDocs;
  const loadShell = deps?.loadShell ?? loadSiteShell;

  const docsPromise = callSafe(() => getDocs());
  docsPromise.catch(() => {});

  const hasDocsPromise = docsPromise.then(entries => entries.length > 0);
  hasDocsPromise.catch(() => {});

  const shellPromise = callSafe(() => loadShell(locals, { hasDocs: hasDocsPromise }));
  shellPromise.catch(() => {});

  const entries = await docsPromise;
  const shell = await shellPromise;
  return { entries, shell };
}
