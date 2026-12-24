# Getting started with EmDash and DinkusKit

This page helps you choose how to start: a new store, or an EmDash site on its own.

## Start a new store

`npm create @dinkuskit@latest` makes an EmDash site with Commerce, Payments and Email already in it. You deploy it to your own Cloudflare account and paste your own Stripe or Authorize.net keys in the store admin:

```sh
npm create @dinkuskit@latest my-store
cd my-store
pnpm dev          # try it on your computer
pnpm run deploy   # put it on your Cloudflare account
```

These steps need `@dinkuskit/create` `0.2.0` or newer. Read [Run your own store](self-hosting.md#before-you-start) first: it says which releases are published and what has been tested, and has the full steps.

## Start with EmDash alone

Official installation: [Create your first EmDash site](https://docs.emdashcms.com/getting-started/).

```sh
npm create emdash@latest
```

Official themes are complete Astro templates, not a runtime theme pack. See [Themes](https://docs.emdashcms.com/themes/overview/) and [Create a theme](https://docs.emdashcms.com/themes/creating-themes/). Cloudflare D1/R2 and Access are documented at [Deploy to Cloudflare](https://docs.emdashcms.com/deployment/cloudflare/).

## Inventory is coming soon

Hosted Inventory is coming soon and is **not** a prerequisite for Commerce. When it exists, stock stays in EmDash. Neither hosted Inventory nor a self-hosted Inventory path is provisioned on this website today.

## What uses a DinkusKit account

| Store | DinkusKit account and Connect |
| --- | --- |
| New store with its own payment keys | Not needed |
| Store on Commerce `0.9.0`, Payments `0.6.1` or earlier | Needed for payments |
| Any store using Ship for labels | Needed for Ship, even if you [run Ship yourself](self-hosting.md#optional-run-ship-yourself) |

Commerce and Payments each have one Registry listing for all of these stores. Pricing, billing, trial length, and rollout timing for hosted plans are undecided. This site does not sell a plan or collect payment details.

## Try the demo

You can try the storefront in the playground: each visitor gets their own throwaway store with a synthetic catalog to test browsing and cart behavior. Checkout shows as unavailable, so no real purchases can be made.

- **Try the demo**: [https://playground.dinkuskit.com/](https://playground.dinkuskit.com/)
- **Template setup**: [https://github.com/dinkuskit/template-store/blob/main/docs/v1-setup.md](https://github.com/dinkuskit/template-store/blob/main/docs/v1-setup.md) (for working on the Store Starter from source)

### Operator note on content persistence

Updating `seed/seed.json` provides starter content for fresh local or newly initialized environments. Changing seed definitions does not overwrite existing pages on initialized live CMS databases. After this change merges, an authorized website editor can update the existing "Getting started" section and both native links directly through the EmDash CMS editor. No database reseed, schema update, data migration, or live mutation is performed in this task.

## This website

The public marketing pages are the approved EmDash native-block introduction. The initial public static release that is actually deployed is approved version `1e0e915f-bf79-4ec7-8527-e87e7d46f8e2` with artifact digest `e8b8f3cf01158a3f3c259fbfb1511e1f0f779829e97872e866f600ff646243f4`. A later hosted CMS candidate is prepared in-repo and is not activated; see [hosted runtime candidate](hosted-runtime-candidate.md).
