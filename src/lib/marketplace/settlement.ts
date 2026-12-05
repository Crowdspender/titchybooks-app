import { Prisma, type Order, type OrderItem } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { adminUpdateOrderSchema } from '@/lib/pricing/schema';
import type { OrderLifecycleCommand, OrderLifecycleResult } from '@/lib/orders/lifecycle';
import { projectPayment } from '@/lib/orders/payment-state';
import { marketplaceOrderView } from './order-readers';
import { requirePublicationAdmin } from './publications';
import { recordCommerceNotification } from './notifications';
import { commissionSchema } from './pricing/schema';

const amount = z.number().int().min(0).max(99999999);
const reference = z.string().min(1).max(200);
export const marketplacePaymentProofSchema = z.object({
  attemptId: reference, sessionId: reference.nullable(), paymentIntentId: reference.nullable(),
  expectedAccountId: reference.nullable(), accountId: reference, expectedLivemode: z.boolean(), livemode: z.boolean(),
  expectedMinorAmount: amount, amountMinor: amount, currency: z.string(),
  status: z.enum(['PREPARED', 'AMBIGUOUS', 'OPEN', 'PROCESSING', 'SUCCEEDED', 'FAILED', 'EXPIRED', 'REVIEW']),
  receivedMinor: amount,
  refunds: z.array(z.object({ id: reference, chargeId: reference, amountMinor: amount, currency: z.string(), status: z.string() })),
  disputes: z.array(z.object({ id: reference, chargeId: reference, amountMinor: amount, currency: z.string(), status: z.string() })),
  reviewReasons: z.array(z.string()), unmatchedSessionIds: z.array(reference).default([]),
});
const productSchema = z.object({ printProfile: z.string().min(1), artifacts: z.array(z.object({
  id: reference, kind: z.enum(['PRINT', 'READING']), sha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteLength: z.number().int().positive(), pageCount: z.number().int().positive().nullable(),
  widthPt: z.number().positive().nullable(), heightPt: z.number().positive().nullable(),
}).strict()).min(1).max(2) });
const pricingSchema = z.object({ commissionEligibility: z.enum(['SELF_PURCHASE', 'ELIGIBLE']), commissionRule: commissionSchema,
  eligibleNetPence: amount, commissionPence: amount });
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

/** Immutable requirements, not an authorization to produce, stream, or pay out.
 * Reuse only the sold print identity and the sold commission rule. No repricing. */
export function marketplaceSettlementItem(order: Order, item: OrderItem) {
  const product = productSchema.parse(item.productSnapshot);
  const line = pricingSchema.parse(item.pricingSnapshot);
  const eligibility = item.authorId === order.userId ? 'SELF_PURCHASE' : 'ELIGIBLE';
  const artifact = product.artifacts.find(file => file.kind === 'PRINT');
  if (item.orderId !== order.id || item.currency !== 'GBP' || !artifact || artifact.id !== item.printArtifactId ||
      line.commissionEligibility !== eligibility || line.commissionPence !== item.commissionPence ||
      line.eligibleNetPence !== item.eligibleNetPence || (eligibility === 'SELF_PURCHASE' && (item.commissionPence !== 0 || item.eligibleNetPence !== 0))) {
    throw new Error('Invalid sold settlement terms');
  }
  return { eligibility, commissionRule: line.commissionRule, manifest: { version: 1, orderId: order.id,
    orderItemId: item.id, versionId: item.versionId, quantity: item.quantity, printProfile: product.printProfile, artifact } };
}

/** Caller owns the Order row lock. This branch deliberately has no HTTP/manual
 * payment endpoint and no provider/storage I/O. Issuance remains legacy-only.
 * Grants/requirements retain liability even after ordinary listing withdrawal;
 * future delivery must independently check payment and content holds. */
