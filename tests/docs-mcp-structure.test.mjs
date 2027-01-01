import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { articleMarkdown, selectArticles } from '../src/docs/catalog.ts';
import { handleDocsMcp } from '../src/docs/mcp.ts';
import { markdownToPortableText } from '../src/docs/portable-text.ts';
import { docsSite } from '../src/docs/site.ts';
import { parseMarkdown, sectionEnd } from '../src/docs/structure.ts';

const article = {
  id: 'reference/commerce', title: 'Checkout', summary: 'Shipping charges.', audience: 'Developers',
  product: 'Commerce', versionScope: 'Commerce 1.0.0', updated: new Date('2026-01-01'), draft: false,
  body: markdownToPortableText('## Price\n\nExample.\n\n### Price\n\nSecond example.'),
};
const fullId = '"'.repeat(511); // 1,024 serialized bytes

async function read(doc, args, id = 1, limit = 32_768) {
  const request = new Request('https://example.test/docs/mcp', {
    method: 'POST', headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: {
      name: 'get_docs', arguments: { ids: [doc.id], ...args },
    } }),
  });
  const response = await handleDocsMcp(request, [doc], docsSite);
  const raw = await response.text();
  assert.ok(Buffer.byteLength(raw) <= limit, `wire bytes: ${Buffer.byteLength(raw)}`);
  const body = JSON.parse(raw);
  if (response.status !== 200) return body;
  assert.equal(body.id, id);
  assert.equal(body.error, undefined);
  return body.result;
}

async function failure(doc, args, code) {
  const error = await read(doc, args);
  assert.equal(error.isError, true, JSON.stringify(args));
  assert.equal(error.structuredContent.error.code, code);
  assert.deepEqual(error.structuredContent.documents, []);
  assert.ok(error.content[0].text.startsWith(`${code}: `));
}

async function page(doc, args, id) {
  const result = await read(doc, args, id);
  assert.equal(result.isError, undefined, result.content[0].text.slice(0, 250));
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.equal(result.structuredContent.documents.length, 1);
  const [item] = result.structuredContent.documents;
  assert.equal(item.view, args.outline ? 'outline' : 'section');
  assert.equal(item.id, doc.id);
  assert.equal(item.title, doc.title);
  assert.equal(item.plugin, doc.product);
  assert.equal(item.version, doc.versionScope);
  assert.equal(item.url, `${docsSite.origin}/docs/${doc.id}`);
  assert.equal(item.part, args.part ?? 1);
  assert.equal(item.continues_from_previous, item.part > 1);
  assert.equal(item.continues_in_next, item.next_part !== null);
  if (item.continues_in_next) assert.equal(item.next_part, item.part + 1);
  assert.match(item.revision, /^[a-f0-9]{64}$/);
  if (args.revision) assert.equal(item.revision, args.revision);
  if (args.outline) {
    assert.equal(item.content, '');
    assert.ok(item.outline.length);
  } else {
    assert.equal(item.section, args.section);
    assert.ok(item.content.isWellFormed());
    assert.ok([...item.content].length <= 4_000);
    assert.ok(item.content.length);
  }
  return item;
}

async function pages(doc, args) {
  const parts = [];
  let part = 1;
  let revision = args.revision;
  while (part !== null) {
    const item = await page(doc, { ...args, part, revision }, part % 2 ? fullId : part);
    parts.push(item);
    part = item.next_part;
    revision = item.revision;
  }
  return parts;
}

async function reconstruct(doc) {
  const outline = await pages(doc, { outline: true });
  const headings = outline.flatMap(part => part.outline);
  const sections = [];
  for (const { slug } of headings) {
    sections.push(...await pages(doc, { section: slug, revision: outline[0].revision }));
  }
  const actual = Buffer.concat(sections.map(page => Buffer.from(page.content)));
  assert.deepEqual(actual, Buffer.from(articleMarkdown(docsSite, doc)), doc.id);
  return { outline, headings, sections };
}

