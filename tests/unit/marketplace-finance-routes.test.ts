import { beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { GET as earnings } from '@/app/api/marketplace/earnings/route';
import { GET as finance, POST as action } from '@/app/api/admin/marketplace/finance/route';
import { MarketplaceAdminRequired } from '@/lib/marketplace/control';
import { SubmissionError } from '@/lib/editor/submission-store';
import { AUTH_CAPABILITIES, capabilitiesForAction, type ProtectedSurface } from '@/lib/auth/capabilities';

const m = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), transaction: vi.fn(), author: vi.fn(),
  overview: vi.fn(), order: vi.fn(), adminAuthor: vi.fn(), reserveRefund: vi.fn(), resolveRefund: vi.fn(), issue: vi.fn(),
  reconcile: vi.fn(), external: vi.fn(), reconcileOrder: vi.fn(), policy: vi.fn(), release: vi.fn(), reservePayout: vi.fn(), physical: vi.fn(), constraints: vi.fn(),
  unknown: vi.fn(), payoutResult: vi.fn(), requireAdmin: vi.fn(), loss: vi.fn(), cancel: vi.fn(), checkoutRequest: vi.fn(), checkoutRecover: vi.fn() }));
// Elevation itself cannot be exercised for real in this lane: it needs a live
// session-registry row, a stored credential and a genuine WebAuthn assertion,
// which only the integration lane provides. What IS real here is the
// server-owned action-to-capability map, so a branch added to the route without
// a capability entry still fails closed, and the per-action denial cases below
// are driven by that map rather than by a hand-written allowlist.
const elevation = vi.hoisted(() => ({ session: true, fresh: true, capabilities: new Set<string>() }));
vi.mock('@/lib/marketplace/step-up-guard', async () => {
  const { SubmissionError: Base } = await vi.importActual<typeof import('@/lib/editor/submission-store')>('@/lib/editor/submission-store');
  const { capabilitiesForAction } = await vi.importActual<typeof import('@/lib/auth/capabilities')>('@/lib/auth/capabilities');
  class StepUpRequiredError extends Base {
    constructor(message = 'Confirm with your passkey to continue with this action') { super(403, message); }
  }
  class CapabilityDeniedError extends Base {
    constructor(message = 'You are not authorized for this action') { super(403, message); }
  }
  const admission = async (surface: ProtectedSurface, requested: string | null | undefined) => {
    if (!elevation.session || !elevation.fresh) throw new StepUpRequiredError();
    const required = capabilitiesForAction(surface, requested);
    if (required === null || required.some(capability => !elevation.capabilities.has(capability))) {
      throw new CapabilityDeniedError();
    }
    return {
      principalId: 'governed-principal', capabilities: required,
      session: { sessionId: 'registered-session', userId: 'signed-in', privileged: true,
        authenticatedAt: new Date(), expiresAt: new Date(Date.now() + 3_600_000),
        passwordEpoch: 1, sessionEpoch: 1, recoveryEpoch: 0 },
      elevation: { elevationId: 'fresh-elevation', credentialRecordId: 'credential',
        issuedAt: new Date(), expiresAt: new Date(Date.now() + 900_000) },
      environment: 'LOCAL' as const,
    };
  };
  return {
    StepUpRequiredError,
    CapabilityDeniedError,
    requireElevatedCapability: async (input: { surface: ProtectedSurface; action: string | null | undefined }) =>
      admission(input.surface, input.action),
    reassertElevatedAuthorization: async (_tx: unknown, _authorization: unknown, surface: ProtectedSurface, requested: string | null | undefined) =>
      { await admission(surface, requested); },
    reassertElevatedAuthorizationNow: async (_authorization: unknown, surface: ProtectedSurface, requested: string | null | undefined) =>
      { await admission(surface, requested); },
    elevatedRefusalResponse: (error: unknown) =>
      error instanceof Base ? Response.json({ error: error.message }, { status: error.status }) : null,
    consumePrivilegedMutationLimit: async () => undefined,
    privilegedFloodKey: () => 'ip:untrusted',
    resolveActorSession: async () => null,
  };
});
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined }), headers: async () => new Headers() }));
vi.mock('@/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: m.user }, $transaction: m.transaction } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: m.rate }));
vi.mock('@/lib/marketplace/finance-readers', () => ({ financePageSchema: z.coerce.number().int().min(1).max(10000),
  authorEarnings: m.author, adminFinanceOverview: m.overview, adminOrderFinance: m.order, adminAuthorFinance: m.adminAuthor }));
vi.mock('@/lib/marketplace/refunds', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/refunds')>('@/lib/marketplace/refunds'),
  reserveMarketplaceRefund: m.reserveRefund, resolveMarketplaceRefund: m.resolveRefund,
}));
vi.mock('@/lib/marketplace/refund-dispatch', () => ({ issueMarketplaceRefund: m.issue,
  reconcileMarketplaceRefund: m.reconcile, reconcileExternalMarketplaceRefund: m.external }));
