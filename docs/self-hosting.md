# Self-hosting

This is the order for a merchant who runs DinkusKit on their own Cloudflare account. dinkuskit.com keeps its own sign-in, account pages, and API routes. Those do not move. The pass service in this repository is the piece that replaces dinkuskit.com for Connect, store keys, five-minute passes, the public key set, and checkout settings.

Do these five deploys in order. Each one can live in the same Cloudflare account or in its own account. A secret stays on the worker that uses it. Do not copy a secret from one worker onto another.

The commands below are what you run, on your own account, when you are ready. Nothing in this repository's tests deploys, creates a Cloudflare account, or calls the live network.

## Ownership map

| Piece | Who runs it | Account that holds the secret | What it talks to |
| --- | --- | --- | --- |
| 1. Pass service | You, from this repository (`pass-service/`) | Your Cloudflare account for this worker. Secrets: `MERCHANT_JWT_PRIVATE_JWK` (signing key) and `PASS_OWNER_TOKEN` (approve and checkout settings). The D1 database stores only the SHA-256 of each store key. | The store's proof URL during Approve. `GET {PAYMENTS_ORIGIN}/v1/status` when Commerce reads checkout settings. |
| 2. Payments Worker | You, from [dinkuskit/payments](https://github.com/dinkuskit/payments) | The Cloudflare account for that worker. Stripe or Authorize.net credentials live only here. Payments never receives the pass-service signing key. | Verifies passes with the pass service public key set. The pass service calls its `GET /v1/status`. |
| 3. Ship Worker | You, from [dinkuskit/ship](https://github.com/dinkuskit/ship) | The Cloudflare account for that worker. Carrier credentials live only here. | Verifies passes with the same public key set. Commerce sends orders here only after checkout settings name this origin. |
| 4. Commerce (self-hosted) | You install the Registry listing on the store | The EmDash Registry listing. It does not hold the signing key, the owner token, or the processor secret. The store keeps each plugin's store key in that plugin's encrypted setting. | Pass service Connect, pass, and checkout-settings routes. |
| 5. The store | You, an EmDash site on its public https address | The Cloudflare account for the site. EmDash admin tokens stay here. | The listing from step 4, which then calls the pass service. |

`PASS_ISSUER`, `PAYMENTS_ORIGIN`, `SHIP_ORIGIN`, `COUPONS_ORIGIN`, and `PASS_OWNER_EMAIL` are plain settings in `pass-service/wrangler.jsonc`, not secrets. The signing key and the owner token are Worker secrets. Wrangler must not print them into a file you commit.

## How the pieces call each other

1. Commerce presses Connect. The listing sends `POST {pass}/api/store-connections`.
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
| `PASS_ISSUER` | The public https issuer, with no user name, query, or hash. Use `https://passes.example.com` (your real host). The public key set is then `https://passes.example.com/.well-known/jwks.json`. |
| `PAYMENTS_ORIGIN` | The https origin of the Payments Worker from step 2. You can fill this in before that worker is deployed, as long as the host will be that origin. |
| `SHIP_ORIGIN` | The https origin of the Ship Worker from step 3. |
| `COUPONS_ORIGIN` | The https origin checkout settings should name if Coupons is later turned on. Coupons is not one of the five pieces. Leave it off until that host is real. The worker still requires the setting. |
| `PASS_OWNER_EMAIL` | Your email. It is stored on the owner row the first time you approve. It is not a dinkuskit.com login, and this worker has no password sign-in. |
| `PASS_BASE_URL` | Optional. Approve links use it. Leave it unset to use the origin of `PASS_ISSUER`. |

Put a custom domain on the worker that matches that issuer's host.

Create the two secrets in a terminal. Do not write them into `wrangler.jsonc`, a `.env` file, or the database.

```sh
node scripts/generate-signing-key.mjs | npx wrangler secret put MERCHANT_JWT_PRIVATE_JWK --config pass-service/wrangler.jsonc
printf '%s' "$(openssl rand -hex 32)" | npx wrangler secret put PASS_OWNER_TOKEN --config pass-service/wrangler.jsonc
```

Keep the owner token in a password manager. You type it on the approve page and on the checkout-settings page. The signing key is not shown again. If you lose it, generate a new one and put the secret again; passes signed with the old key stop verifying once that public key is no longer published. Publishing happens when a pass is signed, and the worker keeps each public key it has published.

Deploy when the settings and secrets are in place:

```sh
npx wrangler deploy --config pass-service/wrangler.jsonc
```

The first request creates the tables from `migrations/merchant` (the same schema dinkuskit.com accounts use). Do not also run `wrangler d1 migrations apply` against that database. A second apply will fail once the tables exist.

Open `https://passes.example.com/.well-known/jwks.json` (your issuer, plus `/.well-known/jwks.json`). Before the first pass is signed the key list is empty. That is expected.

## 2. Payments Worker

Deploy the Payments Worker from [dinkuskit/payments](https://github.com/dinkuskit/payments) onto the Cloudflare account that should hold the processor credentials. Follow that repository's deploy notes for Stripe or Authorize.net. Those credentials are Payments secrets. They do not go on the pass service, on Ship, or on the store.

Point Payments at this pass service:

- Issuer: the same `PASS_ISSUER` string.
- Public keys: `{PASS_ISSUER}/.well-known/jwks.json`.
- Checkout passes use audience `dinkus-payments` and scope `payments:checkout`. The status call from the pass service uses scope `payments:admin`.

`PAYMENTS_ORIGIN` on the pass service must be the origin shoppers and the pass service can reach, including `https://`.

## 3. Ship Worker

Deploy the Ship Worker from [dinkuskit/ship](https://github.com/dinkuskit/ship) onto the Cloudflare account that should hold the carrier credentials. Those credentials stay on Ship.

Point Ship at the same issuer and the same public key set. Ship passes use audience `dinkus-ship`. The store admin uses scope `ship:admin`. Commerce uses scope `ship:orders` when it sends an order. `SHIP_ORIGIN` on the pass service is the origin checkout settings will name after Ship is connected.

You can skip Ship until you need labels. Connect Commerce and Payments first. Checkout settings leave Ship out until the Ship plugin is connected.

## 4. Commerce (self-hosted)

In the store's plugin screen, install the EmDash Registry listing **Commerce (self-hosted)**. Its account base is the pass service origin (`PASS_BASE_URL`, or the origin of `PASS_ISSUER`). It must not be `https://dinkuskit.com`.

That listing is what presses Connect, stores the Commerce store key, trades it for passes, and reads checkout settings. Payments and Ship plugins on the same store Connect to this same pass service, after Commerce, the same way. Hosted Registry plugins that call dinkuskit.com are the wrong install for this path.

## 5. The store

Use an EmDash site served on its public https address. You are an Administrator there. The address must be the public origin Connect will check. A private address, or plain http, is refused.

1. Install **Commerce (self-hosted)** from step 4.
2. Open Commerce settings and press **Connect**.
3. Open the approve link. It is on your pass service, at `/account/connect`. Type the owner token and press **Approve**. Go back to the store. The page finishes on its own and shows the store ID. Copy that ID.
4. Connect Payments the same way, then Ship if you want labels. Commerce has to be connected first. Each plugin gets its own store key. Nothing is pasted.
5. Open `https://passes.example.com/account/settings` on your pass service. Enter the owner token, the store ID, the shipping charge (free, or a flat amount in dollars), and **Test** or **Live**. Press **Save checkout settings**.
6. In Commerce settings, press **Get checkout settings**. The page can say settings are current only after Payments is connected and its processor setup is far enough for `GET /v1/status` to name the account. Until then Commerce is told which step is left.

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
