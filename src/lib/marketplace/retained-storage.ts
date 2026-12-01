import { createHash } from 'node:crypto';
import { downloadFromS3, headS3Object, putS3ObjectOnce } from '@/lib/s3';
import { expectedGeometry, inspectPdf, type ArtifactDescriptor, type ArtifactKind } from '@/lib/pdf/artifacts';

export const MAX_PUBLICATION_PDF_BYTES = 64 * 1024 * 1024;
export const MAX_PUBLICATION_SOURCE_BYTES = 20 * 1024 * 1024;
export class PublicationStorageError extends Error {
  readonly code = 'PUBLICATION_STORAGE_UNVERIFIED';
  readonly status = 409;
  constructor() { super('The exact publication files could not be verified. No listing was enabled.'); }
}
export interface RetainedObject {
  storageKey: string;
  storageVersionId: string | null;
  sha256: string;
  byteLength: number;
  contentType: string;
}
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

/** HEAD binds a bounded GET to a version or ETag. Missing identity is not proof
 * of stable storage, even if an unqualified legacy helper can read the key. */
export async function readPublicationObject(key: string, maxBytes: number, versionId?: string) {
  const head = await headS3Object(key, versionId ? { versionId } : {});
  if (!head || !Number.isSafeInteger(head.size) || head.size <= 0 || head.size > maxBytes) throw new PublicationStorageError();
  const pinned = versionId ?? (head.versionId && head.versionId !== 'null' ? head.versionId : undefined);
  if (!pinned && !head.etag) throw new PublicationStorageError();
  const bytes = await downloadFromS3(key, { maxBytes, ...(pinned ? { versionId: pinned } : { ifMatch: head.etag! }) });
  if (bytes.length !== head.size) throw new PublicationStorageError();
  return { bytes, versionId: pinned ?? null, contentType: head.contentType };
}

/** Write-once, content-addressed retention under the edition namespace. A retry
 * verifies a conflict's bytes; it never changes the object or its identity. */
export async function retainPublicationBytes(versionId: string, slot: string, bytes: Buffer, contentType: string): Promise<RetainedObject> {
  if (!/^[a-zA-Z0-9_-]{1,100}$/.test(versionId) || !/^[a-zA-Z0-9_-]{1,100}$/.test(slot) ||
      !bytes.length || bytes.length > MAX_PUBLICATION_PDF_BYTES) throw new PublicationStorageError();
  const sha256 = hash(bytes);
  const key = `publications/${versionId}/${slot}/${sha256}`;
  let storageVersionId: string | null = null;
  try {
    storageVersionId = (await putS3ObjectOnce(key, bytes, contentType)).versionId;
  } catch (error) {
    const code = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    // A 409 may indicate an unresolved in-flight write: only an established
    // precondition failure is eligible for exact-byte replay verification.
    if (code !== 412) throw error;
  }
  const stored = await readPublicationObject(key, bytes.length, storageVersionId ?? undefined);
  if (stored.bytes.length !== bytes.length || hash(stored.bytes) !== sha256 || stored.contentType !== contentType) {
    throw new PublicationStorageError();
  }
  return { storageKey: key, storageVersionId: stored.versionId, sha256, byteLength: bytes.length, contentType };
}

export async function verifyRetainedPublicationObject(object: RetainedObject) {
  if (!Number.isSafeInteger(object.byteLength) || object.byteLength <= 0 || object.byteLength > MAX_PUBLICATION_PDF_BYTES) {
    throw new PublicationStorageError();
  }
  const stored = await readPublicationObject(object.storageKey, object.byteLength, object.storageVersionId ?? undefined);
  if (stored.bytes.length !== object.byteLength || hash(stored.bytes) !== object.sha256 || stored.contentType !== object.contentType) {
    throw new PublicationStorageError();
  }
  return stored.bytes;
}

export async function qualifyPublicationPdf(input: {
  versionId: string; kind: ArtifactKind; sourceKey: string;
  descriptor: ArtifactDescriptor | null; renderer: 'raster' | 'vector' | null;
}) {
  const { bytes } = await readPublicationObject(input.sourceKey, MAX_PUBLICATION_PDF_BYTES);
  if (input.descriptor && (input.descriptor.s3Key !== input.sourceKey || input.descriptor.bytes !== bytes.length ||
      input.descriptor.sha256 !== hash(bytes) || input.descriptor.contentType !== 'application/pdf')) throw new PublicationStorageError();
  const inspection = await inspectPdf(bytes);
  const geometry = expectedGeometry(input.kind);
  if (inspection.pageCount !== geometry.pageCount || inspection.pageWidthsPt.some((width, index) =>
    Math.abs(width - geometry.widthPt) > 1 || Math.abs(inspection.pageHeightsPt[index] - geometry.heightPt) > 1)) {
    throw new PublicationStorageError();
  }
  if (input.descriptor && (input.descriptor.pageCount !== inspection.pageCount ||
      Math.abs(input.descriptor.widthPt - inspection.pageWidthsPt[0]) > 1 ||
      Math.abs(input.descriptor.heightPt - inspection.pageHeightsPt[0]) > 1)) throw new PublicationStorageError();
  // Only the known raster renderer promises one image per page. Vector/unknown
  // provenance must not be mislabeled as empty solely because it uses vectors.
  if (input.renderer === 'raster' && inspection.imageXObjects < geometry.pageCount) throw new PublicationStorageError();
  const retained = await retainPublicationBytes(input.versionId, input.kind, bytes, 'application/pdf');
  return { ...retained, pageCount: inspection.pageCount,
    widthPt: inspection.pageWidthsPt[0], heightPt: inspection.pageHeightsPt[0] };
}
