import { beforeEach, expect, it, vi } from 'vitest';
import { GET as mediaGet, HEAD as mediaHead } from '@/app/api/marketplace/media/[id]/route';
import { GET as artifactGet, HEAD as artifactHead } from '@/app/api/admin/marketplace/editions/[id]/artifacts/[artifactId]/route';
import { POST as upload } from '@/app/api/admin/marketplace/editions/[id]/media/route';
import { POST as adminAction } from '@/app/api/admin/marketplace/route';
import { MarketplaceAdminRequired } from '@/lib/marketplace/control';
import { PublicationStorageError } from '@/lib/marketplace/retained-storage';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), media: vi.fn(), artifact: vi.fn(), read: vi.fn(), rate: vi.fn(),
  createMedia: vi.fn(), register: vi.fn(), requireAdmin: vi.fn(), transaction: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: mocks.user }, publicationPublicMedia: { findFirst: mocks.media },
  publicationArtifact: { findFirst: mocks.artifact }, $transaction: mocks.transaction } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: mocks.rate }));
vi.mock('@/lib/marketplace/retained-storage', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/retained-storage')>('@/lib/marketplace/retained-storage'), verifyRetainedPublicationObject: mocks.read,
}));
vi.mock('@/lib/marketplace/public-media', () => ({ createPublicMedia: mocks.createMedia, MAX_PUBLIC_MEDIA_UPLOAD_BYTES: 8 * 1024 * 1024 }));
vi.mock('@/lib/marketplace/publications', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/publications')>('@/lib/marketplace/publications'),
  registerPublicationVersion: mocks.register, requirePublicationAdmin: mocks.requireAdmin,
}));
const media = { id: 'cover', versionId: 'edition', kind: 'COVER', storageKey: 'private-retained', storageVersionId: 'pinned-v1',
  sha256: 'a'.repeat(64), byteLength: 3, contentType: 'image/webp', width: 600, height: 800 };
