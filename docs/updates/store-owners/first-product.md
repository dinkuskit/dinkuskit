---
article: store-owners/first-product
base: sha256:6569bb6d93f8c07a0a68fc552a85b28cdb33fc9456c113405cfbeba7a9892df6
title: "Add your first product"
summary: "Create a simple product, save its price and availability, and check what a customer sees."
audience: "Store owners"
product: "Commerce"
version_scope: "Commerce 0.8.0 (stable Registry), verified on EmDash 1.4.0; manual availability"
---

## What you will finish

One simple product with a saved price and manual availability, on a published product page that customers can see. You do not need Inventory for this walkthrough.

## Before you start

Start with a store that already has Commerce installed, a **Products** content type, and a storefront that reads Commerce's public catalog. The site also needs a publish check that puts the product on sale when its page is published. If you still need to connect the store, see [store setup](/docs/store-owners/setup). Older setup instructions may describe a Commerce product field on the page; for this walkthrough, Commerce 0.8.0 saves the product-to-page link itself.

## Make the product page and save its price

1. In the EmDash sidebar, open **Products**. Create a page titled **Sample postcard** and press the page's **Save** to create a Draft.
2. Open **Dinkus Commerce** beside the saved draft. On a phone, open the editor's **Settings** first. The panel says “Save makes the product as a Draft.” Enter `12.00` in **Regular** and leave **Sale** blank. Leave **SKU** blank to generate one, or enter an unused SKU such as `DOCS-POSTCARD-01`.
3. Choose **In stock** for **Stock status** and select **Physical** for this sample. Enter **Weight (oz)** if your shipping setup needs it. With manual availability, the status is a choice, not a quantity count.
4. Press **Save** inside **Dinkus Commerce**. Check that **Pricing & stock** shows the saved Regular price. You do not need to save the page again to link the product.

If Commerce refuses the price, correct it in **Dinkus Commerce** and save again before publishing. A blank Regular price leaves the product off the shop; it does not make it free. For a photo, use the separate **Product image & gallery** panel. Leave variants and identifiers for later.

## Publish to put it on sale

The product is a Draft and cannot be bought yet. Close **Settings** if it covers the editor, choose **Publish** or **Publish now** on the page, and confirm with **Publish now**. The store's publish check puts the product on sale, and the panel shows **On sale**. Unpublishing or deleting the page takes it off the shop again.

To retire a product, press **Move to Trash** on its page. The product leaves the shop, its old address answers "not found", and past orders keep it. To sell it again, open **Products**, choose the **Trash** tab, open **Actions** on the page and press **Restore**. The page comes back as a Draft, and publishing it puts the product back on sale.

## Check the storefront

Open the public store as a customer. Find the product by its name and confirm its price and availability. Check the product page and cart, not just the admin. A page can take a short moment to appear right after it is published.

A saved admin product is not proof of publication. Confirm the storefront reads the installed public catalog and does not show stale sample content. If the product is visible but cannot be bought, check checkout readiness separately rather than changing its price or stock.

## If the product is missing

Check that the page is published, **Regular** is saved, and the panel says **On sale**. **Published: off the shop** means the price is missing. If the product still says Draft after you publish the page, ask your developer to check that the site's publish check supports the installed Commerce release. If the panel says **On sale** but the product is missing, check that the storefront uses the correct Commerce installation.

## Next step

[Complete and verify a test order](/docs/store-owners/test-order). Use the [Commerce reference](/docs/reference/commerce) for product identity and pricing rules.

## Sources

- [Commerce 0.8.0 product panel forms and labels](https://github.com/dinkuskit/commerce/blob/v0.8.0/src/admin/products.ts) and [product screen and states](https://github.com/dinkuskit/commerce/blob/v0.8.0/docs/implementation/one-product-screen.md).
- [Commerce 0.8.0 public catalog](https://github.com/dinkuskit/commerce/blob/v0.8.0/src/features/catalog/public.ts) and [price rules](https://github.com/dinkuskit/commerce/blob/v0.8.0/src/features/catalog/price.ts).
- [Template Store publish check with Commerce 0.8.0](https://github.com/dinkuskit/template-store/blob/f36abc174e8897100f2286d054b2a49cb3da5b32/FEATURE_MAP.md).
