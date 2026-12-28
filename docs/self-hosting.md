# Run your own store

Your store runs on your own Cloudflare account and takes payments with your own Stripe or Authorize.net account. Create it, deploy it, and paste your payment keys in the store admin. Selling, taking payments and refunding need no DinkusKit account, no Connect step and no DinkusKit service.

| Part | Where it runs |
| --- | --- |
| Shop, cart, checkout, orders and admin | Your Cloudflare Worker and D1 database |
| Payments | Your Stripe or Authorize.net account, called directly by your store |
| Shipping labels (optional) | DinkusKit's hosted Ship service, or [your own](#optional-run-ship-yourself) |

## Before you start

Use [`@dinkuskit/create`](https://www.npmjs.com/package/@dinkuskit/create) `0.2.0` or newer. Version `0.2.0` ships the deploy command and pins stable Commerce `0.10.0` and Payments `0.7.0`. The scaffold installs the versions it pins; you do not need to install beta or Registry builds separately. An older `0.1.0` scaffold does not have this deploy command or direct payment setup.

**Test before you sell.** No payment has been made this way yet with a real Stripe or Authorize.net account on a deployed store. Start with test keys and complete a test order on your deployed store before switching to live keys.

You also need:

- Node.js 24.15 or a newer 24 release, and pnpm 11;
- a Cloudflare account on the Workers Paid plan, which EmDash's plugin sandbox requires;
- a Stripe or Authorize.net account.

## 1. Create the store

```sh
npm create @dinkuskit@latest my-store
cd my-store
pnpm dev
```

Open the `http://localhost:4321` address, then `/_emdash/admin`. Use `localhost`, not `127.0.0.1`: browsers refuse to make the admin passkey on an IP address.

Commerce, Payments and Email come with the store. Do not also install them from the Registry.

**Back up the `EMDASH_ENCRYPTION_KEY` in `.env`.** It encrypts your saved payment keys. If you lose it, they cannot be read and you have to enter them again.

## 2. Deploy it

Confirm the target account is on Workers Paid before the first deploy. Then run:

```sh
pnpm exec wrangler login
pnpm run deploy --dry-run
pnpm run deploy
```

Write `pnpm run deploy`: plain `pnpm deploy` is a different pnpm command. The dry run shows the account and planned resources, but it does not verify that the account supports Worker Loader.

The deploy creates the store's database, file storage and key-value storage, and writes their IDs to `wrangler.jsonc`. Commit that file, because the next deploy uses it to find your store's data. It holds nothing secret. If Cloudflare refuses the Worker Loader upload because the account is on the Free plan, enable Workers Paid on that account and rerun the deploy from the same directory. Keep `wrangler.jsonc` so the retry reuses the resources already created.

Keep the one-minute cron trigger in that file. It finds payments whose notice was lost and whose shopper never came back.

Run the first deploy in an interactive terminal, not CI, to receive the one-time link for creating the first admin account.

## 3. Add your payment keys

In the store admin, open **Store > Payment settings** and paste the keys for one provider:

| Provider | What to paste |
| --- | --- |
| Stripe | Your secret key. The key itself says whether it is test or live. |
| Authorize.net | Your API Login ID, Transaction Key and Signature Key. Choose test or live. Turn on the Transaction Details API in your Authorize.net account first. |

Paste keys only on that page. They are saved encrypted, and they do not belong in `.env`, `wrangler.jsonc` or a Worker secret. On a public HTTPS store, Payments also sets up the provider's payment notices for you.

The Payments guides cover [Stripe](https://github.com/dinkuskit/payments/blob/main/docs/direct-stripe.md#saving-a-key), including restricted keys, and [Authorize.net](https://github.com/dinkuskit/payments/blob/main/docs/direct-authorize-net.md#saving-the-keys).

## 4. Check it

1. In **Products**, add a product with a name, SKU and regular price, and publish its page. A draft stays off the shop.
2. If the product ships, open **Store > Commerce settings** and save both forms:
   - Under **Shipping rate**, enter a flat rate (`0` for free shipping) and press **Save shipping rate**.
   - Under **Merchant store settings**, enter your **Store country** and **Allowed physical shipping destinations**. For a U.S. store shipping within the U.S., enter `US` in both fields. Press **Save merchant settings**.
3. Signed in as an Administrator, open `/_emdash/api/dinkus/health` on your store. `checkoutOpen` should be `true`. If it is not, `banners` says what to fix. Even when it is `true`, a physical order needs an enabled destination.
4. Place an order with your provider's test card and find it in **Store > Orders**.

If you put Cloudflare Access in front of the store, add the [bypasses it needs](https://github.com/dinkuskit/template-store/blob/main/starter/docs/DEPLOY.md#rule) so payment notices can arrive.

## One Registry listing

Commerce has one Registry listing, `dinkus-commerce`, and Payments has one, `dinkus-payments`. Each covers every store, whether or not it uses DinkusKit's hosted services. There is no separate self-hosted listing to look for.

The Store Starter already includes both plugins. If you add them to a site you built another way, your store's own code must carry messages between them. The Store Starter's [host package](https://www.npmjs.com/package/@dinkuskit/host) does this, and the Payments guide lists [what a store needs](https://github.com/dinkuskit/payments/blob/main/docs/DEPLOY.md#a-store-no-payments-server-to-deploy).

## Optional: run Ship yourself

Ship is optional. Without it, you mark orders shipped by hand. By default the Ship plugin uses the hosted service at `ship.dinkuskit.com`. A developer can run that same service on your Cloudflare account instead ([ship#139](https://github.com/dinkuskit/ship/pull/139)):

1. Deploy the Ship service from [dinkuskit/ship](https://github.com/dinkuskit/ship) with its self-host configuration, on a hostname you own.
2. Set `SHIP_STORE_IDS` on that service to your DinkusKit Store ID, or to several separated by commas. The **Shipments** page shows the ID once Ship is connected. While it is empty, the service refuses every store.
3. Mount `@dinkuskit/ship` from npm in your store's code, and set the plugin's `serviceOrigin` setting to your service's `https://` address. An Administrator must then press **Save** once in the plugin's settings.

A Ship installed from the Registry cannot use `serviceOrigin`. It always calls hosted Ship.

What to know first:

- **Ship still uses Connect.** An Administrator presses **Connect** in **Store > Shipments** and the business owner approves it at DinkusKit.com, even when you run the service yourself.
- **It needs a newer plugin.** Ship `0.4.0` and `0.5.0-beta.1` do not have `serviceOrigin`.
- **Labels are test only.** Ship uses the Pitney Bowes sandbox, so no label is postage you can mail with.
- **It is new.** It has passed automated tests, but has not yet been run on a real Cloudflare account.

Follow Ship's [self-hosting guide](https://github.com/dinkuskit/ship/blob/main/docs/self-hosting.md) for the full steps.

## If your store already uses Connect

Commerce `0.9.0`, Payments `0.6.1` and earlier take payments through DinkusKit's hosted service and still need Connect. Keep the store connected and stay on those versions until its own code supports direct payments. When you move:

1. Let open checkouts finish. A payment made on an old payment page after the update does not create an order.
2. Update Commerce and Payments together, then paste your own keys as in [step 3](#3-add-your-payment-keys). The old connection does not carry over.
3. If you sell products that ship, save a shipping rate and check your shipping destinations as in [step 4](#4-check-it).
4. At DinkusKit.com, open **Your stores** and disconnect Commerce and Payments. Leave Ship connected if you use it.

[Shared store connections](shared-store-connections.md) describes the Connect protocol those versions and Ship use.

## The older pass service

An earlier design had merchants run their own copy of DinkusKit's sign-in and pass service. New stores do not need it. Its ownership map and deploy steps are kept in [Legacy: running your own pass service](legacy-pass-service.md).
