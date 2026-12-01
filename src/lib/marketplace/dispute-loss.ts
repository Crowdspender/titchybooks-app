import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { recordAdminReconciliation } from '@/lib/orders/payment-reconciliation';
import { digest } from '@/lib/pricing/offer';
import { projectPayment } from '@/lib/orders/payment-state';
import { SubmissionError } from '@/lib/editor/submission-store';
import { requirePublicationAdmin } from './publications';
import { marketplaceOrderView } from './order-readers';
import { marketplacePaymentProofSchema, marketplaceSettlementItem } from './settlement';
import { allocateRefundItem, allocateShippingRefund, refundRequestSchema } from './refund-allocation';
import { completedMarketplaceAdjustments, cumulative, externalRefundSchema, lockOrderFinances } from './refunds';
import { integer, pence } from './pricing/money';

export const disputeLossSchema = z.object({
  providerDisputeId: z.string().regex(/^dp_[A-Za-z0-9_-]+$/).max(200),
  fingerprint: externalRefundSchema.shape.fingerprint, reason: externalRefundSchema.shape.reason,
  allocation: externalRefundSchema.shape.allocation,
}).strict().superRefine(({ allocation }, ctx) => {
  if (allocation.mode === 'ITEMS' && (new Set(allocation.lines.map(line => line.orderItemId)).size !== allocation.lines.length ||
      !allocation.lines.some(line => line.grossPence || line.canceledQuantity) && !allocation.shippingPence)) {
    ctx.addIssue({ code: 'custom', path: ['allocation'], message: 'Select unique item loss allocations or a shipping loss.' });
  }
});
const lossInclude = { allocations: true } satisfies Prisma.DisputeLossInclude;
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const conflict = (message: string) => new SubmissionError(409, message);

/** Owns its transaction boundaries. Confirmation reviews exact original-term
 * allocations, never releases a fulfillment hold. Canonical reads happen between
 * transactions; an existing loss replays without contacting the provider. */
