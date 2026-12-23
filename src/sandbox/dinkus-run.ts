// Disposable zero-risk sandbox simulation ("Simulate a Dinkus Run").
//
// A deterministic, in-memory digital-twin engine for first-use onboarding.
// It never reads or writes live stores, never touches credentials or real
// payments, and never performs network calls: every identifier below is a
// `sandbox-` fixture and every amount is integer cents. A run first builds a
// dry-run plan (visible Plan Surface + human-readable Trace Panel) and stops
// at an explicit WAITING_FOR_HUMAN confirmation gate; nothing commits until
// a person approves, and one click resets the twin back to empty.

export type ScenarioId = 'storefront-triad' | 'books-reconciliation' | 'payments-payable' | 'inventory-reservation';
export type GateStatus = 'empty' | 'WAITING_FOR_HUMAN' | 'approved' | 'rejected';

export const WAITING_FOR_HUMAN: GateStatus = 'WAITING_FOR_HUMAN';
export const DEFAULT_SCENARIO: ScenarioId = 'storefront-triad';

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

export interface JournalLine {
  account: string;
  debitMinor: number;
  creditMinor: number;
  memo: string;
}

export interface BooksReconciliationResult {
  settlementId: string;
  charges: Array<{ id: string; grossMinor: number; feeMinor: number }>;
  refunds: Array<{ id: string; chargeId: string; amountMinor: number }>;
  grossMinor: number;
  feesMinor: number;
  refundsMinor: number;
  netHoldMovementMinor: number;
  payoutMinor: number;
  journal: JournalLine[];
  debitsMinor: number;
  creditsMinor: number;
  clearingBalanceMinor: number;
  balanced: boolean;
  payoutReconciled: boolean;
}

export interface PaymentsPayableResult {
  intentId: string;
  amountMinor: number;
  authorizationId: string;
  authorizedMinor: number;
  capturedMinor: number;
  releasedMinor: number;
  outstandingHoldMinor: number;
  settled: boolean;
}

export type StockMovementKind = 'reserve' | 'release' | 'fulfil' | 'adjust';

export interface StockMovement {
  kind: StockMovementKind;
  quantity: number;
  reason: string;
}

export interface StockSnapshot {
  onHand: number;
  reserved: number;
  available: number;
}

export interface InventoryReservationResult {
  sku: string;
  reservationId: string;
  startingOnHand: number;
  movements: StockMovement[];
  snapshots: StockSnapshot[];
  final: StockSnapshot;
  fulfilled: number;
  adjustmentTotal: number;
}

export interface SimulationResult<S extends ScenarioId, T> {
  scenario: S;
  title: string;
  plan: PlanStep[];
  trace: TraceEntry[];
  invariants: string[];
  gate: GateStatus;
  committed: boolean;
  data: T;
}

export type StorefrontSimulation = SimulationResult<'storefront-triad', StorefrontTriadResult>;
export type BooksSimulation = SimulationResult<'books-reconciliation', BooksReconciliationResult>;
export type PaymentsSimulation = SimulationResult<'payments-payable', PaymentsPayableResult>;
export type InventorySimulation = SimulationResult<'inventory-reservation', InventoryReservationResult>;
export type AnySimulation = StorefrontSimulation | BooksSimulation | PaymentsSimulation | InventorySimulation;

// A live sandbox session: the empty state is `createSandboxSession()`; the
// operator starts a scenario, sees the dry-run plan and trace, then approves
// or rejects at the gate. Reset returns to empty.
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
  {
    id: 'books-reconciliation',
    title: 'Books settlement reconciliation',
    blurb: 'A test processor settlement window, a supervised agent draft of the journal, and pass/fail balance and payout checks before anything posts.',
  },
  {
    id: 'payments-payable',
    title: 'Payments test intent',
    blurb: 'A sandboxed payment intent is authorized, partly captured, and the rest of the hold released, with every cent accounted for.',
  },
  {
    id: 'inventory-reservation',
    title: 'Inventory reservation cycle',
    blurb: 'Reserve, release, fulfil, and a cycle-count adjustment on a test SKU, checking that available stock never drifts from on hand minus reserved.',
  },
];

const SCENARIO_IDS: ReadonlySet<string> = new Set(SCENARIOS.map((item) => item.id));

function isScenarioId(value: string): value is ScenarioId {
  return SCENARIO_IDS.has(value);
}

