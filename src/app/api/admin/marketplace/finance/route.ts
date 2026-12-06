import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { correlationIdFromRequest } from '@/lib/marketplace/diagnostics';
import { requireElevatedCapability, reassertElevatedAuthorization, reassertElevatedAuthorizationNow } from '@/lib/marketplace/step-up-guard';
import { adminAuthorFinance, adminFinanceOverview, adminOrderFinance, financePageSchema } from '@/lib/marketplace/finance-readers';
import { pricingIdentity } from '@/lib/marketplace/pricing/schema';
import { reserveMarketplaceRefund, resolveMarketplaceRefund, externalRefundSchema } from '@/lib/marketplace/refunds';
import { refundRequestSchema } from '@/lib/marketplace/refund-allocation';
import { issueMarketplaceRefund, reconcileExternalMarketplaceRefund, reconcileMarketplaceRefund } from '@/lib/marketplace/refund-dispatch';
import { recordCommissionPolicy, recordUnknownPayout, releaseDigitalCommission, releasePhysicalCommission, reserveAuthorPayout, resolveAuthorPayout } from '@/lib/marketplace/commissions';
import { requirePublicationAdmin } from '@/lib/marketplace/publications';
import { recordAdminReconciliation } from '@/lib/orders/payment-reconciliation';
import { disputeLossSchema, reconcileMarketplaceDisputeLoss } from '@/lib/marketplace/dispute-loss';
import { cancellationSchema, requestMarketplaceCancellation } from '@/lib/marketplace/cancellations';
import { checkoutCancellationRequestSchema, requestCheckoutCancellation, recoverCheckoutCancellation, checkoutCancellationResult } from '@/lib/marketplace/checkout-cancellations';

export const dynamic = 'force-dynamic';
const confirmed = z.literal(true);
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('CANCEL_ORDER'), confirmed, orderId: pricingIdentity, data: cancellationSchema }).strict(),
  z.object({ action: z.literal('REQUEST_CHECKOUT_CANCELLATION'), confirmed, orderId: pricingIdentity, data: checkoutCancellationRequestSchema }).strict(),
  z.object({ action: z.literal('RECOVER_CHECKOUT_CANCELLATION'), confirmed, requestId: pricingIdentity }).strict(),
  z.object({ action: z.literal('RESERVE_REFUND'), confirmed, orderId: pricingIdentity, data: refundRequestSchema }).strict(),
  z.object({ action: z.literal('ISSUE_REFUND'), confirmed, refundId: pricingIdentity }).strict(),
  z.object({ action: z.literal('RECONCILE_REFUND'), confirmed, refundId: pricingIdentity }).strict(),
  z.object({ action: z.literal('EXTERNAL_REFUND'), confirmed, orderId: pricingIdentity, data: externalRefundSchema }).strict(),
  z.object({ action: z.literal('DISPUTE_LOSS'), confirmed, orderId: pricingIdentity, data: disputeLossSchema }).strict(),
  z.object({ action: z.literal('MANUAL_REFUND_RESULT'), confirmed, refundId: pricingIdentity,
    data: z.object({ status: z.enum(['SUCCEEDED', 'FAILED']), reference: z.string().trim().min(1).max(500) }).strict() }).strict(),
  z.object({ action: z.literal('RECONCILE_ORDER'), confirmed, orderId: pricingIdentity }).strict(),
  z.object({ action: z.literal('POLICY'), confirmed, data: z.object({ digitalHoldDays: z.number().int().min(0).max(3650),
    physicalHoldDays: z.number().int().min(0).max(3650), evidenceReference: z.string().trim().min(1).max(500) }).strict() }).strict(),
  z.object({ action: z.literal('RELEASE_DIGITAL'), confirmed, orderItemId: pricingIdentity, policyId: pricingIdentity }).strict(),
  z.object({ action: z.literal('RELEASE_PHYSICAL'), confirmed, orderItemId: pricingIdentity, policyId: pricingIdentity,
    physicalDeliveryEventId: pricingIdentity }).strict(),
  z.object({ action: z.literal('RESERVE_PAYOUT'), confirmed, authorId: pricingIdentity, data: z.object({
    requestKey: pricingIdentity.min(16).max(128), amountPence: z.string().regex(/^[1-9][0-9]{0,7}$/) }).strict() }).strict(),
  z.object({ action: z.literal('PAYOUT_UNKNOWN'), confirmed, payoutId: pricingIdentity, explanation: z.string().trim().min(10).max(1000) }).strict(),
  z.object({ action: z.literal('PAYOUT_RESULT'), confirmed, payoutId: pricingIdentity, data: z.object({ status: z.enum(['PAID', 'NOT_PAID']),
    externalReference: z.string().trim().min(1).max(500), explanation: z.string().trim().min(10).max(1000), paidAt: z.string().datetime().nullable() }).strict() }).strict(),
]);

