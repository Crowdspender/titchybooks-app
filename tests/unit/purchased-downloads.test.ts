import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Readable } from 'node:stream';
import type { PaymentAttempt, PaymentEvent, Prisma } from '@prisma/client';
import { syntheticPurchasedEdition } from '../fixtures/marketplace-orders';
import { findPurchasedEdition, listPurchasedEditions, purchasedEditionView, requirePurchasedArtifact, type PurchasedEdition } from '@/lib/marketplace/purchases';
import { purchasedPdfResponse } from '@/lib/marketplace/purchased-downloads';
import { GET, HEAD } from '@/app/api/purchases/[id]/downloads/route';
import { buildMarketplaceCheckoutRequest } from '@/lib/stripe';
import { projectPayment, type CanonicalPaymentProof } from '@/lib/orders/payment-state';

const mocks = vi.hoisted(() => ({ find: vi.fn(), list: vi.fn(), user: vi.fn(), audit: vi.fn(), event: vi.fn(), rate: vi.fn(), head: vi.fn(), open: vi.fn(), auth: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { downloadEntitlement: { findFirst: mocks.find, findMany: mocks.list },
  user: { findUnique: mocks.user }, purchasedDownloadRequest: { create: mocks.audit }, purchasedDownloadEvent: { createMany: mocks.event } } }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/rate-limit', async original => ({ ...await original<typeof import('@/lib/rate-limit')>(), consumeRateLimit: mocks.rate }));
vi.mock('@/lib/s3', async original => ({ ...await original<typeof import('@/lib/s3')>(), headS3Object: mocks.head, openS3Object: mocks.open }));
const bytes = Buffer.from('%PDF-1.7 retained synthetic book content');
let row: PurchasedEdition;
let source: Readable;
const request = (query = '?kind=print', init?: RequestInit) => new Request(`http://localhost/api/purchases/purchased-moon/downloads${query}`, init);
const context = { params: Promise.resolve({ id: 'purchased-moon' }) };
const response = (query = '?kind=print', actor: string | null = 'independent-buyer', method: 'GET' | 'HEAD' = 'GET', init?: RequestInit) => purchasedPdfResponse(request(query, init), 'purchased-moon', actor, method);
const outcomes = () => mocks.event.mock.calls.map(([value]) => value.data[0].outcome);
beforeEach(() => {
  vi.resetAllMocks(); vi.spyOn(console, 'error').mockImplementation(() => {});
  row = syntheticPurchasedEdition(bytes);
  mocks.find.mockImplementation(async ({ where }) => where.buyerId === row.buyerId && where.id === row.id ? row : null);
  mocks.list.mockResolvedValue([row]); mocks.user.mockImplementation(async ({ where }) => ({ id: where.id }));
  mocks.audit.mockResolvedValue({ id: 'download-request' }); mocks.event.mockResolvedValue({ count: 1 });
  mocks.rate.mockResolvedValue({ allowed: true, retryAfterMs: 0 }); mocks.auth.mockResolvedValue({ user: { id: row.buyerId, role: 'USER' } });
  source = Readable.from([bytes.subarray(0, 10), bytes.subarray(10, 20), bytes.subarray(20)]);
  mocks.head.mockResolvedValue({ size: bytes.length, contentType: 'application/pdf', versionId: 'retained-v1' });
  mocks.open.mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'retained-v1' });
});
afterEach(() => { source.destroy(); vi.restoreAllMocks(); });

