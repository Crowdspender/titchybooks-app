import { z } from 'zod';
import { calculateMarketplace, type MarketplaceCalculation, type PricingInput, type PricingLineInput } from './engine';
import { MarketplacePricingError } from './money';
import { parsePricingConfiguration } from './schema';

export const SIMULATION_PRESETS = [
  { id: 'one-copy', label: '1 title · 1 copy', titles: 1, copies: 1 },
  { id: 'ten-copies', label: '1 title · 10 copies', titles: 1, copies: 10 },
  { id: 'ten-titles', label: '10 titles · 1 copy each', titles: 10, copies: 1 },
  { id: 'ten-by-three', label: '10 titles · 3 copies each', titles: 10, copies: 3 },
  { id: 'twenty-five', label: '25 titles · 2 copies each', titles: 25, copies: 2 },
  { id: 'fifty-mixed', label: '50 titles · repeating quantities 1–5', titles: 50, copies: null },
  { id: 'hundred-mixed', label: '100 titles · repeating quantities 1–5', titles: 100, copies: null },
] as const;
export type SimulationPresetId = typeof SIMULATION_PRESETS[number]['id'];
export type SimulationPublication = Pick<PricingLineInput, 'rootId' | 'versionId' | 'authorId'>;
export type SimulationResult = { id: string; label: string; result: MarketplaceCalculation | null; error: { code: string; message: string } | null };
export const reviewedPricingFormatsSchema = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).min(1).max(2)
  .refine(formats => new Set(formats).size === formats.length, 'Reviewed formats must be unique.')
  .transform(formats => formats.sort());
export type ReviewedPricingFormat = z.infer<typeof reviewedPricingFormatsSchema>[number];
function syntheticPublication(i: number, reserved = new Set<string>()): SimulationPublication {
  const base = `simulation-title-${i + 1}`;
  let rootId = base;
  for (let suffix = 1; reserved.has(rootId); suffix++) rootId = `${base}-${suffix}`;
  reserved.add(rootId);
  return { rootId, versionId: `simulation-edition-${i + 1}`, authorId: `simulation-author-${i + 1}` };
}
/** Supplied identities let admins simulate publication-specific costs and prices.
 * Missing identities become visibly synthetic titles using the profile defaults. */
export function presetLines(id: SimulationPresetId, publications: SimulationPublication[] = [], format: ReviewedPricingFormat = 'PHYSICAL'): PricingLineInput[] {
  z.enum(['DIGITAL', 'PHYSICAL']).parse(format);
  const preset = SIMULATION_PRESETS.find(p => p.id === id);
  if (!preset) throw new MarketplacePricingError('INVALID_BASKET', 'Unknown simulation preset.');
  const reserved = new Set(publications.map(publication => publication.rootId));
  const lines = Array.from({ length: preset.titles }, (_, i) => ({ ...(publications[i] ?? syntheticPublication(i, reserved)), format,
    quantity: format === 'DIGITAL' ? 1 : preset.copies ?? (i % 5) + 1 }));
  if (new Set(lines.map(l => l.rootId)).size !== lines.length) throw new MarketplacePricingError('INVALID_BASKET', 'Presets require distinct publication identities.');
  return lines;
}
export function simulatePresets(config: unknown, context: Omit<PricingInput, 'lines'>, publications: SimulationPublication[] = [], format: ReviewedPricingFormat = 'PHYSICAL'): SimulationResult[] {
  z.enum(['DIGITAL', 'PHYSICAL']).parse(format);
  const destination = format === 'DIGITAL' ? { billingCountry: context.destination.billingCountry } : context.destination;
  return SIMULATION_PRESETS.map(preset => {
    const label = format === 'DIGITAL' ? `${preset.titles} titles · 1 digital license each` : preset.label;
    try { return { id: preset.id, label, result: calculateMarketplace(config, { ...context, destination, lines: presetLines(preset.id, publications, format) }), error: null }; }
    catch (error) {
      if (!(error instanceof MarketplacePricingError)) throw error;
      return { id: preset.id, label, result: null, error: { code: error.code, message: error.message } };
    }
  });
}

export const SIMULATION_RANGES = [{ min: 1, max: 10 }, { min: 11, max: 50 }, { min: 51, max: 100 }, { min: 101, max: 500 }] as const;
/** Each count is actually calculated for three explicit title mixes. Report
 * observed extrema and unsupported counts, never a presumed margin band. */
export function simulateRanges(config: unknown, context: Omit<PricingInput, 'lines'>) {
  return SIMULATION_RANGES.flatMap(range => (['ONE_TITLE', 'ONE_COPY_PER_TITLE', 'UP_TO_TEN_TITLES'] as const).map(mix => {
    const points: { copies: number; titles: number; revenuePence: number; costsPence: number; contributionPence: number; marginBps: number | null }[] = [];
    const unsupported: { copies: number; code: string }[] = [];
    for (let copies = range.min; copies <= range.max; copies++) {
      const titles = mix === 'ONE_TITLE' ? 1 : mix === 'ONE_COPY_PER_TITLE' ? copies : Math.min(10, copies);
      const lines = Array.from({ length: titles }, (_, i) => ({ ...syntheticPublication(i), format: 'PHYSICAL' as const, quantity: Math.floor(copies / titles) + (i < copies % titles ? 1 : 0) }));
      try {
        const result = calculateMarketplace(config, { ...context, lines });
        points.push({ copies, titles, revenuePence: result.netRevenuePence, costsPence: result.costs.totalPence, contributionPence: result.contributionPence, marginBps: result.marginBps });
      } catch (error) {
        if (!(error instanceof MarketplacePricingError)) throw error;
        unsupported.push({ copies, code: error.code });
      }
    }
    const margins = points.flatMap(p => p.marginBps === null ? [] : [p.marginBps]);
    return { ...range, mix, points, unsupported,
      contributionRangePence: points.length ? [Math.min(...points.map(p => p.contributionPence)), Math.max(...points.map(p => p.contributionPence))] : null,
      marginRangeBps: margins.length ? [Math.min(...margins), Math.max(...margins)] : null };
  }));
}