// Unknown, missing, or retired `?scenario=` values fall back to the Storefront
// order workflow so a stale link still lands on a working run.
export function parseScenario(value?: string | null): ScenarioId {
  const candidate = typeof value === 'string' ? value.trim() : '';
  return isScenarioId(candidate) ? candidate : DEFAULT_SCENARIO;
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0);
const isCount = (value: number): boolean => Number.isInteger(value) && value >= 0;
const isSandboxId = (value: string): boolean => typeof value === 'string' && value.startsWith('sandbox-');

const AWAIT_CONFIRMATION = 'Dry run verified; holding at WAITING_FOR_HUMAN; nothing commits until a person approves.';

// ---------------------------------------------------------------------------
// Storefront order workflow: commerce + payments + ship.
// ---------------------------------------------------------------------------

function storefrontOrderWorkflow(): StorefrontSimulation {
  const lines = [
    { sku: 'sandbox-mug', quantity: 1, unitMinor: 1299 },
    { sku: 'sandbox-cap', quantity: 1, unitMinor: 899 },
  ];
  const subtotalMinor = lines.reduce((total, line) => total + line.quantity * line.unitMinor, 0);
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
    { step: 5, plugin: 'sandbox', action: 'await_confirmation', detail: AWAIT_CONFIRMATION },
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

function verifyStorefront(data: StorefrontTriadResult): boolean {
  if (!isSandboxId(data.orderId) || !isSandboxId(data.labelId)) return false;
  if (!Array.isArray(data.lines) || data.lines.length === 0) return false;
  for (const line of data.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) return false;
    if (!isCount(line.unitMinor)) return false;
  }
  const expectedSubtotal = data.lines.reduce((total, line) => total + line.quantity * line.unitMinor, 0);
  if (data.subtotalMinor !== expectedSubtotal) return false;
  if (!isCount(data.shippingMinor)) return false;
  const expectedOrderTotal = data.subtotalMinor + data.shippingMinor;
  if (data.orderTotalMinor !== expectedOrderTotal) return false;
  if (data.paymentCaptureMinor !== expectedOrderTotal || !data.captureMatchesOrder) return false;
  if (!isCount(data.labelCostMinor) || !isCount(data.labelVoidRefundMinor)) return false;
  const expectedLabelNet = data.labelCostMinor - data.labelVoidRefundMinor;
  return data.labelNetMinor === expectedLabelNet && data.labelNetMinor === 0 && data.labelVoided;
}

// ---------------------------------------------------------------------------
// Books: settlement window -> supervised agent draft -> pass/fail checks.
// ---------------------------------------------------------------------------

const CLEARING = 'Processor clearing';

function booksJournal(gross: number, fees: number, refunds: number, hold: number, payout: number): JournalLine[] {
  return [
    { account: CLEARING, debitMinor: gross, creditMinor: 0, memo: 'Gross test charges in the window' },
    { account: 'Sales revenue', debitMinor: 0, creditMinor: gross, memo: 'Gross test charges in the window' },
    { account: 'Processing fees', debitMinor: fees, creditMinor: 0, memo: 'Processor fees withheld' },
    { account: CLEARING, debitMinor: 0, creditMinor: fees, memo: 'Processor fees withheld' },
    { account: 'Sales refunds', debitMinor: refunds, creditMinor: 0, memo: 'Refunds paid from the window' },
    { account: CLEARING, debitMinor: 0, creditMinor: refunds, memo: 'Refunds paid from the window' },
    { account: 'Processor reserve', debitMinor: hold, creditMinor: 0, memo: 'Net hold movement into the rolling reserve' },
    { account: CLEARING, debitMinor: 0, creditMinor: hold, memo: 'Net hold movement into the rolling reserve' },
    { account: 'Bank', debitMinor: payout, creditMinor: 0, memo: 'Test payout deposited' },
    { account: CLEARING, debitMinor: 0, creditMinor: payout, memo: 'Test payout deposited' },
  ];
}

function clearingBalance(journal: JournalLine[]): number {
  return sum(journal.filter((line) => line.account === CLEARING).map((line) => line.debitMinor - line.creditMinor));
}

