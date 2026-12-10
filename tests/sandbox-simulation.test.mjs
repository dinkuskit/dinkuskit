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
  safeSiteOrHttpUrl,
  simulatorIntro,
  startAccountView,
} from '../src/sandbox/stored-content.ts';

// Read only to execute the component's own inline script against a fake DOM
// below. CMS wiring and rendered markup are proven against a real database
// and the shipped routes in scripts/test-sandbox-upgrade.mjs.
const simulatorSource = readFileSync(new URL('../src/components/SandboxSimulator.astro', import.meta.url), 'utf8');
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
    this._textContent = text;
    this.children = [];
    this.listeners = new Map();
    this.removed = false;
    this.disabled = false;
    this.parentNode = null;
  }

  get id() {
    return this.attributes.get('id') ?? '';
  }

  get textContent() {
    if (this.children.length === 0) return this._textContent;
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join('');
  }

  set textContent(value) {
    this.children = [];
    this._textContent = String(value);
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

  focus() {
    if (this.disabled) return;
    let root = this;
    while (root.parentNode && !root.hasAttribute('hidden')) root = root.parentNode;
    if (root.tagName === 'BODY') root.activeElement = this;
  }

  click() {
    if (this.disabled) return;
    for (const listener of this.listeners.get('click') ?? []) {
      listener({ type: 'click' });
    }
  }

  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this.children.push(node);
        continue;
      }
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
      if (typeof child === 'string') continue;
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
  const simulation = simulateScenario('storefront-triad');
  const approvedStep = approveSimulation(simulation).trace.at(-1);
  const rejectedStep = rejectSimulation(simulation).trace.at(-1);

  const root = new FakeElement('body');
  const surface = new FakeElement('section', {
    attrs: { 'data-sandbox-surface': '', 'aria-labelledby': 'sandbox-plan-heading' },
    className: 'sandbox-surface',
  });
  surface.dataset.sandboxStatus = 'WAITING_FOR_HUMAN';
  const heading = new FakeElement('h2', { attrs: { id: 'sandbox-plan-heading' }, text: `Plan Surface: ${simulation.title}` });
  const content = new FakeElement('div', { attrs: { 'data-sandbox-content': '' } });
  const traceList = new FakeElement('ol', {
    attrs: { 'data-sandbox-trace': '' },
    className: 'sandbox-trace',
  });
  traceList.dataset.approvedPlugin = approvedStep.plugin;
  traceList.dataset.approvedAction = approvedStep.action;
  traceList.dataset.approvedDetail = approvedStep.detail;
  traceList.dataset.rejectedPlugin = rejectedStep.plugin;
  traceList.dataset.rejectedAction = rejectedStep.action;
  traceList.dataset.rejectedDetail = rejectedStep.detail;
  for (const entry of simulation.trace) {
    const li = new FakeElement('li');
    const strong = new FakeElement('strong', { text: `${entry.plugin}: ${entry.action}` });
    li.append(strong, ` - ${entry.detail}`);
    traceList.append(li);
  }
  content.append(new FakeElement('ol'), new FakeElement('h3'), traceList, new FakeElement('h3'), new FakeElement('ul'));
  const gate = new FakeElement('div', { attrs: { 'data-sandbox-gate': '' }, className: 'sandbox-gate' });
  const statusParagraph = new FakeElement('p');
  const statusText = new FakeElement('strong', { attrs: { 'data-sandbox-status-text': '' }, text: 'WAITING_FOR_HUMAN' });
  const statusSuffix = new FakeElement('span', { attrs: { 'data-sandbox-status-suffix': '' }, text: '. Nothing has committed yet.' });
  statusParagraph.append(statusText, statusSuffix);
  const actions = new FakeElement('p', { attrs: { 'data-sandbox-gate-actions': '' }, className: 'sandbox-gate-actions' });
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

  const document = {
    createElement: (tagName) => new FakeElement(tagName),
    querySelector: (selector) => root.querySelector(selector),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
  };

  const scriptMatch = simulatorSource.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'simulator inline script block exists');
  const scriptBody = scriptMatch[1]
    .replace(/\.querySelector(All)?<[^>]+>/g, '.querySelector$1')
    .replace(/\(status: [^)]+\)/g, '(status)')
    .replace(/\(visible: boolean\)/g, '(visible)')
    .replace(/\(decision: 'approved' \| 'rejected'\)/g, '(decision)')
    .replace(/\s+as const;/g, ';');
  assert.doesNotMatch(scriptBody, /<HTMLElement>|<HTMLButtonElement>|keyof|as const/, 'script type annotations stripped for the vm run');
  runInNewContext(scriptBody, { document }, { filename: 'SandboxSimulator.script.js' });

  return { root, surface, heading, content, traceList, gate, statusText, statusSuffix, actions, approve, reject, reset, restart, restartWrap, emptyNote, simulation, approvedStep, rejectedStep };
}

