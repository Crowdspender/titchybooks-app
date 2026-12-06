import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { digest } from '@/lib/pricing/offer';
import { requirePublicationAdmin } from './publications';
import { findPurchasedEdition, purchasedEditionView } from './purchases';
import { lockOrderFinances } from './refunds';
import { pricingIdentity } from './pricing/schema';
import { MAX_PENCE } from './pricing/money';
import { marketplaceDiagnostic } from './diagnostics';

const conflict = (message: string) => new SubmissionError(409, message);
const policySchema = z.object({ physicalHoldDays: z.number().int().min(0).max(3650), digitalHoldDays: z.number().int().min(0).max(3650),
  evidenceReference: z.string().trim().min(1).max(500) }).strict();
export async function recordCommissionPolicy(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const input = policySchema.parse(raw); await requirePublicationAdmin(tx, operatorId);
  return tx.commissionPolicy.create({ data: { ...input, operatorId } });
}

/** Explicit release, never automatic; digital entitlement behavior stays separate. */
export async function releaseDigitalCommission(tx: Prisma.TransactionClient, operatorId: string, orderItemId: string, policyId: string) {
  const identity = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  await lockOrderFinances(tx, identity.orderId); await requirePublicationAdmin(tx, operatorId);
  if (identity.format !== 'DIGITAL') throw conflict('Physical commission needs verified delivered quantities; no release is inferred from header status.');
  const previous = await tx.commissionRelease.findUnique({ where: { orderItemId } });
  if (previous) {
    if (previous.policyId !== policyId) throw conflict('The item was already released under its original policy.');
    return { release: previous, created: false };
  }
  const policy = await tx.commissionPolicy.findUniqueOrThrow({ where: { id: policyId } });
  const grant = await tx.downloadEntitlement.findUnique({ where: { orderItemId } });
  if (!grant) throw conflict('Physical commission needs verified delivered quantities; no release is inferred from header status.');
  const purchase = await findPurchasedEdition(grant.buyerId, grant.id, tx);
  if (!purchase || purchasedEditionView(purchase, grant.buyerId).access !== 'AVAILABLE' ||
      !purchase.settlement.order.paidAt || purchase.settlement.order.paidAt.getTime() + policy.digitalHoldDays * 86400000 > Date.now()) {
    throw conflict('Release requires clean payment, an active entitlement, and the explicitly configured elapsed hold period.');
  }
  const reversed = await tx.commissionEntry.aggregate({ where: { orderItemId, kind: 'REVERSAL' }, _sum: { amountPence: true } });
  const reversedPence = -(reversed._sum.amountPence ?? BigInt(0)), amountPence = BigInt(identity.commissionPence) - reversedPence;
  if (amountPence <= BigInt(0)) throw conflict('No eligible commission remains to release.');
  const release = await tx.commissionRelease.create({ data: { orderItemId, policyId, operatorId, amountPence, reversedPence } });
  return { release, created: true };
}

export type PhysicalReleaseStatus = {
  originalDeliveryEventId: string | null; completedAt: Date | null; holdUntil: Date | null;
  unresolvedReprints: bigint; remainingQuantity: number; remainingCommissionPence: bigint; eligible: boolean;
};
export async function physicalReleaseStatus(tx: Prisma.TransactionClient, orderItemId: string, policyId: string | null) {
  const [status] = await tx.$queryRaw<PhysicalReleaseStatus[]>`
    SELECT * FROM "marketplace_physical_release_status"(${orderItemId}, ${policyId})`;
  return status ?? null;
}

/** Original proof and explicit policy are replay identity, not new transfer authority.
 * Current role is mandatory on replay; later incidents never rewrite a release. */
export async function releasePhysicalCommission(tx: Prisma.TransactionClient, operatorId: string, rawItemId: string,
  rawPolicyId: string, rawDeliveryEventId: string) {
  const orderItemId = pricingIdentity.parse(rawItemId), policyId = pricingIdentity.parse(rawPolicyId),
    physicalDeliveryEventId = pricingIdentity.parse(rawDeliveryEventId);
  const identity = await tx.orderItem.findUniqueOrThrow({ where: { id: orderItemId } });
  await lockOrderFinances(tx, identity.orderId); await requirePublicationAdmin(tx, operatorId);
  if (identity.format !== 'PHYSICAL') throw conflict('Physical release requires a physical sold item.');
  const previous = await tx.commissionRelease.findUnique({ where: { orderItemId } });
  if (previous) {
    if (previous.policyId !== policyId || previous.physicalDeliveryEventId !== physicalDeliveryEventId) {
      throw conflict('The item was already released under its original policy and delivery proof.');
    }
    return { release: previous, created: false };
  }
  const item = await tx.fulfillmentItem.findUnique({ where: { orderItemId }, select: { id: true } });
  if (!item) throw conflict('Physical release requires complete verified original delivery.');
  await tx.$executeRaw`SELECT "marketplace_production_lock"(${item.id})`;
  const status = await physicalReleaseStatus(tx, orderItemId, policyId);
  if (!status?.eligible || status.originalDeliveryEventId !== physicalDeliveryEventId) {
    throw conflict('Physical release requires complete original delivery, clean payment/content, resolved replacements and the explicitly selected elapsed hold.');
  }
  const reversed = await tx.commissionEntry.aggregate({ where: { orderItemId, kind: 'REVERSAL' }, _sum: { amountPence: true } });
  const reversedPence = -(reversed._sum.amountPence ?? BigInt(0)), amountPence = BigInt(identity.commissionPence) - reversedPence;
  if (amountPence <= BigInt(0) || amountPence !== status.remainingCommissionPence) throw conflict('No eligible unchanged net commission remains to release.');
  const release = await tx.commissionRelease.create({ data: { orderItemId, policyId, operatorId, physicalDeliveryEventId, amountPence, reversedPence } });
  await tx.$executeRaw`SET CONSTRAINTS ALL IMMEDIATE`;
  return { release, created: true };
}

