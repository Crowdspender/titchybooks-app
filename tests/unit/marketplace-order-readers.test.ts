import { expect, it } from 'vitest';
import { Prisma } from '@prisma/client';
import { adminOrderView, customerOrderView, marketplaceOrderView } from '@/lib/marketplace/order-readers';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';

it('reads exact accepted editions, prices, tax, discounts and license without live publication data', () => {
  const row = syntheticMarketplaceOrder();
  const before = JSON.stringify(row);
  const view = marketplaceOrderView(row);
  expect(view).toMatchObject({ origin: 'MARKETPLACE', currency: 'GBP', expectedMinorAmount: 1039,
    physicalCopies: 3, digitalLicenses: 1, shippingPence: 300, shippingAddress: { name: 'Émilie Buyer' } });
  expect(view.items.map(item => item.title)).toEqual(['The accepted moon', 'The accepted moon']);
  expect(view.items.every(item => item.author === 'Zoë' && item.edition === 2)).toBe(true);
  expect(view.items.reduce((sum, item) => sum + item.grossPence, view.shippingPence)).toBe(view.expectedMinorAmount);
  expect(view.items.reduce((sum, item) => sum + item.taxPence, view.shippingTaxPence)).toBe(view.taxPence);
  expect(JSON.stringify(row)).toBe(before);
  row.submission.title = 'Yet another newer title';
  expect(marketplaceOrderView(row)).toEqual(view);
});
it('reads the sealed version 2 shape without exposing or resolving its private pricing declaration', () => {
  const row = syntheticMarketplaceOrder();
  const legacy = marketplaceOrderView(row);
  const snapshot = { ...(row.quoteSnapshot as Prisma.JsonObject), version: 2 };
  expect(() => marketplaceOrderView({ ...row, quoteSnapshot: snapshot })).toThrow();
  const pricingDeclaration = { domain: 'titchybooks:scoped-pricing-declaration:v1', engineVersion: 1,
    profileVersionId: 'private-price', configurationDigest: 'a'.repeat(64), pricingDependencies: {}, formats: ['DIGITAL', 'PHYSICAL'],
    selections: ['DIGITAL', 'PHYSICAL'].map(format => ({ format, profileId: 'private-profile', versionId: 'private-price',
      generation: 1, eventId: `private-${format}` })) };
  const view = marketplaceOrderView({ ...row, quoteSnapshot: { ...snapshot, pricingDeclaration } });
  expect(view).toEqual(legacy);
  expect(JSON.stringify(view)).not.toMatch(/pricingDeclaration|private-price|private-profile/);
});
it('never spreads private database fields, provider proofs, costs or retained object identities', () => {
  const text = JSON.stringify(customerOrderView(syntheticMarketplaceOrder()));
  for (const secret of ['configuration', 'commission', 'eligibleNet', 'costs', 'productionPence', 'authorId', 'rootId',
    'artifacts', 'ArtifactId', 'storageKey', 'sha256', 'private-', 'private/', 'buyer@example.invalid', 'vaultEntries',
    'quoteSnapshot', 'pricingSnapshot', 'productSnapshot', 'requestDigest', 'stripeSessionId', 'manualSettlement', 'Changed newer edition']) {
    expect(text).not.toContain(secret);
  }
});
it.each([true, false])('advertises only purchased digital files (reading available: %s)', reading => {
  const view = marketplaceOrderView(syntheticMarketplaceOrder(true, reading));
  expect(view).toMatchObject({ physicalCopies: 0, digitalLicenses: 1, shippingAddress: null, shippingPence: 0 });
  expect(view.items[0].includedFiles).toEqual(reading ? ['print-fold-pdf', 'reading-pdf'] : ['print-fold-pdf']);
});
it('projects admin buyer identity and notes explicitly without leaking other user fields', () => {
  const view = adminOrderView(syntheticMarketplaceOrder());
  expect(view.user).toEqual({ id: 'independent-buyer', email: 'buyer@example.invalid', name: 'Émilie Buyer' });
  expect(view.notes).toBe('private-operator-notes');
  expect(JSON.stringify(view)).not.toContain('passwordHash');
  expect(JSON.stringify(view)).not.toContain('private/master.pdf');
});
it.each(['HUF', 'EUR', 'GBP'])('keeps the complete legacy %s contract and original values unchanged', currency => {
  const row = { ...syntheticMarketplaceOrder(), origin: 'LEGACY_PRINT' as const, currency,
    submissionId: 'original-submission', quantity: 40, zone: 'historical-zone', weightGrams: 240, shippingBand: 0,
    unitPriceHuf: 400, printCostHuf: 16000, handlingCostHuf: 0, shippingCostHuf: 2000, discountHuf: 0,
    totalHuf: 18000, pricingConfigVersion: 4, vaultFeeHuf: 0, recipientName: 'Émilie', line1: 'Original address',
    city: 'London', postalCode: 'SW1A 1AA', countryCode: 'GB' };
  expect(customerOrderView(row)).toBe(row);
  expect(adminOrderView(row)).toBe(row);
});
it.each([
  { currency: 'EUR' }, { fxRate: new Prisma.Decimal(1) }, { itemsSealedAt: null }, { quoteAcceptedAt: null },
  { expectedMinorAmount: 1040 }, { items: [] }, { billingCountry: 'US' }, { shippingSnapshot: null },
  { licenseSnapshot: null }, { vaultAddOn: true }, { submissionId: 'other-submission' }, { totalHuf: 1 },
])('fails closed on inconsistent accepted header %#', change => {
  expect(() => marketplaceOrderView({ ...syntheticMarketplaceOrder(), ...change })).toThrow();
});
it.each([
  { authorId: 'other-author' }, { orderId: 'other-order' }, { versionId: 'latest-version' }, { listingId: 'other-listing' },
  { quantity: 2 }, { grossPence: 1 }, { netPence: 1 }, { taxPence: 0 }, { printArtifactId: 'new-pdf' }, { currency: 'EUR' },
])('fails closed on inconsistent sealed item %#', change => {
  const row = syntheticMarketplaceOrder();
  Object.assign(row.items[0], change);
  expect(() => marketplaceOrderView(row)).toThrow();
});
it('rejects snapshot replacements, duplicates and physical reading-artifact substitutions', () => {
  const row = syntheticMarketplaceOrder();
  const replacement = structuredClone(row);
  replacement.items[0].productSnapshot = { ...(replacement.items[0].productSnapshot as Prisma.JsonObject), title: 'Changed' };
  expect(() => marketplaceOrderView(replacement)).toThrow();
  const duplicate = { ...row, items: [row.items[0], row.items[0]] };
  expect(() => marketplaceOrderView(duplicate)).toThrow();
  row.items.find(item => item.format === 'PHYSICAL')!.readingArtifactId = 'private-reading-artifact';
  expect(() => marketplaceOrderView(row)).toThrow();
});
it.each(['EUR', 'HUF', null, undefined])('does not relabel an inconsistent provider currency %s as GBP', currency => {
  expect(marketplaceOrderView({ ...syntheticMarketplaceOrder(), paymentSummary: { currency: currency ?? null, receivedMinor: 1039 } }).paymentSummary).toBeNull();
});
it('copies only canonical nonnegative safe-integer payment totals', () => {
  const row = syntheticMarketplaceOrder();
  row.paymentSummary = { currency: 'GBP', receivedMinor: 1039, refundedMinor: 99, pendingRefundMinor: -1,
    failedRefundMinor: 1.1, disputedMinor: Number.MAX_SAFE_INTEGER + 1, lostDisputeMinor: '10', proofs: ['private-proof'] };
  expect(marketplaceOrderView(row).paymentSummary).toEqual({ currency: 'GBP', receivedMinor: 1039, refundedMinor: 99 });
});
