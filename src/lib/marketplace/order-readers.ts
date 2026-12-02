import { Prisma, type Order, type OrderItem } from '@prisma/client';
import { z } from 'zod';
import { legacyPrintOrder, OrderOriginMismatch } from '@/lib/orders/origin';
import { digest } from '@/lib/pricing/offer';
import { checkoutAddressSchema } from './checkout-input';
import { personalLicenseSchema } from './license';
import { scopedPricingDeclarationSchema } from './pricing/scopes';
import { fulfillmentStatusView, type FulfillmentStatusJob, type FulfillmentReviewEvidence } from './fulfillment-status';

/** Attach canonical payment eligibility inside the same consistent read snapshot.
 * Legacy rows and unsettled orders have no production evidence to qualify. */
export async function withFulfillmentReview<T extends { id: string; origin: string; fulfillmentJob?: unknown }>(tx: Prisma.TransactionClient, rows: T[]) {
  const ids = rows.filter(row => row.origin === 'MARKETPLACE' && row.fulfillmentJob).map(row => row.id);
  if (!ids.length) return rows;
  const payment = await tx.$queryRaw<{ id: string; clean: boolean }[]>`SELECT "id", "marketplace_finance_payment_clean"("id") AS clean
    FROM "Order" WHERE "id" IN (${Prisma.join(ids)})`;
  return rows.map(row => ids.includes(row.id) ? { ...row, financePaymentClean: payment.find(entry => entry.id === row.id)?.clean === true } : row);
}

const amount = z.number().int().min(0).max(99999999);
// A discounted line's undiscounted subtotal may exceed the accepted order cap.
const lineAmount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const productSchema = z.object({
  versionId: z.string(), listingId: z.string(), authorId: z.string(), title: z.string(),
  authorName: z.string().nullable(), edition: z.number().int().positive(),
  artifacts: z.array(z.object({ id: z.string(), kind: z.enum(['PRINT', 'READING']) }).passthrough()),
}).passthrough();
const lineSchema = z.object({
  versionId: z.string(), format: z.enum(['PHYSICAL', 'DIGITAL']), quantity: z.number().int().positive(),
  listUnitPence: amount, tierUnitPence: amount, originalPence: lineAmount,
  tierDiscountPence: lineAmount, digitalPromotionPence: lineAmount, basketDiscountPence: lineAmount,
  grossPence: amount, netPence: amount, taxPence: amount,
}).passthrough();
const snapshotTerms = { products: z.array(productSchema),
  calculation: z.object({ lines: z.array(lineSchema), chargePence: amount, taxPence: amount,
    basketDiscountPence: amount, shipping: z.object({ grossPence: amount, taxPence: amount,
      serviceLabel: z.string().nullable() }).passthrough() }).passthrough(),
  license: personalLicenseSchema,
};
const snapshotSchema = z.discriminatedUnion('version', [
  z.object({ version: z.literal(1), ...snapshotTerms }).passthrough(),
  z.object({ version: z.literal(2), ...snapshotTerms, pricingDeclaration: scopedPricingDeclarationSchema }).passthrough(),
]);
type StoredOrder = Order & FulfillmentReviewEvidence & { items: (OrderItem & { version?: { safetyState: { suspended: boolean } | null } })[];
  fulfillmentJob?: FulfillmentStatusJob | null };

/** Authorization belongs to the caller. This pure projection never resolves the
 * latest listing/submission or spreads private database rows into customer DTOs. */