export async function lockAuthorFinances(tx: Prisma.TransactionClient, authorId: string) {
  await tx.$executeRaw`SELECT "marketplace_author_finance_lock"(${authorId})`;
}

/** Exact bigint aggregates. DTOs serialize decimal pence strings, not unchecked
 * numbers. Pending accruals never become payable merely because they were paid. */
export async function authorCommissionBalances(tx: Prisma.TransactionClient, authorId: string) {
  const [row] = await tx.$queryRaw<{ earned: bigint; pending: bigint; paid: bigint; reserved: bigint; available: bigint }[]>`
    SELECT
      (SELECT COALESCE(sum("amountPence"),0)::bigint FROM "CommissionEntry" WHERE "authorId" = ${authorId}) AS earned,
      (SELECT COALESCE(sum(e."amountPence"),0)::bigint FROM "CommissionEntry" e WHERE e."authorId" = ${authorId}
        AND NOT EXISTS (SELECT 1 FROM "CommissionRelease" r WHERE r."orderItemId" = e."orderItemId")) AS pending,
      (SELECT COALESCE(sum(p."amountPence"),0)::bigint FROM "AuthorPayout" p JOIN "PayoutResolution" x ON x."payoutId" = p."id"
        WHERE p."authorId" = ${authorId} AND x."status" = 'PAID') AS paid,
      (SELECT COALESCE(sum(p."amountPence"),0)::bigint FROM "AuthorPayout" p WHERE p."authorId" = ${authorId}
        AND NOT EXISTS (SELECT 1 FROM "PayoutResolution" x WHERE x."payoutId" = p."id")) AS reserved,
      "marketplace_payable"(${authorId}) AS available`;
  return { currency: 'GBP' as const, earnedPence: row.earned.toString(), pendingPence: row.pending.toString(),
    paidPence: row.paid.toString(), reservedPence: row.reserved.toString(), availablePence: row.available.toString() };
}

const payoutRequestSchema = z.object({ requestKey: pricingIdentity.min(16).max(128),
  amountPence: z.string().regex(/^[1-9][0-9]{0,7}$/).refine(value => BigInt(value) <= BigInt(MAX_PENCE)) }).strict();
const payoutInclude = { allocations: true, resolution: true, observations: true } satisfies Prisma.AuthorPayoutInclude;

/** Reserve before the operator transfers money. No banking/provider API is
 * called. Negative carried balances consume available releases across orders. */
export async function reserveAuthorPayout(tx: Prisma.TransactionClient, operatorId: string, authorId: string, raw: unknown) {
  const input = payoutRequestSchema.parse(raw), amountPence = BigInt(input.amountPence);
  const payloadDigest = digest({ origin: 'MARKETPLACE_PAYOUT', authorId, ...input });
  await lockAuthorFinances(tx, authorId); await requirePublicationAdmin(tx, operatorId);
  const prior = await tx.authorPayout.findUnique({ where: { authorId_requestKey: { authorId, requestKey: input.requestKey } }, include: payoutInclude });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Payout request key already identifies a different amount. Recover the original reservation.');
    return { payout: prior, created: false };
  }
  const balance = await authorCommissionBalances(tx, authorId);
  if (amountPence > BigInt(balance.availablePence)) throw conflict('Payout exceeds clean net available commission balance.');
  const rows = await tx.$queryRaw<{ id: string; available: bigint }[]>`
    WITH releases AS (SELECT r."id", r."createdAt", r."amountPence" + r."reversedPence" +
      COALESCE((SELECT sum(e."amountPence") FROM "CommissionEntry" e WHERE e."orderItemId" = i."id" AND e."kind" = 'REVERSAL'),0) -
      COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a LEFT JOIN "PayoutResolution" x ON x."payoutId" = a."payoutId"
        WHERE a."releaseId" = r."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) AS available
      FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" JOIN "Order" o ON o."id" = i."orderId"
      WHERE i."authorId" = ${authorId} AND "marketplace_release_payable_eligible"(r."id"))
    SELECT "id", available::bigint FROM releases WHERE available > 0 ORDER BY "createdAt", "id" COLLATE "C" LIMIT 1000`;
  let remaining = amountPence;
  const allocations: { releaseId: string; amountPence: bigint }[] = [];
  for (const row of rows) {
    if (remaining === BigInt(0)) break;
    const reserved = remaining < row.available ? remaining : row.available;
    allocations.push({ releaseId: row.id, amountPence: reserved }); remaining -= reserved;
  }
  if (remaining) throw conflict('The reservation exceeds the bounded available-release selection. Choose a smaller payout.');
  await tx.$executeRaw`SET CONSTRAINTS "AuthorPayout_finance_complete", "PayoutAllocation_finance_complete" DEFERRED`;
  const payout = await tx.authorPayout.create({ data: { authorId, operatorId, requestKey: input.requestKey, payloadDigest,
    amountPence, allocationCount: allocations.length, allocations: { create: allocations } }, include: payoutInclude });
  await tx.$executeRaw`SET CONSTRAINTS "AuthorPayout_finance_complete", "PayoutAllocation_finance_complete" IMMEDIATE`;
  return { payout, created: true };
}