function booksReconciliation(): BooksSimulation {
  const charges = [
    { id: 'sandbox-charge-1', grossMinor: 4500, feeMinor: 161 },
    { id: 'sandbox-charge-2', grossMinor: 2797, feeMinor: 111 },
    { id: 'sandbox-charge-3', grossMinor: 1203, feeMinor: 65 },
  ];
  const refunds = [{ id: 'sandbox-refund-1', chargeId: 'sandbox-charge-3', amountMinor: 500 }];
  const grossMinor = sum(charges.map((charge) => charge.grossMinor));
  const feesMinor = sum(charges.map((charge) => charge.feeMinor));
  const refundsMinor = sum(refunds.map((refund) => refund.amountMinor));
  const netHoldMovementMinor = 300;
  const payoutMinor = grossMinor - feesMinor - refundsMinor - netHoldMovementMinor;
  const journal = booksJournal(grossMinor, feesMinor, refundsMinor, netHoldMovementMinor, payoutMinor);
  const debitsMinor = sum(journal.map((line) => line.debitMinor));
  const creditsMinor = sum(journal.map((line) => line.creditMinor));
  const clearingBalanceMinor = clearingBalance(journal);

  const plan: PlanStep[] = [
    { plugin: 'books', action: 'import_test_settlement', summary: 'Read one synthetic processor settlement window: charges, fees, refunds, reserve movement, and payout.' },
    { plugin: 'books', action: 'draft_categorization', summary: 'A supervised agent drafts the categorization as journal lines; nothing posts.' },
    { plugin: 'books', action: 'verify_reconciliation', summary: 'Check debits equal credits and gross - fees - refunds - net hold movement equals the payout.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'books', action: 'import_test_settlement', detail: `Settlement sandbox-settlement-1 (${charges.length} charges, ${refunds.length} refund): gross ${grossMinor}, fees ${feesMinor}, refunds ${refundsMinor}, net hold movement ${netHoldMovementMinor}, payout ${payoutMinor} minor.` },
    { step: 2, plugin: 'books', action: 'draft_categorization', detail: `Supervised agent drafted ${journal.length} journal lines across revenue, fees, refunds, reserve, and bank. Draft only; not posted.` },
    { step: 3, plugin: 'books', action: 'verify_reconciliation', detail: `PASS: debits ${debitsMinor} == credits ${creditsMinor}; ${grossMinor} - ${feesMinor} - ${refundsMinor} - ${netHoldMovementMinor} == payout ${payoutMinor}; clearing balance ${clearingBalanceMinor}.` },
    { step: 4, plugin: 'sandbox', action: 'await_confirmation', detail: AWAIT_CONFIRMATION },
  ];
  const invariants = [
    `sum(debits) (${debitsMinor}) == sum(credits) (${creditsMinor})`,
    `gross (${grossMinor}) - fees (${feesMinor}) - refunds (${refundsMinor}) - net_hold_movement (${netHoldMovementMinor}) == payout (${payoutMinor})`,
    `processor clearing balance (${clearingBalanceMinor}) == 0`,
    'agent draft only; nothing posts to the books without human confirmation',
  ];

  return {
    scenario: 'books-reconciliation',
    title: 'Books settlement reconciliation: test settlement, agent draft, balance checks',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      settlementId: 'sandbox-settlement-1',
      charges,
      refunds,
      grossMinor,
      feesMinor,
      refundsMinor,
      netHoldMovementMinor,
      payoutMinor,
      journal,
      debitsMinor,
      creditsMinor,
      clearingBalanceMinor,
      balanced: debitsMinor === creditsMinor,
      payoutReconciled: grossMinor - feesMinor - refundsMinor - netHoldMovementMinor === payoutMinor,
    },
  };
}

function verifyBooks(data: BooksReconciliationResult): boolean {
  if (!isSandboxId(data.settlementId)) return false;
  if (!Array.isArray(data.charges) || data.charges.length === 0 || !Array.isArray(data.refunds)) return false;
  const chargeIds = new Set<string>();
  for (const charge of data.charges) {
    if (!isSandboxId(charge.id) || !isCount(charge.grossMinor) || !isCount(charge.feeMinor)) return false;
    chargeIds.add(charge.id);
  }
  for (const refund of data.refunds) {
    if (!isSandboxId(refund.id) || !chargeIds.has(refund.chargeId) || !isCount(refund.amountMinor)) return false;
  }
  if (data.grossMinor !== sum(data.charges.map((charge) => charge.grossMinor))) return false;
  if (data.feesMinor !== sum(data.charges.map((charge) => charge.feeMinor))) return false;
  if (data.refundsMinor !== sum(data.refunds.map((refund) => refund.amountMinor))) return false;
  if (!Number.isInteger(data.netHoldMovementMinor)) return false;
  if (data.grossMinor - data.feesMinor - data.refundsMinor - data.netHoldMovementMinor !== data.payoutMinor) return false;
  if (!Array.isArray(data.journal) || data.journal.length === 0) return false;
  for (const line of data.journal) {
    if (!isCount(line.debitMinor) || !isCount(line.creditMinor)) return false;
  }
  const debits = sum(data.journal.map((line) => line.debitMinor));
  const credits = sum(data.journal.map((line) => line.creditMinor));
  if (debits !== credits || data.debitsMinor !== debits || data.creditsMinor !== credits) return false;
  const clearing = clearingBalance(data.journal);
  if (clearing !== 0 || data.clearingBalanceMinor !== clearing) return false;
  return data.balanced && data.payoutReconciled;
}

