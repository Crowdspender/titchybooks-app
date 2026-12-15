import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Order, PaymentAttempt, Prisma } from '@prisma/client';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';
import { buildMarketplaceCheckoutRequest, CheckoutSessionUnavailable } from '@/lib/stripe';
import * as readiness from '@/lib/marketplace/readiness';
import * as admission from '@/lib/marketplace/readiness-admission';
import { hasMarketplaceTerminalProof, validMarketplaceAttemptTerms } from '@/lib/marketplace/payment-terms';
import { issuePaymentAttempt, PAYMENT_RECOVERY_WINDOW_MS, preparePaymentAttempt } from '@/lib/orders/payment-attempts';

const mocks = vi.hoisted(() => ({
  tx: { $queryRaw: vi.fn(), $executeRaw: vi.fn(), order: { findUniqueOrThrow: vi.fn(), update: vi.fn() },
    paymentAttempt: { findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn() },
    orderItem: { findMany: vi.fn() }, marketplaceControl: { findUnique: vi.fn() }, publicationVersion: { findMany: vi.fn() },
    checkoutCancellationRequest: { findUnique: vi.fn() }, paymentAttemptDispatch: { create: vi.fn() },
    paymentAttemptDispatchResult: { findUnique: vi.fn(), create: vi.fn() } },
  dispatches: [] as Record<string, unknown>[], results: [] as Record<string, unknown>[],
  create: vi.fn(), account: vi.fn(), retrieve: vi.fn(), depth: 0,
  // The launch record binds the pricing and listings the buyer accepted, so both
  // payment stages re-check admission against the accepted quote's own stored
  // basis rather than against today's listing or pricing state. This file is
  // about issuance mechanics, so the basis is supplied here; the real
  // `acceptedQuoteAdmissionBasis` and the digest comparison it feeds are
  // exercised unmocked in tests/unit/marketplace-launch-admission.test.ts.
  quoteBasis: { readable: true, quoteIds: [] as (string | null)[] },
}));
vi.mock('@/lib/prisma', () => ({ prisma: { ...mocks.tx, $transaction: async (work: (tx: unknown) => unknown) => {
  mocks.depth++; try { return await work(mocks.tx); } finally { mocks.depth--; }
} } }));
vi.mock('@/lib/marketplace/checkout-quotes', () => ({
  acceptedQuoteAdmissionBasis: async (_tx: unknown, checkoutQuoteId: string | null) => {
    mocks.quoteBasis.quoteIds.push(checkoutQuoteId);
    return mocks.quoteBasis.readable
      ? { pricing: { domain: 'titchybooks:pricing-dependencies:v1', engineVersion: 1, formats: ['DIGITAL'],
          references: [{ kind: 'SHARED_ECONOMICS', componentDigest: 'a'.repeat(64) },
            { kind: 'DIGITAL_ECONOMICS', componentDigest: 'b'.repeat(64) }] },
        license: { id: 'personal-use' }, listingDigests: ['c'.repeat(64)] }
      : null;
  },
}));
vi.mock('@/lib/stripe', async original => ({ ...await original<typeof import('@/lib/stripe')>(),
  createCheckoutSession: mocks.create, retrieveStripeAccountContext: mocks.account, retrieveOrderCheckoutSession: mocks.retrieve,
}));
let order: Order;
let attempts: PaymentAttempt[];
let suspended: boolean;
let enabled: boolean;
let buyerVerified: boolean;
let formatReady: Record<'DIGITAL' | 'PHYSICAL', boolean>;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.JsonValue;
function terminal(attempt: PaymentAttempt, status: 'EXPIRED' | 'FAILED' = 'EXPIRED') {
  attempt.status = status; attempt.providerAccountId = 'acct_synthetic'; attempt.sessionId = `cs_${attempt.id}`;
  attempt.providerSnapshot = json({ attemptId: attempt.id, sessionId: attempt.sessionId, paymentIntentId: null,
    expectedAccountId: attempt.providerAccountId, accountId: attempt.providerAccountId, expectedLivemode: false, livemode: false,
    expectedMinorAmount: attempt.expectedMinorAmount, amountMinor: attempt.expectedMinorAmount, currency: 'GBP', status,
    receivedMinor: 0, refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] });
}
beforeEach(() => {
  vi.resetAllMocks(); attempts = []; suspended = false; enabled = true; mocks.depth = 0;
  mocks.quoteBasis.readable = true; mocks.quoteBasis.quoteIds = [];
  formatReady = { DIGITAL: true, PHYSICAL: true };
  buyerVerified = true;
  mocks.dispatches = []; mocks.results = [];
  mocks.tx.$queryRaw.mockImplementation(async (query: TemplateStringsArray | Prisma.Sql) => {
    const sql = ('strings' in query ? query.strings : query).join('');
    // Verified-buyer admission reads the account's current-address proof; the
    // buyer row lock and the frozen request address read the same account.
    if (sql.includes('emailVerifiedAt')) return [{ verified: buyerVerified }];
    if (sql.includes('FROM "User"')) return [{ id: 'buyer', email: 'buyer@example.invalid' }];
    return [{ digest: 'a'.repeat(64) }];
  });
  mocks.tx.checkoutCancellationRequest.findUnique.mockResolvedValue(null);
  mocks.tx.paymentAttemptDispatch.create.mockImplementation(async ({ data }) => {
    const marker = { id: `dispatch-${mocks.dispatches.length}`, ...data }; mocks.dispatches.push(marker); return marker;
  });
  mocks.tx.paymentAttemptDispatchResult.findUnique.mockImplementation(async ({ where }) => mocks.results.find(r => r.dispatchId === where.dispatchId) ?? null);
  mocks.tx.paymentAttemptDispatchResult.create.mockImplementation(async ({ data }) => { mocks.results.push(data); return data; });
  order = { ...syntheticMarketplaceOrder(), stripeSessionId: null, paymentSummary: null };
  vi.stubEnv('STRIPE_SECRET_KEY', 'sk_test_synthetic'); vi.stubEnv('STRIPE_WEBHOOK_SECRET', 'whsec_synthetic');
  vi.stubEnv('MARKETPLACE_STRIPE_MODE', 'test'); vi.stubEnv('MARKETPLACE_STRIPE_ACCOUNT_ID', 'acct_synthetic');
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3100');
  vi.spyOn(admission, 'requireMarketplaceSalesAdmission').mockImplementation(async (_tx, formats) => {
    if (!enabled || formats.some(format => !formatReady[format])) throw new readiness.MarketplaceUnavailable('checkout');
  });
  mocks.tx.order.findUniqueOrThrow.mockImplementation(async () => order);
  mocks.tx.order.update.mockImplementation(async ({ data }) => { order = { ...order, ...data,
    paymentRevision: order.paymentRevision + (data.paymentRevision?.increment ?? 0) }; return order; });
  mocks.tx.orderItem.findMany.mockResolvedValue(syntheticMarketplaceOrder().items);
  mocks.tx.publicationVersion.findMany.mockImplementation(async () => [{ id: 'moon-edition', qualification: { versionId: 'moon-edition' }, safetyState: { suspended } }]);
  mocks.tx.paymentAttempt.findFirst.mockImplementation(async () => attempts.at(-1) ?? null);
  mocks.tx.paymentAttempt.findMany.mockImplementation(async () => attempts);
  mocks.tx.paymentAttempt.findUniqueOrThrow.mockImplementation(async ({ where, include }) => {
    const attempt = attempts.find(a => a.id === where.id)!; return include ? { ...attempt, order } : attempt;
  });
  mocks.tx.paymentAttempt.create.mockImplementation(async ({ data }) => {
    const attempt: PaymentAttempt = { status: 'PREPARED', sessionId: null, paymentIntentId: null, providerAccountId: null,
      requestStartedAt: null, providerSnapshot: null, failureCode: null, createdAt: new Date(), updatedAt: new Date(), ...data };
    attempts.push(attempt); return attempt;
  });
  mocks.tx.paymentAttempt.update.mockImplementation(async ({ where, data }) => {
    const attempt = attempts.find(a => a.id === where.id)!; Object.assign(attempt, data); return attempt;
  });
  mocks.tx.paymentAttempt.updateMany.mockImplementation(async ({ where, data }) => {
    const attempt = attempts.find(a => a.id === where.id);
    if (!attempt || attempt.sessionId || !attempt.requestStartedAt || !where.status.in.includes(attempt.status)) return { count: 0 };
    Object.assign(attempt, data); return { count: 1 };
  });
  mocks.account.mockImplementation(async () => { expect(mocks.depth).toBe(0); return { accountId: 'acct_synthetic', livemode: false }; });
  mocks.create.mockImplementation(async () => { expect(mocks.depth).toBe(0); return { sessionId: 'cs_created', url: 'https://checkout.stripe.com/synthetic' }; });
  mocks.retrieve.mockImplementation(async () => { expect(mocks.depth).toBe(0); return { id: order.stripeSessionId,
    status: 'open', payment_status: 'unpaid', amount_total: order.expectedMinorAmount, url: 'https://checkout.stripe.com/synthetic' }; });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

it.each([false, true])('prepares and issues only the exact sold GBP summary (digital-only: %s)', async digitalOnly => {
  const fixture = syntheticMarketplaceOrder(digitalOnly);
  order = { ...fixture, stripeSessionId: null, paymentSummary: null };
  mocks.tx.orderItem.findMany.mockResolvedValue(fixture.items);
  const attempt = await preparePaymentAttempt(order.id, 'Unrelated current source title', 'buyer@example.invalid');
  expect(validMarketplaceAttemptTerms(order, attempt)).toBe(true);
  expect(attempt.providerRequest).toMatchObject({ metadata: { origin: 'MARKETPLACE', orderId: order.id, attemptId: attempt.id },
    line_items: [{ price_data: { currency: 'gbp', unit_amount: order.expectedMinorAmount } }] });
  expect(mocks.account).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
  expect(await issuePaymentAttempt(attempt.id)).toMatchObject({ sessionId: 'cs_created', attemptId: attempt.id });
  expect(mocks.create.mock.calls[0][0]).toMatchObject({ amountMinor: order.expectedMinorAmount, currency: 'GBP', providerRequest: attempt.providerRequest });
  expect(order.status).toBe('PENDING_PAYMENT'); expect(order.paidAt).toBeNull();
  expect(attempt).toMatchObject({ providerAccountId: 'acct_synthetic', status: 'OPEN', requestStartedAt: expect.any(Date), sessionId: 'cs_created' });
});
it('uses real disabled build gates even without provider keys, for preparation and OPEN recovery', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); await issuePaymentAttempt(attempt.id);
  vi.mocked(admission.requireMarketplaceSalesAdmission).mockRestore(); vi.stubEnv('STRIPE_SECRET_KEY', '');
  mocks.account.mockClear(); mocks.create.mockClear();
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  expect(mocks.account).not.toHaveBeenCalled(); expect(mocks.create).not.toHaveBeenCalled();
});
it('refuses an OPEN attempt that becomes terminal during canonical lookup', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); await issuePaymentAttempt(attempt.id);
  mocks.retrieve.mockImplementationOnce(async () => {
    attempt.status = 'EXPIRED'; return { id: 'cs_created', status: 'open', payment_status: 'unpaid', amount_total: order.expectedMinorAmount,
      url: 'https://checkout.stripe.com/synthetic' };
  });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempt.sessionId).toBe('cs_created');
});
it('retains PREPARED after an account lookup failure without starting the request', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored title');
  mocks.account.mockRejectedValueOnce(new Error('Synthetic account outage'));
  await expect(issuePaymentAttempt(attempt.id)).rejects.toThrow('account outage');
  expect(attempt).toMatchObject({ status: 'PREPARED', requestStartedAt: null, providerAccountId: null });
  await issuePaymentAttempt(attempt.id); expect(attempt.status).toBe('OPEN');
});
it('recovers ambiguity with the same request, key, URLs and email across environment changes', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored title', 'original@example.invalid');
  mocks.create.mockRejectedValueOnce(new Error('Synthetic unknown outcome'));
  await expect(issuePaymentAttempt(attempt.id)).rejects.toThrow('unknown outcome');
  expect(attempt.status).toBe('AMBIGUOUS');
  const frozen = structuredClone(attempt.providerRequest), started = attempt.requestStartedAt;
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:9999');
  expect(await preparePaymentAttempt(order.id, 'New title', 'changed@example.invalid')).toBe(attempt);
  await issuePaymentAttempt(attempt.id);
  expect(attempt.requestStartedAt).toBe(started); expect(attempt.providerRequest).toEqual(frozen);
  for (const [input] of mocks.create.mock.calls) expect(input).toMatchObject({ idempotencyKey: attempt.idempotencyKey, providerRequest: frozen });
  expect(attempts).toHaveLength(1);
});
it('reuses an OPEN session with origin-specific canonical retrieval and no creation', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); await issuePaymentAttempt(attempt.id);
  mocks.create.mockClear(); await issuePaymentAttempt(attempt.id);
  expect(mocks.retrieve).toHaveBeenCalledWith('cs_created', order.id, 'GBP', { origin: 'MARKETPLACE', attemptId: attempt.id });
  expect(mocks.create).not.toHaveBeenCalled();
});
it.each(['payment', 'safety', 'release'] as const)('rechecks a %s hold after provider issuance and retains its session without a redirect', async kind => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  mocks.create.mockImplementationOnce(async () => {
    if (kind === 'payment') order.paymentHold = true;
    if (kind === 'safety') suspended = true;
    if (kind === 'release') enabled = false;
    return { sessionId: 'cs_created', url: 'https://checkout.stripe.com/synthetic' };
  });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: kind === 'release' ? 'MARKETPLACE_UNAVAILABLE' : 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempt).toMatchObject({ sessionId: 'cs_created', status: 'OPEN' });
  expect(order.stripeSessionId).toBeNull(); expect(order.status).toBe('PENDING_PAYMENT'); expect(order.paidAt).toBeNull();
});
it.each(['payment', 'safety', 'release'] as const)('rechecks a %s hold during account lookup before creating anything', async kind => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  mocks.account.mockImplementationOnce(async () => {
    if (kind === 'payment') order.paymentHold = true;
    if (kind === 'safety') suspended = true;
    if (kind === 'release') enabled = false;
    return { accountId: 'acct_synthetic', livemode: false };
  });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toThrow();
  expect(mocks.create).not.toHaveBeenCalled(); expect(attempt.requestStartedAt).toBeNull();
});
it.each(['PAID', 'PROCESSING', 'REVIEW', 'MANUAL_PAID', 'REFUNDED'] as const)('refuses payment state %s before provider work', async state => {
  order.paymentState = state;
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempts).toHaveLength(0); expect(mocks.account).not.toHaveBeenCalled();
});
it.each(['key', 'webhook', 'account', 'mode'] as const)('requires complete configured %s readiness before preparation', async missing => {
  vi.stubEnv(({ key: 'STRIPE_SECRET_KEY', webhook: 'STRIPE_WEBHOOK_SECRET', account: 'MARKETPLACE_STRIPE_ACCOUNT_ID', mode: 'MARKETPLACE_STRIPE_MODE' })[missing], '');
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toThrow(); expect(attempts).toHaveLength(0);
});
it.each([{ accountId: 'acct_unrelated', livemode: false }, { accountId: 'acct_synthetic', livemode: true }])('rejects actual account context %j without starting issuance', async context => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); mocks.account.mockResolvedValue(context);
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempt.requestStartedAt).toBeNull(); expect(mocks.create).not.toHaveBeenCalled();
});
it('retains missing-URL issuance as REVIEW with its session ID', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  mocks.create.mockRejectedValue(new CheckoutSessionUnavailable('cs_no_url'));
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempt).toMatchObject({ sessionId: 'cs_no_url', status: 'REVIEW' }); expect(order.paymentHold).toBe(true);
});
it('holds expired ambiguity without a second provider request', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); attempt.status = 'AMBIGUOUS';
  attempt.requestStartedAt = new Date(Date.now() - PAYMENT_RECOVERY_WINDOW_MS - 1);
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(order.paymentHold).toBe(true); expect(attempt.status).toBe('REVIEW'); expect(mocks.create).not.toHaveBeenCalled();
});
it.each(['EXPIRED', 'FAILED'] as const)('requires matching zero-capture terminal proof before replacing %s', async status => {
  const first = await preparePaymentAttempt(order.id, 'Ignored'); terminal(first, status);
  expect(hasMarketplaceTerminalProof(first)).toBe(true);
  const second = await preparePaymentAttempt(order.id, 'Ignored');
  expect(second.id).not.toBe(first.id); expect(second.sequence).toBe(2);
  expect(second.idempotencyKey).toBe(`order:${order.id}:after:${first.sessionId}`);
  await issuePaymentAttempt(second.id); expect(attempts).toHaveLength(2);
  await expect(issuePaymentAttempt(first.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
});
it.each(['receivedMinor', 'sessionId', 'accountId', 'livemode', 'amountMinor', 'reviewReasons', 'unmatchedSessionIds', 'refunds'] as const)('rejects unproven terminal %s facts', async field => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); terminal(attempt);
  const proof = attempt.providerSnapshot as Record<string, unknown>;
  proof[field] = ({ receivedMinor: 1, sessionId: 'other', accountId: 'acct_other', livemode: true, amountMinor: 1,
    reviewReasons: ['review'], unmatchedSessionIds: ['unknown'], refunds: [{}] })[field];
  expect(hasMarketplaceTerminalProof(attempt)).toBe(false);
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' }); expect(attempts).toHaveLength(1);
});
it.each(['metadata', 'amount', 'discounts', 'tax', 'billing', 'origin', 'shipping', 'currency'] as const)('rejects malformed frozen request %s before provider work', async field => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  const request = JSON.parse(JSON.stringify(attempt.providerRequest));
  attempt.providerRequest = request;
  if (field === 'metadata') request.payment_intent_data.metadata.attemptId = 'other';
  if (field === 'amount') request.line_items[0].price_data.unit_amount++;
  if (field === 'discounts') request.discounts = [];
  if (field === 'tax') request.automatic_tax.enabled = true;
  if (field === 'billing') request.billing_address_collection = 'auto';
  if (field === 'origin') delete request.metadata.origin;
  if (field === 'shipping') request.shipping_options = [];
  if (field === 'currency') request.line_items[0].price_data.currency = 'huf';
  expect(validMarketplaceAttemptTerms(order, attempt)).toBe(false);
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' }); expect(mocks.account).not.toHaveBeenCalled();
});
it.each(['before-prepare', 'account', 'provider', 'open'] as const)('permanently fences cancellation at %s boundary', async boundary => {
  const fence = () => mocks.tx.checkoutCancellationRequest.findUnique.mockResolvedValue({ id: 'retained-request' });
  if (boundary === 'before-prepare') {
    fence(); await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
    expect(attempts).toHaveLength(0); return;
  }
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  if (boundary === 'account') mocks.account.mockImplementationOnce(async () => { fence(); return { accountId: 'acct_synthetic', livemode: false }; });
  if (boundary === 'provider') mocks.create.mockImplementationOnce(async () => {
    expect(mocks.dispatches).toHaveLength(1); expect(mocks.results).toHaveLength(0); fence();
    return { sessionId: 'cs_created', url: 'https://checkout.stripe.com/synthetic' };
  });
  if (boundary === 'open') { await issuePaymentAttempt(attempt.id); fence(); mocks.create.mockClear(); }
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  order.paymentHold = false;
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  if (boundary === 'provider') {
    expect(mocks.results).toEqual([{ dispatchId: 'dispatch-0', outcome: 'OBSERVED', sessionId: 'cs_created' }]);
    expect(attempt.sessionId).toBe('cs_created'); expect(order.stripeSessionId).toBeNull();
  } else expect(mocks.create).not.toHaveBeenCalled();
});
it('retains one immutable completion per invocation and UNKNOWN only after a throw', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  mocks.create.mockImplementationOnce(async () => {
    expect(mocks.dispatches).toHaveLength(1); expect(mocks.results).toHaveLength(0); throw new Error('uncertain');
  });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toThrow('uncertain');
  expect(mocks.results).toEqual([{ dispatchId: 'dispatch-0', outcome: 'UNKNOWN', sessionId: null }]);
  await issuePaymentAttempt(attempt.id);
  expect(mocks.dispatches.map(d => d.initialRequest)).toEqual([true, false]);
  expect(mocks.results[1]).toEqual({ dispatchId: 'dispatch-1', outcome: 'OBSERVED', sessionId: 'cs_created' });
  await issuePaymentAttempt(attempt.id); expect(mocks.dispatches).toHaveLength(2);
});
it('checks the original formats without requiring physical availability for digital-only issuance', async () => {
  const fixture = syntheticMarketplaceOrder(true);
  order = { ...fixture, stripeSessionId: null, paymentSummary: null };
  mocks.tx.orderItem.findMany.mockResolvedValue(fixture.items);
  formatReady.PHYSICAL = false;
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  await issuePaymentAttempt(attempt.id);
  for (const [, formats] of vi.mocked(admission.requireMarketplaceSalesAdmission).mock.calls) expect(formats).toEqual(['DIGITAL']);
});
it('rejects a mixed order as a whole when physical authority is unavailable', async () => {
  formatReady.PHYSICAL = false;
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  expect(attempts).toHaveLength(0); expect(mocks.account).not.toHaveBeenCalled();
  expect(order.expectedMinorAmount).toBe(syntheticMarketplaceOrder().expectedMinorAmount);
});
it.each(['account', 'open-session'] as const)('rechecks the sales gate after %s observation before dispatch or URL publication', async boundary => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  if (boundary === 'open-session') {
    await issuePaymentAttempt(attempt.id);
    mocks.create.mockClear();
    mocks.retrieve.mockImplementationOnce(async () => {
      formatReady.PHYSICAL = false;
      return { id: 'cs_created', status: 'open', payment_status: 'unpaid', amount_total: order.expectedMinorAmount,
        url: 'https://checkout.stripe.com/synthetic' };
    });
  } else {
    mocks.account.mockImplementationOnce(async () => {
      formatReady.PHYSICAL = false;
      return { accountId: 'acct_synthetic', livemode: false };
    });
  }
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  expect(mocks.create).not.toHaveBeenCalled();
  expect(mocks.dispatches).toHaveLength(boundary === 'account' ? 0 : 1);
  if (boundary === 'account') expect(attempt.requestStartedAt).toBeNull();
});
it('retains a returned session and dispatch after scoped revocation without offering its URL', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  mocks.create.mockImplementationOnce(async () => {
    formatReady.PHYSICAL = false;
    return { sessionId: 'cs_scoped_revocation', url: 'https://checkout.stripe.com/synthetic' };
  });
  await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  expect(attempt.sessionId).toBe('cs_scoped_revocation'); expect(order.stripeSessionId).toBeNull();
  expect(mocks.results).toEqual([{ dispatchId: 'dispatch-0', outcome: 'OBSERVED', sessionId: 'cs_scoped_revocation' }]);
  expect(order.status).toBe('PENDING_PAYMENT'); expect(order.paidAt).toBeNull();
});
it('takes configuration and asset fences before every payment Order lock, including result retention', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored'); await issuePaymentAttempt(attempt.id);
  const calls = [
    ...mocks.tx.$executeRaw.mock.calls.map((args, index) => ({ sql: (args[0] as TemplateStringsArray).join(''), sequence: mocks.tx.$executeRaw.mock.invocationCallOrder[index] })),
    ...mocks.tx.$queryRaw.mock.calls.map((args, index) => ({ sql: (args[0] as TemplateStringsArray).join(''), sequence: mocks.tx.$queryRaw.mock.invocationCallOrder[index] })),
  ].sort((a, b) => a.sequence - b.sequence);
  for (const [index, call] of calls.entries()) if (call.sql.includes('FROM "Order"')) {
    expect(calls[index - 2].sql).toContain('741010, 1');
    expect(calls[index - 1].sql).toContain('741001, 1');
  }
});
it('validates persisted terms without rebuilding from today\'s environment', () => {
  const id = 'pure-attempt';
  const attempt = { id, orderId: order.id, currency: 'GBP', expectedMinorAmount: order.expectedMinorAmount,
    idempotencyKey: 'frozen', providerRequest: json(buildMarketplaceCheckoutRequest({ orderId: order.id, attemptId: id,
      amountMinor: order.expectedMinorAmount!, idempotencyKey: 'frozen' })) } as PaymentAttempt;
  vi.stubEnv('NEXTAUTH_URL', 'http://localhost:9999'); expect(validMarketplaceAttemptTerms(order, attempt)).toBe(true);
});

