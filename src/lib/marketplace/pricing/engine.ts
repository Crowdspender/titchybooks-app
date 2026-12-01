import { z } from 'zod';
import { allocate, BPS, compareKey, integer, MarketplacePricingError, pence, roundRatio } from './money';
import { MAX_BASKET_LINES, MAX_PHYSICAL_COPIES, parsePricingConfiguration, pricingIdentity, type PricingConfiguration, type TaxCategory } from './schema';

const lineSchema = z.object({ rootId: pricingIdentity, versionId: pricingIdentity, authorId: pricingIdentity,
  format: z.enum(['PHYSICAL', 'DIGITAL']), quantity: z.number().int().min(1).max(MAX_PHYSICAL_COPIES) }).strict();
const basketSchema = z.object({ buyerId: pricingIdentity, profileVersionId: pricingIdentity,
  evaluatedAt: z.string().datetime(), lines: z.array(lineSchema).min(1).max(MAX_BASKET_LINES),
  destination: z.object({ billingCountry: z.string().length(2), shippingCountry: z.string().length(2).optional(), postcode: z.string().max(16).optional() }).strict(),
}).strict();
export type PricingInput = z.infer<typeof basketSchema>;
export type PricingLineInput = z.infer<typeof lineSchema>;
export type NormalizedLine = PricingLineInput & { key: string };

function normalizeBasket(raw: PricingLineInput[], maxCopies: number): NormalizedLine[] {
  const roots = new Map<string, string>(); const versions = new Map<string, string>(); const lines = new Map<string, NormalizedLine>();
  for (const line of raw) {
    if (roots.has(line.rootId) && roots.get(line.rootId) !== line.versionId) throw new MarketplacePricingError('INVALID_BASKET', 'Only one edition of each publication is permitted.');
    const identity = `${line.rootId}:${line.authorId}`;
    if (versions.has(line.versionId) && versions.get(line.versionId) !== identity) throw new MarketplacePricingError('INVALID_BASKET', 'Conflicting publication identity.');
    if (line.format === 'DIGITAL' && line.quantity !== 1) throw new MarketplacePricingError('INVALID_BASKET', 'A PDF is one personal license per edition.');
    roots.set(line.rootId, line.versionId); versions.set(line.versionId, identity);
    const key = `${line.versionId}:${line.format}`;
    const previous = lines.get(key);
    lines.set(key, { ...line, key, quantity: line.format === 'DIGITAL' ? 1 : line.quantity + (previous?.quantity ?? 0) });
  }
  const result = [...lines.values()].sort((a, b) => compareKey(a.key, b.key));
  if (result.reduce((sum, line) => sum + (line.format === 'PHYSICAL' ? line.quantity : 0), 0) > maxCopies) {
    throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'This quantity needs a manual quote.');
  }
  return result;
}
export function extractTax(grossPence: number, category: TaxCategory) {
  const gross = integer(grossPence); const tax = roundRatio(gross * integer(category.rateBps), BPS + integer(category.rateBps));
  return { taxPence: pence(tax), netPence: pence(gross - tax), category };
}
function tierAt<T extends { min: number; max: number | null }>(rows: T[], count: number): T {
  const tier = rows.find(row => count >= row.min && (row.max === null || count <= row.max));
  if (!tier) throw new MarketplacePricingError('INVALID_CONFIGURATION', 'No tier covers this quantity.');
  return tier;
}
function shippingQuote(config: PricingConfiguration, input: PricingInput, physical: { key: string; quantity: number; grossPence: number; tax: TaxCategory; weightGrams: number }[]) {
  if (!physical.length) return { serviceId: null, serviceLabel: null, postcode: null, weightGrams: 0, grossPence: 0, netPence: 0, taxPence: 0, carrierCostPence: 0, packagingCostPence: 0, taxAllocations: [] as { key: string; grossPence: number; netPence: number; taxPence: number; category: TaxCategory }[] };
  const postcode = (input.destination.postcode ?? '').toUpperCase().replace(/\s/g, '');
  if (input.destination.shippingCountry?.toUpperCase() !== 'GB' || !/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(postcode)) {
    throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'A supported UK delivery country and postcode are required.');
  }
  const outward = postcode.slice(0, -3);
  const services = config.shipping.services.filter(s => s.allowedOutwardPrefixes.some(p => outward.startsWith(p)) && !s.excludedOutwardPrefixes.some(p => outward.startsWith(p)));
  if (services.length !== 1) throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'No unambiguous approved delivery service covers this postcode.');
  const weightGrams = config.shipping.packagingGrams + physical.reduce((sum, line) => sum + line.weightGrams * line.quantity, 0);
  const service = services[0]; const band = service.bands.find(b => weightGrams <= b.maxWeightGrams);
  if (!band) throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'This shipment exceeds the approved weight limit.');
  let taxAllocations;
  if (config.shipping.tax.kind === 'FIXED') {
    taxAllocations = [{ key: 'shipping', grossPence: band.pricePence, ...extractTax(band.pricePence, config.shipping.tax.category) }];
  } else {
    // Zero-revenue mixed tax categories do not provide a valid proportional basis.
    const shares = physical.map(line => ({ key: line.key, weight: integer(line.grossPence) }));
    if (!shares.some(s => s.weight > BigInt(0)) && band.pricePence > 0) throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'Shipping tax needs a nonzero item-revenue allocation basis.');
    const allocation = allocate(integer(band.pricePence), shares);
    taxAllocations = physical.map(line => { const grossPence = pence(allocation.get(line.key)!); return { key: line.key, grossPence, ...extractTax(grossPence, line.tax) }; });
  }
  const taxPence = pence(taxAllocations.reduce((sum, row) => sum + integer(row.taxPence), BigInt(0)));
  return { serviceId: service.id, serviceLabel: service.label, postcode, weightGrams, grossPence: band.pricePence,
    netPence: band.pricePence - taxPence, taxPence, carrierCostPence: band.costPence, packagingCostPence: config.shipping.packagingCostPence, taxAllocations };
}

