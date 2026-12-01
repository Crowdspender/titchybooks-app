import { prisma } from '@/lib/prisma';
import { createListing } from '@/lib/marketplace/listings';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson, requireListings } from '@/lib/marketplace/http';
export const dynamic = 'force-dynamic';
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor();
    const body = await marketplaceBody(request);
    const listing = await prisma.$transaction(async tx => { await requireListings(tx); return createListing(tx, actor.id, body); });
    return marketplaceJson({ listing }, 201);
  } catch (error) { return marketplaceError(error); }
}