vi.mock('@/lib/marketplace/commissions', () => ({ recordCommissionPolicy: m.policy, releaseDigitalCommission: m.release, releasePhysicalCommission: m.physical,
  reserveAuthorPayout: m.reservePayout, recordUnknownPayout: m.unknown, resolveAuthorPayout: m.payoutResult }));
vi.mock('@/lib/marketplace/publications', () => ({ requirePublicationAdmin: m.requireAdmin }));
vi.mock('@/lib/orders/payment-reconciliation', () => ({ recordAdminReconciliation: m.reconcileOrder }));
vi.mock('@/lib/marketplace/dispute-loss', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/dispute-loss')>('@/lib/marketplace/dispute-loss'),
  reconcileMarketplaceDisputeLoss: m.loss,
}));
vi.mock('@/lib/marketplace/cancellations', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/cancellations')>('@/lib/marketplace/cancellations'),
  requestMarketplaceCancellation: m.cancel,
}));
vi.mock('@/lib/marketplace/checkout-cancellations', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/checkout-cancellations')>('@/lib/marketplace/checkout-cancellations'),
  requestCheckoutCancellation: m.checkoutRequest, recoverCheckoutCancellation: m.checkoutRecover,
}));
const tx = { marker: 'finance-transaction', $executeRawUnsafe: m.constraints };
let inside = false;
const get = (query = '') => new Request(`http://localhost/api/admin/marketplace/finance${query}`);
const post = (body: unknown) => new Request('http://localhost/api/admin/marketplace/finance', { method: 'POST', body: JSON.stringify(body) });
const refundData = { requestKey: 'retained-original-key', reason: 'Reviewed original financial terms',
  lines: [{ orderItemId: 'original-item', grossPence: 3, canceledQuantity: 0 }], shippingPence: 1 };
