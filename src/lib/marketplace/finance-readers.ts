import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { authorCommissionStatement, type PhysicalReleaseStatus } from './commissions';
import { requirePublicationAdmin } from './publications';
import { marketplaceOrderView } from './order-readers';
import { pricingIdentity } from './pricing/schema';
import { marketplacePaymentProofSchema } from './settlement';

export const financePageSchema = z.coerce.number().int().min(1).max(10000);
const soldLabel = z.object({ title: z.string(), edition: z.number().int().positive() });
const paging = (page: number) => ({ skip: (page - 1) * 20, take: 21, orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }] });

/** Authenticated identity is supplied by the caller, never a buyer-controlled
 * author filter. Original sold revenue is distinct from net commission earnings. */
export async function authorEarnings(tx: Prisma.TransactionClient, actorId: string, rawPage: unknown = 1) {
  const authorId = pricingIdentity.parse(actorId), page = financePageSchema.parse(rawPage);
  if (!await tx.user.findUnique({ where: { id: authorId }, select: { id: true } })) throw new SubmissionError(401, 'Sign in to continue');
  const statement = await authorCommissionStatement(tx, authorId, page);
  const items = await tx.orderItem.findMany({ where: { authorId, id: { in: statement.entries.map(row => row.orderItemId) } },
    select: { id: true, format: true, productSnapshot: true } });
  const [sales] = await tx.$queryRaw<{ physical: bigint; digital: bigint; gross: bigint; net: bigint; refunded: bigint }[]>`
    SELECT COALESCE(sum(CASE WHEN i."format" = 'PHYSICAL' THEN i."quantity" ELSE 0 END),0)::bigint AS physical,
      COALESCE(sum(CASE WHEN i."format" = 'DIGITAL' THEN i."quantity" ELSE 0 END),0)::bigint AS digital,
      COALESCE(sum(i."grossPence"),0)::bigint AS gross, COALESCE(sum(i."netPence"),0)::bigint AS net,
      COALESCE(sum((SELECT COALESCE(sum(a."grossPence"),0) FROM "RefundAllocation" a
        JOIN "RefundResolution" r ON r."refundId" = a."refundId" AND r."status" = 'SUCCEEDED'
        WHERE a."orderItemId" = i."id")),0)::bigint AS refunded
    FROM "OrderItem" i WHERE i."authorId" = ${authorId}
      AND EXISTS (SELECT 1 FROM "CommissionEntry" e WHERE e."orderItemId" = i."id" AND e."kind" = 'ACCRUAL')`;
  const payouts = await tx.authorPayout.findMany({ where: { authorId }, ...paging(page), select: {
    id: true, amountPence: true, createdAt: true, resolution: { select: { status: true, paidAt: true } } } });
  return { ...statement, listedPublications: await tx.marketplaceListing.count({ where: { authorId, status: 'ACTIVE' } }),
    sales: { physicalUnits: sales.physical.toString(), digitalLicenses: sales.digital.toString(),
      originalGrossPence: sales.gross.toString(), originalNetPence: sales.net.toString(), refundedGrossPence: sales.refunded.toString() },
    entries: statement.entries.map(row => {
      const item = items.find(item => item.id === row.orderItemId);
      if (!item) throw new Error('Author statement item identity mismatch');
      const label = soldLabel.parse(item.productSnapshot);
      return { ...row, title: label.title, edition: label.edition, format: item.format };
    }),
    payoutsHasNext: payouts.length > 20, payouts: payouts.slice(0, 20).map(row => ({ id: row.id, amountPence: row.amountPence.toString(),
      createdAt: row.createdAt.toISOString(), status: row.resolution?.status ?? 'RESERVED', paidAt: row.resolution?.paidAt?.toISOString() ?? null })) };
}
export type AuthorEarnings = Awaited<ReturnType<typeof authorEarnings>>;

