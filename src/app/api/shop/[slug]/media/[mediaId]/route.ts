import { prisma } from '@/lib/prisma';
import { catalogMedia } from '@/lib/marketplace/catalog';
import { MARKETPLACE_PRIVATE_HEADERS, marketplaceError } from '@/lib/marketplace/http';
import { verifyRetainedPublicationObject } from '@/lib/marketplace/retained-storage';
import { SubmissionError } from '@/lib/editor/submission-store';
export const dynamic = 'force-dynamic';
type Context = { params: Promise<{ slug: string; mediaId: string }> };
async function serve(head: boolean, context: Context) {
  try {
    const { slug, mediaId } = await context.params;
    const initial = await prisma.$transaction(tx => catalogMedia(tx, slug, mediaId));
    const bytes = head ? null : await verifyRetainedPublicationObject(initial.media);
    const current = await prisma.$transaction(tx => catalogMedia(tx, slug, mediaId));
    if (current.listing.revision !== initial.listing.revision) throw new SubmissionError(404, 'Image not found');
    return new Response(bytes ? new Uint8Array(bytes) : null, { headers: { ...MARKETPLACE_PRIVATE_HEADERS,
      'Content-Type': initial.media.contentType, 'Content-Length': String(initial.media.byteLength),
      'Content-Disposition': 'inline; filename="book-preview.webp"', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
  } catch (error) {
    const response = marketplaceError(error);
    return head ? new Response(null, { status: response.status, headers: response.headers }) : response;
  }
}
export async function GET(_request: Request, context: Context) { return serve(false, context); }
export async function HEAD(_request: Request, context: Context) { return serve(true, context); }
