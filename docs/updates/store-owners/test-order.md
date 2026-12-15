---
article: store-owners/test-order
base: sha256:2b13f484c8c7fd8c569f562ef3edafbcd5430073cd750b18f750b33548d268d2
title: "Complete and verify a test order"
summary: "Confirm a TEST payment with the provider and independently find the saved order in Commerce."
audience: "Store owners"
product: "Commerce and Payments"
version_scope: "EmDash 1.7.1; Commerce 0.9.0; Payments 0.6.0 (stable Registry; Stripe TEST)"
---

## What counts as success

Two results are required: Payments confirms a paid TEST checkout through its own provider lookup, and the matching order is saved and visible in Commerce **Orders**. A success URL, a webhook, or a status badge alone is insufficient.

## Before you start

Complete [store setup](/docs/store-owners/setup) and [publish a product](/docs/store-owners/first-product). In the store admin, open **Store > Payment settings** and check that **Payment setup** shows **Connected: Stripe test mode**. On DinkusKit.com, open the same store under **Your stores > Set up Commerce** and check that its **Payments** tab is set to **Test** ("No real money moves"). Do not proceed if either check fails.

Use a priced product and a cart with an amount to pay. A zero-total order does not exercise Stripe. This walkthrough uses Stripe TEST; see the [Payments reference](/docs/reference/payments) for the provider setup boundary.

## Place the test purchase

1. Open a product page as a shopper and press **Add to cart**. Review the item, price and quantity in the cart.
2. Continue to checkout. For a physical order use a test email and a delivery address in an allowed destination. If checkout is unavailable, verify the saved checkout settings and allowed destinations in **Store > Commerce settings** before submitting payment.
3. On Stripe's checkout page, confirm it is in TEST mode. Use card `4242 4242 4242 4242`, any future expiry date and a three-digit CVC such as `123`. Do not use a real card.
4. If Stripe returns you to the store, note the order number if shown. If the return stalls or the receipt is missing, check the same checkout below. A missing receipt does not mean the payment failed. Do not pay again just to get a receipt.

## Verify both results

1. In **Store > Payment settings**, press **Check connection** and read **Place a test order**. If it confirms a paid TEST order, compare the amount and time to the checkout you just placed. This step can show an earlier test; it does not show an order number.
2. Open **Store > Orders**, find the matching **#N (TEST)** row and choose **Inspect #N (TEST)**. The list shows **Paid** and a new unfulfilled order shows **Processing**. Check the items and total on the order. If you need to compare checkout references, open **Order record** for the **Checkout attempt** and **Provider payment** entries. Do not use an earlier paid order as evidence for this one.

| In Place a test order | What it means |
| --- | --- |
| Waiting for Stripe's payment notice to reach Payments | Stripe confirmed payment, but Payments has not received the matching notice. |
| Waiting for Commerce to save it | Payments confirmed payment, but Commerce has not acknowledged the matching order. |
| Complete, and Commerce saved it | Commerce acknowledged a saved order. Still find that order in **Orders**. |

## If the order has not appeared

Commerce registers a five-minute background check for payment notices. If **Place a test order** is still waiting, ask the site operator to verify that the host runs that scheduled work. Reloading the page does not prove the scheduler ran.

If Payments says Commerce saved the order but no matching entry appears, keep the original checkout reference and investigate the Orders handoff. Do not start another payment while the original outcome is unknown. A separate successful payment cannot tell you what happened to the first one.

Changing the provider, receiving account, or connection binding means that prior test may no longer qualify. Test the new configuration only after verifying that it is in TEST mode.

## Keep a useful test record

Record the EmDash/plugin versions, artifact identities, configured mode, non-sensitive checkout/order references, and the observed provider and Orders results. Exclude payment details, credentials, store keys, and customer data.

A completed TEST order proves this test configuration. Live payments, inventory accuracy, postage, refunds, and production readiness each require their own supported setup and evidence.

## Next step

Review the [Payments reference](/docs/reference/payments) and [troubleshooting and upgrade checks](/docs/troubleshooting) before changing the tested configuration.

## Sources

- [Payments 0.6.0 test-order contract](https://github.com/dinkuskit/payments/blob/v0.6.0/docs/test-order-check.md) and [setup screen](https://github.com/dinkuskit/payments/blob/v0.6.0/src/registry/setup.ts).
- [Commerce 0.9.0 background check](https://github.com/dinkuskit/commerce/blob/v0.9.0/src/features/checkout/background-check.ts), [payment notice handling](https://github.com/dinkuskit/commerce/blob/v0.9.0/src/features/checkout/wake.ts) and [Orders labels](https://github.com/dinkuskit/commerce/blob/v0.9.0/src/features/orders/admin/view.ts).
- [Template Store checkout](https://github.com/dinkuskit/template-store/blob/2653f842/src/features/guest-cart/GuestCheckout.astro) and [checkout return](https://github.com/dinkuskit/template-store/blob/2653f842/src/features/guest-cart/GuestCheckoutReturn.astro).
