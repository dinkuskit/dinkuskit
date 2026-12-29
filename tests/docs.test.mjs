import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { marked } from 'marked';
import { articleId, articleMarkdown, docsSections, llmsFullText, llmsText, searchRecord, selectArticles } from '../src/docs/catalog.ts';
import { markdownToPortableText, portableTextToMarkdown, headingAnchors } from '../src/docs/portable-text.ts';
import { searchDocs } from '../src/docs/search.ts';
import {
  DOCS_SEARCH_EMPTY_MESSAGE,
  DOCS_SEARCH_ERROR_MESSAGE,
  DOCS_SEARCH_INLINE_ELEMENT_ID,
  DOCS_SEARCH_LOADING_MESSAGE,
  createSearchIndexLoader,
  initDocsSearch,
  parseInlineSearchIndex,
  readInlineSearchIndex,
} from '../src/docs/search-client.ts';
import { compareParagraph, randomParagraph } from './docs-markdown-fuzz.mjs';

const site = { origin: 'https://docs.example', name: 'Example', description: 'Example docs.', sectionPaths: { Reference: 'reference' } };
const seed = JSON.parse(readFileSync(new URL('../seed/seed.json', import.meta.url), 'utf8'));

const entry = (slug, status, data = {}) => ({ id: slug, data: {
  status, title: 'Catalog integration', summary: 'Read public products.', audience: 'Developers', product: 'Commerce',
  version_scope: 'Synthetic fixture', section: 'Reference', order: 10, updatedAt: new Date('2026-10-19T00:00:00Z'),
  body: markdownToPortableText('## Price\n\nSee [the guide](/docs/start).'), ...data,
} });

test('only published entries are public; drafts appear only when previewing', () => {
  const entries = [entry('commerce', 'published', { order: 20 }), entry('payments', 'draft'), entry('start', 'published', { section: 'Start here', order: 5 })];
  assert.deepEqual(selectArticles(site, entries).map(item => item.id), ['start', 'reference/commerce']);
  assert.deepEqual(selectArticles(site, entries, true).map(item => item.id), ['start', 'reference/payments', 'reference/commerce']);
  assert.deepEqual(selectArticles(site, [entry('archived', 'archived'), entry('scheduled', 'scheduled')]), []);
  assert.deepEqual(selectArticles(site, [entry('no-body', 'published', { body: undefined }), entry('no-section', 'published', { section: '' })]), []);
  const [article] = selectArticles(site, [entry('commerce', 'published', { nav_label: 'Commerce' })]);
  assert.equal(article.navLabel, 'Commerce');
  assert.equal(article.draft, false);
  assert.equal(article.updated.toISOString(), '2026-10-19T00:00:00.000Z');
  assert.equal(selectArticles(site, [entry('commerce', 'published')])[0].navLabel, 'Catalog integration');
});

test('sections keep the order of their first article and folders come from the site', () => {
  assert.equal(articleId(site, 'commerce', 'Reference'), 'reference/commerce');
  assert.equal(articleId(site, 'start', 'Start here'), 'start');
  const articles = selectArticles(site, [entry('b', 'published', { order: 30 }), entry('a', 'published', { section: 'Start here', order: 10 }), entry('c', 'published', { order: 20 })]);
  assert.deepEqual(docsSections(articles).map(section => [section.title, section.pages.map(page => page.id)]), [['Start here', ['a']], ['Reference', ['reference/c', 'reference/b']]]);
});

