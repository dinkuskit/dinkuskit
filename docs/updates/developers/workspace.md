---
article: developers/workspace
base: new
title: "Group work for a sale with DinkusKit Workspace"
summary: "Link a sample coupon to a project, open it and remove the link without deleting the coupon. Try the project picker locally before connecting it to your site."
audience: "Developers and site editors"
product: "DinkusKit Workspace"
version_scope: "DinkusKit Workspace 0.1.1 library; Unreleased EmDash plugin"
nav_label: "Group work in Workspace"
section: "Developers"
order: 72
---

## Make a project without moving the work

A summer sale and a newsletter can both use the same coupon. A Workspace project keeps a link, not a copy of the discount. Removing the link when the sale ends leaves the coupon and the newsletter's link alone.

`@dinkuskit/workspace` is a library for your site's developer to embed. Installing it from npm doesn't add a Projects screen to EmDash. If you don't have an integrated site, start with the local example. It needs no store, account, Coupons installation or assistant.

## Try the picker on your computer

Use a fresh [Workspace 0.1.1 source checkout](https://github.com/dinkuskit/workspace/tree/c7739cf3594a6cb77eab6abf5bbe7c8fe752c41b), Node 24.22.1, npm and a computer that can run Playwright's Chromium. You can download the source as a ZIP and unpack it into an empty folder. From the folder containing `package.json`, run:

```sh
npm ci --ignore-scripts
npx --no-install playwright install chromium
node --test --test-name-pattern='phone project picker|one store, optional projects' test/projects.test.js test/resources.test.js
```

The picker example drives a phone-sized browser with a made-up coupon and temporary storage. The other test checks that removing links doesn't erase the original records or change links in another project.

**Check the result:** Both tests should pass. Open `runs/projects.png` to see **Coupon · summer** under **Summer collection** before removal. The example uses a simulated owner, not real coupon access.

## Use it in your own picker

The site developer installs `@dinkuskit/workspace@0.1.1` in an authenticated host. Bind `workspace()` on the server for each request with the current store, dedicated versioned storage (`getVersioned` and `compareAndSet`), `authorize` and `resolve`. Expose the operations only through authenticated requests. Mount `mountProjects` with the selected coupon reference so **Add to project** appears.

You need store membership to list and create projects, permission to view the project to open it and permission to edit it to add or remove links. The coupon owner must separately confirm that you may see the coupon. A project link never grants that access.

1. With the sample coupon selected, enter **Summer collection** in **New project** and choose **Create**.
2. Choose **Add to project** under that name. Select **Coupon · summer**. The picker returns the reference to the host, which can ask the owner to open it.
3. Choose **Remove from project**. The coupon should disappear from that project, but the project should remain. Check the original coupon with its owner.

**Try next:** Link the same coupon to a second project before removing the first link. If someone else changed a project while you were working, reload and check its contents before trying again.

## Optional: link a published page in EmDash (Unreleased)

The separate **Projects** plugin works with published page versions, not the coupon picker above. This is a local sandbox example for EmDash 1.8.0, not a Registry install.

From a fresh [plugin source checkout](https://github.com/dinkuskit/workspace/tree/37c55af19762b4f0df48fe036e76a737ccb7812c), use the same Node version and run:

```sh
cd plugin
npm ci --ignore-scripts
npm run build
```

On a disposable local site only, follow the [sandbox configuration](https://github.com/dinkuskit/workspace/blob/37c55af19762b4f0df48fe036e76a737ccb7812c/plugin/test/site/astro.config.mjs#L7-L24). Add the default export of `plugin/dist/index.mjs` to `sandboxed` with the example's `sandboxRunner`. The plugin needs `content:read` and `content:revisions:read`. Everyone with `content:edit_any` shares these projects, so use sample pages only.

Open an already published entry in `pages`. In the editor's **Settings → Projects**, enter a **New project** name and choose **Create and add page**. In the admin's **Projects** list, check the linked title and published version date. Unpublished edits aren't included. The link stays on that version even if the page changes. It isn't a backup: if EmDash discards the revision, Workspace can no longer show it.

## Sources

- [Store and picker setup](https://github.com/dinkuskit/workspace/blob/bc5363f1b107945de05820bd6b98f27fc07b0ce7/README.md#L25-L34)
- [0.1.1 picker example](https://github.com/dinkuskit/workspace/blob/c7739cf3594a6cb77eab6abf5bbe7c8fe752c41b/test/projects.test.js#L7-L51) and [link removal checks](https://github.com/dinkuskit/workspace/blob/c7739cf3594a6cb77eab6abf5bbe7c8fe752c41b/test/resources.test.js#L26-L43)
- [Local plugin permissions](https://github.com/dinkuskit/workspace/blob/37c55af19762b4f0df48fe036e76a737ccb7812c/plugin/emdash-plugin.jsonc#L16-L27) and [published page example](https://github.com/dinkuskit/workspace/blob/37c55af19762b4f0df48fe036e76a737ccb7812c/plugin/test/plugin.test.js#L55-L98)
