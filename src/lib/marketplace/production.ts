import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { marketplaceOrderView, withFulfillmentReview } from './order-readers';
import { marketplaceSettlementItem } from './settlement';
import { checkoutAddressSchema } from './checkout-input';
import { requireMarketplaceProductionAdmission } from './readiness-admission';
import { requirePublicationAdmin } from './publications';
import { MAX_PUBLICATION_PDF_BYTES } from './retained-storage';
import { pricingIdentity } from './pricing/schema';
import { fulfillmentOrderInclude, fulfillmentStatusInclude, fulfillmentStatusView } from './fulfillment-status';

export const productionQueueQuerySchema = z.object({
  cursor: pricingIdentity.optional(), limit: z.coerce.number().int().min(1).max(20).default(20),
}).strict();
const include = {
  order: { include: { items: fulfillmentOrderInclude.items, refunds: fulfillmentOrderInclude.refunds,
      disputeLosses: fulfillmentOrderInclude.disputeLosses, paymentEvents: fulfillmentOrderInclude.paymentEvents } }, settlement: true,
  items: { orderBy: { id: 'asc' as const }, include: {
    printArtifact: true, version: { include: { qualification: true, safetyState: true } },
    productionClaims: fulfillmentStatusInclude.include.items.include.productionClaims,
    orderItem: { include: { refundAllocations: { where: { refund: { resolution: { status: 'SUCCEEDED' } } } } } },
  } },
} satisfies Prisma.FulfillmentJobInclude;
type ProductionJob = Prisma.FulfillmentJobGetPayload<{ include: typeof include }>;
const held = () => new SubmissionError(409, 'This fulfillment requirement needs payment, content, or retained-file review.');

async function requireProduction(tx: Prisma.TransactionClient) {
  await requireMarketplaceProductionAdmission(tx);
}

/** This query and the manifest load must share a RepeatableRead transaction.
 * Listing withdrawal is not a hold. Unresolved refunds, signed events, losses,
 * and safety suspensions are holds, including digital lines on a mixed order.
 * These reads do not authorize a claim, production start, or artifact transfer. */
async function eligibleJobs(tx: Prisma.TransactionClient, cursor: string, limit: number, id: string | null = null) {
  return tx.$queryRaw<{ id: string }[]>`
    SELECT j."id" FROM "FulfillmentJob" j
    WHERE j."id" COLLATE "C" > ${cursor} AND (${id}::text IS NULL OR j."id" = ${id})
      AND "marketplace_finance_payment_clean"(j."orderId")
      AND NOT EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = j."orderId"
        AND NOT EXISTS (SELECT 1 FROM "RefundResolution" r WHERE r."refundId" = q."id"))
      AND NOT EXISTS (SELECT 1 FROM "DisputeLoss" l WHERE l."orderId" = j."orderId")
      AND NOT EXISTS (SELECT 1 FROM "PaymentEvent" e WHERE e."orderId" = j."orderId" AND e."source" = 'SIGNED_WEBHOOK'
        AND e."status" <> 'PROCESSED')
      AND NOT EXISTS (SELECT 1 FROM "OrderItem" i JOIN "PublicationSafetyState" s ON s."versionId" = i."versionId"
        WHERE i."orderId" = j."orderId" AND s."suspended")
      AND EXISTS (SELECT 1 FROM "FulfillmentItem" f WHERE f."jobId" = j."id" AND f."quantity" >
        (SELECT COALESCE(sum(a."canceledQuantity"),0) FROM "RefundAllocation" a
          JOIN "RefundResolution" r ON r."refundId" = a."refundId" AND r."status" = 'SUCCEEDED'
          WHERE a."orderItemId" = f."orderItemId"))
      AND NOT EXISTS (SELECT 1 FROM "FulfillmentItem" f WHERE f."jobId" = j."id"
        AND NOT EXISTS (SELECT 1 FROM "PublicationQualification" q WHERE q."versionId" = f."versionId"))
    ORDER BY j."id" COLLATE "C" LIMIT ${limit}`;
}

/** Whitelist only the exact sold print descriptor and necessary shipping data.
 * No storage URLs, sources, customer email, prices, costs, or provider payloads. */
