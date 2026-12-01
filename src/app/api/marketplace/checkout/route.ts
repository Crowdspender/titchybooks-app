import { acceptMarketplaceQuote } from '@/lib/marketplace/accepted-order';
import { marketplaceAcceptanceSchema, acceptanceResultSchema } from '@/lib/marketplace/checkout-contract';
import { CheckoutQuoteReviewRequired } from '@/lib/marketplace/checkout-quotes';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { OrderRequestConflict } from '@/lib/orders/accepted-quote';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Acceptance only, never payment issuance. The service resolves exact replay
 * before its new-sales gates; no outer gate may strand an accepted request. */
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor();
    const input = marketplaceAcceptanceSchema.parse(await marketplaceBody(request));
    const result = await acceptMarketplaceQuote(actor.id, input);
    const body = acceptanceResultSchema.parse({ order: { id: result.order.id }, created: result.created });
    return marketplaceJson(body, result.created ? 201 : 200);
  } catch (error) {
    if (error instanceof OrderRequestConflict || error instanceof CheckoutQuoteReviewRequired) {
      return marketplaceJson({ error: error.message, code: error.code }, 409);
    }
    return marketplaceError(error);
  }
}
