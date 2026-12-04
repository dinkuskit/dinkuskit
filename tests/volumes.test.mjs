import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, existsSync } from 'node:fs';
import {
  FOOLISH_ASSUMPTIONS,
  MARGIN_CALLOUTS,
  UMBRELLA_POSITIONING,
  VOLUMES,
  VOLUME_PATHS,
  getVolume,
  volumePath,
} from '../src/volumes.ts';
import { PLUGIN_DOCS } from '../src/docs/releases.ts';
import { parseUpdate } from '../src/docs/updates.ts';
import { markdownToPortableText, portableTextToMarkdown } from '../src/docs/portable-text.ts';
import { selectArticles } from '../src/docs/catalog.ts';
import { docsSite } from '../src/docs/site.ts';
import { CORE_PUBLIC_PATHS, sitemapXml } from '../src/seo.ts';

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const seed = JSON.parse(read('seed/seed.json'));

test('the shelf holds exactly the five series volumes in reading order', () => {
  assert.deepEqual(VOLUMES.map(volume => volume.packageName), [
    '@dinkuskit/commerce',
    '@dinkuskit/payments',
    '@dinkuskit/ship',
    '@dinkuskit/inventory',
    '@dinkuskit/books',
  ]);
  assert.deepEqual(VOLUME_PATHS, ['/volumes', '/volumes/commerce', '/volumes/payments', '/volumes/ship', '/volumes/inventory', '/volumes/books']);
  assert.equal(getVolume('commerce')?.name, 'Commerce');
  assert.equal(getVolume('nope'), undefined);
  assert.match(UMBRELLA_POSITIONING.eyebrow, /Single-Operator Business OS/);
  assert.match(UMBRELLA_POSITIONING.headline, /Enterprise business tools\. Zero enterprise bloat\. So easy a Dinkus could do it\./);
  assert.match(UMBRELLA_POSITIONING.subhead, /One operator\. Real business tools\. Supervised agents\./);
});

test('availability matches the stable Registry releases described by the reference articles', () => {
  for (const volume of VOLUMES) {
    if (volume.availability === 'available') {
      assert.ok(volume.release, `${volume.slug}: an available volume names its release`);
      const source = read(`docs/updates/${volume.release.referencePath.replace('/docs/', '')}.md`);
      assert.ok(source.includes(`version_scope: "${volume.release.versionScope}"`), `${volume.slug}: version scope matches its reference article`);
      assert.ok(source.includes(volume.release.registryName), `${volume.slug}: registry name matches its reference article`);
      assert.ok(Object.hasOwn(PLUGIN_DOCS, volume.slug), `${volume.slug}: a plugin-owned reference article exists`);
    } else {
      assert.equal(volume.release, undefined, `${volume.slug}: a planned volume claims no release`);
      assert.ok(!Object.hasOwn(PLUGIN_DOCS, volume.slug), `${volume.slug}: no stable-release reference publishing yet`);
      assert.match(volume.statusLine, /Planned/, `${volume.slug}: the cover says Planned`);
      assert.match(volume.statusLine, /no Registry install yet/i, `${volume.slug}: the cover denies a current install`);
      for (const step of volume.steps) {
        if (/install/i.test(step) && !/nothing to install/i.test(step)) {
          assert.ok(step.startsWith('When this volume ships'), `${volume.slug}: a planned install step is future-conditional: ${step}`);
        }
        assert.doesNotMatch(step, /install .* today|get live today/i, `${volume.slug}: no present-tense install instruction`);
      }
    }
  }
  assert.deepEqual(VOLUMES.filter(volume => volume.availability === 'planned').map(volume => volume.slug), ['inventory', 'books']);
});

test('every volume carries a complete 60-Second Cheat Sheet and all three margin callouts', () => {
  const expectedHeadings = {
    commerce: '3 steps to run a TEST order',
    payments: '3 steps to run a TEST payment',
    ship: '3 steps to practise in sandbox — not live mailing',
    inventory: '3 steps when this volume ships (not available yet)',
    books: '3 steps when this volume ships (not available yet)',
  };
  for (const volume of VOLUMES) {
    assert.ok(volume.solves.length > 40, `${volume.slug}: states what it solves standalone`);
    assert.equal(volume.stepsHeading, expectedHeadings[volume.slug], `${volume.slug}: the steps heading names the outcome its steps actually reach`);
    assert.doesNotMatch(volume.stepsHeading, /to get live/, `${volume.slug}: no premature live-readiness promise`);
    assert.equal(volume.steps.length, 3, `${volume.slug}: exactly 3 steps`);
    if (volume.slug === 'commerce') {
      assert.match(volume.steps[2], /TEST order/, 'commerce: the last step proves a TEST order');
      assert.match([...volume.humanGated, ...volume.callouts.map(callout => callout.body)].join(' '), /TEST to live/, 'commerce: live activation stays a gated step after the TEST order');
    }
    if (volume.slug === 'payments') {
      assert.match(volume.steps[2], /TEST payment/, 'payments: the last step proves a TEST payment');
      assert.match([...volume.humanGated, ...volume.callouts.map(callout => callout.body)].join(' '), /TEST to live|enabling live payments/, 'payments: live activation stays a gated step after the TEST payment');
    }
    assert.ok(volume.unlocks.length >= 1 && volume.unlocks.every(item => item.startsWith('With ')), `${volume.slug}: unlocks name a peer volume`);
    assert.ok(volume.humanGated.length >= 2, `${volume.slug}: states what stays human-gated`);
    assert.deepEqual(volume.callouts.map(callout => callout.kind), ['shortcut', 'under-the-hood', 'human-gate'], `${volume.slug}: one callout of each kind, in order`);
    for (const callout of volume.callouts) assert.ok(callout.title && callout.body.length > 40, `${volume.slug}/${callout.kind}: a titled, substantive callout`);
    assert.match(volume.humanGated.join(' '), /agent/i, `${volume.slug}: the human-gated list covers agents`);
  }
  assert.deepEqual(Object.values(MARGIN_CALLOUTS).map(callout => callout.marker), ['*** DINKUS SHORTCUT', '*** UNDER THE HOOD', '*** HUMAN GATE']);
});