test('storefront order workflow: single scenario with order total == test capture and voided test USPS label', () => {
  assert.equal(SCENARIOS.length, 1, 'only the Storefront order workflow scenario is offered');
  assert.equal(SCENARIOS[0].id, 'storefront-triad');

  const simulation = simulateScenario('storefront-triad');
  assert.equal(simulation.scenario, 'storefront-triad');
  assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
  assert.equal(simulation.committed, false);
  assert.ok(simulation.plan.length >= 4, 'plan covers commerce, payments, and ship');
  assert.equal(simulation.trace.length, 5, 'dry-run trace ends at await_confirmation');
  assert.equal(simulation.trace.at(-1).action, 'await_confirmation');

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

test('WAITING_FOR_HUMAN gate holds before commit and advances trace on approve or reject', () => {
  const dryRun = simulateScenario('storefront-triad');
  assert.equal(dryRun.gate, WAITING_FOR_HUMAN);
  assert.equal(dryRun.committed, false, 'must not commit before approval');
  assert.equal(dryRun.trace.length, 5);
  assert.ok(verifySimulation(dryRun));

  const approved = approveSimulation(dryRun);
  assert.equal(approved.gate, 'approved');
  assert.equal(approved.committed, true, 'commits on explicit approval');
  assert.equal(approved.trace.length, 6, 'approval appends the commit trace entry');
  assert.equal(approved.trace.at(-1).step, 6);
  assert.equal(approved.trace.at(-1).action, 'commit_simulation');
  assert.ok(verifySimulation(approved), 'approved simulation passes invariant verifier');
  assert.equal(dryRun.committed, false, 'approval does not mutate the dry-run preview');
  assert.equal(dryRun.trace.length, 5, 'approval does not mutate the dry-run trace');

  const rejected = rejectSimulation(dryRun);
  assert.equal(rejected.gate, 'rejected');
  assert.equal(rejected.committed, false, 'never commits on rejection');
  assert.equal(rejected.trace.length, 6, 'rejection appends the rejection trace entry');
  assert.equal(rejected.trace.at(-1).step, 6);
  assert.equal(rejected.trace.at(-1).action, 'reject_simulation');
  assert.ok(verifySimulation(rejected), 'rejected simulation passes invariant verifier');

  // Gate is one-shot: a settled simulation ignores further flips.
  const settledAfterReject = approveSimulation(rejected);
  assert.equal(settledAfterReject.gate, 'rejected');
  assert.equal(settledAfterReject.trace.length, 6);
  const settledAfterApprove = rejectSimulation(approved);
  assert.equal(settledAfterApprove.gate, 'approved');
  assert.equal(settledAfterApprove.trace.length, 6);
});

test('verifySimulation catches broken accounting or trace invariants', () => {
  const baseline = simulateScenario('storefront-triad');
  assert.equal(verifySimulation(baseline), true);

  // Tampered subtotal or payment capture fails closed even if boolean flags claim true.
  const badSubtotal = structuredClone(baseline);
  badSubtotal.data.subtotalMinor += 1;
  assert.equal(verifySimulation(badSubtotal), false);

  const badCapture = structuredClone(baseline);
  badCapture.data.paymentCaptureMinor -= 1;
  assert.equal(verifySimulation(badCapture), false);

  const unvoidedLabel = structuredClone(baseline);
  unvoidedLabel.data.labelVoidRefundMinor = 0;
  unvoidedLabel.data.labelNetMinor = unvoidedLabel.data.labelCostMinor;
  assert.equal(verifySimulation(unvoidedLabel), false);

  // Non-sandbox IDs fail closed.
  const liveOrder = structuredClone(baseline);
  liveOrder.data.orderId = 'live-order-1';
  assert.equal(verifySimulation(liveOrder), false);

  // Approved state without advancing the trace fails closed.
  const staleTrace = { ...structuredClone(baseline), gate: 'approved', committed: true };
  assert.equal(verifySimulation(staleTrace), false);

  // Non-contiguous trace steps fail closed.
  const gappedTrace = structuredClone(baseline);
  gappedTrace.trace[2].step = 99;
  assert.equal(verifySimulation(gappedTrace), false);
});

test('session lifecycle: start, approve or reject, then reset restores empty', () => {
  const empty = createSandboxSession();
  assert.deepEqual(empty, { status: 'empty', scenario: null, simulation: null });

  const started = startSandboxScenario(empty, 'storefront-triad');
  assert.equal(started.status, 'WAITING_FOR_HUMAN');
  assert.equal(started.scenario, 'storefront-triad');
  assert.equal(started.simulation.committed, false);
  assert.equal(started.simulation.trace.length, 5);

  const approved = approveSandboxSession(started);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.simulation.committed, true);
  assert.equal(approved.simulation.trace.length, 6);
  assert.equal(approved.simulation.trace.at(-1).action, 'commit_simulation');

  const rejected = rejectSandboxSession(started);
  assert.equal(rejected.status, 'rejected');
  assert.equal(rejected.simulation.committed, false);
  assert.equal(rejected.simulation.trace.length, 6);
  assert.equal(rejected.simulation.trace.at(-1).action, 'reject_simulation');

  assert.deepEqual(resetSandboxSession(), empty);

  // Session helpers are inert on an empty session.
  assert.deepEqual(approveSandboxSession(empty), empty);
  assert.deepEqual(rejectSandboxSession(empty), empty);
});

test('simulation is deterministic and deferred scenarios fall back to storefront-triad', () => {
  assert.deepEqual(simulateScenario('storefront-triad'), simulateScenario('storefront-triad'));
  assert.equal(parseScenario('storefront-triad'), 'storefront-triad');
  assert.equal(parseScenario('books-reconciliation'), 'storefront-triad');
  assert.equal(parseScenario('inventory-payables'), 'storefront-triad');
  assert.equal(parseScenario(null), 'storefront-triad');
  assert.equal(parseScenario('unknown'), 'storefront-triad');
});

test('engine performs zero network calls and never mutates a live store', () => {
  const originalFetch = globalThis.fetch;
  const originalWebSocket = globalThis.WebSocket;
  let networkCalls = 0;
  const sabotage = () => {
    networkCalls += 1;
    throw new Error('engine must not perform network calls');
  };
  globalThis.fetch = sabotage;
  if (originalWebSocket) globalThis.WebSocket = sabotage;
  try {
    const simulation = simulateScenario('storefront-triad');
    assert.equal(simulation.gate, 'WAITING_FOR_HUMAN');
    assert.equal(simulation.committed, false);
    assert.ok(verifySimulation(simulation));
    assert.ok(JSON.stringify(simulation).includes('sandbox-'), 'engine only uses sandbox fixture ids');
    const approved = approveSimulation(simulation);
    assert.equal(approved.committed, true);
    assert.ok(verifySimulation(approved));
    assert.equal(simulation.committed, false, 'approval does not mutate the dry-run preview');
    const session = startSandboxScenario(createSandboxSession(), 'storefront-triad');
    assert.equal(session.simulation.committed, false);
    assert.deepEqual(resetSandboxSession(), createSandboxSession());
    assert.deepEqual(simulateScenario('storefront-triad'), simulateScenario('storefront-triad'), 'engine is deterministic with no live state');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWebSocket) globalThis.WebSocket = originalWebSocket;
  }
  assert.equal(networkCalls, 0, 'engine made no network calls during execution');
});

