import { prisma } from '@/lib/prisma';
import { marketplaceActor, marketplaceError, MARKETPLACE_PRIVATE_HEADERS } from '@/lib/marketplace/http';
import { verifyRetainedPublicationObject } from '@/lib/marketplace/retained-storage';
import { SubmissionError } from '@/lib/editor/submission-store';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ id: string }> };
async function authorizedMedia(userId: string, id: string) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
  if (!user) throw new SubmissionError(401, 'Sign in to continue');
  const media = await prisma.publicationPublicMedia.findFirst({ where: { id, ...(user.role === 'ADMIN' ? {} : { version: { authorId: userId } }) } });
  if (!media) throw new SubmissionError(404, 'Image not found');
  return media;
}
async function serve(head: boolean, context: Context) {
  try {
    const user = await marketplaceActor(); const { id } = await context.params;
    const media = await authorizedMedia(user.id, id);
    const bytes = head ? null : await verifyRetainedPublicationObject(media);
    await authorizedMedia(user.id, id);
    return new Response(bytes ? new Uint8Array(bytes) : null, { headers: { ...MARKETPLACE_PRIVATE_HEADERS, 'Content-Type': media.contentType,
      'Content-Length': String(media.byteLength), 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  } catch (error) { const response = marketplaceError(error); return head ? new Response(null, { status: response.status, headers: response.headers }) : response; }
}
export async function GET(_request: Request, context: Context) { return serve(false, context); }
export async function HEAD(_request: Request, context: Context) { return serve(true, context); }
