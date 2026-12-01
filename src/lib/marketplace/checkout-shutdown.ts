import { Prisma, type Order, type PaymentAttempt } from '@prisma/client';
import { z } from 'zod';
import { checkoutClosedUnpaid, checkoutClosureSchema, checkoutMayExpire } from '@/lib/orders/checkout-cancellation-provider';
import { shutdownAccountId } from './checkout-shutdown-fence';
import { validMarketplaceAttemptTerms } from './payment-terms';
import { pricingIdentity } from './pricing/schema';
import { reviewedPricingFormatsSchema } from './pricing/simulation';
import { requirePublicationAdmin } from './publications';

type Format = 'DIGITAL' | 'PHYSICAL';
const inventoryQuery = z.strictObject({
  accountId: shutdownAccountId,
  livemode: z.boolean(),
  formats: reviewedPricingFormatsSchema,
  after: z.strictObject({ createdAt: z.string().datetime({ precision: 3 }), attemptId: pricingIdentity }).optional(),
});
const INVENTORY_PAGE_SIZE = 25;

type InventoryRow = Pick<PaymentAttempt, 'id' | 'orderId' | 'sequence' | 'expectedMinorAmount' | 'currency' | 'status' |
  'sessionId' | 'paymentIntentId' | 'providerAccountId' | 'livemode' | 'createdAt' | 'updatedAt' | 'requestStartedAt'> & {
  formats: Format[];
  paymentRevision: number;
  orderStatus: Order['status'];
  paymentState: Order['paymentState'];
  paymentHold: boolean;
  settlementRecorded: boolean;
  permanentCancellation: boolean;
  unresolvedWebhook: boolean;
  dispatchCount: bigint;
  initialDispatches: bigint;
  unfinishedDispatches: bigint;
  unknownDispatches: bigint;
  dispatchConflict: boolean;
  firstDispatchAt: Date | null;
  lastDispatchAt: Date | null;
};

function localAction(row: InventoryRow, targetMatches: boolean) {
  if (row.permanentCancellation) return 'PERMANENT_CANCELLATION_WORKFLOW';
  if (row.settlementRecorded || row.paymentHold || row.unresolvedWebhook || row.orderStatus !== 'PENDING_PAYMENT' ||
      !['UNPAID', 'FAILED'].includes(row.paymentState ?? '') || ['PROCESSING', 'SUCCEEDED', 'REVIEW'].includes(row.status)) {
    return 'PAYMENT_RECONCILIATION';
  }
  if (!row.requestStartedAt && row.dispatchCount === BigInt(0) && row.status === 'PREPARED' &&
      row.sessionId === null && row.paymentIntentId === null && row.providerAccountId === null) return 'NO_RECORDED_DISPATCH';
  if (!targetMatches || row.dispatchConflict || row.currency !== 'GBP') return 'REVIEW_IDENTITY';
  if (!row.requestStartedAt || row.initialDispatches !== BigInt(1) || row.unfinishedDispatches > BigInt(0) || row.unknownDispatches > BigInt(0)) {
    return 'REVIEW_DISPATCH_EVIDENCE';
  }
  return 'CANONICAL_INSPECTION_REQUIRED';
}

/** Local inventory only: a scope intersection returns the whole attempt (including
 * mixed baskets). Unbound and contradictory dispatch evidence stays visible for
 * review. This is not account-wide discovery, an incident fence, or proof of closure. */