test('approve advances UI status and trace past WAITING_FOR_HUMAN with no stale suffix', () => {
  const dom = bootSandboxDom();
  assert.equal(dom.statusText.textContent, 'WAITING_FOR_HUMAN');
  assert.equal(dom.statusSuffix.textContent, '. Nothing has committed yet.');
  assert.equal(dom.traceList.children.length, 5);

  dom.approve.click();

  assert.equal(dom.statusText.textContent, 'approved');
  assert.equal(dom.statusSuffix.textContent, '. The sandboxed twin committed.');
  assert.equal(dom.surface.dataset.sandboxStatus, 'approved');
  const statusMessage = `${dom.statusText.textContent}${dom.statusSuffix.textContent}`;
  assert.equal(statusMessage, 'approved. The sandboxed twin committed.');
  assert.doesNotMatch(statusMessage, /Nothing has committed yet/);
  assert.equal(dom.root.activeElement, dom.reset, 'approval focuses the next available action');
  assert.equal(dom.actions.hasAttribute('hidden'), true, 'approval hides the gate actions');
  assert.equal(dom.approve.disabled, true, 'approve button is disabled after approval');
  assert.equal(dom.reject.disabled, true, 'reject button is disabled after approval');
  assert.equal(dom.traceList.children.length, 6, 'approval appends the committed trace step');
  assert.equal(dom.traceList.children.at(-1).getAttribute('data-sandbox-trace-decision'), 'approved');
  assert.equal(
    dom.traceList.children.at(-1).textContent,
    `${dom.approvedStep.plugin}: ${dom.approvedStep.action} - ${dom.approvedStep.detail}`,
  );

  // Clicking approve again is a no-op and never duplicates trace entries.
  dom.approve.click();
  assert.equal(dom.traceList.children.length, 6);
});

