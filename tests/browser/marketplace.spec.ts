import { expect, test, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { BASKET_STORAGE_KEY } from '@/lib/marketplace/basket-storage';
import { checkoutRecoveryKey } from '@/lib/marketplace/checkout-storage';
import { hash } from 'bcryptjs';
import { db, createUser, cleanupFixtures, trackFixtureRateLimit } from '../fixtures/database';
import { attachVirtualAuthenticator, enrollPasskey, elevateWithPasskey, activateGovernedPrivileges } from '../fixtures/auth-governance';
import { syntheticMarketplacePricing, pricingInput } from '../fixtures/marketplace-pricing';
import { issueEmailVerificationToken } from '@/lib/auth/email-verification';

const password = 'Isolated-marketplace-password-42!';
async function login(page: Page, role: 'USER' | 'ADMIN') {
  const user = await createUser(role, await hash(password, 10));
  await page.goto('/login');
  await page.getByLabel('Email', { exact: true }).fill(user.email);
  await page.getByLabel('Password', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard$/);
  return user;
}
test.beforeEach(async ({ context }) => {
  await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort());
});
test.afterEach(async ({ page }) => { await page.close(); await cleanupFixtures(); });
test.afterAll(async () => { await db.$disconnect(); });

test('basket requires explicit recovery for unreadable storage and retains normal CSRF protection', async ({ page }) => {
  await page.goto('/basket');
  await page.evaluate(key => localStorage.setItem(key, '{broken'), BASKET_STORAGE_KEY);
  await page.reload();
  await expect(page.getByRole('main').getByRole('alert')).toContainText('could not be read');
  expect(await page.evaluate(key => localStorage.getItem(key), BASKET_STORAGE_KEY)).toBe('{broken');
  await page.getByRole('button', { name: 'Clear saved basket' }).click();
  await expect(page.getByRole('heading', { name: 'Your basket is empty.' })).toBeVisible();
  const rejected = await page.request.post('/api/shop/basket', {
    headers: { Origin: 'https://untrusted.example.invalid' }, data: { version: 1, lines: [] },
  });
  expect(rejected.status()).toBe(403);
  const quote = { basket: { version: 1, lines: [{ listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'DIGITAL', quantity: 1 }] },
    billingCountry: 'GB', shippingAddress: null, code: null };
  expect((await page.request.post('/api/marketplace/quotes', { headers: { Origin: new URL(page.url()).origin }, data: quote })).status()).toBe(401);
  expect((await page.request.get('/api/marketplace/quotes/unknown-quote')).status()).toBe(401);
  expect((await page.request.post('/api/marketplace/quotes', { headers: { Origin: 'https://untrusted.example.invalid' }, data: quote })).status()).toBe(403);
  const acceptance = { quoteId: 'fixture-quote', requestKey: randomUUID(), acceptTerms: true, licenseVersion: 'personal-use-v1' };
  expect((await page.request.post('/api/marketplace/checkout', { headers: { Origin: new URL(page.url()).origin }, data: acceptance })).status()).toBe(401);
  expect((await page.request.post('/api/marketplace/checkout', { headers: { Origin: 'https://untrusted.example.invalid' }, data: acceptance })).status()).toBe(403);
  await page.goto('/checkout');
  await expect(page).toHaveURL(/\/login\?callbackUrl=/);
});

