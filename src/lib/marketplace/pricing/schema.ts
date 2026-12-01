import { z } from 'zod';
import { MAX_PENCE, MarketplacePricingError } from './money';

export const MAX_PHYSICAL_COPIES = 10_000;
export const MAX_BASKET_LINES = 1_000;
const amount = z.number().int().min(0).max(MAX_PENCE);
const bps = z.number().int().min(0).max(10_000);
const quantity = z.number().int().min(1).max(MAX_PHYSICAL_COPIES);
export const pricingIdentity = z.string().min(1).max(160).regex(/^[A-Za-z0-9_-]+$/);
export const taxSchema = z.discriminatedUnion('treatment', [
  z.object({ treatment: z.literal('VAT'), rateBps: bps.refine(n => n > 0) }).strict(),
  z.object({ treatment: z.literal('ZERO_RATED'), rateBps: z.literal(0) }).strict(),
  z.object({ treatment: z.literal('EXEMPT'), rateBps: z.literal(0) }).strict(),
  z.object({ treatment: z.literal('NOT_REGISTERED'), rateBps: z.literal(0) }).strict(),
]);
export const commissionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('FIXED'), pencePerUnit: amount }).strict(),
  z.object({ kind: z.literal('PERCENTAGE'), rateBps: bps }).strict(),
]);
const tierSchema = z.object({ min: quantity, max: quantity.nullable(), unitPence: amount }).strict();
const discountTierSchema = z.object({ min: quantity, max: quantity.nullable(), rateBps: bps }).strict();
export const physicalRuleSchema = z.object({
  basePence: amount, tiersEnabled: z.boolean(), tiers: z.array(tierSchema).max(100),
  tax: taxSchema, commission: commissionSchema, productionPence: amount, setupPence: amount,
  weightGrams: z.number().int().min(1).max(40_000),
}).strict();
export const digitalRuleSchema = z.object({
  basePence: amount, promotionBps: bps, tax: taxSchema, commission: commissionSchema,
}).strict();
const prefix = z.string().regex(/^[A-Z]{1,2}[0-9]{0,2}[A-Z]?$/).max(4);
const serviceSchema = z.object({
  id: pricingIdentity, label: z.string().trim().min(1).max(120),
  allowedOutwardPrefixes: z.array(prefix).min(1).max(200), excludedOutwardPrefixes: z.array(prefix).max(200),
  bands: z.array(z.object({ maxWeightGrams: z.number().int().min(1).max(400_000), pricePence: amount, costPence: amount }).strict()).min(1).max(100),
}).strict();
const targets = z.object({ contributionPence: amount.nullable(), marginBps: bps.nullable() }).strict();

/** All commercial inputs are explicit. Draft suggestions are not approved configuration. */
export const pricingConfigurationSchema = z.object({
  version: z.literal(1), currency: z.literal('GBP'),
  maxPhysicalCopies: quantity, minimumChargePence: amount.refine(n => n > 0),
  physical: physicalRuleSchema, digital: digitalRuleSchema,
  overrides: z.array(z.object({ rootId: pricingIdentity, physical: physicalRuleSchema.optional(), digital: digitalRuleSchema.optional() }).strict()
    .refine(row => row.physical !== undefined || row.digital !== undefined, 'An override must contain a complete format rule.')).max(1_000),
  basketDiscount: z.object({ enabled: z.boolean(), tiers: z.array(discountTierSchema).max(100) }).strict(),
  shipping: z.object({
    packagingGrams: z.number().int().min(0).max(40_000), packagingCostPence: amount,
    tax: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('FIXED'), category: taxSchema }).strict(),
      z.object({ kind: z.literal('PROPORTIONAL') }).strict(),
    ]),
    services: z.array(serviceSchema).max(100),
  }).strict(),
  processing: z.object({ fixedPence: amount, rateBps: bps }).strict(),
  variable: z.object({ perOrderPence: amount, perTitlePence: amount, perCopyPence: amount, perDigitalLicensePence: amount }).strict(),
  profitability: z.object({ warning: targets, hard: targets }).strict(),
}).strict().superRefine((config, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: 'custom', message });
  const checkTiers = (rows: { min: number; max: number | null }[], label: string) => {
    if (!rows.length || rows[0].min !== 1) { issue(`${label} must start at one.`); return; }
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]; const previous = rows[i - 1];
      if (row.max !== null && row.max < row.min) issue(`${label} has a reversed range.`);
      if (i > 0 && (previous.max === null || row.min !== previous.max + 1)) issue(`${label} must be ordered, contiguous, and nonoverlapping.`);
      if (row.max === null && i !== rows.length - 1) issue(`${label} only permits an open-ended final tier.`);
    }
    const last = rows.at(-1)!;
    if (last.max !== null && last.max < config.maxPhysicalCopies) issue(`${label} does not cover the supported quantity range.`);
  };
  for (const rule of [config.physical, ...config.overrides.flatMap(o => o.physical ? [o.physical] : [])]) {
    if (rule.tiersEnabled || rule.tiers.length) checkTiers(rule.tiers, 'Physical tiers');
    if (rule.tiers.some(t => t.unitPence > rule.basePence)) issue('A quantity discount cannot exceed its original retail unit price.');
  }
  if (config.basketDiscount.enabled || config.basketDiscount.tiers.length) checkTiers(config.basketDiscount.tiers, 'Basket tiers');
  if (new Set(config.overrides.map(o => o.rootId)).size !== config.overrides.length) issue('Duplicate publication overrides.');
  if (new Set(config.shipping.services.map(s => s.id)).size !== config.shipping.services.length) issue('Duplicate shipping service IDs.');
  for (const service of config.shipping.services) {
    if (service.bands.some((band, i) => i > 0 && band.maxWeightGrams <= service.bands[i - 1].maxWeightGrams)) issue('Shipping bands must have strictly increasing weight ceilings.');
  }
});
export type PricingConfiguration = z.infer<typeof pricingConfigurationSchema>;
export type PhysicalRule = z.infer<typeof physicalRuleSchema>;
export type DigitalRule = z.infer<typeof digitalRuleSchema>;
export type TaxCategory = z.infer<typeof taxSchema>;
export type CommissionRule = z.infer<typeof commissionSchema>;
export function parsePricingConfiguration(raw: unknown): PricingConfiguration {
  const parsed = pricingConfigurationSchema.safeParse(raw);
  if (!parsed.success) throw new MarketplacePricingError('INVALID_CONFIGURATION', parsed.error.issues.map(i => i.message).join(' '));
  return parsed.data;
}
