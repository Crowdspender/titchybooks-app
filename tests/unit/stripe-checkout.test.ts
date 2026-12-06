import { beforeEach, afterEach, expect, it, vi } from 'vitest';
const sdk = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn(), account: vi.fn() }));
vi.mock('stripe', () => ({ default: class {
  checkout = { sessions: { create: sdk.create, retrieve: sdk.retrieve } };
  accounts = { retrieve: sdk.account };
} }));
beforeEach(() => {
  vi.resetModules(); vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_synthetic_local_only');
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3100');
  sdk.create.mockResolvedValue({ id: 'cs_test_synthetic', url: 'https://checkout.stripe.com/synthetic' });
  sdk.account.mockResolvedValue({ id: 'acct_synthetic' });
  sdk.retrieve.mockResolvedValue({ id: 'cs_test_synthetic', mode: 'payment', livemode: false,
    client_reference_id: 'original-order', metadata: { orderId: 'original-order' }, currency: 'eur',
    amount_total: 2740, amount_subtotal: 2740, automatic_tax: { enabled: false },
    total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 }, status: 'expired', payment_status: 'unpaid' });
});
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });
it.each([{ currency: 'HUF' as const, amountMinor: 400000 }, { currency: 'EUR' as const, amountMinor: 2740 }, { currency: 'GBP' as const, amountMinor: 2325 }])('sends the frozen integer charge directly for $currency with deterministic provider idempotency', async input => {
  const { createCheckoutSession } = await import('@/lib/stripe');
  await createCheckoutSession({ ...input, orderId: 'original-order', submissionTitle: 'Synthetic Émilie', idempotencyKey: 'order:original-order:initial' });
  expect(sdk.create.mock.calls[0][0].line_items[0].price_data.unit_amount).toBe(input.amountMinor);
  expect(sdk.create.mock.calls[0][0].line_items[0].price_data.currency).toBe(input.currency.toLowerCase());
  expect(sdk.create.mock.calls[0][0].adaptive_pricing).toEqual({ enabled: false });
  expect(sdk.create.mock.calls[0][1]).toEqual({ idempotencyKey: 'order:original-order:initial' });
});
it.each([1039, 199])('constructs one accepted GBP marketplace summary for %i pence without provider I/O', async amountMinor => {
  const { buildMarketplaceCheckoutRequest } = await import('@/lib/stripe');
  const request = buildMarketplaceCheckoutRequest({ orderId: 'marketplace-order', attemptId: 'marketplace-attempt',
    amountMinor, idempotencyKey: 'frozen-marketplace-key', customerEmail: 'buyer@example.invalid' });
  expect(request).toMatchObject({ mode: 'payment', client_reference_id: 'marketplace-order',
    metadata: { orderId: 'marketplace-order', attemptId: 'marketplace-attempt', origin: 'MARKETPLACE' },
    payment_intent_data: { metadata: { orderId: 'marketplace-order', attemptId: 'marketplace-attempt', origin: 'MARKETPLACE' } },
    customer_email: 'buyer@example.invalid', billing_address_collection: 'required', allowed_payment_method_types: ['card'],
    adaptive_pricing: { enabled: false }, automatic_tax: { enabled: false }, allow_promotion_codes: false,
    success_url: 'http://localhost:3100/dashboard/orders/marketplace-order?checkout=success',
    cancel_url: 'http://localhost:3100/dashboard/orders/marketplace-order?checkout=canceled',
    line_items: [{ quantity: 1, price_data: { unit_amount: amountMinor, currency: 'gbp',
      product_data: { name: 'Titchybooks marketplace order · accepted GBP total', description: expect.stringContaining('itemized in your order') } } }],
  });
  expect(request.line_items).toHaveLength(1);
  expect(request).not.toHaveProperty('shipping_options');
  expect(request).not.toHaveProperty('discounts');
  expect(request).not.toHaveProperty('tax_id_collection');
  expect(JSON.stringify(request)).not.toMatch(/HUF|private\/|commission|costSnapshot/);
  expect(sdk.create).not.toHaveBeenCalled(); expect(sdk.account).not.toHaveBeenCalled();
});
it.each([0, 29, 1039.5, 100000000, Number.MAX_SAFE_INTEGER])('rejects invalid marketplace charge %s before provider I/O', async amountMinor => {
  const { buildMarketplaceCheckoutRequest } = await import('@/lib/stripe');
  expect(() => buildMarketplaceCheckoutRequest({ orderId: 'marketplace-order', attemptId: 'marketplace-attempt',
    amountMinor, idempotencyKey: 'frozen-key' })).toThrow();
  expect(sdk.create).not.toHaveBeenCalled();
});
it.each([{ orderId: '', attemptId: 'attempt' }, { orderId: 'order', attemptId: ' ' }])('requires marketplace issuance identities: %o', async identity => {
  const { buildMarketplaceCheckoutRequest } = await import('@/lib/stripe');
  expect(() => buildMarketplaceCheckoutRequest({ ...identity, amountMinor: 199, idempotencyKey: 'frozen-key' })).toThrow();
  expect(sdk.create).not.toHaveBeenCalled();
});
it.each(['', ' ', 'not-a-url', 'http://remote.invalid', 'https://user:secret@example.invalid'])
('refuses new Checkout requests for unsafe canonical origin %s before provider I/O', async origin => {
  vi.stubEnv('NEXTAUTH_URL', origin);
  const { createCheckoutSession, buildMarketplaceCheckoutRequest } = await import('@/lib/stripe');
  const input = { orderId: 'original-order', submissionTitle: 'Synthetic', currency: 'GBP' as const,
    amountMinor: 199, idempotencyKey: 'frozen-key' };
  await expect(createCheckoutSession(input)).rejects.toThrow('Application origin');
  expect(() => buildMarketplaceCheckoutRequest({ ...input, attemptId: 'attempt' })).toThrow('Application origin');
  expect(sdk.create).not.toHaveBeenCalled();
});

