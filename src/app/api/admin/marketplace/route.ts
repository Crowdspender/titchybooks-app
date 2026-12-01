import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { publishRightsPolicy, reviewListing, saveCategory, setPublicationSuspension } from '@/lib/marketplace/listings';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson, requireListings } from '@/lib/marketplace/http';
import { registerPublicationVersion, requirePublicationAdmin } from '@/lib/marketplace/publications';
import { qualifyPublication } from '@/lib/marketplace/publication-qualification';
export const dynamic = 'force-dynamic';
const id = z.string().min(1).max(100);
const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('RIGHTS_POLICY'), data: z.unknown() }).strict(),
  z.object({ action: z.literal('CATEGORY'), data: z.unknown() }).strict(),
  z.object({ action: z.literal('REVIEW'), listingId: id, data: z.unknown() }).strict(),
  z.object({ action: z.literal('SUSPENSION'), versionId: id, data: z.unknown() }).strict(),
  z.object({ action: z.literal('IMPORT'), submissionId: id }).strict(),
  z.object({ action: z.literal('QUALIFY'), versionId: id, data: z.object({ printProfile: z.string(), evidenceReference: z.string() }).strict() }).strict(),
]);
export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const body = schema.parse(await marketplaceBody(request));
    if (body.action === 'QUALIFY') {
      const result = await qualifyPublication(actor.id, body.versionId, body.data);
      return marketplaceJson({ versionId: result.versionId, qualifiedAt: result.createdAt });
    }
    const result = await prisma.$transaction(async tx => {
      switch (body.action) {
        case 'RIGHTS_POLICY': return publishRightsPolicy(tx, actor.id, body.data);
        case 'CATEGORY': return saveCategory(tx, actor.id, body.data);
        case 'SUSPENSION': return setPublicationSuspension(tx, actor.id, body.versionId, body.data);
        case 'REVIEW': {
          const decision = z.object({ decision: z.string() }).parse(body.data).decision;
          if (decision === 'APPROVE') await requireListings(tx);
          return reviewListing(tx, actor.id, body.listingId, body.data);
        }
        case 'IMPORT': {
          const version = await registerPublicationVersion(tx, body.submissionId, { kind: 'IMPORTED_UNKNOWN', requesterId: actor.id });
          await requirePublicationAdmin(tx, actor.id);
          return { versionId: version.id, edition: version.edition, approvalKind: version.approvalKind };
        }
      }
    });
    return marketplaceJson({ result });
  } catch (error) { return marketplaceError(error); }
}
