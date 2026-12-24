# Legacy: running your own pass service

> **Do not start a new store with this page.** Use [Run your own store](self-hosting.md) instead. A store set up that way takes payments with its own Stripe or Authorize.net keys. It needs no pass service, no Payments Worker and no separate Commerce listing.

This page is kept because `pass-service/` and its tests are still in this repository. It records an earlier design for a merchant running DinkusKit's Connect, store keys, five-minute passes, public key set and checkout settings on their own Cloudflare account.

**The runbook cannot be finished with released plugins.** It depends on a second Registry listing, **Commerce (self-hosted)** (`dinkus-commerce-self-hosted`), which was never released. Commerce now has [one listing for every store](https://github.com/dinkuskit/commerce/pull/385). The steps below describe what the code was built to do. Only the [local test](#local-test-with-no-deploy) is useful today.

## Before you provision anything

This design needed three things from the Registry: **DinkusKit Commerce (self-hosted)** (`dinkus-commerce-self-hosted`), which was never released; for checkout, a Payments plugin that can connect to your own pass service; and, for labels, a Ship plugin that can do the same. The standard hosted listings are not substitutes: they call dinkuskit.com. A branch build or a passing local test does not make a listing installable.

So stop here, and do not create Cloudflare resources for this path. You can still [test the pass service locally](#local-test-with-no-deploy). If your store already uses hosted Commerce, leave it connected and read [If your store already uses Connect](self-hosting.md#if-your-store-already-uses-connect).

The design set the pieces up in the order below. Each worker could live in the same Cloudflare account or in its own account, with each secret on the worker that uses it.

## Ownership map

| Piece | Who runs it | Account that holds the secret | What it talks to |
| --- | --- | --- | --- |
| 1. Pass service | You, from this repository (`pass-service/`) | Your Cloudflare account for this worker. Secrets: `MERCHANT_JWT_PRIVATE_JWK` (signing key) and `PASS_OWNER_TOKEN` (approve and checkout settings). The D1 database stores only the SHA-256 of each store key. | The store's proof URL during Approve. `GET {PAYMENTS_ORIGIN}/v1/status` when Commerce reads checkout settings. |
| 2. Payments Worker | You, from [dinkuskit/payments](https://github.com/dinkuskit/payments) | The Cloudflare account for that worker. Stripe or Authorize.net credentials live only here. Payments never receives the pass-service signing key. | Verifies passes with the pass service public key set. The pass service calls its `GET /v1/status`. |
| 3. Ship Worker | You, from [dinkuskit/ship](https://github.com/dinkuskit/ship) | The Cloudflare account for that worker. Carrier credentials live only here. | Verifies passes with the same public key set. Commerce sends orders here only after checkout settings name this origin. |
| 4. Commerce (self-hosted) | You install the Registry listing on the store | The EmDash Registry listing. It does not hold the signing key, the owner token, or the processor secret. The store keeps each plugin's store key in that plugin's encrypted setting. | Pass service Connect, pass, and checkout-settings routes. |
| 5. The store | You, an EmDash site on its public https address | The Cloudflare account for the site. EmDash admin tokens stay here. | The listing from step 4, which then calls the pass service. |

`PASS_ISSUER`, `PAYMENTS_ORIGIN`, `SHIP_ORIGIN`, `COUPONS_ORIGIN`, `PASS_OWNER_EMAIL`, and `SELF_HOSTED_COMMERCE_CALLBACK` are plain settings in `pass-service/wrangler.jsonc`, not secrets. The signing key and the owner token are Worker secrets. Wrangler must not print them into a file you commit.

## How the pieces call each other

1. Commerce (or Ship) presses Connect. The plugin sends `POST {pass}/api/store-connections`.
2. You open the approve link, which is `{pass}/account/connect?connection_id=…`, enter the owner token, and press Approve. The pass service reads the store's registered proof URL and checks it field for field.
3. The listing sends `POST {pass}/api/store-connections/token` and keeps the `dk_store_` key. Only the hash is stored in the pass service database.
4. The listing trades that key at `POST {pass}/api/store-passes` for a pass that lasts 300 seconds.
5. Commerce reads `GET {pass}/api/commerce-settings` with a `commerce:settings` pass. The JSON names `issuer` (your `PASS_ISSUER`), `paymentsOrigin`, and, once those services are on, Ship and Coupons.
6. While building that JSON, the pass service calls `GET {PAYMENTS_ORIGIN}/v1/status` with a `payments:admin` pass.
7. Payments and Ship check passes against `{PASS_ISSUER}/.well-known/jwks.json`. The `iss` claim is `PASS_ISSUER` exactly.

A missing, malformed, unknown, replaced, or disconnected store key is refused with `401` and `invalid_store_key`. A key presented for the wrong store is `403` and `site_mismatch`. A plugin key asked for a pass it is not allowed is `403` and `scope_not_allowed`.

## 1. Pass service

Use Node 24. From a checkout of this repository:

```sh
npm ci
```

Create a D1 database named `dinkuskit-pass-service` in the Cloudflare account that will run this worker. Copy `pass-service/wrangler.jsonc` aside if you do not want the placeholder values in git, and set:

| Setting | Value |
| --- | --- |
| `database_id` | The id from the D1 database you just created. The `00000000-0000-0000-0000-000000000030` value in git is a placeholder. |
| `PASS_ISSUER` | The public https issuer, with no trailing slash, user name, query, or hash. Use `https://passes.example.com` (your real host). The worker signs `iss` with this exact string and rejects a trailing slash. The public key set is then `https://passes.example.com/.well-known/jwks.json`. |
| `PAYMENTS_ORIGIN` | The https origin of the Payments Worker from step 2. You can fill this in before that worker is deployed, as long as the host will be that origin. |
| `SHIP_ORIGIN` | The https origin of the Ship Worker from step 3. |
| `COUPONS_ORIGIN` | The https origin checkout settings should name if Coupons is later turned on. Coupons is not one of the five pieces. Leave it off until that host is real. The worker still requires the setting. |
| `PASS_OWNER_EMAIL` | Your email. It is stored on the owner row the first time you approve. It is not a dinkuskit.com login, and this worker has no password sign-in. |
| `PASS_BASE_URL` | Optional. Approve links use it. Leave it unset to use the origin of `PASS_ISSUER`. |
| `SELF_HOSTED_COMMERCE_CALLBACK` | The exact https callback of the **Commerce (self-hosted)** listing on your store, for example `https://store.example.com/_emdash/admin/plugins/r_selfhostedcomm01/settings`. This is a plain `vars` setting, not a secret. The pass service accepts only this exact origin and path for that listing (no wildcard). Without it, a `POST /api/store-connections` from that listing is refused with `invalid_callback`. Its origin is also the only store the Ship plugin may register, so set it even if you use Ship without Commerce. See step 4. |

Put a custom domain on the worker that matches that issuer's host.

Create the signing key and the owner token in a terminal. Do not write them into `wrangler.jsonc`, a `.env` file, or the database. Wrangler secrets cannot be read back, so any value you upload is gone unless you saved it first.

> **Save the owner token first, then upload the saved value.** The owner token is the value you will type on the approve page and on the checkout-settings page. Generate it, copy it into a password manager (or hold it in a shell variable you control) right away, and only then run `wrangler secret put`. If you close the terminal before saving it, the value is lost — you have to generate and upload a new token.

To rotate the owner token later, generate and save a new value the same way, upload it with `wrangler secret put PASS_OWNER_TOKEN`, and redeploy the pass service. The previous token stops working as soon as the new worker is live, and the new token takes its place on the approve and checkout-settings pages.

Generate the owner token, keep a copy, then upload the copy:

```sh
PASS_OWNER_TOKEN=$(openssl rand -hex 32)
# Save $PASS_OWNER_TOKEN in your password manager NOW — before you upload it.
# You cannot read it back from Cloudflare after `wrangler secret put`.
printf '%s' "$PASS_OWNER_TOKEN" | npx wrangler secret put PASS_OWNER_TOKEN --config pass-service/wrangler.jsonc
```

Create the signing key:

```sh
node scripts/generate-signing-key.mjs | npx wrangler secret put MERCHANT_JWT_PRIVATE_JWK --config pass-service/wrangler.jsonc
```

You type the saved owner token on the approve page and on the checkout-settings page. The signing key is also never shown again — it lives only as `MERCHANT_JWT_PRIVATE_JWK` in Cloudflare. To rotate or replace it, generate a new one and put the secret again; the pass service immediately publishes and accepts only the public key derived from the currently configured `MERCHANT_JWT_PRIVATE_JWK` and serves `/.well-known/jwks.json` with `cache-control: no-store`. Downstream verifiers (Payments and Ship) stop trusting unexpired passes from the previous key once they refresh JWKS, and at latest when those passes' 5-minute TTL expires.

Deploy when the settings and secrets are in place:

```sh
npx wrangler deploy --config pass-service/wrangler.jsonc
```

The first request creates the tables from `migrations/merchant` (the same schema dinkuskit.com accounts use). Do not also run `wrangler d1 migrations apply` against that database. A second apply will fail once the tables exist.

Open `https://passes.example.com/.well-known/jwks.json` (your issuer, plus `/.well-known/jwks.json`). Confirm it returns a `keys` array containing the active ES256 public key derived from `MERCHANT_JWT_PRIVATE_JWK` right away, before the first pass is signed.

## 2. Payments Worker

Deploy the Payments Worker from [dinkuskit/payments](https://github.com/dinkuskit/payments) onto the Cloudflare account that should hold the processor credentials. Follow that repository's deploy notes for Stripe or Authorize.net. Those credentials are Payments secrets. They do not go on the pass service, on Ship, or on the store.

Point Payments at this pass service:

- Issuer: the same `PASS_ISSUER` string.
- Public keys: `{PASS_ISSUER}/.well-known/jwks.json`.
- Checkout passes use audience `dinkus-payments` and scope `payments:checkout`. The status call from the pass service uses scope `payments:admin`.

`PAYMENTS_ORIGIN` on the pass service must be the origin shoppers and the pass service can reach, including `https://`.

## 3. Ship Worker

Deploy the Ship Worker from [dinkuskit/ship](https://github.com/dinkuskit/ship) onto the Cloudflare account that should hold the carrier credentials. Those credentials stay on Ship.

Point Ship at the same issuer and the same public key set. Ship passes use audience `dinkus-ship`. The store admin uses scope `ship:admin`. Commerce, or the Ship plugin itself, uses scope `ship:orders` to send an order. `SHIP_ORIGIN` on the pass service is always the origin checkout settings name after Ship is connected (the hosted `SHIP_SANDBOX_REGISTRATION` sandbox override is not used when self-hosting, and setting it on the pass service fails closed).

You can skip Ship until you need labels. Ship does not need Commerce or Payments connected first, but `SELF_HOSTED_COMMERCE_CALLBACK` must name your store: without it Ship's Connect answers `connect_commerce_first`. Checkout settings leave Ship out until the Ship plugin is connected.

## 4. Commerce (self-hosted)

In the store's plugin screen, install the EmDash Registry listing **Commerce (self-hosted)**. Its account base is the pass service origin (`PASS_BASE_URL`, or the origin of `PASS_ISSUER`). It must not be `https://dinkuskit.com`.

That listing is what presses Connect, stores the Commerce store key, trades it for passes, and reads checkout settings. Payments and Ship plugins on the same store Connect to this same pass service the same way: Payments after Commerce, and Ship before or after it. Ship can register only the store named in `SELF_HOSTED_COMMERCE_CALLBACK`. Hosted Registry plugins that call dinkuskit.com are the wrong install for this path.

The self-hosted listing has its own Registry installation id, different from the hosted `r_gshdrqaldna3r7sn` and `r_fjzjvld3ssb4j63o`. The pass service therefore knows it only when you name its exact callback.

### Register Commerce with the pass service before directing users

Do this registration before you tell anyone to use the storefront or press **Connect** as a shopper.

1. Point the listing at your pass service (step 4 above: `PASS_BASE_URL`, or the origin of `PASS_ISSUER`). Confirm the base is not `https://dinkuskit.com`.
2. Open that installed listing's **Commerce settings** and copy its public HTTPS settings URL before pressing **Connect**. The `callback_uri` is the store origin plus `/_emdash/admin/plugins/{installed-plugin-id}/settings`, for example `https://store.example.com/_emdash/admin/plugins/r_selfhostedcomm01/settings`. Do not use the hosted listing's ID or copy a query or fragment.
3. Add that exact value to `SELF_HOSTED_COMMERCE_CALLBACK` in `pass-service/wrangler.jsonc` `vars`, and redeploy the pass service with `npx wrangler deploy --config pass-service/wrangler.jsonc`. The value must be an https URL with that origin and that path, with no user name, query, or hash. The pass service accepts only that one origin and path for `dinkus-commerce-emdash` / `commerce` — it never accepts a wildcard. The system will reject a `POST /api/store-connections` whose `callback_uri` does not match it with `invalid_callback`, and that is fixed only by adding the matching `SELF_HOSTED_COMMERCE_CALLBACK` and redeploying.
4. Register that store's site origin with the pass service: the listing sends `POST {pass}/api/store-connections` from the public https address in step 5. The pass service creates a pending connection and shows the approve link.
5. You approve that connection as the owner at `{pass}/account/connect` with the saved owner token. The listing then fetches its `dk_store_` key at `POST {pass}/api/store-connections/token` and keeps it only in that plugin's encrypted setting. Only the hash lives in the pass service database. A wrong owner token is refused with `invalid_owner_token` and leaves the connection pending.
6. Save checkout settings at `{pass}/account/settings` with the same owner token, the store ID from the approval, and the shipping and Test/Live choice. Commerce's **Get checkout settings** then calls `GET {pass}/api/commerce-settings` with a short-lived `commerce:settings` pass.

Only after step 5 has stored the Commerce store key and step 6 has saved settings may you direct users to **Connect** Payments or to shop. Sending a shopper or the storefront to Connect, checkout, or `GET {pass}/api/commerce-settings` before Commerce is registered fails with `commerce_not_set_up`, `invalid_store_key`, or a pass service `401`/`409` — there is no registered Commerce store to sign a pass for. Keep the store in house until **Get checkout settings** returns `issuer`, `paymentsOrigin`, and `siteId` for your store. Once the callback is configured, the same flow is exercised by `npm run test:pass-service` with the configured self-hosted Commerce callback.

## 5. The store

Use an EmDash site served on its public https address. You are an Administrator there. The address must be the public origin Connect will check. A private address, or plain http, is refused.

1. Install **Commerce (self-hosted)** from step 4 and set its account base to your pass service origin.
2. Register Commerce with the pass service first (step 4, Register Commerce). Open Commerce settings and press **Connect**. Do not invite shoppers to checkout until this registration is approved and checkout settings are saved.
3. Open the approve link. It is on your pass service, at `/account/connect`. Type the saved owner token and press **Approve**. Go back to the store. The page finishes on its own and shows the store ID. Copy that ID.
4. Connect Payments the same way, then Ship if you want labels. Commerce has to be connected and approved before Payments — each plugin gets its own store key. Nothing is pasted.
5. Open `https://passes.example.com/account/settings` on your pass service. Enter the saved owner token, the store ID, the shipping charge (free, or a flat amount in dollars), and **Test** or **Live**. Press **Save checkout settings**.
6. In Commerce settings, press **Get checkout settings**. The page can say settings are current only after Payments is connected and its processor setup is far enough for `GET /v1/status` to name the account. Until then Commerce is told which step is left. Do not direct users to checkout until this returns settings for your `issuer`.

Use **Test** until a real payment has been proved on purpose. **Live** is real money.

A later Connect for the same plugin replaces that plugin's key. The previous key then fails with `invalid_store_key`.

## Check the wiring

From your own machine, after deploy, a Connect that has not been approved stays pending. A wrong owner token does not approve it. A store key you invent, or a key from another store, does not receive a pass.

After the store is connected and checkout settings are saved, Commerce's **Get checkout settings** is the check that matters: the JSON `issuer` is your `PASS_ISSUER`, `paymentsOrigin` is your Payments Worker, and `siteId` is the store ID from Connect.

## Local test, with no deploy

```sh
npm run test:pass-service
```

That run builds `pass-service/wrangler.jsonc` with `wrangler deploy --dry-run` and walks a synthetic store through Connect, a store key, a 300-second pass, the public key set, and checkout settings. It also checks that a bad store key is refused. It does not create a Cloudflare resource and it does not deploy.

dinkuskit.com account tests stay as they are: `npm run test:foundation`, `npm run test:merchant`, `npm run test:shared-store`, and `node scripts/verify-ci.mjs accounts`.