it.each(['http://localhost:9999', ''])('reuses the exact stored marketplace request when origin becomes %s', async origin => {
  const { buildMarketplaceCheckoutRequest, createCheckoutSession } = await import('@/lib/stripe');
  const request = buildMarketplaceCheckoutRequest({ orderId: 'marketplace-order', attemptId: 'marketplace-attempt',
    amountMinor: 1039, idempotencyKey: 'frozen-key', customerEmail: 'original@example.invalid' });
  const frozen = JSON.parse(JSON.stringify(request));
  vi.stubEnv('NEXTAUTH_URL', origin);
  await createCheckoutSession({ orderId: 'marketplace-order', submissionTitle: 'A newer unrelated title',
    amountMinor: 1039, currency: 'GBP', idempotencyKey: 'frozen-key', customerEmail: 'changed@example.invalid', providerRequest: frozen });
  expect(sdk.create).toHaveBeenCalledWith(frozen, { idempotencyKey: 'frozen-key' });
  expect(frozen.success_url).toContain('localhost:3100');
  expect(frozen.customer_email).toBe('original@example.invalid');
});
it('retrieves the own-account context using the installed SDK null-ID signature', async () => {
  const { retrieveStripeAccountContext } = await import('@/lib/stripe');
  expect(await retrieveStripeAccountContext()).toEqual({ accountId: 'acct_synthetic', livemode: false });
  expect(sdk.account).toHaveBeenCalledWith(null);
});
it('retains an issued session ID when the provider omits its URL', async () => {
  const { createCheckoutSession } = await import('@/lib/stripe');
  sdk.create.mockResolvedValue({ id: 'cs_test_no_url', url: null });
  await expect(createCheckoutSession({ orderId: 'original-order', submissionTitle: 'Synthetic', currency: 'EUR',
    amountMinor: 2740, idempotencyKey: 'synthetic-key' })).rejects.toMatchObject({ sessionId: 'cs_test_no_url' });
});
it('accepts a complete canonical proof without loading current rates', async () => {
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  expect((await retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'EUR')).amount_total).toBe(2740);
  expect(sdk.retrieve).toHaveBeenCalledWith('cs_test_synthetic');
});
it('accepts omitted or shipping-less adjustment details when the subtotal proves the total', async () => {
  const canonical = await sdk.retrieve();
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  // The pinned API declares total_details and amount_shipping nullable; with
  // subtotal === total and automatic tax off, omitted details prove zero
  // adjustments for requests that never carry discounts, shipping or tax.
  sdk.retrieve.mockResolvedValue({ ...canonical, total_details: null });
  expect((await retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'EUR')).amount_total).toBe(2740);
  sdk.retrieve.mockResolvedValue({ ...canonical, total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: null } });
  expect((await retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'EUR')).amount_total).toBe(2740);
});
it.each([
  ['session identity', { id: 'unrelated-session' }], ['mode', { mode: 'subscription' }], ['account mode', { livemode: true }],
  ['order reference', { client_reference_id: 'unrelated-order' }], ['metadata', { metadata: { orderId: 'unrelated-order' } }],
  ['currency', { currency: 'gbp' }], ['null amount', { amount_total: null }], ['invalid amount', { amount_total: -1 }],
  ['fractional amount', { amount_total: 2740.5 }], ['below minimum', { amount_total: 49 }],
  ['automatic tax', { automatic_tax: { enabled: true } }],
  ['adaptive pricing', { adaptive_pricing: { enabled: true } }],
  ['subtotal mismatch', { amount_subtotal: 2500 }], ['missing subtotal', { amount_subtotal: undefined }],
  ['null details with automatic tax', { total_details: null, automatic_tax: { enabled: true } }],
  ['null details with subtotal mismatch', { total_details: null, amount_subtotal: 2500 }],
  ['discount', { total_details: { amount_discount: 100, amount_tax: 0, amount_shipping: 0 } }],
  ['tax', { total_details: { amount_discount: 0, amount_tax: 100, amount_shipping: 0 } }],
  ['shipping adjustment', { total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 100 } }],
] as const)('rejects unprovable original amounts: %s', async (_label, patch) => {
  const canonical = await sdk.retrieve();
  sdk.retrieve.mockResolvedValue({ ...canonical, ...('amount_total' in patch ? { amount_subtotal: patch.amount_total } : {}), ...patch });
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  await expect(retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'EUR')).rejects.toThrow();
});
it.each([null, 'GB'])('recovers an unpaid marketplace session with required billing and exact attempt identity (country: %s)', async country => {
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  sdk.retrieve.mockResolvedValue({ id: 'cs_test_synthetic', mode: 'payment', livemode: false,
    client_reference_id: 'original-order', metadata: { orderId: 'original-order', attemptId: 'attempt', origin: 'MARKETPLACE' },
    currency: 'gbp', amount_total: 199, amount_subtotal: 199, automatic_tax: { enabled: false }, adaptive_pricing: { enabled: false },
    billing_address_collection: 'required', allow_promotion_codes: false, payment_method_types: ['card'],
    customer_details: { address: { country } }, total_details: null, status: 'open', payment_status: 'unpaid' });
  expect((await retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'GBP', { origin: 'MARKETPLACE', attemptId: 'attempt' })).amount_total).toBe(199);
});
it.each([
  { metadata: { orderId: 'original-order', attemptId: 'other', origin: 'MARKETPLACE' } },
  { metadata: { orderId: 'original-order', attemptId: 'attempt' } }, { billing_address_collection: 'auto' },
  { allow_promotion_codes: true }, { payment_method_types: ['card', 'klarna'] }, { payment_method_types: undefined },
  { customer_details: { address: { country: 'US' } } },
])('rejects marketplace recovery context %j', async patch => {
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  sdk.retrieve.mockResolvedValue({ id: 'cs_test_synthetic', mode: 'payment', livemode: false,
    client_reference_id: 'original-order', metadata: { orderId: 'original-order', attemptId: 'attempt', origin: 'MARKETPLACE' },
    currency: 'gbp', amount_total: 199, amount_subtotal: 199, automatic_tax: { enabled: false },
    billing_address_collection: 'required', allow_promotion_codes: false, payment_method_types: ['card'], total_details: null, ...patch });
  await expect(retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'GBP', { origin: 'MARKETPLACE', attemptId: 'attempt' })).rejects.toThrow('Provider session needs review');
});
it('requires HUF charge divisibility by 100 rather than reconstructing forint amounts', async () => {
  const canonical = await sdk.retrieve();
  const { retrieveOrderCheckoutSession } = await import('@/lib/stripe');
  // Positive control: a divisible HUF charge with identical proof fields is
  // accepted, so the rejection below cannot be a blanket HUF refusal.
  sdk.retrieve.mockResolvedValue({ ...canonical, currency: 'huf', amount_total: 400000, amount_subtotal: 400000 });
  expect((await retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'HUF')).amount_total).toBe(400000);
  sdk.retrieve.mockResolvedValue({ ...canonical, currency: 'huf', amount_total: 400001, amount_subtotal: 400001 });
  await expect(retrieveOrderCheckoutSession('cs_test_synthetic', 'original-order', 'HUF')).rejects.toThrow();
});
it('does not call the provider for an invalid frozen charge and rejects an incomplete response', async () => {
  const { createCheckoutSession } = await import('@/lib/stripe');
  const input = { orderId: 'original-order', submissionTitle: 'Synthetic', currency: 'EUR' as const, idempotencyKey: 'deterministic-key' };
  await expect(createCheckoutSession({ ...input, amountMinor: 0 })).rejects.toThrow(); expect(sdk.create).not.toHaveBeenCalled();
  sdk.create.mockResolvedValue({ id: 'cs_test_synthetic', url: null });
  await expect(createCheckoutSession({ ...input, amountMinor: 2740 })).rejects.toThrow();
});