test('Markdown, search and llms.txt come from the same published list', () => {
  const body = '## Price\n\n```json\n{"minor":"1200"}\n```\n\n| Name | Price |\n| --- | --- |\n| Sample | 12 |\n\n- **Bold** and `code` with [a link](/docs/start)';
  const [article] = selectArticles(site, [entry('commerce', 'published', { body: markdownToPortableText(body) })]);
  const markdown = articleMarkdown(site, article);
  assert.ok(markdown.includes(body));
  assert.ok(markdown.includes('Canonical URL: https://docs.example/docs/reference/commerce'));
  assert.ok(markdown.includes('Version scope: Synthetic fixture'));
  assert.ok(markdown.includes('Last updated: 2026-10-19'));
  assert.equal(searchRecord(site, article).text, body);
  assert.equal(searchRecord(site, article).url, '/docs/reference/commerce');
  assert.ok(llmsText(site, [article]).includes('- [Catalog integration](https://docs.example/docs/markdown/reference/commerce.md): Read public products.'));
  assert.equal(llmsText(site, []), null);
  assert.equal(llmsFullText(site, []), null);
  const full = llmsFullText(site, [article]);
  assert.ok(full.includes('- [Catalog integration](https://docs.example/docs/markdown/reference/commerce.md): Read public products.'));
  assert.ok(full.includes('Canonical URL: https://docs.example/docs/reference/commerce'));
  assert.ok(full.includes(body));
});

test('Portable Text keeps marks, links, tables, code and heading anchors', () => {
  const blocks = markdownToPortableText('## Use **bold** text\n\n1. One `x`\n2. Two\n\n| A | B |\n| --- | --- |\n| [l](https://example.com) | `c` |\n\n## Use bold text');
  assert.deepEqual(blocks[0].children.map(span => [span.text, span.marks]), [['Use ', []], ['bold', ['strong']], [' text', []]]);
  assert.equal(blocks[1].listItem, 'number');
  assert.equal(blocks[3]._type, 'table');
  assert.equal(blocks[3].rows[1].cells[0].markDefs[0].href, 'https://example.com');
  assert.deepEqual([...headingAnchors(blocks).values()].map(heading => heading.slug), ['use-bold-text', 'use-bold-text-1']);
  assert.equal(portableTextToMarkdown(blocks), '## Use **bold** text\n\n1. One `x`\n2. Two\n\n| A | B |\n| --- | --- |\n| [l](https://example.com) | `c` |\n\n## Use bold text');
});

test('literal text typed in the CMS stays literal in the Markdown export', () => {
  const span = text => ({ _type: 'span', _key: text, text, marks: [] });
  const block = (text, extra = {}) => ({ _type: 'block', _key: text, style: 'normal', markDefs: [], children: [span(text)], ...extra });
  const blocks = [
    block('Fields marked *required* use snake_case, `ticks` and [brackets] with a \\ backslash.'),
    block('Use <widget> &copy; here.'),
    block('# not a heading'),
    block('- not a list'),
    block('1. not a numbered list'),
    block('> not a quote'),
    { _type: 'block', _key: 'code', style: 'normal', markDefs: [], children: [{ _type: 'span', _key: 'c', text: '*kept*', marks: ['code'] }] },
  ];
  const markdown = portableTextToMarkdown(blocks);
  assert.equal(markdown, [
    'Fields marked \\*required\\* use snake\\_case, \\`ticks\\` and \\[brackets\\] with a \\\\ backslash.',
    'Use \\<widget\\> \\&copy; here.',
    '\\# not a heading', '\\- not a list', '1\\. not a numbered list', '\\> not a quote', '`*kept*`',
  ].join('\n\n'));
  const reparsed = markdownToPortableText(markdown);
  assert.deepEqual(reparsed.map(item => [item.style, item.listItem, item.children.map(child => [child.text, child.marks])]), blocks.map(item => [
    'normal', undefined, item.children.map(child => [child.text, child.marks]),
  ]));
});

