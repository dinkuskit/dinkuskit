/**
 * Modular volumes: one independently readable overview per plugin (issue #118).
 *
 * Availability here is the single source of truth for every volume page,
 * cheat sheet, and test. A volume is `available` only when this repository
 * already describes a stable EmDash Registry release for it in
 * `docs/updates/reference/`; anything else stays `planned` and its pages
 * must not tell a reader to install it today. Keep this file in step with
 * those reference articles and `src/docs/site.ts`.
 */

export const UMBRELLA_POSITIONING = {
  eyebrow: 'Single-Operator Business OS',
  headline: 'Enterprise business tools. Zero enterprise bloat. So easy a Dinkus could do it.',
  subhead: 'One operator. Real business tools. Supervised agents. So easy a Dinkus could do it.',
} as const;

/** Chapter 0: the assumptions every volume is written under. */
export const FOOLISH_ASSUMPTIONS: readonly string[] = [
  'You have no DevOps team, and you do not need one: each volume runs on your own EmDash site and is managed from its admin.',
  'You can read each volume independently and add volumes only as the business needs them — nothing forces the whole set on you. Installing is not single-plugin for every volume, though: Commerce installs and connects first, and Payments and Ship each require Commerce installed and connected first, because Commerce Connect makes the store they join.',
  'Supervised agents start read-only. An agent you choose can look and draft, but it stops at a human confirmation gate before anything moves money, stock, or locks a period.',
  'You are the operator and the approver. When a step spends money, changes stock, or closes books, the book stops and waits for you.',
];

export type MarginCalloutKind = 'shortcut' | 'under-the-hood' | 'human-gate';

export const MARGIN_CALLOUTS: Readonly<Record<MarginCalloutKind, { label: string; marker: string; purpose: string }>> = {
  shortcut: {
    label: 'Dinkus Shortcut',
    marker: '*** DINKUS SHORTCUT',
    purpose: 'The 80/20 default: do this and ship today; refine later only if the business needs it.',
  },
  'under-the-hood': {
    label: 'Under the Hood',
    marker: '*** UNDER THE HOOD',
    purpose: 'Optional depth: the architectural or mathematical invariant underneath, collapsed so it never blocks the job.',
  },
  'human-gate': {
    label: 'Human Gate',
    marker: '*** HUMAN GATE',
    purpose: 'Stop here. A named operator confirms before money, stock, or a locked period changes; agents never cross this alone.',
  },
};

export type VolumeAvailability = 'available' | 'planned';

export interface VolumeCallout {
  kind: MarginCalloutKind;
  title: string;
  body: string;
}

export interface Volume {
  slug: string;
  name: string;
  /** Package-style name used by the series, e.g. `@dinkuskit/commerce`. */
  packageName: string;
  availability: VolumeAvailability;
  /** Plain status line shown on cards; planned volumes never claim an install. */
  statusLine: string;
  /** Verified stable Registry release, only for available volumes. */
  release?: { registryName: string; versionScope: string; referencePath: string };
  solves: string;
  /** Cheat-sheet heading for the 3 steps. A volume promises "get live" only when its steps actually reach live readiness: TEST-only setups name the TEST outcome, and live activation stays a stated human-gated step that follows after the steps. */
  stepsHeading: string;
  steps: readonly [string, string, string];
  unlocks: readonly string[];
  humanGated: readonly string[];
  callouts: readonly VolumeCallout[];
}

