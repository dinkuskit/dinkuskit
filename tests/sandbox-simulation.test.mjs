import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

import {
  SCENARIOS,
  WAITING_FOR_HUMAN,
  approveSandboxSession,
  approveSimulation,
  createSandboxSession,
  parseScenario,
  rejectSandboxSession,
  rejectSimulation,
  resetSandboxSession,
  simulateScenario,
  startSandboxScenario,
  verifySimulation,
} from '../src/sandbox/dinkus-run.ts';
import {
  CONTENT_UNAVAILABLE_DESCRIPTION,
  CONTENT_UNAVAILABLE_HEADING,
  CONTENT_UNAVAILABLE_MESSAGE,
  CONTENT_UNAVAILABLE_TITLE,
  readStoredPage,
  simulatorIntro,
  startAccountView,
} from '../src/sandbox/stored-content.ts';

const engineSource = readFileSync(new URL('../src/sandbox/dinkus-run.ts', import.meta.url), 'utf8');
const sandboxPageSource = readFileSync(new URL('../src/pages/sandbox.astro', import.meta.url), 'utf8');
const simulatorSource = readFileSync(new URL('../src/components/SandboxSimulator.astro', import.meta.url), 'utf8');
const yourStoresSource = readFileSync(new URL('../src/components/account/YourStores.astro', import.meta.url), 'utf8');
const startAccountSource = readFileSync(new URL('../src/components/StartAccount.astro', import.meta.url), 'utf8');
const contentPageSource = readFileSync(new URL('../src/components/ContentPage.astro', import.meta.url), 'utf8');
const storedContentSource = readFileSync(new URL('../src/sandbox/stored-content.ts', import.meta.url), 'utf8');
const seed = JSON.parse(readFileSync(new URL('../seed/seed.json', import.meta.url), 'utf8'));

// The Account buttons block as origin/main stored it, before sandbox_label existed.
const PRE_CHANGE_START_ACCOUNT = {
  _type: 'start_account',
  _version: 1,
  _key: 'start-0',
  signed_out_text: 'Your store connects to a DinkusKit account.',
  create_label: 'Create account',
  sign_in_label: 'Sign in',
  signed_in_text: 'Signed in as',
  stores_label: 'Your stores',
  account_label: 'Your account',
};

function accountActionsHtml(view) {
  return view.links.map((link) => (
    link.primary
      ? `<a class="start-button" href="${link.href}">${link.label}</a>`
      : `<a href="${link.href}">${link.label}</a>`
  )).join('');
}

function assertNoEmptyAnchor(html) {
  assert.doesNotMatch(html, /href=""/, html);
  assert.doesNotMatch(html, /<a\b[^>]*>\s*<\/a>/, html);
}

// The seed with the sandbox page, block type, and start-account label removed:
// the shape of a database whose pages:import for /sandbox has not run.
function preChangeDatabase(source = seed) {
  const legacy = structuredClone(source);
  legacy.blockTypes = legacy.blockTypes.filter((type) => type.slug !== 'sandbox_simulator');
  const startAccountType = legacy.blockTypes.find((type) => type.slug === 'start_account');
  startAccountType.versions[0].fields = startAccountType.versions[0].fields.filter((field) => field.slug !== 'sandbox_label');
  const layoutField = legacy.collections.find((collection) => collection.slug === 'pages').fields.find((field) => field.slug === 'layout');
  layoutField.validation.allowedTypes = layoutField.validation.allowedTypes.filter((slug) => slug !== 'sandbox_simulator');
  legacy.content.pages = legacy.content.pages.filter((page) => page.slug !== 'sandbox');
  const start = legacy.content.pages.find((page) => page.slug === 'start');
  const account = start.data.layout.find((block) => block._type === 'start_account');
  delete account.sandbox_label;
  return legacy;
}

// Minimal DOM stand-in so the component's own inline script runs unmodified
// (minus its TypeScript annotations) against the waiting-state markup.
class FakeElement {
  constructor(tagName, { attrs = {}, className = '', text = '' } = {}) {
    this.tagName = tagName.toUpperCase();
    this.dataset = {};
    this.attributes = new Map(Object.entries(attrs));
    this.className = className;
    this.textContent = text;
    this.children = [];
    this.listeners = new Map();
    this.removed = false;
    this.parentNode = null;
  }

