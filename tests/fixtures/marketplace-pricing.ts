import type { PricingConfiguration } from '@/lib/marketplace/pricing/schema';
import type { PricingInput, PricingLineInput } from '@/lib/marketplace/pricing/engine';

/** Synthetic arithmetic values only. Never import these into application defaults,
 * seeds, migration data, approved commercial settings, or live provider requests. */
export function syntheticMarketplacePricing(): PricingConfiguration {
  return {
    version: 1, currency: 'GBP', maxPhysicalCopies: 500, minimumChargePence: 30,
    physical: { basePence: 200, tiersEnabled: true, tiers: [{ min: 1, max: 2, unitPence: 200 }, { min: 3, max: 9, unitPence: 180 }, { min: 10, max: null, unitPence: 150 }],
      tax: { treatment: 'VAT', rateBps: 2000 }, commission: { kind: 'FIXED', pencePerUnit: 10 }, productionPence: 25, setupPence: 30, weightGrams: 10 },
    digital: { basePence: 199, promotionBps: 0, tax: { treatment: 'VAT', rateBps: 2000 }, commission: { kind: 'PERCENTAGE', rateBps: 1250 } },
    overrides: [], basketDiscount: { enabled: true, tiers: [{ min: 1, max: 10, rateBps: 0 }, { min: 11, max: 50, rateBps: 100 }, { min: 51, max: 100, rateBps: 200 }, { min: 101, max: null, rateBps: 300 }] },
    shipping: { packagingGrams: 50, packagingCostPence: 20, tax: { kind: 'FIXED', category: { treatment: 'VAT', rateBps: 2000 } },
      services: [{ id: 'synthetic-mainland', label: 'Synthetic test service', allowedOutwardPrefixes: ['SW'], excludedOutwardPrefixes: ['SW9'],
        bands: [{ maxWeightGrams: 200, pricePence: 300, costPence: 200 }, { maxWeightGrams: 10_000, pricePence: 600, costPence: 350 }] }] },
    processing: { fixedPence: 20, rateBps: 150 }, variable: { perOrderPence: 5, perTitlePence: 7, perCopyPence: 2, perDigitalLicensePence: 3 },
    profitability: { warning: { contributionPence: 0, marginBps: 1000 }, hard: { contributionPence: 0, marginBps: 0 } },
  };
}
export function pricingLine(rootId = 'title-a', quantity = 1, format: 'PHYSICAL' | 'DIGITAL' = 'PHYSICAL'): PricingLineInput {
  return { rootId, versionId: `${rootId}-edition`, authorId: `${rootId}-author`, format, quantity };
}
export function pricingInput(lines: PricingLineInput[] = [pricingLine()]): PricingInput {
  return { buyerId: 'independent-buyer', profileVersionId: 'synthetic-version', evaluatedAt: '2026-01-01T00:00:00.000Z', lines,
    destination: lines.some(l => l.format === 'PHYSICAL') ? { billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' } : { billingCountry: 'GB' } };
}