function manifestView(row: ProductionJob) {
  const order = marketplaceOrderView(row.order);
  const shippingAddress = checkoutAddressSchema.parse(row.shippingSnapshot);
  const physical = row.order.items.filter(item => item.format === 'PHYSICAL');
  if (row.manifestVersion !== 1 || !physical.length || row.items.length !== physical.length ||
      row.orderId !== row.order.id || row.settlementId !== row.settlement.id || row.settlement.orderId !== row.orderId ||
      digest(shippingAddress) !== digest(order.shippingAddress) || shippingAddress.country !== 'GB') throw held();
  const items = row.items.map(item => {
    const sold = physical.find(line => line.id === item.orderItemId);
    if (!sold) throw held();
    const expected = marketplaceSettlementItem(row.order, sold).manifest;
    const file = item.printArtifact, qualified = item.version.qualification;
    if (item.jobId !== row.id || item.orderItem.id !== sold.id || item.versionId !== sold.versionId ||
        item.version.id !== sold.versionId || item.printArtifactId !== sold.printArtifactId || item.quantity !== sold.quantity ||
        digest(item.manifest) !== digest(expected) || !qualified || qualified.sourceDigest !== item.version.sourceDigest ||
        qualified.printProfile !== expected.printProfile || item.version.safetyState?.suspended ||
        file.id !== expected.artifact.id || file.versionId !== sold.versionId || file.kind !== 'PRINT' ||
        file.contentType !== 'application/pdf' || !file.storageKey.startsWith(`publications/${sold.versionId}/`) ||
        file.sha256 !== expected.artifact.sha256 || file.byteLength !== expected.artifact.byteLength ||
        file.pageCount !== expected.artifact.pageCount || file.widthPt !== expected.artifact.widthPt || file.heightPt !== expected.artifact.heightPt ||
        !Number.isSafeInteger(file.byteLength) || file.byteLength <= 0 || file.byteLength > MAX_PUBLICATION_PDF_BYTES) throw held();
    const canceledQuantity = item.orderItem.refundAllocations.reduce((total, allocation) => total + allocation.canceledQuantity, 0);
    if (!Number.isSafeInteger(canceledQuantity) || canceledQuantity < 0 || canceledQuantity > sold.quantity) throw held();
    return { fulfillmentItemId: item.id, ...expected, canceledQuantity, remainingQuantity: sold.quantity - canceledQuantity };
  });
  if (new Set(items.map(item => item.orderItemId)).size !== physical.length || !items.some(item => item.remainingQuantity > 0)) throw held();
  return { version: 1 as const, purpose: 'REQUIREMENTS_ONLY' as const, executionAuthorized: false as const,
    artifactDeliveryAvailable: true as const, jobId: row.id, orderId: row.orderId, createdAt: row.createdAt.toISOString(),
    paymentRevision: row.order.paymentRevision, shippingAddress, shippingService: order.shippingService, items,
    fulfillment: fulfillmentStatusView({ ...row.order, fulfillmentJob: row }) };
}

/** Caller authenticates the scoped integration credential before invoking this
 * service; administrator adapters below enforce fresh database authority. */
async function productionJob(tx: Prisma.TransactionClient, rawId: unknown) {
  await requireProduction(tx);
  const id = pricingIdentity.parse(rawId);
  const row = await tx.fulfillmentJob.findUnique({ where: { id }, include });
  if (!row) throw new SubmissionError(404, 'Fulfillment requirement not found.');
  if (!(await eligibleJobs(tx, '', 1, id)).length) throw held();
  return row;
}
export async function readProductionManifest(tx: Prisma.TransactionClient, rawId: unknown) {
  const manifest = manifestView(await productionJob(tx, rawId));
  await requireProduction(tx);
  return manifest;
}

/** Internal transfer authority only; storage identity never enters a manifest DTO.
 * A canceled physical line cannot borrow another line's remaining-job eligibility. */
