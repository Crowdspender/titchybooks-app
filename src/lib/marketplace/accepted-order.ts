import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { OrderRequestConflict } from '@/lib/orders/accepted-quote';
import { digest } from '@/lib/pricing/offer';
import { assertChargeAmount } from '@/lib/pricing/charge';
import { CheckoutQuoteReviewRequired, validateCheckoutQuoteForAcceptance } from './checkout-quotes';
import { pricingIdentity } from './pricing/schema';

import { marketplaceAcceptanceSchema } from './checkout-contract';
export { marketplaceAcceptanceSchema } from './checkout-contract';
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

/** Replay precedes new-sales gates; fresh acceptance remains release-gated.
 * No provider or storage I/O occurs in this atomic header/items/seal boundary.
 *
 * Verified-email admission is a new-sale gate, so it lives inside
 * `validateCheckoutQuoteForAcceptance` and is deliberately unreachable from the
 * replay branch below: an accepted request stays replayable for an account whose
 * address is no longer verified, and paid access, reconciliation and webhooks are
 * unaffected. */
export async function acceptMarketplaceQuote(buyerId: string, raw: unknown, client = prisma) {
  pricingIdentity.parse(buyerId);
  const { requestKey, ...request } = marketplaceAcceptanceSchema.parse(raw);
  const requestDigest = digest({ origin: 'MARKETPLACE', version: 1, buyerId, ...request });
  return client.$transaction(async tx => {
    // Share the legacy buyer/key fence so cross-origin replays cannot race.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(741004, hashtext(${`${buyerId}:${requestKey}`}))`;
    const previous = await tx.order.findUnique({ where: { userId_requestKey: { userId: buyerId, requestKey } } });
    if (previous) {
      if (previous.origin !== 'MARKETPLACE' || previous.requestDigest !== requestDigest || !previous.itemsSealedAt) throw new OrderRequestConflict();
      return { order: previous, created: false };
    }
    // Replay is resolved before release, eligibility, or preview expiry checks.
    const saved = await validateCheckoutQuoteForAcceptance(tx, buyerId, request.quoteId);
    if (!saved.license || saved.license.version !== request.licenseVersion) {
      throw new CheckoutQuoteReviewRequired('License terms changed. Request and review a fresh quote.');
    }
    if (await tx.order.findUnique({ where: { checkoutQuoteId: saved.quote.id }, select: { id: true } })) {
      throw new SubmissionError(409, 'This quote already has an order. Open your original order.');
    }
    assertChargeAmount(saved.quote.chargePence, 'GBP');
    const quoteAcceptedAt = new Date();
    if (quoteAcceptedAt >= saved.quote.expiresAt) throw new CheckoutQuoteReviewRequired('This quote expired. Request and review a fresh quote.');
    const order = await tx.order.create({ data: {
      origin: 'MARKETPLACE', userId: buyerId, checkoutQuoteId: saved.quote.id, requestKey, requestDigest,
      currency: 'GBP', expectedMinorAmount: saved.quote.chargePence, quoteSnapshot: json(saved.quote.snapshot), quoteAcceptedAt,
      billingCountry: saved.input.billingCountry, shippingSnapshot: saved.input.shippingAddress ? json(saved.input.shippingAddress) : Prisma.DbNull,
      licenseSnapshot: json(saved.license), status: 'PENDING_PAYMENT', paymentState: 'UNPAID',
      submissionId: null, quantity: null, zone: null, weightGrams: null, shippingBand: null,
      vaultAddOn: false, vaultFeeHuf: null, unitPriceHuf: null, printCostHuf: null, handlingCostHuf: null,
      shippingCostHuf: null, discountHuf: null, totalHuf: null, pricingConfigVersion: null, fxRate: null,
      recipientName: null, line1: null, line2: null, city: null, postalCode: null, countryCode: null, phone: null,
    } });
    const products = new Map(saved.products.map(product => [product.versionId, product]));
    await tx.orderItem.createMany({ data: saved.calculation.lines.map(line => {
      const product = products.get(line.versionId)!;
      const print = product.artifacts.find(artifact => artifact.kind === 'PRINT');
      if (!print) throw new SubmissionError(409, 'The quoted print artifact is unavailable.');
      return { orderId: order.id, versionId: line.versionId, listingId: product.listingId, authorId: line.authorId,
        printArtifactId: print.id, readingArtifactId: line.format === 'DIGITAL' ? product.artifacts.find(artifact => artifact.kind === 'READING')?.id ?? null : null,
        format: line.format, quantity: line.quantity, currency: 'GBP', grossPence: line.grossPence, netPence: line.netPence,
        taxPence: line.taxPence, eligibleNetPence: line.eligibleNetPence, commissionPence: line.commissionPence,
        pricingSnapshot: json(line), productSnapshot: json(product) };
    }) });
    const sealed = await tx.order.update({ where: { id: order.id }, data: { itemsSealedAt: new Date() } });
    // Execute the deferred seal before returning: Prisma's interactive COMMIT
    // can otherwise resolve even when PostgreSQL rolled back a deferred failure.
    // The database trigger remains the backstop for every other writer too.
    await tx.$executeRaw`SET CONSTRAINTS "Order_marketplace_seal" IMMEDIATE`;
    return { order: sealed, created: true };
  });
}
