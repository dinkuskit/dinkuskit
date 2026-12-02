import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { request, signup, startMerchantTestRuntime, stopRuntime } from './helpers/merchant-harness.mjs';
import { checkoutSettingsFixture, settingsPost } from './helpers/checkout-settings-fixture.mjs';

const box = locator => locator.boundingBox();
test('store tabs and independent settings saves work without JavaScript', { timeout: 240_000 }, async t => {
  const runtime = await startMerchantTestRuntime();
  let browser;
  try {
    const { owner, first, second, cookies } = await checkoutSettingsFixture(runtime);
    browser = await chromium.launch({ headless: true });
    for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
      t.diagnostic(`Checking ${width}px ${theme}`);
      // Reset only this synthetic fixture. Never submit settings to the hosted account.
      await settingsPost(runtime, owner, first, { action: 'checkout_settings', shipping_mode: 'free', payments_mode: 'test' });
      const context = await browser.newContext({ viewport: { width, height: 900 }, javaScriptEnabled: false, colorScheme: theme });
      context.setDefaultTimeout(10_000);
      context.setDefaultNavigationTimeout(30_000);
      try {
        await context.addCookies(cookies);
        const page = await context.newPage();
        await page.goto(`${runtime.origin}/account/sites`, { waitUntil: 'domcontentloaded' });
        const card = page.locator(`[id="store-${first}"]`);
        const other = page.locator(`[id="store-${second}"]`);
        const current = c => c.locator('.store-tabs [aria-current=page]');
        assert.equal(await current(card).innerText(), 'Shipping', 'connected Commerce defaults to Shipping');
        assert.equal(await current(other).innerText(), 'Plugins', 'without Commerce, default to Plugins');
        const ids = await page.locator('[id]').evaluateAll(es => es.map(e => e.id));
        assert.equal(new Set(ids).size, ids.length, 'multiple stores have no duplicate IDs');
        const checkLayout = async (enlarged = false) => {
          for (const label of await card.locator('.checkout-choice').all()) assert.ok((await box(label)).height >= 44);
          const nav = card.locator('.store-tabs');
          for (const link of await nav.getByRole('link').all()) {
            assert.ok((await box(link)).height >= 44, 'native links have 44px targets');
            assert.ok(new URL(await link.getAttribute('href'), runtime.origin).searchParams.get('store') === first);
          }
          const tabs = await nav.getByRole('link').all();
          assert.equal((await box(tabs[0])).y, (await box(tabs[2])).y, 'tabs never wrap');
          const bounds = await card.evaluate(e => ({ scroll: e.scrollWidth, client: e.clientWidth, left: e.getBoundingClientRect().left, right: e.getBoundingClientRect().right, viewport: innerWidth }));
          assert.ok(bounds.scroll <= bounds.client + 1 && bounds.left >= 0 && bounds.right <= bounds.viewport + 1, `card fits: ${JSON.stringify(bounds)}`);
          if (!enlarged) assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'no page overflow at default text size');
        };
        const capture = async tab => {
          if (!process.env.CHECKOUT_SETTINGS_ARTIFACT_DIR || theme !== 'light') return;
          await mkdir(process.env.CHECKOUT_SETTINGS_ARTIFACT_DIR, { recursive: true });
          await card.screenshot({ path: `${process.env.CHECKOUT_SETTINGS_ARTIFACT_DIR}/${tab}-${width}.png` });
        };
        const open = async tab => {
          await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), card.locator('.store-tabs').getByRole('link', { name: tab, exact: true }).click()]);
          assert.equal(await current(card).innerText(), tab);
          assert.equal(await current(other).innerText(), 'Plugins', 'another store retains its default');
          await checkLayout();
        };
        const save = async name => {
          await Promise.all([page.waitForNavigation({ waitUntil: 'domcontentloaded' }), card.getByRole('button', { name, exact: true }).click()]);
        };
        const json = async () => JSON.parse(await card.locator('pre code').innerText());
        const flat = card.locator('[name=shipping_amount]');
        const over = card.locator('[name=shipping_free_over]');
        assert.equal(await flat.isVisible(), false, 'Free hides irrelevant amount boxes');
        assert.equal(await card.locator('[name=payments_mode]').count(), 0, 'Shipping never submits Payments');
        await card.getByRole('radio', { name: 'Flat charge per order', exact: true }).check();
        assert.equal(await flat.isVisible(), true, 'CSS reveals Flat without JavaScript');
        assert.equal(await flat.evaluate(e => e.labels.length), 1);
        await flat.fill('5.00'); await over.fill('75.00');
        const flatBox = await box(flat), overLabel = await box(over.locator('../..'));
        assert.ok(overLabel.y >= flatBox.y + flatBox.height + 8, 'threshold follows amount on its own row');
        await flat.focus(); await page.keyboard.press('Tab');
        assert.equal(await over.evaluate(e => e === document.activeElement), true, 'keyboard amount → threshold');
        await checkLayout();
        if (width === 390) {
          await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
          await checkLayout(true);
          await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
        }
        await save('Save shipping');
        let saved = await json();
        assert.equal(saved.mode, 'test');
        assert.deepEqual(saved.shipping.amount, { currency: 'USD', minor: '500' });
        assert.deepEqual(saved.shipping.freeOver, { currency: 'USD', minor: '7500' });
        // A fresh GET proves durable read-back without resubmitting the POST.
        await page.goto(page.url(), { waitUntil: 'domcontentloaded' });
        assert.equal(await flat.inputValue(), '5.00'); assert.equal(await over.inputValue(), '75.00');
        await capture('shipping');
        await open('Payments');
        assert.equal(await card.locator('[name=shipping_mode]').count(), 0, 'Payments never submits Shipping');
        assert.equal(await card.getByRole('radio', { name: 'Test No real money moves', exact: true }).isChecked(), true);
        await capture('payments');
        const shippingBeforePayments = saved.shipping;
        // Live is a local saved preference with simulated status, never a processor operation.
        await card.getByRole('radio', { name: 'Live Takes real money once Payments is live too', exact: true }).check();
        await save('Save payments'); saved = await json();
        assert.equal(saved.mode, 'live');
        assert.deepEqual(saved.shipping, shippingBeforePayments, 'saving Payments preserves all Shipping fields and revision');
        const revision = saved.shipping.revision;
        await open('Shipping');
        await flat.fill('6.00'); await save('Save shipping'); saved = await json();
        assert.equal(saved.mode, 'live', 'saving Shipping preserves nondefault Payments mode');
        assert.equal(saved.shipping.revision, revision + 1);
        await open('Payments');
        await card.getByRole('radio', { name: 'Test No real money moves', exact: true }).check();
        await save('Save payments'); saved = await json();
        assert.equal(saved.mode, 'test'); assert.equal(saved.shipping.amount.minor, '600');
        assert.equal(saved.shipping.revision, revision + 1, 'saving Payments leaves Shipping revision unchanged');
        await open('Shipping');
        await flat.fill('five'); await save('Save shipping');
        assert.match(await card.getByRole('alert').innerText(), /Enter the flat shipping charge in dollars/);
        assert.equal(await current(card).innerText(), 'Shipping', 'validation stays on submitted tab');
        await flat.fill('6.00'); await over.fill('0'); await save('Save shipping');
        assert.match(await card.getByRole('alert').innerText(), /Enter the free-shipping amount/);
        await card.getByRole('radio', { name: 'Free shipping on every order', exact: true }).check();
        assert.equal(await flat.isVisible(), false);
        await save('Save shipping'); saved = await json();
        assert.equal(saved.shipping.mode, 'free'); assert.equal('amount' in saved.shipping, false); assert.equal('freeOver' in saved.shipping, false);
        await open('Plugins');
        assert.equal(await card.getByRole('list', { name: 'Connected plugins' }).count(), 1);
        assert.equal(await card.getByRole('button', { name: 'Disconnect Commerce', exact: true }).count(), 1);
        // store-connect-ship-on-at-setup-126: Ship has no switch; it turns on when the Ship plugin connects.
        assert.equal(await card.getByRole('button', { name: 'Turn on Ship', exact: true }).count(), 0);
        assert.match(await card.innerText(), /Ship: Off\. Press Connect or Finish setup in the Ship plugin in EmDash to turn it on\./);
        assert.equal(await card.locator('.checkout-settings').count(), 0);
        await capture('plugins');
        // Unknown links fall back per store; they neither reveal another store nor write settings.
        await page.goto(`${runtime.origin}/account/sites?store=unknown&tab=shipping`);
        assert.equal(await current(card).innerText(), 'Shipping'); assert.equal(await current(other).innerText(), 'Plugins');
      } finally { await context.close(); }
    }
  } finally { await browser?.close(); await stopRuntime(runtime); }
});

