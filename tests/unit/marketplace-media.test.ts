import { beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { GET, HEAD } from '@/app/api/shop/[slug]/media/[mediaId]/route';
import { catalogBasket, catalogMedia } from '@/lib/marketplace/catalog';
import { POST as basketPost } from '@/app/api/shop/basket/route';
import { changeBasket, normalizeBasketSelection } from '@/lib/marketplace/basket';
import { MAX_BASKET_LINES } from '@/lib/marketplace/pricing/schema';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { auth } from '@/auth';
import { prisma } from '@/lib/prisma';
import { retainPublicMedia } from '@/lib/marketplace/public-media';
import { retainPublicationBytes, verifyRetainedPublicationObject } from '@/lib/marketplace/retained-storage';
import { SubmissionError } from '@/lib/editor/submission-store';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { $transaction: vi.fn(async work => work({})) } }));
const basketMocks = vi.hoisted(() => ({ rate: vi.fn() }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: basketMocks.rate, clientIp: () => 'synthetic-basket-ip' }));
vi.mock('@/lib/marketplace/catalog', () => ({ catalogMedia: vi.fn(), catalogBasket: vi.fn() }));
vi.mock('@/lib/marketplace/retained-storage', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/retained-storage')>('@/lib/marketplace/retained-storage'),
  retainPublicationBytes: vi.fn(), verifyRetainedPublicationObject: vi.fn(),
}));
const media = { id: 'cover', versionId: 'edition', kind: 'COVER' as const, storageKey: 'private-master-key', storageVersionId: 'v1',
  sha256: 'a'.repeat(64), byteLength: 3, contentType: 'image/webp', width: 600, height: 800,
  createdById: 'operator', evidenceReference: 'review', createdAt: new Date() };
const context = () => ({ params: Promise.resolve({ slug: 'book', mediaId: 'cover' }) });
const prepared = { versionId: 'edition', sourceDigest: 'a'.repeat(64), operatorId: 'admin', input: { kind: 'COVER' as const, evidenceReference: 'Reviewed cover' } };
beforeEach(() => {
  vi.clearAllMocks();
  basketMocks.rate.mockReset().mockResolvedValue({ allowed: true });
  vi.mocked(catalogBasket).mockReset().mockImplementation(async (_tx, raw) => ({
    lines: normalizeBasketSelection(raw).lines.map(selection => ({ selection, product: null })),
  }));
  vi.mocked(catalogMedia).mockResolvedValue({ listing: { id: 'listing', revision: 1, versionId: 'edition' }, media });
  vi.mocked(verifyRetainedPublicationObject).mockResolvedValue(Buffer.from([1, 2, 3]));
  vi.mocked(retainPublicationBytes).mockImplementation(async (_version, _slot, bytes, contentType) => ({ storageKey: 'retained', storageVersionId: 'v1', sha256: 'a'.repeat(64), byteLength: bytes.length, contentType }));
});
it('adds an existing digital line at capacity without creating a 1001st line', () => {
  const lines = Array.from({ length: MAX_BASKET_LINES }, (_, i) => ({
    listingId: `listing-${i}`, versionId: `edition-${i}`, format: 'DIGITAL' as const, quantity: 1,
  }));
  const basket = normalizeBasketSelection({ version: 1, lines });
  expect(changeBasket(basket, { kind: 'ADD', line: lines[0] })).toEqual(basket);
});

