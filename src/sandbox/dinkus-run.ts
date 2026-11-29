// Disposable zero-risk sandbox simulation ("Simulate a Dinkus Run").
//
// A deterministic, in-memory digital-twin engine for first-use onboarding.
// It never reads or writes live stores, never touches credentials or real
// payments, and never performs network calls: every identifier below is a
// `sandbox-` fixture and every amount is integer cents. A run first builds a
// dry-run plan (visible Plan Surface + human-readable Trace Panel) and stops
// at an explicit WAITING_FOR_HUMAN confirmation gate; nothing commits until
// a person approves, and one click resets the twin back to empty.

export type ScenarioId = 'storefront-triad' | 'books-reconciliation' | 'inventory-payables';
export type GateStatus = 'empty' | 'WAITING_FOR_HUMAN' | 'approved' | 'rejected';

export const WAITING_FOR_HUMAN: GateStatus = 'WAITING_FOR_HUMAN';

export interface PlanStep {
  plugin: string;
  action: string;
  summary: string;
}

export interface TraceEntry {
  step: number;
  plugin: string;
  action: string;
  detail: string;
}

export interface StorefrontTriadResult {
  orderId: string;
  lines: Array<{ sku: string; quantity: number; unitMinor: number }>;
  subtotalMinor: number;
  shippingMinor: number;
  orderTotalMinor: number;
  paymentCaptureMinor: number;
  captureMatchesOrder: boolean;
  labelId: string;
  labelCostMinor: number;
  labelVoidRefundMinor: number;
  labelNetMinor: number;
  labelVoided: boolean;
}

export interface BooksReconciliationResult {
  grossMinor: number;
  feesMinor: number;
  refundsMinor: number;
  netHoldMovementMinor: number;
  payoutMinor: number;
  payoutCheckMinor: number;
  payoutReconciles: boolean;
  entries: Array<{ account: string; debitMinor: number; creditMinor: number }>;
  sumDebitsMinor: number;
  sumCreditsMinor: number;
  balanced: boolean;
  categorized: boolean;
}

export interface InventoryPayablesResult {
  onHand: number;
  available: number;
  reserved: number;
  conserved: boolean;
  payableId: string;
  payableAmountMinor: number;
  payableEnvelopeMinor: number;
  payableWithinEnvelope: boolean;
}

export interface SimulationResult<T> {
  scenario: ScenarioId;
  title: string;
  plan: PlanStep[];
  trace: TraceEntry[];
  invariants: string[];
  gate: GateStatus;
  committed: boolean;
  data: T;
}

export type StorefrontSimulation = SimulationResult<StorefrontTriadResult>;
export type BooksSimulation = SimulationResult<BooksReconciliationResult>;
export type InventorySimulation = SimulationResult<InventoryPayablesResult>;
export type AnySimulation = StorefrontSimulation | BooksSimulation | InventorySimulation;

// A live sandbox session: the empty state is `createSandboxSession()`; the
// operator starts one of the three scenarios, sees the dry-run plan and
// trace, then approves or rejects at the gate. Reset returns to empty.
export interface SandboxSession {
  status: GateStatus;
  scenario: ScenarioId | null;
  simulation: AnySimulation | null;
}

export const SCENARIOS: Array<{ id: ScenarioId; title: string; blurb: string }> = [
  { id: 'storefront-triad', title: 'Storefront triad', blurb: 'Customer order, test payment capture, and a voided test shipping label across Commerce, Payments, and Ship.' },
  { id: 'books-reconciliation', title: 'Books reconciliation', blurb: 'Settlement window, supervised draft categorization, and a deterministic pass/fail balance check at the human gate.' },
  { id: 'inventory-payables', title: 'Inventory and payables', blurb: 'Stock reservation and a sandboxed payable intent with explicit conservation invariants.' },
];

const isScenarioId = (value: string | null | undefined): value is ScenarioId =>
  value === 'storefront-triad' || value === 'books-reconciliation' || value === 'inventory-payables';

export function parseScenario(value: string | null | undefined): ScenarioId {
  return isScenarioId(value) ? value : 'storefront-triad';
}

// ---------------------------------------------------------------------------
// Scenario (a) Storefront triad: commerce + payments + ship.
// ---------------------------------------------------------------------------

