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

const engineSource = readFileSync(new URL('../src/sandbox/dinkus-run.ts', import.meta.url), 'utf8');
const sandboxPageSource = readFileSync(new URL('../src/pages/sandbox.astro', import.meta.url), 'utf8');
const simulatorSource = readFileSync(new URL('../src/components/SandboxSimulator.astro', import.meta.url), 'utf8');
const yourStoresSource = readFileSync(new URL('../src/components/account/YourStores.astro', import.meta.url), 'utf8');
const startAccountSource = readFileSync(new URL('../src/components/StartAccount.astro', import.meta.url), 'utf8');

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
  assert.match(sandboxPageSource, /from '\.\.\/layouts\/Site\.astro'/, 'sandbox route renders inside Site');
  assert.match(sandboxPageSource, /Simulate a Dinkus Run/);
  assert.match(simulatorSource, /Plan Surface/);
  assert.match(simulatorSource, /Trace Panel/);
  assert.match(simulatorSource, /WAITING_FOR_HUMAN/);
  assert.match(simulatorSource, /data-sandbox-approve/);
  assert.match(simulatorSource, /data-sandbox-reject/);
  assert.match(simulatorSource, /data-sandbox-reset/);
  assert.doesNotMatch(simulatorSource, /fetch\(/, 'gate demo must not call the network');
  assert.match(yourStoresSource, /href="\/sandbox"/, 'empty store state links to the sandbox');
  assert.match(startAccountSource, /href="\/sandbox"/, 'start account block links to the sandbox');
});
