import { beforeEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { acceptMarketplaceQuote, marketplaceAcceptanceSchema } from '@/lib/marketplace/accepted-order';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { calculateMarketplace } from '@/lib/marketplace/pricing/engine';
import { digest } from '@/lib/pricing/offer';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';

const mocks = vi.hoisted(() => ({ validate: vi.fn(), tx: { $executeRaw: vi.fn(),
  order: { findUnique: vi.fn(), create: vi.fn(), update: vi.fn() }, orderItem: { createMany: vi.fn() } } }));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: (work: (tx: unknown) => unknown) => work(mocks.tx) } }));
vi.mock('@/lib/marketplace/checkout-quotes', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/checkout-quotes')>('@/lib/marketplace/checkout-quotes'),
  validateCheckoutQuoteForAcceptance: mocks.validate,
}));
const request = { quoteId: 'opaque-quote', requestKey: 'acceptance-request-key', acceptTerms: true as const, licenseVersion: PERSONAL_USE_LICENSE.version };
const buyerId = 'independent-buyer';
function saved(physical = true) {
  const evaluatedAt = new Date();
  const input = { billingCountry: 'GB', shippingAddress: physical ? { name: 'Synthetic Buyer', line1: 'Test Road', line2: null,
    city: 'London', region: null, country: 'GB', postcode: 'SW1A1AA' } : null };
  const calculation = calculateMarketplace(syntheticMarketplacePricing(), { buyerId, profileVersionId: 'price-version', evaluatedAt: evaluatedAt.toISOString(),
    lines: [{ rootId: 'root', versionId: 'edition', authorId: 'original-author', format: physical ? 'PHYSICAL' : 'DIGITAL', quantity: 1 }],
    destination: { billingCountry: 'GB', ...(physical ? { shippingCountry: 'GB', postcode: 'SW1A1AA' } : {}) } });
  const products = [{ listingId: 'listing', versionId: 'edition', rootId: 'root', authorId: 'original-author',
    artifacts: [{ id: 'print', kind: 'PRINT' }, { id: 'reading', kind: 'READING' }] }];
  return { quote: { id: request.quoteId, chargePence: calculation.chargePence, evaluatedAt, expiresAt: new Date(Date.now() + 600000),
    snapshot: { version: 1, calculation, products, license: PERSONAL_USE_LICENSE } }, products, input, calculation, license: PERSONAL_USE_LICENSE };
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.tx.order.findUnique.mockResolvedValue(null);
  mocks.tx.order.create.mockResolvedValue({ id: 'new-order' });
  mocks.tx.order.update.mockResolvedValue({ id: 'new-order', itemsSealedAt: new Date() });
  mocks.validate.mockResolvedValue(saved());
});

it.each(['buyerId', 'chargePence', 'origin', 'items', 'fxRate', 'operatorId'])('rejects client-authoritative %s', field => {
  expect(() => marketplaceAcceptanceSchema.parse({ ...request, [field]: 'forged' })).toThrow();
});
it('requires explicit acceptance, known license, and a bounded replay key', () => {
  for (const change of [{ acceptTerms: false }, { licenseVersion: 'invented' }, { requestKey: 'short' }, { requestKey: 'x'.repeat(129) }]) {
    expect(() => marketplaceAcceptanceSchema.parse({ ...request, ...change })).toThrow();
  }
});
it('persists a native GBP header, exact sold authors/artifacts, then seals only after the items', async () => {
  const result = await acceptMarketplaceQuote(buyerId, request);
  expect(result.created).toBe(true);
  expect(mocks.tx.order.create).toHaveBeenCalledWith({ data: expect.objectContaining({ origin: 'MARKETPLACE', userId: buyerId,
    checkoutQuoteId: request.quoteId, fxRate: null, totalHuf: null, submissionId: null, currency: 'GBP',
    vaultAddOn: false, vaultFeeHuf: null, paymentState: 'UNPAID', licenseSnapshot: PERSONAL_USE_LICENSE }) });
  expect(mocks.tx.orderItem.createMany).toHaveBeenCalledWith({ data: [expect.objectContaining({ orderId: 'new-order', authorId: 'original-author',
    printArtifactId: 'print', readingArtifactId: null, format: 'PHYSICAL' })] });
  expect(mocks.tx.order.create.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.orderItem.createMany.mock.invocationCallOrder[0]);
  expect(mocks.tx.orderItem.createMany.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.order.update.mock.invocationCallOrder[0]);
  expect(mocks.tx.$executeRaw.mock.calls.at(-1)?.[0].join('')).toContain('Order_marketplace_seal');
  expect(mocks.tx.order.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.tx.$executeRaw.mock.invocationCallOrder.at(-1)!);
});
it('stores digital-only shipping as SQL NULL and pins both included PDF identities', async () => {
  mocks.validate.mockResolvedValue(saved(false));
  await acceptMarketplaceQuote(buyerId, request);
  expect(mocks.tx.order.create.mock.calls[0][0].data.shippingSnapshot).toBe(Prisma.DbNull);
  expect(mocks.tx.orderItem.createMany.mock.calls[0][0].data[0]).toMatchObject({ readingArtifactId: 'reading', format: 'DIGITAL', quantity: 1 });
});
it('resolves the identical buyer/request replay before gates, expiry, or provider work', async () => {
  const { requestKey: _key, ...terms } = request; void _key;
  const order = { id: 'original-order', origin: 'MARKETPLACE', itemsSealedAt: new Date(),
    requestDigest: digest({ origin: 'MARKETPLACE', version: 1, buyerId, ...terms }) };
  mocks.tx.order.findUnique.mockResolvedValue(order);
  expect(await acceptMarketplaceQuote(buyerId, request)).toEqual({ order, created: false });
  expect(mocks.validate).not.toHaveBeenCalled();
  expect(mocks.tx.order.create).not.toHaveBeenCalled();
});
it.each(['LEGACY_PRINT', 'MARKETPLACE'])('rejects a replay of different %s terms', async origin => {
  mocks.tx.order.findUnique.mockResolvedValue({ origin, requestDigest: 'different', itemsSealedAt: new Date() });
  await expect(acceptMarketplaceQuote(buyerId, request)).rejects.toMatchObject({ code: 'REQUEST_KEY_CONFLICT' });
  expect(mocks.validate).not.toHaveBeenCalled();
});
it('never seals after an item insert failure', async () => {
  mocks.tx.orderItem.createMany.mockRejectedValue(new Error('synthetic insert failure'));
  await expect(acceptMarketplaceQuote(buyerId, request)).rejects.toThrow('synthetic insert failure');
  expect(mocks.tx.order.update).not.toHaveBeenCalled();
});
it('propagates the explicit database seal failure instead of reporting a created order', async () => {
  mocks.tx.$executeRaw.mockResolvedValueOnce(0).mockRejectedValueOnce(new Error('incomplete database seal'));
  await expect(acceptMarketplaceQuote(buyerId, request)).rejects.toThrow('incomplete database seal');
});
it('cannot consume an accepted quote under another request key', async () => {
  mocks.tx.order.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'original-order' });
  await expect(acceptMarketplaceQuote(buyerId, request)).rejects.toMatchObject({ status: 409 });
  expect(mocks.tx.order.create).not.toHaveBeenCalled();
});
it('does not manufacture a personal license for older previews', async () => {
  mocks.validate.mockResolvedValue({ ...saved(), license: undefined });
  await expect(acceptMarketplaceQuote(buyerId, request)).rejects.toMatchObject({ status: 409 });
  expect(mocks.tx.order.create).not.toHaveBeenCalled();
});
