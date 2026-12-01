import type { PricingConfiguration } from './schema';
import { BPS, integer, pence, roundRatio } from './money';

/** Public price display only, before physical basket discounts and shipping.
 * A server quote remains necessary. Call with a validated selected version;
 * construct a whitelist so no cost or commission configuration can escape. */
export function catalogPrices(config: PricingConfiguration, rootId: string, formats: { physical: boolean; digital: boolean }) {
  const override = config.overrides.find(row => row.rootId === rootId);
  const physical = override?.physical ?? config.physical;
  const digital = override?.digital ?? config.digital;
  const digitalDiscount = pence(roundRatio(integer(digital.basePence) * integer(digital.promotionBps), BPS));
  return { currency: 'GBP' as const,
    physical: formats.physical ? { listUnitPence: physical.basePence, singleCopyPence: physical.tiersEnabled ? physical.tiers[0].unitPence : physical.basePence,
      tiers: physical.tiersEnabled ? physical.tiers.map(t => ({ min: t.min, max: t.max, unitPence: t.unitPence })) : [] } : null,
    digital: formats.digital ? { listPence: digital.basePence, licensePence: digital.basePence - digitalDiscount } : null,
  };
}
