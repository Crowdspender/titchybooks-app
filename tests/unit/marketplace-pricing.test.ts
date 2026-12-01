import { describe, expect, it } from 'vitest';
import { allocate, integer, MAX_PENCE, parsePounds, pence, roundRatio } from '@/lib/marketplace/pricing/money';
import { calculateMarketplace, customerPricing, extractTax, requireCheckoutEconomics } from '@/lib/marketplace/pricing/engine';
import { parsePricingConfiguration } from '@/lib/marketplace/pricing/schema';
import { catalogPrices } from '@/lib/marketplace/pricing/catalog-prices';
import { pricingInput, pricingLine, syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';

describe('public price whitelist', () => {
  it('shows format prices without disclosing commercial inputs or overriding format availability', () => {
    const config = syntheticMarketplacePricing();
    config.digital.promotionBps = 1000;
    config.overrides = [{ rootId: 'title-a', physical: { ...config.physical, basePence: 300, tiersEnabled: false, tiers: [] } }];
    const shown = catalogPrices(config, 'title-a', { physical: true, digital: true });
    expect(shown).toEqual({ currency: 'GBP', physical: { listUnitPence: 300, singleCopyPence: 300, tiers: [] }, digital: { listPence: 199, licensePence: 179 } });
    for (const secret of ['commission', 'production', 'cost', 'setup', 'authorId', 'tax']) expect(JSON.stringify(shown)).not.toContain(secret);
    expect(catalogPrices(config, 'title-a', { physical: false, digital: false })).toEqual({ currency: 'GBP', physical: null, digital: null });
  });
  it('matches single-license engine pricing and exposes coherent title tiers', () => {
    const config = syntheticMarketplacePricing();
    const shown = catalogPrices(config, 'title-a', { physical: true, digital: true });
    const calculated = calculateMarketplace(config, pricingInput([pricingLine('title-a', 1, 'DIGITAL')]));
    expect(shown.digital?.licensePence).toBe(calculated.lines[0].grossPence);
    expect(shown.physical?.tiers).toEqual(config.physical.tiers);
  });
});

describe('exact GBP arithmetic', () => {
  it.each([['0', 0], ['1.99', 199], ['1.9', 190], ['0.01', 1], ['999999.99', MAX_PENCE]])('parses %s into %i pence', (text, expected) => expect(parsePounds(text)).toBe(expected));
  it.each(['1.001', ' 1.99', '-1', '+1', '1e2', 'NaN', 'Infinity', '.99', '01.00', '1000000', '£1.99'])('rejects ambiguous or overflowing pounds %s', value => expect(() => parsePounds(value)).toThrow());
  it('rounds positive halves up and negative adjustments by negation', () => {
    expect(roundRatio(BigInt(1), BigInt(2))).toBe(BigInt(1)); expect(roundRatio(-BigInt(1), BigInt(2))).toBe(-BigInt(1));
    expect(roundRatio(BigInt(4), BigInt(10))).toBe(BigInt(0)); expect(roundRatio(BigInt(5), BigInt(10))).toBe(BigInt(1));
    expect(() => roundRatio(BigInt(1), BigInt(0))).toThrow(); expect(() => integer(0.1)).toThrow(); expect(() => pence(BigInt(MAX_PENCE) + BigInt(1))).toThrow();
  });
  it('conserves largest-remainder pennies with stable ties and arbitrary-size intermediate products', () => {
    expect([...allocate(BigInt(2), [{ key: 'b', weight: BigInt(1) }, { key: 'a', weight: BigInt(1) }, { key: 'c', weight: BigInt(1) }])]).toEqual([['a', BigInt(1)], ['b', BigInt(1)], ['c', BigInt(0)]]);
    for (let count = 1; count <= 100; count++) {
      const shares = Array.from({ length: count }, (_, i) => ({ key: String(i).padStart(3, '0'), weight: BigInt(i + 1) ** BigInt(5) }));
      const total = BigInt(count * 123456789);
      const result = allocate(total, shares);
      expect([...result.values()].reduce((sum, n) => sum + n, BigInt(0))).toBe(total);
      expect(allocate(total, shares.toReversed())).toEqual(result);
    }
    expect(() => allocate(BigInt(1), [{ key: 'a', weight: BigInt(0) }])).toThrow();
    expect(() => allocate(BigInt(1), [{ key: 'a', weight: BigInt(1) }, { key: 'a', weight: BigInt(2) }])).toThrow();
  });
});

describe('marketplace pricing and tax', () => {
  it('calculates a complete synthetic order including all modeled costs', () => {
    const result = calculateMarketplace(syntheticMarketplacePricing(), pricingInput());
    expect(result).toMatchObject({ currency: 'GBP', chargePence: 500, taxPence: 83, netRevenuePence: 417, contributionPence: 90,
      costs: { productionPence: 25, setupPence: 30, processingPence: 28, commissionPence: 10, variablePence: 14, packagingPence: 20, carrierPence: 200, totalPence: 327 } });
    expect(result.lines[0]).toMatchObject({ grossPence: 200, netPence: 167, taxPence: 33, eligibleNetPence: 167, commissionPence: 10 });
    expect(() => requireCheckoutEconomics(result)).not.toThrow();
  });
  it.each([[1, 200], [2, 200], [3, 180], [4, 180], [8, 180], [9, 180], [10, 150], [11, 150], [500, 150]])('prices title quantity %i at %i', (count, unit) => {
    expect(calculateMarketplace(syntheticMarketplacePricing(), pricingInput([pricingLine('a', count)])).lines[0].tierUnitPence).toBe(unit);
  });
  it.each([[1, 0], [9, 0], [10, 0], [11, 100], [12, 100], [49, 100], [50, 100], [51, 200], [52, 200], [99, 200], [100, 200], [101, 300], [102, 300], [500, 300]])('uses basket rate at physical quantity %i', (count, rate) => {
    expect(calculateMarketplace(syntheticMarketplacePricing(), pricingInput([pricingLine('a', count)])).basketRateBps).toBe(rate);
  });
  it('merges duplicate physical lines before tiers and duplicate licenses into one', () => {
    const input = pricingInput([pricingLine('a', 2), pricingLine('a', 1), pricingLine('a', 1, 'DIGITAL'), pricingLine('a', 1, 'DIGITAL')]);
    const result = calculateMarketplace(syntheticMarketplacePricing(), input);
    expect(result.counts).toEqual({ publications: 1, physicalTitles: 1, physicalCopies: 3, digitalLicenses: 1 });
    expect(result.lines.find(l => l.format === 'PHYSICAL')).toMatchObject({ quantity: 3, tierUnitPence: 180 });
    expect(calculateMarketplace(syntheticMarketplacePricing(), { ...input, lines: input.lines.toReversed() })).toEqual(result);
  });
  it('rejects conflicting editions, spoofed author identity, invalid quantity, and extra money fields', () => {
    const config = syntheticMarketplacePricing(); const first = pricingLine();
    for (const second of [{ ...first, versionId: 'new' }, { ...first, authorId: 'different' }, { ...first, quantity: 0 }, { ...first, quantity: 1.5 }, { ...first, quantity: 501 }, { ...first, pricePence: 1 }]) {
      expect(() => calculateMarketplace(config, pricingInput([first, second]))).toThrow();
    }
    expect(() => calculateMarketplace(config, pricingInput([pricingLine('a', 2, 'DIGITAL')]))).toThrow(/one personal license/);
  });
  it('keeps per-title tiers independent from physical basket totals and PDFs', () => {
    const result = calculateMarketplace(syntheticMarketplacePricing(), pricingInput([pricingLine('a', 6), pricingLine('b', 5), pricingLine('c', 1, 'DIGITAL')]));
    expect(result.lines.filter(l => l.format === 'PHYSICAL').map(l => l.tierUnitPence)).toEqual([180, 180]);
    expect(result.basketDiscountPence).toBe(20); expect(result.basketRateBps).toBe(100);
    expect(result.lines.find(l => l.format === 'DIGITAL')).toMatchObject({ basketDiscountPence: 0, tierDiscountPence: 0, grossPence: 199 });
    expect(result.shipping.weightGrams).toBe(160);
  });
  it('uses coherent publication overrides, including prices, costs, tax, and commission', () => {
    const config = syntheticMarketplacePricing();
    config.overrides = [{ rootId: 'a', physical: { ...config.physical, basePence: 777, tiersEnabled: false, tiers: [], setupPence: 100, productionPence: 40, commission: { kind: 'PERCENTAGE', rateBps: 1000 }, tax: { treatment: 'EXEMPT', rateBps: 0 } } }];
    const result = calculateMarketplace(config, pricingInput([pricingLine('a', 10)]));
    expect(result.lines[0]).toMatchObject({ tierUnitPence: 777, grossPence: 7770, taxPence: 0, commissionPence: 777, productionPence: 400, setupPence: 100 });
  });
  it('allows mechanisms to be disabled without discarding their saved tiers', () => {
    const config = syntheticMarketplacePricing(); config.physical.tiersEnabled = false; config.basketDiscount.enabled = false;
    const result = calculateMarketplace(config, pricingInput([pricingLine('a', 20)]));
    expect(result.lines[0].tierUnitPence).toBe(200); expect(result.tierDiscountPence).toBe(0); expect(result.basketDiscountPence).toBe(0);
  });
  it('excludes self-purchases while preserving eligibility evidence on other authors', () => {
    const input = pricingInput([pricingLine('a', 2), pricingLine('b', 3), pricingLine('a', 1, 'DIGITAL')]); input.buyerId = 'a-author';
    const result = calculateMarketplace(syntheticMarketplacePricing(), input);
    expect(result.lines.filter(l => l.authorId === input.buyerId).every(l => l.commissionPence === 0 && l.eligibleNetPence === 0 && l.commissionEligibility === 'SELF_PURCHASE')).toBe(true);
    expect(result.lines.find(l => l.rootId === 'b')).toMatchObject({ commissionPence: 30, commissionEligibility: 'ELIGIBLE' });
  });
  it('applies explicit digital promotions before percentage commission and excludes tax', () => {
    const config = syntheticMarketplacePricing(); config.digital.promotionBps = 1000;
    const result = calculateMarketplace(config, pricingInput([pricingLine('a', 1, 'DIGITAL')]));
    expect(result.lines[0]).toMatchObject({ digitalPromotionPence: 20, grossPence: 179, taxPence: 30, netPence: 149, commissionPence: 19 });
    expect(result.shipping).toMatchObject({ grossPence: 0, weightGrams: 0, taxPence: 0, carrierCostPence: 0, packagingCostPence: 0 });
    expect(result.contributionPerPhysicalCopyPence).toBeNull(); expect(result.physicalContributionPence).toBe(0);
  });
  it.each(['ZERO_RATED', 'EXEMPT', 'NOT_REGISTERED'] as const)('preserves %s treatment rather than collapsing it into VAT', treatment => {
    expect(extractTax(101, { treatment, rateBps: 0 })).toEqual({ taxPence: 0, netPence: 101, category: { treatment, rateBps: 0 } });
  });
  it('conserves tax and allocated shipping pennies across different tax categories', () => {
    const config = syntheticMarketplacePricing(); config.shipping.tax = { kind: 'PROPORTIONAL' };
    config.shipping.services[0].bands[0].pricePence = 301;
    config.overrides = [{ rootId: 'b', physical: { ...config.physical, tax: { treatment: 'ZERO_RATED', rateBps: 0 } } }];
    const result = calculateMarketplace(config, pricingInput([pricingLine('a'), pricingLine('b')]));
    expect(result.shipping.taxAllocations.map(a => [a.grossPence, a.taxPence])).toEqual([[151, 25], [150, 0]]);
    expect(result.shipping.netPence + result.shipping.taxPence).toBe(301);
    for (const line of result.lines) expect(line.netPence + line.taxPence).toBe(line.grossPence);
    expect(result.netRevenuePence + result.taxPence).toBe(result.chargePence);
  });
  it.each([{ billingCountry: 'US' }, { billingCountry: 'GB', shippingCountry: 'US', postcode: 'SW1A 1AA' },
    { billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW9 1AA' }, { billingCountry: 'GB', shippingCountry: 'GB', postcode: 'EH1 1AA' },
    { billingCountry: 'GB', shippingCountry: 'GB', postcode: 'not-a-postcode' }])('fails closed for unsupported destination %j', destination => {
    expect(() => calculateMarketplace(syntheticMarketplacePricing(), { ...pricingInput(), destination })).toThrow();
  });
  it('requires digital UK billing facts but rejects digital-only shipping and client zone assertions', () => {
    const input = pricingInput([pricingLine('a', 1, 'DIGITAL')]); const config = syntheticMarketplacePricing();
    expect(() => calculateMarketplace(config, { ...input, destination: { billingCountry: 'US' } })).toThrow();
    expect(() => calculateMarketplace(config, { ...input, destination: { billingCountry: 'GB', postcode: 'SW1A 1AA' } })).toThrow();
    expect(() => calculateMarketplace(config, { ...pricingInput(), destination: { ...pricingInput().destination, zone: 'GB' } })).toThrow();
  });
  it('rejects ambiguous postcode services and exact overweight boundaries', () => {
    const config = syntheticMarketplacePricing(); config.shipping.services[0].bands = [{ maxWeightGrams: 60, pricePence: 1, costPence: 1 }];
    expect(calculateMarketplace(config, pricingInput()).shipping.weightGrams).toBe(60);
    expect(() => calculateMarketplace(config, pricingInput([pricingLine('a', 2)]))).toThrow(/weight limit/);
    config.shipping.services.push({ ...config.shipping.services[0], id: 'ambiguous' });
    expect(() => calculateMarketplace(config, pricingInput())).toThrow(/unambiguous/);
  });
  it('does not leak private economics in customer serialization', () => {
    const dto = JSON.stringify(customerPricing(calculateMarketplace(syntheticMarketplacePricing(), pricingInput())));
    for (const key of ['authorId', 'commission', 'production', 'cost', 'margin', 'contribution', 'rateBps', 'profileVersion']) expect(dto).not.toContain(key);
    expect(JSON.parse(dto)).toMatchObject({ currency: 'GBP', chargePence: 500 });
  });
  it('never clamps overflows, low provider charges, or hard-limit violations', () => {
    const config = syntheticMarketplacePricing(); config.physical.basePence = MAX_PENCE; config.physical.tiersEnabled = false;
    expect(() => calculateMarketplace(config, pricingInput([pricingLine('a', 2)]))).toThrow(/limit/);
    const low = syntheticMarketplacePricing(); low.digital.basePence = 1;
    const result = calculateMarketplace(low, pricingInput([pricingLine('a', 1, 'DIGITAL')]));
    expect(result.chargePence).toBe(1); expect(result.contributionPence).toBeLessThan(0); expect(result.chargeValid).toBe(false);
    expect(() => requireCheckoutEconomics(result)).toThrow(/minimum/);
    const hard = syntheticMarketplacePricing(); hard.profitability.hard.contributionPence = 1000;
    expect(() => requireCheckoutEconomics(calculateMarketplace(hard, pricingInput()))).toThrow(/profitability/);
  });
  it('reports undefined margin and per-copy metrics as null, not fake zero profit', () => {
    const config = syntheticMarketplacePricing(); config.digital.basePence = 0;
    const result = calculateMarketplace(config, pricingInput([pricingLine('a', 1, 'DIGITAL')]));
    expect(result.marginBps).toBeNull(); expect(result.contributionPerPhysicalCopyPence).toBeNull(); expect(result.hardBreaches).toContain('MARGIN');
  });
  it('shares costs exactly while retaining distinct-title setup and physical-only shipping costs', () => {
    const config = syntheticMarketplacePricing();
    const same = calculateMarketplace(config, pricingInput([pricingLine('a', 10)]));
    const distinct = calculateMarketplace(config, pricingInput(Array.from({ length: 10 }, (_, i) => pricingLine(`t${i}`))));
    expect(same.costs.setupPence).toBe(30); expect(distinct.costs.setupPence).toBe(300);
    const mixed = calculateMarketplace(config, pricingInput([pricingLine('a', 10), pricingLine('a', 1, 'DIGITAL'), pricingLine('b', 1, 'DIGITAL')]));
    expect(mixed.physicalContributionPence + mixed.digitalContributionPence).toBe(mixed.contributionPence);
    expect(mixed.lines.reduce((s, l) => s + l.sharedOrderCostPence, 0)).toBe(mixed.costs.processingPence + config.variable.perOrderPence);
    expect(mixed.lines.reduce((s, l) => s + l.titleVariablePence, 0)).toBe(2 * config.variable.perTitlePence);
    const physicalCosts = mixed.lines.filter(l => l.format === 'PHYSICAL').reduce((s, l) => s + l.productionPence + l.setupPence + l.directVariablePence + l.titleVariablePence + l.sharedOrderCostPence + l.commissionPence, 0);
    expect(mixed.physicalContributionPence).toBe(mixed.lines.filter(l => l.format === 'PHYSICAL').reduce((s, l) => s + l.netPence, 0) + mixed.shipping.netPence - mixed.shipping.carrierCostPence - mixed.shipping.packagingCostPence - physicalCosts);
  });
  it('supports fixed PDF commissions and uses unrounded ratios for hard margin checks', () => {
    const config = syntheticMarketplacePricing(); config.digital.commission = { kind: 'FIXED', pencePerUnit: 17 };
    expect(calculateMarketplace(config, pricingInput([pricingLine('a', 1, 'DIGITAL')])).lines[0].commissionPence).toBe(17);
    config.physical.setupPence = 50;
    const baseline = calculateMarketplace(config, pricingInput());
    config.profitability.hard.marginBps = baseline.marginBps!;
    const result = calculateMarketplace(config, pricingInput());
    // The display rounds 70/417 to 1679 bps, but the exact value is below 1679.
    expect(result.marginBps).toBe(1679); expect(result.hardBreaches).toContain('MARGIN');
  });
  it('rejects missing proportional shipping-tax basis and aggregate provider overflow', () => {
    const config = syntheticMarketplacePricing(); config.shipping.tax = { kind: 'PROPORTIONAL' };
    config.basketDiscount = { enabled: true, tiers: [{ min: 1, max: null, rateBps: 10_000 }] };
    expect(() => calculateMarketplace(config, pricingInput())).toThrow(/allocation basis/);
    const overflow = syntheticMarketplacePricing(); overflow.digital.basePence = MAX_PENCE;
    expect(() => calculateMarketplace(overflow, pricingInput([pricingLine('a', 1, 'DIGITAL'), pricingLine('b', 1, 'DIGITAL')]))).toThrow(/limit/);
  });
  it('conserves charge, tax, discounts, costs, and contribution across 100 deterministic mixed baskets', () => {
    const config = syntheticMarketplacePricing();
    for (let i = 1; i <= 100; i++) {
      const result = calculateMarketplace(config, pricingInput([pricingLine('a', i), pricingLine('b', 101 - i), pricingLine('a', 1, 'DIGITAL')]));
      expect(result.lines.reduce((s, l) => s + l.basketDiscountPence, 0)).toBe(result.basketDiscountPence);
      expect(result.originalPence - result.tierDiscountPence - result.digitalPromotionPence - result.basketDiscountPence + result.shipping.grossPence).toBe(result.chargePence);
      expect(result.lines.reduce((s, l) => s + l.netPence + l.taxPence, 0) + result.shipping.grossPence).toBe(result.chargePence);
      expect(result.costs.totalPence + result.contributionPence).toBe(result.netRevenuePence);
      expect(result.physicalContributionPence + result.digitalContributionPence).toBe(result.contributionPence);
    }
  });
});

describe('configuration completeness', () => {
  it.each(['physical', 'digital', 'shipping', 'processing', 'variable', 'profitability', 'minimumChargePence'])('never invents missing %s configuration', field => {
    const config = { ...syntheticMarketplacePricing() } as Record<string, unknown>; delete config[field];
    expect(() => parsePricingConfiguration(config)).toThrow();
  });
  it('rejects gaps, overlaps, unordered tiers, incomplete overrides, duplicate roots, tax ambiguity, and currency changes', () => {
    const mutations: ((config: ReturnType<typeof syntheticMarketplacePricing>) => void)[] = [
      c => { c.physical.tiers[0].min = 2; }, c => { c.physical.tiers[1].min = 2; }, c => { c.physical.tiers[1].min = 4; },
      c => { c.physical.tiers[0].max = null; }, c => { c.physical.tiers[2].max = 499; }, c => { c.physical.tiers[2].unitPence = 201; },
      c => { c.overrides = [{ rootId: 'a' }]; }, c => { c.overrides = [{ rootId: 'a', digital: c.digital }, { rootId: 'a', digital: c.digital }]; },
      c => { c.physical.tax = { treatment: 'VAT', rateBps: 0 }; }, c => { c.shipping.services[0].bands.reverse(); },
    ];
    for (const mutate of mutations) { const config = syntheticMarketplacePricing(); mutate(config); expect(() => parsePricingConfiguration(config)).toThrow(); }
    expect(() => parsePricingConfiguration({ ...syntheticMarketplacePricing(), currency: 'HUF' })).toThrow();
    expect(() => parsePricingConfiguration({ ...syntheticMarketplacePricing(), approved: true })).toThrow();
  });
});