function storefrontTriad(): StorefrontSimulation {
  const lines = [
    { sku: 'sandbox-mug', quantity: 1, unitMinor: 1299 },
    { sku: 'sandbox-cap', quantity: 1, unitMinor: 899 },
  ];
  const subtotalMinor = lines.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
  const shippingMinor = 599;
  const orderTotalMinor = subtotalMinor + shippingMinor;
  const paymentCaptureMinor = 2797;
  const labelCostMinor = 899;
  const labelVoidRefundMinor = 899;
  const labelNetMinor = labelCostMinor - labelVoidRefundMinor;
  const captureMatchesOrder = paymentCaptureMinor === orderTotalMinor;
  const labelVoided = labelNetMinor === 0;

  const plan: PlanStep[] = [
    { plugin: 'commerce', action: 'create_order', summary: 'Create a sandbox order for two fixtures and settle the total.' },
    { plugin: 'payments', action: 'authorize_test_capture', summary: 'Authorize and capture the same total as a test payment only.' },
    { plugin: 'ship', action: 'create_test_label', summary: 'Create a test shipping label for the sandboxed shipment.' },
    { plugin: 'ship', action: 'void_test_label', summary: 'Void the test label so the twin ends with nothing live to clean up.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'commerce', action: 'create_order', detail: `Order sandbox-order-1 created: 2 lines (${subtotalMinor} minor) + ${shippingMinor} minor shipping = ${orderTotalMinor} minor.` },
    { step: 2, plugin: 'payments', action: 'authorize_test_capture', detail: `Test authorization sandbox-auth-1; capture ${paymentCaptureMinor} minor equals order total ${orderTotalMinor} minor.` },
    { step: 3, plugin: 'ship', action: 'create_test_label', detail: `Test label sandbox-label-1 created at ${labelCostMinor} minor.` },
    { step: 4, plugin: 'ship', action: 'void_test_label', detail: `Test label sandbox-label-1 voided; refund ${labelVoidRefundMinor} minor leaves a net of ${labelNetMinor} minor.` },
    { step: 5, plugin: 'sandbox', action: 'await_confirmation', detail: 'Dry run verified; holding at WAITING_FOR_HUMAN before any simulated commit.' },
  ];
  const invariants = [
    `order total (${orderTotalMinor}) == payment capture (${paymentCaptureMinor})`,
    `voided test label net (${labelNetMinor}) == 0`,
    'label status == voided',
    'no live credentials used; no real payment captured',
  ];

  return {
    scenario: 'storefront-triad',
    title: 'Storefront triad: order, test capture, voided test label',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      orderId: 'sandbox-order-1',
      lines,
      subtotalMinor,
      shippingMinor,
      orderTotalMinor,
      paymentCaptureMinor,
      captureMatchesOrder,
      labelId: 'sandbox-label-1',
      labelCostMinor,
      labelVoidRefundMinor,
      labelNetMinor,
      labelVoided,
    },
  };
}

// ---------------------------------------------------------------------------
// Scenario (b) Standalone books: settlement, supervised draft
// categorization, and a deterministic pass/fail reconciliation check.
// ---------------------------------------------------------------------------

function booksReconciliation(): BooksSimulation {
  const grossMinor = 100000;
  const feesMinor = 2900;
  const refundsMinor = 1500;
  const netHoldMovementMinor = 4700;
  const payoutCheckMinor = grossMinor - feesMinor - refundsMinor - netHoldMovementMinor;
  const payoutMinor = 90900;
  const payoutReconciles = payoutMinor === payoutCheckMinor;

  const entries = [
    { account: 'cash:settlement', debitMinor: 100000, creditMinor: 0 },
    { account: 'expense:fees', debitMinor: 2900, creditMinor: 0 },
    { account: 'contra:refunds', debitMinor: 1500, creditMinor: 0 },
    { account: 'revenue:sales', debitMinor: 0, creditMinor: 100000 },
    { account: 'payable:fees', debitMinor: 0, creditMinor: 2900 },
    { account: 'payable:refunds', debitMinor: 0, creditMinor: 1500 },
  ];
  const sumDebitsMinor = entries.reduce((sum, entry) => sum + entry.debitMinor, 0);
  const sumCreditsMinor = entries.reduce((sum, entry) => sum + entry.creditMinor, 0);
  const balanced = sumDebitsMinor === sumCreditsMinor;

  const plan: PlanStep[] = [
    { plugin: 'books', action: 'ingest_settlement', summary: 'Open the sandboxed processor settlement window.' },
    { plugin: 'books', action: 'draft_categories', summary: 'Draft a categorization for every settlement line; a person reviews it.' },
    { plugin: 'books', action: 'verify_balance', summary: 'Run the deterministic pass/fail check: debits equal credits and the payout reconciles.' },
    { plugin: 'books', action: 'await_confirmation', summary: 'Pause at WAITING_FOR_HUMAN; only an explicit approval posts the entries.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'books', action: 'ingest_settlement', detail: `Settlement sandbox-window-1 opened: gross ${grossMinor} minor.` },
    { step: 2, plugin: 'books', action: 'draft_categories', detail: 'Agent draft categorizes 6 ledger lines for human review; nothing posted yet.' },
    { step: 3, plugin: 'books', action: 'verify_balance', detail: `Debits ${sumDebitsMinor} minor == credits ${sumCreditsMinor} minor; payout ${grossMinor} - ${feesMinor} - ${refundsMinor} - ${netHoldMovementMinor} = ${payoutCheckMinor} minor.` },
    { step: 4, plugin: 'books', action: 'await_confirmation', detail: 'Check passed as a dry run; holding at WAITING_FOR_HUMAN before posting.' },
  ];
  const invariants = [
    `sum(debits) (${sumDebitsMinor}) == sum(credits) (${sumCreditsMinor})`,
    'gross - fees - refunds - net_hold_movement == payout',
    'categorization is a supervised draft only; unreviewed drafts never post',
  ];

  return {
    scenario: 'books-reconciliation',
    title: 'Books reconciliation: settlement to verified payout',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      grossMinor,
      feesMinor,
      refundsMinor,
      netHoldMovementMinor,
      payoutMinor,
      payoutCheckMinor,
      payoutReconciles,
      entries,
      sumDebitsMinor,
      sumCreditsMinor,
      balanced,
      categorized: true,
    },
  };
}