/** Unknown outcomes append an observation only: no balance is released. */
export async function recordUnknownPayout(tx: Prisma.TransactionClient, operatorId: string, payoutId: string, rawExplanation: unknown) {
  const explanation = z.string().trim().min(10).max(1000).parse(rawExplanation);
  const payout = await tx.authorPayout.findUniqueOrThrow({ where: { id: payoutId } });
  await lockAuthorFinances(tx, payout.authorId); await requirePublicationAdmin(tx, operatorId);
  if (await tx.payoutResolution.findUnique({ where: { payoutId } })) throw conflict('The payout already has a final outcome.');
  const observation = await tx.payoutObservation.create({ data: { payoutId, operatorId, explanation } });
  marketplaceDiagnostic({
    event: 'marketplace-payout-outcome-unknown',
    severity: 'warn',
    responder: 'finance-review',
    recovery: 'Inspect the payout resolution and commission release holds. Do not release an unresolved payout to clear the queue; the reservation stands until canonical transfer evidence exists.',
    context: { payoutId, authorId: payout.authorId, observationId: observation.id },
  });
  return observation;
}
const payoutResolutionSchema = z.object({ confirmed: z.literal(true), status: z.enum(['PAID', 'NOT_PAID']),
  externalReference: z.string().trim().min(1).max(500), explanation: z.string().trim().min(10).max(1000),
  paidAt: z.string().datetime().nullable() }).strict().refine(row => (row.status === 'PAID') === (row.paidAt !== null));

/** Record actual transfer evidence even if a reversal/hold arrived after the
 * reservation. It is historical money movement, not new transfer authorization.
 * NOT_PAID requires explicit reconciled non-transfer evidence, never a timeout. */
export async function resolveAuthorPayout(tx: Prisma.TransactionClient, operatorId: string, payoutId: string, raw: unknown) {
  const input = payoutResolutionSchema.parse(raw), paidAt = input.paidAt ? new Date(input.paidAt) : null;
  if (paidAt && paidAt.getTime() > Date.now()) throw conflict('The paid date cannot be in the future.');
  const payout = await tx.authorPayout.findUniqueOrThrow({ where: { id: payoutId } });
  await lockAuthorFinances(tx, payout.authorId); await requirePublicationAdmin(tx, operatorId);
  const previous = await tx.payoutResolution.findUnique({ where: { payoutId } });
  if (previous) {
    if (previous.status !== input.status || previous.externalReference !== input.externalReference ||
        previous.explanation !== input.explanation || previous.paidAt?.toISOString() !== paidAt?.toISOString()) throw conflict('Payout already has different final evidence.');
    return { resolution: previous, created: false };
  }
  const resolution = await tx.payoutResolution.create({ data: { payoutId, operatorId, status: input.status,
    externalReference: input.externalReference, explanation: input.explanation, paidAt } });
  return { resolution, created: true };
}

/** Caller supplies the authenticated author, not a query-string author ID.
 * Whitelist projections contain no purchaser details, private PDFs or costs. */
export async function authorCommissionStatement(tx: Prisma.TransactionClient, authorId: string, rawPage = 1) {
  const page = z.number().int().min(1).max(10000).parse(rawPage);
  const rows = await tx.commissionEntry.findMany({ where: { authorId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    skip: (page - 1) * 20, take: 21, select: { id: true, orderId: true, orderItemId: true, versionId: true, kind: true,
      quantity: true, eligibleNetPence: true, amountPence: true, createdAt: true } });
  return { ...await authorCommissionBalances(tx, authorId), page, hasNext: rows.length > 20,
    entries: rows.slice(0, 20).map(row => ({ ...row, amountPence: row.amountPence.toString(), createdAt: row.createdAt.toISOString() })) };
}
