---
article: developers/pi
base: new
title: "Ask DinkusKit Pi for a headline in EmDash"
summary: "Send one short prompt from Pi Assistant and check the reply without changing a page. The plugin, its companion Worker and your model connection are three separate pieces."
audience: "Site administrators and editors"
product: "DinkusKit Pi"
version_scope: "DinkusKit Pi 0.1.2 on EmDash 1.8.0"
nav_label: "Ask DinkusKit Pi"
section: "Developers"
order: 71
---

## Before you send anything

Suppose you want a shorter headline for a weekend workshop. You can ask for wording right in the admin. You don't need a store, a page open in the editor or another DinkusKit plugin.

Use a trusted test site. To try a simulated reply without connecting anything, skip to **Try it without a provider**.

**Other editors can see the shared task, including the prompt and reply.** The selected provider receives your request and may charge for it. Use invented text, not customer details, private drafts or credentials.

## Set up the site once

If your administrator has already connected the Worker, skip to **Ask for a headline**.

1. Have the site developer pin both `emdash` and `@emdash-cms/cloudflare` to `1.8.0` and check the sandbox allows 30 subrequests. An older 10-call limit can interrupt a reply before it is saved.
2. Have an Administrator look for **DinkusKit Pi** in **Plugins**. Check the identity `dinkus-pi`, version `0.1.2` and requested permissions before installing: schema and content reads and unrestricted network requests. The Registry release does not set up a Worker or include model access.
3. Have the Cloudflare operator set up a dedicated [companion Worker](https://github.com/dinkuskit/pi/blob/c0f27ee8afb89afc7806774678e1fc65b696800c/worker/README.md#L1-L11) for this site, keeping the SQLite-backed Durable Object binding and Node compatibility setting. The Worker stores provider credentials. Its private `PI_WORKER_TOKEN` lets the site speak for its editors. Never put it in a prompt or client code.
4. As an EmDash Administrator, open **Pi Assistant**. Enter the verified **Pi Worker HTTPS URL** and the matching secret in **Worker token**. Keep **Read-only (inspect & answer only)** and review which collections should show the side panel. Choose **Save Pi connection**. Look for **Worker settings saved**. If verification fails, check the destination and secret with the operator before proceeding.

## Ask for a headline

1. Sign in as an Editor or Administrator with `content:edit_any`. In **Pi Assistant → Providers → Personal connection**, choose a provider you are authorized to use. Follow its sign-in instructions or use its private API key form. For device sign-in, return to **Check sign-in** after confirming the code with the provider. Choose a chat model your plan covers and select **Use this model**.
2. Open **Assistant & Live Steer**. Check the selected provider and model. If the button says **Send using store billing**, stop and check your personal connection instead.
3. Enter “Shorten ‘Come to our Saturday pottery workshop’ to four words. Give one suggestion.” Choose **Send to Pi** once.

**Check the result:** Look for your prompt and a **Model Response** with the suggested wording. A saved connection or a model in the list does not prove the provider accepted a request. The reply is text, not a saved draft or a published headline.

## What to try next

Use **Read more** for a long answer. To refine the wording, include the line you want to change in a new prompt. Don't assume Pi remembers a conversation. Review any wording yourself before using it. Recording an approval in the proposal queue does not edit or publish a page.

If the outcome is unconfirmed or the answer is partial, reload and check the current task. Reloading does not send another prompt. Check provider activity before retrying: the first request may already have run.

## Try it without a provider

For a local check with a simulated reply, open a fresh [Pi 0.1.2 source checkout](https://github.com/dinkuskit/pi/tree/c0f27ee8afb89afc7806774678e1fc65b696800c) with Node 24.22.1 and npm. From the repository root run:

```sh
npm ci --ignore-scripts --legacy-peer-deps
npm run build
node --test --test-name-pattern='one request uses the selected Pi model' tests/admin.test.mjs
```

The passing test checks one outgoing request and the reported model. It doesn't install from the Registry, connect to a deployed Worker or verify a real account.

## Sources

- [Pi Registry release record](https://registry.emdashcms.com/xrpc/com.emdashcms.experimental.aggregator.getLatestRelease?did=did:plc:ekk4pjmkh3k3ql2kfoex3qt4&package=dinkus-pi) and [0.1.2 permissions](https://github.com/dinkuskit/pi/blob/c0f27ee8afb89afc7806774678e1fc65b696800c/emdash-plugin.jsonc#L21-L44)
- [Host requirements](https://github.com/dinkuskit/pi/blob/ac87b8cd96ae094a5df80215dd934a52fc91cfd5/README.md#L9-L16) and [personal provider setup](https://github.com/dinkuskit/pi/blob/ac87b8cd96ae094a5df80215dd934a52fc91cfd5/README.md#L104-L143)
- [0.1.2 setup checks](https://github.com/dinkuskit/pi/blob/c0f27ee8afb89afc7806774678e1fc65b696800c/src/admin.ts#L1049-L1149) and [simulated reply test](https://github.com/dinkuskit/pi/blob/c0f27ee8afb89afc7806774678e1fc65b696800c/tests/admin.test.mjs#L1192-L1206)
