// Disposable zero-risk sandbox simulation ("Simulate a Dinkus Run").
//
// A deterministic, in-memory digital-twin engine for first-use onboarding.
// It never reads or writes live stores, never touches credentials or real
// payments, and never performs network calls: every identifier below is a
// `sandbox-` fixture and every amount is integer cents. A run first builds a
// dry-run plan (visible Plan Surface + human-readable Trace Panel) and stops
// at an explicit WAITING_FOR_HUMAN confirmation gate; nothing commits until
// a person approves, and one click resets the twin back to empty.

export type ScenarioId = 'storefront-triad';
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
export type AnySimulation = StorefrontSimulation;

// A live sandbox session: the empty state is `createSandboxSession()`; the
// operator starts the Storefront order workflow, sees the dry-run plan and
// trace, then approves or rejects at the gate. Reset returns to empty.
export interface SandboxSession {
  status: GateStatus;
  scenario: ScenarioId | null;
  simulation: AnySimulation | null;
}

export const SCENARIOS: Array<{ id: ScenarioId; title: string; blurb: string }> = [
  {
    id: 'storefront-triad',
    title: 'Storefront order workflow',
    blurb: 'Customer order, test payment capture, and a voided test USPS shipping label across Commerce, Payments, and Ship.',
  },
];

export function parseScenario(_value?: string | null): ScenarioId {
  return 'storefront-triad';
}

// ---------------------------------------------------------------------------
// Storefront order workflow: commerce + payments + ship.
// ---------------------------------------------------------------------------

