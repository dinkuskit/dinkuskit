import type { DocArticle } from './catalog.ts';

// Bump on changes to parsing, slugs, caveats, wire reservations or page boundaries.
const STRUCTURE_VERSION = 2;
const PAGE_POINTS = 4_000;
const MAX_CAVEAT_POINTS = 1_500;

interface Heading {
  slug: string;
  title: string;
  level: number;
}

interface Section {
  heading: Heading;
  start: number;
  end: number;
}

/** Paragraphs stop at blank lines or the start of another Markdown block. */
function endsQuoteParagraph(line: string) {
  const text = line.trim();
  return !text || /^(?:`{3,}|~{3,}|>|\|)/.test(text)
    || /^(?:#{1,6}|[-+*]|\d{1,9}[.)])(?:[ \t]|$)/.test(text)
    || /^(?:=+|-+|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(text);
}

/** Offsets into the original string, never a Markdown re-render. A child starts a new range. */
export function parseMarkdown(source: string) {
  const sections: Section[] = [];
  const callouts: string[] = [];
  const used = new Set<string>();
  const counts = new Map<string, number>();
  function add(start: number, title: string, level: number) {
    const base = title.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
    let count = counts.get(base) ?? 0;
    let slug: string;
    do {
      count++;
      slug = count === 1 ? base : `${base}-${count}`;
    } while (used.has(slug));
    counts.set(base, count);
    used.add(slug);
    const previous = sections.at(-1);
    if (previous) previous.end = start;
    sections.push({ heading: { slug, title, level }, start, end: source.length });
  }

  // Front matter, when present, is still reachable as part of the preamble.
  const frontMatter = source.match(/^---[ \t]*(?:\r\n?|\n)(?:[\s\S]*?(?:\r\n?|\n))?---[ \t]*(?=\r|\n|$)/);
  const bodyStart = frontMatter?.[0].length ?? 0;
  const quote: string[] = [];
  function finishQuote() {
    if (!quote.length) return;
    const paragraph = quote.join('\n');
    if (/^(?:\*\*)?(?:ownership|deprecation|deprecated)(?:\*\*)?:(?:\*\*)?\s+\S/i.test(paragraph)) {
      callouts.push(paragraph);
    }
    quote.length = 0;
  }

  let fence = '';
  for (const match of source.matchAll(/([^\r\n]*)(?:\r\n?|\n|$)/g)) {
    if (match.index < bodyStart) continue;
    const line = match[1];
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1].startsWith(fence) && /^[ \t]*$/.test(line.slice(marker[0].length))) fence = '';
      continue;
    }
    // Native blockquotes can wrap without repeating the > marker (lazy continuation).
    const prefix = line.match(/^ {0,3}>[ \t]*/);
    if (prefix || quote.length) {
      const text = prefix ? line.slice(prefix[0].length) : line;
      if (!endsQuoteParagraph(text)) {
        quote.push(text);
        continue;
      }
      finishQuote();
    }
    if (marker && (marker[1][0] === '~' || !line.slice(marker[0].length).includes('`'))) {
      fence = marker[1];
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})(?=[ \t]|$)/);
    if (heading) {
      if (!sections.length && match.index > 0) add(0, 'Preamble', 0);
      const title = line.slice(heading[0].length).trimEnd().replace(/[ \t]#+$/, '').trim();
      add(match.index, title, heading[1].length);
    }
  }
  finishQuote();
  if (!sections.length) add(0, 'Preamble', 0);
  return { sections, callouts };
}

/** Derive the index and its identity from one published snapshot, without a second store read. */
export async function articleStructure(article: DocArticle, source: string) {
  const { sections, callouts } = parseMarkdown(source);
  const caveats = [...(article.caveats ?? []), ...callouts];
  const caveat_status = article.caveatStatus === 'reviewed' ? 'reviewed' : 'unreviewed';
  const identity = JSON.stringify([STRUCTURE_VERSION, article.id, article.versionScope, article.product, source, caveats, caveat_status]);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
  const revision = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
  return { sections, revision, caveats, caveat_status };
}

export function caveatsFit(caveats: string[]) {
  let points = 0;
  for (const value of caveats) {
    for (const _ of value) if (++points > MAX_CAVEAT_POINTS) return false;
  }
  return true;
}

const encoder = new TextEncoder();
export const byteLength = (value: string) => encoder.encode(value).byteLength;

// Cost of a code point in a JSON string plus that same string inside JSON-encoded text.
// Normal UTF-8 bytes occur twice; escapes get one or two more backslashes on the second pass.
function pointBytes(point: number) {
  if (point === 34 || point === 92) return 6; // quote or backslash
  if (point < 32) return [8, 9, 10, 12, 13].includes(point) ? 5 : 13;
  if (point < 0x80) return 2;
  if (point < 0x800) return 4;
  if (point >= 0xd800 && point <= 0xdfff) return 13; // lone surrogate
  return point < 0x10000 ? 6 : 8;
}

/** Exclusive end of a page. No progress means not even one unit fits. */
export function sectionEnd(source: string, start: number, budget: number) {
  let end = start;
  let line = start;
  let paragraph = start;
  for (let count = 0; count < PAGE_POINTS && end < source.length; count++) {
    const point = source.codePointAt(end)!;
    budget -= pointBytes(point);
    if (budget < 0) break;
    end += point > 0xffff ? 2 : 1;
    if (point === 10 || (point === 13 && source[end] !== '\n')) {
      if (line > start && !source.slice(line, end).trim()) paragraph = end;
      line = end;
    }
  }
  if (end === source.length) return end;
  return paragraph > start ? paragraph : line > start ? line : end;
}

/** Reject an unsplittable heading before advertising an unreachable continuation. */
export function outlinePages(headings: Heading[], budget: number) {
  const pages: Heading[][] = [];
  let remaining = 0;
  for (const heading of headings) {
    const entry = JSON.stringify(heading);
    const cost = byteLength(entry) + byteLength(JSON.stringify(entry)) - 2;
    if (cost > budget) return null;
    // The enclosing [] are already budgeted. Count both copies of each separating comma.
    if (cost + 2 > remaining) {
      pages.push([]);
      remaining = budget;
    } else remaining -= 2;
    pages.at(-1)!.push(heading);
    remaining -= cost;
  }
  return pages;
}
