import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/orders/[id]/pay/route';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), order: vi.fn(), user: vi.fn(), latest: vi.fn(),
  prepare: vi.fn(), issue: vi.fn(), reconcile: vi.fn(), limit: vi.fn(), pricing: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { order: { findUnique: mocks.order }, user: { findUnique: mocks.user },
  paymentAttempt: { findFirst: mocks.latest } } }));
vi.mock('@/lib/orders/payment-attempts', async original => ({ ...await original<typeof import('@/lib/orders/payment-attempts')>(),
  preparePaymentAttempt: mocks.prepare, issuePaymentAttempt: mocks.issue }));
vi.mock('@/lib/orders/payment-reconciliation', () => ({ reconcileOrderPayment: mocks.reconcile }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: mocks.limit, tooManyRequests: () => new Response(null, { status: 429 }) }));
vi.mock('@/lib/pricing/config', () => ({ loadCheckoutPricingConfig: mocks.pricing }));
const request = () => new NextRequest('http://localhost/api/orders/marketplace-order/pay', { method: 'POST' });
const params = () => ({ params: Promise.resolve({ id: 'marketplace-order' }) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'USER' } });
  mocks.order.mockResolvedValue({ ...syntheticMarketplaceOrder(true), stripeSessionId: null });
  mocks.user.mockResolvedValue({ role: 'USER' }); mocks.latest.mockResolvedValue(null);
  mocks.limit.mockResolvedValue({ allowed: true });
  mocks.prepare.mockResolvedValue({ id: 'attempt', expectedMinorAmount: 199, currency: 'GBP' });
  mocks.issue.mockResolvedValue({ url: 'https://checkout.stripe.com/synthetic', sessionId: 'cs_synthetic' });
  mocks.reconcile.mockResolvedValue({ state: 'UNPAID', hold: false });
});
it('uses buyer-bound native GBP issuance without owner-print shipping or FX configuration', async () => {
  const response = await POST(request(), params()); expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ checkoutUrl: 'https://checkout.stripe.com/synthetic', amountMinor: 199, currency: 'GBP', attemptId: 'attempt' });
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(mocks.prepare).toHaveBeenCalledWith('marketplace-order', 'Marketplace order', 'buyer@example.invalid');
  expect(mocks.pricing).not.toHaveBeenCalled(); expect(mocks.reconcile).not.toHaveBeenCalled();
});
it('returns a truthful disabled-commerce response without issuance', async () => {
  mocks.prepare.mockRejectedValue(new MarketplaceUnavailable('checkout'));
  const response = await POST(request(), params()); expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  expect(mocks.issue).not.toHaveBeenCalled(); expect(response.headers.get('Cache-Control')).toBe('private, no-store');
});
it.each(['PAID', 'MANUAL_PAID', 'PROCESSING'])('reconciles retained %s payments independently of sales gates', async state => {
  mocks.latest.mockResolvedValue({ status: 'OPEN', sessionId: 'cs_synthetic' });
  mocks.reconcile.mockResolvedValue({ state, hold: false });
  mocks.prepare.mockRejectedValue(new MarketplaceUnavailable('checkout'));
  const response = await POST(request(), params()); expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ paymentState: state, checkoutUrl: null });
  expect(mocks.reconcile).toHaveBeenCalledWith('marketplace-order');
  expect(mocks.prepare).not.toHaveBeenCalled(); expect(mocks.issue).not.toHaveBeenCalled();
});
it('recovers sessionless ambiguity without inventing missing-session reconciliation proof', async () => {
  mocks.latest.mockResolvedValue({ status: 'AMBIGUOUS', sessionId: null });
  expect((await POST(request(), params())).status).toBe(200);
  expect(mocks.reconcile).not.toHaveBeenCalled(); expect(mocks.prepare).toHaveBeenCalledOnce();
});
it.each([{ state: 'PAID', hold: true }, { state: 'REVIEW', hold: false }, { state: 'REFUNDED', hold: false }])('refuses unsafe projection %j without issuance', async projection => {
  mocks.latest.mockResolvedValue({ status: 'OPEN', sessionId: 'cs_synthetic' }); mocks.reconcile.mockResolvedValue(projection);
  const response = await POST(request(), params()); expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' }); expect(mocks.prepare).not.toHaveBeenCalled();
});
it('denies strangers and revoked administrators before any payment work', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'book-author', role: 'ADMIN' } });
  expect((await POST(request(), params())).status).toBe(403);
  expect(mocks.reconcile).not.toHaveBeenCalled(); expect(mocks.prepare).not.toHaveBeenCalled();
});
it('denies anonymous and limited requests without reading order details', async () => {
  mocks.auth.mockResolvedValue(null); expect((await POST(request(), params())).status).toBe(401);
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer' } }); mocks.limit.mockResolvedValue({ allowed: false });
  expect((await POST(request(), params())).status).toBe(429); expect(mocks.order).not.toHaveBeenCalled();
});