it('admits attempt creation and issuance revalidation against the accepted quote basis', async () => {
  const attempt = await preparePaymentAttempt(order.id, 'Ignored');
  await issuePaymentAttempt(attempt.id);
  // Both payment stages resolve the basis from the order's own accepted quote.
  expect(mocks.quoteBasis.quoteIds.length).toBeGreaterThan(0);
  expect(mocks.quoteBasis.quoteIds.every(id => id === order.checkoutQuoteId)).toBe(true);
  // Neither stage may fall back to a basis-free admission: the launch record's
  // pricing binding is only checked when a basis is actually supplied.
  const admissions = vi.mocked(admission.requireMarketplaceSalesAdmission).mock.calls;
  expect(admissions.length).toBeGreaterThan(0);
  for (const [, , input] of admissions) {
    expect(input).toEqual({ basis: expect.objectContaining({ listingDigests: ['c'.repeat(64)] }) });
  }
});
it('holds an order whose accepted quote basis is unreadable instead of guessing one', async () => {
  mocks.quoteBasis.readable = false;
  await expect(preparePaymentAttempt(order.id, 'Ignored')).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(attempts).toHaveLength(0);
  expect(mocks.account).not.toHaveBeenCalled();
  expect(admission.requireMarketplaceSalesAdmission).not.toHaveBeenCalled();
});

