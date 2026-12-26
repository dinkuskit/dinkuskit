# Ship connects a new store, and existing Ship keys gain ship:orders

Decision: `ship-registers-store-20261222`, locked on the owner's approval, 22 Dec 2026.
The owner explicitly accepted that Ship keys already issued gain `ship:orders` as soon
as this deploys, with no reconnect.

Source under test: `src/` at `ef0d1a7817ed4b3ac01221bb497167ee8853452a`, built with
`npm run build`. The earlier build is `44543e599e131dac248ae33c9dcd0fa4eaf2f4ef`, the commit
this change started from. The proof commits change no `src/` file.

## How it runs

`tests/helpers/production-entry.mjs` starts the built `dist/server/entry.mjs` itself in the
local Workers runtime. There is no test entry in front of it and no injected transport:

- Requests go to the site's own routes over a local HTTP socket, with a local D1.
- Sign-up and sign-in use the page's form and the link in the email the Worker sent.
- The store check is the Worker's own `fetch` to the plugin's `store-proof` address.

Synthetic: the stores' and Payments' answers, the mailbox, every name and address, and
all keys (made at random in each run). Three states are set in D1 directly: an approval
that ran out, an operator's cut-off and restore, and, for the refused Finish setup below,
a Disconnect that must land between two writes of one request.

## Authority, at the write and at the pass

`tests/ship-first-production.test.mjs`, part of `npm run test:shared-store`. Its own output:

```
Ship registers a new store and trades its own key; another business gets no store and no key
  other business approves the owner's link -> refused; storesWritten=0 keysWritten=0 grantsWritten=0 storeChecks=0
  owner approves Ship with no Commerce -> storesWritten=1 keysWritten=1 (ship) grantsWritten=1 (ship)
  other business, mid store check -> origin_id_conflict; its storesWritten=0 keysWritten=0
  other business on the registered store -> ownership_conflict; storesWritten=0 keysWritten=0 grantsWritten=0
  Ship key -> ship:admin aud=dinkus-ship -> 200, signature and claims verified
  Ship key -> ship:orders aud=dinkus-ship -> 200, signature and claims verified
  Ship key -> store:connection aud=dinkuskit -> 200, signature and claims verified
  Ship key -> payments:checkout, coupons:checkout, commerce:settings -> 403 scope_not_allowed passesIssued=0
  Ship key -> ship:orders aud=dinkus-ship-sandbox -> 403 scope_not_allowed passesIssued=0

a stale, replaced, cut-off or disconnected Ship connection gets no key and no pass
  stale approval -> 400 expired_token; storesWritten=0 keysWritten=0 grantsWritten=0
  replaced approval -> 400 access_denied; storesWritten=0 keysWritten=0 grantsWritten=0
  replaced key -> ship:admin, ship:orders, store:connection -> 401 invalid_store_key passesIssued=0
  cut-off approval -> 400 access_denied, new Approve -> grant_revoked; storesWritten=0 keysWritten=0 grantsWritten=0
  cut-off key -> ship:admin, ship:orders -> 403 service_cut_off passesIssued=0
  Disconnect during Approve -> refused; storesWritten=0 keysWritten=0 grantsWritten=0
  disconnected key -> ship:admin, ship:orders, store:connection -> 401 invalid_store_key passesIssued=0
  Disconnect before pickup -> 400 access_denied; storesWritten=0 keysWritten=0 grantsWritten=0
```

The written counts compare the store, key and grant rows in D1 before and after each
attempt. `passesIssued` counts answers that carried a pass. A cut-off key can still trade
for `store:connection`, which only names what is connected and needs no grant; that is
unchanged.

## Finish setup refused after its own approval

Payments joins with Finish setup, and the owner disconnects Commerce after that attempt's
approval commits and before its pickup. Both are inside one request, so a trigger in the
local D1 writes the Disconnect's rows as the approval commits. The Worker is unmodified:
its own pickup write refuses, and its own cleanup runs.

```
Finish setup refused after its own approval returns nothing, cannot be picked up later, and takes back only the grant it made
  Finish setup, Commerce disconnected after its approval -> 409 connect_commerce_first; keysReturned=0 passesIssued=0 keysWritten=0
  no Payments grant before; paymentsGrants: 1 at approval -> 0 after the refusal
  Commerce reconnected, refused attempt picked up -> 400 access_denied, finished again -> 400 not_pending; storesWritten=0 keysWritten=0 grantsWritten=0
  same refusal over a grant the owner already gave -> 409 connect_commerce_first; paymentsGrants: 1 before -> 1 after
  Commerce reconnected, refused attempt picked up -> 400 access_denied, finished again -> 400 not_pending; storesWritten=0 keysWritten=0 grantsWritten=0
  fresh Finish setup with Commerce connected -> 200, its key trades for payments:checkout
```

With the cleanup switched off in the built output, this test fails.

## Upgrade

The same test file loads a store's rows as they were before the change (schema 16, which
is still current) and checks that every row survives, the existing Ship key trades for
`ship:orders` with no reconnect, checkout settings read back the same, and a Ship key
disconnected before the change stays refused.

`upgrade-from-base.mjs` does it with rows the earlier Worker wrote itself. The earlier
commit was unpacked with `git archive`, built, and connected two stores through its own
routes; this build then opened the same D1:

```
before  Ship connects a new store        -> 409 connect_commerce_first
before  Ship key, ship:admin             -> 200 pass issued
before  Ship key, ship:orders            -> 403 scope_not_allowed
before  Commerce key, ship:orders        -> 200 pass issued
before  disconnected Ship key, ship:orders -> 401 invalid_store_key
before  rows schema_migrations=16 organization=1 membership=1 store_identity=2 store_connection=5 service_grant=3 commerce_settings=1 plugin_disconnect=1 plugin_key=4
after   Ship key, ship:admin             -> 200 pass issued
after   Ship key, ship:orders            -> 200 pass issued
after   Commerce key, ship:orders        -> 200 pass issued
after   disconnected Ship key, ship:orders -> 401 invalid_store_key
after   rows schema_migrations=16 organization=1 membership=1 store_identity=2 store_connection=5 service_grant=3 commerce_settings=1 plugin_disconnect=1 plugin_key=4
after   every row identical, no new connection, no new key
```

"Identical" covers every column of those tables except a key's use counters (last used,
and trades this minute), which each trade moves.

## Limits

Local only. Nothing here ran against the deployed Worker, the live D1, a real store, or
hosted Ship, and no released Ship plugin uses this yet.
