import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { GET, HEAD } from '@/app/api/production/v1/jobs/[id]/items/[itemId]/artifact/route';
import { GET as adminGet, HEAD as adminHead } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/artifact/route';
import { authorizeProductionArtifactRequest, authorizeProductionManifestRequest } from '@/lib/marketplace/production-http';
import { productionPdfResponse } from '@/lib/marketplace/production-downloads';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { SubmissionError } from '@/lib/editor/submission-store';

const m = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), transaction: vi.fn(),
  audit: vi.fn(), event: vi.fn(), required: vi.fn(), head: vi.fn(), open: vi.fn() }));
vi.mock('@/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: m.user }, $transaction: m.transaction,
  productionDownloadRequest: { create: m.audit }, productionDownloadEvent: { createMany: m.event } } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: m.rate, clientIp: () => '127.0.0.1' }));
vi.mock('@/lib/marketplace/production', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/production')>('@/lib/marketplace/production'), requireProductionArtifact: m.required,
}));
vi.mock('@/lib/s3', () => ({ headS3Object: m.head, openS3Object: m.open }));
const secret = 'synthetic-production-transfer-credential';
const path = '/api/production/v1/jobs/job/items/item/artifact';
const adminPath = '/api/admin/marketplace/production/jobs/job/items/item/artifact';
const context = { params: Promise.resolve({ id: 'job', itemId: 'item' }) };
const bytes = Buffer.from('%PDF-1.7 synthetic sealed print bytes for a unit test');
const checksum = createHash('sha256').update(bytes).digest('hex');
let source: Readable, outcomes: string[];
const selected = () => ({ jobId: 'job', itemId: 'item', requirement: { quantity: 3, remainingQuantity: 3 },
  artifact: { id: 'print', storageKey: 'publications/version/print/sealed', storageVersionId: 'sealed-version', sha256: checksum, byteLength: bytes.length } });
const request = (method = 'GET', url = path, headers: Record<string, string> = { authorization: `Bearer ${secret}` }, signal?: AbortSignal) =>
  new Request(`http://localhost${url}`, { method, headers, signal });