export async function GET(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const params = new URL(request.url).searchParams;
    const query = z.object({ page: financePageSchema.optional(), orderId: pricingIdentity.optional(), authorId: pricingIdentity.optional() })
      .strict().refine(row => !(row.orderId && row.authorId)).parse(Object.fromEntries(params));
    if (['page', 'orderId', 'authorId'].some(key => params.getAll(key).length > 1)) return marketplaceJson({ error: 'Invalid marketplace request' }, 400);
    const result = await prisma.$transaction(async tx => {
      if (query.orderId) return await adminOrderFinance(tx, actor.id, query.orderId, query.page ?? 1);
      if (query.authorId) return await adminAuthorFinance(tx, actor.id, query.authorId, query.page ?? 1);
      return await adminFinanceOverview(tx, actor.id, query.page ?? 1);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}

/** Recovery/accounting stays available during a sales shutdown. Provider-reading
 * and issuing services own their boundaries; never wrap them in a transaction. */
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const body = schema.parse(await marketplaceBody(request));
    // Every action below moves money, custody or a hold, and none of them is
    // reversible by the operator afterwards, so all of them require a granted
    // capability AND a fresh fifteen-minute WebAuthn elevation. GET is
    // deliberately NOT gated: incident triage must stay readable during a
    // shutdown, and reading is not a financial decision.
    const authorization = await requireElevatedCapability({
      actorId: actor.id,
      surface: 'marketplace/finance',
      action: body.action,
      correlationId: correlationIdFromRequest(request),
    });
    // Final route-owned admission boundary for the branches that dispatch to a
    // provider outside a transaction. Their services retain an already-observed
    // provider result even if authority lapses mid-flight, so the check belongs
    // before the call rather than after it.
    await reassertElevatedAuthorizationNow(authorization, 'marketplace/finance', body.action);
    if (body.action === 'RECOVER_CHECKOUT_CANCELLATION') {
      const result = await recoverCheckoutCancellation(body.requestId, actor.id);
      return marketplaceJson({ id: result.id, orderId: result.orderId, status: result.status, created: result.created });
    }
    if (body.action === 'ISSUE_REFUND') return marketplaceJson(await issueMarketplaceRefund(body.refundId, actor.id));
    if (body.action === 'RECONCILE_REFUND') {
      const result = await reconcileMarketplaceRefund(body.refundId, actor.id);
      return marketplaceJson({ id: result.resolution.id, status: result.resolution.status, created: result.created });
    }
    if (body.action === 'EXTERNAL_REFUND') {
      const result = await reconcileExternalMarketplaceRefund(body.orderId, actor.id, body.data);
      return marketplaceJson({ id: result.refund.id, status: result.refund.resolution?.status, created: result.created });
    }
    if (body.action === 'DISPUTE_LOSS') {
      const result = await reconcileMarketplaceDisputeLoss(body.orderId, actor.id, body.data);
      return marketplaceJson({ id: result.loss.id, status: 'RECORDED', created: result.created });
    }
    if (body.action === 'RECONCILE_ORDER') {
      await prisma.$transaction(async tx => {
        await reassertElevatedAuthorization(tx, authorization, 'marketplace/finance', body.action);
        await requirePublicationAdmin(tx, actor.id);
        // This endpoint must not reach the legacy HUF reconciliation workflow.
        await adminOrderFinance(tx, actor.id, body.orderId);
      });
      await recordAdminReconciliation(body.orderId, actor.id);
      return marketplaceJson({ id: body.orderId, status: 'RECONCILED' });
    }
    const result = await prisma.$transaction(async tx => {
      await reassertElevatedAuthorization(tx, authorization, 'marketplace/finance', body.action);
      const execute = async () => { switch (body.action) {
        case 'REQUEST_CHECKOUT_CANCELLATION': {
          const value = await requestCheckoutCancellation(tx, actor.id, body.orderId, body.data);
          return checkoutCancellationResult(value.request, value.created);
        }
        case 'CANCEL_ORDER': {
          const value = await requestMarketplaceCancellation(tx, actor.id, body.orderId, body.data);
          return { id: value.cancellation.id, status: value.cancellation.kind, refundId: value.cancellation.refundId, created: value.created };
        }
        case 'RESERVE_REFUND': {
          const value = await reserveMarketplaceRefund(tx, actor.id, body.orderId, body.data);
          return { id: value.refund.id, status: value.refund.resolution?.status ?? 'RESERVED', created: value.created };
        }
        case 'MANUAL_REFUND_RESULT': {
          const value = await resolveMarketplaceRefund(tx, actor.id, body.refundId, { source: 'MANUAL', confirmed: true, ...body.data });
          return { id: value.resolution.id, status: value.resolution.status, created: value.created };
        }
        case 'POLICY': return { id: (await recordCommissionPolicy(tx, actor.id, body.data)).id, status: 'RECORDED' };
        case 'RELEASE_DIGITAL': {
          const value = await releaseDigitalCommission(tx, actor.id, body.orderItemId, body.policyId);
          return { id: value.release.id, status: 'RELEASED', created: value.created };
        }
        case 'RELEASE_PHYSICAL': {
          const value = await releasePhysicalCommission(tx, actor.id, body.orderItemId, body.policyId, body.physicalDeliveryEventId);
          return { id: value.release.id, status: 'RELEASED', created: value.created };
        }
        case 'RESERVE_PAYOUT': {
          const value = await reserveAuthorPayout(tx, actor.id, body.authorId, body.data);
          return { id: value.payout.id, status: value.payout.resolution?.status ?? 'RESERVED', created: value.created };
        }
        case 'PAYOUT_UNKNOWN': return { id: (await recordUnknownPayout(tx, actor.id, body.payoutId, body.explanation)).id, status: 'RESERVED' };
        case 'PAYOUT_RESULT': {
          const value = await resolveAuthorPayout(tx, actor.id, body.payoutId, { confirmed: true, ...body.data });
          return { id: value.resolution.id, status: value.resolution.status, created: value.created };
        }
      } };
      const value = await execute();
      await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
      return value;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
    return marketplaceJson(result);
  } catch (error) { return marketplaceError(error); }
}