export async function inspectShutdownAttempts(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const { accountId, livemode, formats, after } = inventoryQuery.parse(raw);
  await requirePublicationAdmin(tx, operatorId);
  const boundary = after ? Prisma.sql`AND (a."createdAt", a."id") < (${after.createdAt.slice(0, -1)}::timestamp(3), ${after.attemptId})` : Prisma.empty;
  const rows = await tx.$queryRaw<InventoryRow[]>`
    WITH page AS (
      SELECT a."id", a."orderId", a."sequence", a."expectedMinorAmount", a."currency", a."status",
        a."sessionId", a."paymentIntentId", a."providerAccountId", a."livemode", a."createdAt", a."updatedAt", a."requestStartedAt",
        o."paymentRevision", o."status" AS "orderStatus", o."paymentState", o."paymentHold",
        (o."paidAt" IS NOT NULL OR o."manualSettlement" IS NOT NULL OR EXISTS (
          SELECT 1 FROM "MarketplaceSettlement" s WHERE s."orderId" = o."id"
        )) AS "settlementRecorded"
      FROM "PaymentAttempt" a JOIN "Order" o ON o."id" = a."orderId"
      WHERE o."origin" = 'MARKETPLACE'
        AND EXISTS (SELECT 1 FROM "OrderItem" i WHERE i."orderId" = o."id" AND i."format"::text = ANY(${formats}::text[]))
        AND ((a."livemode" = ${livemode} AND (a."providerAccountId" = ${accountId} OR a."providerAccountId" IS NULL))
          OR EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" target WHERE target."attemptId" = a."id"
            AND target."providerAccountId" = ${accountId} AND target."livemode" = ${livemode}))
        ${boundary}
      ORDER BY a."createdAt" DESC, a."id" DESC LIMIT ${INVENTORY_PAGE_SIZE + 1}
    )
    SELECT p.*, ARRAY(SELECT DISTINCT i."format"::text FROM "OrderItem" i WHERE i."orderId" = p."orderId" ORDER BY 1) AS formats,
      (EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" c WHERE c."orderId" = p."orderId")
        OR EXISTS (SELECT 1 FROM "MarketplaceCancellation" c WHERE c."orderId" = p."orderId")) AS "permanentCancellation",
      EXISTS (SELECT 1 FROM "PaymentEvent" e WHERE e."orderId" = p."orderId" AND e."source" = 'SIGNED_WEBHOOK'
        AND e."status" <> 'PROCESSED') AS "unresolvedWebhook", dispatch.*
    FROM page p CROSS JOIN LATERAL (
      SELECT count(*) AS "dispatchCount", count(*) FILTER (WHERE d."initialRequest") AS "initialDispatches",
        count(*) FILTER (WHERE r."id" IS NULL) AS "unfinishedDispatches",
        count(*) FILTER (WHERE r."id" IS NOT NULL AND r."outcome" <> 'OBSERVED') AS "unknownDispatches",
        (count(DISTINCT r."sessionId") > 1 OR COALESCE(bool_or(
          d."providerAccountId" IS DISTINCT FROM p."providerAccountId" OR d."livemode" <> p."livemode" OR
          (r."outcome" = 'OBSERVED' AND (r."sessionId" IS NULL OR r."sessionId" IS DISTINCT FROM p."sessionId"))
        ), false)) AS "dispatchConflict", min(d."createdAt") AS "firstDispatchAt", max(d."createdAt") AS "lastDispatchAt"
      FROM "PaymentAttemptDispatch" d LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id"
      WHERE d."attemptId" = p."id"
    ) dispatch ORDER BY p."createdAt" DESC, p."id" DESC`;
  const page = rows.slice(0, INVENTORY_PAGE_SIZE);
  const last = page.at(-1);
  return {
    evidence: 'LOCAL_ATTEMPTS_ONLY' as const,
    target: { accountId, livemode, formats },
    next: last && rows.length > INVENTORY_PAGE_SIZE ? { createdAt: last.createdAt.toISOString(), attemptId: last.id } : null,
    items: page.map(row => {
      const targetMatches = row.providerAccountId === accountId && row.livemode === livemode;
      return {
        attemptId: row.id, orderId: row.orderId, sequence: row.sequence, expectedMinorAmount: row.expectedMinorAmount,
        currency: row.currency, formats: row.formats, paymentRevision: row.paymentRevision, orderStatus: row.orderStatus,
        paymentState: row.paymentState, paymentHold: row.paymentHold, permanentCancellation: row.permanentCancellation,
        unresolvedWebhook: row.unresolvedWebhook, sessionId: row.sessionId, paymentIntentId: row.paymentIntentId,
        providerAccountId: row.providerAccountId, livemode: row.livemode,
        accountBinding: row.dispatchConflict || (!targetMatches && row.providerAccountId !== null) ? 'CONFLICT' as const
          : targetMatches ? 'MATCHED' as const : 'UNBOUND' as const,
        local: { status: row.status, updatedAt: row.updatedAt.toISOString(), canonicalObservation: null },
        requestStartedAt: row.requestStartedAt?.toISOString() ?? null,
        dispatch: { firstAt: row.firstDispatchAt?.toISOString() ?? null, lastAt: row.lastDispatchAt?.toISOString() ?? null,
          unfinished: row.unfinishedDispatches.toString(), unknown: row.unknownDispatches.toString(),
          untracked: row.requestStartedAt !== null && row.initialDispatches !== BigInt(1) },
        nextAction: localAction(row, targetMatches),
      };
    }),
  };
}

/** Evidence classification for an independently authorized canonical read. No
 * provider or DB calls. A candidate still needs an exact committed expiry intent
 * and issuance fence; closed is a session result, never an order cancellation. */
export function assessShutdownClosure(order: Pick<Order, 'id' | 'origin' | 'currency' | 'expectedMinorAmount'>,
  attempt: PaymentAttempt, raw: unknown) {
  const parsed = checkoutClosureSchema.safeParse(raw);
  if (!parsed.success || order.origin !== 'MARKETPLACE' || !attempt.requestStartedAt || !attempt.providerAccountId ||
      !validMarketplaceAttemptTerms(order, attempt)) return 'REVIEW_REQUIRED';
  const closure = parsed.data, proof = closure.financialProof;
  if (closure.attemptId !== attempt.id || proof.attemptId !== attempt.id ||
      closure.sessionId !== proof.sessionId || closure.paymentIntentId !== proof.paymentIntentId ||
      (closure.paymentIntentId === null) !== (closure.intentStatus === null) ||
      (attempt.sessionId !== null && attempt.sessionId !== closure.sessionId) ||
      (attempt.paymentIntentId !== null && attempt.paymentIntentId !== closure.paymentIntentId) ||
      proof.accountId !== attempt.providerAccountId || proof.expectedAccountId !== attempt.providerAccountId ||
      proof.livemode !== attempt.livemode || proof.expectedLivemode !== attempt.livemode ||
      proof.amountMinor !== attempt.expectedMinorAmount || proof.expectedMinorAmount !== attempt.expectedMinorAmount || proof.currency !== 'GBP') {
    return 'REVIEW_REQUIRED';
  }
  if (['PROCESSING', 'SUCCEEDED', 'REVIEW'].includes(proof.status) || closure.sessionPaymentStatus === 'paid' || closure.intentStatus === 'processing' ||
      closure.intentStatus === 'succeeded' || proof.receivedMinor > 0 || proof.refunds.length || proof.disputes.length) return 'PAYMENT_RECONCILIATION';
  if (checkoutClosedUnpaid(closure)) return 'UNPAID_SESSION_CLOSED';
  if (checkoutMayExpire(closure)) return 'EXPIRY_CANDIDATE';
  return 'REVIEW_REQUIRED';
}
