import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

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
