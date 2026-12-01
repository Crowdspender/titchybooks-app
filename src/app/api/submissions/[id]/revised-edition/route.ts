import { prisma } from '@/lib/prisma';
import { duplicateAsDraft, SubmissionError } from '@/lib/editor/submission-store';
import { consumeRateLimit } from '@/lib/rate-limit';
import { marketplaceActor, marketplaceError, marketplaceJson, requireListings } from '@/lib/marketplace/http';
export const dynamic = 'force-dynamic';
export async function POST(_request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await marketplaceActor();
    const { id } = await context.params;
    const rate = await consumeRateLimit(`submission:user:${actor.id}`, { limit: 20, windowMs: 60 * 60_000 });
    if (!rate.allowed) throw new SubmissionError(429, 'Too many submissions. Please try again later.');
    const submissionId = await prisma.$transaction(async tx => {
      await requireListings(tx);
      return duplicateAsDraft(id, actor, { revisedEdition: true, tx });
    });
    return marketplaceJson({ submission: { id: submissionId } }, 201);
  } catch (error) { return marketplaceError(error); }
}
