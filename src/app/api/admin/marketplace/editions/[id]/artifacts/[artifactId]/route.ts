import { prisma } from '@/lib/prisma';
import { marketplaceActor, marketplaceError, MARKETPLACE_PRIVATE_HEADERS } from '@/lib/marketplace/http';
import { verifyRetainedPublicationObject } from '@/lib/marketplace/retained-storage';
import { SubmissionError } from '@/lib/editor/submission-store';
import { MarketplaceAdminRequired } from '@/lib/marketplace/control';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string; artifactId: string }> };
async function serve(head: boolean, context: Context) {
  try {
    const actor = await marketplaceActor(true); const { id, artifactId } = await context.params;
    const artifact = await prisma.publicationArtifact.findFirst({ where: { id: artifactId, versionId: id,
      kind: { in: ['PRINT', 'READING'] }, version: { qualification: { isNot: null } } } });
    if (!artifact) throw new SubmissionError(404, 'Qualified artifact not found');
    const bytes = head ? null : await verifyRetainedPublicationObject(artifact);
    if ((await prisma.user.findUnique({ where: { id: actor.id }, select: { role: true } }))?.role !== 'ADMIN') throw new MarketplaceAdminRequired();
    return new Response(bytes ? new Uint8Array(bytes) : null, { headers: { ...MARKETPLACE_PRIVATE_HEADERS,
      'Content-Type': 'application/pdf', 'Content-Length': String(artifact.byteLength),
      'Content-Disposition': `attachment; filename="edition-${artifact.kind.toLowerCase()}.pdf"` } });
  } catch (error) { const response = marketplaceError(error); return head ? new Response(null, { status: response.status, headers: response.headers }) : response; }
}
export async function GET(_request: Request, context: Context) { return serve(false, context); }
export async function HEAD(_request: Request, context: Context) { return serve(true, context); }