export function marketplaceOrderView(row: StoredOrder) {
  if (row.origin !== 'MARKETPLACE' || row.currency !== 'GBP' || row.fxRate !== null ||
      !row.itemsSealedAt || !row.quoteAcceptedAt || row.expectedMinorAmount === null || !row.items.length ||
      row.vaultAddOn || row.submissionId !== null || row.totalHuf !== null) {
    throw new OrderOriginMismatch();
  }
  const saved = snapshotSchema.parse(row.quoteSnapshot);
  const license = personalLicenseSchema.parse(row.licenseSnapshot);
  const calculation = saved.calculation;
  if (digest(saved.license) !== digest(license) || calculation.chargePence !== row.expectedMinorAmount ||
      row.items.length !== calculation.lines.length) throw new OrderOriginMismatch();
  const keys = new Set<string>();
  const items = [...row.items].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).map(item => {
    const key = `${item.versionId}:${item.format}`;
    const product = productSchema.parse(item.productSnapshot);
    const line = lineSchema.parse(item.pricingSnapshot);
    const quotedProduct = saved.products.find(p => p.versionId === item.versionId);
    const quotedLine = calculation.lines.find(l => l.versionId === item.versionId && l.format === item.format);
    if (keys.has(key) || !quotedProduct || !quotedLine || digest(product) !== digest(quotedProduct) ||
        digest(line) !== digest(quotedLine) || item.currency !== 'GBP' || product.authorId !== item.authorId ||
        product.listingId !== item.listingId || product.versionId !== item.versionId || line.quantity !== item.quantity ||
        line.versionId !== item.versionId || line.format !== item.format ||
        line.grossPence !== item.grossPence || line.netPence !== item.netPence || line.taxPence !== item.taxPence ||
        item.orderId !== row.id || item.quantity > 10000 || (item.format === 'DIGITAL' && item.quantity !== 1) ||
        line.grossPence !== line.netPence + line.taxPence ||
        product.artifacts.find(a => a.kind === 'PRINT')?.id !== item.printArtifactId ||
        (item.format === 'DIGITAL' ? product.artifacts.find(a => a.kind === 'READING')?.id ?? null : null) !== item.readingArtifactId) {
      throw new OrderOriginMismatch();
    }
    keys.add(key);
    return { id: item.id, versionId: item.versionId, listingId: item.listingId,
      title: product.title, author: product.authorName, edition: product.edition,
      format: item.format, quantity: item.quantity, listUnitPence: line.listUnitPence,
      tierUnitPence: line.tierUnitPence, originalPence: line.originalPence,
      tierDiscountPence: line.tierDiscountPence, digitalPromotionPence: line.digitalPromotionPence,
      basketDiscountPence: line.basketDiscountPence, grossPence: item.grossPence,
      netPence: item.netPence, taxPence: item.taxPence,
      includedFiles: item.format === 'DIGITAL' ? ['print-fold-pdf', ...(item.readingArtifactId ? ['reading-pdf'] : [])] : [],
    };
  });
  const physicalCopies = items.reduce((sum, item) => sum + (item.format === 'PHYSICAL' ? item.quantity : 0), 0);
  const shippingAddress = row.shippingSnapshot === null ? null : checkoutAddressSchema.parse(row.shippingSnapshot);
  if (Boolean(physicalCopies) !== Boolean(shippingAddress) || row.billingCountry !== 'GB' ||
      (!physicalCopies && calculation.shipping.grossPence !== 0) ||
      items.reduce((sum, item) => sum + item.grossPence, calculation.shipping.grossPence) !== row.expectedMinorAmount ||
      items.reduce((sum, item) => sum + item.taxPence, calculation.shipping.taxPence) !== calculation.taxPence) {
    throw new OrderOriginMismatch();
  }
  const original = row.paymentSummary && typeof row.paymentSummary === 'object' && !Array.isArray(row.paymentSummary)
    ? row.paymentSummary as Record<string, unknown> : null;
  // Inconsistent provider currencies are not relabeled as the accepted currency.
  const paymentSummary: Record<string, number | string> | null = original?.currency === 'GBP' ? { currency: 'GBP' } : null;
  if (paymentSummary && original) {
    for (const key of ['receivedMinor', 'refundedMinor', 'pendingRefundMinor', 'failedRefundMinor', 'disputedMinor', 'lostDisputeMinor']) {
      const value = original[key];
      if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) paymentSummary[key] = value;
    }
  }
  return { id: row.id, origin: 'MARKETPLACE' as const, status: row.status, currency: 'GBP' as const,
    expectedMinorAmount: row.expectedMinorAmount, createdAt: row.createdAt.toISOString(), updatedAt: row.updatedAt.toISOString(),
    quoteAcceptedAt: row.quoteAcceptedAt.toISOString(), paymentState: row.paymentState, paymentHold: row.paymentHold,
    paymentSummary, paidAt: row.paidAt?.toISOString() ?? null, billingCountry: 'GB' as const,
    physicalCopies, digitalLicenses: items.filter(item => item.format === 'DIGITAL').length,
    shippingAddress, shippingPence: calculation.shipping.grossPence, shippingTaxPence: calculation.shipping.taxPence,
    shippingService: calculation.shipping.serviceLabel, taxPence: calculation.taxPence,
    basketDiscountPence: calculation.basketDiscountPence, license, items,
    fulfillment: fulfillmentStatusView(row),
  };
}
export type MarketplaceOrderView = ReturnType<typeof marketplaceOrderView>;

/** Historical adapters retain their original contract and original currencies. */
export function customerOrderView<T extends StoredOrder>(row: T) {
  return row.origin === 'MARKETPLACE' ? marketplaceOrderView(row) : legacyPrintOrder(row);
}
export function adminOrderView<T extends StoredOrder & { user: { id: string; email: string; name: string | null } }>(row: T) {
  if (row.origin !== 'MARKETPLACE') return legacyPrintOrder(row);
  return { ...marketplaceOrderView(row), user: { id: row.user.id, email: row.user.email, name: row.user.name },
    notes: row.notes,
  };
}
