import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { syntheticQuoteInputs } from '../fixtures/pricing';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';
import { digest } from '@/lib/pricing/offer';
import { createOrderInputSchema } from '@/lib/pricing/schema';
import { acceptOrderQuote, findOrderReplay } from '@/lib/orders/accepted-quote';
import { applyOrderLifecycle } from '@/lib/orders/lifecycle';
import { issuePaymentAttempt, preparePaymentAttempt } from '@/lib/orders/payment-attempts';

const mocks = vi.hoisted(() => ({
  tx: {
    $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    order: { findUnique: vi.fn(), findMany: vi.fn(), findUniqueOrThrow: vi.fn(), update: vi.fn(), create: vi.fn() },
    paymentAttempt: { findUniqueOrThrow: vi.fn(), findFirst: vi.fn(), create: vi.fn() },
    vaultEntry: { upsert: vi.fn() },
    marketplaceSettlement: { findUnique: vi.fn() },
    marketplaceControl: { findUnique: vi.fn() },
    checkoutCancellationRequest: { findUnique: vi.fn() },
    orderItem: { findMany: vi.fn() },
  },
  build: vi.fn(), issue: vi.fn(), account: vi.fn(), retrieve: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: {
  ...mocks.tx, $transaction: async (work: (tx: unknown) => unknown) => work(mocks.tx),
} }));
vi.mock('@/lib/stripe', () => ({
  stripeLivemode: () => false,
  buildCheckoutRequest: mocks.build, createCheckoutSession: mocks.issue,
  retrieveStripeAccountContext: mocks.account, retrieveOrderCheckoutSession: mocks.retrieve,
  CheckoutSessionUnavailable: class extends Error {},
}));
// Both payment stages check the launch record against the accepted quote's own
// stored basis, so this file must supply one to reach the release gate at all.
// This file is about order-origin compatibility and release gating; the real
// `acceptedQuoteAdmissionBasis` and the digest comparison it feeds are exercised
// unmocked in tests/unit/marketplace-launch-admission.test.ts. A plain function
// is used because `vi.resetAllMocks()` would wipe a `vi.fn` implementation.
vi.mock('@/lib/marketplace/checkout-quotes', () => ({
  acceptedQuoteAdmissionBasis: async () => ({
    pricing: { domain: 'titchybooks:pricing-dependencies:v1', engineVersion: 1, formats: ['DIGITAL'],
      references: [{ kind: 'SHARED_ECONOMICS', componentDigest: 'a'.repeat(64) },
        { kind: 'DIGITAL_ECONOMICS', componentDigest: 'b'.repeat(64) }] },
    license: { id: 'personal-use' }, listingDigests: ['c'.repeat(64)],
  }),
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tx.$queryRaw.mockResolvedValue([]);
  mocks.tx.order.findMany.mockResolvedValue([]);
  mocks.tx.checkoutCancellationRequest.findUnique.mockResolvedValue(null);
  mocks.tx.orderItem.findMany.mockResolvedValue(syntheticMarketplaceOrder(true).items);
});
const inputs = syntheticQuoteInputs('synthetic-submission');
const request = { ...inputs, offerToken: 'retained-token', requestKey: 'synthetic-request-key', acceptTerms: true as const };

describe('staged order-origin compatibility', () => {
  it.each([false, true])('replays unchanged legacy terms with origin-bound digest: %s', originBound => {
    const requestDigest = digest({ ...(originBound ? { origin: 'LEGACY_PRINT' } : {}), inputs,
      offerToken: request.offerToken, acceptTerms: true });
    const row = { id: 'original-order', origin: 'LEGACY_PRINT', requestDigest };
    mocks.tx.order.findUnique.mockResolvedValue(row);
    return Promise.all([
      expect(findOrderReplay('buyer', request)).resolves.toBe(row),
      expect(acceptOrderQuote('buyer', request)).resolves.toEqual({ order: row, created: false, title: '' }),
    ]).then(() => {
      expect(mocks.tx.order.create).not.toHaveBeenCalled();
      expect(mocks.issue).not.toHaveBeenCalled();
    });
  });
  it('recovers a historical uppercase request key before validating the expired offer', async () => {
    const requestKey = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
    const row = { id: 'uppercase-order', origin: 'LEGACY_PRINT', requestKey,
      requestDigest: digest({ inputs, offerToken: request.offerToken, acceptTerms: true }) };
    mocks.tx.order.findUnique.mockResolvedValue(null);
    mocks.tx.order.findMany.mockResolvedValue([row]);
    const normalized = createOrderInputSchema.parse({ ...request, requestKey });
    await expect(findOrderReplay('buyer', normalized)).resolves.toBe(row);
    await expect(acceptOrderQuote('buyer', normalized))
      .resolves.toEqual({ order: row, created: false, title: '' });
    expect(mocks.tx.order.findUnique).toHaveBeenCalledWith({
      where: { userId_requestKey: { userId: 'buyer', requestKey: requestKey.toLowerCase() } },
    });
    expect(mocks.tx.order.findMany).toHaveBeenCalledWith({
      where: { userId: 'buyer', requestKey: { equals: requestKey.toLowerCase(), mode: 'insensitive' } }, take: 2,
    });
    expect(mocks.tx.order.create).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });
  it('rejects ambiguous historical request keys that differ only by case', async () => {
    const requestKey = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const requestDigest = digest({ inputs, offerToken: request.offerToken, acceptTerms: true });
    mocks.tx.order.findUnique.mockResolvedValue(null);
    mocks.tx.order.findMany.mockResolvedValue([
      { id: 'lowercase-order', origin: 'LEGACY_PRINT', requestDigest },
      { id: 'uppercase-order', origin: 'LEGACY_PRINT', requestDigest },
    ]);
    await expect(findOrderReplay('buyer', { ...request, requestKey }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(acceptOrderQuote('buyer', { ...request, requestKey }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(mocks.tx.order.create).not.toHaveBeenCalled();
  });
  it('cannot replay another order origin even with an otherwise matching digest', async () => {
    mocks.tx.order.findUnique.mockResolvedValue({ id: 'marketplace-order', origin: 'MARKETPLACE',
      requestDigest: digest({ inputs, offerToken: request.offerToken, acceptTerms: true }) });
    await expect(findOrderReplay('buyer', request)).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    await expect(acceptOrderQuote('buyer', request)).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
    expect(mocks.tx.order.create).not.toHaveBeenCalled();
  });
  it('cannot reprice a same-key replay with changed legacy inputs', async () => {
    mocks.tx.order.findUnique.mockResolvedValue({ origin: 'LEGACY_PRINT',
      requestDigest: digest({ inputs, offerToken: request.offerToken, acceptTerms: true }) });
    await expect(findOrderReplay('buyer', { ...request, quantity: request.quantity + 1 }))
      .rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  });
  it('rejects an unverified marketplace payment before any legacy Vault or order write', async () => {
    mocks.tx.marketplaceSettlement.findUnique.mockResolvedValue(null);
    mocks.tx.order.findUnique.mockResolvedValue({ id: 'basket-order', origin: 'MARKETPLACE', status: 'PENDING_PAYMENT',
      paymentState: 'UNPAID', vaultAddOn: true });
    expect(await applyOrderLifecycle(mocks.tx as unknown as Prisma.TransactionClient, 'basket-order', { source: 'stripe' }))
      .toEqual({ ok: false, reason: 'payment-review', status: 'PENDING_PAYMENT' });
    expect(mocks.tx.order.update).not.toHaveBeenCalled();
    expect(mocks.tx.vaultEntry.upsert).not.toHaveBeenCalled();
  });
  it('keeps marketplace payment preparation release-gated before freezing any request', async () => {
    mocks.tx.order.findUniqueOrThrow.mockResolvedValue(syntheticMarketplaceOrder(true));
    await expect(preparePaymentAttempt('basket-order', 'Buyer is not author')).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(mocks.build).not.toHaveBeenCalled();
    expect(mocks.tx.paymentAttempt.create).not.toHaveBeenCalled();
  });
  it.each([null, 'cs_synthetic'])('keeps marketplace issuance/recovery release-gated before provider calls (%s)', async sessionId => {
    const order = syntheticMarketplaceOrder(true);
    mocks.tx.paymentAttempt.findUniqueOrThrow.mockResolvedValue({ id: 'attempt', orderId: order.id,
      sessionId, currency: 'GBP', livemode: false, status: sessionId ? 'OPEN' : 'PREPARED', order });
    mocks.tx.order.findUniqueOrThrow.mockResolvedValue(order);
    await expect(issuePaymentAttempt('attempt')).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(mocks.account).not.toHaveBeenCalled();
    expect(mocks.retrieve).not.toHaveBeenCalled();
    expect(mocks.issue).not.toHaveBeenCalled();
  });
});