// ---------------------------------------------------------------------------
// Payments: test intent -> authorization hold -> partial capture -> release.
// ---------------------------------------------------------------------------

function paymentsPayable(): PaymentsSimulation {
  const amountMinor = 4200;
  const authorizedMinor = amountMinor;
  const capturedMinor = 3000;
  const releasedMinor = authorizedMinor - capturedMinor;
  const outstandingHoldMinor = authorizedMinor - capturedMinor - releasedMinor;

  const plan: PlanStep[] = [
    { plugin: 'payments', action: 'create_test_intent', summary: 'Create a sandboxed payment intent with the test processor only.' },
    { plugin: 'payments', action: 'authorize_test_hold', summary: 'Place a test authorization hold for the full intent amount.' },
    { plugin: 'payments', action: 'capture_test_partial', summary: 'Capture part of the hold, as when one item in an order ships.' },
    { plugin: 'payments', action: 'release_test_remainder', summary: 'Release the uncaptured remainder so no test hold is left open.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'payments', action: 'create_test_intent', detail: `Test intent sandbox-intent-1 created for ${amountMinor} minor.` },
    { step: 2, plugin: 'payments', action: 'authorize_test_hold', detail: `Test authorization sandbox-hold-1 holds ${authorizedMinor} minor.` },
    { step: 3, plugin: 'payments', action: 'capture_test_partial', detail: `Captured ${capturedMinor} of ${authorizedMinor} minor on the test hold.` },
    { step: 4, plugin: 'payments', action: 'release_test_remainder', detail: `Released ${releasedMinor} minor; outstanding test hold is ${outstandingHoldMinor} minor.` },
    { step: 5, plugin: 'sandbox', action: 'await_confirmation', detail: AWAIT_CONFIRMATION },
  ];
  const invariants = [
    `authorized (${authorizedMinor}) == intent amount (${amountMinor})`,
    `captured (${capturedMinor}) + released (${releasedMinor}) == authorized (${authorizedMinor})`,
    `outstanding test hold (${outstandingHoldMinor}) == 0`,
    'test processor only; no live credentials and no real card charged',
  ];

  return {
    scenario: 'payments-payable',
    title: 'Payments test intent: authorize, partial capture, release the rest',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      intentId: 'sandbox-intent-1',
      amountMinor,
      authorizationId: 'sandbox-hold-1',
      authorizedMinor,
      capturedMinor,
      releasedMinor,
      outstandingHoldMinor,
      settled: outstandingHoldMinor === 0,
    },
  };
}

function verifyPayments(data: PaymentsPayableResult): boolean {
  if (!isSandboxId(data.intentId) || !isSandboxId(data.authorizationId)) return false;
  for (const value of [data.amountMinor, data.authorizedMinor, data.capturedMinor, data.releasedMinor, data.outstandingHoldMinor]) {
    if (!isCount(value)) return false;
  }
  if (data.amountMinor === 0 || data.authorizedMinor !== data.amountMinor) return false;
  if (data.capturedMinor > data.authorizedMinor) return false;
  if (data.capturedMinor + data.releasedMinor + data.outstandingHoldMinor !== data.authorizedMinor) return false;
  return data.outstandingHoldMinor === 0 && data.settled;
}

// ---------------------------------------------------------------------------
// Inventory: reserve -> release -> fulfil -> cycle-count adjustment.
// ---------------------------------------------------------------------------