export async function requireProductionArtifact(tx: Prisma.TransactionClient, jobId: unknown, rawItemId: unknown, operatorId?: string) {
  await requireProduction(tx);
  if (operatorId !== undefined) await requirePublicationAdmin(tx, operatorId);
  const itemId = pricingIdentity.parse(rawItemId);
  const row = await productionJob(tx, jobId);
  const manifest = manifestView(row);
  const requirement = manifest.items.find(item => item.fulfillmentItemId === itemId);
  if (!requirement) throw new SubmissionError(404, 'Fulfillment file not found.');
  if (requirement.remainingQuantity <= 0) throw held();
  const artifact = row.items.find(item => item.id === itemId)!.printArtifact;
  if (operatorId !== undefined) await requirePublicationAdmin(tx, operatorId);
  await requireProduction(tx);
  return { jobId: row.id, itemId, artifact, requirement };
}
export async function listProductionJobs(tx: Prisma.TransactionClient, raw: unknown = {}) {
  await requireProduction(tx);
  const query = productionQueueQuerySchema.parse(raw);
  const candidates = await eligibleJobs(tx, query.cursor ?? '', query.limit + 1);
  const selected = candidates.slice(0, query.limit);
  const rows = await tx.fulfillmentJob.findMany({ where: { id: { in: selected.map(row => row.id) } }, include });
  const items = selected.map(candidate => {
    const row = rows.find(row => row.id === candidate.id);
    if (!row) throw held();
    const manifest = manifestView(row);
    return { jobId: row.id, orderId: row.orderId, createdAt: manifest.createdAt,
      requiredCopies: manifest.items.reduce((sum, item) => sum + item.quantity, 0),
      remainingCopies: manifest.items.reduce((sum, item) => sum + item.remainingQuantity, 0), fulfillment: manifest.fulfillment };
  });
  await requireProduction(tx);
  return { version: 1 as const, purpose: 'REQUIREMENTS_ONLY' as const, executionAuthorized: false as const,
    items, nextCursor: candidates.length > query.limit ? selected.at(-1)!.id : null };
}
export async function adminProductionJobs(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  await requireProduction(tx);
  await requirePublicationAdmin(tx, operatorId);
  return listProductionJobs(tx, raw);
}
export async function adminProductionManifest(tx: Prisma.TransactionClient, operatorId: string, id: unknown) {
  await requireProduction(tx);
  await requirePublicationAdmin(tx, operatorId);
  return readProductionManifest(tx, id);
}

/** Admin review register includes held/canceled/terminal jobs. Requirements and
 * artifacts remain behind the separate fresh eligibility service. */
export async function adminProductionOverview(tx: Prisma.TransactionClient, operatorId: string, raw: unknown = {}) {
  await requireProduction(tx);
  await requirePublicationAdmin(tx, operatorId);
  const query = productionQueueQuerySchema.extend({ jobId: pricingIdentity.optional() }).parse(raw);
  if (query.jobId && query.cursor) throw new SubmissionError(400, 'Exact job review does not accept a cursor.');
  const candidates = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "FulfillmentJob"
    WHERE "id" COLLATE "C" > ${query.cursor ?? ''} AND (${query.jobId ?? null}::text IS NULL OR "id" = ${query.jobId ?? null})
    ORDER BY "id" COLLATE "C" LIMIT ${query.limit + 1}`;
  const selected = candidates.slice(0, query.limit);
  const rows = await tx.fulfillmentJob.findMany({ where: { id: { in: selected.map(row => row.id) } }, include });
  const reviewedOrders = await withFulfillmentReview(tx, rows.map(row => ({ ...row.order, fulfillmentJob: row })));
  const items = [];
  for (const candidate of selected) {
    const row = rows.find(job => job.id === candidate.id);
    if (!row) throw held();
    const accepted = marketplaceOrderView(reviewedOrders.find(order => order.id === row.orderId)!);
    items.push({ jobId: row.id, orderId: row.orderId, createdAt: row.createdAt.toISOString(),
      fulfillment: accepted.fulfillment,
      requirementsAvailable: Boolean((await eligibleJobs(tx, '', 1, row.id)).length),
      items: row.items.map(item => {
        const sold = accepted.items.find(line => line.id === item.orderItemId);
        if (!sold) throw held();
        return { itemId: item.id, orderItemId: item.orderItemId, versionId: item.versionId,
          title: sold.title, edition: sold.edition, claimId: item.productionClaims.length ? item.productionClaims[0].id : null };
      }) });
  }
  await requirePublicationAdmin(tx, operatorId);
  await requireProduction(tx);
  return { purpose: 'FULFILLMENT_EVIDENCE_ONLY' as const, executionAuthorized: false as const, items,
    nextCursor: candidates.length > query.limit ? selected.at(-1)!.id : null };
}
export type AdminProductionOverview = Awaited<ReturnType<typeof adminProductionOverview>>;
export type ProductionManifest = Awaited<ReturnType<typeof readProductionManifest>>;