it('sends no-store exact bytes without storage identifiers', async () => {
  const response = await GET(new Request('http://localhost/test'), context());
  expect(response.status).toBe(200); expect(response.headers.get('Cache-Control')).toContain('no-store');
  expect(response.headers.get('Content-Length')).toBe('3');
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
  expect(JSON.stringify([...response.headers])).not.toContain(media.storageKey);
  expect(catalogMedia).toHaveBeenCalledTimes(2);
});
it('handles HEAD without fetching bytes and preserves authorization errors', async () => {
  const response = await HEAD(new Request('http://localhost/test', { method: 'HEAD' }), context());
  expect(response.status).toBe(200); expect(await response.text()).toBe('');
  expect(verifyRetainedPublicationObject).not.toHaveBeenCalled();
  vi.mocked(catalogMedia).mockRejectedValueOnce(new SubmissionError(404, 'Image not found'));
  const missing = await HEAD(new Request('http://localhost/test'), context());
  expect(missing.status).toBe(404); expect(await missing.text()).toBe(''); expect(missing.headers.get('Cache-Control')).toContain('no-store');
});
it('rechecks withdrawal after the storage read before returning any image', async () => {
  vi.mocked(catalogMedia).mockResolvedValueOnce({ listing: { id: 'listing', revision: 1, versionId: 'edition' }, media })
    .mockRejectedValueOnce(new SubmissionError(404, 'Image not found'));
  const response = await GET(new Request('http://localhost/test'), context());
  expect(response.status).toBe(404); expect(await response.json()).toEqual({ error: 'Image not found' });
});
it('rejects a metadata revision changed while storage was being read', async () => {
  vi.mocked(catalogMedia).mockResolvedValueOnce({ listing: { id: 'listing', revision: 1, versionId: 'edition' }, media })
    .mockResolvedValueOnce({ listing: { id: 'listing', revision: 2, versionId: 'edition' }, media });
  expect((await GET(new Request('http://localhost/test'), context())).status).toBe(404);
});
describe('anonymous basket display route', () => {
  const line = { listingId: 'listing', versionId: 'edition', format: 'PHYSICAL', quantity: 2 };
  const selection = { version: 1, lines: [line] };
  const post = (body: string, headers?: HeadersInit) => basketPost(new Request('http://localhost/api/shop/basket', {
    method: 'POST', body, headers,
  }));
  it('accepts identifier-only selections without login and sends private uncached display data', async () => {
    const response = await post(JSON.stringify(selection));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ lines: [{ selection: line, product: null }] });
    expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(auth).not.toHaveBeenCalled();
    expect(basketMocks.rate).toHaveBeenCalledWith('marketplace:basket:ip:synthetic-basket-ip', { limit: 60, windowMs: 60_000 });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });
  it('rejects throttled requests before body parsing or catalog queries', async () => {
    basketMocks.rate.mockResolvedValue({ allowed: false });
    const response = await post('{invalid');
    expect(response.status).toBe(429);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    expect(catalogBasket).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('preserves the closed catalog gate without leaking its internal configuration', async () => {
    vi.mocked(catalogBasket).mockRejectedValueOnce(new MarketplaceUnavailable('catalog'));
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    const failure = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await post(JSON.stringify(selection));
      expect(response.status).toBe(503);
      expect(response.headers.get('Cache-Control')).toContain('no-store');
      expect(await response.json()).toEqual({ error: new MarketplaceUnavailable('catalog').message });
      // A deliberately closed gate is an expected state, not an incident: it is
      // correlated, but it raises no responder and no recovery step.
      expect(failure).not.toHaveBeenCalled();
      const record = JSON.parse(String(info.mock.calls[0][0]));
      expect(record).toMatchObject({ event: 'marketplace-request-failed', severity: 'info', context: { status: 503 } });
      expect(record.responder).toBeUndefined();
      expect(record.recovery).toBeUndefined();
    } finally { info.mockRestore(); failure.mockRestore(); }
  });
  it.each(['{invalid', '', JSON.stringify({ ...selection, price: 1 }),
    JSON.stringify({ version: 1, lines: [{ ...line, quantity: 0 }] }),
    JSON.stringify({ version: 1, lines: [line, { ...line, versionId: 'newer' }] }),
  ])('rejects malformed or forged input %#', async body => {
    const response = await post(body);
    expect(response.status).toBe(400);
    expect(response.headers.get('Cache-Control')).toContain('no-store');
  });
  it('bounds both declared and actual body bytes', async () => {
    for (const [body, headers] of [
      ['{}', { 'content-length': String(256 * 1024 + 1) }],
      ['{}', { 'content-length': 'not-a-length' }],
      ['x'.repeat(256 * 1024 + 1), { 'content-length': '1' }],
    ] as const) {
      expect((await post(body, headers)).status).toBe(413);
    }
    expect(catalogBasket).not.toHaveBeenCalled();
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('rejects a missing body without querying the catalog', async () => {
    expect((await basketPost(new Request('http://localhost/api/shop/basket', { method: 'POST' }))).status).toBe(400);
    expect(catalogBasket).not.toHaveBeenCalled();
  });
  it('does not return storage, database, or buyer details on an unexpected failure', async () => {
    vi.mocked(catalogBasket).mockRejectedValueOnce(new Error('private-master-key buyer@example.invalid'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const response = await post(JSON.stringify(selection));
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).not.toContain('private-master-key'); expect(body).not.toContain('buyer@example.invalid');
      const emitted = log.mock.calls.map(call => String(call[0]));
      // The diagnostic must not reproduce the failure's free-text message: it is
      // unbounded and can embed a storage key or customer data.
      expect(emitted.join('\n')).not.toContain('private-master-key');
      expect(emitted.join('\n')).not.toContain('buyer@example.invalid');
      const record = JSON.parse(emitted.find(line => line.includes('marketplace-request-failed'))!);
      expect(record).toMatchObject({ event: 'marketplace-request-failed', severity: 'error', responder: 'commerce-oncall' });
      expect(record.context.failure.errorName).toBe('Error');
      expect(record.context.failure.errorMessage).toBeUndefined();
      // A customer can quote the returned id and an operator can find the record.
      expect(response.headers.get('x-correlation-id')).toBe(record.correlationId);
    } finally { log.mockRestore(); }
  });
});

it('bounds and re-encodes an explicitly prepared image without embedded metadata', async () => {
  const image = await sharp({ create: { width: 1800, height: 2400, channels: 3, background: '#ccffff' } }).withMetadata().png().toBuffer();
  const result = await retainPublicMedia(prepared, image);
  expect(result).toMatchObject({ width: 1200, height: 1600, contentType: 'image/webp' });
  const retainedBytes = vi.mocked(retainPublicationBytes).mock.calls[0][2];
  const metadata = await sharp(retainedBytes).metadata();
  expect(metadata.format).toBe('webp'); expect(metadata.exif).toBeUndefined(); expect(metadata.icc).toBeUndefined();
});
it.each([Buffer.from('%PDF-1.7 private book'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'), Buffer.alloc(8 * 1024 * 1024 + 1)])('rejects private PDF, SVG, and oversized public media %#', async bytes => {
  await expect(retainPublicMedia(prepared, bytes)).rejects.toThrow();
  expect(retainPublicationBytes).not.toHaveBeenCalled();
});
