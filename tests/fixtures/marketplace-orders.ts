import type { Order, OrderItem, Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import type { PurchasedEdition } from '@/lib/marketplace/purchases';
import { calculateMarketplace, customerPricing, type MarketplaceCalculation } from '@/lib/marketplace/pricing/engine';
import { customerCheckoutQuoteSchema } from '@/lib/marketplace/checkout-contract';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { pricingInput, pricingLine, syntheticMarketplacePricing } from './marketplace-pricing';

const json = (value: unknown): Prisma.JsonValue => JSON.parse(JSON.stringify(value));

/** Pure synthetic reader fixture; never persisted or used as commercial settings. */
export function syntheticMarketplaceOrder(digitalOnly = false, reading = true) {
  const createdAt = new Date('2026-01-01T00:00:00.000Z');
  const lines = [pricingLine('moon', 1, 'DIGITAL'), ...(digitalOnly ? [] : [pricingLine('moon', 3)])];
  const calculation = calculateMarketplace(syntheticMarketplacePricing(), pricingInput(lines));
  const product = { versionId: 'moon-edition', listingId: 'moon-listing', rootId: 'moon', authorId: 'moon-author',
    title: 'The accepted moon', authorName: 'Zoë', edition: 2,
    artifacts: [{ id: 'private-print-artifact', kind: 'PRINT', storageKey: 'private/master.pdf', sha256: 'a'.repeat(64) },
      ...(reading ? [{ id: 'private-reading-artifact', kind: 'READING', storageKey: 'private/reading.pdf', sha256: 'b'.repeat(64) }] : [])] };
  const items: OrderItem[] = calculation.lines.map((line, i) => ({
    id: `sold-item-${i}`, orderId: 'marketplace-order', versionId: product.versionId, listingId: product.listingId,
    authorId: product.authorId, printArtifactId: 'private-print-artifact',
    readingArtifactId: line.format === 'DIGITAL' && reading ? 'private-reading-artifact' : null,
    format: line.format, quantity: line.quantity, currency: 'GBP', grossPence: line.grossPence,
    netPence: line.netPence, taxPence: line.taxPence, eligibleNetPence: line.eligibleNetPence,
    commissionPence: line.commissionPence, pricingSnapshot: json(line), productSnapshot: json(product), createdAt,
  }));
  const order: Order & { items: OrderItem[] } = {
    id: 'marketplace-order', origin: 'MARKETPLACE', userId: 'independent-buyer', submissionId: null,
    quantity: null, zone: null, weightGrams: null, shippingBand: null, vaultAddOn: false, vaultFeeHuf: null,
    unitPriceHuf: null, printCostHuf: null, handlingCostHuf: null, shippingCostHuf: null, discountHuf: null,
    totalHuf: null, currency: 'GBP', quoteSnapshot: json({ version: 1, products: [product], calculation,
      configuration: syntheticMarketplacePricing(), license: PERSONAL_USE_LICENSE }),
    expectedMinorAmount: calculation.chargePence, fxRate: null, quoteAcceptedAt: createdAt,
    requestKey: 'private-request-key', requestDigest: 'private-request-digest', checkoutQuoteId: 'private-quote-id',
    itemsSealedAt: createdAt, billingCountry: 'GB', shippingSnapshot: digitalOnly ? null : json({ name: 'Émilie Buyer',
      line1: '1 Synthetic Road', line2: null, city: 'London', region: null, postcode: 'SW1A1AA', country: 'GB' }),
    licenseSnapshot: json(PERSONAL_USE_LICENSE), status: 'PENDING_PAYMENT', pricingConfigVersion: null,
    stripeSessionId: 'private-provider-session', paidAt: null, manualSettlement: null, paymentState: 'UNPAID',
    paymentSummary: json({ currency: 'GBP', receivedMinor: 0, refundedMinor: 0, proofs: ['private-payment-proof'] }),
    paymentHold: false, paymentRevision: 0, recipientName: null, line1: null, line2: null, city: null,
    postalCode: null, countryCode: null, phone: null, fulfilmentHub: null, couponCode: null, parentBatchId: null,
    notes: 'private-operator-notes', createdAt, updatedAt: createdAt, items,
  };
  return { ...order, user: { id: order.userId, email: 'buyer@example.invalid', name: 'Émilie Buyer',
    passwordHash: 'private-password-hash' }, submission: { id: 'latest-submission', title: 'Changed newer edition' },
    vaultEntries: [{ id: 'unrelated-vault', title: 'Must not leak' }] };
}

/** Redacted quote fixture for review/error characterization, not approved pricing. */
export function syntheticCheckoutQuote(digitalOnly = false, expiresAt = Date.now() + 600_000) {
  const row = syntheticMarketplaceOrder(digitalOnly);
  const calculation = (row.quoteSnapshot as unknown as { calculation: MarketplaceCalculation }).calculation;
  const pricing = customerPricing(calculation);
  return customerCheckoutQuoteSchema.parse({ id: 'opaque-quote', origin: 'MARKETPLACE',
    evaluatedAt: new Date(expiresAt - 600_000).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
    license: PERSONAL_USE_LICENSE, ...pricing, lines: pricing.lines.map(line => ({ ...line,
      listingId: 'moon-listing', title: 'The accepted moon', author: 'Zoë', edition: 2,
      includedFiles: line.format === 'DIGITAL' ? ['print-fold-pdf', 'reading-pdf'] : [] })) });
}

/** Synthetic settled download graph: no provider calls or persisted commercial settings. */
export function syntheticPurchasedEdition(bytes: Uint8Array, reading = true): PurchasedEdition {
  const order = syntheticMarketplaceOrder(true, reading);
  order.status = 'PAID'; order.paymentState = 'MANUAL_PAID'; order.paidAt = order.createdAt;
  order.stripeSessionId = null; order.paymentSummary = null;
  order.manualSettlement = json({ source: 'manual', operatorId: 'synthetic-admin', reference: 'Synthetic only', confirmed: true, method: 'CASH' });
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const artifact = (kind: 'PRINT' | 'READING') => ({ id: kind === 'PRINT' ? 'private-print-artifact' : 'private-reading-artifact',
    versionId: 'moon-edition', kind, storageKey: `publications/moon-edition/${kind.toLowerCase()}/${sha256}`,
    storageVersionId: 'retained-v1', sha256, byteLength: bytes.byteLength, contentType: 'application/pdf',
    pageCount: kind === 'PRINT' ? 1 : 8, widthPt: 800, heightPt: 600, createdAt: order.createdAt });
  const printArtifact = artifact('PRINT'), readingArtifact = reading ? artifact('READING') : null;
  const product = { ...(order.items[0].productSnapshot as Prisma.JsonObject), artifacts: [printArtifact, ...(readingArtifact ? [readingArtifact] : [])] };
  order.items[0].productSnapshot = json(product);
  order.quoteSnapshot = json({ ...(order.quoteSnapshot as Prisma.JsonObject), products: [product] });
  return { id: 'purchased-moon', settlementId: 'synthetic-settlement', buyerId: order.userId,
    orderItemId: order.items[0].id, versionId: 'moon-edition', printArtifactId: printArtifact.id,
    readingArtifactId: readingArtifact?.id ?? null, licenseSnapshot: json(PERSONAL_USE_LICENSE), createdAt: order.createdAt,
    settlement: { id: 'synthetic-settlement', orderId: order.id, source: 'MANUAL', operatorId: 'synthetic-admin',
      currency: 'GBP', amountPence: order.expectedMinorAmount, evidence: order.manualSettlement, createdAt: order.createdAt,
      order: { ...order, paymentAttempts: [], refunds: [], disputeLosses: [] } },
    version: { id: 'moon-edition', sourceDigest: sha256, safetyState: null,
      qualification: { versionId: 'moon-edition', sourceDigest: sha256 } }, printArtifact, readingArtifact } as unknown as PurchasedEdition;
}