test('finance routes retain real login and same-origin CSRF enforcement', async ({ page }) => {
  await page.goto('/basket');
  expect((await page.request.get('/api/marketplace/earnings')).status()).toBe(401);
  expect((await page.request.get('/api/admin/marketplace/finance')).status()).toBe(401);
  const body = { action: 'ISSUE_REFUND', refundId: 'unknown-refund', confirmed: true };
  expect((await page.request.post('/api/admin/marketplace/finance', { headers: { Origin: 'https://untrusted.example.invalid' }, data: body })).status()).toBe(403);
  expect((await page.request.post('/api/admin/marketplace/finance', { headers: { Origin: new URL(page.url()).origin }, data: body })).status()).toBe(401);
  await page.goto('/dashboard/earnings'); await expect(page).toHaveURL(/\/login\?callbackUrl=/);
});
for (const width of [390, 1440]) {
  test(`authenticated author finance is private and operator access stays separate at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const user = await login(page, 'USER'); trackFixtureRateLimit(`marketplace:mutation:${user.id}`);
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/dashboard/earnings');
    await expect(page.getByRole('heading', { name: 'My Earnings', exact: true })).toBeVisible();
    // Streamed server content is parked in a hidden sibling of <main> before it
    // is revealed, so text and label locators must stay inside the live region.
    await expect(page.getByRole('main').getByText('No commission entries on this page. Self-purchases earn no commission.')).toBeVisible();
    const response = await page.request.get('/api/marketplace/earnings'); expect(response.status()).toBe(200);
    expect(response.headers()['cache-control']).toContain('private, no-store');
    const data = await response.json(); expect(data.earnedPence).toBe('0'); expect(data.entries).toEqual([]);
    expect(JSON.stringify(data)).not.toContain(user.email); expect(JSON.stringify(data)).not.toContain('passwordHash');
    expect((await page.request.get('/api/marketplace/earnings?authorId=another-author')).status()).toBe(400);
    expect((await page.request.get('/api/admin/marketplace/finance')).status()).toBe(403);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true); expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`author-finance-${width}.png`), fullPage: true });
    await page.goto('/admin/marketplace/finance'); await expect(page).toHaveURL(/\/dashboard$/);
  });
  test(`admin finance requires a granted capability and a real passkey elevation at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const user = await login(page, 'ADMIN'); trackFixtureRateLimit(`marketplace:mutation:${user.id}`);
    await page.goto('/admin/marketplace/finance');
    await expect(page.getByRole('heading', { name: 'Finance desk', exact: true })).toBeVisible();
    await expect(page.getByRole('main').getByLabel('Approved digital hold days')).toHaveValue('');
    await expect(page.getByRole('main').getByLabel('Approved physical hold days')).toHaveValue('');
    const overview = await page.request.get('/api/admin/marketplace/finance'); expect(overview.status()).toBe(200);
    expect(overview.headers()['cache-control']).toContain('private, no-store');
    const origin = { Origin: new URL(page.url()).origin };
    // A fully formed mutation that the service refuses only because the order does
    // not exist: it exercises admission end to end without writing anything, so
    // the allowed and denied branches are both observable in one lane run.
    const reconcile = { action: 'RECONCILE_ORDER', confirmed: true, orderId: 'unknown-order' };
    const unconfirmed = { action: 'POLICY', confirmed: false, data: { digitalHoldDays: 0, physicalHoldDays: 0, evidenceReference: 'Unconfirmed synthetic test only' } };
    // Denied first: an account bound to no governed identity holds no capability,
    // so nothing below could pass for the wrong reason.
    expect((await page.request.post('/api/admin/marketplace/finance', { headers: origin, data: reconcile })).status()).toBe(403);
    // Password re-entry is not a second factor and the retired payload has no
    // fallback: validation rejects it outright rather than downgrading it.
    expect((await page.request.post('/api/admin/marketplace/step-up', { headers: origin, data: { password } })).status()).toBe(400);

    const authenticator = await attachVirtualAuthenticator(page);
    try {
      const passkey = await enrollPasskey(page);
      expect(passkey.status).toBe('PENDING');
      // Enrollment grants nothing: a pending credential cannot even obtain an
      // elevation challenge, and the mutation stays refused.
      expect((await page.request.post('/api/admin/marketplace/step-up', { headers: origin, data: { action: 'OPTIONS' } })).status()).toBe(403);
      expect((await page.request.post('/api/admin/marketplace/finance', { headers: origin, data: reconcile })).status()).toBe(403);

      await activateGovernedPrivileges({ accountId: user.id, credential: passkey, capabilities: ['FINANCIAL_EXECUTION'] });
      // A granted capability is still not authority: the fifteen-minute window has
      // not been opened, and only a verified assertion opens one.
      expect((await page.request.post('/api/admin/marketplace/finance', { headers: origin, data: reconcile })).status()).toBe(403);

      const elevation = await elevateWithPasskey(page);
      expect(elevation.verified).toBe(true);
      expect(elevation.expiresInMs).toBe(15 * 60_000);

      // Admitted: the request now reaches the service, which refuses it on its own
      // terms rather than on authorization.
      expect((await page.request.post('/api/admin/marketplace/finance', { headers: origin, data: reconcile })).status()).toBe(404);
      // Request validation still runs after admission.
      expect((await page.request.post('/api/admin/marketplace/finance', { headers: origin, data: unconfirmed })).status()).toBe(400);
    } finally {
      await authenticator.detach();
    }

    expect((await page.request.post('/api/admin/marketplace/finance', { headers: { Origin: 'https://untrusted.example.invalid' }, data: reconcile })).status()).toBe(403);
    expect((await page.request.get('/api/admin/marketplace/finance?orderId=unknown-order')).status()).toBe(404);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`admin-finance-${width}.png`), fullPage: true });
    await db.user.update({ where: { id: user.id }, data: { role: 'USER' } });
    expect((await page.request.get('/api/admin/marketplace/finance')).status()).toBe(403);
    expect((await page.request.post('/api/admin/marketplace/finance', { headers: { Origin: new URL(page.url()).origin }, data: reconcile })).status()).toBe(403);
    await page.reload(); await expect(page).toHaveURL(/\/dashboard$/);
  });
  test(`authenticated checkout stays gated and retains original recovery at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 1000 });
    const user = await login(page, 'USER');
    trackFixtureRateLimit(`marketplace:mutation:${user.id}`);
    const requests: string[] = []; const errors: string[] = [];
    page.on('request', request => { if (request.url().includes('/api/marketplace/') || /\/api\/orders\/[^/]+\/pay/.test(request.url())) requests.push(request.url()); });
    page.on('pageerror', error => errors.push(error.message));
    const basket = { version: 1, lines: [{ listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'DIGITAL', quantity: 1 }] };
    await page.evaluate(({ key, basket }) => localStorage.setItem(key, JSON.stringify(basket)), { key: BASKET_STORAGE_KEY, basket });
    await page.goto('/checkout');
    await expect(page.getByRole('heading', { name: 'Not open for new orders yet.' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Request itemized quote' })).toHaveCount(0);
    expect(requests).toEqual([]);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), BASKET_STORAGE_KEY)).toEqual(basket);
    const saved = { quoteId: 'fixture-quote', requestKey: randomUUID(), acceptTerms: true, licenseVersion: 'personal-use-v1' };
    const key = checkoutRecoveryKey(user.id);
    await page.evaluate(({ key, saved }) => sessionStorage.setItem(key, JSON.stringify(saved)), { key, saved });
    await page.reload();
    await expect(page.getByRole('heading', { name: 'Resolve your original request.' })).toBeVisible();
    expect(requests).toEqual([]);
    await page.getByRole('button', { name: 'Recover original request' }).click();
    // Denied branch first. Owner decision M04-5 gates acceptance and payment on a
    // verified current address, and explicitly extends that to retries, so an
    // unverified buyer is refused here before the replay read is reached. This is
    // an admission gate on the buyer's identity, not one of the new-sales gates
    // the replay ordering protects, so it does not strand an accepted request.
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Verify the email address on this account before continuing.');
    expect(await db.checkoutQuote.count({ where: { buyerId: user.id } })).toBe(0);
    expect(await db.order.count({ where: { userId: user.id } })).toBe(0);
    // Now verify the current address and retry. The raw token is never stored —
    // only its SHA-256 — so the lane issues it through the real service and
    // confirms it through the real route. Only the external email transport is
    // absent in this offline lane; no verification is stubbed.
    const issued = await db.$transaction(tx => issueEmailVerificationToken(tx, { userId: user.id }));
    const confirmed = await page.request.post('/api/account/security/email', {
      headers: { Origin: new URL(page.url()).origin },
      data: { action: 'CONFIRM', token: issued.token },
    });
    expect(confirmed.status()).toBe(200);
    expect((await confirmed.json()).verified).toBe(true);
    await page.getByRole('button', { name: 'Recover original request' }).click();
    // Exact replay is resolved before the new-sales gates so a genuinely
    // accepted request can never be stranded by a closure. A synthetic recovery
    // reference therefore fails on the replay read itself, not on the gate.
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Quote not found');
    await expect(page.getByRole('button', { name: 'Recover original request' })).toBeEnabled();
    expect(requests).toHaveLength(2); expect(requests[1]).toContain('/api/marketplace/checkout');
    expect(await page.evaluate(key => JSON.parse(sessionStorage.getItem(key)!), key)).toEqual(saved);
    expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), BASKET_STORAGE_KEY)).toEqual(basket);
    expect(await db.checkoutQuote.count({ where: { buyerId: user.id } })).toBe(0);
    expect(await db.order.count({ where: { userId: user.id } })).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
    await page.screenshot({ path: info.outputPath(`checkout-gated-recovery-${width}.png`), fullPage: true });
  });
}

for (const width of [390, 820, 1280, 1440]) {
  test(`shop is gated and navigation fits at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    await page.goto('/shop');
    await expect(page.getByRole('heading', { name: 'A little patience.' })).toBeVisible();
    await expect(page.getByText('Our marketplace is not open yet.', { exact: false })).toBeVisible();
    await expect(page.getByRole('main')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const toggle = page.getByRole('button', { name: 'Toggle menu' });
    if (width < 1280) { await expect(toggle).toBeVisible(); await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'true'); }
    else await expect(toggle).toBeHidden();
    await expect(page.getByRole('link', { name: 'Shop', exact: true }).filter({ visible: true })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`shop-${width}.png`), fullPage: true });
    await page.goto('/shop/nonexistent-edition');
    expect((await page.request.get('/api/shop')).status()).toBe(503);
    await page.goto('/dashboard/listings');
    await expect(page).toHaveURL(/\/login/);
  });
  test(`anonymous basket persists and synchronizes across tabs at ${width}px`, async ({ page, context }, testInfo) => {
    const ip = `basket-${randomUUID()}`;
    trackFixtureRateLimit(`marketplace:basket:ip:${ip}`);
    await context.setExtraHTTPHeaders({ 'x-forwarded-for': ip });
    await page.setViewportSize({ width, height: 1000 });
    const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
    await page.goto('/basket');
    await expect(page.getByRole('heading', { name: 'Your basket is empty.' })).toBeVisible();
    const lines = [
      { listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'DIGITAL', quantity: 1 },
      { listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'PHYSICAL', quantity: 2 },
    ];
    await page.evaluate(({ key, lines }) => {
      localStorage.setItem(key, JSON.stringify({ version: 1, lines }));
      localStorage.setItem('editor-draft', 'retained');
    }, { key: BASKET_STORAGE_KEY, lines });
    await page.reload();
    await expect(page.getByText('The marketplace is not open yet. Your selections are still saved.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Checkout unavailable' })).toBeDisabled();
    const other = await context.newPage();
    try {
      await other.goto('/basket');
      await expect(other.getByLabel('Copies for selection 2')).toHaveValue('2');
      await page.getByLabel('Copies for selection 2').fill('5');
      await page.getByRole('button', { name: 'Update quantity' }).click();
      await expect(other.getByLabel('Copies for selection 2')).toHaveValue('5');
      await page.reload();
      await expect(page.getByLabel('Copies for selection 2')).toHaveValue('5');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath(`basket-${width}.png`), fullPage: true });
      await page.getByRole('button', { name: 'Remove selection 1 PDF' }).click();
      await expect(other.getByRole('button', { name: 'Remove selection 1 printed book' })).toBeVisible();
      await page.getByRole('button', { name: 'Clear saved basket' }).click();
      await expect(other.getByRole('heading', { name: 'Your basket is empty.' })).toBeVisible();
      expect(await page.evaluate(() => localStorage.getItem('editor-draft'))).toBe('retained');
      expect(errors).toEqual([]);
      expect(await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), BASKET_STORAGE_KEY)).toEqual({ version: 1, lines: [] });
    } finally { await other.close(); }
  });
  test(`author and current administrator pages at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 1000 });
    const user = await login(page, 'ADMIN');
    trackFixtureRateLimit(`marketplace:mutation:${user.id}`);
    const quote = await page.request.post('/api/marketplace/quotes', { headers: { Origin: new URL(page.url()).origin }, data: {
      basket: { version: 1, lines: [{ listingId: 'fixture-listing', versionId: 'fixture-edition', format: 'DIGITAL', quantity: 1 }] },
      billingCountry: 'GB', shippingAddress: null, code: null,
    } });
    expect(quote.status()).toBe(503);
    expect(quote.headers()['cache-control']).toContain('no-store');
    expect(await db.checkoutQuote.count({ where: { buyerId: user.id } })).toBe(0);
    await page.getByRole('link', { name: 'My Listings', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'My bookshop listings' })).toBeVisible();
    await expect(page.getByRole('main')).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.goto('/admin/marketplace');
    await expect(page.getByRole('heading', { name: 'Marketplace control room' })).toBeVisible();
    await expect(page.getByRole('main').getByText('Listing approval is disabled by the release gates.', { exact: false })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish approved rights policy', exact: true })).toBeDisabled();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`admin-${width}.png`), fullPage: true });
    await page.getByRole('link', { name: 'GBP pricing and simulator', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Marketplace pricing studio' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Publish immutable version' })).toBeDisabled();
    await page.getByLabel('Advanced profile configuration (JSON)').fill(JSON.stringify({ kind: 'STANDARD', code: null, startsAt: null, endsAt: null, configuration: syntheticMarketplacePricing() }));
    await page.getByLabel('Custom title / format mix and destination (JSON)').fill(JSON.stringify(pricingInput()));
    await page.getByRole('button', { name: 'Calculate custom basket', exact: true }).click();
    await expect(page.getByText('Estimated gross contribution', { exact: true })).toBeVisible();
    await expect(page.getByText('£0.90', { exact: true }).first()).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect(page.getByRole('heading', { name: 'Marketplace pricing studio' })).toBeInViewport();
    await page.screenshot({ path: testInfo.outputPath(`pricing-${width}.png`), fullPage: true });
    if (width === 1440) {
      await page.getByRole('button', { name: 'Run all seven presets', exact: true }).click();
      await expect(page.locator('summary').filter({ hasText: '100 titles · repeating quantities 1–5' })).toBeVisible();
      await page.getByRole('button', { name: 'Calculate quantity ranges', exact: true }).click();
      await expect(page.getByText('Calculated mixes, not guaranteed margin bands.', { exact: false })).toBeVisible();
      await page.getByRole('button', { name: 'Maximum additional discount', exact: true }).click();
      await expect(page.getByText('Maximum additional discount:', { exact: false })).toBeVisible();
    }
    await db.user.update({ where: { id: user.id }, data: { role: 'USER' } });
    await page.reload();
    await expect(page).toHaveURL(/\/dashboard$/);
    expect((await page.request.post('/api/admin/marketplace', { headers: { Origin: new URL(page.url()).origin }, data: { action: 'CATEGORY' } })).status()).toBe(403);
    expect((await page.request.post('/api/admin/marketplace/pricing', { headers: { Origin: new URL(page.url()).origin }, data: { action: 'DRAFT' } })).status()).toBe(403);
  });
}
