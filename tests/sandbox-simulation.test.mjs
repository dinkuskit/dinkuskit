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
  replayStock,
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

function bootSandboxDom(scenario = 'storefront-triad') {
  const simulation = simulateScenario(scenario);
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

test('storefront order workflow: order total == test capture and voided test USPS label', () => {
  assert.deepEqual(SCENARIOS.map((item) => item.id), ['storefront-triad', 'books-reconciliation', 'payments-payable', 'inventory-reservation']);
  assert.equal(SCENARIOS[0].id, 'storefront-triad', 'the Storefront order workflow stays the default first run');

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

test('simulation is deterministic and unknown or retired scenarios fall back to storefront-triad', () => {
  for (const { id } of SCENARIOS) {
    assert.deepEqual(simulateScenario(id), simulateScenario(id), `${id} is deterministic`);
    assert.equal(parseScenario(id), id);
    assert.equal(parseScenario(`  ${id}  `), id, 'surrounding whitespace is ignored');
  }
  assert.equal(parseScenario('inventory-payables'), 'storefront-triad', 'the retired combined id falls back');
  assert.equal(parseScenario('BOOKS-RECONCILIATION'), 'storefront-triad', 'ids are exact');
  assert.equal(parseScenario(null), 'storefront-triad');
  assert.equal(parseScenario(undefined), 'storefront-triad');
  assert.equal(parseScenario(''), 'storefront-triad');
  assert.equal(parseScenario('unknown'), 'storefront-triad');
  assert.equal(parseScenario('__proto__'), 'storefront-triad');
  assert.equal(parseScenario('constructor'), 'storefront-triad');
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
    for (const { id } of SCENARIOS) {
      const simulation = simulateScenario(id);
      assert.equal(simulation.gate, 'WAITING_FOR_HUMAN', id);
      assert.equal(simulation.committed, false, id);
      assert.ok(verifySimulation(simulation), id);
      assert.ok(JSON.stringify(simulation.data).includes('sandbox-'), `${id} only uses sandbox fixture ids`);
      const approved = approveSimulation(simulation);
      assert.equal(approved.committed, true, id);
      assert.ok(verifySimulation(approved), id);
      assert.equal(simulation.committed, false, `${id}: approval does not mutate the dry-run preview`);
      const session = startSandboxScenario(createSandboxSession(), id);
      assert.equal(session.simulation.committed, false, id);
    }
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

// ---------------------------------------------------------------------------
// Standalone Books, Payments, and Inventory runs (#119).
// ---------------------------------------------------------------------------

test('books reconciliation: debits == credits and gross - fees - refunds - net hold movement == payout at the gate', () => {
  const simulation = simulateScenario('books-reconciliation');
  assert.equal(simulation.scenario, 'books-reconciliation');
  assert.equal(simulation.gate, WAITING_FOR_HUMAN);
  assert.equal(simulation.committed, false, 'the agent draft never posts before approval');
  assert.deepEqual(simulation.plan.map((step) => step.action), ['import_test_settlement', 'draft_categorization', 'verify_reconciliation']);
  assert.ok(simulation.plan.every((step) => step.plugin === 'books'), 'books runs standalone');
  assert.deepEqual(simulation.trace.map((entry) => entry.action), ['import_test_settlement', 'draft_categorization', 'verify_reconciliation', 'await_confirmation']);

  const { data } = simulation;
  assert.equal(data.settlementId, 'sandbox-settlement-1');
  assert.equal(data.grossMinor, 8500);
  assert.equal(data.feesMinor, 337);
  assert.equal(data.refundsMinor, 500);
  assert.equal(data.netHoldMovementMinor, 300);
  assert.equal(data.payoutMinor, 7363);
  assert.equal(data.grossMinor - data.feesMinor - data.refundsMinor - data.netHoldMovementMinor, data.payoutMinor);
  assert.equal(data.journal.length, 10);
  assert.equal(data.debitsMinor, 17000);
  assert.equal(data.creditsMinor, 17000);
  assert.equal(data.clearingBalanceMinor, 0);
  assert.equal(data.balanced, true);
  assert.equal(data.payoutReconciled, true);
  for (const line of data.journal) {
    assert.ok((line.debitMinor === 0) !== (line.creditMinor === 0), `journal line ${line.account} is one-sided`);
  }
  assert.deepEqual(simulation.invariants.slice(0, 3), [
    'sum(debits) (17000) == sum(credits) (17000)',
    'gross (8500) - fees (337) - refunds (500) - net_hold_movement (300) == payout (7363)',
    'processor clearing balance (0) == 0',
  ]);
  assert.match(simulation.trace[2].detail, /^PASS: /, 'the verification step reports its pass/fail result');
  assert.ok(verifySimulation(simulation));
});

test('books verifier fails closed on an unbalanced draft, a payout mismatch, or a stray refund', () => {
  const baseline = simulateScenario('books-reconciliation');

  const unbalanced = structuredClone(baseline);
  unbalanced.data.journal[0].debitMinor += 1;
  assert.equal(verifySimulation(unbalanced), false, 'debits != credits');

  const payoutMismatch = structuredClone(baseline);
  payoutMismatch.data.payoutMinor -= 1;
  assert.equal(verifySimulation(payoutMismatch), false, 'payout no longer reconciles');

  const holdMismatch = structuredClone(baseline);
  holdMismatch.data.netHoldMovementMinor += 1;
  assert.equal(verifySimulation(holdMismatch), false, 'net hold movement drifts');

  // Balanced overall but the clearing account no longer nets to zero.
  const clearingDrift = structuredClone(baseline);
  clearingDrift.data.journal[0].account = 'Suspense';
  clearingDrift.data.journal.push({ account: 'Processor clearing', debitMinor: 0, creditMinor: 0, memo: 'noop' });
  assert.equal(verifySimulation(clearingDrift), false, 'clearing balance != 0');

  const fakeFlag = structuredClone(baseline);
  fakeFlag.data.feesMinor += 1;
  fakeFlag.data.balanced = true;
  fakeFlag.data.payoutReconciled = true;
  assert.equal(verifySimulation(fakeFlag), false, 'flags cannot override recomputed totals');

  const orphanRefund = structuredClone(baseline);
  orphanRefund.data.refunds[0].chargeId = 'sandbox-charge-404';
  assert.equal(verifySimulation(orphanRefund), false, 'refund must point at a charge in the window');

  const liveSettlement = structuredClone(baseline);
  liveSettlement.data.settlementId = 'po_live_1';
  assert.equal(verifySimulation(liveSettlement), false, 'non-sandbox settlement ids fail closed');

  const negativeLine = structuredClone(baseline);
  negativeLine.data.journal[0].debitMinor = -1;
  assert.equal(verifySimulation(negativeLine), false, 'negative journal amounts fail closed');
});

test('payments test intent: captured + released == authorized and no hold is left open', () => {
  const simulation = simulateScenario('payments-payable');
  assert.equal(simulation.scenario, 'payments-payable');
  assert.ok(simulation.plan.every((step) => step.plugin === 'payments'), 'payments runs standalone');
  assert.deepEqual(simulation.trace.map((entry) => entry.action), ['create_test_intent', 'authorize_test_hold', 'capture_test_partial', 'release_test_remainder', 'await_confirmation']);
  const { data } = simulation;
  assert.equal(data.intentId, 'sandbox-intent-1');
  assert.equal(data.amountMinor, 4200);
  assert.equal(data.authorizedMinor, 4200);
  assert.equal(data.capturedMinor, 3000);
  assert.equal(data.releasedMinor, 1200);
  assert.equal(data.outstandingHoldMinor, 0);
  assert.equal(data.settled, true);
  assert.ok(simulation.invariants.includes('captured (3000) + released (1200) == authorized (4200)'));
  assert.ok(verifySimulation(simulation));

  const overCapture = structuredClone(simulation);
  overCapture.data.capturedMinor = 5000;
  overCapture.data.releasedMinor = -800;
  assert.equal(verifySimulation(overCapture), false, 'cannot capture more than authorized');

  const openHold = structuredClone(simulation);
  openHold.data.releasedMinor = 1000;
  openHold.data.outstandingHoldMinor = 200;
  assert.equal(verifySimulation(openHold), false, 'an open test hold fails the run');

  const leaked = structuredClone(simulation);
  leaked.data.releasedMinor = 1100;
  assert.equal(verifySimulation(leaked), false, 'every authorized cent is captured or released');

  const authDrift = structuredClone(simulation);
  authDrift.data.authorizedMinor = 4300;
  authDrift.data.releasedMinor = 1300;
  assert.equal(verifySimulation(authDrift), false, 'authorization equals the intent amount');

  const liveIntent = structuredClone(simulation);
  liveIntent.data.intentId = 'pi_live_1';
  assert.equal(verifySimulation(liveIntent), false, 'non-sandbox intent ids fail closed');
});

test('inventory reservation cycle: available == on hand - reserved after every movement', () => {
  const simulation = simulateScenario('inventory-reservation');
  assert.equal(simulation.scenario, 'inventory-reservation');
  assert.ok(simulation.plan.every((step) => step.plugin === 'inventory'), 'inventory runs standalone');
  assert.deepEqual(simulation.trace.map((entry) => entry.action), ['reserve_stock', 'release_reservation', 'fulfil_reservation', 'adjust_stock', 'await_confirmation']);
  const { data } = simulation;
  assert.equal(data.sku, 'sandbox-mug');
  assert.equal(data.startingOnHand, 10);
  assert.deepEqual(data.snapshots, [
    { onHand: 10, reserved: 3, available: 7 },
    { onHand: 10, reserved: 2, available: 8 },
    { onHand: 8, reserved: 0, available: 8 },
    { onHand: 7, reserved: 0, available: 7 },
  ]);
  assert.deepEqual(data.final, { onHand: 7, reserved: 0, available: 7 });
  assert.equal(data.fulfilled, 2);
  assert.equal(data.adjustmentTotal, -1);
  assert.ok(simulation.invariants.includes('starting on hand (10) - fulfilled (2) + adjustments (-1) == final on hand (7)'));
  assert.ok(verifySimulation(simulation));

  const drifted = structuredClone(simulation);
  drifted.data.snapshots[1].available = 9;
  assert.equal(verifySimulation(drifted), false, 'a stored snapshot that drifts from the replay fails');

  const leftReserved = structuredClone(simulation);
  leftReserved.data.movements[2].quantity = 1;
  assert.equal(verifySimulation(leftReserved), false, 'a reservation left open fails the cycle');

  const oversold = structuredClone(simulation);
  oversold.data.movements[0].quantity = 11;
  assert.equal(verifySimulation(oversold), false, 'cannot reserve more than is available');

  const finalLie = structuredClone(simulation);
  finalLie.data.final.onHand = 8;
  assert.equal(verifySimulation(finalLie), false, 'final on hand must match the replay');
});

test('replayStock rejects impossible movements and keeps every snapshot non-negative', () => {
  assert.deepEqual(replayStock(5, []), []);
  assert.deepEqual(replayStock(5, [{ kind: 'reserve', quantity: 5, reason: '' }]), [{ onHand: 5, reserved: 5, available: 0 }]);
  assert.equal(replayStock(5, [{ kind: 'reserve', quantity: 6, reason: '' }]), null, 'over-reserve');
  assert.equal(replayStock(5, [{ kind: 'release', quantity: 1, reason: '' }]), null, 'release without a reservation');
  assert.equal(replayStock(5, [{ kind: 'fulfil', quantity: 1, reason: '' }]), null, 'fulfil without a reservation');
  assert.equal(replayStock(5, [{ kind: 'adjust', quantity: -6, reason: '' }]), null, 'adjust below zero');
  assert.equal(replayStock(5, [{ kind: 'reserve', quantity: 3, reason: '' }, { kind: 'adjust', quantity: -3, reason: '' }]), null, 'adjust below reserved');
  assert.equal(replayStock(5, [{ kind: 'reserve', quantity: 0, reason: '' }]), null, 'zero-quantity reserve');
  assert.equal(replayStock(5, [{ kind: 'reserve', quantity: 1.5, reason: '' }]), null, 'fractional quantity');
  assert.equal(replayStock(-1, []), null, 'negative starting stock');
  assert.equal(replayStock(5, [{ kind: 'teleport', quantity: 1, reason: '' }]), null, 'unknown movement kind');
});

test('every run holds at WAITING_FOR_HUMAN, approves or rejects once, and names its own commit', () => {
  for (const { id } of SCENARIOS) {
    const dryRun = simulateScenario(id);
    const steps = dryRun.trace.length;
    assert.equal(dryRun.gate, WAITING_FOR_HUMAN, id);
    assert.equal(dryRun.trace.at(-1).action, 'await_confirmation', id);

    const approved = approveSimulation(dryRun);
    assert.equal(approved.gate, 'approved', id);
    assert.equal(approved.committed, true, id);
    assert.equal(approved.trace.length, steps + 1, id);
    assert.equal(approved.trace.at(-1).action, 'commit_simulation', id);
    assert.match(approved.trace.at(-1).detail, /in memory only\.$/, `${id}: commit stays in memory`);
    assert.ok(verifySimulation(approved), id);
    assert.equal(rejectSimulation(approved).gate, 'approved', `${id}: gate is one-shot`);

    const rejected = rejectSimulation(dryRun);
    assert.equal(rejected.gate, 'rejected', id);
    assert.equal(rejected.committed, false, id);
    assert.equal(rejected.trace.at(-1).action, 'reject_simulation', id);
    assert.ok(verifySimulation(rejected), id);
    assert.equal(approveSimulation(rejected).gate, 'rejected', `${id}: gate is one-shot`);

    // Approval claimed without passing through the gate fails closed.
    const skippedGate = structuredClone(approved);
    skippedGate.trace.splice(-2, 1);
    skippedGate.trace.forEach((entry, index) => { entry.step = index + 1; });
    assert.equal(verifySimulation(skippedGate), false, `${id}: commit must follow await_confirmation`);

    const session = startSandboxScenario(createSandboxSession(), id);
    assert.equal(session.scenario, id);
    assert.equal(approveSandboxSession(session).status, 'approved', id);
    assert.equal(rejectSandboxSession(session).status, 'rejected', id);
  }
  const details = SCENARIOS.map(({ id }) => approveSimulation(simulateScenario(id)).trace.at(-1).detail);
  assert.equal(new Set(details).size, SCENARIOS.length, 'each run describes its own commit');
  assert.match(details[1], /sandbox-settlement-1/);
  assert.match(details[2], /sandbox-intent-1/);
  assert.match(details[3], /sandbox-reservation-1/);
});

test('verifySimulation rejects an unknown scenario id or an empty plan', () => {
  const unknown = { ...structuredClone(simulateScenario('payments-payable')), scenario: 'payouts-live' };
  assert.equal(verifySimulation(unknown), false);
  const mislabeled = { ...structuredClone(simulateScenario('payments-payable')), scenario: 'books-reconciliation' };
  assert.equal(verifySimulation(mislabeled), false, 'payments data under the books id fails closed');
  const noPlan = { ...structuredClone(simulateScenario('inventory-reservation')), plan: [] };
  assert.equal(verifySimulation(noPlan), false);
});

test('gate UI script drives approve, reject, reset, and restart for every run', () => {
  for (const { id } of SCENARIOS) {
    const approvedDom = bootSandboxDom(id);
    const steps = approvedDom.simulation.trace.length;
    assert.equal(approvedDom.traceList.children.length, steps, id);
    approvedDom.approve.click();
    assert.equal(approvedDom.surface.dataset.sandboxStatus, 'approved', id);
    assert.equal(approvedDom.traceList.children.length, steps + 1, id);
    assert.equal(approvedDom.traceList.children.at(-1).textContent, `sandbox: commit_simulation - ${approvedDom.approvedStep.detail}`, id);
    approvedDom.reset.click();
    assert.equal(approvedDom.surface.dataset.sandboxStatus, 'empty', id);
    assert.equal(approvedDom.traceList.children.length, steps, `${id}: reset drops the decision step`);
    approvedDom.restart.click();
    assert.equal(approvedDom.surface.dataset.sandboxStatus, 'WAITING_FOR_HUMAN', id);

    const rejectedDom = bootSandboxDom(id);
    rejectedDom.reject.click();
    assert.equal(rejectedDom.surface.dataset.sandboxStatus, 'rejected', id);
    assert.equal(rejectedDom.traceList.children.at(-1).textContent, `sandbox: reject_simulation - ${rejectedDom.rejectedStep.detail}`, id);
  }
});

test('scenario picker: CMS labels with engine fallback, 1-click links, and one active run', () => {
  const sandboxType = seed.blockTypes.find((type) => type.slug === 'sandbox_simulator');
  const fields = sandboxType.versions.find((version) => version.version === sandboxType.currentVersion).fields;
  for (const slug of ['books_label', 'books_blurb', 'payments_label', 'payments_blurb', 'inventory_label', 'inventory_blurb']) {
    const field = fields.find((entry) => entry.slug === slug);
    assert.ok(field, `seed adds ${slug}`);
    assert.ok(!field.required, `${slug} stays optional so a stored Storefront-only block remains valid`);
  }
  for (const slug of ['storefront_label', 'storefront_blurb', 'back_label', 'back_href']) {
    assert.equal(fields.find((entry) => entry.slug === slug).required, true, `${slug} keeps its original required flag`);
  }

  const seededBlock = seed.content.pages.find((page) => page.slug === 'sandbox').data.layout.find((block) => block._type === 'sandbox_simulator');
  for (const { id } of SCENARIOS) {
    const intro = simulatorIntro(seededBlock, id);
    assert.deepEqual(intro.items.map((item) => item.href), SCENARIOS.map((item) => `/sandbox?scenario=${item.id}`));
    assert.deepEqual(intro.items.filter((item) => item.active).map((item) => item.id), [id], `${id} is the only active run`);
    assert.equal(intro.scenarioLabel, intro.items.find((item) => item.id === id).label);
    assert.equal(intro.activeBlurb, intro.items.find((item) => item.id === id).blurb);
  }
  const seededIntro = simulatorIntro(seededBlock, 'books-reconciliation');
  assert.equal(seededIntro.scenarioLabel, seededBlock.books_label, 'the seeded block supplies the Books label');
  assert.equal(seededIntro.activeBlurb, seededBlock.books_blurb);

  // A block stored by the Storefront-only release has none of the new fields:
  // the new runs use the engine copy and the stored Storefront copy is kept.
  const storefrontOnly = {
    _type: 'sandbox_simulator',
    _version: 1,
    _key: 'sandbox-0',
    eyebrow: 'First use = first win',
    storefront_label: 'Custom storefront run',
    storefront_blurb: 'Custom storefront blurb.',
    back_label: 'Back to getting started',
    back_href: '/start',
  };
  const legacyIntro = simulatorIntro(storefrontOnly, 'inventory-reservation');
  assert.deepEqual(legacyIntro.items.map((item) => item.label), ['Custom storefront run', ...SCENARIOS.slice(1).map((item) => item.title)]);
  assert.equal(legacyIntro.scenarioLabel, SCENARIOS[3].title);
  assert.equal(legacyIntro.activeBlurb, SCENARIOS[3].blurb);

  const hostile = simulatorIntro({ ...storefrontOnly, books_label: { html: '<b>x</b>' }, payments_label: '   ', inventory_blurb: 7 }, 'payments-payable');
  assert.equal(hostile.items[1].label, SCENARIOS[1].title, 'non-text label falls back');
  assert.equal(hostile.scenarioLabel, SCENARIOS[2].title, 'blank label falls back');
  assert.equal(hostile.items[3].blurb, SCENARIOS[3].blurb, 'non-text blurb falls back');

  const noScenario = simulatorIntro(seededBlock, undefined);
  assert.equal(noScenario.show, false);
  assert.equal(noScenario.items.some((item) => item.active), false);
});