export const VOLUMES: readonly Volume[] = [
  {
    slug: 'commerce',
    name: 'Commerce',
    packageName: '@dinkuskit/commerce',
    availability: 'available',
    statusLine: 'Available now on the EmDash Registry as dinkus-commerce (Commerce 0.8.0).',
    release: { registryName: 'dinkus-commerce', versionScope: 'Commerce 0.8.0', referencePath: '/docs/reference/commerce' },
    solves:
      'Selling from your own EmDash site without renting a storefront: products and authoritative prices, cart and checkout orchestration, receipts, orders, and shopper accounts, managed on your own product pages.',
    stepsHeading: '3 steps to run a TEST order',
    steps: [
      'Install DinkusKit Commerce from the EmDash Registry, then press Connect in Commerce settings and approve at DinkusKit.com — Commerce connects first and makes the store.',
      'Add a product on its own page, set its Regular price in the Dinkus Commerce panel, and publish the page.',
      'Place one TEST order and confirm the matching entry in Commerce Orders before you sell live.',
    ],
    unlocks: [
      'With Payments: card checkout with a processor-confirmed result instead of a checkout that stops at intent.',
      'With Ship: paid orders flow to Ship without re-typing the order — in Ship 0.3.1 that means sandbox/practice labels only, because live postage is unavailable and sandbox label PDFs cannot mail a parcel.',
      'With Inventory (planned): managed products read physical stock from the stock ledger.',
    ],
    humanGated: [
      'Switching checkout from TEST to live mode.',
      'Publishing a product page, which puts its product on sale.',
      'Any agent action beyond looking: agents stop before an order, price, or checkout setting changes.',
    ],
    callouts: [
      {
        kind: 'shortcut',
        title: 'One product, one page, one price',
        body: 'Skip variants on day one. One page, one Regular price, publish, and prove a TEST order end to end; options and gallery polish can wait for real demand.',
      },
      {
        kind: 'under-the-hood',
        title: 'Commerce owns the amount',
        body: 'Commerce owns product identity and the amount a customer pays. A browser-supplied price is never the authority, and a paid order keeps the name and price snapshot it was bought under.',
      },
      {
        kind: 'human-gate',
        title: 'TEST first, live on your word',
        body: 'A TEST order proves the path, not live readiness. A person chooses live mode in checkout settings; nothing — and no agent — flips a store live by itself.',
      },
    ],
  },
  {
    slug: 'payments',
    name: 'Payments',
    packageName: '@dinkuskit/payments',
    availability: 'available',
    statusLine: 'Available now on the EmDash Registry as dinkus-payments (Payments 0.5.0).',
    release: { registryName: 'dinkus-payments', versionScope: 'Payments 0.5.0', referencePath: '/docs/reference/payments' },
    solves:
      'Taking card payments in your own processor account (with Commerce installed and connected first): the processor connection, connection status, and provider-lookup-confirmed payment results that Commerce can trust instead of a browser redirect — a webhook only wakes reconciliation.',
    stepsHeading: '3 steps to run a TEST payment',
    steps: [
      'Connect Commerce first — its Connect makes the store at DinkusKit.com that Payments joins.',
      'Install DinkusKit Payments from the Registry, press Connect in Payment settings, and approve at DinkusKit.com. Nothing is pasted.',
      'Finish the processor setup the Connect step starts (for Stripe, choose the business country once — it cannot change later), then prove a provider-confirmed TEST payment.',
    ],
    unlocks: [
      'With Commerce: a checkout can finish as a paid order, with payment status and the saved order as separate evidence.',
      'With Books (planned): confirmed payment results become bookkeeping entries a person reviews before a period locks.',
    ],
    humanGated: [
      'Approving the DinkusKit connection for the store.',
      'Completing processor onboarding in your own account and enabling live payments.',
      'Anything that moves money: an agent may report a payment status, never create or alter a charge.',
    ],
    callouts: [
      {
        kind: 'shortcut',
        title: 'One processor per store',
        body: 'Pick the one processor your store uses and finish its setup. A shopper never selects a processor at checkout, and an unknown provider never falls back to another one.',
      },
      {
        kind: 'under-the-hood',
        title: 'Amounts are integer minor units',
        body: 'Payment amounts travel as USD integer minor units with no currency conversion. Verified provider lookup — never the return URL — is the authority that confirms a payment happened; a webhook only wakes reconciliation and is not a substitute for provider lookup. Commerce then separately persists the paid order and acknowledges that checkout\u2019s payment notice.',
      },
      {
        kind: 'human-gate',
        title: 'Money moves only on your approval',
        body: 'Connection approval, processor onboarding, and the move from TEST to live are operator decisions. Supervised agents stop at this gate every time.',
      },
    ],
  },
  {
    slug: 'ship',
    name: 'Ship',
    packageName: '@dinkuskit/ship',
    availability: 'available',
    statusLine: 'Available now on the EmDash Registry as dinkus-ship (Ship 0.3.1), working with the hosted Ship service — sandbox/practice labels only: live postage is unavailable in Ship 0.3.1, and sandbox label PDFs cannot mail a parcel.',
    release: { registryName: 'dinkus-ship', versionScope: 'Ship 0.3.1', referencePath: '/docs/reference/ship' },
    solves:
      'Practising the shipping workflow for Commerce orders (with Commerce installed and connected first): sandbox USPS prices, creating and printing sandbox/practice labels, and cancelling them — from the store admin or the hosted Ship pages. This is sandbox/practice only, not live mailing: live postage is unavailable in Ship 0.3.1, sandbox label PDFs charge no real postage, and they cannot be used to mail a parcel.',
    stepsHeading: '3 steps to practise in sandbox — not live mailing',
    steps: [
      'Connect Commerce first, then install DinkusKit Ship from the Registry and press Connect under Dinkus Ship; the owner approves at DinkusKit.com.',
      'Open Shipments, find a paid TEST order, and check its sandbox USPS price — practice pricing only, because live postage is unavailable in Ship 0.3.1.',
      'Create and print one sandbox/practice label and confirm its sandbox tracking number is recorded. Treat the PDF as practice/testing only: it is not postage and cannot mail a parcel. Ship is outside the first-test-order journey — prove checkout first.',
    ],
    unlocks: [
      'With Commerce: sandbox/practice labels are created against the real paid order, its addresses, and its weights — for practice/testing only, never as live postage for mailing.',
      'With Inventory (planned): a fulfilled order can draw down the stock ledger a person has authorized, once live fulfilment exists.',
    ],
    humanGated: [
      'Creating a sandbox/practice label: an operator presses it, even though Ship 0.3.1 charges no real postage and the label cannot mail a parcel.',
      'Cancelling a sandbox/practice label that has been created.',
      'Approving the DinkusKit connection; agents can list shipments but never create a label.',
    ],
    callouts: [
      {
        kind: 'shortcut',
        title: 'Prove the order, then practise the label',
        body: 'A sandbox label cannot prove a checkout was paid, and it cannot mail anything. Finish the TEST order path first; use Ship 0.3.1 to practise the label workflow in sandbox until live postage exists.',
      },
      {
        kind: 'under-the-hood',
        title: 'The plugin keeps no label data',
        body: 'Every click reads from, or creates a sandbox/practice label through, the hosted Ship service, so the admin page and the hosted pages always agree on what was created. The service runs on a postage sandbox: no real postage is charged.',
      },
      {
        kind: 'human-gate',
        title: 'Sandbox only — not live postage',
        body: 'Live postage and live mailing are unavailable in Ship 0.3.1, so pressing Buy label does not spend real postage and the sandbox PDF must never be used to mail a parcel. An operator still presses it; a supervised agent stops at showing the sandbox price.',
      },
    ],
  },
  {
    slug: 'inventory',
    name: 'Inventory',
    packageName: '@dinkuskit/inventory',
    availability: 'planned',
    statusLine: 'Planned — coming soon, after v1. There is no Registry install yet, and Commerce does not need it.',
    solves:
      'Knowing what you physically have: a stock ledger that owns physical stock for managed products, so the shop never sells what the shelf does not hold.',
    stepsHeading: '3 steps when this volume ships (not available yet)',
    steps: [
      'Today: sell with Commerce stock status. Inventory is not a prerequisite and there is nothing to install yet.',
      'When this volume ships: install only Inventory, connect it to your store, and count what is on the shelf.',
      'When this volume ships: mark the products it should manage and prove one order against counted stock before trusting it live.',
    ],
    unlocks: [
      'With Commerce: managed products read availability from the stock ledger instead of a manual status.',
      'With Ship: a fulfilled order and the stock it consumed stop being two separate stories.',
    ],
    humanGated: [
      'Adjusting counted stock: a person confirms every change to what the ledger says is on hand.',
      'Letting an agent touch stock at all — agents start read-only and stop before a stock change.',
    ],
    callouts: [
      {
        kind: 'shortcut',
        title: 'Do not wait for this volume',
        body: 'If you can count your products on your fingers, Commerce stock status is enough today. This volume earns its place when manual status starts lying to you.',
      },
      {
        kind: 'under-the-hood',
        title: 'One owner of stock truth',
        body: 'The design keeps one ledger as the authority for physical stock, separate from prices and orders, so two tools never disagree about the shelf.',
      },
      {
        kind: 'human-gate',
        title: 'Stock changes are confirmed',
        body: 'Moving stock is a gated act in this series: a supervised agent may report a count, and a person confirms before the ledger changes.',
      },
    ],
  },
  {
    slug: 'books',
    name: 'Books',
    packageName: '@dinkuskit/books',
    availability: 'planned',
    statusLine: 'Planned — a standalone bookkeeping volume in the series. There is no Registry install yet.',
    solves:
      'Small-business bookkeeping for a single operator: turning the orders and payments your other volumes already recorded into books you can review, instead of a year-end shoebox.',
    stepsHeading: '3 steps when this volume ships (not available yet)',
    steps: [
      'Today: keep selling with the available volumes. There is nothing to install for Books yet.',
      'When this volume ships: install only Books and point it at the records your store already keeps.',
      'When this volume ships: review one period with the agent read-only, then lock it yourself when it is right.',
    ],
    unlocks: [
      'With Commerce and Payments: sales and confirmed payments arrive as records instead of re-typed numbers.',
      'With Ship: label records show up beside the orders they were created for (sandbox/practice records in Ship 0.3.1, because live postage is unavailable).',
    ],
    humanGated: [
      'Locking a period: only the operator closes books, after review.',
      'Any agent help stays read-only drafting until a person approves an entry or a lock.',
    ],
    callouts: [
      {
        kind: 'shortcut',
        title: 'Your store is already keeping the receipts',
        body: 'Orders, payment results, and label records are the raw material. The planned volume organizes records you already have; it does not ask you to start bookkeeping twice.',
      },
      {
        kind: 'under-the-hood',
        title: 'A locked period stays locked',
        body: 'The invariant this volume is designed around: once a person locks a period, later corrections are new entries, never quiet edits to closed history.',
      },
      {
        kind: 'human-gate',
        title: 'Locking is the operator\u2019s signature',
        body: 'An agent can reconcile and draft. Locking a period is the human gate that ends the chapter, and no agent crosses it alone.',
      },
    ],
  },
];

export const volumePath = (volume: Pick<Volume, 'slug'>) => `/volumes/${volume.slug}`;

/** Every public volume route, index first; the sitemap and tests share this list. */
export const VOLUME_PATHS: readonly string[] = ['/volumes', ...VOLUMES.map(volumePath)];

export const getVolume = (slug: string) => VOLUMES.find(volume => volume.slug === slug);