test('code and nested lists render as written in an independent Markdown renderer', () => {
  const span = (text, marks = []) => ({ _type: 'span', _key: text, text, marks });
  const block = (children, extra = {}) => ({ _type: 'block', _key: children[0].text, style: 'normal', markDefs: [], children, ...extra });
  const blocks = [
    block([span('Run '), span('a `b` c', ['code']), span(' and '), span('`tick', ['code']), span(' or '), span('``', ['code']), span(' then '), span(' padded ', ['code'])]),
    { _type: 'code', _key: 'fence', language: 'md', code: 'Before\n```js\nx\n```\nAfter' },
    block([span('Parent')], { listItem: 'number', level: 1 }),
    block([span('Child')], { listItem: 'bullet', level: 2 }),
    block([span('Grandchild')], { listItem: 'number', level: 3 }),
    block([span('Second')], { listItem: 'number', level: 1 }),
  ];
  const markdown = portableTextToMarkdown(blocks);
  const html = marked.parse(markdown).replace(/\n/g, '');
  assert.ok(html.includes('<p>Run <code>a `b` c</code> and <code>`tick</code> or <code>``</code> then <code> padded </code></p>'), html);
  assert.ok(html.includes('<pre><code class="language-md">Before```jsx```After</code></pre>'), html);
  assert.ok(html.includes('<ol><li>Parent<ul><li>Child<ol><li>Grandchild</li></ol></li></ul></li><li>Second</li></ol>'), html);
  const reparsed = markdownToPortableText(markdown);
  assert.deepEqual(reparsed.map(item => item._type === 'code' ? [item.code, item.language] : [item.listItem, item.level, item.children.map(child => [child.text, child.marks])]),
    blocks.map(item => item._type === 'code' ? [item.code, item.language] : [item.listItem, item.level, item.children.map(child => [child.text, child.marks])]));
  assert.equal(portableTextToMarkdown(reparsed), markdown);
});

test('emphasis inside words and literal block prefixes render as written in an independent Markdown renderer', () => {
  const span = (text, marks = []) => ({ _type: 'span', _key: text, text, marks });
  const block = (children, extra = {}) => ({ _type: 'block', _key: children[0].text, style: 'normal', markDefs: [], children, ...extra });
  const literal = ['---', '1) item', '2. item', '~~~', '===', '| a |', '+ plus', '#hash', '    indented'];
  const blocks = [
    block([span('x'), span('a', ['em']), span('y and '), span('a*b_c', ['em']), span('.')]),
    ...literal.map(text => block([span(text)])),
    block([span('- inner')], { listItem: 'bullet', level: 1 }),
    block([span('# quoted')], { style: 'blockquote' }),
  ];
  const markdown = portableTextToMarkdown(blocks);
  const html = marked.parse(markdown).replace(/\n/g, '');
  assert.equal(html, [
    '<p>x<em>a</em>y and <em>a*b_c</em>.</p>',
    ...literal.map(text => `<p>${text.trim()}</p>`),
    '<ul><li>- inner</li></ul>',
    '<blockquote><p># quoted</p></blockquote>',
  ].join(''));
  const reparsed = markdownToPortableText(markdown);
  const shape = items => items.map(item => [item.style, item.listItem, item.children.map(child => [child.text.trim(), child.marks])]);
  assert.deepEqual(shape(reparsed), shape(blocks));
});

test('boundary spaces and link destinations render as written in an independent Markdown renderer', () => {
  const span = (text, marks = []) => ({ _type: 'span', _key: text, text, marks });
  const markDefs = ['https://example.org/a)b', 'https://example.org/a(b', 'https://example.org/a b'].map((href, index) => ({ _type: 'link', _key: `l${index}`, href }));
  const block = { _type: 'block', _key: 'p', style: 'normal', markDefs, children: [
    span('bold ', ['strong']), span('tail and'), span(' italic', ['em']), span(' '),
    span('one', ['l0']), span(' '), span('two', ['l1']), span(' '), span('three', ['l2']),
  ] };
  const markdown = portableTextToMarkdown([block]);
  assert.equal(markdown, '**bold** tail and _italic_ [one](https://example.org/a\\)b) [two](https://example.org/a\\(b) [three](https://example.org/a%20b)');
  assert.equal(marked.parse(markdown).trim(), '<p><strong>bold</strong> tail and <em>italic</em> <a href="https://example.org/a)b">one</a> <a href="https://example.org/a(b">two</a> <a href="https://example.org/a%20b">three</a></p>');
  assert.deepEqual(markdownToPortableText(markdown)[0].markDefs.map(def => def.href), ['https://example.org/a)b', 'https://example.org/a(b', 'https://example.org/a%20b']);
});

test('random inline formatting renders as written in an independent Markdown renderer and exports stably', () => {
  for (const style of ['normal', 'h2']) {
    for (let seed = 1; seed <= 3000; seed++) {
      const block = randomParagraph(seed, style);
      const result = compareParagraph(block);
      assert.deepEqual(result.actual, result.expected, `${style} seed ${seed}: ${result.markdown} -> ${result.html}`);
      assert.equal(result.reexported, result.markdown, `${style} seed ${seed}: stable export`);
    }
  }
});

