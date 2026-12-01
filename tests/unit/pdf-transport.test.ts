import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { preparePdfTransfer, type PdfTransferOutcome } from '@/lib/pdf/transport';
import { headS3Object, openS3Object } from '@/lib/s3';

vi.mock('@/lib/s3', () => ({ headS3Object: vi.fn(), openS3Object: vi.fn() }));
const bytes = Buffer.from('Synthetic exact retained PDF bytes');
const descriptor = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
const request = (signal?: AbortSignal) => new Request('http://localhost/purchased.pdf', { signal });
let source: Readable;
let events: PdfTransferOutcome[];
let recheck: ReturnType<typeof vi.fn<() => Promise<void>>>;
const options = (method: 'GET' | 'HEAD' = 'GET', storageVersionId: string | null = 'sold-v1') => ({
  method, descriptor, retained: { storageVersionId, maxBytes: bytes.length }, recheck,
  outcome: (value: PdfTransferOutcome) => { events.push(value); },
});
beforeEach(() => {
  vi.resetAllMocks(); events = []; recheck = vi.fn().mockResolvedValue(undefined);
  source = Readable.from([bytes.subarray(0, 8), bytes.subarray(8)]);
  vi.mocked(headS3Object).mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1', etag: '"sold-etag"' });
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1', etag: '"sold-etag"' });
});
afterEach(() => { source.destroy(); });

