import { expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import { fulfillmentStatusInclude, fulfillmentStatusView, type FulfillmentStatusJob } from '@/lib/marketplace/fulfillment-status';
import { marketplaceOrderView, withFulfillmentReview } from '@/lib/marketplace/order-readers';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';

const now = new Date('2030-01-01T00:00:00Z');
function fixture(quantity = 3, counts: number[] | null = null, canceled = 0) {
  const row = syntheticMarketplaceOrder();
  const line = row.items.find(item => item.format === 'PHYSICAL')!;
  const claim = { id: 'private-claim', itemId: 'fulfill-item', quantity, expiresAt: new Date(now.getTime() + 60_000),
    principalHash: 'private-principal', actorId: 'private-admin', payloadDigest: 'private-payload', sequence: 1, events: [],
    executionEvents: counts ? [{ claimId: 'private-claim', sequence: 1, producedQuantity: counts[0], shippedQuantity: counts[1], deliveredQuantity: counts[2] }] : [] };
  const job = { id: 'job', orderId: row.id, items: [{ id: 'fulfill-item', orderItemId: line.id, jobId: 'job', quantity: line.quantity,
    version: { safetyState: null }, orderItem: { refundAllocations: canceled ? [{ canceledQuantity: canceled }] : [] }, productionClaims: [claim] }] } as unknown as FulfillmentStatusJob;
  return { ...row, status: 'PAID' as const, paymentState: 'PAID' as const, fulfillmentJob: job };
}
it('bounds relation loading to latest original claim and cumulative event', () => {
  expect(fulfillmentStatusInclude.include.items.include.productionClaims).toMatchObject({ take: 1, orderBy: { sequence: 'desc' },
    include: { events: { take: 1 }, executionEvents: { take: 1 } } });
});
it.each([
  [null, 'RESERVED'], [[0, 0, 0], 'IN_PRODUCTION'], [[2, 0, 0], 'IN_PRODUCTION'], [[3, 0, 0], 'PRODUCED'],
  [[3, 1, 0], 'PARTIALLY_SHIPPED'], [[3, 3, 0], 'SHIPPED'], [[3, 3, 1], 'PARTIALLY_DELIVERED'], [[3, 3, 3], 'DELIVERED'],
] as const)('derives progress from cumulative evidence %j rather than header status', (counts, expected) => {
  const row = fixture(3, counts ? [...counts] : null);
  const view = fulfillmentStatusView(row, now);
  expect(view.state).toBe(expected); expect(view.executionAuthorized).toBe(false); expect(row.status).toBe('PAID');
  expect(JSON.stringify(view)).not.toMatch(/private-|principalHash|actorId|payloadDigest|storage|claimId/);
});
it('missing relations are unknown, absent paid jobs are not delivered, and digital-only orders never ship', () => {
  expect(fulfillmentStatusView(syntheticMarketplaceOrder(), now)).toMatchObject({ state: 'UNAVAILABLE', producedQuantity: null });
  expect(fulfillmentStatusView({ ...fixture(), fulfillmentJob: null }, now).state).toBe('AWAITING_FULFILLMENT');
  expect(fulfillmentStatusView({ ...syntheticMarketplaceOrder(), fulfillmentJob: null }, now).state).toBe('AWAITING_PAYMENT');
  const digital = syntheticMarketplaceOrder(true);
  expect(fulfillmentStatusView({ ...digital, status: 'SHIPPED' }, now)).toMatchObject({ state: 'NO_PHYSICAL_ITEMS', items: [], shippedQuantity: 0 });
});
it.each(['payment', 'content', 'expiry', 'changed-requirements'])('preserves counts during %s review', mode => {
  const row = fixture(3, [3, 2, 1], mode === 'changed-requirements' ? 1 : 0);
  if (mode === 'payment') row.paymentHold = true;
  if (mode === 'content') row.fulfillmentJob.items[0].version.safetyState = { suspended: true };
  if (mode === 'expiry') row.fulfillmentJob.items[0].productionClaims[0].expiresAt = now;
  expect(fulfillmentStatusView(row, now)).toMatchObject({ state: 'REVIEW_REQUIRED', producedQuantity: 3, shippedQuantity: 2, deliveredQuantity: 1 });
});
it('a terminal delivered run does not need a new lease but a refund after delivery still requires review', () => {
  const row = fixture(3, [3, 3, 3]); row.fulfillmentJob.items[0].productionClaims[0].expiresAt = now;
  expect(fulfillmentStatusView(row, now).state).toBe('DELIVERED');
  row.fulfillmentJob.items[0].orderItem.refundAllocations.push({ canceledQuantity: 1 });
  expect(fulfillmentStatusView(row, now)).toMatchObject({ state: 'REVIEW_REQUIRED', deliveredQuantity: 3, remainingQuantity: 2 });
});
it('clearance means no production; remaining units after unstarted refunds are not erased', () => {
  const row = fixture(3, null, 1), claim = row.fulfillmentJob.items[0].productionClaims[0];
  claim.events = [{ claimId: claim.id, kind: 'RELEASE_UNSTARTED', expiresAt: null }] as typeof claim.events;
  expect(fulfillmentStatusView(row, now)).toMatchObject({ state: 'READY', producedQuantity: 0, remainingQuantity: 2 });
  row.fulfillmentJob.items[0].orderItem.refundAllocations = [{ canceledQuantity: 3 }];
  expect(fulfillmentStatusView(row, now)).toMatchObject({ state: 'CANCELED', deliveredQuantity: 0 });
});
it('multiple physical titles derive header completion per-item and never count digital licenses', () => {
  const row = fixture(3, [3, 3, 3]);
  row.items.push({ ...row.items[0], id: 'second-line', format: 'PHYSICAL', quantity: 2 });
  row.fulfillmentJob.items.push({ ...row.fulfillmentJob.items[0], id: 'second-item', orderItemId: 'second-line', quantity: 2, productionClaims: [] });
  const view = fulfillmentStatusView(row, now);
  expect(view).toMatchObject({ state: 'PARTIALLY_DELIVERED', requiredQuantity: 5, deliveredQuantity: 3 });
  expect(view.items).toHaveLength(2);
});
it.each(['wrong-item', 'duplicate', 'overship', 'overproduce', 'overcancel'])('rejects malformed evidence %s', mode => {
  const row = fixture(3, [3, 2, 1]), item = row.fulfillmentJob.items[0];
  if (mode === 'wrong-item') item.orderItemId = 'foreign-line';
  if (mode === 'duplicate') row.fulfillmentJob.items.push(item);
  if (mode === 'overship') item.productionClaims[0].executionEvents[0].shippedQuantity = 4;
  if (mode === 'overproduce') item.productionClaims[0].executionEvents[0].producedQuantity = 4;
  if (mode === 'overcancel') item.orderItem.refundAllocations = [{ canceledQuantity: 4 }];
  expect(() => fulfillmentStatusView(row, now)).toThrow(/evidence/);
});
it.each(['refund', 'dispute', 'signed-event', 'mixed-content', 'canonical-payment', 'unstarted-quantity-change'])('retains observed counters for %s review independent of header hold', mode => {
  const row = fixture(3, mode === 'unstarted-quantity-change' ? null : [3, 2, 1]);
  const evidence = { ...row, refunds: [] as { id: string }[], disputeLosses: [] as { id: string }[], paymentEvents: [] as { id: string }[], financePaymentClean: true };
  if (mode === 'refund') evidence.refunds.push({ id: 'private-refund' });
  if (mode === 'dispute') evidence.disputeLosses.push({ id: 'private-dispute' });
  if (mode === 'signed-event') evidence.paymentEvents.push({ id: 'private-event' });
  if (mode === 'canonical-payment') evidence.financePaymentClean = false;
  if (mode === 'mixed-content') evidence.items = evidence.items.map(line => ({ ...line, version: { safetyState: { suspended: line.format === 'DIGITAL' } } }));
  if (mode === 'unstarted-quantity-change') evidence.fulfillmentJob.items[0].orderItem.refundAllocations.push({ canceledQuantity: 1 });
  expect(fulfillmentStatusView(evidence, now)).toMatchObject({ state: 'REVIEW_REQUIRED', producedQuantity: mode === 'unstarted-quantity-change' ? 0 : 3 });
});
it('canonical review reader batches settled marketplace rows and fails closed on missing results without touching legacy rows', async () => {
  const row = fixture(), legacy = { id: 'legacy', origin: 'LEGACY_PRINT' }, pending = { ...syntheticMarketplaceOrder(), id: 'pending-order' };
  const query = vi.fn().mockResolvedValue([]);
  const tx = { $queryRaw: query } as unknown as Prisma.TransactionClient;
  const result = await withFulfillmentReview(tx, [row, legacy, pending]);
  expect(query).toHaveBeenCalledTimes(1);
  expect(result[0]).toHaveProperty('financePaymentClean', false);
  expect(result[1]).toBe(legacy); expect(result[2]).toBe(pending);
  await withFulfillmentReview(tx, [legacy, pending]); expect(query).toHaveBeenCalledTimes(1);
});
it('accepted-order DTO exposes only whitelisted fulfillment counters', () => {
  const view = marketplaceOrderView(fixture(3, [3, 2, 1]));
  expect(view.fulfillment.shippedQuantity).toBe(2);
  expect(JSON.stringify(view.fulfillment)).not.toMatch(/private-|claimId|principal|actorId|payloadDigest/);
});
