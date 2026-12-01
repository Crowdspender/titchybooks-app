import { afterEach, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { downloadFromS3, headS3Object, openS3Object, putS3ObjectOnce, s3Client } from '@/lib/s3';

afterEach(() => vi.restoreAllMocks());
it('sends conditional private writes with an independently calculated SHA-256 checksum', async () => {
  const send = vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ VersionId: 'version-1' }));
  const bytes = Buffer.from('retained bytes');
  expect(await putS3ObjectOnce('retained/key', bytes, 'application/pdf')).toEqual({ versionId: 'version-1' });
  expect(send.mock.calls[0][0].input).toMatchObject({ Key: 'retained/key', Body: bytes, IfNoneMatch: '*',
    CacheControl: 'private, no-store', ChecksumSHA256: createHash('sha256').update(bytes).digest('base64') });
});
it('does not invent an object version for an unversioned write', async () => {
  vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ VersionId: 'null' }));
  expect(await putS3ObjectOnce('retained/key', Buffer.from('bytes'), 'application/pdf')).toEqual({ versionId: null });
});
it('sends pinned identities on metadata-only HEAD', async () => {
  const send = vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ ContentLength: 10, VersionId: 'v1', ETag: '"tag"' }));
  expect(await headS3Object('key', { versionId: 'v1' })).toMatchObject({ size: 10, versionId: 'v1', etag: '"tag"' });
  expect(send.mock.calls[0][0].input).toMatchObject({ Key: 'key', VersionId: 'v1' });
  expect(await headS3Object('key', { versionId: 'v2' })).toBeNull();
});
it('sends ETag conditions on bounded reads and rejects incomplete bodies', async () => {
  const send = vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ Body: Readable.from([Buffer.from('bytes')]), ContentLength: 6 }));
  await expect(downloadFromS3('key', { maxBytes: 6, ifMatch: '"tag"' })).rejects.toThrow(/incomplete/);
  expect(send.mock.calls[0][0].input).toMatchObject({ IfMatch: '"tag"' });
});
it('destroys mismatched version streams before returning any bytes', async () => {
  const body = Readable.from([Buffer.from('bytes')]);
  vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ Body: body, ContentLength: 5, VersionId: 'changed' }));
  await expect(openS3Object('key', undefined, { versionId: 'v1' })).rejects.toThrow(/version/);
  expect(body.destroyed).toBe(true);
});
it('rejects mismatched versions on buffered reads too', async () => {
  const body = Readable.from([Buffer.from('bytes')]);
  vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ Body: body, ContentLength: 5, VersionId: 'changed' }));
  await expect(downloadFromS3('key', { maxBytes: 5, versionId: 'v1' })).rejects.toThrow(/version/);
  expect(body.destroyed).toBe(true);
});
it('enforces the maximum against streams that omit content length', async () => {
  const body = Readable.from([Buffer.from('too large')]);
  vi.spyOn(s3Client, 'send').mockImplementation(async () => ({ Body: body }));
  await expect(downloadFromS3('key', { maxBytes: 2 })).rejects.toThrow(/bounded/);
  expect(body.destroyed).toBe(true);
});