// Replays stock movements from a starting on-hand count. Returns null as soon
// as a step would make on hand, reserved, or available negative, or would
// fulfil or release more than is reserved.
export function replayStock(startingOnHand: number, movements: StockMovement[]): StockSnapshot[] | null {
  if (!isCount(startingOnHand)) return null;
  let onHand = startingOnHand;
  let reserved = 0;
  const snapshots: StockSnapshot[] = [];
  for (const movement of movements) {
    const { kind, quantity } = movement;
    if (!Number.isInteger(quantity)) return null;
    if (kind === 'adjust') {
      onHand += quantity;
    } else {
      if (quantity <= 0) return null;
      if (kind === 'reserve') {
        if (quantity > onHand - reserved) return null;
        reserved += quantity;
      } else if (kind === 'release') {
        if (quantity > reserved) return null;
        reserved -= quantity;
      } else if (kind === 'fulfil') {
        if (quantity > reserved) return null;
        reserved -= quantity;
        onHand -= quantity;
      } else {
        return null;
      }
    }
    if (onHand < 0 || reserved < 0 || onHand - reserved < 0) return null;
    snapshots.push({ onHand, reserved, available: onHand - reserved });
  }
  return snapshots;
}

function inventoryReservation(): InventorySimulation {
  const startingOnHand = 10;
  const movements: StockMovement[] = [
    { kind: 'reserve', quantity: 3, reason: 'Sandbox cart sandbox-cart-1 checks out' },
    { kind: 'release', quantity: 1, reason: 'Shopper removes one item before payment' },
    { kind: 'fulfil', quantity: 2, reason: 'Sandbox order ships the remaining two' },
    { kind: 'adjust', quantity: -1, reason: 'Cycle count finds one fewer on the shelf' },
  ];
  const snapshots = replayStock(startingOnHand, movements) ?? [];
  const final = snapshots.at(-1) ?? { onHand: startingOnHand, reserved: 0, available: startingOnHand };
  const fulfilled = sum(movements.filter((movement) => movement.kind === 'fulfil').map((movement) => movement.quantity));
  const adjustmentTotal = sum(movements.filter((movement) => movement.kind === 'adjust').map((movement) => movement.quantity));
  const describe = (index: number): string => {
    const snapshot = snapshots[index];
    return `on hand ${snapshot.onHand}, reserved ${snapshot.reserved}, available ${snapshot.available}`;
  };

  const plan: PlanStep[] = [
    { plugin: 'inventory', action: 'reserve_stock', summary: 'Reserve test stock for a sandbox cart so it cannot be sold twice.' },
    { plugin: 'inventory', action: 'release_reservation', summary: 'Release part of the reservation when the cart changes.' },
    { plugin: 'inventory', action: 'fulfil_reservation', summary: 'Fulfil the rest, moving it out of on-hand stock.' },
    { plugin: 'inventory', action: 'adjust_stock', summary: 'Record a cycle-count adjustment with its reason.' },
  ];
  const trace: TraceEntry[] = [
    { step: 1, plugin: 'inventory', action: 'reserve_stock', detail: `Reservation sandbox-reservation-1 holds ${movements[0].quantity} of sandbox-mug (start on hand ${startingOnHand}): ${describe(0)}.` },
    { step: 2, plugin: 'inventory', action: 'release_reservation', detail: `Released ${movements[1].quantity}: ${describe(1)}.` },
    { step: 3, plugin: 'inventory', action: 'fulfil_reservation', detail: `Fulfilled ${movements[2].quantity}: ${describe(2)}.` },
    { step: 4, plugin: 'inventory', action: 'adjust_stock', detail: `Adjusted ${movements[3].quantity} (cycle count): ${describe(3)}.` },
    { step: 5, plugin: 'sandbox', action: 'await_confirmation', detail: AWAIT_CONFIRMATION },
  ];
  const invariants = [
    'available == on_hand - reserved after every movement, and never below 0',
    `starting on hand (${startingOnHand}) - fulfilled (${fulfilled}) + adjustments (${adjustmentTotal}) == final on hand (${final.onHand})`,
    `reserved after the cycle (${final.reserved}) == 0`,
    'test SKU only; no live stock counts changed',
  ];

  return {
    scenario: 'inventory-reservation',
    title: 'Inventory reservation cycle: reserve, release, fulfil, adjust',
    plan,
    trace,
    invariants,
    gate: WAITING_FOR_HUMAN,
    committed: false,
    data: {
      sku: 'sandbox-mug',
      reservationId: 'sandbox-reservation-1',
      startingOnHand,
      movements,
      snapshots,
      final,
      fulfilled,
      adjustmentTotal,
    },
  };
}