test('Chapter 0 states the four foolish assumptions once, in the shared data', () => {
  assert.equal(FOOLISH_ASSUMPTIONS.length, 4);
  const text = FOOLISH_ASSUMPTIONS.join(' ');
  assert.match(text, /no DevOps team/i);
  assert.match(text, /read each volume independently/i);
  assert.match(text, /Payments and Ship each require Commerce installed and connected first/i);
  assert.doesNotMatch(text, /every volume works on its own|install only the single plugin/i);
  assert.match(text, /agents start read-only/i);
  assert.match(text, /human confirmation gate before anything moves money, stock, or locks a period/i);
});

test('the pages and components render the required blocks from the shared data', () => {
  const index = read('src/pages/volumes/index.astro');
  const overview = read('src/pages/volumes/[slug].astro');
  const cheatSheet = read('src/components/CheatSheet.astro');
  const callout = read('src/components/MarginCallout.astro');
  const assumptions = read('src/components/FoolishAssumptions.astro');
  for (const [name, source] of [['index', index], ['overview', overview]]) {
    assert.ok(source.includes('<FoolishAssumptions'), `${name}: Chapter 0 renders`);
    assert.ok(source.includes('MarginCallout'), `${name}: margin callouts render`);
  }
  assert.ok(index.includes('UMBRELLA_POSITIONING.headline') && index.includes('UMBRELLA_POSITIONING.subhead'), 'index: umbrella positioning renders');
  assert.ok(index.includes('volumePath(volume)') && index.includes('volume.statusLine'), 'index: every volume card shows its status line');
  assert.ok(overview.includes('<CheatSheet volume={volume}'), 'overview: the cheat sheet renders');
  assert.ok(overview.includes('prerender = false') && overview.includes('getVolume('), 'overview: server-rendered route per volume');
  assert.ok(cheatSheet.includes('60-Second Dinkus Cheat Sheet'), 'cheat sheet: the inside-cover title');
  assert.ok(cheatSheet.includes('volume.stepsHeading'), 'cheat sheet: the steps heading comes from the shared volume data');
  assert.ok(read('src/volumes.ts').includes("'3 steps to run a TEST order'") && read('src/volumes.ts').includes("'3 steps to run a TEST payment'"), 'volumes: Commerce and Payments name the TEST outcome their steps prove');
  assert.ok(read('src/volumes.ts').includes("'3 steps to practise in sandbox — not live mailing'") && read('src/volumes.ts').includes("'3 steps when this volume ships (not available yet)'"), 'volumes: Ship 0.3.1 and planned volumes never say get live');
  assert.ok(!cheatSheet.includes("'3 steps to get live'") && !cheatSheet.includes('volume.slug === \'ship\''), 'cheat sheet: no available volume promises live readiness');
  for (const label of ['What it solves on its own', 'What unlocks with a second volume', 'What stays human-gated']) {
    assert.ok(cheatSheet.includes(label), `cheat sheet: ${label}`);
  }
  assert.ok(callout.includes('<details') && callout.includes("kind === 'under-the-hood'"), 'callout: Under the Hood is collapsible');
  assert.ok(callout.includes('callout.marker'), 'callout: the *** marker comes from the shared table');
  assert.ok(assumptions.includes('Chapter 0') && assumptions.includes('Foolish Assumptions') && assumptions.includes('FOOLISH_ASSUMPTIONS.map'), 'assumptions: Chapter 0 renders the shared list');
});

test('the start page and the start-here article carry Chapter 0', () => {
  assert.ok(read('src/pages/start.astro').includes('<FoolishAssumptions slot="after-intro"'), '/start renders Chapter 0');
  assert.ok(read('src/components/ContentPage.astro').includes('<slot name="after-intro"'), 'ContentPage offers the after-intro slot');
  const update = parseUpdate(read('docs/updates/start-here.md'), 'start-here.md');
  const markdown = portableTextToMarkdown(markdownToPortableText(update.body));
  assert.match(markdown, /Chapter 0: Foolish Assumptions/);
  assert.match(markdown, /no DevOps team/i);
  assert.match(markdown, /agents start read-only/i);
  for (const marker of ['DINKUS SHORTCUT', 'UNDER THE HOOD', 'HUMAN GATE']) assert.ok(markdown.includes(marker), `start-here: ${marker} survives the Portable Text round-trip`);
  assert.ok(markdown.includes('\\*\\*\\* DINKUS SHORTCUT'), 'start-here: the literal *** marker survives escaped');
});

