import type { Prisma } from '@prisma/client';

/** Load only the latest original run and its cumulative observation. Cleared
 * unstarted claims have zero work; reprints cannot be folded into this history. */
export const fulfillmentStatusInclude = {
  include: { items: { orderBy: { id: 'asc' as const }, include: {
    version: { select: { safetyState: { select: { suspended: true } } } },
    orderItem: { select: { refundAllocations: { where: { refund: { resolution: { status: 'SUCCEEDED' as const } } }, select: { canceledQuantity: true } } } },
    productionClaims: { orderBy: { sequence: 'desc' as const }, take: 1, include: {
      events: { orderBy: { sequence: 'desc' as const }, take: 1 },
      executionEvents: { orderBy: { sequence: 'desc' as const }, take: 1 },
    } },
  } } },
} satisfies Prisma.Order$fulfillmentJobArgs;
export type FulfillmentStatusJob = Prisma.FulfillmentJobGetPayload<typeof fulfillmentStatusInclude>;
export const fulfillmentOrderInclude = {
  items: { include: { version: { select: { safetyState: { select: { suspended: true } } } } } },
  fulfillmentJob: fulfillmentStatusInclude,
  refunds: { where: { resolution: null }, select: { id: true } },
  disputeLosses: { select: { id: true } },
  paymentEvents: { where: { source: 'SIGNED_WEBHOOK', status: { not: 'PROCESSED' } }, select: { id: true } },
} satisfies Prisma.OrderInclude;
export type FulfillmentReviewEvidence = { financePaymentClean?: boolean; refunds?: { id: string }[]; disputeLosses?: { id: string }[]; paymentEvents?: { id: string }[] };
export type FulfillmentState = 'NO_PHYSICAL_ITEMS' | 'UNAVAILABLE' | 'AWAITING_PAYMENT' | 'AWAITING_FULFILLMENT' |
  'READY' | 'RESERVED' | 'IN_PRODUCTION' | 'PRODUCED' | 'PARTIALLY_SHIPPED' | 'SHIPPED' |
  'PARTIALLY_DELIVERED' | 'DELIVERED' | 'CANCELED' | 'REVIEW_REQUIRED';
export const fulfillmentStateLabel: Record<FulfillmentState, string> = {
  NO_PHYSICAL_ITEMS: 'Digital only · no shipping', UNAVAILABLE: 'Fulfillment evidence unavailable',
  AWAITING_PAYMENT: 'Awaiting payment', AWAITING_FULFILLMENT: 'Awaiting fulfillment records', READY: 'Awaiting production',
  RESERVED: 'Reserved · not started', IN_PRODUCTION: 'In production', PRODUCED: 'Produced',
  PARTIALLY_SHIPPED: 'Partially shipped', SHIPPED: 'Shipped', PARTIALLY_DELIVERED: 'Partially delivered',
  DELIVERED: 'Delivered', CANCELED: 'Physical units canceled', REVIEW_REQUIRED: 'Fulfillment review required',
};
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 && n <= 10000;
function phase(required: number, produced: number, shipped: number, delivered: number, started: boolean, reserved: boolean): FulfillmentState {
  if (!required) return 'CANCELED';
  if (delivered >= required) return 'DELIVERED';
  if (delivered > 0) return 'PARTIALLY_DELIVERED';
  if (shipped >= required) return 'SHIPPED';
  if (shipped > 0) return 'PARTIALLY_SHIPPED';
  if (produced >= required) return 'PRODUCED';
  return started ? 'IN_PRODUCTION' : reserved ? 'RESERVED' : 'READY';
}

/** Evidence display only. Does not change Order.status, grant new work, certify
 * delivery to a provider, or release commission. Refunds never erase counts. */
