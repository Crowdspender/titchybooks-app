import { marketplaceActor, boundedRequestBytes, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { createPublicMedia, MAX_PUBLIC_MEDIA_UPLOAD_BYTES } from '@/lib/marketplace/public-media';
import { SubmissionError } from '@/lib/editor/submission-store';
export const dynamic = 'force-dynamic';
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  try {
    const actor = await marketplaceActor(true);
    const { id } = await context.params;
    const contentType = request.headers.get('content-type') ?? '';
    if (!contentType.startsWith('multipart/form-data;')) throw new SubmissionError(400, 'A multipart image upload is required');
    const bytes = await boundedRequestBytes(request, MAX_PUBLIC_MEDIA_UPLOAD_BYTES + 64 * 1024);
    let form: FormData;
    try { form = await new Response(new Uint8Array(bytes), { headers: { 'Content-Type': contentType } }).formData(); }
    catch { throw new SubmissionError(400, 'Invalid image upload'); }
    const keys = [...form.keys()];
    if (keys.length !== 3 || !['file', 'kind', 'evidenceReference'].every(key => form.getAll(key).length === 1)) {
      throw new SubmissionError(400, 'Invalid image upload fields');
    }
    const file = form.get('file');
    if (!(file instanceof File) || !file.size || file.size > MAX_PUBLIC_MEDIA_UPLOAD_BYTES) throw new SubmissionError(413, 'Choose an image no larger than 8 MiB');
    const media = await createPublicMedia(actor.id, id, { kind: form.get('kind'),
      evidenceReference: form.get('evidenceReference') }, Buffer.from(await file.arrayBuffer()));
    return marketplaceJson({ media: { id: media.id, kind: media.kind, width: media.width, height: media.height } }, 201);
  } catch (error) { return marketplaceError(error); }
}
