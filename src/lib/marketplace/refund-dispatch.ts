import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { retrieveStripeAccountContext } from '@/lib/stripe';
import { recordAdminReconciliation } from '@/lib/orders/payment-reconciliation';
import { requirePublicationAdmin } from './publications';
import { marketplaceDiagnostic } from './diagnostics';
import { externalRefundSchema, lockOrderFinances, recordExternalMarketplaceRefund, refundInclude, resolveMarketplaceRefund } from './refunds';
import { createMarketplaceProviderRefund, discoverMarketplaceProviderRefund, marketplaceRefundProviderRequest,
  RefundProviderIdentityReview, type RefundProviderReceipt } from './refund-provider';

// Stripe can prune keys after 24 hours. A started request is never blindly
// reissued after this conservative window, even if a lookup finds nothing.
export const REFUND_RECOVERY_WINDOW_MS = 23 * 60 * 60_000;
const conflict = (text: string) => new SubmissionError(409, text);
const dispatchInclude = { receipt: true, observations: true } satisfies Prisma.RefundDispatchInclude;
async function lockedRefund(tx: Prisma.TransactionClient, refundId: string, operatorId: string) {
  const identity = await tx.refund.findUniqueOrThrow({ where: { id: refundId } });
  await lockOrderFinances(tx, identity.orderId); await requirePublicationAdmin(tx, operatorId);
  const refund = await tx.refund.findUniqueOrThrow({ where: { id: refundId }, include: refundInclude });
  if (refund.source !== 'STRIPE') throw conflict('Manual refunds are recorded from transfer evidence, never sent to Stripe.');
  return refund;
}
async function requireCleanDispatch(tx: Prisma.TransactionClient, orderId: string) {
  const [row] = await tx.$queryRaw<{ clean: boolean }[]>`SELECT "marketplace_finance_payment_clean"(${orderId}) AS clean`;
  if (!row.clean) throw conflict('Reconcile the payment hold before issuing any new provider refund. The original reservation is retained.');
}

/** Owns its transaction boundaries. Commit the start marker BEFORE provider I/O;
 * caller must not wrap this service in a transaction. No commerce gate is used
 * to block recovery/refunds of already sold editions during sales shutdown. */
