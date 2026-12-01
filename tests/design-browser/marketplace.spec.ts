import { expect, test, type Page } from '@playwright/test';
import type { CustomerCheckoutQuote } from '@/lib/marketplace/checkout-contract';
import { checkoutRecoveryKey } from '@/lib/marketplace/checkout-storage';
import { BASKET_STORAGE_KEY } from '@/lib/marketplace/basket-storage';
import { formatCharge } from '@/lib/pricing/currency';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';

for (const width of [390, 1440]) {
  for (const digital of [false, true]) {
    test(`accepted GBP order details at ${width}px (digital-only: ${digital})`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 1000 });
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.goto(`/tests/browser-fixtures/marketplace.html?order${digital ? '&digital' : ''}`);
      await expect(page.getByRole('heading', { name: 'The accepted moon', exact: true })).toHaveCount(digital ? 1 : 2);
      await expect(page.getByText('1 personal digital license', { exact: true })).toBeVisible();
      await expect(page.getByText('Zoë · Edition 2', { exact: true }).first()).toBeVisible();
      await expect(page.getByRole('region', { name: 'Accepted charge' })).toContainText(formatCharge(digital ? 199 : 1039, 'GBP'));
      if (digital) await expect(page.getByRole('region', { name: 'Marketplace shipping' })).toHaveCount(0);
      else await expect(page.getByRole('region', { name: 'Marketplace shipping' })).toContainText('Émilie Buyer');
      await expect(page.getByRole('button', { name: /pay|download/i })).toHaveCount(0);
      expect(await page.locator('main').innerText()).not.toMatch(/HUF|private\/|commissionPence|Changed newer edition/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(errors).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`order-${digital ? 'digital' : 'mixed'}-${width}.png`), fullPage: true });
    });
  }
  test(`read-only marketplace admin order at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tests/browser-fixtures/marketplace.html?order-admin&digital');
    await expect(page.getByText('Read-only marketplace order.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Update', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Payment history', exact: true })).toHaveCount(0);
    await page.getByText('Accepted items, shipping, and license', { exact: true }).click();
    await expect(page.getByRole('heading', { name: 'The accepted moon', exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Marketplace shipping' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`order-admin-${width}.png`), fullPage: true });
  });
  test(`identifier-only product selection and public basket display at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const physical = { listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'PHYSICAL', quantity: 3 };
    const digital = { ...physical, format: 'DIGITAL', quantity: 1 };
    await page.route('**/api/shop/basket', async route => {
      const input = route.request().postDataJSON();
      expect(Object.keys(input).sort()).toEqual(['lines', 'version']);
      for (const line of input.lines) expect(Object.keys(line).sort()).toEqual(['format', 'listingId', 'quantity', 'versionId']);
      await route.fulfill({ json: { lines: input.lines.map((selection: typeof physical) => ({ selection, product: {
        id: 'fixture-listing', versionId: 'fixture-edition', slug: 'lantern-and-sea', title: 'The Lantern and the Sea',
        author: 'Émilie', edition: 1, prices: { currency: 'GBP', physical: { singleCopyPence: 300 }, digital: { licensePence: 199 } },
      } })) } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?basket');
    await page.getByLabel('Copies', { exact: true }).fill('3');
    await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
    await page.getByLabel('Choose a format').selectOption('DIGITAL');
    await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
    await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'The Lantern and the Sea', exact: true })).toHaveCount(2);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), BASKET_STORAGE_KEY)).toEqual({ version: 1, lines: [digital, physical] });
    await expect(page.getByText('License display price: £1.99', { exact: true })).toBeVisible();
    await expect(page.getByText('Single-copy display price: £3.00', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Checkout unavailable' })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`basket-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: 'Remove The Lantern and the Sea PDF' }).click();
    await expect(page.getByRole('heading', { name: 'The Lantern and the Sea', exact: true })).toHaveCount(1);
    expect(errors).toEqual([]);
  });
  test(`author consent, error recovery, and layout at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    let requests = 0;
    await page.route('**/api/marketplace/listings/fixture-listing', async route => {
      requests++;
      expect(route.request().postDataJSON()).toEqual({ action: 'SUBMIT', data: { expectedRevision: 7, policyId: 'fixture-policy', policyDigest: 'a'.repeat(64), accepted: true } });
      await route.fulfill({ status: 409, json: { error: 'The listing changed. Reload before continuing.' } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html');
    await expect(page.getByRole('heading', { name: 'Your bookshop listing' })).toBeVisible();
    const consent = page.getByRole('checkbox', { name: /I have read/ });
    const submit = page.getByRole('button', { name: 'Request commercial review' });
    await expect(submit).toBeDisabled(); await consent.check(); await expect(submit).toBeEnabled();
    await page.getByLabel('Public title', { exact: true }).fill('Changed title');
    await expect(consent).not.toBeChecked(); await expect(consent).toBeDisabled();
    await page.getByLabel('Public title', { exact: true }).fill('The Lantern and the Sea');
    await consent.check(); await submit.click();
    await expect(page.getByRole('status')).toContainText('The listing changed. Reload before continuing.');
    expect(requests).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`author-${width}.png`), fullPage: true });
  });
  test(`administrator confirmation and unknown-outcome lock at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    let requests = 0;
    await page.route('**/api/admin/marketplace', async route => {
      requests++;
      expect(route.request().postDataJSON()).toEqual({ action: 'REVIEW', listingId: 'fixture-listing', data: { expectedRevision: 7, decision: 'DISABLE', reason: 'Synthetic rights review' } });
      await route.fulfill({ status: 503, json: { error: 'Response cannot be confirmed' } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?admin');
    const confirm = page.getByRole('checkbox', { name: /I have checked/ });
    const save = page.getByRole('button', { name: 'Record review', exact: true });
    await expect(save).toBeDisabled();
    await page.getByLabel('Review evidence and explanation').fill('Synthetic rights review');
    await confirm.check(); await expect(save).toBeEnabled();
    await page.getByRole('combobox', { name: 'Decision', exact: true }).selectOption('DISABLE');
    await expect(confirm).not.toBeChecked(); await expect(save).toBeDisabled();
    await confirm.check(); await save.click();
    await expect(page.getByText(/Reload and reconcile before retrying/)).toBeVisible();
    await expect(save).toBeDisabled(); await expect(page.getByRole('button', { name: 'Reload current state' })).toBeEnabled();
    expect(requests).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`admin-${width}.png`), fullPage: true });
  });
}
test('blocked browser storage never reports successful product selection', async ({ page }) => {
  await page.addInitScript(key => {
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (name, value) {
      if (name === key) throw new DOMException('Storage blocked', 'QuotaExceededError');
      return setItem.call(this, name, value);
    };
  }, BASKET_STORAGE_KEY);
  await page.goto('/tests/browser-fixtures/marketplace.html?basket');
  await page.getByRole('button', { name: 'Add to basket', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('could not be saved');
  await expect(page.getByText('Saved to your basket on this browser.', { exact: false })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your basket is empty.' })).toBeVisible();
});

test('release gates still allow withdrawal but never author reactivation of disabled listings', async ({ page }) => {
  await page.goto('/tests/browser-fixtures/marketplace.html?disabled');
  await expect(page.getByRole('button', { name: 'Save as a new draft revision' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Withdraw from the shop' })).toBeEnabled();
  await page.goto('/tests/browser-fixtures/marketplace.html?status=DISABLED');
  await expect(page.getByRole('button', { name: 'Withdraw from the shop' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Request commercial review' })).toBeDisabled();
});

// Production shelf and native error markup; controlled HTTP bytes, not live storage acceptance.
for (const width of [390, 1440]) {
  test(`purchased edition native files and license at ${width}px`, async ({ page, context, request }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const apiRequests: string[] = []; context.on('request', req => { if (req.url().includes('/api/purchases/')) apiRequests.push(req.url()); });
    await page.goto('/tests/browser-fixtures/marketplace.html?purchases');
    await expect(page.getByRole('heading', { name: 'My Purchases', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'The accepted moon', exact: true })).toBeVisible();
    await expect(page.getByText('Edition 2', { exact: true })).toBeVisible();
    await expect(page.getByText('Includes print/fold PDF and reading PDF.', { exact: true })).toBeVisible();
    expect(apiRequests).toEqual([]);
    await page.getByText('Your personal-use license', { exact: true }).click();
    await expect(page.locator('details')).toContainText('personal');
    const manifest = await (await request.get('/fixtures/download-manifest')).json();
    for (const kind of ['print', 'reading'] as const) {
      const link = page.getByRole('link', { name: kind === 'print' ? /Download print\/fold PDF of/ : /Download reading PDF of/ });
      await expect(link).toHaveAttribute('href', `/api/purchases/purchased-moon/downloads?kind=${kind}`);
      await expect(link).toHaveAttribute('target', '_blank'); await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      expect(await link.getAttribute('download')).toBeNull();
      const pending = page.waitForEvent('download'); await link.click(); const download = await pending;
      const path = info.outputPath(`purchased-${kind}-${width}.pdf`); await download.saveAs(path);
      expect(await download.failure()).toBeNull(); expect(download.suggestedFilename()).toBe(`purchased-moon-${kind}.pdf`);
      const bytes = await readFile(path); expect(bytes.length).toBe(manifest[kind].bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(manifest[kind].sha256);
      expect((await PDFDocument.load(bytes)).getPageCount()).toBe(kind === 'print' ? 1 : 8);
    }
    expect(apiRequests).toHaveLength(2);
    expect(await page.locator('main').innerText()).not.toMatch(/private\/|publications\/|commissionPence|Changed newer edition|saved successfully/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`purchases-${width}.png`), fullPage: true });
  });
  for (const mode of ['content-hold', 'payment-hold', 'print-only', 'empty', 'unavailable']) {
    test(`purchases ${mode} truthful state at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/tests/browser-fixtures/marketplace.html?purchases&purchaseCase=${mode}`);
      await expect(page.getByRole('heading', { name: 'My Purchases', exact: true })).toBeVisible();
      const links = page.getByRole('link', { name: /Download .*PDF of/ });
      if (mode.endsWith('hold')) {
        await expect(page.getByRole('status')).toContainText(mode === 'content-hold' ? 'Edition under content review' : 'Payment review hold');
        await expect(links).toHaveCount(0); await expect(page.getByRole('link', { name: 'Contact support' })).toBeVisible();
      } else if (mode === 'print-only') {
        await expect(links).toHaveCount(1); await expect(page.getByText(/No reading PDF was included/)).toBeVisible();
      } else if (mode === 'empty') await expect(page.getByRole('heading', { name: 'No digital purchases yet' })).toBeVisible();
      else { await expect(page.getByRole('alert')).toContainText('No download access is confirmed'); await expect(page.getByRole('link', { name: 'Retry purchases' })).toBeVisible(); }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`purchases-${mode}-${width}.png`), fullPage: true });
    });
  }
}
for (const mode of ['error', 'unauthenticated', 'missing']) {
  test(`purchased native ${mode} error opens visibly without a success claim`, async ({ page, context, request }, info) => {
    await request.post('/fixtures/reset');
    await page.goto(`/tests/browser-fixtures/marketplace.html?purchases&purchaseCase=${mode}`);
    const pending = context.waitForEvent('page'); await page.getByRole('link', { name: /Download print\/fold PDF of/ }).click();
    const errorPage = await pending;
    await expect(errorPage.getByRole('heading', { name: 'PDF unavailable', exact: true })).toBeVisible();
    await expect(errorPage.getByText('No completed download is confirmed.', { exact: false })).toBeVisible();
    await expect(errorPage.getByRole('link', { name: 'Retry PDF request' })).toHaveAttribute('href', '/api/purchases/purchased-moon/downloads?kind=print');
    if (mode === 'unauthenticated') await expect(errorPage.getByRole('link', { name: 'Sign in', exact: true })).toBeVisible();
    await errorPage.screenshot({ path: info.outputPath(`purchases-native-${mode}.png`), fullPage: true });
    if (mode === 'error') {
      await request.post('/fixtures/recover'); const download = errorPage.waitForEvent('download');
      await errorPage.getByRole('link', { name: 'Retry PDF request' }).click();
      const file = await download; await file.saveAs(info.outputPath('purchases-retry.pdf')); expect(await file.failure()).toBeNull();
    }
  });
}

// HTTP contracts are synthetic here; PostgreSQL suites verify actual acceptance.
async function seedCheckout(page: Page, quote: CustomerCheckoutQuote) {
  const lines = quote.lines.map(({ listingId, versionId, format, quantity }) => ({ listingId, versionId, format, quantity }));
  await page.addInitScript(({ key, lines }) => { if (!localStorage.getItem(key)) localStorage.setItem(key, JSON.stringify({ version: 1, lines })); }, { key: BASKET_STORAGE_KEY, lines });
}
async function fillCheckout(page: Page, digital = false) {
  await page.getByRole('checkbox', { name: /billing\/tax/ }).check();
  if (!digital) {
    await page.getByLabel('Recipient name', { exact: true }).fill('Émilie Buyer');
    await page.getByLabel('Address line 1', { exact: true }).fill('1 Synthetic Road');
    await page.getByLabel('Town or city', { exact: true }).fill('London');
    await page.getByLabel('UK postcode', { exact: true }).fill('SW1A 1AA');
  }
  await page.getByRole('button', { name: 'Request itemized quote' }).click();
}
for (const width of [390, 1440]) {
  for (const digital of [false, true]) {
    test(`explicit itemized checkout to original order at ${width}px (digital-only: ${digital})`, async ({ page, request }, info) => {
      const { quote } = await (await request.get(`/fixtures/checkout-quote${digital ? '?digital' : ''}`)).json();
      await page.setViewportSize({ width, height: 1000 }); await seedCheckout(page, quote);
      const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      const calls: string[] = [];
      await page.route('**/api/marketplace/quotes', async route => {
        calls.push('preview'); const input = route.request().postDataJSON();
        expect(Object.keys(input).sort()).toEqual(['basket', 'billingCountry', 'code', 'shippingAddress']);
        expect(input.billingCountry).toBe('GB'); expect(input.shippingAddress).toEqual(digital ? null : { name: 'Émilie Buyer', line1: '1 Synthetic Road', line2: null, city: 'London', region: null, postcode: 'SW1A 1AA', country: 'GB' });
        await route.fulfill({ json: { quote } });
      });
      await page.route('**/api/marketplace/checkout', async route => {
        calls.push('accept'); const body = route.request().postDataJSON();
        expect(Object.keys(body).sort()).toEqual(['acceptTerms', 'licenseVersion', 'quoteId', 'requestKey']);
        expect(body).toMatchObject({ quoteId: quote.id, acceptTerms: true, licenseVersion: 'personal-use-v1' });
        expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), checkoutRecoveryKey('independent-buyer'))).toEqual(body);
        await route.fulfill({ status: 201, json: { order: { id: 'sealed-order' }, created: true } });
      });
      await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); expect(calls).toEqual([]);
      await fillCheckout(page, digital);
      await expect(page.getByRole('heading', { name: 'The accepted moon', exact: true })).toHaveCount(digital ? 1 : 2);
      await expect(page.getByText(/Included: print\/fold PDF, reading PDF/)).toBeVisible();
      await expect(page.getByRole('region', { name: 'Review quote' })).toContainText(formatCharge(quote.chargePence, 'GBP'));
      const accept = page.getByRole('button', { name: 'Accept quote and create order' }); await expect(accept).toBeDisabled();
      await page.getByRole('checkbox', { name: /I accept this itemized/ }).check(); await expect(accept).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      expect(await page.locator('main').innerText()).not.toMatch(/private\/|commissionPence|HUF|Changed newer edition/);
      await page.screenshot({ path: info.outputPath(`checkout-${digital ? 'digital' : 'mixed'}-${width}.png`), fullPage: true });
      await accept.click(); await expect(page.getByRole('heading', { name: 'Your order is recorded.' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Open original order and payment status' })).toHaveAttribute('href', '/dashboard/orders/sealed-order');
      expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).lines, BASKET_STORAGE_KEY)).toEqual([]);
      expect(calls).toEqual(['preview', 'accept']); expect(errors).toEqual([]);
    });
  }
  test(`checkout expiry prevents acceptance at ${width}px`, async ({ page, request }) => {
    const { quote } = await (await request.get('/fixtures/checkout-quote?digital&expired')).json(); await seedCheckout(page, quote); await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/marketplace/quotes', route => route.fulfill({ json: { quote } }));
    await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); await fillCheckout(page, true);
    await expect(page.getByRole('status')).toContainText('This quote expired'); await expect(page.getByRole('button', { name: 'Accept quote and create order' })).toBeDisabled();
  });
  test(`unsupported checkout destination keeps contact and basket at ${width}px`, async ({ page, request }) => {
    const { quote } = await (await request.get('/fixtures/checkout-quote')).json(); await seedCheckout(page, quote); await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/marketplace/quotes', route => route.fulfill({ status: 422, json: { error: 'This postcode requires a manual quote.', code: 'MANUAL_QUOTE_REQUIRED' } }));
    await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); await fillCheckout(page);
    await expect(page.getByRole('alert')).toContainText('manual quote'); await expect(page.getByRole('link', { name: 'Request a manual quote' })).toHaveAttribute('href', '/contact?topic=other');
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).lines.length, BASKET_STORAGE_KEY)).toBe(2);
  });
  test(`ambiguous checkout recovers identical consent after reload at ${width}px`, async ({ page, request }, info) => {
    const { quote } = await (await request.get('/fixtures/checkout-quote?digital')).json(); await seedCheckout(page, quote); await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/marketplace/quotes', route => route.fulfill({ json: { quote } }));
    const requests: unknown[] = [];
    await page.route('**/api/marketplace/checkout', async route => {
      requests.push(route.request().postDataJSON());
      await route.fulfill(requests.length === 1 ? { status: 503, json: { error: 'Original response uncertain.' } } : { json: { order: { id: 'original-order' }, created: false } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); await fillCheckout(page, true);
    await page.getByRole('checkbox', { name: /I accept this itemized/ }).check(); await page.getByRole('button', { name: 'Accept quote and create order' }).click();
    await expect(page.getByRole('alert')).toContainText('uncertain'); await page.goto('/tests/browser-fixtures/marketplace.html?checkout&disabled');
    await expect(page.getByRole('button', { name: 'Request itemized quote' })).toHaveCount(0); await expect(page.getByRole('button', { name: 'Recover original request' })).toBeEnabled();
    await page.screenshot({ path: info.outputPath(`checkout-recovery-${width}.png`), fullPage: true });
    await page.getByRole('button', { name: 'Recover original request' }).click(); await expect(page.getByRole('heading', { name: 'Your order is recorded.' })).toBeVisible();
    expect(requests).toHaveLength(2); expect(requests[1]).toEqual(requests[0]);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!).lines.length, BASKET_STORAGE_KEY)).toBe(1);
  });
  test(`changed browser basket cannot accept an old quote at ${width}px`, async ({ page, request }) => {
    const { quote } = await (await request.get('/fixtures/checkout-quote?digital')).json(); await seedCheckout(page, quote); await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/marketplace/quotes', route => route.fulfill({ json: { quote } }));
    await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); await fillCheckout(page, true);
    await page.evaluate(key => { localStorage.setItem(key, JSON.stringify({ version: 1, lines: [{ listingId: 'other', versionId: 'other-edition', format: 'DIGITAL', quantity: 1 }] })); dispatchEvent(new StorageEvent('storage', { key })); }, BASKET_STORAGE_KEY);
    await expect(page.getByText('Your selections changed. Request and review a fresh quote.')).toBeVisible(); await expect(page.getByRole('button', { name: 'Accept quote and create order' })).toHaveCount(0);
  });
  test(`blocked checkout recovery write never sends acceptance at ${width}px`, async ({ page, request }) => {
    const { quote } = await (await request.get('/fixtures/checkout-quote?digital')).json(); await seedCheckout(page, quote); await page.setViewportSize({ width, height: 1000 });
    await page.route('**/api/marketplace/quotes', route => route.fulfill({ json: { quote } }));
    let calls = 0; await page.route('**/api/marketplace/checkout', async route => { calls++; await route.abort(); });
    await page.goto('/tests/browser-fixtures/marketplace.html?checkout'); await fillCheckout(page, true);
    await page.evaluate(() => { const set = Storage.prototype.setItem; Storage.prototype.setItem = function (key, value) { if (key.startsWith('titchybook:marketplace-acceptance:')) throw new Error('Fixture write blocked'); return set.call(this, key, value); }; });
    await page.getByRole('checkbox', { name: /I accept this itemized/ }).check(); await page.getByRole('button', { name: 'Accept quote and create order' }).click();
    await expect(page.getByRole('alert')).toContainText('No new request was sent'); expect(calls).toBe(0);
  });
}
// Synthetic HTTP finance journeys; real authorization and accounting use PostgreSQL tests.
for (const width of [390, 1440]) {
  test(`author finance ledger and unavailable state at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const calls: string[] = []; page.on('request', request => { if (request.url().includes('/api/')) calls.push(request.url()); });
    await page.goto('/tests/browser-fixtures/marketplace.html?earnings');
    await expect(page.getByRole('heading', { name: 'My Earnings', exact: true })).toBeVisible();
    await expect(page.getByText('£90,071,992,547,409,931.23', { exact: true })).toBeVisible();
    await expect(page.getByText('−£0.10', { exact: true })).toBeVisible();
    await expect(page.getByText(/Version synthetic-sold-edition/)).toBeVisible();
    expect(await page.locator('main').innerText()).not.toMatch(/re_synthetic|original-payout-key|private\/|providerRequest/);
    expect(calls).toEqual([]); expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`earnings-${width}.png`), fullPage: true });
    await page.goto('/tests/browser-fixtures/marketplace.html?earnings&unavailable');
    await expect(page.getByRole('alert')).toContainText('No balance is confirmed');
    await expect(page.getByText('£0.00', { exact: true })).toHaveCount(0);
  });
  test(`admin finance external accounting stays separate from refund issuance at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    const calls: unknown[] = [];
    await page.route('**/api/admin/marketplace/finance', async route => {
      calls.push(route.request().postDataJSON()); await route.fulfill({ json: { id: 'synthetic-external', status: 'SUCCEEDED', created: true } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance');
    await expect(page.getByRole('heading', { name: 'Finance desk', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reserve an itemized refund', exact: true })).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Reconcile this refund canonically', exact: true })).toBeDisabled();
    await expect(page.getByText(/allocated commission \(not posted\)/)).toBeVisible();
    await expect(page.getByText(/Synthetic unknown transfer/)).toBeVisible(); expect(calls).toEqual([]);
    const form = page.getByRole('form', { name: 'Account for an external refund' });
    await form.getByLabel(/Refund pence/).fill('3');
    await form.getByLabel('Reason and review reference').fill('Reviewed synthetic external refund');
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Account for an external refund', exact: true }).click();
    await expect(form.getByRole('status')).toContainText('SUCCEEDED');
    expect(calls).toEqual([{ action: 'EXTERNAL_REFUND', orderId: 'synthetic-order', confirmed: true, data: {
      providerRefundId: 're_synthetic_external', fingerprint: 'a'.repeat(64), reason: 'Reviewed synthetic external refund',
      allocation: { mode: 'ITEMS', lines: [{ orderItemId: 'synthetic-digital-item', grossPence: 3, canceledQuantity: 0 }], shippingPence: 0 },
    } }]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`finance-order-${width}.png`), fullPage: true });
  });
  test(`canonical dispute loss confirmation and exact recovery at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 }); const calls: string[] = [];
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.route('**/api/admin/marketplace/finance', async route => {
      calls.push(route.request().postData()!);
      await route.fulfill(calls.length === 1 ? { status: 503, json: { error: 'Synthetic accounting response uncertain' } }
        : { json: { id: 'synthetic-original-loss', status: 'RECORDED', created: false } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance');
    const form = page.getByRole('form', { name: 'Account for a canonical dispute loss' });
    const submit = form.getByRole('button', { name: 'Account for a canonical dispute loss', exact: true });
    await expect(submit).toBeDisabled(); expect(calls).toEqual([]);
    await expect(form.getByRole('option', { name: /dp_synthetic_open/ })).toHaveCount(0);
    await form.getByLabel(/Loss pence/).fill('3');
    await form.getByLabel('Reason and review reference').fill('Reviewed synthetic original loss attribution');
    await form.getByRole('checkbox').check(); await form.getByLabel(/Loss pence/).fill('2');
    await expect(submit).toBeDisabled(); await form.getByLabel(/Loss pence/).fill('3');
    await form.getByRole('checkbox').check(); await submit.click();
    await expect(form.getByRole('status')).toContainText('may be ambiguous');
    await expect(form.getByLabel(/Loss pence/)).toBeDisabled();
    const retry = form.getByRole('button', { name: 'Retry original accounting request' }); await expect(retry).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`dispute-loss-recovery-${width}.png`), fullPage: true });
    await form.getByRole('checkbox').check(); await retry.click();
    await expect(form.getByRole('status')).toContainText('RECORDED');
    expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
    expect(JSON.parse(calls[0])).toEqual({ action: 'DISPUTE_LOSS', orderId: 'synthetic-order', confirmed: true, data: {
      providerDisputeId: 'dp_synthetic_lost', fingerprint: 'a'.repeat(64), reason: 'Reviewed synthetic original loss attribution',
      allocation: { mode: 'ITEMS', lines: [{ orderItemId: 'synthetic-digital-item', grossPence: 3, canceledQuantity: 0 }], shippingPence: 0 } } });
    await expect(page.getByRole('region', { name: 'Retained dispute losses' })).toContainText('no recovery or hold release is inferred');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
  });
  for (const kind of ['paid', 'unpaid'] as const) {
    test(`cancellation ${kind} confirmation and exact recovery at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 1000 });
      const calls: string[] = [], errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/admin/marketplace/finance', async route => {
        calls.push(route.request().postData()!);
        await route.fulfill(calls.length === 1 ? { status: 503, json: { error: 'Synthetic cancellation response uncertain' } }
          : { json: { id: 'synthetic-original-cancellation', status: kind === 'paid' ? 'PAID_REFUND_REQUESTED' : 'UNPAID_CLOSED',
            refundId: kind === 'paid' ? 'synthetic-linked-refund' : null, created: false } });
      });
      await page.goto(`/tests/browser-fixtures/marketplace.html?finance&cancellation=${kind}`);
      const title = kind === 'paid' ? 'Request paid cancellation with refund reservation' : 'Close unstarted unpaid issuance';
      const form = page.getByRole('form', { name: title }), submit = form.getByRole('button', { name: title, exact: true });
      await expect(submit).toBeDisabled(); expect(calls).toEqual([]);
      if (kind === 'paid') {
        await form.getByLabel(/Refund pence/).fill('999'); await form.getByLabel(/Canceled units/).fill('1');
        await expect(page.getByRole('region', { name: 'Separate cancellation workflow' })).toContainText('Order history: SHIPPED');
      } else {
        await expect(page.getByRole('button', { name: 'Reserve an itemized refund', exact: true })).toHaveCount(0);
        await expect(form.getByLabel(/Refund pence/)).toHaveCount(0);
      }
      await form.getByLabel('Reason and review reference').fill('Synthetic reviewed cancellation reason');
      await form.getByRole('checkbox').check(); await form.getByLabel('Reason and review reference').fill('Synthetic exact cancellation review');
      await expect(submit).toBeDisabled(); await form.getByRole('checkbox').check(); await submit.click();
      await expect(form.getByRole('status')).toContainText('may be ambiguous');
      await expect(form.getByLabel('Reason and review reference')).toBeDisabled();
      const retry = form.getByRole('button', { name: 'Retry original cancellation request' }); await expect(retry).toBeDisabled();
      await page.screenshot({ path: info.outputPath(`cancellation-${kind}-recovery-${width}.png`), fullPage: true });
      await form.getByRole('checkbox').check(); await retry.click();
      await expect(form.getByRole('status')).toContainText(kind === 'paid' ? 'No money transfer or shipping change is confirmed' : 'No money was returned');
      expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
      const body = JSON.parse(calls[0]);
      expect(body).toMatchObject({ action: 'CANCEL_ORDER', confirmed: true, orderId: 'synthetic-order',
        data: { kind: kind === 'paid' ? 'PAID_REFUND_REQUESTED' : 'UNPAID_CLOSED', reason: 'Synthetic exact cancellation review' } });
      expect(body.data.requestKey).toMatch(/^[a-f0-9-]{36}$/);
      if (kind === 'paid') expect(body.data.lines).toEqual([{ orderItemId: 'synthetic-digital-item', grossPence: 999, canceledQuantity: 1 }]);
      else expect(body.data).not.toHaveProperty('lines');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    });
  }
  test(`cancellation started refusal and retained outcomes at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const calls: string[] = []; page.on('request', request => { if (request.url().includes('/api/')) calls.push(request.url()); });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&cancellation=started');
    await expect(page.getByRole('button', { name: 'Close unstarted unpaid issuance', exact: true })).toBeDisabled();
    await expect(page.getByText(/Started or ambiguous provider requests require separate closing/)).toBeVisible();
    expect(calls).toEqual([]);
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&cancellation=failed');
    const history = page.getByRole('region', { name: 'Retained cancellation intents' });
    await expect(history).toContainText('synthetic-failed-linked-refund · FAILED');
    await expect(page.getByRole('region', { name: 'Separate cancellation workflow' })).toContainText('Order history: SHIPPED');
    await expect(history).toContainText('shipping history is unchanged');
    await page.screenshot({ path: info.outputPath(`cancellation-retained-${width}.png`), fullPage: true });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&cancellation=closed');
    await expect(page.getByRole('region', { name: 'Retained cancellation intents' })).toContainText('No refund or transfer is inferred');
    await expect(page.getByRole('button', { name: 'Close unstarted unpaid issuance', exact: true })).toBeDisabled();
    expect(calls).toEqual([]); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
  for (const recovery of ['new', 'pending'] as const) {
    test(`started checkout ${recovery} confirmation and exact recovery at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 1000 });
      const calls: string[] = [], errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
      await page.route('**/api/admin/marketplace/finance', async route => {
        calls.push(route.request().postData()!);
        await route.fulfill(calls.length === 1 ? { status: 503, json: { error: 'Synthetic recovery response uncertain' } }
          : { json: { id: 'synthetic-checkout-request', orderId: 'synthetic-order', status: 'PENDING_RECOVERY', created: false } });
      });
      await page.goto(`/tests/browser-fixtures/marketplace.html?finance&recovery=${recovery}`);
      const title = recovery === 'new' ? 'Fence started checkout cancellation' : 'Recover retained checkout cancellation';
      const form = page.getByRole('form', { name: title }), submit = form.getByRole('button', { name: title, exact: true });
      await expect(submit).toBeDisabled(); expect(calls).toEqual([]);
      await expect(page.getByRole('button', { name: 'Close unstarted unpaid issuance', exact: true })).toBeDisabled();
      if (recovery === 'new') {
        await expect(form).toContainText('This does not expire a session');
        await form.getByLabel('Reason and review reference').fill('Synthetic reviewed checkout cancellation');
        await form.getByRole('checkbox').check();
        await form.getByLabel('Reason and review reference').fill('Synthetic original checkout review');
        await expect(submit).toBeDisabled();
      } else {
        await expect(page.getByRole('region', { name: 'Retained checkout cancellation recovery' })).toContainText('Unfinished dispatches: 1');
        await expect(page.getByRole('link', { name: 'Next recovery observations' })).toBeVisible();
      }
      await form.getByRole('checkbox').check(); await submit.click();
      await expect(form.getByRole('status')).toContainText('may be ambiguous');
      const retry = form.getByRole('button', { name: recovery === 'new' ? 'Retry original checkout cancellation request' : 'Retry original checkout recovery' });
      await expect(retry).toBeDisabled();
      if (recovery === 'new') await expect(form.getByLabel('Reason and review reference')).toBeDisabled();
      const screenshot = info.outputPath(`started-checkout-${recovery}-${width}.png`);
      await page.screenshot({ path: screenshot, fullPage: true });
      await info.attach(`started-checkout-${recovery}-${width}`, { path: screenshot, contentType: 'image/png' });
      await form.getByRole('checkbox').check(); await retry.click();
      await expect(form.getByRole('status')).toContainText('permanently fenced');
      expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
      const body = JSON.parse(calls[0]);
      if (recovery === 'new') {
        expect(body).toMatchObject({ action: 'REQUEST_CHECKOUT_CANCELLATION', orderId: 'synthetic-order', confirmed: true,
          data: { reason: 'Synthetic original checkout review' } });
        expect(body.data.requestKey).toMatch(/^[a-f0-9-]{36}$/);
        expect(body).not.toHaveProperty('fingerprint');
      } else expect(body).toEqual({ action: 'RECOVER_CHECKOUT_CANCELLATION', requestId: 'synthetic-checkout-request', confirmed: true });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    });
  }
  test(`started checkout retained closed and payment-won outcomes at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const calls: string[] = [], errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    page.on('request', request => { if (request.url().includes('/api/')) calls.push(request.url()); });
    for (const outcome of ['closed', 'payment-won']) {
      await page.goto(`/tests/browser-fixtures/marketplace.html?finance&recovery=${outcome}`);
      const history = page.getByRole('region', { name: 'Retained checkout cancellation recovery' });
      await expect(history).toContainText(outcome === 'closed' ? 'CLOSED_UNPAID' : 'PAYMENT_WON');
      await expect(history).toContainText(outcome === 'closed' ? 'No money was returned' : 'No refund was sent');
      await expect(page.getByRole('form', { name: 'Recover retained checkout cancellation' })).toHaveCount(0);
      if (outcome === 'payment-won') await expect(page.getByRole('button', { name: 'Request paid cancellation with refund reservation', exact: true })).toBeDisabled();
      expect(calls).toEqual([]); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const screenshot = info.outputPath(`started-checkout-${outcome}-${width}.png`);
      await page.screenshot({ path: screenshot, fullPage: true });
      await info.attach(`started-checkout-${outcome}-${width}`, { path: screenshot, contentType: 'image/png' });
    }
    expect(errors).toEqual([]);
  });
  test(`manual payout finance ambiguity recovers only the exact confirmed request at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 }); const calls: string[] = [];
    await page.route('**/api/admin/marketplace/finance', async route => {
      calls.push(route.request().postData()!);
      await route.fulfill(calls.length === 1 ? { status: 503, json: { error: 'Synthetic response uncertain' } } : { json: { id: 'synthetic-original-reservation', status: 'RESERVED', created: false } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&author');
    const form = page.getByRole('form', { name: 'Reserve a manual payout' });
    const submit = form.getByRole('button', { name: 'Reserve a manual payout', exact: true });
    await expect(submit).toBeDisabled(); await form.getByLabel('Amount in whole GBP pence').fill('3');
    await form.getByRole('checkbox').check(); await form.getByLabel('Amount in whole GBP pence').fill('4');
    await expect(submit).toBeDisabled(); await form.getByRole('checkbox').check(); await submit.click();
    await expect(form.getByRole('status')).toContainText('may be ambiguous');
    const retry = form.getByRole('button', { name: 'Retry original reservation' }); await expect(retry).toBeDisabled();
    await expect(form.getByLabel('Amount in whole GBP pence')).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`finance-recovery-${width}.png`), fullPage: true });
    await form.getByRole('checkbox').check(); await retry.click();
    await expect(form.getByRole('status')).toContainText('does not confirm a transfer');
    expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
    expect(JSON.parse(calls[0])).toMatchObject({ action: 'RESERVE_PAYOUT', confirmed: true, authorId: 'synthetic-author', data: { amountPence: '4' } });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
}
// Database-free fulfillment journeys. Service fencing is qualified separately on PostgreSQL.
for (const width of [390, 1440]) {
  test(`fulfillment exact reservation recovery at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tests/browser-fixtures/marketplace.html?production&productionCase=unknown');
    await page.getByRole('button', { name: 'Review job synthetic-jo' }).click();
    await page.getByRole('button', { name: 'Inspect exact manifest' }).click();
    await expect(page.getByText('Émilie Synthetic', { exact: false })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Request retained print PDF' })).toHaveAttribute('href', '/api/admin/marketplace/production/jobs/synthetic-job/items/synthetic-item/artifact');
    await page.getByRole('button', { name: 'Inspect reservation and history' }).click();
    const form = page.getByRole('form', { name: 'Record original-run evidence' });
    await form.getByLabel('Original request key').fill('synthetic-original-reservation');
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Reserve original remaining units' }).click();
    await expect(page.getByRole('alert')).toContainText('Synthetic lost response after recording');
    await expect(form.getByLabel('Original request key')).toBeDisabled();
    await expect(page.getByRole('button', { name: 'Close item' })).toBeDisabled();
    const original = await form.locator('pre').innerText();
    await page.getByRole('button', { name: 'Read current reservation history' }).click();
    await expect(form.locator('pre')).toHaveText(original);
    await page.screenshot({ path: info.outputPath(`fulfillment-recovery-${width}.png`), fullPage: true });
    await form.getByRole('button', { name: 'Recover exact retained request' }).click();
    await expect(page.getByText(/Evidence confirmed/)).toBeVisible();
    await expect(page.getByText(/0 produced · 0 shipped · 0 delivered/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
  });
  test(`fulfillment original-run cumulative execution at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tests/browser-fixtures/marketplace.html?production&productionCase=started');
    await page.getByRole('button', { name: 'Review job synthetic-jo' }).click();
    await page.getByRole('button', { name: 'Inspect reservation and history' }).click();
    const form = page.getByRole('form', { name: 'Record original-run evidence' });
    const operation = form.getByRole('combobox', { name: 'Operation', exact: true });
    await expect(operation).toBeEnabled();
    await expect(operation.getByRole('option', { name: 'Record produced total', exact: true })).toHaveCount(0);
    await expect(operation.getByRole('option', { name: 'Record delivered total', exact: true })).toHaveCount(0);
    await operation.selectOption('SHIPPED');
    await form.getByLabel('Original request key').fill('synthetic-original-shipping');
    const quantity = form.getByRole('spinbutton', { name: /Observed cumulative total/ });
    await expect(quantity).toHaveAttribute('min', '1');
    await expect(quantity).toHaveAttribute('max', '3');
    await quantity.fill('2');
    await form.getByLabel(/Evidence reference/).fill('synthetic-shipping-observation');
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Record shipped total' }).click();
    await expect(page.getByText(/3 produced · 2 shipped · 0 delivered/)).toBeVisible();
    await expect(page.getByText(/Claim fence 1\/0\/3/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`fulfillment-shipping-${width}.png`), fullPage: true });
  });
  for (const mode of ['held', 'expired-started', 'foreign', 'delivered', 'expired', 'disabled']) {
    test(`fulfillment ${mode} inspection at ${width}px`, async ({ page }, info) => {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(`/tests/browser-fixtures/marketplace.html?production&productionCase=${mode}`);
      if (mode === 'disabled') {
        await expect(page.getByRole('alert')).toContainText('unavailable');
        await expect(page.getByRole('button', { name: /Review job/ })).toHaveCount(0);
      } else {
        await page.getByRole('button', { name: 'Review job synthetic-jo' }).click();
        await page.getByRole('button', { name: 'Inspect reservation and history' }).click();
        await expect(page.getByText(/Claim fence/)).toBeVisible();
        if (mode === 'expired') {
          await expect(page.getByRole('button', { name: 'Clear reviewed expired unstarted reservation' })).toBeDisabled();
          await expect(page.getByLabel('Unstarted review reason')).toBeVisible();
        } else await expect(page.getByRole('form', { name: 'Record original-run evidence' })).toHaveCount(0);
        if (mode === 'held') await expect(page.getByText(/3 produced · 2 shipped · 1 delivered/)).toBeVisible();
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`fulfillment-${mode}-${width}.png`), fullPage: true });
    });
  }
}