function verifyInventory(data: InventoryReservationResult): boolean {
  if (!isSandboxId(data.sku) || !isSandboxId(data.reservationId)) return false;
  if (!Array.isArray(data.movements) || data.movements.length === 0) return false;
  const replayed = replayStock(data.startingOnHand, data.movements);
  if (!replayed || !Array.isArray(data.snapshots) || replayed.length !== data.snapshots.length) return false;
  for (let index = 0; index < replayed.length; index += 1) {
    const expected = replayed[index];
    const stored = data.snapshots[index];
    if (stored.onHand !== expected.onHand || stored.reserved !== expected.reserved || stored.available !== expected.available) return false;
  }
  const last = replayed.at(-1);
  if (!last || data.final.onHand !== last.onHand || data.final.reserved !== last.reserved || data.final.available !== last.available) return false;
  const fulfilled = sum(data.movements.filter((movement) => movement.kind === 'fulfil').map((movement) => movement.quantity));
  const adjustments = sum(data.movements.filter((movement) => movement.kind === 'adjust').map((movement) => movement.quantity));
  if (data.fulfilled !== fulfilled || data.adjustmentTotal !== adjustments) return false;
  if (data.startingOnHand - fulfilled + adjustments !== last.onHand) return false;
  return last.reserved === 0;
}

// ---------------------------------------------------------------------------
// Entry points: pure and deterministic. `simulateScenario` only ever builds a
// dry-run preview at the gate; committing requires an explicit `approve`.
// ---------------------------------------------------------------------------

export function simulateScenario(scenario: ScenarioId = DEFAULT_SCENARIO): AnySimulation {
  switch (scenario) {
    case 'books-reconciliation':
      return booksReconciliation();
    case 'payments-payable':
      return paymentsPayable();
    case 'inventory-reservation':
      return inventoryReservation();
    default:
      return storefrontOrderWorkflow();
  }
}

function verifyData(simulation: AnySimulation): boolean {
  switch (simulation.scenario) {
    case 'storefront-triad':
      return verifyStorefront(simulation.data);
    case 'books-reconciliation':
      return verifyBooks(simulation.data);
    case 'payments-payable':
      return verifyPayments(simulation.data);
    case 'inventory-reservation':
      return verifyInventory(simulation.data);
    default:
      return false;
  }
}

export function verifySimulation(simulation: AnySimulation): boolean {
  if (!isScenarioId(simulation.scenario)) return false;
  if (!Array.isArray(simulation.plan) || simulation.plan.length === 0) return false;
  if (!verifyData(simulation)) return false;

  const { trace, gate, committed } = simulation;
  if (!Array.isArray(trace) || trace.length === 0) return false;
  for (let index = 0; index < trace.length; index += 1) {
    if (trace[index].step !== index + 1) return false;
  }
  const lastEntry = trace.at(-1);
  if (gate === WAITING_FOR_HUMAN) {
    return !committed && lastEntry?.action === 'await_confirmation';
  }
  if (gate === 'approved') {
    return committed && lastEntry?.action === 'commit_simulation' && trace.at(-2)?.action === 'await_confirmation';
  }
  if (gate === 'rejected') {
    return !committed && lastEntry?.action === 'reject_simulation' && trace.at(-2)?.action === 'await_confirmation';
  }
  return false;
}

function commitDetail(simulation: AnySimulation): string {
  switch (simulation.scenario) {
    case 'books-reconciliation':
      return `Human approval received; drafted journal for ${simulation.data.settlementId} (${simulation.data.journal.length} lines, payout ${simulation.data.payoutMinor} minor) posted to the sandbox books in memory only.`;
    case 'payments-payable':
      return `Human approval received; test intent ${simulation.data.intentId} (captured ${simulation.data.capturedMinor} minor, released ${simulation.data.releasedMinor} minor) committed in memory only.`;
    case 'inventory-reservation':
      return `Human approval received; reservation ${simulation.data.reservationId} cycle for ${simulation.data.sku} (final on hand ${simulation.data.final.onHand}) committed in memory only.`;
    default:
      return `Human approval received; simulated ${simulation.data.orderId}, test capture (${simulation.data.paymentCaptureMinor} minor), and voided test USPS label ${simulation.data.labelId} committed in memory only.`;
  }
}

export function approveSimulation<T extends AnySimulation>(simulation: T): T {
  if (simulation.gate !== WAITING_FOR_HUMAN) return simulation;
  const commitEntry: TraceEntry = {
    step: simulation.trace.length + 1,
    plugin: 'sandbox',
    action: 'commit_simulation',
    detail: commitDetail(simulation),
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

export function startSandboxScenario(_session: SandboxSession, scenario: ScenarioId = DEFAULT_SCENARIO): SandboxSession {
  const simulation = simulateScenario(scenario);
  return { status: WAITING_FOR_HUMAN, scenario: simulation.scenario, simulation };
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