/** Bounded operator queues omit provider payloads, buyer details, and storage IDs. */
export async function adminFinanceOverview(tx: Prisma.TransactionClient, operatorId: string, rawPage: unknown = 1) {
  await requirePublicationAdmin(tx, operatorId);
  const page = financePageSchema.parse(rawPage);
  const refunds = await tx.refund.findMany({ ...paging(page), select: { id: true, orderId: true, requestKey: true, amountPence: true,
    source: true, createdAt: true, resolution: { select: { status: true } }, dispatch: { select: { id: true } } } });
  const payouts = await tx.authorPayout.findMany({ ...paging(page), select: { id: true, authorId: true, requestKey: true,
    amountPence: true, createdAt: true, resolution: { select: { status: true, paidAt: true, externalReference: true, explanation: true } },
    observations: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5, select: { id: true, explanation: true, createdAt: true } },
    _count: { select: { observations: true } } } });
  const policies = await tx.commissionPolicy.findMany({ ...paging(page),
    select: { id: true, digitalHoldDays: true, physicalHoldDays: true, evidenceReference: true, createdAt: true } });
  const checkoutCancellations = await tx.checkoutCancellationRequest.findMany({ ...paging(page), select: {
    id: true, orderId: true, createdAt: true, resolution: { select: { outcome: true } } } });
  return { page, hasNext: refunds.length > 20 || payouts.length > 20 || checkoutCancellations.length > 20 || policies.length > 20,
    checkoutCancellations: checkoutCancellations.slice(0, 20).map(row => ({ id: row.id, orderId: row.orderId,
      status: row.resolution?.outcome ?? 'PENDING_RECOVERY', createdAt: row.createdAt.toISOString() })),
    refunds: refunds.slice(0, 20).map(row => ({ id: row.id, orderId: row.orderId, requestKey: row.requestKey,
      amountPence: String(row.amountPence), source: row.source, status: row.resolution?.status ?? (row.dispatch ? 'ISSUED_OR_UNKNOWN' : 'RESERVED'), createdAt: row.createdAt.toISOString() })),
    payouts: payouts.slice(0, 20).map(row => ({ id: row.id, authorId: row.authorId, requestKey: row.requestKey,
      amountPence: row.amountPence.toString(), status: row.resolution?.status ?? 'RESERVED', createdAt: row.createdAt.toISOString(),
      result: row.resolution ? { status: row.resolution.status, paidAt: row.resolution.paidAt?.toISOString() ?? null,
        externalReference: row.resolution.externalReference, explanation: row.resolution.explanation } : null,
      observationCount: row._count.observations, observations: row.observations.map(value => ({ ...value, createdAt: value.createdAt.toISOString() })) })),
    policies: policies.slice(0, 20).map(row => ({ ...row, createdAt: row.createdAt.toISOString() })) };
}
export type AdminFinanceOverview = Awaited<ReturnType<typeof adminFinanceOverview>>;

export async function adminAuthorFinance(tx: Prisma.TransactionClient, operatorId: string, authorId: string, rawPage: unknown = 1) {
  await requirePublicationAdmin(tx, operatorId);
  const author = await tx.user.findUnique({ where: { id: pricingIdentity.parse(authorId) }, select: { id: true, name: true } });
  if (!author) throw new SubmissionError(404, 'Author not found');
  return { author, earnings: await authorEarnings(tx, author.id, rawPage) };
}