/** Additional percentage points on the post-tier physical subtotal. Full integer
 * enumeration is deliberate: rounded tax, commission, and fees need not produce
 * a strictly monotone profitability predicate, so binary search is unsound. */
export function maximumAdditionalDiscount(config: unknown, input: PricingInput): { additionalBps: number; totalBasketBps: number; result: MarketplaceCalculation } | null {
  const parsed = parsePricingConfiguration(config); const baseline = calculateMarketplace(parsed, input);
  if (!baseline.counts.physicalCopies) return null;
  for (let rate = 10_000; rate >= baseline.basketRateBps; rate--) {
    const candidate = { ...parsed, basketDiscount: { enabled: true, tiers: [{ min: 1, max: null, rateBps: rate }] } };
    let result;
    try { result = calculateMarketplace(candidate, input); }
    catch (error) {
      if (error instanceof MarketplacePricingError && error.code === 'MANUAL_QUOTE_REQUIRED') continue;
      throw error;
    }
    if (result.chargeValid && !result.warnings.length && !result.hardBreaches.length) {
      return { additionalBps: rate - baseline.basketRateBps, totalBasketBps: rate, result };
    }
  }
  return null;
}

/** Activation evidence includes every configured quantity boundary ±1 and all
 * requested presets. It is not a proof for every possible mixed basket. */
export function activationScenarios(config: unknown, context: Omit<PricingInput, 'lines'>,
  reviewedFormats: readonly ReviewedPricingFormat[] = ['DIGITAL', 'PHYSICAL']) {
  const formats = reviewedPricingFormatsSchema.parse(reviewedFormats);
  const parsed = parsePricingConfiguration(config);
  // Presets larger than the configured per-order copy limit are intentionally
  // unsupported, not invalid pricing evidence. Keep them visible in the UI
  // simulator, but do not make an otherwise valid low-copy profile unactivatable.
  const scenarios: SimulationResult[] = formats.includes('PHYSICAL')
    ? simulatePresets(parsed, context).filter((_scenario, index) =>
      presetLines(SIMULATION_PRESETS[index].id, [], 'PHYSICAL').reduce((sum, line) => sum + line.quantity, 0) <= parsed.maxPhysicalCopies)
    : [];
  const configurations = formats.includes('PHYSICAL') ? [{ rootId: 'simulation-default', physical: parsed.physical }, ...parsed.overrides] : [];
  for (const override of configurations) {
    if (!override.physical) continue;
    const quantities = new Set([1, parsed.maxPhysicalCopies]);
    for (const tier of [...override.physical.tiers, ...parsed.basketDiscount.tiers]) {
      for (const boundary of [tier.min, tier.max]) if (boundary !== null) for (const delta of [-1, 0, 1]) {
        if (boundary + delta >= 1 && boundary + delta <= parsed.maxPhysicalCopies) quantities.add(boundary + delta);
      }
    }
    for (const quantity of [...quantities].sort((a, b) => a - b)) {
      const id = `${override.rootId}-${quantity}`;
      try {
        const result = calculateMarketplace(parsed, { ...context, lines: [{ rootId: override.rootId, versionId: 'simulation-boundary', authorId: 'simulation-author', format: 'PHYSICAL', quantity }] });
        scenarios.push({ id, label: id, result, error: null });
      } catch (error) {
        if (!(error instanceof MarketplacePricingError)) throw error;
        scenarios.push({ id, label: id, result: null, error: { code: error.code, message: error.message } });
      }
    }
  }
  if (formats.includes('DIGITAL')) {
    scenarios.push(...simulatePresets(parsed, context, [], 'DIGITAL').map(s => ({ ...s, id: `${s.id}-digital` })));
  }
  for (const rootId of formats.includes('DIGITAL') ? ['simulation-default', ...parsed.overrides.filter(o => o.digital).map(o => o.rootId)] : []) {
    const id = `${rootId}-digital`;
    try {
      const result = calculateMarketplace(parsed, { ...context, destination: { billingCountry: context.destination.billingCountry },
        lines: [{ rootId, versionId: 'simulation-digital', authorId: 'simulation-author', format: 'DIGITAL', quantity: 1 }] });
      scenarios.push({ id, label: id, result, error: null });
    } catch (error) {
      if (!(error instanceof MarketplacePricingError)) throw error;
      scenarios.push({ id, label: id, result: null, error: { code: error.code, message: error.message } });
    }
  }
  return scenarios;
}
