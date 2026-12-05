import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { requirePublicationAdmin } from './publications';
import { marketplaceOrderView } from './order-readers';
import { marketplacePaymentProofSchema, marketplaceSettlementItem } from './settlement';
import { allocateRefundItem, allocateShippingRefund, refundRequestSchema, ZERO_REFUND, type RefundTotals } from './refund-allocation';
import { recordCommerceNotification } from './notifications';
import { integer, pence } from './pricing/money';
import { projectPayment } from '@/lib/orders/payment-state';

const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const conflict = (message: string) => new SubmissionError(409, message);
export const refundInclude = { allocations: true, resolution: true } satisfies Prisma.RefundInclude;

/** Shared PostgreSQL backstop locks orders in stable byte order, fences content,
 * then takes author balance locks. There is never provider I/O in this boundary. */
export async function lockOrderFinances(tx: Prisma.TransactionClient, orderId: string) {
  const authors = await tx.orderItem.findMany({ where: { orderId }, select: { authorId: true }, distinct: ['authorId'] });
  await tx.$executeRaw`SELECT "marketplace_finance_lock"(ARRAY[${orderId}]::text[], ${authors.map(row => row.authorId)}::text[])`;
}
export function cumulative(rows: RefundTotals[]): RefundTotals {
  return rows.reduce((sum, row) => Object.fromEntries(Object.entries(sum).map(([key, value]) =>
    [key, value + row[key as keyof RefundTotals]])) as unknown as RefundTotals, { ...ZERO_REFUND });
}

/** Reserve a single unresolved adjustment per order. This avoids basing a later
 * cumulative target on an earlier reservation which could still fail. The exact
 * request replays even after payment/content conditions change. */
export async function reserveMarketplaceRefund(tx: Prisma.TransactionClient, operatorId: string, orderId: string, raw: unknown) {
  const input = refundRequestSchema.parse(raw);
  const normalized = { ...input, lines: [...input.lines].sort((a, b) => a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0) };
  const payloadDigest = digest({ origin: 'MARKETPLACE', orderId, ...normalized });
  await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
  const prior = await tx.refund.findUnique({ where: { orderId_requestKey: { orderId, requestKey: input.requestKey } }, include: refundInclude });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Refund request key already identifies different terms. Recover the original request.');
    return { refund: prior, created: false };
  }
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, marketplaceSettlement: true } });
  if (order.origin !== 'MARKETPLACE' || !order.marketplaceSettlement) throw conflict('Only settled marketplace orders use this refund workflow.');
  marketplaceOrderView(order);
  const [payment] = await tx.$queryRaw<{ clean: boolean }[]>`SELECT "marketplace_finance_payment_clean"(${orderId}) AS clean`;
  if (!payment.clean) throw conflict('Reconcile the existing payment hold before reserving a new refund.');
  return persistRefund(tx, operatorId, order, normalized, payloadDigest);
}

type RefundOrder = Prisma.OrderGetPayload<{ include: { items: true; marketplaceSettlement: true } }>;
type RefundInput = z.infer<typeof refundRequestSchema>;

/** One original-charge basis for refunds and immutable dispute losses. Failed
 * refunds do not consume it; unresolved requests must be recovered first. */
