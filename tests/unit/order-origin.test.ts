import { describe, expect, it } from 'vitest';
import { isLegacyPrintOrder, legacyPrintOrder } from '@/lib/orders/origin';

const legacy = {
  origin: 'LEGACY_PRINT' as const, submissionId: 'original-submission', quantity: 40,
  zone: 'eu', weightGrams: 240, shippingBand: 0, unitPriceHuf: 400, printCostHuf: 16000,
  handlingCostHuf: 0, shippingCostHuf: 2000, discountHuf: 0, totalHuf: 18000,
  pricingConfigVersion: 4, vaultFeeHuf: 0, recipientName: 'Émilie', line1: 'Original address',
  city: 'London', postalCode: 'SW1A 1AA', countryCode: 'GB', fxRate: null,
};

describe('origin-specific legacy adapter', () => {
  it.each(['HUF', 'EUR', 'GBP'])('preserves all original %s values without conversion', currency => {
    const row = { ...legacy, currency };
    expect(isLegacyPrintOrder(row)).toBe(true);
    expect(legacyPrintOrder(row)).toBe(row);
    expect(legacyPrintOrder(row).fxRate).toBeNull();
  });
  it('never treats marketplace rows as legacy even if old scalar values are present', () => {
    const marketplace = { ...legacy, origin: 'MARKETPLACE' as const, currency: 'GBP' };
    expect(isLegacyPrintOrder(marketplace)).toBe(false);
    expect(() => legacyPrintOrder(marketplace)).toThrow('origin-specific workflow');
  });
  it.each(['submissionId', 'quantity', 'zone', 'totalHuf', 'countryCode', 'postalCode'] as const)(
    'does not invent a missing %s', field => {
      expect(() => legacyPrintOrder({ ...legacy, [field]: null })).toThrow('origin-specific workflow');
    },
  );
  it('keeps unknown or empty historical facts rather than retroactively validating shipping', () => {
    const row = { ...legacy, countryCode: '', zone: 'unrecorded-historical-zone' };
    expect(legacyPrintOrder(row)).toBe(row);
  });
});
