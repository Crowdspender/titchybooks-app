import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { basketSelectionSchema, normalizeBasketSelection } from './basket';
import { MarketplacePricingError } from './pricing/money';

const validUnicode = (value: string) => {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false;
  }
  return true;
};
const text = (max: number) => z.string().trim().min(1).max(max)
  .refine(value => !/[\x00-\x1f\x7f]/.test(value), 'Control characters are not allowed.')
  .refine(validUnicode, 'Text must contain valid Unicode.');
const country = z.string().trim().toUpperCase().length(2);
export const checkoutAddressSchema = z.object({
  name: text(200), line1: text(200), line2: text(200).nullable(), city: text(100),
  region: text(100).nullable(), postcode: text(16).transform(value => value.toUpperCase().replace(/\s/g, '')), country,
}).strict();
const inputSchema = z.object({
  basket: basketSelectionSchema, billingCountry: country,
  shippingAddress: checkoutAddressSchema.nullable(),
  code: z.string().trim().toUpperCase().max(40).nullable().transform(value => value || null),
}).strict();
export type CheckoutInput = z.infer<typeof inputSchema>;

/** Request data selects identifiers and destination facts, never financial terms,
 * publication ownership, an evaluation clock, or an override of hard limits. */
export function normalizeCheckoutInput(raw: unknown): CheckoutInput {
  const input = inputSchema.parse(raw);
  const basket = normalizeBasketSelection(input.basket);
  if (!basket.lines.length) throw new MarketplacePricingError('INVALID_BASKET', 'Add a book before requesting a quote.');
  if (input.billingCountry !== 'GB') throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'UK billing/tax-country confirmation is required.');
  const physical = basket.lines.some(line => line.format === 'PHYSICAL');
  if (physical && (!input.shippingAddress || input.shippingAddress.country !== 'GB')) {
    throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'A supported UK delivery address is required.');
  }
  if (!physical && input.shippingAddress) throw new MarketplacePricingError('INVALID_BASKET', 'Digital-only baskets do not have a delivery address.');
  return { ...input, basket };
}
export function checkoutInputDigest(buyerId: string, input: CheckoutInput) {
  return digest({ origin: 'MARKETPLACE', version: 1, buyerId, input });
}