  get id() {
    return this.attributes.get('id') ?? '';
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  hasAttribute(name) {
    return this.attributes.has(name);
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  click() {
    for (const listener of this.listeners.get('click') ?? []) {
      listener({ type: 'click' });
    }
  }

  append(...nodes) {
    for (const node of nodes) {
      node.parentNode = this;
      this.children.push(node);
    }
  }

  remove() {
    this.removed = true;
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter((child) => child !== this);
    }
    this.parentNode = null;
  }

  querySelector(selector) {
    return queryFakeElementAll(this, selector)[0] ?? null;
  }

  querySelectorAll(selector) {
    return queryFakeElementAll(this, selector);
  }
}

function matchesFakeSelector(element, selector) {
  const trimmed = selector.trim();
  if (trimmed.startsWith('[')) {
    const inner = trimmed.slice(1, -1);
    const separator = inner.indexOf('=');
    if (separator === -1) {
      return element.hasAttribute(inner);
    }
    const name = inner.slice(0, separator);
    const value = inner.slice(separator + 1).replace(/^["']|["']$/g, '');
    return element.getAttribute(name) === value;
  }
  if (trimmed.startsWith('#')) {
    return element.id === trimmed.slice(1);
  }
  if (trimmed.startsWith('.')) {
    return element.className.split(/\s+/).includes(trimmed.slice(1));
  }
  return element.tagName === trimmed.toUpperCase();
}

function queryFakeElementAll(rootElement, selector) {
  const found = [];
  const walk = (node) => {
    for (const child of node.children) {
      if (matchesFakeSelector(child, selector)) {
        found.push(child);
      }
      walk(child);
    }
  };
  walk(rootElement);
  return found;
}

function bootSandboxDom() {
  const root = new FakeElement('body');
  const surface = new FakeElement('section', {
    attrs: { 'data-sandbox-surface': '', 'aria-labelledby': 'sandbox-plan-heading' },
    className: 'sandbox-surface',
  });
  surface.dataset.sandboxStatus = 'WAITING_FOR_HUMAN';
  const heading = new FakeElement('h2', { attrs: { id: 'sandbox-plan-heading' }, text: 'Plan Surface: Sandbox twin' });
  const content = new FakeElement('div', { attrs: { 'data-sandbox-content': '' } });
  content.append(new FakeElement('ol'), new FakeElement('h3'), new FakeElement('ol'), new FakeElement('h3'), new FakeElement('ul'));
  const gate = new FakeElement('div', { attrs: { 'data-sandbox-gate': '' }, className: 'sandbox-gate' });
  const statusParagraph = new FakeElement('p');
  const statusText = new FakeElement('strong', { attrs: { 'data-sandbox-status-text': '' }, text: 'WAITING_FOR_HUMAN' });
  const statusSuffix = new FakeElement('span', { attrs: { 'data-sandbox-status-suffix': '' }, text: '. Nothing has committed yet.' });
  statusParagraph.append(statusText, statusSuffix);
  const actions = new FakeElement('p', { className: 'sandbox-gate-actions' });
  const approve = new FakeElement('button', { attrs: { 'data-sandbox-approve': '' }, text: 'Approve simulation' });
  const reject = new FakeElement('button', { attrs: { 'data-sandbox-reject': '' }, text: 'Reject simulation' });
  actions.append(approve, reject);
  const reset = new FakeElement('button', { attrs: { 'data-sandbox-reset': '' }, text: 'Reset sandbox to empty' });
  const restartWrap = new FakeElement('p', { attrs: { 'data-sandbox-restart-wrap': '', hidden: '' } });
  const restart = new FakeElement('button', { attrs: { 'data-sandbox-restart': '' }, text: 'Simulate a Dinkus Run' });
  restartWrap.append(restart);
  gate.append(statusParagraph, actions, reset, restartWrap);
  const emptyNote = new FakeElement('p', {
    attrs: { 'data-sandbox-empty-note': '', hidden: '' },
    text: 'The sandbox is empty again. Press Simulate a Dinkus Run to run it once more.',
  });
  surface.append(heading, content, gate, emptyNote);
  root.append(surface);

  const locationState = { reloads: 0 };
  const document = {
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
  };
  const location = {
    reload: () => {
      locationState.reloads += 1;
    },
  };

  const scriptMatch = simulatorSource.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'simulator inline script block exists');
  const scriptBody = scriptMatch[1]
    .replace(/document\.querySelector<\w+>/g, 'document.querySelector')
    .replace(/\(status: [^)]+\)/, '(status)')
    .replace(/\s+as const;/g, ';');
  assert.doesNotMatch(scriptBody, /<HTMLElement>|keyof|as const/, 'script type annotations stripped for the vm run');
  runInNewContext(scriptBody, { document, location }, { filename: 'SandboxSimulator.script.js' });

  return { root, surface, heading, content, gate, statusText, statusSuffix, actions, approve, reject, reset, restart, restartWrap, emptyNote, locationState };
}

test('storefront triad: order total equals test capture and the test label voids to zero', () => {
  const simulation = simulateScenario('storefront-triad');
  assert.equal(simulation.scenario, 'storefront-triad');
  assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
  assert.equal(simulation.committed, false);
  assert.ok(simulation.plan.length >= 4, 'plan covers commerce, payments, and ship');
  assert.ok(simulation.trace.length >= 4, 'trace records each peer plugin call');

  const { data } = simulation;
  assert.equal(data.subtotalMinor, 2198);
  assert.equal(data.shippingMinor, 599);
  assert.equal(data.orderTotalMinor, 2797);
  assert.equal(data.paymentCaptureMinor, 2797);
  assert.equal(data.orderTotalMinor, data.paymentCaptureMinor);
  assert.equal(data.captureMatchesOrder, true);
  assert.equal(data.labelId, 'sandbox-label-1');
  assert.equal(data.labelCostMinor, 899);
  assert.equal(data.labelVoidRefundMinor, 899);
  assert.equal(data.labelNetMinor, 0);
  assert.equal(data.labelVoided, true);
  assert.ok(data.orderId.startsWith('sandbox-'), 'order id is a sandbox fixture');
  assert.ok(verifySimulation(simulation));
});

test('books reconciliation: double-entry balances and the payout reconciles', () => {
  const simulation = simulateScenario('books-reconciliation');
  assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
  assert.equal(simulation.committed, false);

  const { data } = simulation;
  assert.equal(data.grossMinor, 100000);
  assert.equal(data.feesMinor, 2900);
  assert.equal(data.refundsMinor, 1500);
  assert.equal(data.netHoldMovementMinor, 4700);
  assert.equal(data.payoutMinor, 90900);
  assert.equal(data.payoutCheckMinor, 90900);
  assert.equal(data.grossMinor - data.feesMinor - data.refundsMinor - data.netHoldMovementMinor, data.payoutMinor);
  assert.equal(data.payoutReconciles, true);
  assert.equal(data.sumDebitsMinor, 104400);
  assert.equal(data.sumCreditsMinor, 104400);
  assert.equal(data.sumDebitsMinor, data.sumCreditsMinor);
  assert.equal(data.balanced, true);
  assert.equal(data.categorized, true);
  assert.ok(verifySimulation(simulation));
});

test('inventory and payables: stock conservation holds and the payable stays in envelope', () => {
  const simulation = simulateScenario('inventory-payables');
  assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
  assert.equal(simulation.committed, false);

  const { data } = simulation;
  assert.equal(data.reserved, 12);
  assert.equal(data.onHand, 70);
  assert.equal(data.available, 58);
  assert.equal(data.available + data.reserved, data.onHand);
  assert.equal(data.conserved, true);
  assert.equal(data.payableId, 'sandbox-payable-1');
  assert.equal(data.payableAmountMinor, 4500);
  assert.equal(data.payableEnvelopeMinor, 20000);
  assert.equal(data.payableWithinEnvelope, true);
  assert.ok(verifySimulation(simulation));
});

test('WAITING_FOR_HUMAN gate holds before commit until explicitly approved', () => {
  for (const { id } of SCENARIOS) {
    const dryRun = simulateScenario(id);
    assert.equal(dryRun.gate, WAITING_FOR_HUMAN);
    assert.equal(dryRun.committed, false, `${id} must not commit before approval`);

    const approved = approveSimulation(dryRun);
    assert.equal(approved.gate, 'approved');
    assert.equal(approved.committed, true, `${id} commits on explicit approval`);
    assert.equal(dryRun.committed, false, 'approval does not mutate the dry-run preview');

    const rejected = rejectSimulation(dryRun);
    assert.equal(rejected.gate, 'rejected');
    assert.equal(rejected.committed, false, `${id} never commits on rejection`);

    // Gate is one-shot: a settled simulation ignores further flips.
    const settled = approveSimulation(rejected);
    assert.equal(settled.gate, 'rejected');
  }
});

test('session lifecycle: start, approve or reject, then reset restores empty', () => {
  const empty = createSandboxSession();
  assert.deepEqual(empty, { status: 'empty', scenario: null, simulation: null });

  const started = startSandboxScenario(empty, 'books-reconciliation');
  assert.equal(started.status, 'WAITING_FOR_HUMAN');
  assert.equal(started.scenario, 'books-reconciliation');
  assert.equal(started.simulation.committed, false);

  const approved = approveSandboxSession(started);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.simulation.committed, true);

  const rejected = rejectSandboxSession(started);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.simulation.committed, false);