export function fulfillmentStatusView(order: FulfillmentReviewEvidence & { id: string; status: string; paymentHold: boolean; paymentState: string | null;
  items: { id: string; format: string; quantity: number; version?: { safetyState: { suspended: boolean } | null } }[]; fulfillmentJob?: FulfillmentStatusJob | null }, now = new Date()) {
  const physical = order.items.filter(item => item.format === 'PHYSICAL');
  const base = { purpose: 'FULFILLMENT_EVIDENCE_ONLY' as const, executionAuthorized: false as const };
  if (!physical.length) return { ...base, state: 'NO_PHYSICAL_ITEMS' as FulfillmentState, items: [], requiredQuantity: 0,
    canceledQuantity: 0, remainingQuantity: 0, producedQuantity: 0, shippedQuantity: 0, deliveredQuantity: 0 };
  const job = order.fulfillmentJob;
  if (job === undefined || job === null) return { ...base,
    state: (job === undefined ? 'UNAVAILABLE' : order.status === 'PENDING_PAYMENT' ? 'AWAITING_PAYMENT' : 'AWAITING_FULFILLMENT') as FulfillmentState,
    items: [], requiredQuantity: physical.reduce((sum, item) => sum + item.quantity, 0), canceledQuantity: 0,
    remainingQuantity: null, producedQuantity: null, shippedQuantity: null, deliveredQuantity: null };
  if (job.orderId !== order.id || job.items.length !== physical.length) throw new Error('Fulfillment evidence identity mismatch.');
  const seen = new Set<string>();
  const items = job.items.map(item => {
    const sold = physical.find(line => line.id === item.orderItemId);
    if (!sold || seen.has(item.orderItemId) || item.jobId !== job.id || item.quantity !== sold.quantity || !count(item.quantity) || !item.quantity) {
      throw new Error('Fulfillment evidence item mismatch.');
    }
    seen.add(item.orderItemId);
    const canceled = item.orderItem.refundAllocations.reduce((sum, allocation) => sum + allocation.canceledQuantity, 0);
    if (!count(canceled) || canceled > item.quantity) throw new Error('Fulfillment cancellation evidence mismatch.');
    const remaining = item.quantity - canceled;
    const claim = item.productionClaims[0], execution = claim?.executionEvents[0], lease = claim?.events[0];
    const produced = execution?.producedQuantity ?? 0, shipped = execution?.shippedQuantity ?? 0, delivered = execution?.deliveredQuantity ?? 0;
    if (claim && (claim.itemId !== item.id || !count(claim.quantity) || !claim.quantity || claim.quantity > item.quantity) ||
        ![produced, shipped, delivered].every(count) || delivered > shipped || shipped > produced || produced > (claim?.quantity ?? 0) ||
        execution && execution.claimId !== claim.id || lease && lease.claimId !== claim.id) throw new Error('Fulfillment execution evidence mismatch.');
    const started = Boolean(execution), cleared = Boolean(lease && ['RELEASE_UNSTARTED', 'CLEAR_EXPIRED_UNSTARTED'].includes(lease.kind));
    const expiresAt = lease?.expiresAt ?? claim?.expiresAt;
    // A terminal delivered run needs no renewed lease. Changed requirements still
    // require review, including cancellation after production or delivery.
    const expired = Boolean(claim && !cleared && expiresAt && expiresAt <= now && delivered !== claim.quantity);
    const review = order.financePaymentClean === false || order.paymentHold || order.paymentState === 'REVIEW' || Boolean(order.refunds?.length || order.disputeLosses?.length || order.paymentEvents?.length) ||
      order.items.some(line => line.version?.safetyState?.suspended) || Boolean(item.version.safetyState?.suspended) ||
      expired || Boolean(claim && !cleared && claim.quantity !== remaining) || Boolean(started && cleared);
    return { orderItemId: item.orderItemId, fulfillmentItemId: item.id, requiredQuantity: item.quantity, canceledQuantity: canceled,
      remainingQuantity: remaining, producedQuantity: produced, shippedQuantity: shipped, deliveredQuantity: delivered,
      state: review ? 'REVIEW_REQUIRED' as FulfillmentState : phase(remaining, produced, shipped, delivered, started, Boolean(claim && !cleared)) };
  });
  const total = (key: 'requiredQuantity' | 'canceledQuantity' | 'remainingQuantity' | 'producedQuantity' | 'shippedQuantity' | 'deliveredQuantity') =>
    items.reduce((sum, item) => sum + item[key], 0);
  const required = total('remainingQuantity'), produced = total('producedQuantity'), shipped = total('shippedQuantity'), delivered = total('deliveredQuantity');
  // Completion is per-item, not inferred from sums that could mask a canceled
  // line's historical units against a different title's outstanding work.
  const active = items.filter(item => item.remainingQuantity > 0);
  const all = (key: 'producedQuantity' | 'shippedQuantity' | 'deliveredQuantity') => active.length > 0 && active.every(item => item[key] >= item.remainingQuantity);
  const state: FulfillmentState = items.some(item => item.state === 'REVIEW_REQUIRED') ? 'REVIEW_REQUIRED' : !required ? 'CANCELED' :
    all('deliveredQuantity') ? 'DELIVERED' : delivered > 0 ? 'PARTIALLY_DELIVERED' : all('shippedQuantity') ? 'SHIPPED' : shipped > 0 ? 'PARTIALLY_SHIPPED' :
    all('producedQuantity') ? 'PRODUCED' : items.some(item => item.state === 'IN_PRODUCTION' || item.producedQuantity > 0) ? 'IN_PRODUCTION' :
    items.some(item => item.state === 'RESERVED') ? 'RESERVED' : 'READY';
  return { ...base, state, items, requiredQuantity: total('requiredQuantity'), canceledQuantity: total('canceledQuantity'),
    remainingQuantity: required, producedQuantity: produced, shippedQuantity: shipped, deliveredQuantity: delivered };
}
export type FulfillmentStatusView = ReturnType<typeof fulfillmentStatusView>;