test('staff with store-view access land on connected plugin status, not owner-only settings', { timeout: 180_000 }, async t => {
  const runtime = await startMerchantTestRuntime();
  let browser;
  try {
    const { owner, first } = await checkoutSettingsFixture(runtime);
    const { jar: staff } = await signup(runtime, 'store-viewer@example.com');
    const organizationId = (await (await request(runtime, owner, '/api/account/organizations')).json()).organizations[0].organizationId;
    const post = (jar, path, fields) => request(runtime, jar, path, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
      body: new URLSearchParams({ organization_id: organizationId, ...fields }),
    });
    const email = 'store-viewer@example.com';
    assert.equal((await post(owner, '/api/account/memberships', { action: 'add_member', email })).headers.get('location'), '/account?staff=added');
    assert.equal((await post(owner, '/api/account/memberships', { action: 'set_permissions', email, permission: 'site:view' })).headers.get('location'), '/account?staff=saved');
    assert.equal((await post(staff, '/api/account/organizations', { action: 'select' })).status, 303);
    const staffSettings = await settingsPost(runtime, staff, first, { action: 'shipping_settings', shipping_mode: 'free' });
    assert.equal(staffSettings.status, 403, 'site:view does not authorize writes');
    browser = await chromium.launch({ headless: true });
    const results = [];
    for (const width of [1440, 390]) for (const theme of ['light', 'dark']) {
      const context = await browser.newContext({ viewport: { width, height: 900 }, javaScriptEnabled: false, colorScheme: theme });
      try {
        await context.addCookies([...staff.values()].map(pair => {
          const eq = pair.indexOf('=');
          return { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: runtime.origin };
        }));
        const page = await context.newPage();
        const card = page.locator(`[id="store-${first}"]`);
        const opts = { waitUntil: 'domcontentloaded', timeout: 15_000 };
        const destination = `${runtime.origin}/account/sites`;
        await page.goto(`${runtime.origin}/account`, opts);
        await page.getByRole('main').getByRole('link', { name: 'Your stores', exact: true }).press('Enter');
        await page.waitForURL(destination);
        const statusHeading = await page.getByRole('heading', { name: 'Store connections', exact: true }).isVisible();
        t.diagnostic(`staff heading at ${width}px ${theme}: ${statusHeading ? 'Store connections' : 'not shown'}`);
        if (process.env.STORE_VIEW_PROOF_DIR) {
          await mkdir(process.env.STORE_VIEW_PROOF_DIR, { recursive: true });
          await card.screenshot({ path: `${process.env.STORE_VIEW_PROOF_DIR}/staff-${width}-${theme}.png`, mask: [card.locator('.store-id code')] });
        }
        for (const route of ['', `?store=${first}&tab=shipping`, `?store=${first}&tab=payments`]) {
          if (route) assert.equal((await page.goto(destination + route, opts)).status(), 200);
          results.push({ width, theme, view: !route ? 'default' : route.endsWith('shipping') ? 'shipping link' : 'payments link',
            commerceConnected: await card.getByRole('list', { name: 'Connected plugins' }).getByText(/^Commerce plugin: connected /).isVisible(),
            shipOff: await card.getByRole('list', { name: 'Services' }).getByText('Ship: Off.', { exact: true }).isVisible(),
            setupInstructions: await card.getByText(/Press Connect/i).count(),
            ownerTabs: await card.locator('.store-tabs').count(),
            writeButtons: await card.getByRole('button').count(), statusHeading,
            overflow: await page.evaluate(() => Math.max(0, document.documentElement.scrollWidth - innerWidth)),
          });
        }
      } finally { await context.close(); }
    }
    for (const entry of results) t.diagnostic(JSON.stringify(entry));
    for (const entry of results) assert.deepEqual(entry, { ...entry, commerceConnected: true, shipOff: true, setupInstructions: 0, ownerTabs: 0, writeButtons: 0, statusHeading: true, overflow: 0 });
  } finally { await browser?.close(); await stopRuntime(runtime); }
});