test('keyword search uses full text, prefers titles, and bounds results', () => {
  const articles = [
    { id: 'a', title: 'Other', summary: '', url: '/docs/a', text: 'Catalog integration and checkout.' },
    { id: 'b', title: 'Catalog integration', summary: '', url: '/docs/b', text: 'Products.' },
  ];
  assert.deepEqual(searchDocs(articles, 'catalog integration').map(item => item.id), ['b', 'a']);
  assert.deepEqual(searchDocs(articles, 'checkout').map(item => item.id), ['a']);
  assert.deepEqual(searchDocs(articles, '<script>'), []);
  assert.deepEqual(searchDocs(articles, 'catalog nonexistent'), []);
  assert.deepEqual(searchDocs(articles, '!!!'), []);
  assert.equal(searchDocs(Array.from({ length: 20 }, (_, i) => ({ ...articles[0], id: String(i) })), 'catalog').length, 10);
});

test('an exact article slug ranks below title and summary matches but above body mentions', () => {
  const article = (id, title, text = '', summary = '') => ({ id, title, text, summary, url: `/docs/${id}` });
  const articles = [
    article('troubleshooting', 'Resolve setup problems'),
    article('reference/configuration', 'Configuration', '', 'Setup options before launch.'),
    article('developers/contribute', 'Make a contribution', 'Use the local setup command.'),
    article('reference/payments', 'Payments', 'Finish setup before testing.'),
    article('store-owners/setup', 'Set up a store'),
    article('developers/setup-notes', 'Developer notes'),
  ];
  assert.deepEqual(searchDocs(articles, 'Setup!').map(item => item.id), [
    'troubleshooting', 'reference/configuration', 'store-owners/setup', 'developers/contribute', 'reference/payments',
  ]);
  assert.deepEqual(searchDocs(articles, 'setup notes').map(item => item.id), ['developers/setup-notes']);
  assert.deepEqual(searchDocs(articles, 'set up a store').map(item => item.id), ['store-owners/setup']);
  assert.deepEqual(searchDocs(articles, 'setup missing').map(item => item.id), []);
});