test('reject updates status and advances trace with rejection entry', () => {
  const dom = bootSandboxDom();
  assert.equal(dom.traceList.children.length, 5);

  dom.reject.click();

  assert.equal(dom.statusText.textContent, 'rejected');
  assert.equal(dom.statusSuffix.textContent, '. The sandboxed twin was not committed.');
  assert.equal(dom.surface.dataset.sandboxStatus, 'rejected');
  const statusMessage = `${dom.statusText.textContent}${dom.statusSuffix.textContent}`;
  assert.equal(statusMessage, 'rejected. The sandboxed twin was not committed.');
  assert.doesNotMatch(statusMessage, /Nothing has committed yet/);
  assert.equal(dom.root.activeElement, dom.reset, 'rejection focuses the next available action');
  assert.equal(dom.actions.hasAttribute('hidden'), true, 'rejection hides the gate actions');
  assert.equal(dom.traceList.children.length, 6, 'rejection appends the rejection trace step');
  assert.equal(dom.traceList.children.at(-1).getAttribute('data-sandbox-trace-decision'), 'rejected');
  assert.equal(
    dom.traceList.children.at(-1).textContent,
    `${dom.rejectedStep.plugin}: ${dom.rejectedStep.action} - ${dom.rejectedStep.detail}`,
  );
});

test('reset clears post-gate trace, preserves accessible label, and restart restores cleanly in memory', () => {
  const dom = bootSandboxDom();
  dom.approve.click();
  assert.equal(dom.traceList.children.length, 6);

  dom.reset.click();

  assert.equal(dom.surface.dataset.sandboxStatus, 'empty');
  assert.equal(dom.statusText.textContent, 'empty');
  assert.equal(dom.statusSuffix.textContent, '. Nothing has committed yet.');
  assert.equal(dom.traceList.children.length, 5, 'reset removes the post-gate decision trace entry');
  assert.equal(dom.surface.getAttribute('aria-labelledby'), 'sandbox-plan-heading');
  assert.equal(dom.heading.id, 'sandbox-plan-heading');
  assert.equal(dom.heading.removed, false, 'reset keeps the labelled heading in the document');
  assert.equal(dom.root.querySelector('#sandbox-plan-heading'), dom.heading, 'aria-labelledby still resolves after reset');
  assert.equal(dom.content.hasAttribute('hidden'), true, 'reset hides the simulation contents');
  assert.equal(dom.emptyNote.hasAttribute('hidden'), false, 'reset shows the empty note');
  assert.equal(dom.restartWrap.hasAttribute('hidden'), false, 'reset reveals the restart control');
  assert.equal(dom.restart.textContent, 'Simulate a Dinkus Run');
  assert.equal(dom.root.activeElement, dom.restart, 'reset focuses the revealed restart button');

  // Restart restores WAITING_FOR_HUMAN in memory so another full approve cycle works.
  dom.restart.click();
  assert.equal(dom.surface.dataset.sandboxStatus, 'WAITING_FOR_HUMAN');
  assert.equal(dom.statusText.textContent, 'WAITING_FOR_HUMAN');
  assert.equal(dom.statusSuffix.textContent, '. Nothing has committed yet.');
  assert.equal(dom.content.hasAttribute('hidden'), false, 'restart restores simulation contents');
  assert.equal(dom.emptyNote.hasAttribute('hidden'), true, 'restart hides empty note');
  assert.equal(dom.restartWrap.hasAttribute('hidden'), true, 'restart hides restart control');
  assert.equal(dom.actions.hasAttribute('hidden'), false, 'restart restores gate actions');
  assert.equal(dom.approve.disabled, false);
  assert.equal(dom.reject.disabled, false);
  assert.equal(dom.root.activeElement, dom.approve, 'restart focuses the first available decision');
  assert.equal(dom.traceList.children.length, 5);

  dom.approve.click();
  assert.equal(dom.surface.dataset.sandboxStatus, 'approved');
  assert.equal(dom.traceList.children.length, 6);
});

