import { prisma } from '@/lib/prisma';
import { createCheckoutQuote } from '@/lib/marketplace/checkout-quotes';
import { boundedRequestBytes, marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';

export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor();
    const input: unknown = JSON.parse((await boundedRequestBytes(request, 512 * 1024)).toString('utf8'));
    const quote = await prisma.$transaction(tx => createCheckoutQuote(tx, actor.id, input));
    return marketplaceJson({ quote }, 201);
  } catch (error) { return marketplaceError(error); }
}