test('non-overlapping preamble and ATX ranges ignore front matter, indented code and matching fences', () => {
  const source = [
    '---', '# comment', '---', 'Intro', '    # indented', '# Preamble', '## Café! ##',
    '   ````js', '```', '# ignored', '~~~~', '```` more', '## ignored', '`````',
    '### Café!', '~~~ html', '```', '## ignored', '> Ownership: fake', '  ~~~~',
    '#### Café!', '##### Café-2', '###### 🚀', '####### no', '#nospace', '~~~', '# unclosed',
  ].join('\r\n');
  const { sections, callouts } = parseMarkdown(source);
  assert.deepEqual(callouts, []);
  assert.deepEqual(sections.map(({ heading }) => [heading.slug, heading.level]), [
    ['preamble', 0], ['preamble-2', 1], ['cafe', 2], ['cafe-2', 3], ['cafe-3', 4], ['cafe-2-2', 5], ['section', 6],
  ]);
  assert.equal(sections[2].heading.title, 'Café!');
  assert.equal(sections.map(({ start, end }) => source.slice(start, end)).join(''), source);
  for (const plain of ['', 'no headings\n', '   \n```\n# not a heading']) {
    assert.deepEqual(parseMarkdown(plain).sections, [{ heading: { slug: 'preamble', title: 'Preamble', level: 0 }, start: 0, end: plain.length }]);
  }
});

test('outline and section mode validation and typed recovery errors', async () => {
  for (const args of [
    { ids: [], outline: true }, { ids: [article.id, article.id], section: 'price' }, { ids: ['a', 'b'], outline: true },
    { outline: true, section: 'price' }, { outline: 'yes' }, { outline: null }, { section: '' }, { section: ' ' }, { section: 1 },
    { revision: 'r' }, { part: 1 }, { outline: false, part: 1 }, { max_chars: 1 }, { outline: true, max_chars: 4_000 },
    ...[0, -1, 1.2, null, '1', 2].map(part => ({ outline: true, part })),
    ...['', ' ', null, 42].map(revision => ({ section: 'price', revision })), { section: 'price', part: 2 },
  ]) await failure(article, args, 'invalid_request');
  await failure(article, { section: 'unknown' }, 'missing_section');
  const first = await page(article, { outline: true });
  assert.deepEqual(first.caveats, []);
  assert.equal(first.caveat_status, 'unreviewed');
  assert.deepEqual(first.outline.map(h => h.slug), ['checkout', 'price', 'price-2']);
  assert.equal((await page(article, { outline: false, section: 'price' })).content, '## Price\n\nExample.\n\n');
  for (const mode of [{ section: 'price' }, { outline: true }]) {
    await failure(article, { ...mode, part: 2, revision: first.revision }, 'part_out_of_range');
    await failure(article, { ...mode, revision: 'old' }, 'stale_revision');
    for (const change of [{ summary: 'Updated.' }, { versionScope: 'Commerce 2.0.0' }, { caveats: ['New'] }, { caveatStatus: 'reviewed' }]) {
      await failure({ ...article, ...change }, { ...mode, part: 2, revision: first.revision }, 'stale_revision');
    }
  }
  const invalidId = await read(article, { outline: true }, fullId + 'x');
  assert.equal(invalidId.id, null);
  assert.equal(invalidId.error.code, -32600);
});

test('long outlines paginate at whole headings, deterministically across request ids', async () => {
  const titles = Array.from({ length: 1_200 }, (_, i) => `Heading "${i}" 🚀`);
  const doc = { ...article, body: markdownToPortableText(titles.map(title => `## ${title}`).join('\n')) };
  const outline = await pages(doc, { outline: true });
  assert.ok(outline.length > 2);
  assert.deepEqual(outline[0], await page(doc, { outline: true }));
  assert.deepEqual(outline.flatMap(part => part.outline.map(h => h.title)), [doc.title, ...titles]);
});

test('prefer paragraph, then line, then a Unicode code point at the 4,000 point target', () => {
  for (const [prefix, expected] of [['a\r\n\r\nb\r\n', 'a\r\n\r\n'], ['a\nb\n', 'a\nb\n'], ['', '🚀'.repeat(4_000)]]) {
    const source = prefix + '🚀'.repeat(4_001);
    assert.equal(source.slice(0, sectionEnd(source, 0, Infinity)), expected);
  }
});

test('escaped JSON, control characters, emoji, a table and oversized code fences reconstruct byte for byte', async () => {
  const doc = {
    ...article, caveats: ['🚀'.repeat(1_500)], caveatStatus: 'reviewed',
    body: [
      ...markdownToPortableText('## Details'),
      { _type: 'code', language: 'json', code: '# ignored\n> Ownership: not authored\n```\n' + '"\\\u0000\b\t\f\r🚀'.repeat(4_000) },
      ...markdownToPortableText('## Details\n\n' + '🚀'.repeat(10_000) + '\n\n| A | B |\n| --- | --- |\n' + '| Value | Line |\n'.repeat(900)),
    ],
  };
  const { outline, headings, sections } = await reconstruct(doc);
  assert.deepEqual(headings.map(item => item.slug), ['checkout', 'details', 'details-2']);
  assert.ok(sections.length > 10);
  for (const part of [...outline, ...sections]) {
    assert.deepEqual(part.caveats, doc.caveats);
    assert.equal(part.caveat_status, 'reviewed');
  }
});

