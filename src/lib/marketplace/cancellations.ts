import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { pricingIdentity } from './pricing/schema';
import { requirePublicationAdmin } from './publications';
import { marketplaceOrderView } from './order-readers';
import { refundRequestSchema } from './refund-allocation';
import { lockOrderFinances, refundInclude, reserveMarketplaceRefund } from './refunds';

export const cancellationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('UNPAID_CLOSED'), requestKey: pricingIdentity.min(16).max(128),
    reason: refundRequestSchema.shape.reason }).strict(),
  z.object({ kind: z.literal('PAID_REFUND_REQUESTED'), ...refundRequestSchema.shape }).strict().superRefine((value, ctx) => {
    if (!refundRequestSchema.safeParse({ requestKey: value.requestKey, reason: value.reason, lines: value.lines, shippingPence: value.shippingPence }).success ||
        !value.lines.some(line => line.canceledQuantity > 0) || !value.lines.some(line => line.grossPence > 0) && !value.shippingPence) {
      ctx.addIssue({ code: 'custom', message: 'Paid cancellation requires unique explicit canceled units and a positive original-term refund allocation.' });
    }
  }),
]);
const conflict = (message: string) => new SubmissionError(409, message);
const include = { refund: { include: refundInclude } } satisfies Prisma.MarketplaceCancellationInclude;

/** No provider I/O. Order/content/author locks serialize intent with payment
 * start and finance reservations. Replay checks current administrator authority
 * before returning retained terms, independently of subsequent holds/outcomes. */
export async function requestMarketplaceCancellation(tx: Prisma.TransactionClient, operatorId: string, orderId: string, raw: unknown) {
  const parsed = cancellationSchema.parse(raw);
  const input = parsed.kind === 'PAID_REFUND_REQUESTED' ? { ...parsed,
    lines: [...parsed.lines].sort((a, b) => a.orderItemId < b.orderItemId ? -1 : a.orderItemId > b.orderItemId ? 1 : 0) } : parsed;
  const payloadDigest = digest({ origin: 'MARKETPLACE_CANCELLATION', orderId, ...input });
  await lockOrderFinances(tx, orderId); await requirePublicationAdmin(tx, operatorId);
  const prior = await tx.marketplaceCancellation.findUnique({ where: { orderId_requestKey: { orderId, requestKey: input.requestKey } }, include });
  if (prior) {
    if (prior.payloadDigest !== payloadDigest) throw conflict('Cancellation request key already identifies different terms. Recover the original request.');
    return { cancellation: prior, created: false };
  }
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { items: true, marketplaceSettlement: true } });
  if (!order || order.origin !== 'MARKETPLACE') throw new SubmissionError(404, 'Marketplace order not found');
  marketplaceOrderView(order);
  if (input.kind === 'UNPAID_CLOSED') {
    if (await tx.checkoutCancellationRequest.findUnique({ where: { orderId }, select: { id: true } })) {
      throw conflict('Recover the retained checkout cancellation recovery request; bounded unpaid closure is fenced.');
    }
    const [eligibility] = await tx.$queryRaw<{ safe: boolean }[]>`SELECT "marketplace_unpaid_cancellation_safe"(${orderId}) AS safe`;
    if (!eligibility.safe) throw conflict('Unpaid cancellation is available only before provider issuance starts. Recover started or ambiguous checkout requests separately.');
    await tx.$executeRaw`SET CONSTRAINTS "MarketplaceCancellation_complete" DEFERRED`;
    const cancellation = await tx.marketplaceCancellation.create({ data: { orderId, operatorId, requestKey: input.requestKey,
      payloadDigest, reason: input.reason, kind: input.kind, priorStatus: order.status }, include });
    await tx.order.update({ where: { id: orderId }, data: { status: 'CANCELLED', paymentRevision: { increment: 1 } } });
    await tx.$executeRaw`SET CONSTRAINTS "MarketplaceCancellation_complete" IMMEDIATE`;
    return { cancellation, created: true };
  }
  if (!order.marketplaceSettlement || !['PAID', 'IN_PRODUCTION', 'SHIPPED', 'DELIVERED'].includes(order.status)) {
    throw conflict('Paid cancellation requires an original settled marketplace order.');
  }
  // Never relabel a separate refund or create a second reservation for an
  // ambiguous request. Cancellation and its own refund commit atomically.
  if (await tx.refund.findUnique({ where: { orderId_requestKey: { orderId, requestKey: input.requestKey } }, select: { id: true } })) {
    throw conflict('This key already identifies a separate refund. Recover that original refund rather than relabeling it.');
  }
  const { kind: _kind, ...refundRequest } = input;
  void _kind;
  const result = await reserveMarketplaceRefund(tx, operatorId, orderId, refundRequest);
  const cancellation = await tx.marketplaceCancellation.create({ data: { orderId, operatorId, requestKey: input.requestKey,
    payloadDigest, reason: input.reason, kind: input.kind, priorStatus: order.status, refundId: result.refund.id }, include });
  // The unpaid branch alone changes header status. Pending refund holds and
  // verified canceled units use the existing original-term adjustment service.
  return { cancellation, created: true };
}
