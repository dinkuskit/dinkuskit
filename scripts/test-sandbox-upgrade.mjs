import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { SCENARIOS, approveSimulation, rejectSimulation, simulateScenario } from '../src/sandbox/dinkus-run.ts';
import { WORK, resetDatabase, start, unusedPort } from './lib/docs-preview.mjs';

// Real pre-upgrade -> post-upgrade CMS proof for /sandbox, on the docs
// preview fixture's own EmDash SQLite database and the shipped Astro routes
// (fixtures/docs-preview/astro.config.mjs injects src/pages/*.astro).
//
// Phase 1 starts from a database seeded exactly as before /sandbox existed,
// except Home, Getting started and Start already carry PUBLISHED custom
// wording an editor published (custom title, description and body that
// differ from the seed). The exact additive DEPLOY.md command
// (pages:import --page sandbox --page start --publish, never pages:sync)
// then runs against that live database. It must install /sandbox additively
// while every published custom title/body stays byte-identical and pending
// drafts stay untouched. The optional Start sandbox_label value is then set
// by the editor in the CMS, as DEPLOY.md instructs. Phase 2 repeats the
// render checks on a fresh database loaded from the current seed.
const OLD_SEED = new URL('../.emdash/seed.json', import.meta.url);
const seed = JSON.parse(readFileSync(new URL('../seed/seed.json', import.meta.url), 'utf8'));
const sandboxSeedPage = seed.content.pages.find(page => page.slug === 'sandbox');
const sandboxSeedBlock = sandboxSeedPage.data.layout.find(block => block._type === 'sandbox_simulator');
const DRAFT_TITLE = 'Editor draft waiting in the admin';
const NOTE_TITLE = 'Unpublished editor note';
const CUSTOM_PUBLISHED = {
  home: { title: 'Custom published Home title', description: 'Custom published Home description for the preserved-title regression.', heading: 'Custom published Home heading', body: 'Custom published Home body that pages:sync would have discarded.' },
  'getting-started': { title: 'Custom published Getting started title', description: 'Custom published Getting started description for the preserved-title regression.', heading: 'Custom published Getting started heading', body: 'Custom published Getting started body that pages:sync would have discarded.' },
  start: { title: 'Custom published Start title', description: 'Custom published Start description for the preserved-title regression.', heading: 'Custom published Start heading', body: 'Custom published Start body that pages:sync would have discarded.' },
};

function preUpgradeSeed() {
  const old = structuredClone(seed);
  old.blockTypes = old.blockTypes.filter(type => type.slug !== 'sandbox_simulator');
  const account = old.blockTypes.find(type => type.slug === 'start_account');
  account.versions[0].fields = account.versions[0].fields.filter(field => field.slug !== 'sandbox_label');
  const layout = old.collections.find(item => item.slug === 'pages').fields.find(field => field.slug === 'layout');
  layout.validation.allowedTypes = layout.validation.allowedTypes.filter(slug => slug !== 'sandbox_simulator');
  old.content.pages = old.content.pages.filter(page => page.slug !== 'sandbox');
  delete old.content.pages.find(page => page.slug === 'start').data.layout.find(block => block._type === 'start_account').sandbox_label;
  for (const [slug, custom] of Object.entries(CUSTOM_PUBLISHED)) {
    const page = old.content.pages.find(entry => entry.slug === slug);
    page.data.title = custom.title;
    page.data.description = custom.description;
    const section = page.data.layout.find(block => block._type === 'text_section');
    if (section) {
      if ('heading' in section) section.heading = custom.heading;
      if ('body' in section) section.body = custom.body;
    }
  }
  return old;
}

// The Storefront-only release (#179): the sandbox page and block type exist,
// but without the optional Books, Payments and Inventory fields, and the
// editor has published custom sandbox wording.
const NEW_SANDBOX_FIELDS = ['books_label', 'books_blurb', 'payments_label', 'payments_blurb', 'inventory_label', 'inventory_blurb'];
const CUSTOM_SANDBOX = {
  title: 'Custom published Sandbox title',
  description: 'Custom published Sandbox description from the Storefront-only release.',
  storefront_label: 'Custom storefront run',
  storefront_blurb: 'Custom storefront blurb an editor published.',
};