// Synthetic recovery, separate replacement, and physical-release acceptance journeys.
for (const width of [390, 1440]) {
  test(`reviewed original started-run recovery and exact retained review at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 }); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tests/browser-fixtures/marketplace.html?production&productionCase=expired-started&productionRecoveryUnknown&jobId=synthetic-job&itemId=synthetic-item');
    const form = page.getByRole('form', { name: 'Review original started-run recovery' });
    await form.getByLabel('Original request key').fill('synthetic-reviewed-original-recovery');
    await form.getByLabel('Reviewed reason').fill('Synthetic unchanged original run reviewed with its operator');
    await form.getByLabel('Evidence reference').fill('synthetic-original-operator-review');
    await expect(form.getByRole('button', { name: 'Restore original-principal lease' })).toBeDisabled();
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Restore original-principal lease' }).click();
    await expect(form.getByRole('alert')).toContainText('Outcome unconfirmed'); const retained = await form.locator('pre').innerText();
    await page.getByRole('button', { name: 'Read current reservation history' }).click();
    await expect(page.getByText(/Claim fence 1\/1\/2/)).toBeVisible(); await expect(page.getByRole('button', { name: 'Close item' })).toBeDisabled();
    await expect(form.locator('pre')).toHaveText(retained);
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Recover exact retained review' }).click();
    await expect(form.getByRole('status')).toContainText('Evidence confirmed');
    await form.getByText('Retained exact URL and request body', { exact: true }).click();
    expect(await form.locator('pre').innerText()).toBe(retained);
    await expect(page.getByRole('form', { name: 'Record original-run evidence' }).getByRole('option', { name: 'Record production start', exact: true })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`reviewed-original-recovery-${width}.png`), fullPage: true });
  });
  test(`separate replacement approval and complete original-principal run at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 }); const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/tests/browser-fixtures/marketplace.html?production&productionCase=delivered&replacementUnknown&jobId=synthetic-job&itemId=synthetic-item');
    await page.getByRole('button', { name: 'Prepare replacement approval' }).click();
    const approval = page.getByRole('form', { name: 'Review replacement authorization' });
    await approval.getByLabel('Original request key').fill('synthetic-distinct-reprint-approval');
    await approval.getByLabel('Distinct incident reference').fill('synthetic-delivered-damage');
    await approval.getByLabel('Delivered-copy defect').selectOption('DAMAGED');
    await approval.getByLabel('Replacement copies only').fill('2');
    await approval.getByLabel('Reviewed reason').fill('Synthetic verified damage after complete original delivery');
    await approval.getByLabel('Evidence reference').fill('synthetic-delivered-copy-review');
    await approval.getByRole('checkbox').check(); await approval.getByRole('button', { name: 'Approve delivered-copy replacement' }).click();
    await expect(approval.getByRole('alert')).toContainText('Outcome unconfirmed'); const retained = await approval.locator('pre').innerText();
    await page.getByRole('button', { name: 'Read replacement cases' }).click();
    await expect(approval.locator('pre')).toHaveText(retained);
    await approval.getByRole('checkbox').check(); await approval.getByRole('button', { name: 'Recover exact retained review' }).click();
    await expect(approval.getByRole('status')).toContainText('Evidence confirmed');
    await page.getByRole('button', { name: 'Inspect replacement 1' }).click();
    const run = page.getByRole('form', { name: 'Record separate replacement-run evidence' });
    await run.getByLabel('Original request key').fill('synthetic-replacement-reservation');
    await run.getByRole('checkbox').check(); await run.getByRole('button', { name: 'Reserve approved replacement copies' }).click();
    await expect(run.getByRole('status')).toContainText('Evidence confirmed');
    for (const phase of ['START', 'PRODUCED', 'SHIPPED', 'DELIVERED']) {
      await run.getByRole('button', { name: 'Review a new operation' }).click();
      await run.getByRole('combobox', { name: 'Operation', exact: true }).selectOption(phase);
      await run.getByLabel('Original request key').fill(`synthetic-replacement-${phase.toLowerCase()}`);
      if (phase !== 'START') await run.getByLabel('Observed cumulative replacement total').fill('2');
      await run.getByLabel('Evidence reference').fill(`synthetic-observed-replacement-${phase.toLowerCase()}`);
      await run.getByRole('checkbox').check(); await run.getByRole('button', { name: phase === 'START' ? 'Record replacement START' : `Record replacement ${phase.toLowerCase()} total` }).click();
      await expect(run.getByRole('status')).toContainText('Evidence confirmed');
    }
    await expect(page.getByText('2 produced · 2 shipped · 2 delivered / 2 replacement units only')).toBeVisible();
    await expect(page.getByText('2 replacement copies · DELIVERED', { exact: true })).toHaveCount(2);
    await expect(page.getByText('2 replacement copies · UNRESOLVED', { exact: true })).toHaveCount(0);
    await expect(page.getByText('3 produced · 3 shipped · 3 delivered / 3 original reserved units')).toBeVisible();
    await expect(page.getByRole('form', { name: 'Review unstarted replacement closure' })).toHaveCount(0);
    await page.getByRole('button', { name: 'Read replacement claim history' }).click();
    await page.getByRole('button', { name: 'Read claim 1 event history' }).click();
    await expect(page.getByText(/historical pages do not replace live fences/)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`separate-replacement-delivered-${width}.png`), fullPage: true });
  });
  test(`reviewed started replacement recovery preserves replacement counts at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/tests/browser-fixtures/marketplace.html?production&productionCase=delivered&replacementCase=expired-started&jobId=synthetic-job&itemId=synthetic-item');
    await page.getByRole('button', { name: 'Read replacement cases' }).click(); await page.getByRole('button', { name: 'Inspect replacement 1' }).click();
    const form = page.getByRole('form', { name: 'Review started replacement recovery' });
    await form.getByLabel('Original request key').fill('synthetic-replacement-recovery');
    await form.getByLabel('Reviewed reason').fill('Synthetic original replacement operator continuation');
    await form.getByLabel('Evidence reference').fill('synthetic-replacement-operator-review');
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Restore original-principal lease' }).click();
    await expect(form.getByRole('status')).toContainText('Evidence confirmed');
    await expect(page.getByText('2 produced · 0 shipped · 0 delivered / 2 replacement units only')).toBeVisible();
    await expect(page.getByRole('form', { name: 'Review unstarted replacement closure' })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`reviewed-replacement-recovery-${width}.png`), fullPage: true });
  });
  test(`explicit physical release and exact unknown-response replay at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 }); const calls: string[] = [];
    await page.route('**/api/admin/marketplace/finance', async route => {
      calls.push(route.request().postData()!); await route.fulfill(calls.length === 1 ? { status: 503, json: { error: 'Synthetic physical release unknown' } }
        : { json: { id: 'synthetic-physical-release', status: 'RELEASED', created: false } });
    });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&physicalRelease=ready');
    const form = page.getByRole('form', { name: 'Release physical commission · The Lantern and the Sea' });
    await expect(form.getByLabel('Explicit physical hold policy')).toHaveValue('');
    await form.getByLabel('Explicit physical hold policy').selectOption('synthetic-approved-policy');
    await form.getByRole('checkbox').check(); await form.getByRole('button', { name: 'Release physical commission · The Lantern and the Sea', exact: true }).click();
    await expect(form.getByRole('status')).toContainText('may be ambiguous'); await form.getByRole('checkbox').check();
    await form.getByRole('button', { name: 'Retry original physical release' }).click();
    await expect(form.getByRole('status')).toContainText('RELEASED'); expect(calls).toHaveLength(2); expect(calls[1]).toBe(calls[0]);
    expect(JSON.parse(calls[0])).toEqual({ action: 'RELEASE_PHYSICAL', orderItemId: 'synthetic-line', physicalDeliveryEventId: 'synthetic-original-delivery', policyId: 'synthetic-approved-policy', confirmed: true });
    await expect(page.getByRole('link', { name: 'Review original run and replacement cases' })).toHaveAttribute('href', '/admin/marketplace/production?jobId=synthetic-job&itemId=synthetic-item');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`physical-release-confirmed-${width}.png`), fullPage: true });
    await page.goto('/tests/browser-fixtures/marketplace.html?finance&physicalRelease=released-held');
    await expect(page.getByText(/historical release remains confirmed/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Release physical commission · The Lantern and the Sea', exact: true })).toBeDisabled();
    await page.screenshot({ path: info.outputPath(`physical-release-replacement-held-${width}.png`), fullPage: true });
  });
}

test('gated checkout performs no automatic commerce request', async ({ page }) => {
  const calls: string[] = []; page.on('request', request => { if (request.url().includes('/api/marketplace/')) calls.push(request.url()); });
  await page.goto('/tests/browser-fixtures/marketplace.html?checkout&disabled'); await expect(page.getByRole('heading', { name: 'Not open for new orders yet.' })).toBeVisible(); expect(calls).toEqual([]);
});