/** Pure, deterministic economics. Trusted server publication identities are inputs;
 * this calculator neither authorizes listings nor makes a draft eligible for sale. */
export function calculateMarketplace(rawConfiguration: unknown, rawInput: unknown) {
  const config = parsePricingConfiguration(rawConfiguration);
  const parsed = basketSchema.safeParse(rawInput);
  if (!parsed.success) throw new MarketplacePricingError('INVALID_BASKET', 'Invalid basket or evaluation context.');
  const input = parsed.data;
  if (input.destination.billingCountry.toUpperCase() !== 'GB') throw new MarketplacePricingError('MANUAL_QUOTE_REQUIRED', 'UK billing/tax-country confirmation is required.');
  const normalized = normalizeBasket(input.lines, config.maxPhysicalCopies);
  const physicalCopies = normalized.reduce((sum, line) => sum + (line.format === 'PHYSICAL' ? line.quantity : 0), 0);
  const digitalLicenses = normalized.filter(line => line.format === 'DIGITAL').length;
  if (!physicalCopies && (input.destination.shippingCountry !== undefined || input.destination.postcode !== undefined)) {
    throw new MarketplacePricingError('INVALID_BASKET', 'Digital-only baskets do not have a delivery address.');
  }
  const preliminary = normalized.map(line => {
    const override = config.overrides.find(o => o.rootId === line.rootId);
    const physical = line.format === 'PHYSICAL' ? override?.physical ?? config.physical : null;
    const rule = physical ?? override?.digital ?? config.digital;
    const unitPence = physical?.tiersEnabled ? tierAt(physical.tiers, line.quantity).unitPence : rule.basePence;
    const originalPence = pence(integer(rule.basePence) * integer(line.quantity));
    const postTierPence = pence(integer(unitPence) * integer(line.quantity));
    const digitalPromotionPence = line.format === 'DIGITAL' ? pence(roundRatio(integer(postTierPence) * integer((override?.digital ?? config.digital).promotionBps), BPS)) : 0;
    return { ...line, rule, unitPence, originalPence, postTierPence, tierDiscountPence: originalPence - postTierPence, digitalPromotionPence,
      productionPence: physical ? pence(integer(physical.productionPence) * integer(line.quantity)) : 0,
      setupPence: physical?.setupPence ?? 0, weightGrams: physical?.weightGrams ?? 0 };
  });
  const physicalPostTier = preliminary.filter(l => l.format === 'PHYSICAL').reduce((sum, l) => sum + integer(l.postTierPence), BigInt(0));
  const basketRateBps = physicalCopies && config.basketDiscount.enabled ? tierAt(config.basketDiscount.tiers, physicalCopies).rateBps : 0;
  const basketDiscountPence = pence(roundRatio(physicalPostTier * integer(basketRateBps), BPS));
  const allocations = allocate(integer(basketDiscountPence), preliminary.filter(l => l.format === 'PHYSICAL').map(l => ({ key: l.key, weight: integer(l.postTierPence) })));
  const calculated = preliminary.map(line => {
    const basketDiscount = pence(allocations.get(line.key) ?? BigInt(0));
    const grossPence = line.postTierPence - basketDiscount - line.digitalPromotionPence;
    const tax = extractTax(grossPence, line.rule.tax);
    const eligible = line.authorId !== input.buyerId; const commission = line.rule.commission;
    const commissionPence = !eligible ? 0 : pence(commission.kind === 'FIXED' ? integer(commission.pencePerUnit) * integer(line.quantity) : roundRatio(integer(tax.netPence) * integer(commission.rateBps), BPS));
    return { key: line.key, rootId: line.rootId, versionId: line.versionId, authorId: line.authorId, format: line.format, quantity: line.quantity,
      listUnitPence: line.rule.basePence, tierUnitPence: line.unitPence, originalPence: line.originalPence, tierDiscountPence: line.tierDiscountPence,
      digitalPromotionPence: line.digitalPromotionPence, basketDiscountPence: basketDiscount, grossPence, netPence: tax.netPence, taxPence: tax.taxPence, tax: tax.category,
      eligibleNetPence: eligible ? tax.netPence : 0, commissionEligibility: eligible ? 'ELIGIBLE' as const : 'SELF_PURCHASE' as const,
      commissionRule: commission, commissionPence, productionPence: line.productionPence, setupPence: line.setupPence, weightGrams: line.weightGrams,
      directVariablePence: pence(integer(line.quantity) * integer(line.format === 'PHYSICAL' ? config.variable.perCopyPence : config.variable.perDigitalLicensePence)),
    };
  });
  const shipping = shippingQuote(config, input, calculated.filter(line => line.format === 'PHYSICAL'));
  const sum = (field: 'grossPence' | 'netPence' | 'originalPence' | 'tierDiscountPence' | 'digitalPromotionPence' | 'taxPence' | 'commissionPence' | 'productionPence' | 'setupPence' | 'directVariablePence') => calculated.reduce((total, line) => total + integer(line[field]), BigInt(0));
  const chargePence = pence(sum('grossPence') + integer(shipping.grossPence));
  const netRevenuePence = pence(sum('netPence') + integer(shipping.netPence));
  const processingPence = pence(integer(config.processing.fixedPence) + roundRatio(integer(chargePence) * integer(config.processing.rateBps), BPS));
  const roots = [...new Set(calculated.map(l => l.rootId))];
  // Shared costs use item net revenue. If that is zero, explicit unit counts
  // provide a deterministic accounting fallback, never invented revenue.
  const costShares = (rows: typeof calculated) => rows.map(l => ({ key: l.key, weight: rows.some(r => r.netPence > 0) ? integer(l.netPence) : integer(l.quantity) }));
  const sharedCosts = allocate(integer(processingPence) + integer(config.variable.perOrderPence), costShares(calculated));
  const titleCosts = new Map<string, bigint>();
  for (const root of roots) for (const [key, cost] of allocate(integer(config.variable.perTitlePence), costShares(calculated.filter(l => l.rootId === root)))) titleCosts.set(key, cost);
  const lines = calculated.map(line => ({ ...line, sharedOrderCostPence: pence(sharedCosts.get(line.key)!), titleVariablePence: pence(titleCosts.get(line.key)!) }));
  const physicalNet = lines.filter(l => l.format === 'PHYSICAL').reduce((total, l) => total + integer(l.netPence), BigInt(0));
  const directCosts = (line: typeof lines[number]) => integer(line.productionPence) + integer(line.setupPence) + integer(line.directVariablePence) + integer(line.titleVariablePence) + integer(line.sharedOrderCostPence) + integer(line.commissionPence);
  const allCosts = lines.reduce((total, line) => total + directCosts(line), BigInt(0)) + integer(shipping.carrierCostPence) + integer(shipping.packagingCostPence);
  const contributionPence = pence(integer(netRevenuePence) - allCosts);
  const physicalContributionPence = pence(physicalNet + integer(shipping.netPence) - integer(shipping.carrierCostPence) - integer(shipping.packagingCostPence) - lines.filter(l => l.format === 'PHYSICAL').reduce((total, line) => total + directCosts(line), BigInt(0)));
  const breaches = (target: PricingConfiguration['profitability']['hard']) => [
    ...(target.contributionPence !== null && contributionPence < target.contributionPence ? ['CONTRIBUTION'] : []),
    ...(target.marginBps !== null && (netRevenuePence === 0 || BigInt(contributionPence) * BPS < integer(netRevenuePence) * integer(target.marginBps)) ? ['MARGIN'] : []),
  ];
  return { version: 1 as const, currency: 'GBP' as const, profileVersionId: input.profileVersionId, evaluatedAt: input.evaluatedAt,
    lines, shipping, counts: { publications: roots.length, physicalTitles: lines.filter(l => l.format === 'PHYSICAL').length, physicalCopies, digitalLicenses },
    originalPence: pence(sum('originalPence')), tierDiscountPence: pence(sum('tierDiscountPence')), digitalPromotionPence: pence(sum('digitalPromotionPence')), basketRateBps, basketDiscountPence,
    physicalRevenuePence: pence(lines.filter(l => l.format === 'PHYSICAL').reduce((total, line) => total + integer(line.grossPence), BigInt(0))),
    digitalRevenuePence: pence(lines.filter(l => l.format === 'DIGITAL').reduce((total, line) => total + integer(line.grossPence), BigInt(0))),
    chargePence, taxPence: pence(sum('taxPence') + integer(shipping.taxPence)), netRevenuePence,
    costs: { productionPence: pence(sum('productionPence')), setupPence: pence(sum('setupPence')), processingPence, commissionPence: pence(sum('commissionPence')),
      variablePence: pence(sum('directVariablePence') + integer(config.variable.perTitlePence) * BigInt(roots.length) + integer(config.variable.perOrderPence)),
      packagingPence: shipping.packagingCostPence, carrierPence: shipping.carrierCostPence, totalPence: pence(allCosts) },
    contributionPence, physicalContributionPence, digitalContributionPence: contributionPence - physicalContributionPence,
    marginBps: netRevenuePence ? Number(roundRatio(BigInt(contributionPence) * BPS, integer(netRevenuePence))) : null,
    contributionPerPhysicalCopyPence: physicalCopies ? pence(roundRatio(BigInt(physicalContributionPence), integer(physicalCopies))) : null,
    warnings: breaches(config.profitability.warning), hardBreaches: breaches(config.profitability.hard),
    chargeValid: chargePence >= config.minimumChargePence,
  };
}
export type MarketplaceCalculation = ReturnType<typeof calculateMarketplace>;

/** No unchecked override boolean is accepted. An audited override must be handled
 * by a server authorization service bound to the exact immutable profile version. */
export function requireCheckoutEconomics(result: MarketplaceCalculation): void {
  if (!result.chargeValid) throw new MarketplacePricingError('INVALID_AMOUNT', 'The accepted charge is below the configured provider minimum.');
  if (result.hardBreaches.length) throw new MarketplacePricingError('PROFITABILITY_LIMIT', 'The basket breaches an approved profitability limit.');
}
/** Explicit customer whitelist: no costs, commission terms, author IDs, or rules. */
export function customerPricing(result: MarketplaceCalculation) {
  return { currency: result.currency, lines: result.lines.map(l => ({ versionId: l.versionId, format: l.format, quantity: l.quantity,
    listUnitPence: l.listUnitPence, tierUnitPence: l.tierUnitPence, originalPence: l.originalPence, tierDiscountPence: l.tierDiscountPence,
    digitalPromotionPence: l.digitalPromotionPence, basketDiscountPence: l.basketDiscountPence, grossPence: l.grossPence, taxPence: l.taxPence })),
    basketDiscountPence: result.basketDiscountPence, shippingPence: result.shipping.grossPence, taxPence: result.taxPence, chargePence: result.chargePence };
}
