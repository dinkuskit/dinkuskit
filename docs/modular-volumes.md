# Modular volumes: positioning and authoring

The modular volumes format (#118) presents DinkusKit as a shelf of small,
independently readable books — one EmDash plugin, one business job — instead
of one suite manual. Independently readable is not single-plugin installable
for every volume: Payments and Ship require Commerce installed and connected
first. This file is the authoring contract; `src/volumes.ts` is the
data every page renders from, and `tests/volumes.test.mjs` enforces it.

## Positioning

- Umbrella: **Single-Operator Business OS** — "Enterprise business tools.
  Zero enterprise bloat. So easy a Dinkus could do it." and "One operator.
  Real business tools. Supervised agents. So easy a Dinkus could do it."
- Public routes: `/volumes` (the shelf) and `/volumes/<slug>` per plugin
  (`commerce`, `payments`, `ship`, `inventory`, `books`). These are code
  pages (`src/pages/volumes/`), not CMS entries; existing routes, docs
  articles, and contracts are unchanged.

## Availability truth (no false shipping claims)

`availability` in `src/volumes.ts` is the single source of truth:

| Volume | Status | Evidence in this repo |
| --- | --- | --- |
| Commerce | available | `docs/updates/reference/commerce.md` — Registry `dinkus-commerce`, Commerce 0.8.0 |
| Payments | available | `docs/updates/reference/payments.md` — Registry `dinkus-payments`, Payments 0.5.0 |
| Ship | available | `docs/updates/reference/ship.md` — Registry `dinkus-ship`, Ship 0.3.1, plus the hosted Ship service; sandbox/practice only (live postage unavailable, sandbox PDFs cannot mail a parcel) |
| Inventory | planned | Coming soon / after v1 (`README.md`, `docs/CHARTER.md`); no Registry install, not required for Commerce |
| Books | planned | Named as planned bookkeeping software in `src/docs/site.ts`; no Registry install |

Rules:

- A `planned` volume never says "install", "get live", or equivalent as a
  present-tense instruction. Its cheat sheet heading reads
  "3 steps when this volume ships (not available yet)" and its first step
  says what to do today instead.
- Promote a volume only when a stable Registry release is described by its
  reference article: flip `availability`, add `release` (registry name,
  version scope, reference path), and rewrite the steps in the present
  tense. The tests fail until all three agree.
- Current connection order is part of the truth: Commerce connects first
  and makes the store; Payments and Ship join it with their own Connect
  (see `docs/shared-store-connections.md`). Do not describe independent
  peer connections as implemented.
- Payment confirmation truth: verified provider lookup confirms payment; a
  webhook only wakes reconciliation. Commerce's order acknowledgement is a
  separate, following step.
- Ship 0.3.1 truth: sandbox/practice only. Live postage is unavailable,
  sandbox label PDFs charge no real postage and cannot mail a parcel, so no
  volume copy may say Ship gets a store live for mailing or that buying a
  label spends postage in this release.
- Reference articles for Commerce, Payments, and Ship are owned by their
  plugin repositories and republished at stable releases
  (`docs/documentation-authoring.md`). Volume pages summarize and link;
  they never restate version-specific screens as authority.

## The three repeatable blocks

### Chapter 0 — "Foolish Assumptions"

`src/components/FoolishAssumptions.astro`, from `FOOLISH_ASSUMPTIONS` in
`src/volumes.ts`. It renders on `/start` (through the `after-intro` slot in
`ContentPage.astro`), on `/volumes`, and on every volume overview. The
assumptions: no DevOps team required; each volume can be read independently
while Payments and Ship require Commerce installed and connected first;
supervised agents start read-only and stop at human
confirmation gates before moving money, stock, or locking periods; the
operator is the approver. Edit the one list — never copy the wording into
a page. The docs article mirror is the "Chapter 0: Foolish Assumptions"
section of `docs/updates/start-here.md`; keep its meaning in step.

### Inside cover — "60-Second Dinkus Cheat Sheet"

`src/components/CheatSheet.astro`, one per volume, always in this order:

1. Status line (available/planned, verbatim from the data).
2. What it solves on its own.
3. Exactly 3 steps under the volume's `stepsHeading` from the data: a
   "to get live" heading only when the steps actually reach live readiness;
   TEST-only setups name the TEST outcome and keep the move to live as a
   stated human-gated step after them (Commerce: "to run a TEST order";
   Payments: "to run a TEST payment"), Ship 0.3.1 reads "to practise in
   sandbox — not live mailing" because live postage is unavailable there, and
   planned volumes read "when this volume ships (not available yet)".
4. What unlocks with a second volume (name the peer; mark planned peers).
5. What stays human-gated.

### Margin callouts — `***`

`src/components/MarginCallout.astro` on code pages:

```astro
<MarginCallout kind="shortcut" title="Start with one volume">
  <p>…</p>
</MarginCallout>
```

| Kind | Marker rendered | Use |
| --- | --- | --- |
| `shortcut` | `*** DINKUS SHORTCUT` | The 80/20 default to ship immediately |
| `under-the-hood` | `*** UNDER THE HOOD` | Collapsible (`<details>`) architectural/mathematical invariants; depth never blocks the job |
| `human-gate` | `*** HUMAN GATE` | Explicit operator-approval pause before money, stock, or a locked period changes |

In CMS docs articles there is no component; write the same callout as a
blockquote whose bold lead-in carries the literal marker (stars escaped so
Portable Text keeps them literal), as in `docs/updates/start-here.md`:

```md
> **\*\*\* HUMAN GATE — TEST first, live on your word.** A TEST order proves the path…
```

Use at most one callout of each kind per chapter-sized section. A
`human-gate` callout must name who confirms and what waits; never use it
for a mere warning, and never write that an agent may cross one.

## Checks

`npm run test:docs` (which includes `tests/volumes.test.mjs`) verifies:
the five volumes and their availability against the reference articles,
cheat-sheet shape, every required block on every volume, zero broken
internal links from volume data and pages, the start page and start-here
article carrying Chapter 0, and volume routes present in the sitemap.
Run `npm run typecheck`, `npm run build`, and `npm run audit:repo` as
usual before review.
