import { expect, it } from 'vitest';
import { allocateRefundItem, allocateShippingRefund, refundRequestSchema, ZERO_REFUND } from '@/lib/marketplace/refund-allocation';
import { calculateMarketplace } from '@/lib/marketplace/pricing/engine';
import { syntheticMarketplacePricing, pricingInput, pricingLine } from '../fixtures/marketplace-pricing';

function sold(kind: 'FIXED' | 'PERCENTAGE' = 'FIXED', grossPence = 1001, quantity = 3) {
  const taxPence = 167;
  return { id: 'sold', format: 'PHYSICAL' as const, quantity, grossPence, taxPence, netPence: grossPence - taxPence,
    eligibleNetPence: grossPence - taxPence, commissionPence: kind === 'FIXED' ? 51 * quantity : Math.floor((grossPence - taxPence) * 0.1733 + 0.5),
    pricingSnapshot: { commissionRule: kind === 'FIXED' ? { kind, pencePerUnit: 51 } : { kind, rateBps: 1733 },
      tierDiscountPence: 301, basketDiscountPence: 101, digitalPromotionPence: 0 } };
}
const change = (grossPence: number, canceledQuantity = 0) => ({ orderItemId: 'sold', grossPence, canceledQuantity });
it.each(['FIXED', 'PERCENTAGE'] as const)('conserves cumulative tax discounts and %s commission across 1001 one-penny refunds', kind => {
  const item = sold(kind), total = { ...ZERO_REFUND }; let target = { ...ZERO_REFUND };
  for (let i = 0; i < item.grossPence; i++) {
    const result = allocateRefundItem(item, target, change(1, i === item.grossPence - 1 ? item.quantity : 0));
    for (const [key, value] of Object.entries(result.delta)) total[key as keyof typeof total] += value;
    expect(result.target.commissionPence).toBeGreaterThanOrEqual(target.commissionPence); target = result.target;
  }
  expect(target).toEqual(total);
  expect(total).toMatchObject({ grossPence: item.grossPence, taxPence: item.taxPence, netPence: item.netPence,
    eligibleNetPence: item.eligibleNetPence, commissionPence: item.commissionPence, canceledQuantity: item.quantity,
    tierDiscountPence: item.pricingSnapshot.tierDiscountPence, basketDiscountPence: item.pricingSnapshot.basketDiscountPence });
});
it.each(['FIXED', 'PERCENTAGE'] as const)('retains capped monotonic %s targets with price/quantity interleavings', kind => {
  const item = sold(kind); let prior = { ...ZERO_REFUND };
  for (const adjustment of [change(400), change(1, 1), change(300, 1), change(300, 1)]) {
    const { target } = allocateRefundItem(item, prior, adjustment);
    expect(target.commissionPence).toBeGreaterThanOrEqual(prior.commissionPence);
    expect(target.commissionPence).toBeLessThanOrEqual(item.commissionPence); prior = target;
  }
  expect(prior.commissionPence).toBe(item.commissionPence); expect(prior.canceledQuantity).toBe(3);
});
it('does not reverse the canceled portion again as a price-only fixed refund', () => {
  const item = { ...sold(), grossPence: 900, taxPence: 150, netPence: 750, eligibleNetPence: 750 };
  const first = allocateRefundItem(item, ZERO_REFUND, change(300, 1));
  expect(first.target.commissionPence).toBe(51);
  const second = allocateRefundItem(item, first.target, change(100));
  expect(second.delta.commissionPence).toBe(17);
  const third = allocateRefundItem(item, second.target, change(500, 2));
  expect(first.delta.commissionPence + second.delta.commissionPence + third.delta.commissionPence).toBe(153);
});
it('self-purchase retains zero eligible evidence but still allocates refunded tax and discounts', () => {
  const item = { ...sold(), eligibleNetPence: 0, commissionPence: 0 };
  const result = allocateRefundItem(item, ZERO_REFUND, change(item.grossPence, item.quantity));
  expect(result.target).toMatchObject({ eligibleNetPence: 0, commissionPence: 0, taxPence: 167, canceledQuantity: 3 });
});
it('price-only digital refunds retain the license and full cancellation is explicit', () => {
  const item = { ...sold('PERCENTAGE'), format: 'DIGITAL' as const, quantity: 1 };
  const first = allocateRefundItem(item, ZERO_REFUND, change(100)); expect(first.delta.canceledQuantity).toBe(0);
  expect(allocateRefundItem(item, first.target, change(901, 1)).target).toMatchObject({ canceledQuantity: 1, grossPence: 1001 });
});
it.each([change(1002), change(1, 1), change(1001, 4), { ...change(1), orderItemId: 'foreign' }, change(-1), change(0.5)])('rejects over-refund/identity/quantity/unsafe adjustment %j', adjustment => {
  expect(() => allocateRefundItem(sold(), ZERO_REFUND, adjustment)).toThrow();
});
it('conserves shipping tax over repeated pennies, including zero-price digital-only shipping', () => {
  let gross = 0, tax = 0;
  for (let i = 0; i < 199; i++) { const delta = allocateShippingRefund({ grossPence: 199, taxPence: 33 }, gross, tax, 1); gross++; tax += delta.taxPence; }
  expect(tax).toBe(33);
  expect(allocateShippingRefund({ grossPence: 0, taxPence: 0 }, 0, 0, 0)).toEqual({ grossPence: 0, taxPence: 0, netPence: 0 });
  expect(() => allocateShippingRefund({ grossPence: 0, taxPence: 0 }, 0, 0, 1)).toThrow();
});
it('uses the original production engine snapshots through all supported tax categories and both commission rules', () => {
  for (const tax of [{ treatment: 'VAT', rateBps: 2000 }, { treatment: 'ZERO_RATED', rateBps: 0 }, { treatment: 'EXEMPT', rateBps: 0 }, { treatment: 'NOT_REGISTERED', rateBps: 0 }] as const) {
    for (const commission of [{ kind: 'FIXED', pencePerUnit: 3 }, { kind: 'PERCENTAGE', rateBps: 999 }] as const) {
      const config = syntheticMarketplacePricing(); config.physical.tax = tax; config.physical.commission = commission;
      const row = calculateMarketplace(config, pricingInput([pricingLine('book', 7)])).lines[0];
      const item = { id: 'sold', ...row, pricingSnapshot: row };
      const result = allocateRefundItem(item, ZERO_REFUND, change(row.grossPence, row.quantity));
      expect(result.target).toMatchObject({ taxPence: row.taxPence, commissionPence: row.commissionPence, grossPence: row.grossPence });
    }
  }
});
it('bounds and whitelists operator requests with no authoritative client tax/commission fields', () => {
  const valid = { requestKey: 'refund-request-key', reason: 'Synthetic refund allocation', lines: [change(1)], shippingPence: 0 };
  expect(refundRequestSchema.safeParse(valid).success).toBe(true);
  for (const request of [{ ...valid, lines: [change(1), change(2)] }, { ...valid, taxPence: 1 }, { ...valid, lines: [], shippingPence: 0 },
    { ...valid, lines: [{ ...change(1), commissionPence: 5 }] }]) expect(refundRequestSchema.safeParse(request).success).toBe(false);
});
