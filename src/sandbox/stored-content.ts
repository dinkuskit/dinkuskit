// CMS rows saved before the sandbox page existed. A missing field, a blank
// string, or a value that is not text keeps the original account actions and
// the engine's scenario copy, and a missing page stays the usual 503.
import type { BlockValue } from 'emdash/ui';
import { safeHttpUrl } from '../../scripts/lib/safe-http-url.mjs';
import { SCENARIOS, type ScenarioId } from './dinkus-run.ts';

export const CONTENT_UNAVAILABLE_TITLE = 'Content unavailable';
export const CONTENT_UNAVAILABLE_DESCRIPTION = 'The DinkusKit website is being prepared.';
export const CONTENT_UNAVAILABLE_HEADING = 'Content is not available yet.';
export const CONTENT_UNAVAILABLE_MESSAGE = 'Please try again later.';

// Only the storefront fields are required on the block; the others were added
// later as optional fields, so a block saved before them uses the engine copy.
const SCENARIO_FIELDS: Record<ScenarioId, { label: string; blurb: string }> = {
  'storefront-triad': { label: 'storefront_label', blurb: 'storefront_blurb' },
  'books-reconciliation': { label: 'books_label', blurb: 'books_blurb' },
  'payments-payable': { label: 'payments_label', blurb: 'payments_blurb' },
  'inventory-reservation': { label: 'inventory_label', blurb: 'inventory_blurb' },
};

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
  | { kind: 'account'; block: BlockValue }
  | { kind: 'sandbox'; block: BlockValue };

export type AccountLink = { href: string; label: string; primary: boolean };

export type StartAccountView = {
  signedIn: boolean;
  message: string;
  identity: string | null;
  links: AccountLink[];
};

export type SimulatorIntro = {
  show: boolean;
  eyebrow: string;
  scenarioLabel: string;
  items: Array<{ id: ScenarioId; label: string; blurb: string; href: string; active: boolean }>;
  activeBlurb: string;
  backLabel: string;
  backHref: string;
};

function plainText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function cmsText(value: unknown): string {
  return plainText(value).trim();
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

// Consecutive checklist steps share one numbered list. The account block and
// the sandbox block stay on their own so the page can pass the signed-in
// person and the simulation in. Every other block stays a native block.
function segmentLayout(layout: readonly BlockValue[] | null | undefined): StoredSegment[] {
  const segments: StoredSegment[] = [];
  for (const block of layout ?? []) {
    if (block == null || typeof block !== 'object') continue;
    const last = segments.at(-1);
    if (block._type === 'start_account') segments.push({ kind: 'account', block });
    else if (block._type === 'sandbox_simulator') segments.push({ kind: 'sandbox', block });
    else if (block._type === 'start_step') last?.kind === 'steps' ? last.blocks.push(block) : segments.push({ kind: 'steps', blocks: [block] });
    else last?.kind === 'blocks' ? last.blocks.push(block) : segments.push({ kind: 'blocks', blocks: [block] });
  }
  return segments;
}

function unavailable() {
  return { available: false as const, status: 503 as const, page: undefined, segments: [] as StoredSegment[] };
}

// `entry` is whatever getEmDashEntry returned. A missing slug is `{ entry: null }`
// or no row at all: the same 503 the other CMS pages already show. It does not throw.
export function readStoredPage(entry: unknown) {
  if (entry == null || typeof entry !== 'object') return unavailable();
  const data = 'data' in entry ? entry.data : undefined;
  if (data == null || typeof data !== 'object') return unavailable();
  const page = data as ContentPageData;
  const layout = Array.isArray(page.layout) ? page.layout : [];
  return { available: true as const, status: 200 as const, page, segments: segmentLayout(layout) };
}

// The two original account links always stay, in their original order.
// sandbox_label was added later and is optional: absent, blank, or not text
// draws no link, so an older block cannot grow an empty anchor.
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
  const sandboxLabel = cmsText(block.sandbox_label);
  if (sandboxLabel) links.push({ href: '/sandbox', label: sandboxLabel, primary: false });
  return {
    signedIn,
    message: plainText(signedIn ? block.signed_in_text : block.signed_out_text),
    identity: signedIn ? signedInAs : null,
    links,
  };
}

// Scenario labels and blurbs fall back to the engine catalog when the block
// omits them; each scenario gets a 1-click link and the active one is marked. The back link follows the hardened site-path / http(s) rule. A
// missing block hides the intro; the simulator section still draws the run the
// page computed.
export function simulatorIntro(value: object | null | undefined, scenario: ScenarioId | null | undefined): SimulatorIntro {
  const block = asRecord(value);
  const activeId = scenario ? SCENARIOS.find((item) => item.id === scenario)?.id ?? SCENARIOS[0].id : undefined;
  const items = SCENARIOS.map((item) => {
    const fields = SCENARIO_FIELDS[item.id];
    return {
      id: item.id,
      label: cmsText(block[fields.label]) || item.title,
      blurb: cmsText(block[fields.blurb]) || item.blurb,
      href: `/sandbox?scenario=${item.id}`,
      active: item.id === activeId,
    };
  });
  const backLabel = cmsText(block.back_label);
  const backHref = safeSiteOrHttpUrl(block.back_href);
  const active = items.find((item) => item.active);
  return {
    show: value != null && scenario != null,
    eyebrow: cmsText(block.eyebrow),
    scenarioLabel: active?.label ?? items[0].label,
    items,
    activeBlurb: active?.blurb ?? '',
    backLabel,
    backHref,
  };
}