export async function completedMarketplaceAdjustments(tx: Prisma.TransactionClient, orderId: string) {
  const refunds = await tx.refund.findMany({ where: { orderId }, include: refundInclude });
  if (refunds.some(row => !row.resolution)) throw conflict('An unresolved refund already reserves this order. Recover that request.');
  const losses = await tx.disputeLoss.findMany({ where: { orderId }, include: { allocations: true } });
  return [...refunds.filter(row => row.resolution?.status === 'SUCCEEDED'), ...losses];
}
async function persistRefund(tx: Prisma.TransactionClient, operatorId: string, order: RefundOrder,
  input: RefundInput, payloadDigest: string, externalRefundId?: string) {
  const orderId = order.id;
  const successful = await completedMarketplaceAdjustments(tx, orderId);
  const allocations = input.lines.map(change => {
    const item = order.items.find(row => row.id === change.orderItemId);
    if (!item) throw conflict('The refund item does not belong to this order.');
    const previous = cumulative(successful.flatMap(row => row.allocations.filter(line => line.orderItemId === item.id)));
    return { orderItemId: item.id, ...allocateRefundItem(item, previous, change).delta };
  });
  const shipping = z.object({ calculation: z.object({ shipping: z.object({ grossPence: z.number(), taxPence: z.number() }) }) }).parse(order.quoteSnapshot).calculation.shipping;
  const shippingAllocation = allocateShippingRefund(shipping, successful.reduce((sum, row) => sum + row.shippingPence, 0),
    successful.reduce((sum, row) => sum + row.shippingTaxPence, 0), input.shippingPence);
  const amountPence = pence(allocations.reduce((sum, row) => sum + integer(row.grossPence), integer(input.shippingPence)));
  if (!amountPence) throw conflict('A refund reservation must return a positive monetary amount.');
  const id = randomUUID(), settlement = order.marketplaceSettlement!;
  const proof = settlement.source === 'STRIPE' ? marketplacePaymentProofSchema.parse(z.object({ proof: z.unknown() }).parse(settlement.evidence).proof) : null;
  const providerRequest = { amount: amountPence, currency: 'gbp', ...(proof ? { payment_intent: proof.paymentIntentId } : { manual: true }),
    metadata: { origin: 'MARKETPLACE', orderId, refundId: id }, ...(externalRefundId ? { externalRefundId } : {}) };
  await tx.$executeRaw`SET CONSTRAINTS "Refund_finance_complete", "RefundAllocation_finance_complete" DEFERRED`;
  const refund = await tx.refund.create({ data: { id, orderId, operatorId, requestKey: input.requestKey, payloadDigest,
    reason: input.reason, source: settlement.source, amountPence, allocationCount: allocations.length,
    shippingPence: input.shippingPence, shippingTaxPence: shippingAllocation.taxPence, providerRequest: json(providerRequest),
    allocations: { create: allocations } }, include: refundInclude });
  await tx.$executeRaw`SET CONSTRAINTS "Refund_finance_complete", "RefundAllocation_finance_complete" IMMEDIATE`;
  return { refund, created: true };
}

export const externalRefundSchema = z.object({
  providerRefundId: z.string().regex(/^re_[A-Za-z0-9_-]+$/).max(200), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(10).max(1000),
  allocation: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('FULL') }).strict(),
    z.object({ mode: z.literal('ITEMS'), lines: z.array(refundRequestSchema.shape.lines.element).max(1000),
      shippingPence: refundRequestSchema.shape.shippingPence }).strict(),
  ]),
}).strict();

/** Internal accounting boundary for already-published canonical facts. Public
 * callers must use fresh reconciliation first. No provider mutation, repricing,
 * hold release, or automatic attribution of a partial dashboard refund occurs. */