test('Start page account actions keep their original CMS-managed intent, sandbox link included', () => {
  // The sandbox link is an extra optional CMS field. Original account labels
  // stay on the stored block; shipped routes render the links.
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

test('safeSiteOrHttpUrl blocks ASCII control-character and off-site redirect bypasses', () => {
  const rejected = [
    '',
    '   ',
    null,
    undefined,
    42,
    '//evil.example/phish',
    '/\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r/evil.example',
    '/\u0000/evil.example',
    '/\u001f/evil.example',
    '/\u007f/evil.example',
    '\t/start',
    '/start\n',
    '/start\r\n',
    'javascript:alert(1)',
    'java\tscript:alert(1)',
    'https://dinkuskit.com/\tstart',
    'https://dinkuskit.com/start\n',
    'data:text/html,<h1>hi</h1>',
  ];
  for (const candidate of rejected) {
    assert.equal(safeSiteOrHttpUrl(candidate), '', `must reject ${JSON.stringify(candidate)}`);
  }

  assert.equal(safeSiteOrHttpUrl('/start'), '/start');
  assert.equal(safeSiteOrHttpUrl('  /start?from=sandbox#top  '), '/start?from=sandbox#top');
  assert.equal(safeSiteOrHttpUrl('https://dinkuskit.com/start'), 'https://dinkuskit.com/start');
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
  assert.equal(start.segments.find((segment) => segment.kind === 'steps').blocks.length, 7);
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

  // Absent, blank, and non-text sandbox_label values stay off the page.
  for (const sandboxLabel of [undefined, null, '', '   ', '\n', 0, false, { label: 'Simulate a Dinkus Run' }]) {
    const block = { ...PRE_CHANGE_START_ACCOUNT, sandbox_label: sandboxLabel };
    if (sandboxLabel === undefined) delete block.sandbox_label;
    const view = startAccountView(block, 'owner@example.com');
    assert.equal(view.links.some((link) => link.href === '/sandbox'), false, `sandbox_label ${JSON.stringify(sandboxLabel)} draws no link`);
    assert.equal(view.links[0].label, 'Your stores');
    assert.equal(view.links[1].label, 'Your account');
  }
  const labeled = startAccountView({ ...PRE_CHANGE_START_ACCOUNT, sandbox_label: '  Simulate a Dinkus Run  ' }, null);
  assert.deepEqual(labeled.links.at(-1), { href: '/sandbox', label: 'Simulate a Dinkus Run', primary: false });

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
  assert.equal(minimalIntro.scenarioLabel, SCENARIOS[0].title);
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
    storefront_label: 'Shop order run',
    storefront_blurb: '   ',
    back_label: 'Back',
    back_href: '/start',
  }, 'storefront-triad');
  assert.equal(partial.eyebrow, '');
  assert.equal(partial.scenarioLabel, 'Shop order run');
  assert.equal(partial.items[0].label, 'Shop order run');
  assert.equal(partial.items[0].blurb, SCENARIOS[0].blurb);
  assert.equal(partial.activeBlurb, SCENARIOS[0].blurb);
  assert.equal(partial.backLabel, 'Back');
  assert.equal(partial.backHref, '/start');

  const hostile = simulatorIntro({
    _type: 'sandbox_simulator',
    _version: 1,
    _key: 'hostile',
    eyebrow: '   ',
    storefront_label: { text: 'nope' },
    storefront_blurb: 4,
    back_label: 'Back',
    back_href: 'javascript:alert(1)',
  }, 'storefront-triad');
  assert.equal(hostile.show, true);
  assert.equal(hostile.eyebrow, '');
  assert.equal(hostile.scenarioLabel, SCENARIOS[0].title);
  assert.deepEqual(hostile.items.map((item) => [item.label, item.blurb]), SCENARIOS.map((item) => [item.title, item.blurb]));
  assert.equal(hostile.activeBlurb, SCENARIOS[0].blurb);
  assert.equal(hostile.backHref, '', 'a non-http back link is dropped');

  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '//evil.example/phish' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '/\\evil' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '/\t/evil.example' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '/\n/evil.example' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: '/\u0000/evil.example' }, 'storefront-triad').backHref, '');
  assert.equal(simulatorIntro({ back_label: 'Docs', back_href: 'https://dinkuskit.com/start' }, 'storefront-triad').backHref, 'https://dinkuskit.com/start');
  const noBlock = simulatorIntro(undefined, 'storefront-triad');
  assert.equal(noBlock.show, false);
  assert.equal(simulatorIntro(minimal, undefined).show, false);
  assert.equal(simulatorIntro(null, null).show, false);
});
