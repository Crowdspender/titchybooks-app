import { z } from 'zod';
import { normalizeBasketSelection, type BasketSelection } from './basket';
import { PERSONAL_USE_LICENSE, personalLicenseSchema } from './license';
import { MAX_BASKET_LINES, MAX_PHYSICAL_COPIES, pricingIdentity } from './pricing/schema';

// Browser-safe contracts: no database, private snapshots, or server crypto imports.
export const marketplaceAcceptanceSchema = z.object({
  quoteId: pricingIdentity,
  requestKey: z.string().min(16).max(128).regex(/^[A-Za-z0-9_-]+$/),
  acceptTerms: z.literal(true),
  licenseVersion: z.literal(PERSONAL_USE_LICENSE.version),
}).strict();
export type MarketplaceAcceptance = z.infer<typeof marketplaceAcceptanceSchema>;
const amount = z.number().int().min(0).max(99_999_999);
const quoteLine = z.object({
  listingId: pricingIdentity, versionId: pricingIdentity, format: z.enum(['PHYSICAL', 'DIGITAL']),
  quantity: z.number().int().min(1).max(MAX_PHYSICAL_COPIES),
  title: z.string().max(1000), author: z.string().max(1000).nullable(), edition: z.number().int().positive(),
  listUnitPence: amount, tierUnitPence: amount, originalPence: amount, tierDiscountPence: amount,
  digitalPromotionPence: amount, basketDiscountPence: amount, grossPence: amount, taxPence: amount,
  includedFiles: z.array(z.enum(['print-fold-pdf', 'reading-pdf'])).max(2),
}).strict();
export const customerCheckoutQuoteSchema = z.object({
  id: pricingIdentity, origin: z.literal('MARKETPLACE'), currency: z.literal('GBP'),
  evaluatedAt: z.string().datetime(), expiresAt: z.string().datetime(), license: personalLicenseSchema.nullable(),
  lines: z.array(quoteLine).min(1).max(MAX_BASKET_LINES),
  basketDiscountPence: amount, shippingPence: amount, taxPence: amount, chargePence: amount.positive(),
}).strict().superRefine((quote, context) => {
  const invalid = () => context.addIssue({ code: 'custom', message: 'Quote details need a fresh review.' });
  if (Date.parse(quote.expiresAt) <= Date.parse(quote.evaluatedAt)) invalid();
  const seen = new Set<string>();
  for (const line of quote.lines) {
    const key = `${line.versionId}:${line.format}`;
    if (seen.has(key)) invalid();
    seen.add(key);
    if (line.originalPence !== line.listUnitPence * line.quantity ||
        line.grossPence !== line.originalPence - line.tierDiscountPence - line.digitalPromotionPence - line.basketDiscountPence ||
        line.taxPence > line.grossPence) invalid();
    if (line.format === 'DIGITAL' ? line.quantity !== 1 || !line.includedFiles.includes('print-fold-pdf') || line.basketDiscountPence !== 0
      : line.includedFiles.length !== 0 || line.digitalPromotionPence !== 0) invalid();
    if (new Set(line.includedFiles).size !== line.includedFiles.length) invalid();
  }
  const sum = (field: 'grossPence' | 'basketDiscountPence' | 'taxPence') => quote.lines.reduce((total, line) => total + line[field], 0);
  if (sum('grossPence') + quote.shippingPence !== quote.chargePence || sum('basketDiscountPence') !== quote.basketDiscountPence ||
      sum('taxPence') > quote.taxPence || quote.taxPence - sum('taxPence') > quote.shippingPence ||
      !quote.lines.some(line => line.format === 'PHYSICAL') && quote.shippingPence !== 0) invalid();
});
export type CustomerCheckoutQuote = z.infer<typeof customerCheckoutQuoteSchema>;
export const acceptanceResultSchema = z.object({ order: z.object({ id: pricingIdentity }).strict(), created: z.boolean() }).strict();
export function quoteMatchesBasket(quote: CustomerCheckoutQuote, basket: BasketSelection): boolean {
  const selection = normalizeBasketSelection({ version: 1, lines: quote.lines.map(({ listingId, versionId, format, quantity }) => ({ listingId, versionId, format, quantity })) });
  return JSON.stringify(selection) === JSON.stringify(normalizeBasketSelection(basket));
}
