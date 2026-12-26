# Building Third-Party & Standalone Adapters (`BYO Plugins`)

> **Design rule:** Every DinkusKit capability stays open to independent stores and third-party adapters (for example, Katana Inventory, custom fulfillment/loyalty/digital unlock, or external UCP agents). DinkusKit plugins are peers with zero mandatory Dinkus-only lock-in.

This guide describes the integration seams that exist today across [`dinkuskit/courier`](https://github.com/dinkuskit/courier), [`dinkuskit/commerce`](https://github.com/dinkuskit/commerce), [`dinkuskit/payments`](https://github.com/dinkuskit/payments), and this repository's [plugin communication](./plugin-communication.md) and [shared store connections](./shared-store-connections.md) contracts. Open roadmap items not yet shipped on `main` are called out separately in [Section 4](#4-open-gaps-being-closed-next-explicit-roadmap).

---

## 1. Pick the Right Integration Seam

Because EmDash runs Registry plugins in isolated sandboxes (`128 KiB` per-file backend bundle cap, no plugin-to-plugin direct calls), integrations cross through **three open seams**:

| Seam | Latency & Direction | Who Owns It | Use It For |
| --- | --- | --- | --- |
| **1. Courier (`courier/outbox` & `courier/inbox`)** | ~1–2 min async Cron (store-mediated; once-a-minute Cron plus sender settle window, e.g. `60 s` in Commerce) | [`@dinkuskit/courier`](https://github.com/dinkuskit/courier) | Post-event fanout that tolerates ~1–2 min delay: `order.paid` -> Katana stock deduction / ERP sync, `order.shipped` -> Reviews / store emails, `cart.left` -> cart reminders. |
| **2. Checkout Add-Ons Door (`checkout/addons/start`)** | Inline synchronous (store -> Commerce) | [`dinkuskit/commerce`](https://github.com/dinkuskit/commerce) | Anything altering totals, discounts, shipping waiver, or tax *while the shopper/agent waits at checkout* using the `AddonAnswer` contract. |
| **3. Provider Ports & Inline Store Glue** | Inline synchronous (store -> provider/plugin) | Adapter / Store Worker | Real-time pre-checkout inventory checks, hard stock holds, instant digital unlock after payment, UCP agent checkout orchestration, or standalone `dinkus-payments` orchestration. |

> **Golden boundary:** Cart `attributes` (up to `10` keys, keys `1–40` chars of `a-z`, `0-9`, `_`, `.`, `-` never starting with `dinkus_` or `_`, values `<= 255` chars, `<= 1,000 B` JSON) and `order.paid` belong strictly to **Commerce** (or the store's order system), never **Payments**. Instant unlock / gating reads the committed paid order inline through the store's server runtime (`withEmDashRuntime` from `emdash/middleware`), never from `dinkus-payments`.

---

## 2. Example: Wiring Katana Inventory Alongside Commerce + Payments

Goal: Run **DinkusKit Commerce** + **DinkusKit Payments** + a merchant **Katana Inventory plugin** where Katana stays authoritative for physical stock:

1. **Expose a `courier/inbox` door in your Katana plugin** (`inboxDoor` / `outboxDoor` from `@dinkuskit/courier/doors`):
   - Subscribe in `wants` to `{ from: "dinkus-commerce", topic: "order.paid" }` (default batch limit `50`, max `100`, max `8 KiB` / `8,192 B` per item). For Registry installs whose runtime IDs are opaque `r_*` hashes, Courier resolves `dinkus-commerce` from active `_plugin_state.registry_slug` rows (failing closed on `SENDER_AMBIGUOUS`, or pinned explicitly via `options.senders`).
   - Deduct inventory in Katana inside `deliver()`, **keyed idempotently on `item.id`** (`<orderId>:paid`) and applied strictly as **deltas** (`-qty` sold, never blind shelf overwrites), because Courier guarantees **at-least-once** delivery and replays safely across retries. Note that Commerce's current `order.paid` payload carries `lines: [{ name, options, quantity, unitPrice }]`, `addons`, and frozen cart `attributes`, so map sold lines to Katana SKUs through your mapping or frozen cart `attributes`.
   - Compute sellable stock as **`external_shelf - pending_unsynced_outbox`** whenever reconciling upstream Katana counts back into Commerce so queued orders during a temporary sync outage are never overwritten back up.
   - Respect external API limits (Katana `429`/`5xx`): fail cleanly rather than swallowing or skipping orders. Today Courier leaves the receiver's bookmark unchanged on a failed delivery and retries that topic in order on the next cron run; planned Courier hardening adds paused-lane exponential backoff (`1m -> 2m -> 5m -> 15m -> 60m`) so a failing lane backs off without spending shared run budget (see [Section 4](#4-open-gaps-being-closed-next-explicit-roadmap)).
2. **Need inline pre-checkout availability checks too?** Implement `InventoryAvailabilityProviderPort.readSkuStock` (and `CheckoutInventoryPort.reserve` / `release` if hard-holding stock) returning exact SKU quantities from Katana through your store's server glue — do not mirror a second ledger inside Commerce.
3. **Using a non-Dinkus checkout with `dinkus-payments` alone?** Payments tracks processor payment outcomes only; wire your own store checkout handler to verify payment results inline and record your external order ref. Payments releases after `0.6.1` take the store's own provider keys and use no hosted Store Connect (see [Run your own store](./self-hosting.md)). For `0.6.1` and earlier, hosted Store Connect registration enforces `connect_commerce_first` (see [shared-store-connections.md](./shared-store-connections.md) and [Section 4](#4-open-gaps-being-closed-next-explicit-roadmap) for the planned independent peer connection path).

---

## 3. Contract Quick Reference

### Courier (`@dinkuskit/courier/doors`)
Source contract: [`dinkuskit/courier` `docs/doors.md`](https://github.com/dinkuskit/courier/blob/main/docs/doors.md).

- `courier/outbox` and `courier/inbox` must be **private POST** routes (`public: false`, `permission: "plugins:manage"`, `methods: ["POST"]`); doors reject any caller carrying `route.user` (`COURIER_ONLY`, status `403`).
- Every delivered item guarantees `{ id, at, data }` where `(from, topic, id)` is stable and replay-safe (`idLength <= 200`, `itemBytes <= 8192`).
- Default run ceilings (`DEFAULT_LIMITS`): `itemsPerHandoff: 50`, `maxItemsPerHandoff: 100`, `handoffsPerRun: 20`, `wantsPerReceiver: 20`, `nameLength: 100`, `bookmarkLength: 500`, `itemBytes: 8192`.
- Receivers persist their own `after` bookmark in KV (`courier:after:<encoded-from>:<encoded-topic>`) via `ctx.kv.compareAndSet`. Do **not** depend on alphabetical execution order or a guaranteed `< 60 s` SLA on the cron path (Commerce also holds outbox items for a `60 s` settle window before returning them).
- Commerce's `courier/outbox` currently emits `order.paid` (`<orderId>:paid`), `order.shipped` (`<orderId>:shipped`), and `cart.left` (`<cartId>:left`).

### Add-Ons Door (`POST checkout/addons/start`)
Source contract: [`dinkuskit/commerce` `docs/implementation/addons-door.md`](https://github.com/dinkuskit/commerce/blob/main/docs/implementation/addons-door.md).

- Private store-only route (`permission: "plugins:manage"`, refuses any signed-in caller with `STORE_ONLY`).
- Accepts `1–4` `AddonAnswer` entries with distinct `from`: `{ from, ref?, codes?, ship?: "free", to?, shipRate?, lines: [{ item, price, qty, off, rate? }] }` (where `to`, `shipRate`, and `lines[].rate` are used by tax answers).
- Commerce independently validates line items and prices (`CONTENTION` on mismatch) and computes all final totals itself.

---

## 4. Open Gaps Being Closed Next (Explicit Roadmap)

The four follow-up items below are **planned / in progress and not yet shipped on `main`**. They close the remaining coupling so third-party BYO adapters are fully frictionless:

1. **Courier runtime hardening (`dinkuskit/courier`):** Fix `deliver()`-before-CAS ordering and the `moved: false` paging loop, add paused-lane exponential backoff (`1m -> 2m -> 5m -> 15m -> 60m`), round-robin fairness, and D1 query batching/throttling (`<= 50` D1 limit), quarantine poison batches, replace raw `!route.user` trust with attested internal dispatch, and support capability/topic matching (`from: "*"`) alongside hardcoded plugin IDs.
2. **Neutralize stock/provider docs (`dinkuskit/commerce`):** Decouple `docs/implementation/managed-storefront-availability.md` and `InventoryAvailabilityProviderPort` naming/framing from `DinkusKit Inventory` so third-party inventory plugins (Katana, ERP) are peers.
3. **Standalone Store Connect (`dinkuskit/dinkuskit`):** Commerce or Ship can register a store today; ship the planned independent peer connection path for Payments, which still answers `connect_commerce_first`, in [shared-store-connections.md](./shared-store-connections.md).
4. **Neutral `payments` events + refund/dispute topics (`dinkuskit/payments` + `dinkuskit/commerce`):** Emit standalone `payment.captured` / `payment.refunded` / `payment.disputed` events and `order.refunded` so standalone Payments users and digital-unlock consumers handle both initial unlock and revocation cleanly.