test('every internal link from volume data and pages resolves to a known route', () => {
  const seedArticles = selectArticles(docsSite, seed.content.docs.map(entry => ({ id: entry.slug, data: { ...entry.data, status: 'published', updatedAt: '2026-10-20T00:00:00Z' } })));
  const known = new Set([
    ...CORE_PUBLIC_PATHS,
    ...VOLUME_PATHS,
    '/docs',
    ...seedArticles.map(article => `/docs/${article.id}`),
  ]);
  const sources = [
    ...VOLUMES.flatMap(volume => [...volume.steps, ...volume.unlocks, ...(volume.release ? [volume.release.referencePath] : [])]),
    read('src/pages/volumes/index.astro'),
    read('src/pages/volumes/[slug].astro'),
    parseUpdate(read('docs/updates/start-here.md'), 'start-here.md').body,
  ].join('\n');
  const links = new Set([...sources.matchAll(/(?:href="|\]\()(\/[A-Za-z0-9\-/]+)/g)].map(match => match[1].replace(/\/+$/, '') || '/'));
  assert.ok(links.size > 0, 'the scan found internal links');
  for (const link of links) assert.ok(known.has(link), `broken internal link: ${link}`);
  for (const volume of VOLUMES) {
    assert.ok(existsSync(new URL('../src/pages/volumes/[slug].astro', import.meta.url)), 'volume route file exists');
    assert.equal(volumePath(volume), `/volumes/${volume.slug}`);
  }
});

test('Payments and Ship copy matches their published contracts', () => {
  const payments = getVolume('payments');
  const ship = getVolume('ship');
  const paymentsText = [payments.solves, ...payments.steps, ...payments.callouts.map(callout => callout.body)].join(' ');
  assert.match(paymentsText, /provider lookup/i, 'payments: provider lookup is the confirmation authority');
  assert.match(paymentsText, /webhook only wakes reconciliation/i, 'payments: a webhook only wakes reconciliation');
  assert.match(paymentsText, /acknowledges that checkout/i, 'payments: Commerce order acknowledgement is separate');
  assert.doesNotMatch(paymentsText, /only a verified webhook[^.]*evidence/i, 'payments: a webhook is never the payment evidence');
  const shipText = [ship.statusLine, ship.solves, ...ship.steps, ...ship.unlocks, ...ship.humanGated, ...ship.callouts.map(callout => `${callout.title} ${callout.body}`)].join(' ');
  assert.match(ship.statusLine, /Available now on the EmDash Registry as dinkus-ship \(Ship 0\.3\.1\)/, 'ship: Registry availability is preserved');
  assert.match(shipText, /sandbox\/practice only, not live mailing/i, 'ship: labelled sandbox/practice, not live mailing');
  assert.match(shipText, /live postage is unavailable in Ship 0\.3\.1/i, 'ship: live postage unavailable');
  assert.match(shipText, /cannot (?:be used to )?mail a parcel|cannot mail/i, 'ship: sandbox PDFs cannot mail parcels');
  assert.doesNotMatch(shipText, /spends (?:postage|money)|spends postage from|once real orders need postage/i, 'ship: no real-postage purchase claim in 0.3.1');
  const shelf = read('src/pages/volumes/index.astro');
  assert.match(shelf, /Payments and Ship each require Commerce installed and connected first/i, 'shelf: Commerce prerequisite stated');
  assert.doesNotMatch(shelf, /install that one plugin|each volume is one standalone/i, 'shelf: no single-plugin promise');
  const startHere = parseUpdate(read('docs/updates/start-here.md'), 'start-here.md').body;
  assert.match(startHere, /Payments and Ship each require Commerce installed and connected first/i, 'start-here: Commerce prerequisite stated');
  assert.match(startHere, /live postage is unavailable/i, 'start-here: Ship sandbox limit stated');
  assert.match(startHere, /provider lookup/i, 'start-here: provider lookup stated');
  for (const page of ['src/pages/volumes/index.astro', 'src/pages/volumes/[slug].astro']) {
    assert.ok(read(page).includes('export const prerender = false;'), `${page}: prerender stays false`);
  }
});

test('volume routes are in the sitemap and titled as part of the business OS', () => {
  const xml = sitemapXml([]);
  for (const path of VOLUME_PATHS) assert.ok(xml.includes(`<loc>https://dinkuskit.com${path}</loc>`), `sitemap: ${path}`);
  assert.ok(read('src/layouts/Site.astro').includes('href="/volumes"'), 'the header links to the shelf');
  assert.ok(read('docs/modular-volumes.md').includes('*** HUMAN GATE'), 'the authoring guide documents the callouts');
});