function storefrontOnlySeed() {
  const old = structuredClone(seed);
  const type = old.blockTypes.find(entry => entry.slug === 'sandbox_simulator');
  for (const version of type.versions) version.fields = version.fields.filter(field => !NEW_SANDBOX_FIELDS.includes(field.slug));
  const page = old.content.pages.find(entry => entry.slug === 'sandbox');
  page.data.title = CUSTOM_SANDBOX.title;
  page.data.description = CUSTOM_SANDBOX.description;
  const block = page.data.layout.find(entry => entry._type === 'sandbox_simulator');
  for (const slug of NEW_SANDBOX_FIELDS) delete block[slug];
  block.storefront_label = CUSTOM_SANDBOX.storefront_label;
  block.storefront_blurb = CUSTOM_SANDBOX.storefront_blurb;
  return old;
}

function runPages(base, token, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', 'scripts/pages-import.mjs', '--url', base, ...args], {
      env: { ...process.env, EMDASH_TOKEN: token }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    child.on('error', reject);
    child.on('exit', code => resolve({ code, output }));
  });
}

// The exact documented additive upgrade command from DEPLOY.md ("Load the
// Sandbox page"): schema/page import only, never broad pages:sync, so
// published page data is preserved.
const ADDITIVE_ARGS = ['--page', 'sandbox', '--page', 'start', '--publish'];

async function boot() {
  await resetDatabase();
  mkdirSync(WORK, { recursive: true });
  const server = start('development', await unusedPort());
  await server.ready();
  const bypass = await (await server.request('/_emdash/api/setup/dev-bypass?token=1', { method: 'POST' })).json();
  const token = bypass.data?.token;
  assert.ok(token, `dev setup returned an API token: ${JSON.stringify(bypass).slice(0, 300)}`);
  const api = async (path, options = {}) => {
    const response = await server.request(`/_emdash/api${path}`, {
      ...options,
      headers: { authorization: `Bearer ${token}`, 'x-emdash-request': '1', ...(options.body ? { 'content-type': 'application/json' } : {}), ...options.headers },
    });
    return { status: response.status, payload: await response.json().catch(() => null) };
  };
  const getPage = async slug => {
    const found = await api(`/content/pages/${slug}`);
    return { status: found.status, item: found.payload?.data?.item, rev: found.payload?.data?._rev };
  };
  return { server, token, api, getPage };
}

const liveData = item => (item.draftRevisionId ? item.liveData : item.data);

const htmlText = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// The labels each run should show: the stored block's own field when it is
// filled, otherwise the engine copy (a block saved before the field existed).
function expectedCopy(block) {
  const prefix = { 'storefront-triad': 'storefront', 'books-reconciliation': 'books', 'payments-payable': 'payments', 'inventory-reservation': 'inventory' };
  return Object.fromEntries(SCENARIOS.map(item => [item.id, {
    label: block[`${prefix[item.id]}_label`] || item.title,
    blurb: block[`${prefix[item.id]}_blurb`] || item.blurb,
  }]));
}