it.each(['print', 'reading'])('delivers retained %s through the authenticated route with durable observations', async kind => {
  const result = await GET(request(`?kind=${kind}`), context);
  expect(result.status).toBe(200); expect(result.headers.get('cache-control')).toBe('private, no-store');
  expect(result.headers.get('cross-origin-resource-policy')).toBe('same-origin');
  expect(result.headers.get('content-disposition')).toMatch(/^attachment;/);
  expect(Buffer.from(await result.arrayBuffer())).toEqual(bytes);
  expect(outcomes()).toEqual(['STREAM_STARTED', 'SOURCE_VERIFIED']);
  expect(mocks.audit.mock.calls[0][0].data).toMatchObject({ actorId: row.buyerId, entitlementId: row.id,
    artifactId: kind === 'print' ? row.printArtifactId : row.readingArtifactId, kind: kind.toUpperCase(), method: 'GET', ipHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(mocks.open).toHaveBeenCalledWith(expect.stringContaining('publications/moon-edition/'), expect.any(AbortSignal), { versionId: 'retained-v1' });
  expect(mocks.find.mock.calls.length).toBeGreaterThanOrEqual(7);
});
it('HEAD is metadata-only and does not assert checksum verification or open bytes', async () => {
  const result = await HEAD(request(), context);
  expect(result.status).toBe(200); expect(result.body).toBeNull(); expect(mocks.open).not.toHaveBeenCalled();
  expect(outcomes()).toEqual(['HEAD_VERIFIED']);
});
it.each([null, 'other-buyer', 'moon-author', 'admin'])('does not grant buyer rights to %s', async actor => {
  mocks.auth.mockResolvedValue(actor ? { user: { id: actor, role: actor === 'admin' ? 'ADMIN' : 'USER' } } : null);
  const result = await GET(request(), context);
  expect(result.status).toBe(actor ? 404 : 401); expect(mocks.head).not.toHaveBeenCalled();
  expect(mocks.audit.mock.calls[0][0].data).toMatchObject({ entitlementId: null, artifactId: null });
  expect(outcomes()).not.toContain('STREAM_STARTED');
});
it('allows an administrator only for that administrator’s own purchase', async () => {
  mocks.auth.mockResolvedValue({ user: { id: row.buyerId, role: 'ADMIN' } });
  const result = await GET(request(), context); expect(result.status).toBe(200); await result.arrayBuffer();
});
it.each(['?kind=print&kind=reading', '?kind=cover', '?kind=print&disposition=inline', ''])('rejects malformed query %s before storage', async query => {
  expect((await response(query)).status).toBe(400); expect(mocks.find).not.toHaveBeenCalled(); expect(mocks.open).not.toHaveBeenCalled();
});
it.each<[string, string]>([['sec-fetch-site', 'cross-site'], ['sec-fetch-site', 'same-site'], ['origin', 'https://evil.invalid'],
  ['referer', 'https://evil.invalid/x'], ['referer', 'not a URL']])('rejects cross-origin header %s=%s', async (name, value) => {
  expect((await response('?kind=print', row.buyerId, 'GET', { headers: { [name]: value } })).status).toBe(403); expect(mocks.head).not.toHaveBeenCalled();
});
it.each(['sec-fetch-site', 'origin', 'referer'])('does not consume buyer allowances for rejected %s requests', async name => {
  const result = await response('?kind=print', row.buyerId, 'GET', {
    headers: { [name]: name === 'sec-fetch-site' ? 'cross-site' : 'https://evil.invalid' },
  });
  expect(result.status).toBe(403);
  expect(mocks.rate.mock.calls.map(([key]) => key)).toEqual([expect.stringMatching(/^purchase-download:ip:/)]);
  expect(mocks.head).not.toHaveBeenCalled();
});
it.each(['user', 'entitlement', 'ip'])('applies the %s durable limit including HEAD with Retry-After', async bucket => {
  mocks.rate.mockImplementation(async key => ({ allowed: !key.startsWith(`purchase-download:${bucket}:`), retryAfterMs: 1250 }));
  const result = await response('?kind=print', row.buyerId, 'HEAD');
  expect(result.status).toBe(429); expect(result.body).toBeNull(); expect(result.headers.get('retry-after')).toBe('2');
  expect(outcomes()).toContain('RATE_LIMITED'); expect(mocks.head).not.toHaveBeenCalled();
});
it.each(['payment', 'content', 'refunded', 'canceled', 'unpaid'])('blocks %s access without storage I/O', async reason => {
  if (reason === 'payment') row.settlement.order.paymentHold = true;
  if (reason === 'content') row.version.safetyState = { versionId: row.versionId, suspended: true, revision: 1, updatedAt: new Date() };
  if (reason === 'refunded') row.settlement.order.paymentState = 'REFUNDED';
  if (reason === 'canceled') row.settlement.order.status = 'CANCELLED';
  if (reason === 'unpaid') row.settlement.order.paidAt = null;
  expect((await response()).status).toBe(409); expect(mocks.head).not.toHaveBeenCalled(); expect(outcomes()).toContain('DENIED');
});
it('does not substitute a reading file that was not included', async () => {
  row = syntheticPurchasedEdition(bytes, false);
  expect((await response('?kind=reading')).status).toBe(409); expect(mocks.open).not.toHaveBeenCalled();
});
it.each(['version', 'checksum', 'key', 'length', 'qualification'])('fails closed for invalid %s retained identity', async field => {
  if (field === 'version') row.printArtifact.versionId = 'newer-edition';
  if (field === 'checksum') row.printArtifact.sha256 = 'b'.repeat(64);
  if (field === 'key') row.printArtifact.storageKey = 'private/latest-source.pdf';
  if (field === 'length') row.printArtifact.byteLength++;
  if (field === 'qualification') row.version.qualification = null;
  expect((await response()).status).toBe(409); expect(mocks.head).not.toHaveBeenCalled();
});
it.each(['missing', 'version', 'length'])('records failed %s storage metadata, never a successful transfer', async fault => {
  mocks.head.mockResolvedValue(fault === 'missing' ? null : { size: bytes.length + (fault === 'length' ? 1 : 0),
    contentType: 'application/pdf', versionId: fault === 'version' ? 'changed-version' : 'retained-v1' });
  const result = await response(); expect(result.status).toBe(fault === 'missing' ? 404 : 502);
  expect(outcomes()).toContain('FAILED'); expect(mocks.open).not.toHaveBeenCalled();
});
it('checks a hold created during storage open before returning the stream', async () => {
  mocks.open.mockImplementation(async () => { row.settlement.order.paymentHold = true;
    return { body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'retained-v1' }; });
  expect((await response()).status).toBe(409); expect(source.destroyed).toBe(true); expect(outcomes()).not.toContain('STREAM_STARTED');
});
it('stops a stream for a fresh mid-transfer hold before releasing the next chunk', async () => {
  const result = await response(); const reader = result.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(0, 10)));
  row.settlement.order.paymentHold = true;
  await expect(reader.read()).rejects.toThrow('PDF transfer failed'); expect(source.destroyed).toBe(true);
  expect(outcomes()).toEqual(['STREAM_STARTED', 'FAILED']);
});
it.each(['truncated', 'changed', 'overflow'])('withholds completion on %s bytes and records failure', async fault => {
  source.destroy(); source = Readable.from([fault === 'truncated' ? bytes.subarray(0, 10) : fault === 'changed' ? Buffer.alloc(bytes.length, 97) : Buffer.concat([bytes, Buffer.from('x')])]);
  mocks.open.mockResolvedValue({ body: source, size: bytes.length, contentType: 'application/pdf', versionId: 'retained-v1' });
  const result = await response(); await expect(result.arrayBuffer()).rejects.toThrow('PDF transfer failed');
  expect(outcomes()).toEqual(['STREAM_STARTED', 'FAILED']);
});
it.each(['request', 'start', 'source'])('fails closed when %s auditing is unavailable', async phase => {
  if (phase === 'request') mocks.audit.mockRejectedValue(new Error('private database secret'));
  else mocks.event.mockImplementation(async ({ data }) => { if (data[0].outcome === (phase === 'start' ? 'STREAM_STARTED' : 'SOURCE_VERIFIED')) throw new Error('private audit secret'); return { count: 1 }; });
  const result = await response();
  if (phase === 'source') await expect(result.arrayBuffer()).rejects.toThrow('PDF transfer failed');
  else { expect(result.status).toBe(503); expect(await result.text()).not.toContain('secret'); }
  if (phase === 'request') expect(mocks.head).not.toHaveBeenCalled();
});
it('records cancellation without claiming success for an unread body', async () => {
  const result = await response(); await result.body!.cancel();
  expect(outcomes()).toEqual(['STREAM_STARTED', 'CANCELED']); expect(source.destroyed).toBe(true);
});
it('uses sanitized native error pages and empty HEAD errors', async () => {
  mocks.find.mockResolvedValue(null);
  const get = await response('?kind=print', row.buyerId, 'GET', { headers: { accept: 'text/html' } });
  expect(get.headers.get('content-type')).toContain('text/html'); expect(await get.text()).toContain('No completed download is confirmed');
  const head = await response('?kind=print', row.buyerId, 'HEAD', { headers: { accept: 'text/html' } }); expect(head.body).toBeNull();
});
it('lists only buyer-bound redacted exact-edition terms and no private/source/author privileges', async () => {
  expect(await findPurchasedEdition(row.buyerId, row.id)).toBe(row);
  const result = await listPurchasedEditions(row.buyerId, 2);
  expect(mocks.list.mock.calls[0][0]).toMatchObject({ where: { buyerId: row.buyerId }, take: 21, skip: 20 });
  expect(result.items[0]).toMatchObject({ title: 'The accepted moon', edition: 2, access: 'AVAILABLE', includedFiles: ['print', 'reading'] });
  const text = JSON.stringify(result);
  for (const secret of ['storageKey', 'private/master', 'passwordHash', 'buyer@example', 'commission', 'shipping', 'renderInput', 'submission', 'Vault']) expect(text).not.toContain(secret);
});
it('rejects mismatched buyer, license and item entitlement identities', () => {
  expect(() => purchasedEditionView(row, 'admin')).toThrow('purchase could not be found');
  row.orderItemId = 'other-item'; expect(() => requirePurchasedArtifact(row, row.buyerId, 'print')).toThrow('support review');
});
function stripePurchase() {
  const order = row.settlement.order; const amount = order.expectedMinorAmount!;
  const proof: CanonicalPaymentProof = { attemptId: 'paid-attempt', sessionId: 'cs_synthetic', paymentIntentId: 'pi_synthetic', expectedAccountId: 'acct_synthetic', accountId: 'acct_synthetic',
    expectedLivemode: false, livemode: false, expectedMinorAmount: amount, amountMinor: amount, currency: 'GBP', status: 'SUCCEEDED', receivedMinor: amount,
    refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] };
  const providerRequest = buildMarketplaceCheckoutRequest({ orderId: order.id, attemptId: proof.attemptId, amountMinor: amount, idempotencyKey: 'synthetic-key' });
  order.manualSettlement = null; order.paymentState = 'PAID'; row.settlement.source = 'STRIPE';
  order.paymentAttempts = [{ id: proof.attemptId, orderId: order.id, sequence: 1, idempotencyKey: 'synthetic-key', currency: 'GBP', expectedMinorAmount: amount,
    providerRequest, providerSnapshot: JSON.parse(JSON.stringify(proof)), sessionId: proof.sessionId, paymentIntentId: proof.paymentIntentId,
    providerAccountId: proof.accountId, livemode: false, status: 'SUCCEEDED' } as PaymentAttempt];
  row.settlement.evidence = JSON.parse(JSON.stringify({ proof })) as Prisma.JsonValue;
  publishPurchaseProof(proof);
  return proof;
}
function publishPurchaseProof(proof: CanonicalPaymentProof, reviewed = false) {
  const order = row.settlement.order;
  const projection = projectPayment({ expectedMinorAmount: order.expectedMinorAmount, currency: 'GBP', fulfillment: 'PAID', hasManualSettlement: false }, [proof]);
  order.paymentAttempts[0].providerSnapshot = JSON.parse(JSON.stringify(proof)) as Prisma.JsonValue;
  order.paymentSummary = JSON.parse(JSON.stringify(projection.summary)) as Prisma.JsonValue;
  order.paymentState = projection.state; order.paymentHold = reviewed ? false : projection.hold;
  order.paymentEvents = reviewed ? [{ data: { fingerprint: projection.summary.fingerprint } } as unknown as PaymentEvent] : [];
}
function resolvedPurchaseRefund(status: 'succeeded' | 'failed' | 'canceled' = 'succeeded', canceledQuantity = 0) {
  const proof = stripePurchase();
  const fact = { id: 're_allocated', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status };
  proof.refunds = [fact]; publishPurchaseProof(proof, true);
  row.settlement.order.refunds = [{ source: 'STRIPE', amountPence: 1,
    allocations: [{ orderItemId: row.orderItemId, canceledQuantity }],
    resolution: { providerRefundId: fact.id, status: status === 'succeeded' ? 'SUCCEEDED' : 'FAILED', evidence: { proof, refund: fact } },
  }] as unknown as PurchasedEdition['settlement']['order']['refunds'];
  return proof;
}
it('validates Stripe canonical proofs without provider I/O or trusting only a paid label', () => {
  stripePurchase(); expect(purchasedEditionView(row, row.buyerId).access).toBe('AVAILABLE');
  row.settlement.order.paymentAttempts[0].providerAccountId = 'acct_other';
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
});
it.each(['succeeded', 'failed', 'canceled'] as const)('restores exact purchaser access after allocated canonical %s, without altering the edition', status => {
  resolvedPurchaseRefund(status);
  expect(purchasedEditionView(row, row.buyerId).access).toBe('AVAILABLE');
  expect(requirePurchasedArtifact(row, row.buyerId, 'print').artifact.id).toBe(row.printArtifactId);
});
it('requires the exact reviewed fingerprint for a succeeded or failed refund, not merely a cleared label', () => {
  const proof = resolvedPurchaseRefund();
  row.settlement.order.paymentEvents = [];
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
  publishPurchaseProof(proof, true);
  row.settlement.order.paymentEvents[0].data = { fingerprint: 'a'.repeat(64) };
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
});
it.each(['missing', 'pending', 'amount', 'charge', 'status', 'vanished', 'duplicate', 'review', 'settlement'] as const)
('does not restore %s refund evidence even with a fresh review', fault => {
  const proof = structuredClone(resolvedPurchaseRefund());
  if (fault === 'missing') row.settlement.order.refunds = [];
  if (fault === 'pending') proof.refunds[0].status = 'pending';
  if (fault === 'amount') proof.refunds[0].amountMinor++;
  if (fault === 'charge') proof.refunds[0].chargeId = 'ch_foreign';
  if (fault === 'status') proof.refunds[0].status = 'failed';
  if (fault === 'vanished') proof.refunds = [];
  if (fault === 'duplicate') proof.refunds.push({ ...proof.refunds[0] });
  if (fault === 'review') proof.reviewReasons = ['synthetic-mismatch'];
  if (fault === 'settlement') row.settlement.evidence = { proof: { ...proof, paymentIntentId: 'pi_foreign' } } as unknown as Prisma.JsonValue;
  publishPurchaseProof(proof, true);
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
});
it.each(['under_review', 'lost', 'unknown'] as const)('an explicit review cannot waive a %s dispute beside an allocated refund', status => {
  const proof = resolvedPurchaseRefund();
  proof.disputes = [{ id: 'dp_synthetic', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status }];
  publishPurchaseProof(proof, true);
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
});
it.each(['vanished', 'won'] as const)('retains a durable dispute loss hold after %s provider evidence', fault => {
  const proof = stripePurchase();
  proof.disputes = fault === 'won' ? [{ id: 'dp_recorded', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'won' }] : [];
  publishPurchaseProof(proof, true);
  row.settlement.order.disputeLosses = [{ allocations: [{ orderItemId: row.orderItemId, canceledQuantity: 0 }] }] as unknown as PurchasedEdition['settlement']['order']['disputeLosses'];
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
  row.version.safetyState = { versionId: row.versionId, suspended: true, revision: 1, updatedAt: new Date() };
  expect(purchasedEditionView(row, row.buyerId).access).toBe('CONTENT_HOLD');
  row.settlement.order.disputeLosses[0].allocations[0].canceledQuantity = 1;
  expect(purchasedEditionView(row, row.buyerId).access).toBe('REVOKED');
});
it('fails closed when durable loss history was not loaded', () => {
  delete (row.settlement.order as Partial<PurchasedEdition['settlement']['order']>).disputeLosses;
  expect(purchasedEditionView(row, row.buyerId).access).toBe('PAYMENT_HOLD');
});
it('stops streaming when a durable dispute loss appears even under a cleared header', async () => {
  stripePurchase();
  const result = await response(); const reader = result.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(0, 10)));
  row.settlement.order.disputeLosses = [{ allocations: [{ orderItemId: row.orderItemId, canceledQuantity: 0 }] }] as unknown as PurchasedEdition['settlement']['order']['disputeLosses'];
  await expect(reader.read()).rejects.toThrow('PDF transfer failed');
  expect(outcomes()).toEqual(['STREAM_STARTED', 'FAILED']);
});
it('revokes a canceled digital license and preserves a separate content suspension', () => {
  resolvedPurchaseRefund('succeeded', 1);
  expect(purchasedEditionView(row, row.buyerId).access).toBe('REVOKED');
  resolvedPurchaseRefund(); row.version.safetyState = { versionId: row.versionId, suspended: true, revision: 1, updatedAt: new Date() };
  expect(purchasedEditionView(row, row.buyerId).access).toBe('CONTENT_HOLD');
});
it('stops restored-refund streaming when a new canonical refund appears mid-transfer', async () => {
  const proof = resolvedPurchaseRefund();
  const result = await response(); const reader = result.body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array(bytes.subarray(0, 10)));
  proof.refunds.push({ id: 're_new', chargeId: 'ch_synthetic', amountMinor: 1, currency: 'GBP', status: 'pending' });
  publishPurchaseProof(proof);
  await expect(reader.read()).rejects.toThrow('PDF transfer failed'); expect(source.destroyed).toBe(true);
  expect(outcomes()).toEqual(['STREAM_STARTED', 'FAILED']);
});
// M11: an injected safe storage failure must name a responder and document the
// recovery, and the emitted record must not reproduce the failing message.
const emittedRecords = () => vi.mocked(console.error).mock.calls.map(([line]) => JSON.parse(String(line)));
it('names a responder and the AI-outage recovery when retained storage is unreachable', async () => {
  const canary = 'do-not-retain@example.invalid';
  mocks.head.mockRejectedValue(Object.assign(new Error(`storage rejected ${canary}`), { name: 'StorageUnavailable' }));
  const result = await response();
  expect(result.status).toBe(503);
  // The durable audit row is the correlation anchor, and it reaches the caller.
  expect(result.headers.get('x-correlation-id')).toBe('download-request');
  const records = emittedRecords();
  expect(records.map(record => record.event)).toEqual(['purchased-download-unavailable']);
  const [failure] = records;
  expect(failure).toMatchObject({ severity: 'error', responder: 'storage-oncall', correlationId: 'download-request',
    context: { entitlementId: 'purchased-moon', status: 503, failure: { errorName: 'StorageUnavailable' } } });
  // An AI generation outage must not be read as an unsellable stored edition.
  expect(failure.recovery).toContain('AI generation outage does not make an already-qualified stored PDF unsellable');
  expect(JSON.stringify(records)).not.toContain(canary);
  expect(outcomes()).toEqual(['FAILED']);
});
it('reports an unwritable download audit as an incident, never as a completed transfer', async () => {
  mocks.head.mockRejectedValue(new Error('synthetic storage fault'));
  mocks.event.mockRejectedValue(new Error('synthetic audit fault'));
  const result = await response();
  expect(result.status).toBe(503);
  const records = emittedRecords();
  const audit = records.find(record => record.event === 'purchased-download-audit-unavailable');
  expect(audit).toMatchObject({ severity: 'error', responder: 'storage-oncall', correlationId: 'download-request' });
  expect(audit.recovery).toContain('never treat a missing audit row as a completed transfer');
  expect(records.some(record => record.event === 'purchased-download-unavailable')).toBe(true);
});
