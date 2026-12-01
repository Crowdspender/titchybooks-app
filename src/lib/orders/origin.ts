import type { OrderOrigin } from '@prisma/client';

export const LEGACY_PRINT_ORIGIN = 'LEGACY_PRINT' as const;
export const MARKETPLACE_ORIGIN = 'MARKETPLACE' as const;

/** A GBP currency or a paid state never identifies an order's commercial model. */
export function isLegacyPrintOrder<T extends { origin: OrderOrigin }>(order: T): order is T & { origin: 'LEGACY_PRINT' } {
  return order.origin === LEGACY_PRINT_ORIGIN;
}

export class OrderOriginMismatch extends Error {
  readonly code = 'ORDER_ORIGIN_MISMATCH';
  constructor() { super('This order requires its origin-specific workflow. Its accepted terms are unchanged.'); }
}

const legacyStringFields = ['submissionId', 'zone', 'recipientName', 'line1', 'city', 'postalCode', 'countryCode'] as const;
const legacyNumberFields = ['quantity', 'weightGrams', 'shippingBand', 'unitPriceHuf', 'printCostHuf',
  'handlingCostHuf', 'shippingCostHuf', 'discountHuf', 'totalHuf', 'pricingConfigVersion', 'vaultFeeHuf'] as const;

type LegacyStringField = typeof legacyStringFields[number];
type LegacyNumberField = typeof legacyNumberFields[number];
export type LegacyPrintColumns = Record<LegacyStringField, string> & Record<LegacyNumberField, number>;
type CompatibleOrder = { origin: OrderOrigin } &
  Record<LegacyStringField, string | null> & Record<LegacyNumberField, number | null>;

/** Explicit adapter for legacy-only readers. Do not fill missing fields with
 * invented HUF, addresses, or quantities when marketplace columns become nullable.
 * This checks shape only, preserving original historical values verbatim. */
export function legacyPrintOrder<T extends CompatibleOrder>(order: T): T & LegacyPrintColumns & { origin: 'LEGACY_PRINT' } {
  if (!isLegacyPrintOrder(order) ||
      legacyStringFields.some(field => typeof order[field] !== 'string') ||
      legacyNumberFields.some(field => typeof order[field] !== 'number' || !Number.isFinite(order[field]))) {
    throw new OrderOriginMismatch();
  }
  return order as T & LegacyPrintColumns & { origin: 'LEGACY_PRINT' };
}
