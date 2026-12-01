import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { editListing, submitListing, withdrawListing } from '@/lib/marketplace/listings';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson, requireListings } from '@/lib/marketplace/http';
export const dynamic = 'force-dynamic';
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('EDIT'), data: z.unknown() }).strict(),
  z.object({ action: z.literal('SUBMIT'), data: z.unknown() }).strict(),
  z.object({ action: z.literal('WITHDRAW'), expectedRevision: z.number().int().positive() }).strict(),
]);
export async function PATCH(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await marketplaceActor();
    const { id } = await context.params;
    const body = schema.parse(await marketplaceBody(request));
    const listing = await prisma.$transaction(async tx => {
      if (body.action === 'WITHDRAW') return withdrawListing(tx, actor.id, id, body.expectedRevision);
      await requireListings(tx);
      return body.action === 'EDIT' ? editListing(tx, actor.id, id, body.data) : submitListing(tx, actor.id, id, body.data);
    });
    return marketplaceJson({ listing });
  } catch (error) { return marketplaceError(error); }
}