export async function adminOrderFinance(tx: Prisma.TransactionClient, operatorId: string, orderId: string, rawPage: unknown = 1) {
  await requirePublicationAdmin(tx, operatorId);
  const page = financePageSchema.parse(rawPage);
  const order = await tx.order.findFirst({ where: { id: pricingIdentity.parse(orderId), origin: 'MARKETPLACE' },
    include: { items: true, marketplaceSettlement: true } });
  if (!order) throw new SubmissionError(404, 'Marketplace order not found');
  const view = marketplaceOrderView(order);
  const refunds = await tx.refund.findMany({ where: { orderId }, ...paging(page), include: { allocations: true, resolution: true,
    dispatch: { include: { receipt: true, observations: { orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 5 } } } } });
  const successful = await tx.refundAllocation.groupBy({ by: ['orderItemId'], where: { refund: { orderId, resolution: { status: 'SUCCEEDED' } } },
    _sum: { grossPence: true, canceledQuantity: true } });
  const losses = await tx.disputeLossAllocation.groupBy({ by: ['orderItemId'], where: { loss: { orderId } },
    _sum: { grossPence: true, canceledQuantity: true } });
  const shippingRefunded = await tx.refund.aggregate({ where: { orderId, resolution: { status: 'SUCCEEDED' } }, _sum: { shippingPence: true } });
  const shippingLost = await tx.disputeLoss.aggregate({ where: { orderId }, _sum: { shippingPence: true } });
  const proofData = z.object({ fingerprint: z.string().regex(/^[a-f0-9]{64}$/), proofs: z.array(marketplacePaymentProofSchema) }).safeParse(order.paymentSummary);
  const retainedLosses = await tx.disputeLoss.findMany({ where: { orderId }, ...paging(page), select: {
    id: true, providerDisputeId: true, reason: true, amountPence: true, shippingPence: true, createdAt: true,
    allocations: { orderBy: { orderItemId: 'asc' }, select: { orderItemId: true, canceledQuantity: true, grossPence: true, taxPence: true, commissionPence: true } } } });
  const recorded = await tx.disputeLoss.findMany({ where: { orderId, providerDisputeId: { in: proofData.success
    ? proofData.data.proofs.flatMap(proof => proof.disputes.map(fact => fact.id)) : [] } }, select: { providerDisputeId: true } });
  const [eligibility] = await tx.$queryRaw<{ clean: boolean }[]>`SELECT "marketplace_finance_payment_clean"(${orderId}) AS clean`;
  const unresolved = await tx.refund.count({ where: { orderId, resolution: null } });
  const [unpaid] = await tx.$queryRaw<{ safe: boolean }[]>`SELECT "marketplace_unpaid_cancellation_safe"(${orderId}) AS safe`;
  const cancellations = await tx.marketplaceCancellation.findMany({ where: { orderId }, ...paging(page), select: {
    id: true, kind: true, requestKey: true, reason: true, priorStatus: true, createdAt: true, refundId: true,
    refund: { select: { resolution: { select: { status: true } } } } } });
  const recovery = await tx.checkoutCancellationRequest.findUnique({ where: { orderId }, select: {
    id: true, requestKey: true, reason: true, createdAt: true, resolution: { select: { outcome: true } } } });
  const observations = recovery ? await tx.checkoutCancellationObservation.findMany({ where: { requestId: recovery.id },
    ...paging(page), select: { id: true, outcome: true, createdAt: true } }) : [];
  const [dispatch] = await tx.$queryRaw<{ unfinished: bigint; unknown: bigint; untracked: bigint }[]>`
    SELECT (SELECT count(*) FROM "PaymentAttemptDispatch" d JOIN "PaymentAttempt" a ON a."id" = d."attemptId"
      WHERE a."orderId" = ${orderId} AND NOT EXISTS (SELECT 1 FROM "PaymentAttemptDispatchResult" r WHERE r."dispatchId" = d."id")) AS unfinished,
      (SELECT count(*) FROM "PaymentAttemptDispatchResult" r JOIN "PaymentAttemptDispatch" d ON d."id" = r."dispatchId"
        JOIN "PaymentAttempt" a ON a."id" = d."attemptId" WHERE a."orderId" = ${orderId} AND r."outcome" = 'UNKNOWN') AS unknown,
      (SELECT count(*) FROM "PaymentAttempt" a WHERE a."orderId" = ${orderId} AND a."requestStartedAt" IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" d WHERE d."attemptId" = a."id" AND d."initialRequest")) AS untracked`;
  const physical = await tx.$queryRaw<(PhysicalReleaseStatus & { orderItemId: string; itemId: string; jobId: string;
    releaseId: string | null; policyId: string | null; releasedAt: Date | null; releasedPence: bigint | null;
    physicalDeliveryEventId: string | null; payable: boolean })[]>`
    SELECT s.*, i."id" AS "orderItemId", f."id" AS "itemId", f."jobId", r."id" AS "releaseId", r."policyId",
      r."createdAt" AS "releasedAt", r."amountPence" AS "releasedPence", r."physicalDeliveryEventId", "marketplace_release_payable_eligible"(r."id") AS payable
    FROM "OrderItem" i JOIN "FulfillmentItem" f ON f."orderItemId" = i."id"
      LEFT JOIN "CommissionRelease" r ON r."orderItemId" = i."id"
      CROSS JOIN LATERAL "marketplace_physical_release_status"(i."id", r."policyId") s
    WHERE i."orderId" = ${orderId} ORDER BY i."id" COLLATE "C"`;
  const policyStatus = await tx.$queryRaw<{ orderItemId: string; policyId: string; physicalHoldDays: number;
    holdUntil: Date | null; eligible: boolean }[]>`
    WITH policies AS (SELECT "id", "physicalHoldDays" FROM "CommissionPolicy" ORDER BY "createdAt" DESC, "id" DESC LIMIT 20 OFFSET ${(page - 1) * 20})
    SELECT i."id" AS "orderItemId", p."id" AS "policyId", p."physicalHoldDays", s."holdUntil", s.eligible
      FROM "OrderItem" i CROSS JOIN policies p
      CROSS JOIN LATERAL "marketplace_physical_release_status"(i."id",p."id") s WHERE i."orderId" = ${orderId}`;
  return { id: order.id, source: order.marketplaceSettlement?.source ?? null, status: order.status,
    physicalCommissions: physical.map(row => ({ orderItemId: row.orderItemId, itemId: row.itemId, jobId: row.jobId,
      originalDeliveryEventId: row.originalDeliveryEventId, completedAt: row.completedAt?.toISOString() ?? null,
      holdUntil: row.holdUntil?.toISOString() ?? null, unresolvedReprints: row.unresolvedReprints.toString(),
      remainingQuantity: row.remainingQuantity, remainingCommissionPence: row.remainingCommissionPence.toString(),
      payable: row.payable, release: row.releaseId ? { id: row.releaseId, policyId: row.policyId!,
        amountPence: row.releasedPence!.toString(), physicalDeliveryEventId: row.physicalDeliveryEventId!, createdAt: row.releasedAt!.toISOString() } : null,
      policies: policyStatus.filter(value => value.orderItemId === row.orderItemId).map(value => ({ policyId: value.policyId,
        physicalHoldDays: value.physicalHoldDays, holdUntil: value.holdUntil?.toISOString() ?? null, eligible: value.eligible })) })),
    checkoutCancellation: recovery ? { id: recovery.id, requestKey: recovery.requestKey, reason: recovery.reason,
      status: recovery.resolution?.outcome ?? 'PENDING_RECOVERY', createdAt: recovery.createdAt.toISOString() } : null,
    checkoutRecovery: { unfinishedDispatches: dispatch.unfinished.toString(), unknownDispatches: dispatch.unknown.toString(),
      untrackedAttempts: dispatch.untracked.toString(), observationsHasNext: observations.length > 20,
      observations: observations.slice(0, 20).map(row => ({ id: row.id, outcome: row.outcome, createdAt: row.createdAt.toISOString() })) },
    checkoutCancellationRequestable: !recovery && order.status === 'PENDING_PAYMENT' && !order.paidAt && !order.manualSettlement && !order.marketplaceSettlement,
    unpaidCancellationSafe: unpaid.safe && !recovery, cancellationsHasNext: cancellations.length > 20,
    cancellations: cancellations.slice(0, 20).map(row => ({ id: row.id, kind: row.kind, requestKey: row.requestKey, reason: row.reason,
      priorStatus: row.priorStatus, createdAt: row.createdAt.toISOString(), refundId: row.refundId,
      refundStatus: row.refundId ? row.refund?.resolution?.status ?? 'RESERVED' : null })),
    paymentState: order.paymentState, paymentHold: order.paymentHold,
    cleanPayment: eligibility.clean, unresolvedRefunds: unresolved, fingerprint: proofData.success ? proofData.data.fingerprint : null,
    amountPence: String(view.expectedMinorAmount), shippingPence: String(view.shippingPence),
    remainingShippingPence: String(view.shippingPence - (shippingRefunded._sum.shippingPence ?? 0) - (shippingLost._sum.shippingPence ?? 0)),
    items: view.items.map(item => {
      const totals = successful.find(row => row.orderItemId === item.id)?._sum;
      const lost = losses.find(row => row.orderItemId === item.id)?._sum;
      return { id: item.id, authorId: order.items.find(row => row.id === item.id)!.authorId, versionId: item.versionId,
        title: item.title, edition: item.edition, format: item.format, quantity: item.quantity,
        grossPence: String(item.grossPence), remainingGrossPence: String(item.grossPence - (totals?.grossPence ?? 0) - (lost?.grossPence ?? 0)),
        remainingQuantity: item.quantity - (totals?.canceledQuantity ?? 0) - (lost?.canceledQuantity ?? 0) };
    }),
    providerRefunds: proofData.success ? proofData.data.proofs.flatMap(proof => proof.refunds.map(fact => ({ id: fact.id, status: fact.status, amountPence: String(fact.amountMinor), currency: fact.currency }))) : [],
    disputes: proofData.success ? proofData.data.proofs.flatMap(proof => proof.disputes.map(fact => ({ id: fact.id, status: fact.status,
      amountPence: String(fact.amountMinor), currency: fact.currency, recorded: recorded.some(row => row.providerDisputeId === fact.id) }))) : [],
    lossesHasNext: retainedLosses.length > 20, losses: retainedLosses.slice(0, 20).map(row => ({ id: row.id,
      providerDisputeId: row.providerDisputeId, reason: row.reason, amountPence: String(row.amountPence), shippingPence: String(row.shippingPence),
      createdAt: row.createdAt.toISOString(), allocations: row.allocations.map(line => ({ orderItemId: line.orderItemId,
        canceledQuantity: line.canceledQuantity, grossPence: String(line.grossPence), taxPence: String(line.taxPence), commissionPence: String(line.commissionPence) })) })),
    page, hasNext: refunds.length > 20, refunds: refunds.slice(0, 20).map(row => ({ id: row.id, requestKey: row.requestKey,
      reason: row.reason, source: row.source, amountPence: String(row.amountPence), shippingPence: String(row.shippingPence),
      external: typeof (row.providerRequest as Prisma.JsonObject).externalRefundId === 'string',
      status: row.resolution?.status ?? 'RESERVED', providerRefundId: row.resolution?.providerRefundId ?? row.dispatch?.receipt?.providerRefundId ?? null,
      dispatched: Boolean(row.dispatch), observations: row.dispatch?.observations.map(value => value.outcome) ?? [], createdAt: row.createdAt.toISOString(),
      allocations: row.allocations.map(line => ({ orderItemId: line.orderItemId, canceledQuantity: line.canceledQuantity,
        grossPence: String(line.grossPence), taxPence: String(line.taxPence), commissionPence: String(line.commissionPence) })) })) };
}
export type AdminOrderFinance = Awaited<ReturnType<typeof adminOrderFinance>>;