export async function recordExternalMarketplaceRefund(tx: Prisma.TransactionClient, operatorId: string, orderId: string, raw: unknown) {
  const input = externalRefundSchema.parse(raw);
  const allocation = input.allocation.mode === 'FULL' ? input.allocation : { ...input.allocation,
    lines: [...input.allocation.lines].sort((a, b) => a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0) };
  const requestKey = `external_${digest({ orderId, providerRefundId: input.providerRefundId })}`;
  // Fingerprint fences new postings, but does not invalidate historical replay.
  const payloadDigest = digest({ origin: 'MARKETPLACE_EXTERNAL_REFUND', orderId, providerRefundId: input.providerRefundId,
    reason: input.reason, allocation });
  await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
  const previous = await tx.refund.findUnique({ where: { orderId_requestKey: { orderId, requestKey } }, include: refundInclude });
  if (previous) {
    if (previous.payloadDigest !== payloadDigest) throw conflict('External refund already has different allocations. Recover the original accounting record.');
    return { refund: previous, created: false };
  }
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, marketplaceSettlement: true } });
  if (order.origin !== 'MARKETPLACE' || order.marketplaceSettlement?.source !== 'STRIPE') throw conflict('External refunds require a settled Stripe marketplace order.');
  marketplaceOrderView(order);
  const summary = z.object({ proofs: z.array(marketplacePaymentProofSchema), reviewReasons: z.array(z.string()), fingerprint: z.string() }).parse(order.paymentSummary);
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: 'GBP', fulfillment: order.status,
    hasManualSettlement: false, reviewReasons: summary.reviewReasons }, summary.proofs);
  if (summary.fingerprint !== input.fingerprint || projection.summary.fingerprint !== input.fingerprint) throw conflict('Payment facts changed. Reconcile the external refund again.');
  const facts = summary.proofs.flatMap(proof => proof.refunds.filter(fact => fact.id === input.providerRefundId));
  const fact = facts[0];
  if (facts.length !== 1 || !fact || fact.status !== 'succeeded') throw conflict('External allocation requires a unique canonical succeeded refund. Pending outcomes remain held.');
  const [evidence] = await tx.$queryRaw<{ matches: boolean }[]>`SELECT "marketplace_external_refund_matches"(${orderId}, ${input.providerRefundId}, ${fact.amountMinor}::integer) AS matches`;
  if (!evidence.matches) throw conflict('External refund lacks matching original persisted canonical payment evidence.');
  const successful = await completedMarketplaceAdjustments(tx, orderId);
  let lines: RefundInput['lines'], shippingPence: number;
  if (allocation.mode === 'FULL') {
    const remaining = order.expectedMinorAmount! - successful.reduce((sum, row) => sum + row.amountPence, 0);
    if (fact.amountMinor !== remaining) throw conflict('A partial external refund requires explicit item and shipping allocations.');
    lines = order.items.map(item => {
      const previous = cumulative(successful.flatMap(row => row.allocations.filter(line => line.orderItemId === item.id)));
      return { orderItemId: item.id, grossPence: item.grossPence - previous.grossPence, canceledQuantity: item.quantity - previous.canceledQuantity };
    }).sort((a, b) => a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0);
    const shipping = z.object({ calculation: z.object({ shipping: z.object({ grossPence: z.number() }) }) }).parse(order.quoteSnapshot).calculation.shipping;
    shippingPence = shipping.grossPence - successful.reduce((sum, row) => sum + row.shippingPence, 0);
  } else { lines = allocation.lines; shippingPence = allocation.shippingPence; }
  const request = refundRequestSchema.parse({ requestKey, reason: input.reason, lines, shippingPence });
  if (pence(lines.reduce((sum, line) => sum + integer(line.grossPence), integer(shippingPence))) !== fact.amountMinor) {
    throw conflict('Item and shipping allocations must exactly conserve the canonical external refund amount.');
  }
  await tx.$executeRaw`SET CONSTRAINTS "Refund_external_complete" DEFERRED`;
  const result = await persistRefund(tx, operatorId, order, request, payloadDigest, input.providerRefundId);
  await resolveMarketplaceRefund(tx, operatorId, result.refund.id, { source: 'STRIPE', providerRefundId: input.providerRefundId });
  await tx.$executeRaw`SET CONSTRAINTS "Refund_external_complete" IMMEDIATE`;
  return { refund: await tx.refund.findUniqueOrThrow({ where: { id: result.refund.id }, include: refundInclude }), created: true };
}

const resolutionSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('MANUAL'), status: z.enum(['SUCCEEDED', 'FAILED']), confirmed: z.literal(true),
    reference: z.string().trim().min(1).max(500) }).strict(),
  z.object({ source: z.literal('STRIPE'), providerRefundId: z.string().min(1).max(200) }).strict(),
]);

