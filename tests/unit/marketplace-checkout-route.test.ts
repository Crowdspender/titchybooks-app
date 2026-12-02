import { beforeEach, expect, it, vi } from 'vitest';
import { POST } from '@/app/api/marketplace/checkout/route';
import { marketplaceAcceptanceSchema } from '@/lib/marketplace/checkout-contract';
import { CheckoutQuoteReviewRequired } from '@/lib/marketplace/checkout-quotes';
import { OrderRequestConflict } from '@/lib/orders/accepted-quote';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { SubmissionError } from '@/lib/editor/submission-store';
import { boundedRequestBytes } from '@/lib/marketplace/http';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), accept: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: mocks.user } } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: mocks.rate }));
vi.mock('@/lib/marketplace/accepted-order', () => ({ acceptMarketplaceQuote: mocks.accept }));
const input = marketplaceAcceptanceSchema.parse({ quoteId: 'opaque-quote', requestKey: 'original-request-key', acceptTerms: true, licenseVersion: 'personal-use-v1' });
const request = (body: unknown = input) => new Request('http://localhost/api/marketplace/checkout', { method: 'POST', body: JSON.stringify(body) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'ADMIN' } });
  mocks.user.mockResolvedValue({ id: 'independent-buyer', role: 'USER' });
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.accept.mockResolvedValue({ order: { id: 'sealed-order', requestKey: 'private-key', quoteSnapshot: { costs: 25 }, userId: 'independent-buyer', notes: 'private' }, created: true });
});
it('returns 413 when an oversized stream also fails cancellation', async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(9)); },
    cancel() { return Promise.reject(new Error('cancel failed')); },
  });
  const request = new Request('http://localhost/api/marketplace/checkout', {
    method: 'POST', body, duplex: 'half',
  } as RequestInit);
  await expect(boundedRequestBytes(request, 8)).rejects.toMatchObject({ status: 413, message: 'Request is too large' });
});
it.each(['anonymous', 'deleted'])('denies %s buyers before acceptance', async state => {
  if (state === 'anonymous') mocks.auth.mockResolvedValue(null); else mocks.user.mockResolvedValue(null);
  expect((await POST(request())).status).toBe(401); expect(mocks.accept).not.toHaveBeenCalled();
});
it('returns only an opaque original order reference, never raw snapshots or provider data', async () => {
  const response = await POST(request());
  expect(response.status).toBe(201); expect(await response.json()).toEqual({ order: { id: 'sealed-order' }, created: true });
  expect(response.headers.get('Cache-Control')).toContain('private, no-store');
  expect(mocks.accept).toHaveBeenCalledWith('independent-buyer', input);
});
it('allows administrator-owned purchasing without acting for another buyer', async () => {
  mocks.user.mockResolvedValue({ id: 'independent-buyer', role: 'ADMIN' });
  expect((await POST(request())).status).toBe(201);
  expect(mocks.accept).toHaveBeenCalledWith('independent-buyer', input);
});
it.each(['buyerId', 'origin', 'amountMinor', 'items', 'licenseSnapshot', 'operatorId', 'checkoutUrl'])('rejects forged %s before the service', async field => {
  expect((await POST(request({ ...input, [field]: 'forged' }))).status).toBe(400);
  expect(mocks.accept).not.toHaveBeenCalled();
});
it('requires explicit consent and the exact known license', async () => {
  expect((await POST(request({ ...input, acceptTerms: false }))).status).toBe(400);
  expect((await POST(request({ ...input, licenseVersion: 'unknown' }))).status).toBe(400);
  expect(mocks.accept).not.toHaveBeenCalled();
});
it('bounds malformed/chunked request bodies and applies durable mutation limits', async () => {
  mocks.rate.mockResolvedValueOnce({ allowed: false }); expect((await POST(request())).status).toBe(429);
  expect((await POST(new Request('http://localhost/api/marketplace/checkout', { method: 'POST', body: '{' }))).status).toBe(400);
  expect((await POST(new Request('http://localhost/api/marketplace/checkout', { method: 'POST', body: 'x'.repeat(65537) }))).status).toBe(413);
  expect(mocks.accept).not.toHaveBeenCalled();
});
it('exposes replay before any outer new-sales gate, with a 200 original-order result', async () => {
  mocks.accept.mockResolvedValue({ order: { id: 'original-order' }, created: false });
  const response = await POST(request());
  expect(response.status).toBe(200); expect(await response.json()).toEqual({ order: { id: 'original-order' }, created: false });
});
it.each([
  [new MarketplaceUnavailable('checkout'), 503, undefined],
  [new CheckoutQuoteReviewRequired(), 409, 'QUOTE_REVIEW_REQUIRED'],
  [new OrderRequestConflict(), 409, 'REQUEST_KEY_CONFLICT'],
  [new SubmissionError(404, 'Quote not found'), 404, undefined],
  [new SubmissionError(409, 'This quote already has an order'), 409, undefined],
] as const)('preserves distinct gate, stale-quote, conflict and ownership errors %#', async (error, status, code) => {
  mocks.accept.mockRejectedValue(error); const response = await POST(request());
  expect(response.status).toBe(status); expect(await response.json()).toEqual({ error: error.message, ...(code ? { code } : {}) });
  expect(response.headers.get('Cache-Control')).toContain('no-store');
});
it('does not report a successful order after an uncertain failure or malformed service result', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.accept.mockRejectedValueOnce(new Error('private persistence failure'));
  const failed = await POST(request()); expect(failed.status).toBe(500); expect(JSON.stringify(await failed.json())).not.toContain('private');
  mocks.accept.mockResolvedValueOnce({ order: { id: 'https://evil.invalid' }, created: true });
  expect((await POST(request())).status).not.toBe(201);
  vi.restoreAllMocks();
});