test('the seed defines the docs collection and holds the thirteen articles as drafts', async () => {
  const { docsSite } = await import('../src/docs/site.ts');
  assert.match(docsSite.description, /Authorize\.net gateway adapter setup not in a stable release yet/);
  assert.match(docsSite.description, /with stock ledger \(DinkusKit Inventory\) planned after v1/);
  const collection = seed.collections.find(item => item.slug === 'docs');
  assert.deepEqual(collection.supports, ['drafts', 'revisions']);
  assert.deepEqual(collection.fields.map(field => [field.slug, field.type]), [
    ['title', 'string'], ['nav_label', 'string'], ['summary', 'text'], ['audience', 'string'], ['product', 'string'],
    ['version_scope', 'string'], ['section', 'select'], ['order', 'integer'], ['body', 'portableText'],
  ]);
  const sections = collection.fields.find(field => field.slug === 'section').validation.options;
  assert.equal(sections.length, 6);
  for (const folder of Object.keys(docsSite.sectionPaths)) assert.ok(sections.includes(folder), `${folder}: a seed section`);

  const entries = seed.content.docs;
  assert.equal(entries.length, 13);
  const articles = selectArticles(docsSite, entries.map(item => ({ id: item.slug, data: { ...item.data, status: item.status } })), true);
  assert.equal(articles.length, 13);
  assert.ok(entries.every(item => item.status === 'draft'), 'every imported article starts unpublished');
  assert.deepEqual(articles.map(article => article.id), [
    'start-here', 'store-owners/setup', 'store-owners/first-product', 'store-owners/test-order',
    'developers/integrate', 'developers/add-on', 'developers/contribute',
    'reference/commerce', 'reference/payments', 'reference/inventory', 'reference/ship', 'troubleshooting', 'ai-assistants',
  ]);
  const ids = new Set(articles.map(article => article.id));
  for (const article of articles) {
    const markdown = portableTextToMarkdown(article.body);
    assert.equal(portableTextToMarkdown(markdownToPortableText(markdown)), markdown, `${article.id}: stable Markdown`);
    assert.match(markdown, /^## /m, `${article.id}: substantive headings`);
    for (const [, href] of markdown.matchAll(/\]\(([^\s)]+)\)/g)) {
      assert.ok(/^(https:\/\/|\/docs\/|#)/.test(href), `${article.id}: source-relative or unsafe link ${href}`);
      if (href.startsWith('/docs/')) assert.ok(ids.has(href.slice('/docs/'.length).split('#')[0]), `${article.id}: unknown article ${href}`);
    }
  }
});

function fakeSearchDom(articles, { inlineJson = null } = {}) {
  const listeners = new Map();
  const docListeners = new Map();
  const makeNode = tag => ({
    tag,
    href: '',
    textContent: '',
    children: [],
    append(...nodes) { this.children.push(...nodes); },
  });
  const input = {
    value: '',
    focused: 0,
    selected: 0,
    focus() { this.focused++; doc.activeElement = input; },
    select() { this.selected++; },
    addEventListener(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
    dispatch(type, event = {}) { for (const fn of listeners.get(type) ?? []) fn(event); },
  };
  const results = {
    hidden: true,
    children: [],
    replaceChildren(...nodes) { this.children = [...nodes]; },
    append(...nodes) { this.children.push(...nodes); },
  };
  const status = { textContent: '' };
  const nav = { hidden: false };
  const search = { hidden: true };
  const inlineElement = inlineJson === null ? null : { textContent: inlineJson };
  const doc = {
    activeElement: null,
    getElementById(id) { return id === DOCS_SEARCH_INLINE_ELEMENT_ID ? inlineElement : null; },
    createElement: tag => makeNode(tag),
    addEventListener(type, fn) { docListeners.set(type, [...(docListeners.get(type) ?? []), fn]); },
    dispatchKeydown(overrides) {
      let prevented = false;
      const event = {
        key: '',
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        defaultPrevented: false,
        target: null,
        preventDefault() { prevented = true; event.defaultPrevented = true; },
        ...overrides,
      };
      for (const fn of docListeners.get('keydown') ?? []) fn(event);
      return prevented;
    },
  };
  return { input, results, status, nav, search, doc, articles };
}

test('createSearchIndexLoader deduplicates concurrent loads, caches, and clears rejected promises for retry', async () => {
  const sample = [{ id: 'start-here', title: 'Start here', summary: 'First steps.', url: '/docs/start-here', text: 'Welcome.' }];
  let calls = 0;
  let release;
  const loader = createSearchIndexLoader(async url => {
    assert.equal(url, '/docs/search.json');
    calls++;
    if (calls === 1) return { ok: false, status: 503, json: async () => [] };
    if (calls === 2) {
      return await new Promise(resolve => {
        release = () => resolve({ ok: true, status: 200, json: async () => sample });
      });
    }
    throw new Error('unexpected extra fetch');
  });

  assert.equal(loader.peek(), null);
  await assert.rejects(() => loader.load(), /HTTP 503/);
  assert.equal(loader.peek(), null);
  assert.equal(calls, 1);

  const first = loader.load();
  const second = loader.load();
  assert.equal(first, second, 'concurrent load() calls share one in-flight promise');
  assert.equal(calls, 2);
  release();
  assert.deepEqual(await Promise.all([first, second]), [sample, sample]);
  assert.equal(loader.peek(), sample);
  assert.equal(await loader.load(), sample);
  assert.equal(calls, 2, 'cached index prevents further fetches');
});

test('createSearchIndexLoader recovers from synchronous fetcher throws and rejects unsafe article URLs', async () => {
  const sample = [{ id: 'start-here', title: 'Start here', summary: 'First steps.', url: '/docs/start-here', text: 'Welcome.' }];
  let calls = 0;
  const loader = createSearchIndexLoader(() => {
    calls++;
    if (calls === 1) throw new Error('sync transport error');
    if (calls === 2) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ ...sample[0], url: 'javascript:alert(1)' }],
      });
    }
    if (calls === 3) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ ...sample[0], url: '//evil.example/docs/start-here' }],
      });
    }
    if (calls === 4) {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => [{ ...sample[0], url: 'https://evil.example/docs/start-here' }],
      });
    }
    return Promise.resolve({ ok: true, status: 200, json: async () => sample });
  });

  await assert.rejects(() => loader.load(), /sync transport error/);
  assert.equal(calls, 1);
  assert.equal(loader.peek(), null);

  await assert.rejects(() => loader.load(), /Docs search index response is invalid/);
  assert.equal(calls, 2);
  assert.equal(loader.peek(), null);

  await assert.rejects(() => loader.load(), /Docs search index response is invalid/);
  assert.equal(calls, 3);
  assert.equal(loader.peek(), null);

  await assert.rejects(() => loader.load(), /Docs search index response is invalid/);
  assert.equal(calls, 4);
  assert.equal(loader.peek(), null);

  assert.deepEqual(await loader.load(), sample);
  assert.equal(calls, 5);
  assert.equal(loader.peek(), sample);
});

