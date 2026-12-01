import { beforeEach, expect, it, vi } from 'vitest';
import { PDFDocument } from 'pdf-lib';
import { createHash } from 'node:crypto';
import { describeArtifact } from '@/lib/pdf/artifacts';
import { downloadFromS3, headS3Object, putS3ObjectOnce } from '@/lib/s3';
import { MAX_PUBLICATION_PDF_BYTES, qualifyPublicationPdf, readPublicationObject, retainPublicationBytes, verifyRetainedPublicationObject } from '@/lib/marketplace/retained-storage';

vi.mock('@/lib/s3', () => ({ downloadFromS3: vi.fn(), headS3Object: vi.fn(), putS3ObjectOnce: vi.fn() }));
let bytes: Buffer;
const objects = new Map<string, { bytes: Buffer; contentType: string; versionId: string }>();
beforeEach(async () => {
  vi.resetAllMocks(); objects.clear();
  const pdf = await PDFDocument.create();
  pdf.addPage([297 * 72 / 25.4, 210 * 72 / 25.4]).drawText('Exact vector edition');
  bytes = Buffer.from(await pdf.save());
  objects.set('source.pdf', { bytes, contentType: 'application/pdf', versionId: 'source-v1' });
  vi.mocked(headS3Object).mockImplementation(async key => {
    const object = objects.get(key);
    return object ? { size: object.bytes.length, contentType: object.contentType, versionId: object.versionId, etag: '"etag"' } : null;
  });
  vi.mocked(downloadFromS3).mockImplementation(async key => {
    const object = objects.get(key); if (!object) throw new Error('Missing object'); return object.bytes;
  });
  vi.mocked(putS3ObjectOnce).mockImplementation(async (key, body, contentType) => {
    if (objects.has(key)) throw { $metadata: { httpStatusCode: 412 } };
    objects.set(key, { bytes: body, contentType, versionId: 'retained-v1' });
    return { versionId: 'retained-v1' };
  });
});

it('pins source reads and verifies an exact write-once retained copy', async () => {
  const result = await qualifyPublicationPdf({ versionId: 'edition', kind: 'print', sourceKey: 'source.pdf',
    descriptor: await describeArtifact({ kind: 'print', s3Key: 'source.pdf', bytes }), renderer: 'vector' });
  expect(result).toMatchObject({ byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), storageVersionId: 'retained-v1', pageCount: 1 });
  expect(result.storageKey).toMatch(/^publications\/edition\/print\/[a-f0-9]{64}$/);
  expect(downloadFromS3).toHaveBeenCalledWith('source.pdf', { maxBytes: MAX_PUBLICATION_PDF_BYTES, versionId: 'source-v1' });
  expect(downloadFromS3).toHaveBeenLastCalledWith(result.storageKey, { maxBytes: bytes.length, versionId: 'retained-v1' });
  expect(objects.get('source.pdf')?.bytes).toEqual(bytes);
});
it('retries a conditional conflict only by verifying established exact bytes', async () => {
  const first = await retainPublicationBytes('edition', 'print', bytes, 'application/pdf');
  expect(await retainPublicationBytes('edition', 'print', bytes, 'application/pdf')).toEqual(first);
  objects.get(first.storageKey)!.bytes = Buffer.from('changed');
  await expect(retainPublicationBytes('edition', 'print', bytes, 'application/pdf')).rejects.toThrow();
});
it.each([403, 409, 500])('does not treat storage error %s as an existing verified copy', async status => {
  vi.mocked(putS3ObjectOnce).mockRejectedValue({ $metadata: { httpStatusCode: status } });
  await expect(retainPublicationBytes('edition', 'print', bytes, 'application/pdf')).rejects.toMatchObject({ $metadata: { httpStatusCode: status } });
  expect(downloadFromS3).not.toHaveBeenCalled();
});
it('binds unversioned objects to an ETag instead of an unqualified GET', async () => {
  vi.mocked(headS3Object).mockResolvedValue({ size: bytes.length, etag: '"exact-etag"' });
  await readPublicationObject('source.pdf', bytes.length);
  expect(downloadFromS3).toHaveBeenCalledWith('source.pdf', { maxBytes: bytes.length, ifMatch: '"exact-etag"' });
});
it.each([null, { size: 0 }, { size: MAX_PUBLICATION_PDF_BYTES + 1 }, { size: 10 }])('rejects missing, unbounded or unpinned storage %#', async head => {
  vi.mocked(headS3Object).mockResolvedValue(head);
  await expect(readPublicationObject('source.pdf', MAX_PUBLICATION_PDF_BYTES)).rejects.toThrow();
  expect(downloadFromS3).not.toHaveBeenCalled();
});
it('rejects changed manifest bytes before writing retained storage', async () => {
  const descriptor = await describeArtifact({ kind: 'print', s3Key: 'source.pdf', bytes });
  await expect(qualifyPublicationPdf({ versionId: 'edition', kind: 'print', sourceKey: 'source.pdf',
    descriptor: { ...descriptor, sha256: '0'.repeat(64) }, renderer: null })).rejects.toThrow();
  expect(putS3ObjectOnce).not.toHaveBeenCalled();
});
it('applies image-count expectations to raster only', async () => {
  const input = { versionId: 'edition', kind: 'print' as const, sourceKey: 'source.pdf', descriptor: null };
  await expect(qualifyPublicationPdf({ ...input, renderer: 'raster' })).rejects.toThrow();
  await expect(qualifyPublicationPdf({ ...input, renderer: 'vector' })).resolves.toMatchObject({ pageCount: 1 });
  await expect(qualifyPublicationPdf({ ...input, renderer: null })).resolves.toMatchObject({ pageCount: 1 });
});
it('never substitutes a print sheet for a reading PDF', async () => {
  await expect(qualifyPublicationPdf({ versionId: 'edition', kind: 'reading', sourceKey: 'source.pdf', descriptor: null, renderer: null })).rejects.toThrow();
  expect(putS3ObjectOnce).not.toHaveBeenCalled();
});
it('reverifies only the sealed retained identity after mutable source replacement', async () => {
  const sealed = await retainPublicationBytes('edition', 'print', bytes, 'application/pdf');
  objects.set('source.pdf', { bytes: Buffer.from('replacement'), contentType: 'application/pdf', versionId: 'source-v2' });
  vi.mocked(downloadFromS3).mockClear(); vi.mocked(putS3ObjectOnce).mockClear();
  expect(await verifyRetainedPublicationObject(sealed)).toEqual(bytes);
  expect(downloadFromS3).toHaveBeenCalledExactlyOnceWith(sealed.storageKey, { maxBytes: sealed.byteLength, versionId: 'retained-v1' });
  expect(putS3ObjectOnce).not.toHaveBeenCalled();
  objects.get(sealed.storageKey)!.bytes = Buffer.alloc(bytes.length);
  await expect(verifyRetainedPublicationObject(sealed)).rejects.toThrow('verified');
});
it('rejects traversal in retained namespace identifiers', async () => {
  await expect(retainPublicationBytes('../another', 'print', bytes, 'application/pdf')).rejects.toThrow();
  expect(putS3ObjectOnce).not.toHaveBeenCalled();
});