// ---------------------------------------------------------------------------
// Scenario (c) Inventory reservation and sandboxed payable intent.
// ---------------------------------------------------------------------------

function inventoryPayables(): InventorySimulation {
  const startOnHand = 50;
  const reserved = 12;
  const availableAfterReserve = startOnHand - reserved;
  const restock = 20;
  const onHand = startOnHand + restock;
  const available = availableAfterReserve + restock;
  const conserved = available + reserved === onHand;

  const payableAmountMinor = 4500;
  const payableEnvelopeMinor = 20000;
  const payableWithinEnvelope = payableAmountMinor <= payableEnvelopeMinor;

  const plan: PlanStep[] = [
    { plugin: 'inventory', action: 'reserve_stock', summary: 'Reserve 12 units of the sandbox fixture for an order.' },
    { plugin: 'inventory', action: 'restock', summary: 'Receive 20 more units and prove the conservation invariant still holds.' },
    { plugin: 'payments', action: 'create_payable_intent', summary: 'Create a sandboxed payable intent inside a fixed envelope; it moves no real money.' },
    { plugin: 'inventory', action: 'await_confirmation', summary: 'Hold at WAITING_FOR_HUMAN; stock and payable stay sandboxed until approved.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'inventory', action: 'reserve_stock', detail: `Reserved ${reserved} units: available ${availableAfterReserve} + reserved ${reserved} == on hand ${startOnHand}.` },
    { step: 2, plugin: 'inventory', action: 'restock', detail: `Received ${restock} units: available ${available} + reserved ${reserved} == on hand ${onHand}.` },
    { step: 3, plugin: 'payments', action: 'create_payable_intent', detail: `Payable intent sandbox-payable-1 for ${payableAmountMinor} minor inside a ${payableEnvelopeMinor} minor envelope.` },
    { step: 4, plugin: 'sandbox', action: 'await_confirmation', detail: 'Conservation verified as a dry run; holding at WAITING_FOR_HUMAN before any simulated commit.' },
  ];
  const invariants = [
    'available + reserved == on_hand (after reserve and after restock)',
    'payable intent stays within its envelope',
    'no live inventory or payment store is touched',
  ];

  return {
    scenario: 'inventory-payables',
    title: 'Inventory and payables: reservation cycle with conservation',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      onHand,
      available,
      reserved,
      conserved,
      payableId: 'sandbox-payable-1',
      payableAmountMinor,
      payableEnvelopeMinor,
      payableWithinEnvelope,
    },
  };
}

// ---------------------------------------------------------------------------
// Entry points: pure and deterministic. `simulateScenario` only ever builds a
// dry-run preview at the gate; committing requires an explicit `approve`.
// ---------------------------------------------------------------------------

export function simulateScenario(scenario: ScenarioId): AnySimulation {
  if (scenario === 'books-reconciliation') return booksReconciliation();
  if (scenario === 'inventory-payables') return inventoryPayables();
  return storefrontTriad();
}

export function verifySimulation(simulation: AnySimulation): boolean {
  if (simulation.scenario === 'storefront-triad') {
    const data = (simulation as StorefrontSimulation).data;
    return data.captureMatchesOrder && data.labelVoided;
  }
  if (simulation.scenario === 'books-reconciliation') {
    const data = (simulation as BooksSimulation).data;
    return data.balanced && data.payoutReconciles;
  }
  const data = (simulation as InventorySimulation).data;
  return data.conserved && data.payableWithinEnvelope;
}

export function approveSimulation<T extends AnySimulation>(simulation: T): T {
  if (simulation.gate !== WAITING_FOR_HUMAN) return simulation;
  return { ...simulation, gate: 'approved', committed: true };
}

export function rejectSimulation<T extends AnySimulation>(simulation: T): T {
  if (simulation.gate !== WAITING_FOR_HUMAN) return simulation;
  return { ...simulation, gate: 'rejected', committed: false };
}

export function createSandboxSession(): SandboxSession {
  return { status: 'empty', scenario: null, simulation: null };
}

export function startSandboxScenario(_session: SandboxSession, scenario: ScenarioId): SandboxSession {
  const simulation = simulateScenario(scenario);
  return { status: WAITING_FOR_HUMAN, scenario, simulation };
}

export function approveSandboxSession(session: SandboxSession): SandboxSession {
  if (session.status !== WAITING_FOR_HUMAN || !session.simulation) return session;
  return { ...session, status: 'approved', simulation: approveSimulation(session.simulation) };
}

export function rejectSandboxSession(session: SandboxSession): SandboxSession {
  if (session.status !== WAITING_FOR_HUMAN || !session.simulation) return session;
  return { ...session, status: 'rejected', simulation: rejectSimulation(session.simulation) };
}

export function resetSandboxSession(): SandboxSession {
  return createSandboxSession();
}