test('initDocsSearch lazy-loads on interaction, ignores stale races, handles shortcuts, and retries after failures', async () => {
  const corpus = [
    { id: 'store-owners/test-order', title: 'Complete and verify a test order', summary: 'Place a test order.', url: '/docs/store-owners/test-order', text: 'Checkout verification.' },
    { id: 'start-here', title: 'Start here', summary: 'Choose your path.', url: '/docs/start-here', text: 'Overview.' },
  ];
  let mode = 'fail';
  let fetches = 0;
  let resolveSlow;
  const dom = fakeSearchDom(corpus);
  const { loader } = initDocsSearch(
    { input: dom.input, results: dom.results, status: dom.status, nav: dom.nav, search: dom.search },
    {
      doc: dom.doc,
      loader: createSearchIndexLoader(async () => {
        fetches++;
        if (mode === 'fail') return { ok: false, status: 503, json: async () => [] };
        if (mode === 'slow') {
          return await new Promise(resolve => {
            resolveSlow = () => resolve({ ok: true, status: 200, json: async () => corpus });
          });
        }
        return { ok: true, status: 200, json: async () => corpus };
      }),
    },
  );

  assert.equal(dom.search.hidden, false);
  assert.equal(fetches, 0, 'does not fetch on page load');

  // Typing while the endpoint fails shows an accessible status message and leaves nav usable on clear.
  dom.input.value = 'test';
  dom.input.dispatch('input');
  assert.equal(dom.status.textContent, DOCS_SEARCH_LOADING_MESSAGE);
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fetches, 1);
  assert.equal(dom.status.textContent, DOCS_SEARCH_ERROR_MESSAGE);
  assert.equal(dom.results.hidden, true);
  assert.equal(loader.peek(), null);

  // Next interaction retries cleanly after recovery; clearing while in-flight suppresses stale results.
  mode = 'slow';
  dom.input.dispatch('click');
  assert.equal(fetches, 2);
  assert.equal(dom.status.textContent, DOCS_SEARCH_LOADING_MESSAGE);
  dom.input.value = '';
  dom.input.dispatch('input');
  assert.equal(dom.nav.hidden, false);
  assert.equal(dom.status.textContent, '');
  resolveSlow();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(dom.nav.hidden, false, 'stale query does not hide nav after input was cleared');
  assert.equal(dom.results.children.length, 0);

  // Cached searches render immediately without fetching again.
  dom.input.value = 'test order';
  dom.input.dispatch('input');
  assert.equal(fetches, 2);
  assert.equal(dom.nav.hidden, true);
  assert.equal(dom.results.hidden, false);
  assert.equal(dom.status.textContent, '1 article found');
  assert.equal(dom.results.children[0].children[0].href, '/docs/store-owners/test-order');
  assert.equal(dom.results.children[0].children[0].textContent, 'Complete and verify a test order');

  dom.input.value = 'nonexistent';
  dom.input.dispatch('input');
  assert.equal(dom.status.textContent, DOCS_SEARCH_EMPTY_MESSAGE);
  assert.equal(dom.results.hidden, true);

  // Shortcuts: '/' ignores editable targets, triggers outside them; Cmd/Ctrl+K focuses and selects.
  assert.equal(dom.doc.dispatchKeydown({ key: '/', target: { tagName: 'TEXTAREA' } }), false);
  assert.equal(dom.doc.dispatchKeydown({ key: '/', target: { tagName: 'DIV', isContentEditable: true } }), false);
  assert.equal(dom.doc.dispatchKeydown({ key: '/', target: { tagName: 'BODY' } }), true);
  assert.equal(dom.input.focused, 1);
  assert.equal(dom.input.selected, 1);
  assert.equal(dom.doc.dispatchKeydown({ key: 'k', ctrlKey: true, target: { tagName: 'BODY' } }), true);
  assert.equal(dom.input.focused, 2);
  assert.equal(fetches, 2);
});