async function assertSandboxRendered(server, label, page = sandboxSeedPage.data) {
  const block = page.layout.find(entry => entry._type === 'sandbox_simulator');
  const copy = expectedCopy(block);
  assert.equal(SCENARIOS.length, 4, `${label}: storefront, books, payments and inventory runs`);
  for (const { id } of SCENARIOS) {
    const path = id === 'storefront-triad' ? '/sandbox' : `/sandbox?scenario=${id}`;
    const response = await server.request(path);
    assert.equal(response.status, 200, `${label}: ${path} status`);
    const html = await response.text();
    const simulation = simulateScenario(id);
    const approvedStep = approveSimulation(simulation).trace.at(-1);
    const rejectedStep = rejectSimulation(simulation).trace.at(-1);
    assert.match(html, new RegExp(`<h1>${escapeRegExp(page.title)}</h1>`), `${label} ${id}: CMS page title renders`);
    assert.ok(html.includes(htmlText(page.description)), `${label} ${id}: CMS page introduction renders`);
    assert.match(html, /data-native-blocks/, `${label} ${id}: CMS native blocks render`);
    assert.match(html, new RegExp(`<strong[^>]*>${escapeRegExp(htmlText(copy[id].label))}</strong>`), `${label} ${id}: active run label renders`);
    assert.ok(html.includes(htmlText(copy[id].blurb)), `${label} ${id}: active run blurb renders`);
    for (const item of SCENARIOS) {
      const link = new RegExp(`<a href="/sandbox\\?scenario=${item.id}" data-sandbox-scenario="${item.id}"[^>]*?${item.id === id ? ' aria-current="page"' : ''}[^>]*>${escapeRegExp(htmlText(copy[item.id].label))}</a>`);
      assert.match(html, link, `${label} ${id}: 1-click link to ${item.id}`);
    }
    assert.equal(html.match(/data-sandbox-scenario="[^"]+" aria-current="page"/g)?.length, 1, `${label} ${id}: exactly one active run`);
    assert.ok(html.includes(`Plan Surface: ${htmlText(simulation.title)}`), `${label} ${id}: plan surface renders the engine run`);
    assert.match(html, /Trace Panel: plugin calls in order/, `${label} ${id}: trace panel renders`);
    for (const entry of simulation.trace) assert.ok(html.includes(htmlText(entry.detail)), `${label} ${id}: trace step ${entry.step} renders`);
    assert.ok(html.includes(`data-approved-action="${approvedStep.action}"`), `${label} ${id}: trace panel embeds approved trace step`);
    assert.ok(html.includes(`data-rejected-action="${rejectedStep.action}"`), `${label} ${id}: trace panel embeds rejected trace step`);
    for (const invariant of simulation.invariants) assert.ok(html.includes(htmlText(invariant)), `${label} ${id}: invariant renders: ${invariant}`);
    assert.match(html, /<strong data-sandbox-status-text[^>]*>WAITING_FOR_HUMAN<\/strong><span data-sandbox-status-suffix[^>]*>\. Nothing has committed yet\.<\/span>/, `${label} ${id}: full waiting status message renders`);
    assert.match(html, /<button type="button" data-sandbox-approve[^>]*>Approve simulation<\/button>/, `${label} ${id}: approve control renders`);
    assert.match(html, /<button type="button" data-sandbox-reject[^>]*>Reject simulation<\/button>/, `${label} ${id}: reject control renders`);
    assert.match(html, /<button type="button" data-sandbox-reset[^>]*>Reset sandbox to empty<\/button>/, `${label} ${id}: reset control renders`);
    assert.match(html, /<p data-sandbox-restart-wrap[^>]*hidden[^>]*><button type="button" data-sandbox-restart[^>]*>Simulate a Dinkus Run<\/button>/, `${label} ${id}: restart control renders hidden until reset`);
    assert.match(html, /aria-labelledby="sandbox-plan-heading"/, `${label} ${id}: surface keeps its accessible label`);
    assert.match(html, new RegExp(`<a href="${escapeRegExp(block.back_href)}"[^>]*>${escapeRegExp(block.back_label)}</a>`), `${label} ${id}: CMS back link renders`);
    assert.doesNotMatch(html, /Content is not available yet/, `${label} ${id}: no unavailable placeholder`);
  }

  // Unknown or retired scenario query params safely fall back to the Storefront order workflow.
  const storefront = simulateScenario('storefront-triad');
  for (const retired of ['inventory-payables', 'not-a-run', '']) {
    const fallbackResponse = await server.request(`/sandbox?scenario=${retired}`);
    assert.equal(fallbackResponse.status, 200, `${label}: query ${JSON.stringify(retired)} stays HTTP 200`);
    const fallbackHtml = await fallbackResponse.text();
    assert.ok(fallbackHtml.includes(`Plan Surface: ${htmlText(storefront.title)}`), `${label}: query ${JSON.stringify(retired)} renders the storefront order workflow`);
  }
  console.log(`PASS ${label}: shipped /sandbox route renders all ${SCENARIOS.length} runs (storefront, books, payments, inventory) with CMS labels, 1-click picker links, engine plan/trace/invariants, full WAITING_FOR_HUMAN status and approve/reject/reset/restart controls`);
}

// EmDash reads .emdash/seed.json before seed/seed.json; the copy is the
// pre-upgrade site exactly as a database that finished setup before
// /sandbox would hold it, with published custom wording on the three pages.
assert.ok(!existsSync(OLD_SEED), '.emdash/seed.json already exists; refusing to replace it');
mkdirSync(new URL('./', OLD_SEED), { recursive: true });
writeFileSync(OLD_SEED, JSON.stringify(preUpgradeSeed()));

let phase = await boot();
try {
  const { server, token, api, getPage } = phase;

  // Pre-upgrade state: published custom pages render through the shipped
  // routes, /sandbox is the same 503 as a CMS page that was never loaded.
  const before = {};
  for (const slug of ['home', 'getting-started', 'start']) {
    const page = await getPage(slug);
    assert.equal(page.status, 200, `pre-upgrade ${slug} exists`);
    assert.equal(page.item.status, 'published', `pre-upgrade ${slug} is published`);
    before[slug] = liveData(page.item);
    assert.ok(isDeepStrictEqual(before[slug], preUpgradeSeed().content.pages.find(entry => entry.slug === slug).data), `pre-upgrade ${slug} matches the old seed`);
    assert.equal(before[slug].title, CUSTOM_PUBLISHED[slug].title, `pre-upgrade ${slug} carries the published custom title`);
    assert.equal(before[slug].description, CUSTOM_PUBLISHED[slug].description, `pre-upgrade ${slug} carries the published custom description`);
  }
  assert.equal((await getPage('sandbox')).status, 404, 'pre-upgrade database has no sandbox page');
  const missing = await server.request('/sandbox');
  assert.equal(missing.status, 503, 'pre-upgrade /sandbox answers the CMS 503, not a crash');
  assert.match(await missing.text(), /Content is not available yet/);
  assert.equal((await server.request('/')).status, 200, 'pre-upgrade / renders');
  assert.equal((await server.request('/getting-started')).status, 200, 'pre-upgrade /getting-started renders');
  const startBefore = await (await server.request('/start')).text();
  assert.match(startBefore, /href="\/account\/signup">Create account</, 'pre-upgrade /start keeps its account actions');
  assert.doesNotMatch(startBefore, /href="\/sandbox"/, 'pre-upgrade /start has no sandbox link yet');
  console.log(`PASS pre-upgrade: real EmDash SQLite database seeded without /sandbox serves /, /getting-started and /start; /sandbox is a clean 503; published custom titles: home=${JSON.stringify(CUSTOM_PUBLISHED.home.title)} getting-started=${JSON.stringify(CUSTOM_PUBLISHED['getting-started'].title)} start=${JSON.stringify(CUSTOM_PUBLISHED.start.title)}`);

  // An unpublished editor draft on an existing page, plus an unrelated
  // draft page the additive upgrade never names.
  const gs = await getPage('getting-started');
  const drafted = await api(`/content/pages/${gs.item.id}`, {
    method: 'PUT', body: JSON.stringify({ data: { ...gs.item.data, title: DRAFT_TITLE }, _rev: gs.rev }),
  });
  assert.equal(drafted.status, 200, `stage editor draft: ${JSON.stringify(drafted.payload).slice(0, 300)}`);
  const note = await api('/content/pages', {
    method: 'POST', body: JSON.stringify({ slug: 'editor-note', status: 'draft', data: { title: NOTE_TITLE, description: 'Waiting for an editor.', layout: [] } }),
  });
  assert.ok(note.status === 200 || note.status === 201, `stage unrelated draft page: HTTP ${note.status} ${JSON.stringify(note.payload).slice(0, 300)}`);
  const assertDraftsPreserved = async where => {
    const page = await getPage('getting-started');
    assert.ok(page.item.draftRevisionId, `${where}: editor draft revision still waiting`);
    assert.equal(page.item.data.title, DRAFT_TITLE, `${where}: editor draft wording untouched`);
    assert.ok(isDeepStrictEqual(liveData(page.item), before['getting-started']), `${where}: published getting-started untouched`);
    const unrelated = await getPage('editor-note');
    assert.equal(unrelated.item.status, 'draft', `${where}: unrelated page still an unpublished draft`);
    assert.equal(unrelated.item.data.title, NOTE_TITLE, `${where}: unrelated draft wording untouched`);
  };
  await assertDraftsPreserved('staged');

  // The exact documented additive upgrade command from DEPLOY.md:
  // pages:import --page sandbox --page start --publish. It installs
  // /sandbox and the optional Start sandbox_label schema field without
  // ever running broad pages:sync across the four seeded pages.
  const imported = await runPages(server.base, token, ADDITIVE_ARGS);
  assert.equal(imported.code, 0, imported.output);
  assert.match(imported.output, /^Added block type sandbox_simulator$/m, imported.output);
  assert.match(imported.output, /^Added sandbox_label to block type start_account$/m, imported.output);
  assert.match(imported.output, /^Allowed sandbox_simulator in the pages layout$/m, imported.output);
  assert.match(imported.output, /^Added draft page sandbox$/m, imported.output);
  assert.match(imported.output, /^Published page sandbox$/m, imported.output);
  assert.match(imported.output, /^Kept existing page start$/m, imported.output);
  assert.doesNotMatch(imported.output, /Updated page (home|getting-started|start|sandbox)/, 'additive import never updates a published page');
  for (const slug of ['home', 'getting-started', 'start']) {
    const after = liveData((await getPage(slug)).item);
    assert.ok(isDeepStrictEqual(after, before[slug]), `additive upgrade leaves published ${slug} byte-identical`);
    assert.equal(after.title, CUSTOM_PUBLISHED[slug].title, `additive upgrade preserves published ${slug} title ${JSON.stringify(CUSTOM_PUBLISHED[slug].title)}`);
    assert.equal(after.description, CUSTOM_PUBLISHED[slug].description, `additive upgrade preserves published ${slug} description`);
    console.log(`PASS preserved published ${slug} title byte-identical after additive upgrade: ${JSON.stringify(after.title)}`);
  }
  await assertDraftsPreserved('after additive upgrade');
  const types = await api('/schema/block-types');
  const accountType = (types.payload?.data?.items ?? []).find(type => type.slug === 'start_account');
  const activeFields = accountType.versions.find(version => version.version === accountType.currentVersion).fields.map(field => field.slug);
  assert.ok(activeFields.includes('sandbox_label'), 'additive import added the optional sandbox_label field to the existing block type');
  assert.equal((await server.request('/')).status, 200, 'upgraded / still renders');
  await assertSandboxRendered(server, 'upgraded database after additive upgrade');
  const startBeforeLabel = await (await server.request('/start')).text();
  assert.doesNotMatch(startBeforeLabel, /href="\/sandbox"/, 'additive import leaves the Start sandbox_label empty for the editor to set');
  console.log('PASS upgrade: actual additive pages:import installed+published /sandbox, added the sandbox_label schema field, kept Home, Getting started and Start published custom titles byte-identical, and left the editor draft and unrelated draft untouched');

  // The editor sets the optional sandbox_label on /start in the CMS, as
  // DEPLOY.md instructs, without pages:sync overwriting published data.
  const startPage = await getPage('start');
  const editedStart = structuredClone(liveData(startPage.item));
  editedStart.layout.find(block => block._type === 'start_account').sandbox_label = 'Simulate a Dinkus Run';
  const savedStart = await api(`/content/pages/${startPage.item.id}`, {
    method: 'PUT', body: JSON.stringify({ data: editedStart, _rev: startPage.rev }),
  });
  assert.equal(savedStart.status, 200, `editor sets sandbox_label: ${JSON.stringify(savedStart.payload).slice(0, 300)}`);
  const toPublishStart = await getPage('start');
  const publishedStart = await api(`/content/pages/${toPublishStart.item.id}/publish`, {
    method: 'POST', body: JSON.stringify(toPublishStart.rev ? { _rev: toPublishStart.rev } : {}),
  });
  assert.equal(publishedStart.status, 200, `publish editor Start edit: ${JSON.stringify(publishedStart.payload).slice(0, 300)}`);
  const startAfterLabel = await (await server.request('/start')).text();
  assert.match(startAfterLabel, /href="\/sandbox">Simulate a Dinkus Run</, 'editor-set /start renders the CMS sandbox link');
  assert.match(startAfterLabel, /href="\/account\/signup">Create account</, 'editor-set /start keeps its original account actions first');
  const startLive = liveData((await getPage('start')).item);
  assert.equal(startLive.title, CUSTOM_PUBLISHED.start.title, `editor label step preserves published Start title ${JSON.stringify(CUSTOM_PUBLISHED.start.title)}`);
  assert.equal(startLive.description, CUSTOM_PUBLISHED.start.description, 'editor label step preserves published Start description');
  for (const slug of ['home', 'getting-started']) {
    assert.ok(isDeepStrictEqual(liveData((await getPage(slug)).item), before[slug]), `editor label step leaves published ${slug} byte-identical`);
  }
  await assertDraftsPreserved('after editor sandbox_label');
  await assertSandboxRendered(server, 'upgraded database after editor sandbox_label');
  console.log('PASS editor step: setting the optional sandbox_label in the CMS added the /start link while the published custom Start title stayed byte-identical and drafts stayed untouched');

  await server.stop();

  // Phase 1b: a database that already runs the Storefront-only /sandbox (the
  // block type without the Books, Payments and Inventory fields) and whose
  // editor published custom sandbox wording. The same additive command adds
  // only the six optional fields, keeps the published page byte-identical,
  // and the three new runs render with the engine's built-in labels.
  writeFileSync(OLD_SEED, JSON.stringify(storefrontOnlySeed()));
  phase = await boot();
  {
    const { server: legacyServer, token: legacyToken, api: legacyApi, getPage: legacyGetPage } = phase;
    const legacySandbox = await legacyGetPage('sandbox');
    assert.equal(legacySandbox.item?.status, 'published', 'Storefront-only database has a published /sandbox');
    const sandboxBefore = liveData(legacySandbox.item);
    assert.equal(sandboxBefore.title, CUSTOM_SANDBOX.title, 'Storefront-only /sandbox carries the published custom title');
    await assertSandboxRendered(legacyServer, 'Storefront-only database before the additive import', sandboxBefore);
    const added = await runPages(legacyServer.base, legacyToken, ADDITIVE_ARGS);
    assert.equal(added.code, 0, added.output);
    assert.match(added.output, new RegExp(`^Added ${NEW_SANDBOX_FIELDS.join(', ')} to block type sandbox_simulator$`, 'm'), added.output);
    assert.match(added.output, /^Kept existing page sandbox$/m, added.output);
    assert.match(added.output, /^Kept existing page start$/m, added.output);
    assert.doesNotMatch(added.output, /Published page|Updated page/, 'the additive import publishes nothing on an existing sandbox');
    const sandboxAfter = liveData((await legacyGetPage('sandbox')).item);
    assert.ok(isDeepStrictEqual(sandboxAfter, sandboxBefore), 'additive import leaves the published sandbox page byte-identical');
    const legacyTypes = await legacyApi('/schema/block-types');
    const sandboxType = (legacyTypes.payload?.data?.items ?? []).find(type => type.slug === 'sandbox_simulator');
    const sandboxFields = sandboxType.versions.find(version => version.version === sandboxType.currentVersion).fields.map(field => field.slug);
    for (const slug of NEW_SANDBOX_FIELDS) assert.ok(sandboxFields.includes(slug), `additive import added the optional ${slug} field`);
    await assertSandboxRendered(legacyServer, 'Storefront-only database after the additive import', sandboxAfter);
    console.log(`PASS Storefront-only upgrade: additive pages:import added ${NEW_SANDBOX_FIELDS.join(', ')} to sandbox_simulator, kept the published custom sandbox title ${JSON.stringify(CUSTOM_SANDBOX.title)} byte-identical, and the Books, Payments and Inventory runs render with engine labels`);
    await legacyServer.stop();
  }

  // Phase 2: a fresh database loads the current seed (with /sandbox) at
  // setup, and the same additive command is a clean no-op there.
  rmSync(OLD_SEED, { force: true });
  phase = await boot();
  const fresh = phase;
  const freshSandbox = await fresh.getPage('sandbox');
  assert.equal(freshSandbox.item?.status, 'published', 'fresh database seeds /sandbox published');
  await assertSandboxRendered(fresh.server, 'fresh database from current seed');
  const kept = await runPages(fresh.server.base, fresh.token, ADDITIVE_ARGS);
  assert.equal(kept.code, 0, kept.output);
  assert.match(kept.output, /^Kept existing block type sandbox_simulator$/m, kept.output);
  assert.match(kept.output, /^Kept existing page sandbox$/m, kept.output);
  assert.match(kept.output, /^Kept existing page start$/m, kept.output);
  const freshStart = await (await fresh.server.request('/start')).text();
  assert.match(freshStart, /href="\/sandbox">Simulate a Dinkus Run</, 'fresh /start renders the seeded sandbox link');
  await assertSandboxRendered(fresh.server, 'fresh database after no-op additive pages:import');
  console.log('PASS fresh database: current seed installs /sandbox at setup and the additive command keeps it; the shipped route renders identically');
} finally {
  await phase.server.stop();
  rmSync(OLD_SEED, { force: true });
}