const payoutData = { requestKey: 'retained-original-key', amountPence: '123' };
beforeEach(() => {
  Object.values(m).forEach(mock => mock.mockReset()); inside = false;
  m.auth.mockResolvedValue({ user: { id: 'signed-in', role: 'ADMIN' } });
  m.user.mockResolvedValue({ id: 'signed-in', role: 'ADMIN' }); m.rate.mockResolvedValue({ allowed: true });
  elevation.session = true; elevation.fresh = true; elevation.capabilities = new Set<string>(AUTH_CAPABILITIES);
  m.transaction.mockImplementation(async work => { inside = true; try { return await work(tx); } finally { inside = false; } });
  m.author.mockResolvedValue({ earnedPence: '9007199254740993123', entries: [], page: 1 });
  m.overview.mockResolvedValue({ refunds: [], payouts: [], policies: [], page: 1 });
  m.order.mockResolvedValue({ id: 'original-order', remainingShippingPence: '42' });
  m.adminAuthor.mockResolvedValue({ author: { id: 'selected-author' }, earnings: { earnedPence: '123' } });
  m.reserveRefund.mockResolvedValue({ refund: { id: 'refund', resolution: null, providerRequest: { secret: 'never-spread' } }, created: true });
  m.resolveRefund.mockResolvedValue({ resolution: { id: 'resolution', status: 'SUCCEEDED', evidence: 'never-spread' }, created: true });
  m.reservePayout.mockResolvedValue({ payout: { id: 'payout', resolution: null, payloadDigest: 'never-spread' }, created: false });
  m.payoutResult.mockResolvedValue({ resolution: { id: 'result', status: 'PAID', externalReference: 'never-spread' }, created: true });
  m.cancel.mockResolvedValue({ cancellation: { id: 'intent', kind: 'PAID_REFUND_REQUESTED', refundId: 'linked-refund', payloadDigest: 'never-spread', refund: { providerRequest: 'never-spread' } }, created: true });
  m.unknown.mockResolvedValue({ id: 'observation' }); m.policy.mockResolvedValue({ id: 'policy' });
  m.release.mockResolvedValue({ release: { id: 'release', amountPence: BigInt(10) }, created: true });
  m.physical.mockResolvedValue({ release: { id: 'physical-release', amountPence: BigInt(10), physicalDeliveryEventId: 'delivery-proof' }, created: true });
  m.constraints.mockResolvedValue(0);
  m.issue.mockImplementation(async () => { expect(inside).toBe(false); return { refundId: 'refund', status: 'RECONCILE' }; });
  m.reconcile.mockImplementation(async () => { expect(inside).toBe(false); return { resolution: { id: 'result', status: 'SUCCEEDED', evidence: 'never-spread' }, created: true }; });
  m.external.mockImplementation(async () => { expect(inside).toBe(false); return { refund: { id: 'external', resolution: { status: 'SUCCEEDED' }, providerRequest: 'never-spread' }, created: true }; });
  m.reconcileOrder.mockImplementation(async () => { expect(inside).toBe(false); });
  m.loss.mockImplementation(async () => { expect(inside).toBe(false); return { loss: { id: 'loss', evidence: 'never-spread', allocations: ['never-spread'] }, created: true }; });
  // Defaults so the per-branch admission matrix can reach a 200 without
  // restating every service result; individual cases still override them.
  m.checkoutRequest.mockResolvedValue({ request: { id: 'retained-request', orderId: 'original-order', resolution: null }, created: true });
  m.checkoutRecover.mockResolvedValue({ id: 'retained-request', orderId: 'original-order', status: 'PENDING_RECOVERY', created: false });
});
function privateResponse(response: Response) {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
}
it.each([earnings, finance])('requires fresh identity and private errors for GET %#', async handler => {
  m.auth.mockResolvedValue(null); const response = await handler(get());
  expect(response.status).toBe(401); privateResponse(response); expect(m.transaction).not.toHaveBeenCalled();
  m.auth.mockResolvedValue({ user: { id: 'deleted', role: 'ADMIN' } }); m.user.mockResolvedValue(null);
  expect((await handler(get())).status).toBe(401);
});
it('ignores stale admin session roles on every finance operation', async () => {
  m.user.mockResolvedValue({ id: 'signed-in', role: 'USER' });
  expect((await finance(get())).status).toBe(403);
  const response = await action(post({ action: 'ISSUE_REFUND', refundId: 'refund', confirmed: true }));
  expect(response.status).toBe(403); privateResponse(response); expect(m.issue).not.toHaveBeenCalled();
});
it('scopes earnings to the authenticated author and preserves decimal-string aggregates', async () => {
  m.user.mockResolvedValue({ id: 'signed-in', role: 'USER' });
  const response = await earnings(get('?page=2'));
  expect(response.status).toBe(200); privateResponse(response);
  expect(m.author).toHaveBeenCalledWith(tx, 'signed-in', 2);
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  expect((await response.json()).earnedPence).toBe('9007199254740993123');
});
it.each(['?authorId=foreign', '?page=0', '?page=10001', '?page=1&page=2', '?orderId=foreign', '?page=1.5'])('rejects earnings filter %s', async query => {
  const response = await earnings(get(query)); expect(response.status).toBe(400); privateResponse(response);
  expect(m.author).not.toHaveBeenCalled();
});
it.each(['?orderId=one&authorId=two', '?orderId=one&orderId=two', '?authorId=one&authorId=two', '?page=1&page=2', '?extra=1', '?page=-1'])('rejects ambiguous admin query %s', async query => {
  expect((await finance(get(query))).status).toBe(400); expect(m.transaction).not.toHaveBeenCalled();
});
it.each([
  ['', 'overview', ['signed-in', 1]], ['?orderId=original-order&page=2', 'order', ['signed-in', 'original-order', 2]],
  ['?authorId=selected-author&page=3', 'adminAuthor', ['signed-in', 'selected-author', 3]],
] as const)('dispatches consistent private finance read %s', async (query, target, args) => {
  const response = await finance(get(query)); expect(response.status).toBe(200); privateResponse(response);
  expect(m[target]).toHaveBeenCalledWith(tx, ...args);
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
});
it('preserves inside-transaction role revocation and sanitized failure responses', async () => {
  m.overview.mockRejectedValue(new MarketplaceAdminRequired());
  expect((await finance(get())).status).toBe(403);
  m.reserveRefund.mockRejectedValue(new SubmissionError(409, 'Original request is unresolved'));
  const response = await action(post({ action: 'RESERVE_REFUND', confirmed: true, orderId: 'original-order', data: refundData }));
  expect(response.status).toBe(409); privateResponse(response);
});
it.each([
  { action: 'ISSUE_REFUND', refundId: 'refund' }, { action: 'ISSUE_REFUND', refundId: 'refund', confirmed: false },
  { action: 'ISSUE_REFUND', refundId: 'refund', confirmed: true, extra: 'unreviewed' },
  { action: 'RESERVE_REFUND', confirmed: true, orderId: 'order', data: { ...refundData, lines: [...refundData.lines, ...refundData.lines] } },
  { action: 'RESERVE_REFUND', confirmed: true, orderId: 'order', data: { ...refundData, shippingPence: 0.5 } },
  { action: 'RESERVE_PAYOUT', confirmed: true, authorId: 'author', data: { ...payoutData, amountPence: 123 } },
  { action: 'PAYOUT_UNKNOWN', confirmed: true, payoutId: 'payout', explanation: 'short' },
  { action: 'PAYOUT_RESULT', confirmed: true, payoutId: 'payout', data: { status: 'PAID', paidAt: null } },
  { action: 'POLICY', confirmed: true, data: { evidenceReference: 'No invented duration' } },
])('rejects unconfirmed or noncanonical finance mutation %#', async body => {
  const response = await action(post(body)); expect(response.status).toBe(400); privateResponse(response);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.issue).not.toHaveBeenCalled();
});
it('rejects oversized and malformed envelopes before finance services', async () => {
  expect((await action(new Request(get().url, { method: 'POST', body: '{' }))).status).toBe(400);
  expect((await action(new Request(get().url, { method: 'POST', body: '{}', headers: { 'Content-Length': '65537' } }))).status).toBe(413);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('reserves refunds under transaction with exact original terms and whitelisted result', async () => {
  const body = { action: 'RESERVE_REFUND', confirmed: true, orderId: 'original-order', data: refundData };
  const response = await action(post(body));
  expect(m.reserveRefund).toHaveBeenCalledWith(tx, 'signed-in', 'original-order', refundData);
  expect(await response.json()).toEqual({ id: 'refund', status: 'RESERVED', created: true });
  await action(post(body)); expect(m.reserveRefund.mock.calls[1]).toEqual(m.reserveRefund.mock.calls[0]);
});
it.each(['UNPAID_CLOSED', 'PAID_REFUND_REQUESTED'] as const)('dispatches confirmed %s cancellation without provider calls or private evidence', async kind => {
  const data = kind === 'UNPAID_CLOSED' ? { kind, requestKey: refundData.requestKey, reason: refundData.reason }
    : { kind, ...refundData, lines: [{ ...refundData.lines[0], canceledQuantity: 1 }] };
  const body = { action: 'CANCEL_ORDER', confirmed: true, orderId: 'original-order', data };
  const refundId = kind === 'PAID_REFUND_REQUESTED' ? 'linked-refund' : null;
  m.cancel.mockImplementation(async () => {
    expect(inside).toBe(true);
    return { cancellation: { id: 'intent', kind, refundId, payloadDigest: 'never-spread', refund: { providerRequest: 'never-spread' } }, created: true };
  });
  const response = await action(post(body)); expect(response.status).toBe(200); privateResponse(response);
  expect(m.cancel).toHaveBeenCalledWith(tx, 'signed-in', 'original-order', data);
  expect(await response.json()).toEqual({ id: 'intent', status: kind, refundId, created: true });
  expect(m.issue).not.toHaveBeenCalled(); expect(m.reconcileOrder).not.toHaveBeenCalled();
  await action(post(body)); expect(m.cancel.mock.calls[1]).toEqual(m.cancel.mock.calls[0]);
});
it('rejects noncanonical cancellation, quantity-free refunds and duplicate allocations before services', async () => {
  const data = { kind: 'PAID_REFUND_REQUESTED', ...refundData, lines: [{ ...refundData.lines[0], canceledQuantity: 1 }] };
  const body = { action: 'CANCEL_ORDER', confirmed: true, orderId: 'original-order', data };
  for (const invalid of [{ ...body, confirmed: false }, { ...body, status: 'CANCELLED' },
    { ...body, data: { ...data, lines: refundData.lines } }, { ...body, data: { ...data, lines: [...data.lines, ...data.lines] } },
    { ...body, data: { ...data, lines: [{ ...data.lines[0], grossPence: 0 }], shippingPence: 0 } },
    { ...body, data: { ...data, kind: 'UNPAID_CLOSED' } }, { ...body, data: { ...data, requestKey: 'short' } }]) {
    const response = await action(post(invalid)); expect(response.status).toBe(400); privateResponse(response);
  }
  expect(m.cancel).not.toHaveBeenCalled(); expect(m.transaction).not.toHaveBeenCalled();
});
it('preserves cancellation role revocation, holds, throttling and private conflict responses', async () => {
  const body = { action: 'CANCEL_ORDER', confirmed: true, orderId: 'original-order', data: {
    kind: 'UNPAID_CLOSED', requestKey: 'original-cancellation-key', reason: 'Reviewed unstarted cancellation' } };
  m.user.mockResolvedValueOnce({ id: 'signed-in', role: 'USER' }); expect((await action(post(body))).status).toBe(403);
  m.rate.mockResolvedValueOnce({ allowed: false }); expect((await action(post(body))).status).toBe(429);
  expect(m.cancel).not.toHaveBeenCalled();
  m.cancel.mockRejectedValueOnce(new MarketplaceAdminRequired()); expect((await action(post(body))).status).toBe(403);
  m.cancel.mockRejectedValueOnce(new SubmissionError(409, 'Recover started or ambiguous checkout requests separately.'));
  const held = await action(post(body)); expect(held.status).toBe(409); privateResponse(held);
});
it('reserves a permanent checkout fence without provider effects and with redacted exact replay', async () => {
  const data = { requestKey: 'original-checkout-key', reason: 'Reviewed started checkout cancellation' };
  m.checkoutRequest.mockImplementation(async () => {
    expect(inside).toBe(true); return { request: { id: 'retained-request', orderId: 'original-order', resolution: null,
      attemptSnapshot: 'never-spread', payloadDigest: 'never-spread' }, created: true };
  });
  const body = { action: 'REQUEST_CHECKOUT_CANCELLATION', confirmed: true, orderId: 'original-order', data };
  const result = await action(post(body)); expect(result.status).toBe(200); privateResponse(result);
  expect(await result.json()).toEqual({ id: 'retained-request', orderId: 'original-order', status: 'PENDING_RECOVERY', created: true });
  expect(m.checkoutRequest).toHaveBeenCalledWith(tx, 'signed-in', 'original-order', data);
  await action(post(body)); expect(m.checkoutRequest.mock.calls[1]).toEqual(m.checkoutRequest.mock.calls[0]);
  expect(m.checkoutRecover).not.toHaveBeenCalled(); expect(m.reconcileOrder).not.toHaveBeenCalled(); expect(m.issue).not.toHaveBeenCalled();
});
it.each(['PENDING_RECOVERY', 'CLOSED_UNPAID', 'PAYMENT_WON'])('explicitly recovers retained checkout request with %s result outside route transactions', async status => {
  m.checkoutRecover.mockImplementation(async () => { expect(inside).toBe(false);
    return { id: 'retained-request', orderId: 'original-order', status, created: false, evidence: 'never-spread' }; });
  const body = { action: 'RECOVER_CHECKOUT_CANCELLATION', confirmed: true, requestId: 'retained-request' };
  const result = await action(post(body)); expect(result.status).toBe(200); privateResponse(result);
  expect(await result.json()).toEqual({ id: 'retained-request', orderId: 'original-order', status, created: false });
  expect(m.checkoutRecover).toHaveBeenCalledWith('retained-request', 'signed-in'); expect(m.transaction).not.toHaveBeenCalled();
  for (const invalid of [{ ...body, confirmed: false }, { ...body, confirmed: undefined }, { ...body, orderId: 'foreign' },
    { ...body, evidence: {} }, { ...body, requestId: '' }]) expect((await action(post(invalid))).status).toBe(400);
  expect(m.checkoutRecover).toHaveBeenCalledTimes(1);
});
it('preserves recovery role revocation, foreign identity, unknown provider errors and throttling', async () => {
  const body = { action: 'RECOVER_CHECKOUT_CANCELLATION', confirmed: true, requestId: 'retained-request' };
  m.user.mockResolvedValueOnce({ id: 'signed-in', role: 'USER' }); expect((await action(post(body))).status).toBe(403);
  m.rate.mockResolvedValueOnce({ allowed: false }); expect((await action(post(body))).status).toBe(429);
  expect(m.checkoutRecover).not.toHaveBeenCalled();
  m.checkoutRecover.mockRejectedValueOnce(new MarketplaceAdminRequired()); expect((await action(post(body))).status).toBe(403);
  m.checkoutRecover.mockRejectedValueOnce(new SubmissionError(404, 'Checkout cancellation request not found')); expect((await action(post(body))).status).toBe(404);
  m.checkoutRecover.mockRejectedValueOnce(new Error('private provider payload'));
  const failed = await action(post(body)); expect(failed.status).toBe(500); privateResponse(failed);
  expect(JSON.stringify(await failed.json())).not.toContain('private provider payload');
});
it('keeps payout replay identity and never spreads bigint records or evidence', async () => {
  const response = await action(post({ action: 'RESERVE_PAYOUT', confirmed: true, authorId: 'author', data: payoutData }));
  expect(m.reservePayout).toHaveBeenCalledWith(tx, 'signed-in', 'author', payoutData);
  expect(await response.json()).toEqual({ id: 'payout', status: 'RESERVED', created: false });
  const released = await action(post({ action: 'RELEASE_DIGITAL', confirmed: true, orderItemId: 'item', policyId: 'policy' }));
  expect(await released.json()).toEqual({ id: 'release', status: 'RELEASED', created: true });
});
it('strict physical release binds explicit policy and proof, redacts evidence and completes under READ COMMITTED', async () => {
  const body = { action: 'RELEASE_PHYSICAL', confirmed: true, orderItemId: 'physical-item', policyId: 'selected-policy', physicalDeliveryEventId: 'delivery-proof' };
  const result = await action(post(body)); expect(result.status).toBe(200); privateResponse(result);
  expect(await result.json()).toEqual({ id: 'physical-release', status: 'RELEASED', created: true });
  expect(m.physical).toHaveBeenCalledWith(tx, 'signed-in', 'physical-item', 'selected-policy', 'delivery-proof');
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  expect(m.constraints).toHaveBeenCalledWith('SET CONSTRAINTS ALL IMMEDIATE');
  await action(post(body)); expect(m.physical.mock.calls[1]).toEqual(m.physical.mock.calls[0]);
  for (const extra of [{ confirmed: false }, { physicalDeliveryEventId: undefined }, { physicalDeliveryEventId: '' },
    { policyId: '' }, { physicalHoldDays: 0 }, { operatorId: 'forged' }, { amountPence: '10' }]) {
    expect((await action(post({ ...body, ...extra }))).status).toBe(400);
  }
  expect(m.physical).toHaveBeenCalledTimes(2); expect(m.issue).not.toHaveBeenCalled();
  m.physical.mockRejectedValueOnce(new MarketplaceAdminRequired()); expect((await action(post(body))).status).toBe(403);
  m.constraints.mockRejectedValueOnce(new Error('Incomplete durable finance evidence'));
  const incomplete = await action(post(body)); expect(incomplete.status).toBe(500); privateResponse(incomplete);
});
it('separates provider issuance, canonical refund resolution and external accounting from outer transactions', async () => {
  const issued = await action(post({ action: 'ISSUE_REFUND', confirmed: true, refundId: 'refund' }));
  expect(await issued.json()).toEqual({ refundId: 'refund', status: 'RECONCILE' });
  const resolved = await action(post({ action: 'RECONCILE_REFUND', confirmed: true, refundId: 'refund' }));
  expect(await resolved.json()).toEqual({ id: 'result', status: 'SUCCEEDED', created: true });
  const data = { providerRefundId: 're_observed', fingerprint: 'a'.repeat(64), reason: 'Reviewed money already returned', allocation: { mode: 'FULL' } };
  const external = await action(post({ action: 'EXTERNAL_REFUND', confirmed: true, orderId: 'original-order', data }));
  expect(await external.json()).toEqual({ id: 'external', status: 'SUCCEEDED', created: true });
  expect(m.external).toHaveBeenCalledWith('original-order', 'signed-in', data);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.issue).toHaveBeenCalledTimes(1);
});
it('requires a confirmed strict dispute-loss envelope and returns only the retained identity', async () => {
  const data = { providerDisputeId: 'dp_original', fingerprint: 'a'.repeat(64), reason: 'Reviewed original dispute loss', allocation: { mode: 'FULL' } };
  const body = { action: 'DISPUTE_LOSS', confirmed: true, orderId: 'original-order', data };
  const response = await action(post(body)); privateResponse(response);
  expect(await response.json()).toEqual({ id: 'loss', status: 'RECORDED', created: true });
  expect(m.loss).toHaveBeenCalledWith('original-order', 'signed-in', data); expect(m.transaction).not.toHaveBeenCalled();
  const invalid = [ { ...body, confirmed: false }, { ...body, evidence: {} },
    { ...body, data: { ...data, providerDisputeId: 're_not_dispute' } }, { ...body, data: { ...data, fingerprint: 'stale' } },
    { ...body, data: { ...data, reason: 'short' } }, { ...body, data: { ...data, currency: 'EUR' } },
    { ...body, data: { ...data, allocation: { mode: 'ITEMS', lines: [...refundData.lines, ...refundData.lines], shippingPence: 0 } } } ];
  for (const value of invalid) expect((await action(post(value))).status).toBe(400);
  expect(m.loss).toHaveBeenCalledTimes(1);
});
it('keeps dispute-loss authorization, stale facts, throttling and provider errors private', async () => {
  const body = { action: 'DISPUTE_LOSS', confirmed: true, orderId: 'original-order', data: { providerDisputeId: 'dp_original',
    fingerprint: 'a'.repeat(64), reason: 'Reviewed original dispute loss', allocation: { mode: 'FULL' } } };
  m.user.mockResolvedValueOnce({ id: 'signed-in', role: 'USER' }); expect((await action(post(body))).status).toBe(403);
  m.rate.mockResolvedValueOnce({ allowed: false }); expect((await action(post(body))).status).toBe(429);
  expect(m.loss).not.toHaveBeenCalled();
  m.loss.mockRejectedValueOnce(new MarketplaceAdminRequired()); expect((await action(post(body))).status).toBe(403);
  m.loss.mockRejectedValueOnce(new SubmissionError(409, 'Payment facts changed.'));
  const stale = await action(post(body)); expect(stale.status).toBe(409); privateResponse(stale);
  m.loss.mockRejectedValueOnce(new Error('private provider credentials and payload'));
  const failed = await action(post(body)); expect(failed.status).toBe(500); privateResponse(failed);
  expect(JSON.stringify(await failed.json())).not.toMatch(/credentials|payload|provider/);
});
it('fences legacy or revoked admin orders before canonical order reconciliation', async () => {
  m.order.mockRejectedValueOnce(new SubmissionError(404, 'Settled marketplace order not found'));
  const body = { action: 'RECONCILE_ORDER', confirmed: true, orderId: 'legacy-order' };
  expect((await action(post(body))).status).toBe(404); expect(m.reconcileOrder).not.toHaveBeenCalled();
  m.requireAdmin.mockRejectedValueOnce(new MarketplaceAdminRequired());
  expect((await action(post(body))).status).toBe(403); expect(m.reconcileOrder).not.toHaveBeenCalled();
  expect((await action(post({ ...body, orderId: 'original-order' }))).status).toBe(200);
  expect(m.reconcileOrder).toHaveBeenCalledWith('original-order', 'signed-in');
});
it('preflights unpaid marketplace recovery under fresh authorization before provider reconciliation', async () => {
  const orderId = 'unpaid-marketplace-order';
  m.requireAdmin.mockImplementation(async () => { expect(inside).toBe(true); });
  m.order.mockImplementation(async (client, operatorId, selectedOrderId) => {
    expect(inside).toBe(true); expect(client).toBe(tx);
    expect(operatorId).toBe('signed-in'); expect(selectedOrderId).toBe(orderId);
    expect(m.requireAdmin).toHaveBeenCalledWith(tx, 'signed-in');
    return { id: orderId, status: 'PENDING_PAYMENT', source: null, unpaidCancellationSafe: false };
  });
  m.reconcileOrder.mockImplementation(async (selectedOrderId, operatorId) => {
    expect(inside).toBe(false); expect(m.order).toHaveBeenCalledOnce();
    expect(selectedOrderId).toBe(orderId); expect(operatorId).toBe('signed-in');
  });
  const body = { action: 'RECONCILE_ORDER', confirmed: true, orderId };
  const response = await action(post(body)); expect(response.status).toBe(200); privateResponse(response);
  expect(await response.json()).toEqual({ id: orderId, status: 'RECONCILED' });
  expect(m.reconcileOrder).toHaveBeenCalledOnce(); expect(m.cancel).not.toHaveBeenCalled(); expect(m.issue).not.toHaveBeenCalled();
});
it('records confirmed manual results and unknown observations without issuing money', async () => {
  const data = { status: 'SUCCEEDED', reference: 'Actual reconciled transfer' };
  const response = await action(post({ action: 'MANUAL_REFUND_RESULT', confirmed: true, refundId: 'refund', data }));
  expect(m.resolveRefund).toHaveBeenCalledWith(tx, 'signed-in', 'refund', { source: 'MANUAL', confirmed: true, ...data });
  expect(await response.json()).toEqual({ id: 'resolution', status: 'SUCCEEDED', created: true });
  const unknown = await action(post({ action: 'PAYOUT_UNKNOWN', confirmed: true, payoutId: 'payout', explanation: 'Transfer outcome needs reconciliation' }));
  expect(await unknown.json()).toEqual({ id: 'observation', status: 'RESERVED' });
  const paid = { status: 'PAID', paidAt: '2026-01-02T12:00:00Z', externalReference: 'verified-transfer', explanation: 'Actual transfer reconciled' };
  const result = await action(post({ action: 'PAYOUT_RESULT', confirmed: true, payoutId: 'payout', data: paid }));
  expect(m.payoutResult).toHaveBeenCalledWith(tx, 'signed-in', 'payout', { confirmed: true, ...paid });
  expect(await result.json()).toEqual({ id: 'result', status: 'PAID', created: true });
  expect(m.issue).not.toHaveBeenCalled();
});
it.each([earnings, finance])('rate-limits private finance reads %#', async handler => {
  m.rate.mockResolvedValue({ allowed: false }); const response = await handler(get());
  expect(response.status).toBe(429); privateResponse(response); expect(m.transaction).not.toHaveBeenCalled();
});

// Authorization is per action branch, not per route: every finance action needs
// both an allowed case and a denied case, and the denial must happen before any
// service runs.
const FINANCE_BRANCHES = [
  ['CANCEL_ORDER', { action: 'CANCEL_ORDER', confirmed: true, orderId: 'original-order',
    data: { kind: 'UNPAID_CLOSED', requestKey: 'original-cancellation-key', reason: 'Reviewed unstarted cancellation' } }, 'FINANCIAL_EXECUTION'],
  ['REQUEST_CHECKOUT_CANCELLATION', { action: 'REQUEST_CHECKOUT_CANCELLATION', confirmed: true, orderId: 'original-order',
    data: { requestKey: 'original-checkout-key', reason: 'Reviewed started checkout cancellation' } }, 'FINANCIAL_EXECUTION'],
  ['RECOVER_CHECKOUT_CANCELLATION', { action: 'RECOVER_CHECKOUT_CANCELLATION', confirmed: true, requestId: 'retained-request' }, 'FINANCIAL_EXECUTION'],
  ['RESERVE_REFUND', { action: 'RESERVE_REFUND', confirmed: true, orderId: 'original-order', data: refundData }, 'FINANCIAL_APPROVAL'],
  ['ISSUE_REFUND', { action: 'ISSUE_REFUND', confirmed: true, refundId: 'refund' }, 'FINANCIAL_EXECUTION'],
  ['RECONCILE_REFUND', { action: 'RECONCILE_REFUND', confirmed: true, refundId: 'refund' }, 'FINANCIAL_EXECUTION'],
  ['EXTERNAL_REFUND', { action: 'EXTERNAL_REFUND', confirmed: true, orderId: 'original-order',
    data: { providerRefundId: 're_observed', fingerprint: 'a'.repeat(64), reason: 'Reviewed money already returned', allocation: { mode: 'FULL' } } }, 'FINANCIAL_EXECUTION'],
  ['DISPUTE_LOSS', { action: 'DISPUTE_LOSS', confirmed: true, orderId: 'original-order',
    data: { providerDisputeId: 'dp_original', fingerprint: 'a'.repeat(64), reason: 'Reviewed original dispute loss', allocation: { mode: 'FULL' } } }, 'FINANCIAL_EXECUTION'],
  ['MANUAL_REFUND_RESULT', { action: 'MANUAL_REFUND_RESULT', confirmed: true, refundId: 'refund',
    data: { status: 'SUCCEEDED', reference: 'Actual reconciled transfer' } }, 'FINANCIAL_EXECUTION'],
  ['RECONCILE_ORDER', { action: 'RECONCILE_ORDER', confirmed: true, orderId: 'original-order' }, 'FINANCIAL_EXECUTION'],
  ['POLICY', { action: 'POLICY', confirmed: true,
    data: { digitalHoldDays: 7, physicalHoldDays: 14, evidenceReference: 'Reviewed policy evidence' } }, 'FINANCIAL_APPROVAL'],
  ['RELEASE_DIGITAL', { action: 'RELEASE_DIGITAL', confirmed: true, orderItemId: 'item', policyId: 'policy' }, 'FINANCIAL_APPROVAL'],
  ['RELEASE_PHYSICAL', { action: 'RELEASE_PHYSICAL', confirmed: true, orderItemId: 'physical-item', policyId: 'selected-policy',
    physicalDeliveryEventId: 'delivery-proof' }, 'FINANCIAL_APPROVAL'],
  ['RESERVE_PAYOUT', { action: 'RESERVE_PAYOUT', confirmed: true, authorId: 'author', data: payoutData }, 'FINANCIAL_APPROVAL'],
  ['PAYOUT_UNKNOWN', { action: 'PAYOUT_UNKNOWN', confirmed: true, payoutId: 'payout',
    explanation: 'Transfer outcome needs reconciliation' }, 'FINANCIAL_EXECUTION'],
  ['PAYOUT_RESULT', { action: 'PAYOUT_RESULT', confirmed: true, payoutId: 'payout',
    data: { status: 'PAID', externalReference: 'verified-transfer', explanation: 'Actual transfer reconciled', paidAt: '2026-01-02T12:00:00Z' } }, 'FINANCIAL_EXECUTION'],
] as const;

const EFFECTS = [m.issue, m.reconcile, m.external, m.loss, m.reconcileOrder, m.reserveRefund, m.resolveRefund,
  m.policy, m.release, m.physical, m.reservePayout, m.unknown, m.payoutResult, m.cancel, m.checkoutRequest,
  m.checkoutRecover, m.requireAdmin, m.order, m.adminAuthor, m.overview, m.author];
const noEffect = () => expect(EFFECTS.some(effect => effect.mock.calls.length > 0)).toBe(false);

it('maps every finance branch to exactly its required capability and denies unmapped actions', () => {
  for (const [name, , capability] of FINANCE_BRANCHES) {
    expect(capabilitiesForAction('marketplace/finance', name)).toEqual([capability]);
  }
  expect(capabilitiesForAction('marketplace/finance', 'NOT_A_REAL_ACTION')).toBeNull();
  expect(capabilitiesForAction('marketplace/finance', null)).toBeNull();
});

it.each(FINANCE_BRANCHES)('admits %s with a fresh elevation and its required capability', async (_name, body) => {
  const response = await action(post(body));
  expect(response.status).toBe(200); privateResponse(response);
});

it.each(FINANCE_BRANCHES)('refuses %s when the elevation is not fresh', async (_name, body) => {
  elevation.fresh = false;
  const response = await action(post(body));
  expect(response.status).toBe(403); privateResponse(response); noEffect();
});

it.each(FINANCE_BRANCHES)('refuses %s without a registered session', async (_name, body) => {
  elevation.session = false;
  const response = await action(post(body));
  expect(response.status).toBe(403); privateResponse(response); noEffect();
});

it.each(FINANCE_BRANCHES)('refuses %s when its required capability is not granted', async (_name, body, capability) => {
  elevation.capabilities = new Set<string>(AUTH_CAPABILITIES.filter(entry => entry !== capability));
  const response = await action(post(body));
  expect(response.status).toBe(403); privateResponse(response); noEffect();
});

it('refuses a finance action when the elevation lapses between admission and the mutation', async () => {
  // The reassert inside the transaction is the last boundary before the effect.
  // The elevation is live at route entry and lapses immediately before the
  // transaction body, so the action must still be withheld.
  m.transaction.mockImplementationOnce(async work => {
    elevation.fresh = false; inside = true;
    try { return await work(tx); } finally { inside = false; }
  });
  const response = await action(post({ action: 'RESERVE_REFUND', confirmed: true, orderId: 'original-order', data: refundData }));
  expect(response.status).toBe(403); privateResponse(response);
  expect(m.reserveRefund).not.toHaveBeenCalled();
});