/** A canonical terminal refund (or explicitly recorded manual result) atomically
 * resolves its reservation and appends original-term commission reversals.
 * Pending, requires_action and unknown results deliberately have no resolution.
 * Stripe reads/issuance and the external-refund/dispute allocator are separate. */
export async function resolveMarketplaceRefund(tx: Prisma.TransactionClient, operatorId: string, refundId: string, raw: unknown) {
  const input = resolutionSchema.parse(raw);
  const request = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
  await lockOrderFinances(tx, request.orderId); await requirePublicationAdmin(tx, operatorId);
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: refundInclude });
  if (refund.source !== input.source) throw conflict('Refund evidence does not match the original payment source.');
  const order = await tx.order.findUniqueOrThrow({ where: { id: request.orderId }, include: { items: true, marketplaceSettlement: true } });
  let status: 'SUCCEEDED' | 'FAILED', evidence: Prisma.InputJsonValue, providerRefundId: string | null = null;
  if (input.source === 'MANUAL') {
    status = input.status; evidence = json({ confirmed: true, status, reference: input.reference });
  } else {
    providerRefundId = input.providerRefundId;
    const intent = z.object({ payment_intent: z.string() }).parse(refund.providerRequest).payment_intent;
    const proofs = z.object({ proofs: z.array(marketplacePaymentProofSchema) }).parse(order.paymentSummary).proofs;
    const proof = proofs.find(row => row.paymentIntentId === intent && row.refunds.some(value => value.id === providerRefundId));
    const fact = proof?.refunds.find(value => value.id === providerRefundId);
    if (!proof || !fact || fact.currency !== 'GBP' || fact.amountMinor !== refund.amountPence ||
        !['succeeded', 'failed', 'canceled'].includes(fact.status)) throw conflict('The refund has no matching canonical terminal outcome. Keep its reservation.');
    status = fact.status === 'succeeded' ? 'SUCCEEDED' : 'FAILED'; evidence = json({ proof, refund: fact });
  }
  if (refund.resolution) {
    // Canonical snapshots can change after a completed result. The terminal
    // provider identity/status (or manual evidence) is the replay boundary.
    if (refund.resolution.status !== status || refund.resolution.providerRefundId !== providerRefundId ||
        input.source === 'MANUAL' && digest(refund.resolution.evidence) !== digest(evidence)) throw conflict('Refund already has a different final outcome.');
    return { resolution: refund.resolution, created: false };
  }
  await tx.$executeRaw`SET CONSTRAINTS "RefundResolution_finance_complete" DEFERRED`;
  const resolution = await tx.refundResolution.create({ data: { refundId, operatorId, status, providerRefundId, evidence } });
  if (status === 'SUCCEEDED') {
    for (const allocation of refund.allocations) {
      const item = order.items.find(row => row.id === allocation.orderItemId)!;
      const terms = marketplaceSettlementItem(order, item);
      await tx.commissionEntry.create({ data: { economicKey: `reversal:${allocation.id}`, kind: 'REVERSAL', refundAllocationId: allocation.id,
        settlementId: order.marketplaceSettlement!.id, orderId: order.id, orderItemId: item.id, authorId: item.authorId,
        versionId: item.versionId, eligibility: terms.eligibility, quantity: item.quantity, eligibleNetPence: allocation.eligibleNetPence,
        commissionRule: json(terms.commissionRule), amountPence: -BigInt(allocation.commissionPence) } });
    }
  }
  await tx.$executeRaw`SET CONSTRAINTS "RefundResolution_finance_complete" IMMEDIATE`;
  // The terminal outcome and the intent to tell the buyer commit together.
  // Delivery is a separate retryable step, so a mail failure cannot undo a
  // resolved refund and a crash cannot lose the committed intent.
  await recordCommerceNotification(tx, { dedupeKey: `refund-resolved:${refund.id}`, kind: 'refund-resolved',
    orderId: order.id, recipientUserId: order.userId,
    payload: { refundId: refund.id, status, amountPence: refund.amountPence } });
  return { resolution, created: true };
}