export async function issueMarketplaceRefund(refundId: string, operatorId: string, client = prisma) {
  const loaded = await client.$transaction(async tx => {
    const refund = await lockedRefund(tx, refundId, operatorId);
    return { refund, dispatch: await tx.refundDispatch.findUnique({ where: { refundId }, include: dispatchInclude }),
      settlement: await tx.marketplaceSettlement.findUniqueOrThrow({ where: { orderId: refund.orderId } }) };
  });
  if (loaded.refund.resolution) return { refundId, providerRefundId: loaded.refund.resolution.providerRefundId, status: 'RESOLVED' as const };
  if (loaded.dispatch?.receipt) return { refundId, providerRefundId: loaded.dispatch.receipt.providerRefundId, status: 'RECONCILE' as const };
  const request = marketplaceRefundProviderRequest.parse(loaded.refund.providerRequest);
  if (request.metadata.refundId !== refundId || request.metadata.orderId !== loaded.refund.orderId || request.amount !== loaded.refund.amountPence) throw conflict('Refund request identity needs support review.');
  const original = z.object({ proof: z.object({ accountId: z.string(), livemode: z.boolean() }) }).parse(loaded.settlement.evidence).proof;
  // A failed account lookup must not manufacture a request-start marker.
  const context = await retrieveStripeAccountContext();
  if (context.accountId !== original.accountId || context.livemode !== original.livemode ||
      context.accountId !== process.env.MARKETPLACE_STRIPE_ACCOUNT_ID ||
      (context.livemode ? 'live' : 'test') !== process.env.MARKETPLACE_STRIPE_MODE) throw conflict('Refund account/mode differs from the original marketplace payment.');
  // Discovery is read-only. Do not consume the bounded create-recovery window
  // when Stripe is unavailable before any refund request can have been sent.
  let observed = await discoverMarketplaceProviderRefund(request);
  const staged = await client.$transaction(async tx => {
    const refund = await lockedRefund(tx, refundId, operatorId);
    const dispatch = await tx.refundDispatch.findUnique({ where: { refundId }, include: dispatchInclude });
    if (refund.resolution || dispatch?.receipt) return { refund, dispatch };
    if (dispatch) {
      if (dispatch.providerAccountId !== context.accountId || dispatch.livemode !== context.livemode) throw conflict('Refund dispatch account/mode changed.');
      return { refund, dispatch };
    }
    await requireCleanDispatch(tx, refund.orderId);
    return { refund, dispatch: await tx.refundDispatch.create({ data: { refundId, operatorId,
      idempotencyKey: `marketplace-refund:${refundId}`, providerAccountId: context.accountId, livemode: context.livemode }, include: dispatchInclude }) };
  });
  if (staged.refund.resolution) return { refundId, providerRefundId: staged.refund.resolution.providerRefundId, status: 'RESOLVED' as const };
  const dispatch = staged.dispatch!;
  if (dispatch.receipt) return { refundId, providerRefundId: dispatch.receipt.providerRefundId, status: 'RECONCILE' as const };
  try {
    if (!observed) {
      if (Date.now() - dispatch.createdAt.getTime() >= REFUND_RECOVERY_WINDOW_MS) throw conflict('Refund recovery window expired. Reconcile the original request; do not create a second refund.');
      // Recheck after discovery, which can take time or race reconciliation.
      const current = await client.$transaction(async tx => {
        const refund = await lockedRefund(tx, refundId, operatorId);
        const receipt = await tx.refundReceipt.findUnique({ where: { dispatchId: dispatch.id } });
        if (refund.resolution || receipt) return { refund, receipt };
        await requireCleanDispatch(tx, refund.orderId);
        if (await tx.refundDispatchObservation.count({ where: { dispatchId: dispatch.id, outcome: 'PROVIDER_IDENTITY_REVIEW' } })) throw new RefundProviderIdentityReview();
        if (Date.now() - dispatch.createdAt.getTime() >= REFUND_RECOVERY_WINDOW_MS) throw conflict('Refund recovery window expired. Keep the reservation.');
        return { refund, receipt };
      });
      if (current.refund.resolution) return { refundId, providerRefundId: current.refund.resolution.providerRefundId, status: 'RESOLVED' as const };
      if (current.receipt) return { refundId, providerRefundId: current.receipt.providerRefundId, status: 'RECONCILE' as const };
      observed = await createMarketplaceProviderRefund(request, dispatch.idempotencyKey);
    }
    const receipt = await publishReceipt(client, refundId, operatorId, dispatch.id, observed);
    return { refundId, providerRefundId: receipt.providerRefundId, status: 'RECONCILE' as const };
  } catch (error) {
    // Store only classified outcomes, never provider payloads or error messages.
    // A receipt may already have committed even if the response was lost.
    const outcome = error instanceof RefundProviderIdentityReview ? 'PROVIDER_IDENTITY_REVIEW'
      : Date.now() - dispatch.createdAt.getTime() >= REFUND_RECOVERY_WINDOW_MS ? 'RECOVERY_WINDOW_EXPIRED' : 'PROVIDER_OUTCOME_UNKNOWN';
    await client.$transaction(async tx => {
      await lockedRefund(tx, refundId, operatorId);
      if (!await tx.refundReceipt.findUnique({ where: { dispatchId: dispatch.id } })) await tx.refundDispatchObservation.create({ data: {
        dispatchId: dispatch.id, operatorId, outcome } });
    });
    marketplaceDiagnostic({
      event: 'marketplace-refund-dispatch-unresolved',
      severity: 'warn',
      responder: 'finance-review',
      recovery: 'Reconcile the original refund request from canonical provider state. An unknown provider outcome keeps the reservation by design; never issue a second refund to clear it.',
      context: { refundId, dispatchId: dispatch.id, outcome, failure: error },
    });
    throw error;
  }
}
async function publishReceipt(client: typeof prisma, refundId: string, operatorId: string, dispatchId: string, evidence: RefundProviderReceipt) {
  return client.$transaction(async tx => {
    await lockedRefund(tx, refundId, operatorId);
    const previous = await tx.refundReceipt.findUnique({ where: { dispatchId } });
    if (previous) {
      if (previous.providerRefundId !== evidence.id) throw new RefundProviderIdentityReview();
      return previous;
    }
    return tx.refundReceipt.create({ data: { dispatchId, operatorId, providerRefundId: evidence.id, evidence: evidence as Prisma.InputJsonValue } });
  });
}

/** Fresh canonical publication precedes final original-term postings. An observed
 * response, a webhook hint, and provider absence are never terminal evidence. */
export async function reconcileMarketplaceRefund(refundId: string, operatorId: string) {
  const identity = await prisma.$transaction(async tx => {
    const refund = await lockedRefund(tx, refundId, operatorId);
    const dispatch = await tx.refundDispatch.findUnique({ where: { refundId }, include: dispatchInclude });
    if (!dispatch?.receipt && !refund.resolution) throw conflict('Recover the issued refund identity before canonical resolution.');
    return { orderId: refund.orderId, providerRefundId: refund.resolution?.providerRefundId ?? dispatch!.receipt!.providerRefundId };
  });
  await recordAdminReconciliation(identity.orderId, operatorId);
  return prisma.$transaction(tx => resolveMarketplaceRefund(tx, operatorId, refundId, { source: 'STRIPE', providerRefundId: identity.providerRefundId }));
}

/** Dashboard refunds already moved money. Refresh canonical evidence outside the
 * accounting transaction and fence administrator allocations to the exact facts
 * they reviewed. Failed fetches keep the durable reconciliation hold. */
export async function reconcileExternalMarketplaceRefund(orderId: string, operatorId: string, raw: unknown) {
  const input = externalRefundSchema.parse(raw);
  await prisma.$transaction(async tx => {
    await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
    const settlement = await tx.marketplaceSettlement.findUnique({ where: { orderId } });
    if (settlement?.source !== 'STRIPE') throw conflict('External refunds require an original Stripe marketplace settlement.');
  });
  await recordAdminReconciliation(orderId, operatorId);
  return prisma.$transaction(tx => recordExternalMarketplaceRefund(tx, operatorId, orderId, input));
}