describe('verified buyer admission', () => {
  it('refuses preparation for an unverified buyer without freezing any provider request', async () => {
    buyerVerified = false;
    await expect(preparePaymentAttempt(order.id, 'Ignored', 'caller-supplied@example.invalid'))
      .rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED', status: 403 });
    expect(mocks.tx.paymentAttempt.create).not.toHaveBeenCalled();
    expect(mocks.tx.order.update).not.toHaveBeenCalled();
    expect(mocks.account).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });
  it('builds the frozen provider request from the verified address, never a caller-supplied one', async () => {
    const attempt = await preparePaymentAttempt(order.id, 'Ignored', 'attacker-substituted@example.invalid');
    expect(JSON.stringify(attempt.providerRequest)).toContain('buyer@example.invalid');
    expect(JSON.stringify(attempt.providerRequest)).not.toContain('attacker-substituted@example.invalid');
  });
  it('refuses issuance for an unverified buyer and leaves the attempt retryable', async () => {
    const attempt = await preparePaymentAttempt(order.id, 'Ignored');
    buyerVerified = false;
    await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED' });
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.dispatches).toHaveLength(0);
    expect(attempt.status).toBe('PREPARED');
    expect(attempt.requestStartedAt).toBeNull();
    expect(order.paymentHold).toBe(false);
  });
  it('withholds a payable URL when the address changes mid-flight but retains the session and dispatch', async () => {
    const attempt = await preparePaymentAttempt(order.id, 'Ignored');
    mocks.create.mockImplementationOnce(async () => {
      // The buyer loses verification while the provider request is in flight.
      buyerVerified = false;
      return { sessionId: 'cs_mid_flight', url: 'https://checkout.stripe.com/synthetic' };
    });
    await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED' });
    // Recording a provider result and publishing a payable URL are separate:
    // the observed session, the dispatch record and the attempt's canonical
    // session id are all retained, and only the order pointer is withheld.
    expect(attempt.sessionId).toBe('cs_mid_flight');
    expect(attempt.status).toBe('OPEN');
    expect(order.stripeSessionId).toBeNull();
    expect(order.paymentHold).toBe(false);
    expect(order.paymentState).not.toBe('REVIEW');
    expect(mocks.results).toEqual([{ dispatchId: 'dispatch-0', outcome: 'OBSERVED', sessionId: 'cs_mid_flight' }]);
  });
  it('resumes the same retained session after verification instead of minting a successor', async () => {
    const attempt = await preparePaymentAttempt(order.id, 'Ignored');
    mocks.create.mockImplementationOnce(async () => {
      buyerVerified = false;
      return { sessionId: 'cs_mid_flight', url: 'https://checkout.stripe.com/synthetic' };
    });
    await expect(issuePaymentAttempt(attempt.id)).rejects.toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED' });
    expect(mocks.create).toHaveBeenCalledOnce();

    buyerVerified = true;
    order = { ...order, stripeSessionId: 'cs_mid_flight' };
    expect(await issuePaymentAttempt(attempt.id)).toMatchObject({ sessionId: 'cs_mid_flight', attemptId: attempt.id });
    // No second provider session was created and no successor attempt exists.
    expect(mocks.create).toHaveBeenCalledOnce();
    expect(attempts).toHaveLength(1);
    expect(mocks.retrieve).toHaveBeenCalled();
  });
});