function privateResponse(response: Response) {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
  expect(response.headers.get('X-Production-Execution-Authorized')).toBe('false');
  expect(response.headers.get('Vary')).toBe('Authorization, Cookie, Accept');
}
beforeEach(() => {
  Object.values(m).forEach(mock => mock.mockReset()); outcomes = [];
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', secret); vi.stubEnv('CRON_SECRET', 'synthetic-other-cron-credential');
  m.auth.mockResolvedValue({ user: { id: 'admin', role: 'ADMIN' } }); m.user.mockResolvedValue({ id: 'admin', role: 'ADMIN' });
  m.rate.mockResolvedValue({ allowed: true }); m.audit.mockResolvedValue({ id: 'request' });
  m.event.mockImplementation(async args => { outcomes.push(args.data[0].outcome); return { count: 1 }; });
  m.transaction.mockImplementation(work => work({ productionDownloadRequest: { create: m.audit } }));
  m.required.mockImplementation(async () => selected());
  m.head.mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', versionId: 'sealed-version' });
  source = Readable.from([bytes.subarray(0, 12), bytes.subarray(12, 24), bytes.subarray(24)]);
  m.open.mockImplementation(async () => ({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'sealed-version' }));
});
afterEach(() => { source.destroy(); vi.unstubAllEnvs(); });
it.each([undefined, 'Bearer wrong-production-transfer-credential', 'Bearer synthetic-other-cron-credential', 'Basic ' + secret])('rejects credential %j before database/storage/session/audits', async authorization => {
  const response = await GET(request('GET', path, authorization ? { authorization } : { cookie: 'synthetic-session' }), context);
  expect(response.status).toBe(401); privateResponse(response);
  for (const mock of [m.transaction, m.head, m.open, m.audit, m.rate, m.auth]) expect(mock).not.toHaveBeenCalled();
  expect(await response.text()).not.toContain(secret);
});
it.each(['', 'short', 'x'.repeat(513), secret])('fails closed for missing/invalid/reused production credential %j', async value => {
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', value); if (value === secret) vi.stubEnv('CRON_SECRET', secret);
  expect((await HEAD(request('HEAD'), context)).status).toBe(503); expect(m.audit).not.toHaveBeenCalled(); expect(m.head).not.toHaveBeenCalled();
});
it.each(['/api/orders', '/api/production/v1/jobs/job', path + '/extra', '/api/production/v2/jobs/job/items/item/artifact', adminPath])('does not grant transfer authority on %s', url => {
  expect(() => authorizeProductionArtifactRequest(request('GET', url))).toThrow('not valid');
});
it.each(['POST', 'PATCH', 'DELETE', 'OPTIONS'])('rejects transfer mutation method %s', method => {
  expect(() => authorizeProductionArtifactRequest(request(method))).toThrow('not valid');
});
it('keeps manifest-only authorization separate from exact transfer paths and binds route identifiers', async () => {
  expect(() => authorizeProductionManifestRequest(request())).toThrow('not valid');
  expect((await productionPdfResponse(request(), 'different-job', 'item')).status).toBe(400); expect(m.audit).not.toHaveBeenCalled();
});
it.each(['?kind=reading', '?version=latest', '?storageKey=private', '?disposition=inline', '?kind=print&kind=print'])('denies query override %s without storage', async query => {
  const response = await GET(request('GET', path + query), context); expect(response.status).toBe(400);
  expect(m.head).not.toHaveBeenCalled(); expect(m.audit.mock.calls[0][0].data).toMatchObject({ jobId: null, itemId: null, artifactId: null });
  expect(outcomes).toEqual(['DENIED']);
});
it.each(['bytes=0-1', 'bytes=-1', 'bad', ''])('rejects Range %j rather than advertising partial integrity', async range => {
  const response = await HEAD(request('HEAD', path, { authorization: `Bearer ${secret}`, range }), context);
  expect(response.status).toBe(416); expect(response.body).toBeNull(); expect(m.head).not.toHaveBeenCalled(); expect(outcomes).toEqual(['DENIED']);
});
it('streams only the pinned exact bytes with private headers and append-only server observations', async () => {
  const response = await GET(request(), context); expect(response.status).toBe(200); privateResponse(response);
  expect(response.headers.get('Content-Disposition')).toBe('attachment; filename="titchybook-production-print.pdf"');
  expect(response.headers.get('Content-Length')).toBe(String(bytes.length));
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes); expect(outcomes).toEqual(['STREAM_STARTED', 'SOURCE_VERIFIED']);
  expect(m.head).toHaveBeenCalledWith(selected().artifact.storageKey, { versionId: 'sealed-version' });
  expect(m.open.mock.calls[0][2]).toEqual({ versionId: 'sealed-version' });
  expect(m.required.mock.calls.length).toBeGreaterThan(4);
  expect(m.transaction.mock.calls.every(call => call[1].isolationLevel === Prisma.TransactionIsolationLevel.RepeatableRead)).toBe(true);
  expect(m.audit.mock.calls[0][0].data).toMatchObject({ authority: 'INTEGRATION', actorId: null, jobId: 'job', itemId: 'item', artifactId: 'print', method: 'GET' });
  expect(JSON.stringify(m.audit.mock.calls)).not.toContain(secret); expect(m.auth).not.toHaveBeenCalled();
});
it('HEAD verifies metadata without reading bytes, checksum claims, or production permission', async () => {
  const response = await HEAD(request('HEAD'), context); expect(response.status).toBe(200); expect(response.body).toBeNull(); privateResponse(response);
  expect(m.open).not.toHaveBeenCalled(); expect(outcomes).toEqual(['HEAD_VERIFIED']);
});
it.each([new MarketplaceUnavailable('production'), new SubmissionError(409, 'Production held'), new SubmissionError(404, 'Requirement missing')])('preserves gate/hold/missing errors %#', async cause => {
  m.required.mockRejectedValue(cause); const response = await HEAD(request('HEAD'), context);
  expect(response.status).toBe(cause.status); expect(response.body).toBeNull(); privateResponse(response); expect(m.open).not.toHaveBeenCalled();
});
it('limits authority, exact job/item and IP with a durable retry window', async () => {
  m.rate.mockResolvedValue({ allowed: false, retryAfterMs: 2500 }); const response = await GET(request(), context);
  expect(response.status).toBe(429); expect(response.headers.get('Retry-After')).toBe('3');
  expect(m.rate.mock.calls).toHaveLength(2); expect(m.required).not.toHaveBeenCalled(); expect(outcomes).toEqual(['RATE_LIMITED']);
});
it.each(['checksum', 'short', 'oversize'])('never reports verified bytes for a %s stream', async phase => {
  const content = phase === 'checksum' ? Buffer.alloc(bytes.length) : phase === 'short' ? bytes.subarray(1) : Buffer.concat([bytes, bytes]);
  source.destroy(); source = Readable.from([content]); const response = await GET(request(), context);
  await expect(response.arrayBuffer()).rejects.toThrow('PDF transfer failed'); expect(source.destroyed).toBe(true); expect(outcomes).toEqual(['STREAM_STARTED', 'FAILED']);
});
it.each(['version', 'length', 'type', 'missing'])('rejects changed or unavailable %s storage metadata', async phase => {
  m.head.mockResolvedValue(phase === 'missing' ? null : { size: phase === 'length' ? bytes.length + 1 : bytes.length,
    contentType: phase === 'type' ? 'text/html' : 'application/pdf', versionId: phase === 'version' ? 'new-version' : 'sealed-version' });
  expect((await GET(request(), context)).status).toBe(phase === 'missing' ? 404 : 502); expect(m.open).not.toHaveBeenCalled(); expect(outcomes).toEqual(['FAILED']);
});
it.each(['credential', 'hold', 'identity', 'quantity'])('stops later chunks after fresh %s revocation', async phase => {
  const response = await GET(request(), context), reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(0, 12)));
  if (phase === 'credential') vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-transfer-credential');
  else if (phase === 'hold') m.required.mockRejectedValue(new SubmissionError(409, 'Held'));
  else m.required.mockResolvedValue({ ...selected(), ...(phase === 'identity' ? { artifact: { ...selected().artifact, storageVersionId: 'new-version' } }
    : { requirement: { quantity: 3, remainingQuantity: 2 } }) });
  await expect(reader.read()).rejects.toThrow('PDF transfer failed'); expect(source.destroyed).toBe(true); expect(outcomes).toEqual(['STREAM_STARTED', 'FAILED']);
});
it.each(['HEAD_VERIFIED', 'STREAM_STARTED', 'SOURCE_VERIFIED'])('fails closed when durable %s observation fails', async phase => {
  m.event.mockImplementation(async args => { if (args.data[0].outcome === phase) throw new Error('synthetic audit failure'); outcomes.push(args.data[0].outcome); return { count: 1 }; });
  const response = await (phase === 'HEAD_VERIFIED' ? HEAD(request('HEAD'), context) : GET(request(), context));
  if (phase === 'SOURCE_VERIFIED') await expect(response.arrayBuffer()).rejects.toThrow('PDF transfer failed'); else expect(response.status).toBe(503);
  expect(outcomes).not.toContain(phase); expect(source.destroyed || phase === 'HEAD_VERIFIED').toBe(true);
});
it('never opens storage when the request audit cannot commit', async () => {
  m.audit.mockRejectedValue(new Error('synthetic request audit failure')); expect((await GET(request(), context)).status).toBe(503); expect(m.head).not.toHaveBeenCalled();
});
it('cancels streams without declaring verified delivery', async () => {
  const response = await GET(request(), context); await response.body!.cancel(); expect(source.destroyed).toBe(true); expect(outcomes).toEqual(['STREAM_STARTED', 'CANCELED']);
});
it('requires separate fresh session-backed administrator authority and same origin', async () => {
  m.auth.mockResolvedValue(null); expect((await adminGet(request('GET', adminPath), context)).status).toBe(401); expect(m.audit).not.toHaveBeenCalled();
  m.auth.mockResolvedValue({ user: { id: 'admin', role: 'ADMIN' } }); m.user.mockResolvedValue({ id: 'admin', role: 'USER' });
  expect((await adminHead(request('HEAD', adminPath), context)).status).toBe(403); expect(m.head).not.toHaveBeenCalled();
  m.user.mockResolvedValue({ id: 'admin', role: 'ADMIN' });
  expect((await adminGet(request('GET', adminPath, { origin: 'https://foreign.invalid' }), context)).status).toBe(403);
  const response = await adminGet(request('GET', adminPath, {}), context); expect(response.status).toBe(200);
  expect(m.required).toHaveBeenCalledWith(expect.anything(), 'job', 'item', 'admin');
  m.required.mockRejectedValue(new SubmissionError(403, 'Administrator role revoked')); await expect(response.arrayBuffer()).rejects.toThrow('PDF transfer failed');
});
it('stops later chunks when the original administrator session is revoked', async () => {
  const response = await adminGet(request('GET', adminPath, {}), context), reader = response.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(0, 12)));
  m.auth.mockResolvedValue(null);
  await expect(reader.read()).rejects.toThrow('PDF transfer failed');
  expect(source.destroyed).toBe(true); expect(outcomes).toEqual(['STREAM_STARTED', 'FAILED']);
  expect(m.auth.mock.calls.length).toBeGreaterThan(1);
});