const artifact = { ...media, id: 'pdf', kind: 'PRINT', contentType: 'application/pdf' };
const mediaContext = () => ({ params: Promise.resolve({ id: 'cover' }) });
const artifactContext = () => ({ params: Promise.resolve({ id: 'edition', artifactId: 'pdf' }) });
const request = () => new Request('http://localhost/test');
beforeEach(() => {
  Object.values(mocks).forEach(mock => mock.mockReset());
  mocks.auth.mockResolvedValue({ user: { id: 'reader', role: 'ADMIN' } });
  mocks.user.mockResolvedValue({ id: 'reader', role: 'USER' });
  mocks.rate.mockResolvedValue({ allowed: true });
  mocks.media.mockResolvedValue(media); mocks.artifact.mockResolvedValue(artifact);
  mocks.read.mockResolvedValue(Buffer.from([1, 2, 3]));
  mocks.createMedia.mockResolvedValue(media);
  mocks.transaction.mockImplementation(async work => work({}));
  mocks.register.mockResolvedValue({ id: 'edition', edition: 1, approvalKind: 'IMPORTED_UNKNOWN' });
  mocks.requireAdmin.mockResolvedValue(undefined);
});
it.each([mediaGet, mediaHead, artifactGet, artifactHead])('requires login for private GET and HEAD %#', async handler => {
  mocks.auth.mockResolvedValue(null);
  const context = { params: Promise.resolve({ id: 'edition', artifactId: 'pdf' }) };
  const response = await handler(request(), context);
  expect(response.status).toBe(401); expect(mocks.read).not.toHaveBeenCalled();
  expect(response.headers.get('Cache-Control')).toContain('no-store');
  if (handler === mediaHead || handler === artifactHead) expect(await response.text()).toBe('');
});
it('scopes author inspection to the authenticated edition owner', async () => {
  const response = await mediaGet(request(), mediaContext());
  expect(response.status).toBe(200);
  expect(mocks.media).toHaveBeenCalledWith({ where: { id: 'cover', version: { authorId: 'reader' } } });
  expect(mocks.read).toHaveBeenCalledWith(media);
  expect(JSON.stringify([...response.headers])).not.toContain(media.storageKey);
});
it('denies guessed or foreign media IDs before reading storage', async () => {
  mocks.media.mockResolvedValue(null);
  expect((await mediaGet(request(), mediaContext())).status).toBe(404);
  expect(mocks.read).not.toHaveBeenCalled();
});
it('rechecks a revoked administrator after private-image storage reads', async () => {
  mocks.user.mockResolvedValueOnce({ id: 'reader', role: 'ADMIN' }).mockResolvedValueOnce({ role: 'ADMIN' }).mockResolvedValueOnce({ role: 'USER' });
  mocks.media.mockResolvedValueOnce(media).mockResolvedValueOnce(null);
  expect((await mediaGet(request(), mediaContext())).status).toBe(404);
  expect(mocks.media.mock.calls[1][0].where).toEqual({ id: 'cover', version: { authorId: 'reader' } });
});
it('returns metadata-only private HEAD with the same access checks', async () => {
  const response = await mediaHead(request(), mediaContext());
  expect(response.status).toBe(200); expect(await response.text()).toBe('');
  expect(response.headers.get('Content-Length')).toBe('3');
  expect(mocks.media).toHaveBeenCalledTimes(2); expect(mocks.read).not.toHaveBeenCalled();
});
it('ignores a stale session admin role for exact PDF access', async () => {
  expect((await artifactGet(request(), artifactContext())).status).toBe(403);
  expect(mocks.artifact).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
});
it('serves only a qualified exact edition artifact and rechecks the role afterward', async () => {
  mocks.user.mockResolvedValue({ id: 'reader', role: 'ADMIN' });
  const response = await artifactGet(request(), artifactContext());
  expect(response.status).toBe(200);
  expect(mocks.artifact).toHaveBeenCalledWith({ where: { id: 'pdf', versionId: 'edition', kind: { in: ['PRINT', 'READING'] }, version: { qualification: { isNot: null } } } });
  expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="edition-print.pdf"');
  expect(mocks.read).toHaveBeenCalledWith(artifact);
  mocks.user.mockResolvedValueOnce({ id: 'reader', role: 'ADMIN' }).mockResolvedValueOnce({ role: 'USER' });
  expect((await artifactGet(request(), artifactContext())).status).toBe(403);
});
it('does not read storage on administrator HEAD and fails closed on corrupt GET', async () => {
  mocks.user.mockResolvedValue({ id: 'reader', role: 'ADMIN' });
  const response = await artifactHead(request(), artifactContext());
  expect(response.status).toBe(200); expect(await response.text()).toBe('');
  expect(mocks.read).not.toHaveBeenCalled();
  mocks.read.mockRejectedValue(new PublicationStorageError());
  expect((await artifactGet(request(), artifactContext())).status).not.toBe(200);
});
function form() {
  const value = new FormData(); value.set('file', new File([new Uint8Array([1, 2, 3])], 'cover.png', { type: 'image/png' }));
  value.set('kind', 'COVER'); value.set('evidenceReference', 'Zoë — approved 日本語 cover'); return value;
}
it('accepts bounded multipart upload metadata without losing Unicode', async () => {
  mocks.user.mockResolvedValue({ id: 'reader', role: 'ADMIN' });
  const response = await upload(new Request('http://localhost/test', { method: 'POST', body: form() }), { params: Promise.resolve({ id: 'edition' }) });
  expect(response.status).toBe(201);
  expect(mocks.createMedia).toHaveBeenCalledWith('reader', 'edition', { kind: 'COVER', evidenceReference: 'Zoë — approved 日本語 cover' }, Buffer.from([1, 2, 3]));
  expect(await response.json()).toEqual({ media: { id: 'cover', kind: 'COVER', width: 600, height: 800 } });
});
it('rejects duplicate upload fields and oversized envelopes before retention', async () => {
  mocks.user.mockResolvedValue({ id: 'reader', role: 'ADMIN' });
  const data = form(); data.append('kind', 'PREVIEW');
  expect((await upload(new Request('http://localhost/test', { method: 'POST', body: data }), mediaContext())).status).toBe(400);
  const huge = new Request('http://localhost/test', { method: 'POST', body: form(), headers: { 'Content-Length': String(9 * 1024 * 1024) } });
  expect((await upload(huge, mediaContext())).status).toBe(413);
  expect(mocks.createMedia).not.toHaveBeenCalled();
});
it('rechecks current administrator role inside an import transaction even for their own book', async () => {
  mocks.user.mockResolvedValue({ id: 'reader', role: 'ADMIN' });
  mocks.requireAdmin.mockRejectedValue(new MarketplaceAdminRequired());
  const response = await adminAction(new Request('http://localhost/test', { method: 'POST', body: JSON.stringify({ action: 'IMPORT', submissionId: 'owned-book' }) }));
  expect(response.status).toBe(403);
  expect(mocks.register).toHaveBeenCalled(); expect(mocks.requireAdmin).toHaveBeenCalledWith({}, 'reader');
});
it('rate-limits private requests before storage work', async () => {
  mocks.rate.mockResolvedValue({ allowed: false });
  expect((await mediaGet(request(), mediaContext())).status).toBe(429);
  expect(mocks.read).not.toHaveBeenCalled();
});
