import { prisma } from '@/lib/prisma';
import { readCheckoutQuote } from '@/lib/marketplace/checkout-quotes';
import { marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';

export const dynamic = 'force-dynamic';
export async function GET(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await marketplaceActor();
    const { id } = await context.params;
    const quote = await prisma.$transaction(tx => readCheckoutQuote(tx, actor.id, id));
    return marketplaceJson({ quote });
  } catch (error) { return marketplaceError(error); }
}
