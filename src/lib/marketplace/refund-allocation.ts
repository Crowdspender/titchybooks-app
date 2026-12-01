import { z } from 'zod';
import { integer, MAX_PENCE, pence, roundRatio, BPS } from './pricing/money';
import { commissionSchema, pricingIdentity } from './pricing/schema';

const amount = z.number().int().min(0).max(MAX_PENCE);
export const refundLineSchema = z.object({ orderItemId: pricingIdentity,
  canceledQuantity: z.number().int().min(0).max(10000), grossPence: amount }).strict();
export const refundRequestSchema = z.object({ requestKey: pricingIdentity.min(16).max(128),
  reason: z.string().trim().min(10).max(1000), lines: z.array(refundLineSchema).max(1000), shippingPence: amount,
}).strict().superRefine((value, ctx) => {
  if (new Set(value.lines.map(line => line.orderItemId)).size !== value.lines.length ||
      !value.lines.some(line => line.grossPence || line.canceledQuantity) && !value.shippingPence) {
    ctx.addIssue({ code: 'custom', message: 'Select unique item adjustments or a shipping refund.' });
  }
});
const soldSchema = z.object({ id: pricingIdentity, format: z.enum(['PHYSICAL', 'DIGITAL']),
  quantity: z.number().int().min(1).max(10000), grossPence: amount, netPence: amount, taxPence: amount,
  eligibleNetPence: amount, commissionPence: amount, pricingSnapshot: z.object({
    commissionRule: commissionSchema, tierDiscountPence: amount, basketDiscountPence: amount, digitalPromotionPence: amount,
  }),
});
export type RefundSoldItem = z.input<typeof soldSchema>;
export interface RefundTotals {
  canceledQuantity: number; grossPence: number; taxPence: number; netPence: number; eligibleNetPence: number;
  tierDiscountPence: number; basketDiscountPence: number; digitalPromotionPence: number; commissionPence: number;
}
export const ZERO_REFUND: Readonly<RefundTotals> = Object.freeze({ canceledQuantity: 0, grossPence: 0, taxPence: 0,
  netPence: 0, eligibleNetPence: 0, tierDiscountPence: 0, basketDiscountPence: 0, digitalPromotionPence: 0, commissionPence: 0 });
const totalsSchema = z.object({ canceledQuantity: z.number().int().min(0).max(10000), grossPence: amount,
  taxPence: amount, netPence: amount, eligibleNetPence: amount, tierDiscountPence: amount,
  basketDiscountPence: amount, digitalPromotionPence: amount, commissionPence: amount }).strict();
const proportion = (original: number, refunded: number, gross: number) =>
  gross ? pence(roundRatio(integer(original) * integer(refunded), integer(gross))) : 0;

/** Cumulative targets, not per-request rounding. Unit cancellations and price-only
 * adjustments share one original-revenue basis. Previous reversals never decrease
 * when later unit cancellation changes a fixed-rule rounding boundary. */
export function allocateRefundItem(rawItem: unknown, rawPrevious: unknown, rawChange: unknown) {
  const item = soldSchema.parse(rawItem), previous = totalsSchema.parse(rawPrevious), change = refundLineSchema.parse(rawChange);
  const rule = item.pricingSnapshot.commissionRule;
  if (change.orderItemId !== item.id || item.netPence + item.taxPence !== item.grossPence ||
      ![0, item.netPence].includes(item.eligibleNetPence) || (item.format === 'DIGITAL' && item.quantity !== 1)) {
    throw new Error('Invalid original refund terms');
  }
  const grossPence = pence(integer(previous.grossPence) + integer(change.grossPence));
  const canceledQuantity = previous.canceledQuantity + change.canceledQuantity;
  if (grossPence > item.grossPence || canceledQuantity > item.quantity || previous.commissionPence > item.commissionPence ||
      previous.taxPence + previous.netPence !== previous.grossPence) throw new Error('Refund exceeds original sold balance');
  // Canceled units must have their original allocated charge covered cumulatively.
  // A prior price-only reduction can supply part of that coverage; it is not
  // refunded again when those units are subsequently canceled.
  const canceledGross = pence(roundRatio(integer(item.grossPence) * integer(canceledQuantity), integer(item.quantity)));
  if (grossPence < canceledGross) throw new Error('Canceled quantities require their allocated charge to be refunded');
  const taxPence = proportion(item.taxPence, grossPence, item.grossPence), netPence = grossPence - taxPence;
  const eligibleNetPence = item.eligibleNetPence ? netPence : 0;
  let commissionPence = 0;
  if (item.commissionPence) {
    if (rule.kind === 'PERCENTAGE') {
      commissionPence = pence(roundRatio(integer(eligibleNetPence) * integer(rule.rateBps), BPS));
    } else {
      const canceledCommission = pence(integer(rule.pencePerUnit) * integer(canceledQuantity));
      const canceledEligible = pence(roundRatio(integer(item.eligibleNetPence) * integer(canceledQuantity), integer(item.quantity)));
      const remainingEligible = item.eligibleNetPence - canceledEligible;
      const priceOnlyNet = Math.max(0, eligibleNetPence - canceledEligible);
      commissionPence = canceledCommission + (remainingEligible > 0
        ? pence(roundRatio(integer(Math.max(0, item.commissionPence - canceledCommission)) * integer(priceOnlyNet), integer(remainingEligible))) : 0);
    }
  }
  commissionPence = Math.min(item.commissionPence, Math.max(previous.commissionPence, commissionPence));
  const target: RefundTotals = { canceledQuantity, grossPence, taxPence, netPence, eligibleNetPence, commissionPence,
    tierDiscountPence: proportion(item.pricingSnapshot.tierDiscountPence, grossPence, item.grossPence),
    basketDiscountPence: proportion(item.pricingSnapshot.basketDiscountPence, grossPence, item.grossPence),
    digitalPromotionPence: proportion(item.pricingSnapshot.digitalPromotionPence, grossPence, item.grossPence) };
  const delta = Object.fromEntries(Object.entries(target).map(([key, value]) => [key, value - previous[key as keyof RefundTotals]])) as unknown as RefundTotals;
  if (Object.values(delta).some(value => value < 0)) throw new Error('Incoherent cumulative refund history');
  return { target, delta };
}

export function allocateShippingRefund(original: { grossPence: number; taxPence: number }, previousGross: number, previousTax: number, change: number) {
  integer(original.grossPence); integer(original.taxPence); integer(previousGross); integer(previousTax); integer(change);
  const targetGross = pence(integer(previousGross) + integer(change));
  if (original.taxPence > original.grossPence || targetGross > original.grossPence) throw new Error('Shipping refund exceeds original balance');
  const targetTax = proportion(original.taxPence, targetGross, original.grossPence);
  if (targetTax < previousTax || previousTax > previousGross) throw new Error('Incoherent shipping refund history');
  return { grossPence: change, taxPence: targetTax - previousTax, netPence: change - (targetTax - previousTax) };
}