test('initDocsSearch uses inline DEV draft corpus without fetching /docs/search.json and falls back when invalid', async () => {
  const draftCorpus = [
    { id: 'draft-guide', title: 'Draft preview guide', summary: 'Unpublished local draft.', url: '/docs/draft-guide', text: 'Local draft walkthrough.' },
    { id: 'start-here', title: 'Start here', summary: 'Choose your path.', url: '/docs/start-here', text: 'Published overview.' },
  ];

  // Valid inline DEV corpus seeds the loader and never fetches /docs/search.json.
  const devDom = fakeSearchDom(draftCorpus, { inlineJson: JSON.stringify(draftCorpus) });
  assert.deepEqual(readInlineSearchIndex(devDom.doc), draftCorpus);
  let devFetches = 0;
  const { loader: devLoader } = initDocsSearch(
    { input: devDom.input, results: devDom.results, status: devDom.status, nav: devDom.nav, search: devDom.search },
    {
      doc: devDom.doc,
      fetcher: async () => {
        devFetches++;
        throw new Error('inline DEV corpus must not trigger network fetch');
      },
    },
  );
  assert.deepEqual(devLoader.peek(), draftCorpus);
  devDom.input.dispatch('focus');
  devDom.doc.dispatchKeydown({ key: '/', target: { tagName: 'BODY' } });
  devDom.input.value = 'draft preview';
  devDom.input.dispatch('input');
  assert.equal(devFetches, 0, 'inline DEV corpus never fetches /docs/search.json');
  assert.equal(devDom.results.hidden, false);
  assert.equal(devDom.status.textContent, '1 article found');
  assert.equal(devDom.results.children[0].children[0].href, '/docs/draft-guide');
  assert.equal(devDom.results.children[0].children[0].textContent, 'Draft preview guide');

  // Malformed or unsafe inline payloads are ignored and fall back cleanly to lazy fetch.
  assert.equal(parseInlineSearchIndex(null), null);
  assert.equal(parseInlineSearchIndex('{invalid json'), null);
  assert.equal(parseInlineSearchIndex(JSON.stringify([{ ...draftCorpus[0], url: 'javascript:alert(1)' }])), null);

  const fallbackCorpus = [draftCorpus[1]];
  const badDom = fakeSearchDom(fallbackCorpus, {
    inlineJson: JSON.stringify([{ ...draftCorpus[0], url: '//evil.example/draft' }]),
  });
  let fallbackFetches = 0;
  const { loader: fallbackLoader } = initDocsSearch(
    { input: badDom.input, results: badDom.results, status: badDom.status, nav: badDom.nav, search: badDom.search },
    {
      doc: badDom.doc,
      fetcher: async url => {
        assert.equal(url, '/docs/search.json');
        fallbackFetches++;
        return { ok: true, status: 200, json: async () => fallbackCorpus };
      },
    },
  );
  assert.equal(fallbackLoader.peek(), null);
  badDom.input.value = 'start here';
  badDom.input.dispatch('input');
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(fallbackFetches, 1);
  assert.equal(badDom.status.textContent, '1 article found');
  assert.equal(badDom.results.children[0].children[0].href, '/docs/start-here');
});