  assert.deepEqual(resetSandboxSession(), empty);

  // Session helpers are inert on an empty session.
  assert.deepEqual(approveSandboxSession(empty), empty);
  assert.deepEqual(rejectSandboxSession(empty), empty);
});

test('simulation is deterministic: every scenario re-runs to the same twin', () => {
  for (const { id } of SCENARIOS) {
    assert.deepEqual(simulateScenario(id), simulateScenario(id));
  }
  assert.equal(parseScenario('books-reconciliation'), 'books-reconciliation');
  assert.equal(parseScenario('inventory-payables'), 'inventory-payables');
  assert.equal(parseScenario(null), 'storefront-triad');
  assert.equal(parseScenario('unknown'), 'storefront-triad');
});

test('engine performs zero network calls and never mutates a live store', () => {
  assert.doesNotMatch(engineSource, /fetch\(/, 'engine must not call fetch');
  assert.doesNotMatch(engineSource, /XMLHttpRequest|WebSocket/, 'engine must not open sockets');
  assert.doesNotMatch(engineSource, /from\s+['"](?:node:|better-sqlite3|@|emdash)/, 'engine has no live-store imports');
  assert.doesNotMatch(engineSource, /\bD1Database\b|MERCHANT_DB|\.prepare\(|\.exec\(/, 'engine must not touch D1 or SQLite');
  assert.doesNotMatch(engineSource, /stripe|authorize\.net|usps/i, 'engine must not name a live processor or carrier');
  assert.doesNotMatch(engineSource, /process\.env|SECRET|PASSWORD|TOKEN/, 'engine must not read credentials');
  assert.ok(engineSource.includes('sandbox-'), 'engine only uses sandbox fixture ids');
});

test('approve updates the full status message with no stale suffix', () => {
  const dom = bootSandboxDom();
  assert.equal(dom.statusText.textContent, 'WAITING_FOR_HUMAN');
  assert.equal(dom.statusSuffix.textContent, '. Nothing has committed yet.');

  dom.approve.click();

  assert.equal(dom.statusText.textContent, 'approved');
  assert.equal(dom.statusSuffix.textContent, '. The sandboxed twin committed.');
  assert.equal(dom.surface.dataset.sandboxStatus, 'approved');
  const statusMessage = `${dom.statusText.textContent}${dom.statusSuffix.textContent}`;
  assert.equal(statusMessage, 'approved. The sandboxed twin committed.');
  assert.doesNotMatch(statusMessage, /Nothing has committed yet/);
  assert.equal(dom.actions.removed, true, 'approval removes the gate actions');
});

test('reject updates the full status message cleanly', () => {
  const dom = bootSandboxDom();

  dom.reject.click();

  assert.equal(dom.statusText.textContent, 'rejected');
  assert.equal(dom.statusSuffix.textContent, '. The sandboxed twin was not committed.');
  assert.equal(dom.surface.dataset.sandboxStatus, 'rejected');
  const statusMessage = `${dom.statusText.textContent}${dom.statusSuffix.textContent}`;
  assert.equal(statusMessage, 'rejected. The sandboxed twin was not committed.');
  assert.doesNotMatch(statusMessage, /Nothing has committed yet/);
  assert.equal(dom.actions.removed, true, 'rejection removes the gate actions');
});

test('reset preserves the accessible label and exposes a working restart control', () => {
  const dom = bootSandboxDom();
  dom.approve.click();
  dom.reset.click();

  assert.equal(dom.surface.dataset.sandboxStatus, 'empty');
  assert.equal(dom.statusText.textContent, 'empty');
  assert.equal(dom.surface.getAttribute('aria-labelledby'), 'sandbox-plan-heading');
  assert.equal(dom.heading.id, 'sandbox-plan-heading');
  assert.equal(dom.heading.removed, false, 'reset keeps the labelled heading in the document');
  assert.equal(dom.root.querySelector('#sandbox-plan-heading'), dom.heading, 'aria-labelledby still resolves after reset');
  assert.equal(dom.content.hasAttribute('hidden'), true, 'reset hides the simulation contents');
  assert.equal(dom.emptyNote.hasAttribute('hidden'), false, 'reset shows the empty note');
  assert.equal(dom.restartWrap.hasAttribute('hidden'), false, 'reset reveals the restart control');
  assert.equal(dom.restart.textContent, 'Simulate a Dinkus Run');

  dom.restart.click();
  assert.equal(dom.locationState.reloads, 1, 'restart reloads the active scenario with fresh controls');
});

test('status message source keeps SSR and client copy in lockstep', () => {
  assert.match(simulatorSource, /data-sandbox-status-suffix/, 'status suffix lives in its own element');
  assert.match(simulatorSource, /STATUS_MESSAGES = \{/, 'one client-side message table owns every state');
  assert.match(simulatorSource, /WAITING_FOR_HUMAN: \{ label: 'WAITING_FOR_HUMAN', suffix: '\. Nothing has committed yet\.' \}/);
  assert.match(simulatorSource, /approved: \{ label: 'approved', suffix: '\. The sandboxed twin committed\.' \}/);
  assert.match(simulatorSource, /rejected: \{ label: 'rejected', suffix: '\. The sandboxed twin was not committed\.' \}/);
  assert.match(simulatorSource, /empty: \{ label: 'empty', suffix: '\. Nothing has committed yet\.' \}/);
  assert.match(simulatorSource, /statusSuffix\) statusSuffix\.textContent = message\.suffix;/, 'every transition writes the suffix too');
  // The SSR branch renders the same three suffixes the table uses.
  assert.match(simulatorSource, /data-sandbox-status-suffix>\{!isApproved && !isRejected \? '\. Nothing has committed yet\.' : isApproved \? '\. The sandboxed twin committed\.' : '\. The sandboxed twin was not committed\.'\}/);
});

test('reset source keeps the labelled heading and ships a real restart button', () => {
  assert.doesNotMatch(simulatorSource, /querySelectorAll\('h2, h3, ol, ul'\)/, 'reset no longer removes the section heading');
  assert.match(simulatorSource, /content\?\.setAttribute\('hidden', ''\)/, 'reset hides contents instead of deleting the heading');
  assert.match(simulatorSource, /data-sandbox-restart-wrap hidden/, 'restart control starts hidden');
  assert.match(simulatorSource, /<button type="button" data-sandbox-restart>Simulate a Dinkus Run<\/button>/);
  assert.match(simulatorSource, /restartWrap\?\.removeAttribute\('hidden'\)/, 'reset reveals the restart control');
  assert.match(simulatorSource, /location\.reload\(\);/, 'restart re-renders the active scenario');
});

test('sandbox surface exposes the plan, trace, gate, and reset without live wiring', () => {
  assert.match(sandboxPageSource, /export const prerender = false;/, 'sandbox route must opt out of prerender');
  assert.match(simulatorSource, /Plan Surface/);
  assert.match(simulatorSource, /Trace Panel/);
  assert.match(simulatorSource, /WAITING_FOR_HUMAN/);
  assert.match(simulatorSource, /data-sandbox-approve/);
  assert.match(simulatorSource, /data-sandbox-reject/);
  assert.match(simulatorSource, /data-sandbox-reset/);
  assert.doesNotMatch(simulatorSource, /fetch\(/, 'gate demo must not call the network');
  assert.match(yourStoresSource, /href="\/sandbox"/, 'empty store state links to the sandbox');
  assert.match(storedContentSource, /href: '\/sandbox'/, 'start account block links to the sandbox only when its CMS label is present');
  assert.match(startAccountSource, /href=\{link\.href\}/, 'start account renders the links the stored block produced');
});

test('/sandbox surrounding content loads through the CMS native-block path, simulator stays in code', () => {
  // The route is a thin CMS page like /start: it only runs the simulation and
  // hands it to ContentPage, which loads pages entry "sandbox" from EmDash.
  assert.match(sandboxPageSource, /from '\.\.\/components\/ContentPage\.astro'/, 'sandbox route renders through ContentPage');
  assert.match(sandboxPageSource, /<ContentPage slug="sandbox" sandbox=\{\{ scenario, simulation \}\} \/>/);
  assert.doesNotMatch(sandboxPageSource, /<Site|<h1|class="lead"|Back to getting started|First use/, 'route hardcodes no title, introduction or navigation');
  assert.match(contentPageSource, /getEmDashEntry\('pages', Astro\.props\.slug\)/, 'ContentPage loads the CMS page entry');
  assert.match(contentPageSource, /readStoredPage\(entry\)/, 'ContentPage reads the stored page before it draws');
  assert.match(storedContentSource, /block\._type === 'sandbox_simulator'/, 'stored pages segment the sandbox native block');
  assert.match(contentPageSource, /<SandboxSimulator value=\{segment\.block\} scenario=\{Astro\.props\.sandbox\.scenario\} simulation=\{Astro\.props\.sandbox\.simulation\} \/>/, 'the block value and the code-run simulation meet in SandboxSimulator');
  assert.match(storedContentSource, /storefront_label/, 'scenario picker labels come from the block');
  assert.match(storedContentSource, /books_blurb/, 'scenario blurbs come from the block');
  assert.match(simulatorSource, /aria-label=\{intro\.navLabel\}/, 'scenario navigation label comes from the block');
  assert.match(storedContentSource, /back_href/, 'back link comes from the block');
  assert.match(simulatorSource, /simulatorIntro\(value, scenario\)/, 'the simulator draws the stored block through the upgrade reader');

  // Seed carries the same page a fresh database (or pages:import) installs.
  const blockType = seed.blockTypes.find((type) => type.slug === 'sandbox_simulator');
  assert.ok(blockType, 'seed defines the sandbox_simulator block type');
  const fieldSlugs = blockType.versions[0].fields.map((field) => field.slug);
  for (const slug of ['nav_label', 'storefront_label', 'storefront_blurb', 'books_label', 'books_blurb', 'inventory_label', 'inventory_blurb', 'back_label', 'back_href']) {
    assert.ok(fieldSlugs.includes(slug), `sandbox_simulator has field ${slug}`);
  }
  const layoutField = seed.collections.find((c) => c.slug === 'pages').fields.find((f) => f.slug === 'layout');
  assert.ok(layoutField.validation.allowedTypes.includes('sandbox_simulator'), 'pages layout allows the sandbox block');

  const sandboxPage = seed.content.pages.find((page) => page.slug === 'sandbox');
  assert.ok(sandboxPage, 'seed has the sandbox page');
  assert.equal(sandboxPage.status, 'published');
  assert.equal(sandboxPage.data.title, 'Simulate a Dinkus Run');
  assert.match(sandboxPage.data.description, /disposable test data/, 'CMS description is the page introduction');
  const block = sandboxPage.data.layout.find((entry) => entry._type === 'sandbox_simulator');
  assert.ok(block, 'sandbox page layout contains the simulator block');
  assert.equal(block.nav_label, 'Simulation scenarios');
  assert.equal(block.back_href, '/start');
  // Seeded scenario copy matches the engine scenarios the picker links to.
  assert.equal(block.storefront_label, SCENARIOS[0].title);
  assert.equal(block.storefront_blurb, SCENARIOS[0].blurb);
  assert.equal(block.books_label, SCENARIOS[1].title);
  assert.equal(block.books_blurb, SCENARIOS[1].blurb);
  assert.equal(block.inventory_label, SCENARIOS[2].title);
  assert.equal(block.inventory_blurb, SCENARIOS[2].blurb);
});

test('Start page account actions keep their original CMS-managed intent, sandbox link included', () => {
  // The original account actions render first from the block, exactly as
  // before; the sandbox link is an extra CMS-managed label, never hardcoded.
  assert.doesNotMatch(startAccountSource, /<a href="\/sandbox">Simulate a Dinkus Run<\/a>/, 'sandbox link label is not hardcoded outside CMS ownership');
  assert.match(startAccountSource, /startAccountView\(Astro\.props\.value, Astro\.props\.signedInAs\)/, 'start account renders the stored block');
  assert.match(storedContentSource, /cmsText\(block\.sandbox_label\)/, 'sandbox link renders only when the block supplies a non-blank label');
  assert.match(storedContentSource, /href: '\/account\/sites'/, 'signed-in stores action stays first');
  assert.match(storedContentSource, /href: '\/account'/, 'signed-in account action stays second');
  assert.match(storedContentSource, /href: '\/account\/signup'/, 'signed-out create action stays first');
  assert.match(storedContentSource, /href: '\/account\/sign-in'/, 'signed-out sign-in action stays second');
  const seededView = startAccountView(
    seed.content.pages.find((page) => page.slug === 'start').data.layout.find((entry) => entry._type === 'start_account'),
    null,
  );
  assert.equal(
    accountActionsHtml(seededView),
    '<a class="start-button" href="/account/signup">Create account</a><a href="/account/sign-in">Sign in</a><a href="/sandbox">Simulate a Dinkus Run</a>',
  );

  const startAccountType = seed.blockTypes.find((type) => type.slug === 'start_account');
  const sandboxField = startAccountType.versions[0].fields.find((field) => field.slug === 'sandbox_label');
  assert.ok(sandboxField, 'seed adds sandbox_label to the start_account block type');
  assert.ok(!sandboxField.required, 'sandbox_label stays optional so existing live blocks remain valid');

  const startPage = seed.content.pages.find((page) => page.slug === 'start');
  const accountBlock = startPage.data.layout.find((entry) => entry._type === 'start_account');
  assert.equal(accountBlock.create_label, 'Create account');
  assert.equal(accountBlock.sign_in_label, 'Sign in');
  assert.equal(accountBlock.stores_label, 'Your stores');
  assert.equal(accountBlock.account_label, 'Your account');
  assert.equal(accountBlock.sandbox_label, 'Simulate a Dinkus Run', 'the seeded Start page supplies the sandbox link through its CMS block');
});

test('pre-change CMS data still loads: old start_account, missing sandbox page, partial simulator block', () => {
  const legacy = preChangeDatabase();
  const account = legacy.content.pages.find((page) => page.slug === 'start').data.layout.find((block) => block._type === 'start_account');
  assert.deepEqual(account, PRE_CHANGE_START_ACCOUNT);
  assert.equal('sandbox_label' in account, false);
  assert.deepEqual(legacy.content.pages.map((page) => page.slug), ['home', 'getting-started', 'start']);
  assert.equal(legacy.blockTypes.some((type) => type.slug === 'sandbox_simulator'), false);

  const legacyFields = legacy.blockTypes.find((type) => type.slug === 'start_account').versions[0].fields;
  assert.equal(legacyFields.some((field) => field.slug === 'sandbox_label'), false);
  const required = legacyFields.filter((field) => field.required).map((field) => field.slug);
  for (const slug of required) {
    assert.equal(typeof account[slug], 'string', slug);
    assert.ok(account[slug].length > 0, `${slug} is still filled on the stored block`);
  }
  const allowed = legacy.collections.find((collection) => collection.slug === 'pages').fields.find((field) => field.slug === 'layout').validation.allowedTypes;
  assert.ok(allowed.includes('start_account'));
  assert.equal(allowed.includes('sandbox_simulator'), false);

  // The Start page, home, and getting-started rows are unchanged and readable.
  for (const slug of ['home', 'getting-started', 'start']) {
    const stored = legacy.content.pages.find((page) => page.slug === slug);
    const loaded = readStoredPage({ data: stored.data });
    assert.equal(loaded.available, true, slug);
    assert.equal(loaded.status, 200, slug);
    assert.equal(loaded.page.title, stored.data.title, slug);
    assert.equal(loaded.segments.some((segment) => segment.kind === 'sandbox'), false, slug);
  }

  const start = readStoredPage({ data: legacy.content.pages.find((page) => page.slug === 'start').data });
  assert.deepEqual(start.segments.map((segment) => segment.kind), ['blocks', 'account', 'blocks', 'steps', 'blocks']);
  assert.equal(start.segments.find((segment) => segment.kind === 'steps').blocks.length, 4);
  const storedAccount = start.segments.find((segment) => segment.kind === 'account').block;
  assert.equal(storedAccount, account, 'the reader keeps the stored block object');

  const signedOut = startAccountView(storedAccount, null);
  const signedIn = startAccountView(storedAccount, 'owner@example.com');
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.message, 'Your store connects to a DinkusKit account.');
  assert.equal(signedOut.identity, null);
  assert.deepEqual(signedOut.links, [
    { href: '/account/signup', label: 'Create account', primary: true },
    { href: '/account/sign-in', label: 'Sign in', primary: false },
  ]);
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.message, 'Signed in as');
  assert.equal(signedIn.identity, 'owner@example.com');
  assert.deepEqual(signedIn.links, [
    { href: '/account/sites', label: 'Your stores', primary: true },
    { href: '/account', label: 'Your account', primary: false },
  ]);
  const signedOutHtml = accountActionsHtml(signedOut);
  const signedInHtml = accountActionsHtml(signedIn);
  assert.equal(signedOutHtml, '<a class="start-button" href="/account/signup">Create account</a><a href="/account/sign-in">Sign in</a>');
  assert.equal(signedInHtml, '<a class="start-button" href="/account/sites">Your stores</a><a href="/account">Your account</a>');
  assertNoEmptyAnchor(signedOutHtml);
  assertNoEmptyAnchor(signedInHtml);
  assert.equal(signedOutHtml.includes('/sandbox'), false);
  assert.equal(signedInHtml.includes('/sandbox'), false);

  // Absent, blank, and non-text sandbox_label values stay off the page.
  for (const sandboxLabel of [undefined, null, '', '   ', '\n', 0, false, { label: 'Simulate a Dinkus Run' }]) {
    const block = { ...PRE_CHANGE_START_ACCOUNT, sandbox_label: sandboxLabel };
    if (sandboxLabel === undefined) delete block.sandbox_label;
    const view = startAccountView(block, 'owner@example.com');
    assert.equal(view.links.some((link) => link.href === '/sandbox'), false, `sandbox_label ${JSON.stringify(sandboxLabel)} draws no link`);
    assert.equal(view.links[0].label, 'Your stores');
    assert.equal(view.links[1].label, 'Your account');
    assertNoEmptyAnchor(accountActionsHtml(view));
  }
  const labeled = startAccountView({ ...PRE_CHANGE_START_ACCOUNT, sandbox_label: '  Simulate a Dinkus Run  ' }, null);
  assert.deepEqual(labeled.links.at(-1), { href: '/sandbox', label: 'Simulate a Dinkus Run', primary: false });
  assertNoEmptyAnchor(accountActionsHtml(labeled));

  // pages:import has not added the sandbox row. /sandbox is the same 503 as
  // the other missing CMS pages, and computing the simulation does not throw.
  assert.equal(legacy.content.pages.find((page) => page.slug === 'sandbox'), undefined);
  for (const missing of [null, undefined, {}, { data: null }, { data: undefined }, { entry: null }]) {
    const loaded = readStoredPage(missing);
    assert.equal(loaded.available, false);
    assert.equal(loaded.status, 503);
    assert.deepEqual(loaded.segments, []);
    assert.equal(loaded.page, undefined);
  }
  const scenario = parseScenario('not-a-scenario');
  const simulation = simulateScenario(scenario);
  assert.equal(scenario, 'storefront-triad');
  assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
  assert.ok(simulation.plan.length > 0 && simulation.trace.length > 0 && simulation.invariants.length > 0);
  assert.equal(CONTENT_UNAVAILABLE_TITLE, 'Content unavailable');
  assert.equal(CONTENT_UNAVAILABLE_DESCRIPTION, 'The DinkusKit website is being prepared.');
  assert.equal(CONTENT_UNAVAILABLE_HEADING, 'Content is not available yet.');
  assert.equal(CONTENT_UNAVAILABLE_MESSAGE, 'Please try again later.');
  assert.match(contentPageSource, /if \(!loaded\.available\) Astro\.response\.status = loaded\.status/);
  assert.match(contentPageSource, /\{CONTENT_UNAVAILABLE_HEADING\}/);
  assert.match(contentPageSource, /\{CONTENT_UNAVAILABLE_MESSAGE\}/);
  assert.match(sandboxPageSource, /export const prerender = false;/);
  assert.doesNotMatch(sandboxPageSource, /throw /);
  assert.match(sandboxPageSource, /<ContentPage slug="sandbox" sandbox=\{\{ scenario, simulation \}\} \/>/);

  // A simulator block saved with optional and required fields missing uses the
  // engine copy. Values that are not text do not throw on trim.
  const minimal = { _type: 'sandbox_simulator', _version: 1, _key: 'legacy-min' };
  const minimalPage = readStoredPage({
    data: { title: 'Simulate a Dinkus Run', description: 'Stored before the fields were filled.', layout: [minimal] },
  });
  assert.equal(minimalPage.available, true);
  assert.equal(minimalPage.status, 200);
  assert.equal(minimalPage.segments.length, 1);
  assert.equal(minimalPage.segments[0].kind, 'sandbox');
  const minimalIntro = simulatorIntro(minimalPage.segments[0].block, 'storefront-triad');
  assert.equal(minimalIntro.show, true);
  assert.equal(minimalIntro.eyebrow, '');
  assert.equal(minimalIntro.navLabel, 'Simulation scenarios');
  assert.equal(minimalIntro.backLabel, '');
  assert.equal(minimalIntro.backHref, '');
  assert.deepEqual(minimalIntro.items.map((item) => item.label), SCENARIOS.map((item) => item.title));
  assert.deepEqual(minimalIntro.items.map((item) => item.blurb), SCENARIOS.map((item) => item.blurb));
  assert.equal(minimalIntro.activeBlurb, SCENARIOS[0].blurb);
  assert.equal(minimalIntro.items.every((item) => item.label.length > 0 && item.blurb.length > 0), true);

  const partial = simulatorIntro({
    _type: 'sandbox_simulator',
    _version: 1,
    _key: 'partial',
    nav_label: 'Pick one',
    storefront_label: 'Shop',
    books_label: '',
    books_blurb: '   ',
    inventory_label: null,
    back_label: 'Back',
    back_href: '/start',
  }, 'books-reconciliation');
  assert.equal(partial.eyebrow, '');
  assert.equal(partial.navLabel, 'Pick one');
  assert.equal(partial.items[0].label, 'Shop');
  assert.equal(partial.items[0].blurb, SCENARIOS[0].blurb);
  assert.equal(partial.items[1].label, SCENARIOS[1].title);
  assert.equal(partial.items[1].blurb, SCENARIOS[1].blurb);
  assert.equal(partial.items[2].label, SCENARIOS[2].title);
  assert.equal(partial.items[2].blurb, SCENARIOS[2].blurb);
  assert.equal(partial.activeBlurb, SCENARIOS[1].blurb);
  assert.equal(partial.backLabel, 'Back');
  assert.equal(partial.backHref, '/start');

  const hostile = simulatorIntro({
    _type: 'sandbox_simulator',
    _version: 1,
    _key: 'hostile',
    eyebrow: '   ',
    nav_label: ['Simulation scenarios'],
    storefront_label: { text: 'nope' },
    storefront_blurb: 4,
    books_label: false,
    books_blurb: null,
    inventory_label: undefined,
    inventory_blurb: ['stock'],
    back_label: 'Back',
    back_href: 'javascript:alert(1)',
  }, 'inventory-payables');
  assert.equal(hostile.show, true);
  assert.equal(hostile.eyebrow, '');
  assert.equal(hostile.navLabel, 'Simulation scenarios');
  assert.deepEqual(hostile.items.map((item) => [item.label, item.blurb]), SCENARIOS.map((item) => [item.title, item.blurb]));
  assert.equal(hostile.activeBlurb, SCENARIOS[2].blurb);
  assert.equal(hostile.backHref, '', 'a non-http back link is dropped');

  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '//evil.example/phish' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '/\\evil' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: 'https://dinkuskit.com/start' }, 'storefront-triad').backHref, 'https://dinkuskit.com/start');
  const noBlock = simulatorIntro(undefined, 'storefront-triad');
  assert.equal(noBlock.show, false);
  assert.equal(simulatorIntro(minimal, undefined).show, false);
  assert.equal(simulatorIntro(null, null).show, false);
});
