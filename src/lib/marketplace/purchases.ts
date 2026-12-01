import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { digest } from '@/lib/pricing/offer';
import { projectPayment } from '@/lib/orders/payment-state';
import { PdfTransferError } from '@/lib/pdf/transport';
import { marketplaceOrderView } from './order-readers';
import { personalLicenseSchema } from './license';
import { marketplacePaymentProofSchema } from './settlement';
import { MAX_PUBLICATION_PDF_BYTES } from './retained-storage';
import { validMarketplaceAttemptTerms } from './payment-terms';

export const purchasedEditionInclude = {
  settlement: { include: { order: { include: { items: true, paymentAttempts: true, refunds: { include: { allocations: true, resolution: true } },
    disputeLosses: { include: { allocations: true } },
    paymentEvents: { where: { source: 'ADMIN_REVIEW', status: 'PROCESSED' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1 },
  } } } },
  version: { include: { safetyState: true, qualification: true } },
  printArtifact: true, readingArtifact: true,
} satisfies Prisma.DownloadEntitlementInclude;
export type PurchasedEdition = Prisma.DownloadEntitlementGetPayload<{ include: typeof purchasedEditionInclude }>;
type PurchaseClient = Pick<Prisma.TransactionClient, 'downloadEntitlement'>;
export type PurchaseAccess = 'AVAILABLE' | 'CONTENT_HOLD' | 'PAYMENT_HOLD' | 'REVOKED';
const summarySchema = z.object({ proofs: z.array(marketplacePaymentProofSchema), reviewReasons: z.array(z.string()), fingerprint: z.string() });

/** Current persisted canonical facts, not provider I/O or a sales gate. Terminal
 * refunds need exact local allocations; review never blesses an unknown loss. */
function cleanPayment(row: PurchasedEdition) {
  const { order } = row.settlement;
  if (!order.disputeLosses || order.disputeLosses.length || order.paymentHold || !order.paidAt || !['PAID', 'IN_PRODUCTION', 'SHIPPED', 'DELIVERED'].includes(order.status) ||
      row.settlement.currency !== 'GBP' || row.settlement.amountPence !== order.expectedMinorAmount) return false;
  if (row.settlement.source === 'MANUAL') {
    if (order.paymentState !== 'MANUAL_PAID' || order.stripeSessionId || order.paymentAttempts.length ||
        digest(order.manualSettlement) !== digest(row.settlement.evidence)) return false;
    // Reconciliation may record clean empty provider facts for a manual payment.
    if (order.paymentSummary === null) return true;
  } else if (row.settlement.source !== 'STRIPE' || order.manualSettlement !== null) return false;
  const saved = summarySchema.safeParse(order.paymentSummary);
  if (!saved.success) return false;
  const review = order.paymentEvents?.[0]?.data as Record<string, unknown> | undefined;
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: order.currency,
    fulfillment: order.status, hasManualSettlement: row.settlement.source === 'MANUAL', reviewReasons: saved.data.reviewReasons,
    reviewedFingerprint: typeof review?.fingerprint === 'string' ? review.fingerprint : null }, saved.data.proofs);
  if (projection.hold || projection.summary.reviewReasons.length || projection.state !== order.paymentState ||
      projection.summary.fingerprint !== saved.data.fingerprint || order.paymentAttempts.length !== saved.data.proofs.length) return false;
  for (const proof of saved.data.proofs) {
    const attempt = order.paymentAttempts.find(value => value.id === proof.attemptId);
    const parsed = marketplacePaymentProofSchema.safeParse(attempt?.providerSnapshot);
    if (!attempt || !parsed.success || !validMarketplaceAttemptTerms(order, attempt) ||
        attempt.sessionId !== proof.sessionId || attempt.paymentIntentId !== proof.paymentIntentId ||
        attempt.providerAccountId !== proof.accountId || attempt.livemode !== proof.livemode || attempt.status !== proof.status ||
        digest(parsed.data) !== digest(proof)) return false;
  }
  if (row.settlement.source === 'STRIPE') {
    const original = z.object({ proof: marketplacePaymentProofSchema }).safeParse(row.settlement.evidence);
    const captures = saved.data.proofs.filter(proof => proof.status === 'SUCCEEDED');
    if (!original.success || captures.length !== 1) return false;
    const capture = captures[0];
    const paymentIdentity = (proof: typeof capture) => ({ ...proof, refunds: [], disputes: [] });
    if (digest(paymentIdentity(capture)) !== digest(paymentIdentity(original.data.proof))) return false;
    const seen = new Set<string>();
    for (const proof of saved.data.proofs) {
      if (proof.disputes.some(fact => !['won', 'warning_closed'].includes(fact.status))) return false;
      for (const fact of proof.refunds) {
        if (seen.has(fact.id) || proof.attemptId !== capture.attemptId || !['succeeded', 'failed', 'canceled'].includes(fact.status)) return false;
        seen.add(fact.id);
        const refund = order.refunds.find(value => value.resolution?.providerRefundId === fact.id);
        const evidence = z.object({ proof: marketplacePaymentProofSchema, refund: marketplacePaymentProofSchema.shape.refunds.element })
          .safeParse(refund?.resolution?.evidence);
        if (!refund || refund.source !== 'STRIPE' || !evidence.success || refund.amountPence !== fact.amountMinor ||
            refund.resolution?.status !== (fact.status === 'succeeded' ? 'SUCCEEDED' : 'FAILED') ||
            digest(evidence.data.refund) !== digest(fact) || digest(paymentIdentity(evidence.data.proof)) !== digest(paymentIdentity(capture))) return false;
      }
    }
    // A vanished/changed terminal fact cannot inherit an earlier administrator review.
    if (order.refunds.some(refund => refund.resolution &&
        (refund.source !== 'STRIPE' || !refund.resolution.providerRefundId || !seen.has(refund.resolution.providerRefundId)))) return false;
  }
  return true;
}