export async function applyMarketplaceSettlement(
  tx: Prisma.TransactionClient, current: Order, command: OrderLifecycleCommand,
): Promise<OrderLifecycleResult> {
  const update = command.source === 'admin' ? adminUpdateOrderSchema.parse(command.update) : null;
  if (command.source === 'admin') await requirePublicationAdmin(tx, command.operatorId);
  if (update?.expectedUpdatedAt && current.updatedAt.toISOString() !== update.expectedUpdatedAt) {
    return { ok: false, reason: 'conflict', status: current.status };
  }
  // Marketplace production/cancellation/notes mutations require their own future
  // quantity/adjustment services, not the legacy header-status editor.
  if (command.source === 'admin' && (update?.status !== 'PAID' || update.notes !== undefined)) {
    return { ok: false, reason: 'bad-state', status: current.status };
  }
  const previous = await tx.marketplaceSettlement.findUnique({ where: { orderId: current.id } });
  if (previous) {
    await tx.$executeRaw`SET CONSTRAINTS "Order_marketplace_settlement_complete" IMMEDIATE`;
    return { ok: true, order: current, settled: false };
  }
  if (current.status !== 'PENDING_PAYMENT') return { ok: false, reason: 'bad-state', status: current.status };
  if (current.paymentHold || (command.source === 'stripe' && (current.manualSettlement || current.paymentState !== 'PAID'))) {
    return { ok: false, reason: 'payment-review', status: current.status };
  }
  const items = await tx.orderItem.findMany({ where: { orderId: current.id }, orderBy: { id: 'asc' } });
  marketplaceOrderView({ ...current, items });
  const plans = items.map(item => ({ item, ...marketplaceSettlementItem(current, item) }));
  const attempts = await tx.paymentAttempt.findMany({ where: { orderId: current.id }, orderBy: { sequence: 'asc' } });
  let evidence: Prisma.InputJsonValue;
  if (command.source === 'stripe') {
    const parsed = z.object({ proofs: z.array(marketplacePaymentProofSchema).min(1), reviewReasons: z.array(z.string()), fingerprint: z.string() }).safeParse(current.paymentSummary);
    if (!parsed.success) {
      return { ok: false, reason: 'payment-review', status: current.status };
    }
    // Recompute WITHOUT an administrator hold override: a reviewed mismatch or
    // refund is not a clean initial payment, even when fulfillment was released.
    const projection = projectPayment({ expectedMinorAmount: current.expectedMinorAmount, currency: current.currency,
      fulfillment: current.status, hasManualSettlement: false, reviewReasons: parsed.data.reviewReasons }, parsed.data.proofs);
    if (!projection.canSettle || projection.summary.fingerprint !== parsed.data.fingerprint || attempts.length !== parsed.data.proofs.length) {
      return { ok: false, reason: 'payment-review', status: current.status };
    }
    for (const proof of parsed.data.proofs) {
      const attempt = attempts.find(row => row.id === proof.attemptId);
      const request = z.object({ metadata: z.object({ origin: z.literal('MARKETPLACE'), orderId: z.literal(current.id), attemptId: z.literal(proof.attemptId) }) }).safeParse(attempt?.providerRequest);
      if (!attempt || !request.success || attempt.currency !== 'GBP' || attempt.expectedMinorAmount !== current.expectedMinorAmount ||
          attempt.sessionId !== proof.sessionId || attempt.paymentIntentId !== proof.paymentIntentId ||
          attempt.providerAccountId !== proof.accountId || attempt.livemode !== proof.livemode || attempt.status !== proof.status ||
          digest(marketplacePaymentProofSchema.parse(attempt.providerSnapshot)) !== digest(proof)) {
        return { ok: false, reason: 'payment-review', status: current.status };
      }
    }
    const paid = parsed.data.proofs.find(proof => proof.status === 'SUCCEEDED' && proof.receivedMinor > 0)!;
    const attempt = attempts.find(row => row.id === paid.attemptId)!;
    if (!paid.sessionId || !paid.paymentIntentId) return { ok: false, reason: 'payment-review', status: current.status };
    evidence = json({ fingerprint: projection.summary.fingerprint, proof: attempt.providerSnapshot });
  } else {
    // Fail closed until all provider attempts are absent. Expiring one session
    // does not prove an unpublished/ambiguous request cannot still charge.
    if (attempts.length || current.stripeSessionId || !update?.manualSettlement ||
        !['UNPAID', 'FAILED', null].includes(current.paymentState)) {
      return { ok: false, reason: 'payment-review', status: current.status };
    }
    evidence = json({ source: 'manual', operatorId: command.operatorId, recordedAt: new Date().toISOString(), ...update.manualSettlement });
  }
  const paidAt = new Date();
  const order = await tx.order.update({ where: { id: current.id }, data: { status: 'PAID', paidAt,
    updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime() + 1)),
    ...(command.source === 'admin' ? { manualSettlement: evidence, paymentState: 'MANUAL_PAID', paymentRevision: { increment: 1 } } : {}),
  } });
  const settlement = await tx.marketplaceSettlement.create({ data: { orderId: current.id,
    source: command.source === 'stripe' ? 'STRIPE' : 'MANUAL', operatorId: command.source === 'admin' ? command.operatorId : null,
    amountPence: current.expectedMinorAmount!, evidence, createdAt: paidAt } });
  const physical = plans.filter(plan => plan.item.format === 'PHYSICAL');
  const job = physical.length ? await tx.fulfillmentJob.create({ data: { orderId: current.id, settlementId: settlement.id,
    shippingSnapshot: json(current.shippingSnapshot), createdAt: paidAt } }) : null;
  const digitalEntitlements: string[] = [];
  for (const { item, eligibility, commissionRule, manifest } of plans) {
    if (item.format === 'DIGITAL') {
      const entitlement = await tx.downloadEntitlement.create({ data: { settlementId: settlement.id, orderItemId: item.id, buyerId: current.userId,
        versionId: item.versionId, printArtifactId: item.printArtifactId, readingArtifactId: item.readingArtifactId,
        licenseSnapshot: json(current.licenseSnapshot), createdAt: paidAt } });
      digitalEntitlements.push(entitlement.id);
    } else {
      await tx.fulfillmentItem.create({ data: { jobId: job!.id, orderItemId: item.id, versionId: item.versionId,
        printArtifactId: item.printArtifactId, quantity: item.quantity, manifest: json(manifest), createdAt: paidAt } });
    }
    await tx.commissionEntry.create({ data: { economicKey: `accrual:${item.id}`, settlementId: settlement.id,
      orderId: current.id, orderItemId: item.id, authorId: item.authorId, versionId: item.versionId, eligibility,
      quantity: item.quantity, eligibleNetPence: item.eligibleNetPence, commissionRule: json(commissionRule),
      amountPence: BigInt(item.commissionPence), createdAt: paidAt } });
  }
  // The intent to notify the buyer commits with the money. Delivery is a
  // separate retryable step, so a mail transport failure can never roll back a
  // paid order and a crash can never lose the committed intent.
  await recordCommerceNotification(tx, { dedupeKey: `order-paid:${settlement.id}`, kind: 'order-paid',
    orderId: current.id, recipientUserId: current.userId,
    payload: { settlementId: settlement.id, amountPence: current.expectedMinorAmount!, currency: current.currency } });
  for (const entitlementId of digitalEntitlements) {
    await recordCommerceNotification(tx, { dedupeKey: `download-available:${entitlementId}`, kind: 'download-available',
      orderId: current.id, recipientUserId: current.userId, payload: { entitlementId } });
  }
  // Detect omitted side effects before Prisma's interactive COMMIT can report
  // false success on a deferred-constraint rollback. All errors escape intact.
  await tx.$executeRaw`SET CONSTRAINTS "Order_marketplace_settlement_complete" IMMEDIATE`;
  return { ok: true, order, settled: true };
}