export async function reconcileMarketplaceDisputeLoss(orderId: string, operatorId: string, raw: unknown, client = prisma) {
  const input = disputeLossSchema.parse(raw);
  const replay = async (tx: Prisma.TransactionClient) => {
    await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
    if (await tx.disputeLoss.findUnique({ where: { providerDisputeId: input.providerDisputeId }, select: { id: true } })) {
      return recordMarketplaceDisputeLoss(tx, operatorId, orderId, input);
    }
    const settlement = await tx.marketplaceSettlement.findUnique({ where: { orderId } });
    if (settlement?.source !== 'STRIPE') throw conflict('Dispute losses require an original Stripe marketplace settlement.');
    return null;
  };
  const existing = await client.$transaction(replay);
  if (existing) return existing;
  // A failed fetch leaves recordAdminReconciliation's committed audit and hold.
  const reconciled = await recordAdminReconciliation(orderId, operatorId);
  return client.$transaction(async tx => {
    const concurrent = await replay(tx);
    if (concurrent) return concurrent;
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    const summary = z.object({ fingerprint: externalRefundSchema.shape.fingerprint }).parse(order.paymentSummary);
    const pending = await tx.paymentEvent.count({ where: { orderId, source: 'SIGNED_WEBHOOK', status: { in: ['RECEIVED', 'FAILED'] } } });
    if (pending || order.paymentRevision !== reconciled.revision || summary.fingerprint !== input.fingerprint ||
        reconciled.summary.fingerprint !== input.fingerprint) throw conflict('Payment facts changed. Reconcile and review the dispute loss again.');
    const latest = await tx.paymentEvent.findFirst({ where: { orderId, source: 'ADMIN_REVIEW', status: 'PROCESSED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true } });
    const reviewedAt = new Date(Math.max(Date.now(), (latest?.createdAt.getTime() ?? 0) + 1));
    const data = { operatorId, fingerprint: input.fingerprint, providerDisputeId: input.providerDisputeId, explanation: input.reason };
    await tx.paymentEvent.create({ data: { providerEventId: `review:${randomUUID()}`, orderId, source: 'ADMIN_REVIEW',
      type: 'finance.dispute_loss_accounted', status: 'PROCESSED', createdAt: reviewedAt, processedAt: reviewedAt,
      data, dataDigest: createHash('sha256').update(JSON.stringify(data)).digest('hex') } });
    await tx.order.update({ where: { id: orderId }, data: { paymentHold: true, paymentRevision: { increment: 1 } } });
    // The review, loss and all reversal postings either commit together or roll back.
    return recordMarketplaceDisputeLoss(tx, operatorId, orderId, input);
  });
}

/** Internal accounting only. Callers must publish fresh canonical reconciliation
 * before new postings. A loss neither dispatches money nor waives payment/content
 * holds. Historical same-terms replay survives changes in provider evidence. */
export async function recordMarketplaceDisputeLoss(tx: Prisma.TransactionClient, operatorId: string, orderId: string, raw: unknown) {
  const input = disputeLossSchema.parse(raw);
  const allocation = input.allocation.mode === 'FULL' ? input.allocation : { ...input.allocation,
    lines: [...input.allocation.lines].sort((a, b) => a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0) };
  const payloadDigest = digest({ origin: 'MARKETPLACE_DISPUTE_LOSS', orderId, providerDisputeId: input.providerDisputeId,
    reason: input.reason, allocation });
  await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
  const prior = await tx.disputeLoss.findUnique({ where: { providerDisputeId: input.providerDisputeId }, include: lossInclude });
  if (prior) {
    if (prior.orderId !== orderId || prior.payloadDigest !== payloadDigest) throw conflict('Dispute loss already has different allocations. Recover the original accounting record.');
    return { loss: prior, created: false };
  }
  const order = await tx.order.findUniqueOrThrow({ where: { id: orderId }, include: { items: true, marketplaceSettlement: true } });
  if (order.origin !== 'MARKETPLACE' || order.marketplaceSettlement?.source !== 'STRIPE') throw conflict('Dispute losses require a settled Stripe marketplace order.');
  marketplaceOrderView(order);
  const saved = z.object({ proofs: z.array(marketplacePaymentProofSchema), reviewReasons: z.array(z.string()), fingerprint: z.string() }).parse(order.paymentSummary);
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: 'GBP', fulfillment: order.status,
    hasManualSettlement: false, reviewReasons: saved.reviewReasons }, saved.proofs);
  if (saved.fingerprint !== input.fingerprint || projection.summary.fingerprint !== input.fingerprint) throw conflict('Payment facts changed. Reconcile and review the dispute loss again.');
  const proofs = projection.summary.proofs;
  const facts = proofs.flatMap(proof => proof.disputes.filter(fact => fact.id === input.providerDisputeId).map(dispute => ({ proof, dispute })));
  const evidence = facts[0];
  if (facts.length !== 1 || !evidence || evidence.dispute.status !== 'lost' || evidence.dispute.currency !== 'GBP') {
    throw conflict('Loss accounting requires a unique canonical lost GBP dispute. Open, won, and unknown outcomes cannot post losses.');
  }
  const [verified] = await tx.$queryRaw<{ matches: boolean }[]>`SELECT "marketplace_dispute_loss_matches"(${orderId}, ${input.providerDisputeId}, ${evidence.dispute.amountMinor}::integer, ${input.fingerprint}) AS matches`;
  if (!verified.matches) throw conflict('Dispute loss lacks reviewed original persisted canonical payment evidence.');
  const history = await completedMarketplaceAdjustments(tx, orderId);
  let lines: z.infer<typeof refundRequestSchema>['lines'], shippingPence: number;
  const shipping = z.object({ calculation: z.object({ shipping: z.object({ grossPence: z.number(), taxPence: z.number() }) }) }).parse(order.quoteSnapshot).calculation.shipping;
  if (allocation.mode === 'FULL') {
    const remaining = order.expectedMinorAmount! - history.reduce((sum, row) => sum + row.amountPence, 0);
    if (evidence.dispute.amountMinor !== remaining) throw conflict('A partial or overlapping dispute loss requires explicit item and shipping allocations within the remaining original balance.');
    lines = order.items.map(item => {
      const previous = cumulative(history.flatMap(row => row.allocations.filter(line => line.orderItemId === item.id)));
      return { orderItemId: item.id, grossPence: item.grossPence - previous.grossPence, canceledQuantity: item.quantity - previous.canceledQuantity };
    });
    shippingPence = shipping.grossPence - history.reduce((sum, row) => sum + row.shippingPence, 0);
  } else { lines = allocation.lines; shippingPence = allocation.shippingPence; }
  // Reuse the strict uniqueness and original-term math, not refund persistence.
  const request = refundRequestSchema.parse({ requestKey: 'dispute_loss_accounting', reason: input.reason, lines, shippingPence });
  if (pence(request.lines.reduce((sum, line) => sum + integer(line.grossPence), integer(shippingPence))) !== evidence.dispute.amountMinor) {
    throw conflict('Item and shipping allocations must exactly conserve the canonical dispute loss amount.');
  }
  const allocations = request.lines.map(change => {
    const item = order.items.find(row => row.id === change.orderItemId);
    if (!item) throw conflict('The loss item does not belong to this order.');
    const previous = cumulative(history.flatMap(row => row.allocations.filter(line => line.orderItemId === item.id)));
    return { orderItemId: item.id, ...allocateRefundItem(item, previous, change).delta };
  });
  const shippingAllocation = allocateShippingRefund(shipping, history.reduce((sum, row) => sum + row.shippingPence, 0),
    history.reduce((sum, row) => sum + row.shippingTaxPence, 0), shippingPence);
  await tx.$executeRaw`SET CONSTRAINTS "DisputeLoss_finance_complete", "DisputeLossAllocation_finance_complete" DEFERRED`;
  const loss = await tx.disputeLoss.create({ data: { orderId, operatorId, providerDisputeId: input.providerDisputeId,
    payloadDigest, fingerprint: input.fingerprint, reason: input.reason, amountPence: evidence.dispute.amountMinor,
    allocationCount: allocations.length, shippingPence, shippingTaxPence: shippingAllocation.taxPence,
    evidence: json(evidence), allocations: { create: allocations } }, include: lossInclude });
  for (const line of loss.allocations) {
    const item = order.items.find(row => row.id === line.orderItemId)!;
    const terms = marketplaceSettlementItem(order, item);
    await tx.commissionEntry.create({ data: { economicKey: `dispute-loss:${line.id}`, kind: 'REVERSAL', disputeLossAllocationId: line.id,
      settlementId: order.marketplaceSettlement.id, orderId, orderItemId: item.id, authorId: item.authorId, versionId: item.versionId,
      eligibility: terms.eligibility, quantity: item.quantity, eligibleNetPence: line.eligibleNetPence,
      commissionRule: json(terms.commissionRule), amountPence: -BigInt(line.commissionPence) } });
  }
  await tx.$executeRaw`SET CONSTRAINTS "DisputeLoss_finance_complete", "DisputeLossAllocation_finance_complete" IMMEDIATE`;
  return { loss, created: true };
}
