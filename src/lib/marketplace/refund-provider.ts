import { z } from 'zod';
import { getStripeClient } from '@/lib/stripe';
import { providerId, providerPages } from '@/lib/orders/payment-provider';
import { digest } from '@/lib/pricing/offer';

export const marketplaceRefundProviderRequest = z.object({
  amount: z.number().int().min(1).max(99999999), currency: z.literal('gbp'), payment_intent: z.string().startsWith('pi_'),
  metadata: z.object({ origin: z.literal('MARKETPLACE'), orderId: z.string().min(1), refundId: z.string().min(1) }).strict(),
}).strict();
export type MarketplaceRefundProviderRequest = z.infer<typeof marketplaceRefundProviderRequest>;
export const refundReceiptSchema = z.object({ id: z.string().startsWith('re_'), amount: z.number().int().positive(),
  currency: z.literal('gbp'), payment_intent: z.string().startsWith('pi_'),
  metadata: marketplaceRefundProviderRequest.shape.metadata, status: z.string().nullable() }).strict();
export type RefundProviderReceipt = z.infer<typeof refundReceiptSchema>;
export class RefundProviderIdentityReview extends Error {
  constructor() { super('Refund provider identity needs review. Keep the original reservation.'); }
}
function receipt(raw: { id: string; amount: number; currency: string; payment_intent: unknown; metadata: unknown; status?: string | null }, request: MarketplaceRefundProviderRequest) {
  const parsed = refundReceiptSchema.safeParse({ id: raw.id, amount: raw.amount, currency: raw.currency,
    payment_intent: providerId(raw.payment_intent as string | { id: string } | null), metadata: raw.metadata, status: raw.status ?? null });
  if (!parsed.success || parsed.data.amount !== request.amount || parsed.data.payment_intent !== request.payment_intent ||
      digest(parsed.data.metadata) !== digest(request.metadata)) throw new RefundProviderIdentityReview();
  return parsed.data;
}
/** Observed identity only. Canonical capture/refund reads must precede postings. */
export async function createMarketplaceProviderRefund(request: MarketplaceRefundProviderRequest, idempotencyKey: string) {
  return receipt(await getStripeClient().refunds.create(request, { idempotencyKey }), request);
}
/** Complete direct pagination, never an eventually consistent search index. */
export async function discoverMarketplaceProviderRefund(request: MarketplaceRefundProviderRequest): Promise<RefundProviderReceipt | null> {
  const rows = await providerPages(cursor => getStripeClient().refunds.list({ payment_intent: request.payment_intent, limit: 100, starting_after: cursor }));
  const matches = rows.filter(row => row.metadata?.refundId === request.metadata.refundId);
  if (matches.length > 1) throw new RefundProviderIdentityReview();
  return matches.length ? receipt(matches[0], request) : null;
}