function storefrontOrderWorkflow(): StorefrontSimulation {
  const lines = [
    { sku: 'sandbox-mug', quantity: 1, unitMinor: 1299 },
    { sku: 'sandbox-cap', quantity: 1, unitMinor: 899 },
  ];
  const subtotalMinor = lines.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
  const shippingMinor = 599;
  const orderTotalMinor = subtotalMinor + shippingMinor;
  const paymentCaptureMinor = orderTotalMinor;
  const labelCostMinor = 899;
  const labelVoidRefundMinor = 899;
  const labelNetMinor = labelCostMinor - labelVoidRefundMinor;
  const captureMatchesOrder = paymentCaptureMinor === orderTotalMinor;
  const labelVoided = labelNetMinor === 0;

  const plan: PlanStep[] = [
    { plugin: 'commerce', action: 'create_order', summary: 'Create a sandbox order for two fixtures and settle the total.' },
    { plugin: 'payments', action: 'authorize_test_capture', summary: 'Authorize and capture the same total as a test payment only.' },
    { plugin: 'ship', action: 'create_test_label', summary: 'Create a test USPS shipping label for the sandboxed shipment.' },
    { plugin: 'ship', action: 'void_test_label', summary: 'Void the test USPS label so the twin ends with nothing live to clean up.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'commerce', action: 'create_order', detail: `Order sandbox-order-1 created: 2 lines (${subtotalMinor} minor) + ${shippingMinor} minor shipping = ${orderTotalMinor} minor.` },
    { step: 2, plugin: 'payments', action: 'authorize_test_capture', detail: `Test authorization sandbox-auth-1; capture ${paymentCaptureMinor} minor equals order total ${orderTotalMinor} minor.` },
    { step: 3, plugin: 'ship', action: 'create_test_label', detail: `Test USPS label sandbox-label-1 created at ${labelCostMinor} minor.` },
    { step: 4, plugin: 'ship', action: 'void_test_label', detail: `Test USPS label sandbox-label-1 voided; refund ${labelVoidRefundMinor} minor leaves a net of ${labelNetMinor} minor.` },
    { step: 5, plugin: 'sandbox', action: 'await_confirmation', detail: 'Dry run verified; holding at WAITING_FOR_HUMAN before any simulated commit.' },
  ];
  const invariants = [
    `order total (${orderTotalMinor}) == payment capture (${paymentCaptureMinor})`,
    `voided test USPS label net (${labelNetMinor}) == 0`,
    'label status == voided',
    'no live credentials used; no real payment captured',
  ];

  return {
    scenario: 'storefront-triad',
    title: 'Storefront order workflow: order, test capture, voided test USPS label',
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
// Entry points: pure and deterministic. `simulateScenario` only ever builds a
// dry-run preview at the gate; committing requires an explicit `approve`.
// ---------------------------------------------------------------------------

export function simulateScenario(_scenario: ScenarioId = 'storefront-triad'): AnySimulation {
  return storefrontOrderWorkflow();
}

export function verifySimulation(simulation: AnySimulation): boolean {
  if (simulation.scenario !== 'storefront-triad') return false;
  const { data, trace, gate, committed } = simulation;
  if (!data.orderId.startsWith('sandbox-') || !data.labelId.startsWith('sandbox-')) return false;
  if (!Array.isArray(data.lines) || data.lines.length === 0) return false;
  for (const line of data.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) return false;
    if (!Number.isInteger(line.unitMinor) || line.unitMinor < 0) return false;
  }
  const expectedSubtotal = data.lines.reduce((sum, line) => sum + line.quantity * line.unitMinor, 0);
  if (data.subtotalMinor !== expectedSubtotal) return false;
  if (!Number.isInteger(data.shippingMinor) || data.shippingMinor < 0) return false;
  const expectedOrderTotal = data.subtotalMinor + data.shippingMinor;
  if (data.orderTotalMinor !== expectedOrderTotal) return false;
  if (data.paymentCaptureMinor !== expectedOrderTotal || !data.captureMatchesOrder) return false;
  if (!Number.isInteger(data.labelCostMinor) || data.labelCostMinor < 0) return false;
  if (!Number.isInteger(data.labelVoidRefundMinor) || data.labelVoidRefundMinor < 0) return false;
  const expectedLabelNet = data.labelCostMinor - data.labelVoidRefundMinor;
  if (data.labelNetMinor !== expectedLabelNet || data.labelNetMinor !== 0 || !data.labelVoided) return false;

  if (!Array.isArray(trace) || trace.length === 0) return false;
  for (let index = 0; index < trace.length; index += 1) {
    if (trace[index].step !== index + 1) return false;
  }
  const lastEntry = trace.at(-1);
  if (gate === WAITING_FOR_HUMAN) {
    return !committed && lastEntry?.action === 'await_confirmation';
  }
  if (gate === 'approved') {
    return committed && lastEntry?.action === 'commit_simulation';
  }
  if (gate === 'rejected') {
    return !committed && lastEntry?.action === 'reject_simulation';
  }
  return false;
}

export function approveSimulation<T extends AnySimulation>(simulation: T): T {
  if (simulation.gate !== WAITING_FOR_HUMAN) return simulation;
  const commitEntry: TraceEntry = {
    step: simulation.trace.length + 1,
    plugin: 'sandbox',
    action: 'commit_simulation',
    detail: `Human approval received; simulated ${simulation.data.orderId}, test capture (${simulation.data.paymentCaptureMinor} minor), and voided test USPS label ${simulation.data.labelId} committed in memory only.`,
  };
  return {
    ...simulation,
    gate: 'approved',
    committed: true,
    trace: [...simulation.trace, commitEntry],
  };
}

export function rejectSimulation<T extends AnySimulation>(simulation: T): T {
  if (simulation.gate !== WAITING_FOR_HUMAN) return simulation;
  const rejectEntry: TraceEntry = {
    step: simulation.trace.length + 1,
    plugin: 'sandbox',
    action: 'reject_simulation',
    detail: 'Human rejection received at gate; sandboxed twin was not committed.',
  };
  return {
    ...simulation,
    gate: 'rejected',
    committed: false,
    trace: [...simulation.trace, rejectEntry],
  };
}

export function createSandboxSession(): SandboxSession {
  return { status: 'empty', scenario: null, simulation: null };
}

export function startSandboxScenario(_session: SandboxSession, scenario: ScenarioId = 'storefront-triad'): SandboxSession {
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