it('pins the sold version and verifies bytes without claiming a completed customer save', async () => {
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  expect(headS3Object).toHaveBeenCalledWith('retained/sold-edition', { versionId: 'sold-v1' });
  expect(openS3Object).toHaveBeenCalledWith('retained/sold-edition', expect.any(AbortSignal), { versionId: 'sold-v1' });
  expect(events).toEqual(['STREAM_STARTED']);
  expect(Buffer.from(await new Response(transfer.body).arrayBuffer())).toEqual(bytes);
  expect(events).toEqual(['STREAM_STARTED', 'SOURCE_VERIFIED']);
  expect(recheck).toHaveBeenCalledTimes(4); expect(source.destroyed).toBe(true);
});
it('keeps retained HEAD metadata-only and never labels it a checksum verification', async () => {
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options('HEAD'));
  expect(transfer).toEqual({ size: bytes.length, body: null });
  expect(openS3Object).not.toHaveBeenCalled(); expect(events).toEqual(['HEAD_VERIFIED']);
  expect(recheck).toHaveBeenCalledTimes(2);
});
it('binds unversioned retained objects to the observed ETag rather than reading an unpinned key', async () => {
  vi.mocked(headS3Object).mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', etag: '"sold-etag"' });
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', etag: '"sold-etag"' });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options('GET', null));
  expect(openS3Object).toHaveBeenCalledWith('retained/sold-edition', expect.any(AbortSignal), { ifMatch: '"sold-etag"' });
  await new Response(transfer.body).arrayBuffer();
});
it('uses a real HEAD version when the saved retained object has no version', async () => {
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options('GET', null));
  expect(openS3Object).toHaveBeenCalledWith('retained/sold-edition', expect.any(AbortSignal), { versionId: 'sold-v1' });
  await new Response(transfer.body).arrayBuffer();
});
it.each([
  { descriptor: undefined }, { descriptor: { ...descriptor, bytes: 0 } },
  { descriptor: { ...descriptor, bytes: bytes.length + 1 } }, { descriptor: { ...descriptor, sha256: 'invalid' } },
  { retained: { storageVersionId: 'null', maxBytes: bytes.length } },
  { retained: { storageVersionId: ' ', maxBytes: bytes.length } },
  { retained: { storageVersionId: 'sold-v1', maxBytes: Number.POSITIVE_INFINITY } },
])('rejects invalid retained descriptors before storage %#', async patch => {
  await expect(preparePdfTransfer(request(), 'retained/sold-edition', { ...options(), ...patch })).rejects.toMatchObject({ status: 502 });
  expect(headS3Object).not.toHaveBeenCalled(); expect(openS3Object).not.toHaveBeenCalled();
});
it.each([
  null, { size: bytes.length, contentType: 'application/pdf' },
  { size: bytes.length + 1, contentType: 'application/pdf', etag: '"x"' },
  { size: bytes.length, contentType: 'text/html', etag: '"x"' },
])('rejects missing or unverified retained HEAD identity %#', async head => {
  vi.mocked(headS3Object).mockResolvedValue(head);
  await expect(preparePdfTransfer(request(), 'retained/sold-edition', options('GET', null))).rejects.toMatchObject({ status: head ? 502 : 404 });
  expect(openS3Object).not.toHaveBeenCalled();
});
it.each(['version', 'length', 'type', 'etag'] as const)('rejects changed GET %s metadata and destroys its body', async field => {
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: field === 'length' ? bytes.length + 1 : bytes.length,
    contentType: field === 'type' ? 'text/html' : 'application/pdf', versionId: field === 'version' ? 'newer-v2' : 'sold-v1',
    etag: '"changed"' });
  if (field === 'etag') vi.mocked(headS3Object).mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', etag: '"sold-etag"' });
  await expect(preparePdfTransfer(request(), 'retained/sold-edition', options('GET', field === 'etag' ? null : 'sold-v1'))).rejects.toMatchObject({ status: 502 });
  expect(source.destroyed).toBe(true); expect(events).toEqual([]);
});
it.each(['truncated', 'overflow', 'checksum', 'source'] as const)('rejects corrupt retained stream %s with an audited failure', async fault => {
  source.destroy(); source = fault === 'source' ? Readable.from((async function* () { yield bytes.subarray(0, 8); throw new Error('Private storage details'); })())
    : Readable.from([fault === 'truncated' ? bytes.subarray(0, 8) : fault === 'overflow' ? Buffer.concat([bytes, Buffer.from('extra')]) : Buffer.alloc(bytes.length)]);
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1' });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  await expect(new Response(transfer.body).arrayBuffer()).rejects.toThrow('transfer failed');
  expect(events).toEqual(['STREAM_STARTED', 'FAILED']); expect(source.destroyed).toBe(true);
});
it.each([1, 2])('checks eligibility at pre-response stage %s without granting a body', async stage => {
  let calls = 0; recheck.mockImplementation(async () => { if (++calls === stage) throw new Error('Held purchase'); });
  await expect(preparePdfTransfer(request(), 'retained/sold-edition', options())).rejects.toThrow('Held purchase');
  if (stage === 1) expect(headS3Object).not.toHaveBeenCalled();
  else expect(source.destroyed).toBe(true);
  expect(events).toEqual([]);
});
it.each([3, 4])('fences eligibility at stream stage %s before confirming all bytes', async stage => {
  let calls = 0; recheck.mockImplementation(async () => { if (++calls === stage) throw new Error('Held purchase'); });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  await expect(new Response(transfer.body).arrayBuffer()).rejects.toThrow('transfer failed');
  expect(events).toEqual(['STREAM_STARTED', 'FAILED']); expect(source.destroyed).toBe(true);
});
it('fails closed when the start audit cannot be recorded', async () => {
  await expect(preparePdfTransfer(request(), 'retained/sold-edition', { ...options(), outcome: async () => { throw new Error('Audit unavailable'); } })).rejects.toThrow('Audit unavailable');
  expect(source.destroyed).toBe(true);
});
it('withholds final bytes when the source-verification audit cannot be recorded', async () => {
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', { ...options(), outcome: async value => {
    events.push(value); if (value === 'SOURCE_VERIFIED') throw new Error('Audit unavailable');
  } });
  await expect(new Response(transfer.body).arrayBuffer()).rejects.toThrow('transfer failed');
  expect(source.destroyed).toBe(true);
});
it('does not read an already aborted request', async () => {
  const controller = new AbortController(); controller.abort();
  await expect(preparePdfTransfer(request(controller.signal), 'retained/sold-edition', options())).rejects.toThrow('canceled');
  expect(headS3Object).not.toHaveBeenCalled();
});
it('does not open a body if abort occurs during retained HEAD', async () => {
  const controller = new AbortController();
  vi.mocked(headS3Object).mockImplementationOnce(async () => {
    controller.abort(); return { size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1' };
  });
  await expect(preparePdfTransfer(request(controller.signal), 'retained/sold-edition', options())).rejects.toThrow('canceled');
  expect(openS3Object).not.toHaveBeenCalled();
});
it('releases storage when abort occurs during the start audit', async () => {
  const controller = new AbortController();
  await expect(preparePdfTransfer(request(controller.signal), 'retained/sold-edition', {
    ...options(), outcome: async () => { controller.abort(); },
  })).rejects.toThrow('canceled');
  expect(source.destroyed).toBe(true);
});
it('does not consume retained storage before a consumer reads it', async () => {
  source.destroy(); let reads = 0;
  source = new Readable({ read() { reads++; this.push(reads === 1 ? bytes : null); } });
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1' });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  expect(reads).toBe(0); await transfer.body!.cancel(); expect(source.destroyed).toBe(true);
});
it('cancels safely while storage is awaiting its next chunk', async () => {
  source.destroy(); source = new Readable({ read() {} });
  vi.mocked(openS3Object).mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'sold-v1' });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  const reader = transfer.body!.getReader(); const pending = reader.read();
  await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(3));
  await reader.cancel(); expect(await pending).toMatchObject({ done: true });
  expect(events).toEqual(['STREAM_STARTED', 'CANCELED']); expect(source.destroyed).toBe(true);
});
it('does not publish a final chunk when the consumer cancels during the last eligibility check', async () => {
  let release!: () => void; let calls = 0;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  recheck.mockImplementation(async () => { if (++calls === 4) await waiting; });
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  const reader = transfer.body!.getReader(); await reader.read(); const pending = reader.read();
  await vi.waitFor(() => expect(calls).toBe(4)); await reader.cancel(); release();
  expect(await pending).toMatchObject({ done: true });
  expect(events).toEqual(['STREAM_STARTED', 'CANCELED']); expect(source.destroyed).toBe(true);
});
it('records cancellation and releases an unread body without verifying the source', async () => {
  const transfer = await preparePdfTransfer(request(), 'retained/sold-edition', options());
  await transfer.body!.cancel();
  expect(events).toEqual(['STREAM_STARTED', 'CANCELED']); expect(source.destroyed).toBe(true);
});
it('releases an aborted storage stream and does not report source verification', async () => {
  const controller = new AbortController();
  const transfer = await preparePdfTransfer(request(controller.signal), 'retained/sold-edition', options());
  controller.abort();
  await expect(new Response(transfer.body).arrayBuffer()).rejects.toThrow('transfer failed');
  expect(events).toEqual(['STREAM_STARTED', 'CANCELED']); expect(source.destroyed).toBe(true);
});