test('authored ownership and deprecation qualifications travel intact with both products, without inferred review or versions', async () => {
  const ownership = 'Ownership: Commerce owns checkout shipping charges; Ship buys carrier labels.';
  const deprecation = 'Deprecation: The old label workflow is no longer supported.';
  for (const [product, versionScope] of [['Ship', 'Ship 0.4.0'], ['Commerce', 'Commerce 1.0.0']]) {
    const doc = { ...article, product, versionScope, id: `reference/${product.toLowerCase()}`,
      body: markdownToPortableText(`> ${ownership}\n\n> ${deprecation}\n\n## Labels\n\n${'x'.repeat(12_000)}`) };
    const { outline, sections } = await reconstruct(doc);
    for (const part of [...outline, ...sections]) {
      assert.deepEqual(part.caveats, [ownership, deprecation]);
      assert.equal(part.caveat_status, 'unreviewed');
    }
  }
  const reviewed = await page({ ...article, caveatStatus: 'reviewed' }, { outline: true });
  assert.equal(reviewed.caveat_status, 'reviewed');
  assert.deepEqual(reviewed.caveats, []);
});

test('a native multiline ownership quote keeps its full qualification on every structural page', async () => {
  const ownership = 'Ownership: Ship buys carrier labels.\nCommerce owns checkout shipping charges.';
  const quote = text => ({ _type: 'block', style: 'blockquote', children: [{ _type: 'span', text }] });
  const doc = { ...article, body: [quote(ownership), ...markdownToPortableText(`## Labels\n\n${'x'.repeat(9_000)}`)] };
  const { outline, sections } = await reconstruct(doc);
  assert.ok(sections.some(part => part.part > 1));
  for (const part of [...outline, ...sections]) assert.deepEqual(part.caveats, [ownership]);

  const overLimit = { ...article, body: [quote(`${ownership}\n${'🚀'.repeat(1_500)}`)] };
  await failure(overLimit, { outline: true }, 'oversized_response');
  await failure(overLimit, { section: 'checkout' }, 'oversized_response');
});

test('explicit and lazy quote continuations stop at paragraph and block boundaries', () => {
  const lines = ['> Ownership: Ship buys carrier labels.', '> Commerce owns checkout shipping charges.', 'Not Ship.'];
  for (const boundary of ['', '>', '## Heading', '> ### Heading', '```js', '~~~', '- Item', '> 1. Item', '---', '| Table |']) {
    const { callouts } = parseMarkdown([...lines, boundary, 'Unrelated text.'].join('\r\n'));
    assert.deepEqual(callouts, ['Ownership: Ship buys carrier labels.\nCommerce owns checkout shipping charges.\nNot Ship.'], boundary);
  }
  assert.deepEqual(parseMarkdown('> Deprecated:\n> Use the new API.').callouts, ['Deprecated:\nUse the new API.']);
});

test('reject excessive caveats, unsplittable metadata and oversized legacy responses instead of truncating', async () => {
  await failure({ ...article, caveats: ['🚀'.repeat(1_500), 'x'] }, { outline: true }, 'oversized_response');
  await failure({ ...article, body: markdownToPortableText(`## ${'x'.repeat(10_000)}`) }, { outline: true }, 'oversized_response');
  await failure({ ...article, title: 'x'.repeat(20_000) }, { section: 'price' }, 'oversized_response');
  const doc = { ...article, body: [{ _type: 'code', code: '"'.repeat(135_000) }] };
  await failure(doc, {}, 'oversized_response');
  const smaller = { ...article, body: [{ _type: 'code', code: '"'.repeat(125_000) }] };
  const legacy = await read(smaller, {}, 1, 524_288);
  assert.equal(legacy.content[0].text, articleMarkdown(docsSite, smaller));
  assert.equal(legacy.structuredContent.documents[0].content, legacy.content[0].text);
});

test('every seed article, treated as a synthetic published fixture, round-trips through both MCP representations', async () => {
  const seed = JSON.parse(readFileSync(new URL('../seed/seed.json', import.meta.url), 'utf8'));
  const entries = seed.content.docs.map(item => ({ id: item.slug, data: { ...item.data, status: 'published' } }));
  const docs = selectArticles(docsSite, entries);
  assert.equal(docs.length, entries.length);
  for (const doc of docs) await reconstruct(doc);
});
