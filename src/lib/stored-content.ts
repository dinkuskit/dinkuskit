// Shared CMS page helpers for ContentPage and Start blocks. Missing pages stay
// HTTP 503, unsafe URLs are rejected, and any legacy sandbox_simulator blocks
// or sandbox_label fields on older stored CMS rows are ignored cleanly.
import type { BlockValue } from 'emdash/ui';
import { safeHttpUrl } from '../../scripts/lib/safe-http-url.mjs';

export const CONTENT_UNAVAILABLE_TITLE = 'Content unavailable';
export const CONTENT_UNAVAILABLE_DESCRIPTION = 'The DinkusKit website is being prepared.';
export const CONTENT_UNAVAILABLE_HEADING = 'Content is not available yet.';
export const CONTENT_UNAVAILABLE_MESSAGE = 'Please try again later.';

// Reject ASCII control characters anywhere in the raw URL (including tabs and
// newlines that browsers strip before URL parsing, which can turn "/\t/evil"
// into protocol-relative "//evil"), backslashes, and protocol-relative paths.
const HAS_ASCII_CONTROL = /[\u0000-\u001f\u007f]/;
const SITE_ORIGIN = 'https://dinkuskit.invalid';

export type ContentPageData = {
  title?: string;
  description?: string;
  action_label?: string;
  action_href?: string;
  secondary_action_label?: string;
  secondary_action_href?: string;
  layout?: readonly BlockValue[] | null;
};

export type StoredSegment =
  | { kind: 'blocks' | 'steps'; blocks: BlockValue[] }
  | { kind: 'account'; block: BlockValue };

export type AccountLink = { href: string; label: string; primary: boolean };

export type StartAccountView = {
  signedIn: boolean;
  message: string;
  identity: string | null;
  links: AccountLink[];
};

function plainText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function safeSiteOrHttpUrl(value: unknown): string {
  const raw = plainText(value);
  if (!raw || HAS_ASCII_CONTROL.test(raw)) return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^\/(?!\/)/.test(trimmed) && !trimmed.includes('\\')) {
    try {
      const parsed = new URL(trimmed, SITE_ORIGIN);
      if (parsed.origin === SITE_ORIGIN && parsed.pathname.startsWith('/')) return trimmed;
    } catch {
      return '';
    }
    return '';
  }
  const external = safeHttpUrl(trimmed);
  return typeof external === 'string' ? external : '';
}

function asRecord(value: object | null | undefined): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

// Consecutive checklist steps share one numbered list. The account block stays
// on its own so the page can pass the signed-in person in. Legacy retired
// sandbox_simulator blocks are skipped so stored CMS rows keep rendering.
function segmentLayout(layout: readonly BlockValue[] | null | undefined): StoredSegment[] {
  const segments: StoredSegment[] = [];
  for (const block of layout ?? []) {
    if (block == null || typeof block !== 'object') continue;
    if (block._type === 'sandbox_simulator') continue;
    const last = segments.at(-1);
    if (block._type === 'start_account') segments.push({ kind: 'account', block });
    else if (block._type === 'start_step') last?.kind === 'steps' ? last.blocks.push(block) : segments.push({ kind: 'steps', blocks: [block] });
    else last?.kind === 'blocks' ? last.blocks.push(block) : segments.push({ kind: 'blocks', blocks: [block] });
  }
  return segments;
}

function unavailable() {
  return { available: false as const, status: 503 as const, page: undefined, segments: [] as StoredSegment[] };
}

// `entry` is whatever getEmDashEntry returned. A missing slug is `{ entry: null }`
// or no row at all: the same 503 every other CMS page shows. It does not throw.
export type StoredPageResult = ReturnType<typeof readStoredPage>;

export function readStoredPage(entry: unknown) {
  if (entry == null || typeof entry !== 'object') return unavailable();
  const data = 'data' in entry ? entry.data : undefined;
  if (data == null || typeof data !== 'object') return unavailable();
  const page = data as ContentPageData;
  const layout = Array.isArray(page.layout) ? page.layout : [];
  return { available: true as const, status: 200 as const, page, segments: segmentLayout(layout) };
}

export function startAccountView(value: object | null | undefined, signedInAs: string | null): StartAccountView {
  const block = asRecord(value);
  const signedIn = signedInAs != null && signedInAs !== '';
  const links: AccountLink[] = signedIn
    ? [
        { href: '/account/sites', label: plainText(block.stores_label), primary: true },
        { href: '/account', label: plainText(block.account_label), primary: false },
      ]
    : [
        { href: '/account/signup', label: plainText(block.create_label), primary: true },
        { href: '/account/sign-in', label: plainText(block.sign_in_label), primary: false },
      ];
  return {
    signedIn,
    message: plainText(signedIn ? block.signed_in_text : block.signed_out_text),
    identity: signedIn ? signedInAs : null,
    links,
  };
}
