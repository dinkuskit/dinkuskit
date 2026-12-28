---
article: developers/canvas
base: new
title: "Preview a new Home headline with DinkusKit Canvas"
summary: "Change one headline on a phone-sized preview, compare it with the original and save an EmDash draft. Check that visitors still see the published version."
audience: "Developers and site editors"
product: "DinkusKit Canvas"
version_scope: "DinkusKit Canvas 0.1.1 library on EmDash 1.8.0; Unreleased EmDash plugin"
nav_label: "Preview a headline in Canvas"
section: "Developers"
order: 73
---

## Change just one headline

Two blocks on your Home page have the same headline. You want to change the second one for the weekend, not replace both. Canvas uses the block's saved key, not the words or the position, to decide which one to edit.

`@dinkuskit/canvas` is an embeddable editor. Installing the npm library doesn't add a panel to EmDash. You can try the editor locally without a site account, a board, Workspace or an AI provider.

## Try a mobile edit locally

Use a fresh [Canvas 0.1.1 source checkout](https://github.com/dinkuskit/canvas/tree/df42a165179d0b4a8f8d45c77efa1b7d6471bee8), Node 24.22.1, npm, curl and a computer that can run Playwright's Chromium. You can download the source as a ZIP and unpack it into an empty folder. From the folder containing `package.json`, fetch the sample page and run the browser example:

```sh
npm ci --ignore-scripts
npx --no-install playwright install chromium
mkdir -p runs/template/starter/seed
curl -q -fsS https://raw.githubusercontent.com/dinkuskit/template-store/afa24fa6604f7e98beb13bff6bd58246b9a2f301/starter/seed/seed.json -o runs/template/starter/seed/seed.json
node --test --test-name-pattern='a manual mobile edit' test/hero.test.js
```

The example uses a temporary SQLite database, a simulated editor and a phone-sized browser. It moves the StoreHero block, selects it by key and changes its headline to “Updated on mobile”.

**Check the result:** Open `runs/selected-hero.png` to see the preview. The passing test checks that previewing didn't save a revision, that saving changed only the selected headline and that the published revision stayed the same.

## Use the editor on a test site

The site developer needs `@dinkuskit/canvas@0.1.1`, EmDash 1.8.0 with SQLite or D1, and a published, unscheduled entry in `pages` with the slug `home`. In its `layout`, pick a version-one `store_hero` or `home_opener` by its unique `_key`. Follow the [host setup](https://github.com/dinkuskit/canvas/blob/b24a0aaee5b4882565252e85be9bec690ef26c52/README.md#L30-L41) to mark the headline in the preview and mount the editor.

Keep the store, page, block and current editor identity on the server. Protect editor requests with sign-in and CSRF checks. The editor must belong to the store and have both `content:read_drafts` and `content:edit_any`. If native co-editing is available, use EmDash's own editor to save. Don't disable collaboration to enable this example.

1. In the current Home preview, tap the selected headline. Enter a different line of up to 160 characters, such as “Weekend pottery classes”.
2. Choose **Preview**. Compare **From** and **To** and check that the other headline hasn't changed. Choose **Edit** to revise the wording.
3. If the change is right, choose **Save draft**. Look for **Draft saved · Your live page is unchanged**. Reopen the draft to check the new line, then compare it with the original on the public page. Stop there: publishing is a separate action in EmDash.

**Try next:** Keep the returned Design reference to reopen that exact revision. An older revision is read-only. If the page changed or the five-minute review expired, reopen and preview again. If a save is unconfirmed, check the draft and have the host look up `outcome(review.id)` before retrying.

## Optional: suggest a title in EmDash (Unreleased)

The separate **Canvas** plugin uses EmDash's open editor instead of the embedded preview. This is a local sandbox example, not a Registry install. From a fresh [plugin source checkout](https://github.com/dinkuskit/canvas/tree/33676048777f1254fceba24b02e40f1cd0d2f884), use the same Node version and run:

```sh
cd plugin
npm ci --ignore-scripts
npm run build
```

Use a disposable local EmDash 1.8.0 site. Follow the [sandbox configuration](https://github.com/dinkuskit/canvas/blob/33676048777f1254fceba24b02e40f1cd0d2f884/plugin/test/site/astro.config.mjs#L7-L24) to add the default export of `plugin/dist/index.mjs` to `sandboxed` with the example's `sandboxRunner`. The plugin requests `admin.editor-draft:read` and `admin.editor-draft:patch` for `title` and `layout`. Leave board sharing off.

As an editor with `content:edit_any`, open a saved sample entry in `pages`. In the editor's **Settings**, choose **Canvas → Suggest wording**, select **Page title** under **Text**, fill in **New wording** and choose **Add proposal**. Choose **Approve**, then **Review in editor**. In **Review proposed changes**, compare the titles. Choose **Cancel** and check that the original title remains. Approval alone doesn't change the page.

If you do want a draft, choose **Review in editor** again. **Apply changes** updates the form and EmDash autosaves a draft without a separate Save step. It doesn't publish. If the original text has changed, start a new proposal instead.

## Sources

- [0.1.1 mobile example](https://github.com/dinkuskit/canvas/blob/df42a165179d0b4a8f8d45c77efa1b7d6471bee8/test/hero.test.js#L157-L192) and [sample store](https://github.com/dinkuskit/canvas/blob/df42a165179d0b4a8f8d45c77efa1b7d6471bee8/test/helpers/store.js#L9-L30)
- [Save limits and recovery](https://github.com/dinkuskit/canvas/blob/b24a0aaee5b4882565252e85be9bec690ef26c52/README.md#L43-L49)
- [Local plugin permissions](https://github.com/dinkuskit/canvas/blob/33676048777f1254fceba24b02e40f1cd0d2f884/plugin/emdash-plugin.jsonc#L16-L45) and [editor review steps](https://github.com/dinkuskit/canvas/blob/33676048777f1254fceba24b02e40f1cd0d2f884/README.md#L138-L147)