/** Only sold immutable terms are projected. Never load the latest listing/source. */
export function purchasedEditionView(row: PurchasedEdition, buyerId: string) {
  const { order } = row.settlement;
  if (row.buyerId !== buyerId || order.userId !== buyerId) throw new PdfTransferError(404, 'This purchase could not be found.');
  const accepted = marketplaceOrderView(order);
  const item = accepted.items.find(value => value.id === row.orderItemId && value.format === 'DIGITAL');
  const sold = order.items.find(value => value.id === row.orderItemId);
  const license = personalLicenseSchema.parse(row.licenseSnapshot);
  if (!item || !sold || row.versionId !== sold.versionId || row.printArtifactId !== sold.printArtifactId ||
      row.readingArtifactId !== sold.readingArtifactId || row.version.id !== row.versionId ||
      digest(license) !== digest(accepted.license)) throw new PdfTransferError(409, 'The purchased edition needs support review.');
  const refunds = order.refunds;
  const revoked = refunds?.some(refund => refund.resolution?.status === 'SUCCEEDED' &&
    refund.allocations.some(allocation => allocation.orderItemId === row.orderItemId && allocation.canceledQuantity > 0)) ||
    order.disputeLosses?.some(loss => loss.allocations.some(line => line.orderItemId === row.orderItemId && line.canceledQuantity > 0));
  const unresolved = !refunds || refunds.some(refund => !refund.resolution);
  const access: PurchaseAccess = revoked ? 'REVOKED' : row.version.safetyState?.suspended ? 'CONTENT_HOLD'
    : !unresolved && cleanPayment(row) ? 'AVAILABLE' : 'PAYMENT_HOLD';
  return { id: row.id, orderId: order.id, versionId: row.versionId, title: item.title, author: item.author,
    edition: item.edition, purchasedAt: row.createdAt.toISOString(), license, access,
    includedFiles: ['print', ...(row.readingArtifactId ? ['reading'] : [])] as ('print' | 'reading')[] };
}
export type PurchasedEditionView = ReturnType<typeof purchasedEditionView>;

export async function findPurchasedEdition(buyerId: string, id: string, client: PurchaseClient = prisma) {
  return client.downloadEntitlement.findFirst({ where: { id, buyerId }, include: purchasedEditionInclude });
}
export function requirePurchasedArtifact(row: PurchasedEdition, buyerId: string, kind: 'print' | 'reading') {
  const view = purchasedEditionView(row, buyerId);
  if (view.access !== 'AVAILABLE') throw new PdfTransferError(409, view.access === 'REVOKED'
    ? 'This digital license was canceled. Previously downloaded bytes cannot be recalled.' : view.access === 'CONTENT_HOLD'
    ? 'This edition is temporarily unavailable for content review. Please contact support.'
    : 'Downloads are on payment review hold. Please contact support.');
  const artifact = kind === 'print' ? row.printArtifact : row.readingArtifact;
  if (!artifact) throw new PdfTransferError(409, 'A reading PDF was not included with this purchase. The print/fold PDF remains available.');
  const product = z.object({ artifacts: z.array(z.object({ id: z.string(), kind: z.string(), sha256: z.string(), byteLength: z.number() })) })
    .parse(row.settlement.order.items.find(item => item.id === row.orderItemId)!.productSnapshot);
  const descriptor = product.artifacts.find(file => file.id === artifact.id);
  if (!row.version.qualification || row.version.qualification.sourceDigest !== row.version.sourceDigest ||
      artifact.versionId !== row.versionId || artifact.kind !== kind.toUpperCase() || artifact.contentType !== 'application/pdf' ||
      !artifact.storageKey.startsWith(`publications/${row.versionId}/`) || !descriptor || descriptor.kind !== artifact.kind ||
      descriptor.sha256 !== artifact.sha256 || descriptor.byteLength !== artifact.byteLength ||
      !Number.isSafeInteger(artifact.byteLength) || artifact.byteLength <= 0 || artifact.byteLength > MAX_PUBLICATION_PDF_BYTES ||
      !/^[a-f0-9]{64}$/.test(artifact.sha256)) throw new PdfTransferError(409, 'The exact purchased file needs support review.');
  return { view, artifact };
}

export async function listPurchasedEditions(buyerId: string, page = 1, client: PurchaseClient = prisma) {
  const boundedPage = Number.isSafeInteger(page) && page >= 1 && page <= 10000 ? page : 1;
  const rows = await client.downloadEntitlement.findMany({ where: { buyerId }, include: purchasedEditionInclude,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 21, skip: (boundedPage - 1) * 20 });
  return { items: rows.slice(0, 20).map(row => purchasedEditionView(row, buyerId)), page: boundedPage, hasNext: rows.length > 20 };
}
