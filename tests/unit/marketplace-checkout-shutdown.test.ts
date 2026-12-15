import { readFileSync } from 'node:fs';
import { Prisma, type Order, type PaymentAttempt } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { assessShutdownClosure, inspectShutdownAttempts } from '@/lib/marketplace/checkout-shutdown';
import { suspendMarketplaceCheckout } from '@/lib/marketplace/checkout-shutdown-fence';
import { previewShutdownExpiry, reserveShutdownExpiry } from '@/lib/marketplace/checkout-shutdown-expiry';
import { executeShutdownExpiry, recoverShutdownExpiry } from '@/lib/marketplace/checkout-shutdown-expiry-runs';
import { requestCheckoutShutdownResumption, reviewCheckoutShutdownIncident } from '@/lib/marketplace/checkout-shutdown-incident-review';
import { assessSyntheticCheckoutDiscovery, collectSyntheticCheckoutDiscovery } from '@/lib/marketplace/checkout-discovery-evidence';
import type { CheckoutClosure } from '@/lib/orders/checkout-cancellation-provider';
import * as stripe from '@/lib/stripe';

vi.mock('@/lib/stripe', async original => ({ ...await original<typeof import('@/lib/stripe')>(),
  getStripeClient: vi.fn(), createCheckoutSession: vi.fn(), expireCheckoutSession: vi.fn(), retrieveStripeAccountContext: vi.fn(),
}));

const now = new Date('2026-01-01T12:00:00.000Z');
const target = { formats: ['PHYSICAL'], accountId: 'acct_shutdown_test', livemode: false };
const order: Pick<Order, 'id' | 'origin' | 'expectedMinorAmount' | 'currency'> = {
  id: 'order-one', origin: 'MARKETPLACE', expectedMinorAmount: 2740, currency: 'GBP',
};
function attempt(): PaymentAttempt {
  const idempotencyKey = 'synthetic-checkout-attempt', id = 'attempt-one';
  const providerRequest = stripe.buildMarketplaceCheckoutRequest({ orderId: order.id, attemptId: id, amountMinor: 2740, idempotencyKey });
  return { id, orderId: order.id, idempotencyKey, sequence: 1, createdAt: now, updatedAt: now,
    requestStartedAt: now, sessionId: 'cs_test', paymentIntentId: null, expectedMinorAmount: 2740, currency: 'GBP',
    status: 'OPEN', livemode: false, providerAccountId: target.accountId, failureCode: null, providerSnapshot: null,
    providerRequest: JSON.parse(JSON.stringify(providerRequest)) };
}
function closure(): CheckoutClosure {
  return { attemptId: 'attempt-one', sessionId: 'cs_test', paymentIntentId: null, sessionStatus: 'open',
    sessionPaymentStatus: 'unpaid', intentStatus: null, recoveryEnabled: false,
    financialProof: { attemptId: 'attempt-one', sessionId: 'cs_test', paymentIntentId: null, accountId: target.accountId,
      expectedAccountId: target.accountId, expectedLivemode: false, livemode: false, currency: 'GBP',
      expectedMinorAmount: 2740, amountMinor: 2740, status: 'OPEN', receivedMinor: 0, refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] } };
}
function inventoryRow(id = 'attempt-one') {
  return { ...attempt(), id, orderStatus: 'PENDING_PAYMENT', paymentState: 'UNPAID', paymentRevision: 4,
    paymentHold: false, settlementRecorded: false, permanentCancellation: false, unresolvedWebhook: false,
    formats: ['DIGITAL', 'PHYSICAL'], dispatchCount: BigInt(1), initialDispatches: BigInt(1), unfinishedDispatches: BigInt(0),
    unknownDispatches: BigInt(0), dispatchConflict: false, firstDispatchAt: now, lastDispatchAt: now,
    url: 'https://checkout.invalid/private', buyerEmail: 'private@example.invalid' };
}
function localDb(rows: unknown[], role = 'ADMIN') {
  const mock = { user: { findUnique: vi.fn().mockResolvedValue({ role }) },
    $queryRaw: vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) =>
      args[0].join('').includes('WITH page') ? rows : [{ id: 'operator' }]), $executeRaw: vi.fn() };
  return { mock, tx: mock as unknown as Prisma.TransactionClient };
}
function expectNoProvider() {
  for (const effect of [stripe.getStripeClient, stripe.createCheckoutSession, stripe.expireCheckoutSession, stripe.retrieveStripeAccountContext]) {
    expect(effect).not.toHaveBeenCalled();
  }
}

function discoveryFixture() {
  const { accountId, livemode } = target;
  const scope = { incidentId: 'incident-one', generation: '5', accountId, livemode, formats: ['PHYSICAL'] };
  const basisDigest = 'a'.repeat(64), requestDigest = 'b'.repeat(64);
  const storedOrder = { id: order.id, formats: ['PHYSICAL', 'DIGITAL'], sealed: true, sessionId: 'cs_test',
    amountMinor: 2740, currency: 'GBP' };
  const retainedAttempt = { id: 'attempt-one', orderId: storedOrder.id, accountId: accountId as string | null, livemode,
    sessionId: storedOrder.sessionId as string | null, paymentIntentId: null as string | null, started: true, status: 'OPEN',
    requestDigest, providerStateDigest: null, amountMinor: storedOrder.amountMinor, currency: storedOrder.currency };
  const result = { id: 'result-one', outcome: 'OBSERVED', sessionId: storedOrder.sessionId as string | null };
  const dispatch = { id: 'dispatch-one', attemptId: retainedAttempt.id, accountId, livemode, requestDigest, initial: true,
    result: result as typeof result | null };
  const session = { id: storedOrder.sessionId, paymentIntentId: null as string | null, livemode, origin: 'MARKETPLACE',
    metadataOrderId: storedOrder.id, metadataAttemptId: retainedAttempt.id as string | null, clientReferenceId: storedOrder.id,
    mode: 'payment', status: 'expired', paymentStatus: 'unpaid', amountMinor: storedOrder.amountMinor, currency: storedOrder.currency };
  const page = (sessions = [session], hasMore = false, startingAfter: string | null = null) =>
    ({ accountId, livemode, startingAfter, result: 'PAGE', hasMore, sessions });
  const local = { scope: { ...scope }, basisDigest: basisDigest as string | null, counts: { orders: 1, attempts: 1, dispatches: 1 },
    orders: [storedOrder], attempts: [retainedAttempt], dispatches: [dispatch] };
  const listing = { version: 1, scope: { ...scope }, basisDigest, pages: [page()] };
  return { local, listing, page, session, retainedAttempt, storedOrder, dispatch };
}

const noDiscoveryAuthority = { evidence: 'SYNTHETIC_ONLY', discoveryVerified: false,
  absenceProven: false, closureProven: false, resumptionAuthorized: false };

describe('synthetic account-wide checkout discovery evidence', () => {
  it('follows the cursor chain, keeps an affected mixed basket whole, and quarantines unrelated objects', () => {
    const { local, listing, session, page } = discoveryFixture();
    const unknown = { ...session, id: 'cs_unmatched', metadataAttemptId: null, metadataOrderId: 'other-order', origin: 'OTHER' };
    listing.pages = [page([unknown], true), page([session], false, unknown.id)];
    const result = assessSyntheticCheckoutDiscovery(local, listing);
    expect(result).toMatchObject({ ...noDiscoveryAuthority, coverage: 'PAGINATED', transcriptDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      findings: [{ attemptId: 'attempt-one', orderId: order.id, formats: ['DIGITAL', 'PHYSICAL'], disposition: 'CANONICAL_REVIEW_REQUIRED' }],
      reviewSessionIds: ['cs_unmatched'] });
    expect(result.blockers).toContain('UNMATCHED_OR_CONTRADICTORY_SESSIONS');
    expectNoProvider();
  });

  it.each(['incidentId', 'generation', 'accountId', 'livemode', 'formats'] as const)('rejects mismatched incident %s', field => {
    const { local, listing } = discoveryFixture();
    const altered = { incidentId: 'other-incident', generation: '6', accountId: 'acct_other', livemode: true, formats: ['DIGITAL'] };
    const result = assessSyntheticCheckoutDiscovery(local, { ...listing, scope: { ...listing.scope, [field]: altered[field] } });
    expect(result).toMatchObject({ ...noDiscoveryAuthority, coverage: 'NOT_EVALUATED', transcriptDigest: null,
      blockers: expect.arrayContaining(['INCIDENT_SCOPE_MISMATCH']) });
  });

  it.each(['missing-page', 'wrong-cursor', 'premature-terminal', 'empty-continuation', 'duplicate', 'failure', 'account', 'mode', 'over-bound'])
    ('does not qualify %s pagination', fault => {
      const { local, listing, session, page } = discoveryFixture();
      const orphan = { ...session, id: 'cs_orphan' };
      const first = page([session], true), last = page([orphan], false, session.id);
      const variants = { 'missing-page': [first], 'wrong-cursor': [first, page([orphan], false, 'cs_wrong')],
        'premature-terminal': [page(), last], 'empty-continuation': [first, page([], false, session.id)],
        duplicate: [first, page([session], false, session.id)], failure: [first, { result: 'FAILED', startingAfter: session.id,
          accountId: listing.scope.accountId, livemode: listing.scope.livemode }],
        account: [first, { ...last, accountId: 'acct_wrong' }], mode: [first, { ...last, livemode: true }],
        'over-bound': Array.from({ length: 101 }, () => first) };
      const result = assessSyntheticCheckoutDiscovery(local, { ...listing, pages: variants[fault as keyof typeof variants] });
      expect(result).toMatchObject({ ...noDiscoveryAuthority, coverage: fault === 'over-bound' ? 'NOT_EVALUATED' : 'INCOMPLETE', transcriptDigest: null });
    });

  it('keeps a known missing session visible even when the terminal first page is empty', () => {
    const { local, listing, page } = discoveryFixture();
    const result = assessSyntheticCheckoutDiscovery(local, { ...listing, pages: [page([])] });
    expect(result).toMatchObject({ ...noDiscoveryAuthority, coverage: 'EMPTY', transcriptDigest: null,
      findings: [expect.objectContaining({ disposition: 'SESSION_NOT_LISTED' })],
      blockers: expect.arrayContaining(['EMPTY_LISTING_NOT_ABSENCE']) });
  });

  it('rejects a stale census after a late result even though dispatch counts did not change', () => {
    const { local, listing, dispatch } = discoveryFixture();
    const retainedResult = dispatch.result;
    dispatch.result = null;
    const before = assessSyntheticCheckoutDiscovery(local, listing);
    expect(before.findings[0].disposition).toBe('DISPATCH_REVIEW_REQUIRED');
    dispatch.result = retainedResult;
    local.basisDigest = 'c'.repeat(64);
    const stale = assessSyntheticCheckoutDiscovery(local, listing);
    expect(stale).toMatchObject({ ...noDiscoveryAuthority, transcriptDigest: null,
      blockers: expect.arrayContaining(['LOCAL_BASIS_CHANGED_OR_UNAVAILABLE']) });
    const fresh = assessSyntheticCheckoutDiscovery(local, { ...listing, basisDigest: local.basisDigest });
    expect(fresh.findings[0].disposition).toBe('CANONICAL_REVIEW_REQUIRED');
    expect(fresh.transcriptDigest).not.toBe(before.transcriptDigest);
    expect(fresh.resumptionAuthorized).toBe(false);
  });

  it('requires the exact dispatch scope and frozen request, and does not accept an unknown result', () => {
    const { local, listing, dispatch } = discoveryFixture();
    for (const changes of [{ accountId: 'acct_other' }, { livemode: true }, { requestDigest: 'd'.repeat(64) },
      { initial: false }, { result: { ...dispatch.result!, outcome: 'UNKNOWN' } },
      { result: { ...dispatch.result!, sessionId: 'cs_wrong' } }]) {
      expect(assessSyntheticCheckoutDiscovery({ ...local, dispatches: [{ ...dispatch, ...changes }] }, listing)).toMatchObject({
        ...noDiscoveryAuthority, reviewSessionIds: ['cs_test'], findings: [expect.objectContaining({ disposition: 'DISPATCH_REVIEW_REQUIRED' })],
      });
    }
  });

  it('quarantines a known session also claimed by a different dispatch', () => {
    const { local, listing, dispatch, retainedAttempt } = discoveryFixture();
    const other = { ...retainedAttempt, id: 'attempt-other', sessionId: 'cs_other', accountId: 'acct_other' };
    local.attempts.push(other);
    local.dispatches.push({ ...dispatch, id: 'dispatch-other', attemptId: other.id, result: { ...dispatch.result!, id: 'result-other' } });
    local.counts.attempts++;
    local.counts.dispatches++;
    expect(assessSyntheticCheckoutDiscovery(local, listing)).toMatchObject({ ...noDiscoveryAuthority, reviewSessionIds: ['cs_test'],
      findings: [expect.objectContaining({ attemptId: retainedAttempt.id, disposition: 'IDENTITY_REVIEW_REQUIRED' }),
        expect.objectContaining({ attemptId: other.id, disposition: 'IDENTITY_REVIEW_REQUIRED' })] });
  });

  it('rejects an unavailable census, a missing attempt or dispatch, or an excluded order', () => {
    const { local, listing, storedOrder } = discoveryFixture();
    for (const changed of [{ ...local, basisDigest: null }, { ...local, attempts: [] }, { ...local, dispatches: [] },
      { ...local, orders: [{ ...storedOrder, formats: ['DIGITAL'] }] }]) {
      expect(assessSyntheticCheckoutDiscovery(changed, listing)).toMatchObject({ ...noDiscoveryAuthority, coverage: 'NOT_EVALUATED', transcriptDigest: null });
    }
  });

  it('keeps never-dispatched attempts and orders with unbound sessions in the local review', () => {
    const { local, listing, storedOrder, retainedAttempt } = discoveryFixture();
    const unbound = { ...storedOrder, id: 'unknown-order', sessionId: 'cs_unknown', sealed: false, formats: [] };
    const neverDispatched = { ...retainedAttempt, id: 'attempt-unissued', orderId: unbound.id, accountId: null, sessionId: null,
      started: false, status: 'PREPARED' };
    local.orders.push(unbound);
    local.attempts.push(neverDispatched);
    local.counts.orders++;
    local.counts.attempts++;
    const result = assessSyntheticCheckoutDiscovery(local, listing);
    expect(result).toMatchObject({ ...noDiscoveryAuthority,
      findings: [expect.objectContaining({ disposition: 'CANONICAL_REVIEW_REQUIRED' }),
        { attemptId: neverDispatched.id, orderId: unbound.id, formats: [], disposition: 'NO_RECORDED_DISPATCH' }],
      blockers: expect.arrayContaining(['UNCLASSIFIED_ORDERS', 'UNBOUND_ORDER_SESSION']) });
    local.orders.reverse();
    local.attempts.reverse();
    expect(assessSyntheticCheckoutDiscovery(local, listing)).toEqual(result);
  });

  it('does not bind a missing session ID from metadata alone or pick one of multiple candidates', () => {
    const { local, listing, page, session, retainedAttempt } = discoveryFixture();
    const alsoClaimsAttempt = { ...session, id: 'cs_second' };
    expect(assessSyntheticCheckoutDiscovery(local, { ...listing, pages: [page([session, alsoClaimsAttempt])] })).toMatchObject({
      ...noDiscoveryAuthority, reviewSessionIds: ['cs_second', 'cs_test'], findings: [expect.objectContaining({ disposition: 'IDENTITY_REVIEW_REQUIRED' })],
    });
    retainedAttempt.sessionId = null;
    expect(assessSyntheticCheckoutDiscovery(local, listing)).toMatchObject({ ...noDiscoveryAuthority, reviewSessionIds: ['cs_test'],
      findings: [expect.objectContaining({ disposition: 'IDENTITY_REVIEW_REQUIRED' })] });
  });

  it('quarantines contradictory scope, terms, references, and shared intent claims', () => {
    const { local, listing, session, page, retainedAttempt } = discoveryFixture();
    const evaluate = (sessions: (typeof session)[]) => assessSyntheticCheckoutDiscovery(local, { ...listing, pages: [page(sessions)] });
    for (const changes of [{ amountMinor: 2739 }, { currency: 'EUR' }, { clientReferenceId: 'other-order' },
      { metadataOrderId: 'other-order' }, { metadataAttemptId: null }, { origin: 'OTHER' }, { livemode: true }, { mode: 'subscription' }]) {
      expect(evaluate([{ ...session, ...changes }])).toMatchObject({ ...noDiscoveryAuthority, reviewSessionIds: ['cs_test'],
        findings: [expect.objectContaining({ disposition: 'IDENTITY_REVIEW_REQUIRED' })] });
    }
    retainedAttempt.paymentIntentId = 'pi_known';
    const known = { ...session, paymentIntentId: 'pi_known' };
    expect(evaluate([{ ...known, paymentIntentId: null }]).reviewSessionIds).toEqual(['cs_test']);
    expect(evaluate([known, { ...known, id: 'cs_other', metadataAttemptId: null }]).reviewSessionIds).toEqual(['cs_other', 'cs_test']);
  });

  it('rejects raw provider data and does not expose payable URLs in diagnostics', () => {
    const { local, listing, page, session } = discoveryFixture();
    const raw = { ...session, url: 'https://checkout.invalid/payable', customer: 'buyer@example.invalid' };
    const result = assessSyntheticCheckoutDiscovery(local, { ...listing, pages: [page([raw])] });
    expect(result).toMatchObject({ ...noDiscoveryAuthority, transcriptDigest: null, blockers: expect.arrayContaining(['INVALID_EVIDENCE']) });
    expect(JSON.stringify(result)).not.toMatch(/checkout\.invalid|example\.invalid/);
  });
});

describe('synthetic read-only checkout discovery collection', () => {
  function fixture() {
    const sample = discoveryFixture();
    const readPage = vi.fn<(input: { startingAfter: string | null; limit: number }, signal: AbortSignal) => Promise<unknown>>()
      .mockResolvedValue(sample.page());
    type Grant = { scope: unknown; readPage: typeof readPage };
    const authorizeRead = vi.fn<() => Promise<Grant | null>>().mockResolvedValue({ scope: sample.local.scope, readPage });
    const readLocalReview = vi.fn<() => Promise<unknown>>().mockResolvedValue(sample.local);
    const collect = (scope: unknown = sample.local.scope) => collectSyntheticCheckoutDiscovery('operator', scope, { authorizeRead, readLocalReview });
    return { ...sample, authorizeRead, readLocalReview, readPage, collect };
  }

  it('collects cursor-linked pages serially between two same-scope censuses and emits only synthetic findings', async () => {
    const { collect, local, listing, page, session, authorizeRead, readPage, readLocalReview } = fixture();
    const orphan = { ...session, id: 'cs_unknown', metadataAttemptId: null, origin: 'OTHER' };
    const first = page([orphan], true), last = page([session], false, orphan.id);
    readPage.mockResolvedValueOnce(first).mockResolvedValueOnce(last);
    expect(await collect()).toEqual(assessSyntheticCheckoutDiscovery(local, { ...listing, pages: [first, last] }));
    expect(authorizeRead).toHaveBeenCalledExactlyOnceWith({ operatorId: 'operator', scope: local.scope }, expect.any(AbortSignal));
    expect(readLocalReview).toHaveBeenCalledTimes(2);
    expect(readLocalReview).toHaveBeenNthCalledWith(1, local.scope, expect.any(AbortSignal));
    expect(readLocalReview).toHaveBeenNthCalledWith(2, local.scope, expect.any(AbortSignal));
    expect(readPage).toHaveBeenNthCalledWith(1, { startingAfter: null, limit: 100 }, expect.any(AbortSignal));
    expect(readPage).toHaveBeenNthCalledWith(2, { startingAfter: orphan.id, limit: 100 }, expect.any(AbortSignal));
    const [preflight, reread] = readLocalReview.mock.invocationCallOrder;
    const calls = [authorizeRead.mock.invocationCallOrder[0], preflight, ...readPage.mock.invocationCallOrder, reread];
    expect(calls).toEqual([...calls].sort((a, b) => a - b));
    expectNoProvider();
  });

  it('rejects invalid requests and denied or differently scoped grants before any census or page reads', async () => {
    const { collect, local, authorizeRead, readPage, readLocalReview } = fixture();
    expect((await collect({ ...local.scope, startingAfter: 'cs_skip' })).blockers).toContain('INVALID_DISCOVERY_REQUEST');
    expect(authorizeRead).not.toHaveBeenCalled();
    authorizeRead.mockResolvedValueOnce(null).mockResolvedValueOnce({ scope: { ...local.scope, livemode: true }, readPage });
    for (let index = 0; index < 2; index++) {
      expect(await collect()).toMatchObject({ ...noDiscoveryAuthority, transcriptDigest: null,
        blockers: expect.arrayContaining(['DISCOVERY_NOT_AUTHORIZED']) });
    }
    expect(readLocalReview).not.toHaveBeenCalled();
    expect(readPage).not.toHaveBeenCalled();
  });

  it('does not list for an unavailable, out-of-scope, or incomplete initial census', async () => {
    const { collect, local, readPage, readLocalReview } = fixture();
    readLocalReview.mockResolvedValueOnce({ ...local, basisDigest: null })
      .mockResolvedValueOnce({ ...local, scope: { ...local.scope, generation: '6' } })
      .mockResolvedValueOnce({ ...local, dispatches: [] });
    for (const blocker of ['LOCAL_REVIEW_UNAVAILABLE', 'INCIDENT_SCOPE_MISMATCH', 'LOCAL_PROJECTION_INCOMPLETE_OR_CONFLICTING']) {
      expect(await collect()).toMatchObject({ ...noDiscoveryAuthority, transcriptDigest: null, blockers: expect.arrayContaining([blocker]) });
    }
    expect(readPage).not.toHaveBeenCalled();
  });

  it.each(['scope', 'basis', 'projection'] as const)('discards completed pages after a local %s change', async change => {
    const { collect, local, page, readPage, readLocalReview } = fixture();
    readPage.mockImplementationOnce(async () => {
      if (change === 'scope') local.scope.generation = '6';
      if (change === 'basis') local.basisDigest = 'c'.repeat(64);
      if (change === 'projection') local.dispatches[0].result = null;
      return page();
    });
    expect(await collect(structuredClone(local.scope))).toMatchObject({ ...noDiscoveryAuthority, transcriptDigest: null, findings: [],
      blockers: expect.arrayContaining([change === 'scope' ? 'INCIDENT_SCOPE_MISMATCH' : 'LOCAL_BASIS_CHANGED_OR_UNAVAILABLE']) });
    expect(readLocalReview).toHaveBeenCalledTimes(2);
  });

  it('stops on a repeated object or a failed read without retrying or publishing a partial listing', async () => {
    const { collect, page, session, readPage, readLocalReview } = fixture();
    readPage.mockResolvedValueOnce(page([session], true)).mockResolvedValueOnce(page([session], true, session.id));
    expect(await collect()).toMatchObject({ ...noDiscoveryAuthority, coverage: 'INCOMPLETE', transcriptDigest: null,
      blockers: expect.arrayContaining(['DUPLICATE_SESSION']) });
    expect(readPage).toHaveBeenCalledTimes(2);
    readPage.mockClear().mockResolvedValueOnce(page([session], true)).mockRejectedValueOnce(new Error('private provider detail'));
    const failed = await collect();
    expect(failed).toMatchObject({ ...noDiscoveryAuthority, coverage: 'INCOMPLETE', transcriptDigest: null,
      blockers: expect.arrayContaining(['PROVIDER_PAGE_FAILED']) });
    expect(JSON.stringify(failed)).not.toContain('private provider detail');
    expect(readPage).toHaveBeenCalledTimes(2);
    expect(readLocalReview).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('never reads a 101st page (terminal page: %s)', async terminal => {
    const { collect, page, session, readPage, readLocalReview } = fixture();
    let count = 0;
    readPage.mockImplementation(async ({ startingAfter }) => page([{ ...session, id: `cs_page_${++count}` }],
      !terminal || count < 100, startingAfter));
    const result = await collect();
    expect(readPage).toHaveBeenCalledTimes(100);
    expect(result).toMatchObject({ ...noDiscoveryAuthority, coverage: terminal ? 'PAGINATED' : 'INCOMPLETE',
      transcriptDigest: terminal ? expect.any(String) : null });
    if (!terminal) expect(result.blockers).toContain('DISCOVERY_PAGE_LIMIT_EXCEEDED');
    expect(readLocalReview).toHaveBeenCalledTimes(terminal ? 2 : 1);
  });

  it('does not infer absence from an empty response even after rechecking the local census', async () => {
    const { collect, page, readPage, readLocalReview } = fixture();
    readPage.mockResolvedValueOnce(page([]));
    expect(await collect()).toMatchObject({ ...noDiscoveryAuthority, coverage: 'EMPTY', transcriptDigest: null,
      blockers: expect.arrayContaining(['EMPTY_LISTING_NOT_ABSENCE']) });
    expect(readLocalReview).toHaveBeenCalledTimes(2);
  });

  it('signals cancellation on deadline and ignores a page that resolves afterward', async () => {
    vi.useFakeTimers();
    try {
      const { collect, page, session, readPage, readLocalReview } = fixture();
      let respond!: (value: unknown) => void;
      readPage.mockImplementationOnce(() => new Promise(resolve => { respond = resolve; }));
      const pending = collect();
      await vi.advanceTimersByTimeAsync(0);
      expect(readPage).toHaveBeenCalledOnce();
      const signal = readPage.mock.calls[0][1];
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await pending).toMatchObject({ ...noDiscoveryAuthority, coverage: 'INCOMPLETE', transcriptDigest: null,
        blockers: expect.arrayContaining(['DISCOVERY_BUDGET_EXCEEDED']) });
      expect(signal.aborted).toBe(true);
      respond(page([session], true));
      await vi.advanceTimersByTimeAsync(0);
      expect(readLocalReview).toHaveBeenCalledOnce();
      expect(readPage).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});

describe('read-only shutdown inventory', () => {
  it('checks operator authority first, queries only scoped marketplace attempts, and displays mixed attempts whole', async () => {
    const { tx, mock } = localDb([inventoryRow()]);
    const result = await inspectShutdownAttempts(tx, 'operator', target);
    expect(result).toMatchObject({ evidence: 'LOCAL_ATTEMPTS_ONLY', target, next: null, items: [{
      formats: ['DIGITAL', 'PHYSICAL'], orderId: 'order-one', nextAction: 'CANONICAL_INSPECTION_REQUIRED',
      expectedMinorAmount: 2740, local: { status: 'OPEN', canonicalObservation: null }, accountBinding: 'MATCHED',
    }] });
    const [[lock], [query, ...params]] = mock.$queryRaw.mock.calls;
    expect(lock.join('')).toContain('FOR SHARE');
    expect(query.join('')).toContain(`o."origin" = 'MARKETPLACE'`);
    expect(query.join('')).toContain('i."format"::text = ANY(');
    expect(query.join('')).toContain('a."providerAccountId" IS NULL');
    expect(query.join('')).toContain('target."livemode"');
    expect(query.join('')).not.toMatch(/providerRequest|providerSnapshot|stripeSessionId|shippingSnapshot/i);
    expect(params).toEqual([['PHYSICAL'], false, target.accountId, target.accountId, false, Prisma.empty, 26]);
    expect(JSON.stringify(result)).not.toMatch(/checkout\.invalid|buyerEmail|private@example|idempotencyKey|providerRequest|providerSnapshot/);
    expect(mock.$executeRaw).not.toHaveBeenCalled();
    expectNoProvider();
  });
  it('keyset-paginates tied timestamps and rejects non-admins before reading attempts', async () => {
    const rows = Array.from({ length: 26 }, (_, index) => inventoryRow(`attempt-${String(26 - index).padStart(2, '0')}`));
    const { tx } = localDb(rows);
    const first = await inspectShutdownAttempts(tx, 'operator', target);
    expect(first.items).toHaveLength(25);
    expect(first.next).toEqual({ createdAt: now.toISOString(), attemptId: 'attempt-02' });
    const last = localDb([rows[25]]);
    const next = await inspectShutdownAttempts(last.tx, 'operator', { ...target, after: first.next });
    expect(next.items.map(row => row.attemptId)).toEqual(['attempt-01']);
    expect(next.next).toBeNull();
    const cursor = last.mock.$queryRaw.mock.calls[1].at(-2) as Prisma.Sql;
    expect(cursor.sql).toContain('AND (a."createdAt", a."id") <');
    expect(cursor.values).toEqual([now.toISOString().slice(0, -1), 'attempt-02']);
    const forbidden = localDb(rows, 'USER');
    await expect(inspectShutdownAttempts(forbidden.tx, 'operator', target)).rejects.toThrow();
    expect(forbidden.mock.$queryRaw).toHaveBeenCalledOnce();
  });
  it.each([
    [{ status: 'PREPARED', requestStartedAt: null, sessionId: null, providerAccountId: null, dispatchCount: BigInt(0), initialDispatches: BigInt(0) }, 'NO_RECORDED_DISPATCH'],
    [{ sessionId: null, providerAccountId: null }, 'REVIEW_IDENTITY'],
    [{ dispatchConflict: true }, 'REVIEW_IDENTITY'],
    [{ providerAccountId: 'acct_other', livemode: true }, 'REVIEW_IDENTITY'],
    [{ sessionId: null, unfinishedDispatches: BigInt(1) }, 'REVIEW_DISPATCH_EVIDENCE'],
    [{ unknownDispatches: BigInt(1) }, 'REVIEW_DISPATCH_EVIDENCE'],
    [{ initialDispatches: BigInt(0) }, 'REVIEW_DISPATCH_EVIDENCE'],
    [{ status: 'EXPIRED' }, 'CANONICAL_INSPECTION_REQUIRED'],
    [{ permanentCancellation: true }, 'PERMANENT_CANCELLATION_WORKFLOW'],
    [{ status: 'PROCESSING' }, 'PAYMENT_RECONCILIATION'],
    [{ paymentHold: true }, 'PAYMENT_RECONCILIATION'],
    [{ unresolvedWebhook: true }, 'PAYMENT_RECONCILIATION'],
    [{ settlementRecorded: true }, 'PAYMENT_RECONCILIATION'],
  ] as const)('does not infer a remote outcome from local facts %#', async (change, action) => {
    const { tx } = localDb([{ ...inventoryRow(), ...change }]);
    expect((await inspectShutdownAttempts(tx, 'operator', target)).items[0]).toMatchObject({ nextAction: action,
      local: { canonicalObservation: null } });
  });
  it.each([{ formats: [] }, { formats: ['PRODUCTION'] }, { accountId: 'cs_invalid' }, { livemode: 'false' },
    { after: { createdAt: 'yesterday', attemptId: 'attempt-one' } }, { sessionUrl: 'https://checkout.invalid' }])(
    'rejects invalid targets before DB or provider work %j', async change => {
      const { tx, mock } = localDb([]);
      await expect(inspectShutdownAttempts(tx, 'operator', { ...target, ...change })).rejects.toThrow();
      expect(mock.$queryRaw).not.toHaveBeenCalled();
      expectNoProvider();
    });
});

describe('durable shutdown cutover', () => {
  const request = { ...target, requestKey: 'synthetic-cutover', reason: 'Suspend during reviewed payment incident' };
  const row = { id: 'retained-incident', operatorId: 'operator', reason: request.reason, providerAccountId: request.accountId,
    livemode: false, formats: ['PHYSICAL'], generation: BigInt(2), createdAt: now };
  function incidentStore({ prior = false, role = 'ADMIN', fences = [{ format: 'PHYSICAL', incidentGeneration: null as bigint | null }] } = {}) {
    const db = { user: { findUnique: vi.fn().mockResolvedValue({ role }) }, $executeRaw: vi.fn(),
      $queryRaw: vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) => {
        const sql = args[0].join('');
        if (sql.includes('FROM "CheckoutShutdownIncident"')) return prior ? [row] : [];
        if (sql.includes('FROM "CheckoutShutdownFence"')) return fences;
        if (sql.includes('INSERT INTO "CheckoutShutdownIncident"')) return [row];
        return [{ id: 'operator' }];
      }) };
    return { db, tx: db as unknown as Prisma.TransactionClient };
  }
  it('records only a local suspension and directs follow-up to the account/mode inventory', async () => {
    const { tx, db } = incidentStore();
    const receipt = await suspendMarketplaceCheckout(tx, 'operator', request);
    expect(receipt).toEqual({ incidentId: row.id, created: true, cutoverAt: now.toISOString(), generation: '2',
      inventoryTarget: target, suspendedFormats: target.formats, previouslyIssuedSessionsMayRemainPayable: true });
    expect(db.$executeRaw.mock.calls[0][0].join('')).toContain('741010, 1');
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.$queryRaw.mock.invocationCallOrder[0]);
    expect(db.$queryRaw.mock.calls[0][0].join('')).toContain('FROM "User"');
    expect(db.$queryRaw.mock.calls[2][0].join('')).toContain('FOR SHARE');
    expect(db.$queryRaw.mock.calls[3].slice(2)).toEqual(['operator', request.requestKey, request.reason, target.accountId, false, target.formats]);
    expectNoProvider();
  });
  it('returns exact replay without restamping and rejects a changed scope or actor', async () => {
    const { tx, db } = incidentStore({ prior: true });
    await expect(suspendMarketplaceCheckout(tx, 'operator', request)).resolves.toMatchObject({ incidentId: row.id, created: false, generation: '2' });
    await expect(suspendMarketplaceCheckout(tx, 'operator', { ...request, livemode: true })).rejects.toMatchObject({ status: 409 });
    await expect(suspendMarketplaceCheckout(tx, 'different-operator', request)).rejects.toMatchObject({ status: 409 });
    expect(db.$queryRaw.mock.calls.every(([parts]) => !parts.join('').includes('INSERT INTO'))).toBe(true);
  });
  it('fails closed on non-admins, overlapping incidents, or a missing requested fence', async () => {
    const forbidden = incidentStore({ role: 'USER' });
    await expect(suspendMarketplaceCheckout(forbidden.tx, 'operator', request)).rejects.toThrow();
    expect(forbidden.db.$queryRaw).toHaveBeenCalledOnce();
    const overlap = incidentStore({ fences: [{ format: 'PHYSICAL', incidentGeneration: BigInt(1) }] });
    await expect(suspendMarketplaceCheckout(overlap.tx, 'operator', request)).rejects.toMatchObject({ status: 409 });
    const missing = incidentStore({ fences: [] });
    await expect(suspendMarketplaceCheckout(missing.tx, 'operator', request)).rejects.toMatchObject({ status: 503 });
    expect(missing.db.$queryRaw.mock.calls.every(([parts]) => !parts.join('').includes('INSERT INTO'))).toBe(true);
    expectNoProvider();
  });
  it('declares preexisting locking rows and SQL guards only for new marketplace admissions', () => {
    const sql = readFileSync('prisma/migrations/20261228120000_checkout_shutdown_fences/migration.sql', 'utf8');
    expect(sql).toContain(`INSERT INTO "CheckoutShutdownFence" ("format") VALUES ('DIGITAL'), ('PHYSICAL')`);
    expect(sql).toContain('ORDER BY "format" FOR SHARE');
    expect(sql).toContain('UPDATE "CheckoutShutdownFence" SET "incidentGeneration" = NEW."generation"');
    expect(sql).toContain('"CheckoutShutdownIncident_apply" AFTER INSERT');
    expect(sql).toContain('"CheckoutShutdownIncident_append_only" BEFORE UPDATE OR DELETE');
    expect(sql).toContain('"CheckoutQuote_00_checkout_shutdown" BEFORE INSERT ON "CheckoutQuote"');
    expect(sql).toContain('"Order_00_checkout_shutdown" BEFORE INSERT ON "Order"');
    expect(sql).toContain('BEFORE INSERT OR UPDATE OF "requestStartedAt", "providerAccountId" ON "PaymentAttempt"');
    expect(sql).toContain('"PaymentAttemptDispatch_00_checkout_shutdown" BEFORE INSERT ON "PaymentAttemptDispatch"');
    expect(sql).not.toContain('ON "PaymentAttemptDispatchResult"');
    expect(sql).not.toContain('ON "CheckoutCancellationRequest"');
  });
});

describe('local checkout expiry reservations', () => {
  const operatorId = 'operator';
  const selection = { incidentId: 'incident-one', attemptId: 'attempt-one' };
  const basis = { orderId: 'order-one', sessionId: 'cs_test', providerAccountId: target.accountId, livemode: false,
    formats: ['DIGITAL', 'PHYSICAL'], expectedMinorAmount: 2740, basisDigest: 'a'.repeat(64),
    snapshot: { providerRequest: 'must-not-be-in-receipt' } };
  const choice = { ...selection, requestKey: 'checkout-expiry-test', confirmedCount: 1, sessionId: basis.sessionId,
    accountId: basis.providerAccountId, formats: [...basis.formats].reverse(), livemode: false, basisDigest: basis.basisDigest };
  const saved = { ...selection, ...basis, operatorId, id: 'expiry-one', createdAt: now };
  const table = '"CheckoutShutdownExpiryReservation"';
  const basisSql = '"marketplace_shutdown_expiry_basis"';
  function fixture({ eligible = [basis], prior = false, duplicate = false, role = 'ADMIN' } = {}) {
    const db = { user: { findUnique: vi.fn().mockResolvedValue({ role }) }, $executeRaw: vi.fn(),
      $queryRaw: vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) => {
        const sql = args[0].join('');
        if (sql.includes(`FROM ${table}`)) return prior ? [saved] : [];
        if (sql.includes(`FROM ${basisSql}`)) return eligible;
        if (sql.includes(`INSERT INTO ${table}`)) return duplicate ? [] : [saved];
        return [{ id: operatorId }];
      }) };
    return { db, tx: db as unknown as Prisma.TransactionClient,
      writes: () => db.$queryRaw.mock.calls.filter(([query]) => query.join('').includes('INSERT INTO')) };
  }
  it('previews the entire basket without writing, exposing raw snapshots, or asserting provider eligibility', async () => {
    const { tx, db, writes } = fixture();
    const preview = await previewShutdownExpiry(tx, operatorId, selection);
    expect(preview).toEqual({ ...selection, orderId: basis.orderId, formats: basis.formats, expectedMinorAmount: 2740,
      currency: 'GBP', sessionId: basis.sessionId, accountId: basis.providerAccountId, livemode: false,
      basisDigest: basis.basisDigest, selectionCount: 1, evidence: 'LOCAL_SELECTION_ONLY', executionAuthorized: false });
    expect(db.$executeRaw.mock.calls[0][0].join('')).toContain('741010, 1');
    expect(db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(db.$queryRaw.mock.invocationCallOrder[0]);
    expect(writes()).toHaveLength(0); expectNoProvider();
  });
  it('retains a single confirmed selection without supplying trusted evidence from the caller', async () => {
    const { tx, writes } = fixture();
    await expect(reserveShutdownExpiry(tx, operatorId, choice)).resolves.toEqual({ purpose: 'RESERVATION_ONLY', ...selection,
      reservationId: saved.id, reservedAt: now.toISOString(), created: true, executionAuthorized: false });
    expect(writes()).toHaveLength(1);
    const [[query, id, ...bindings]] = writes();
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(query.join('')).not.toMatch(/snapshot|providerRequest|canonical/i);
    expect(bindings).toEqual([selection.incidentId, selection.attemptId, operatorId, choice.requestKey, basis.sessionId,
      basis.providerAccountId, false, basis.formats, 1, basis.basisDigest]);
    expectNoProvider();
  });
  it.each([{ formats: ['PHYSICAL'] }, { sessionId: 'cs_stale' }, { accountId: 'acct_other' }, { livemode: true }, { basisDigest: 'f'.repeat(64) }])(
    'rejects a stale or partially confirmed selection %j', async change => {
      const { tx, writes } = fixture();
      await expect(reserveShutdownExpiry(tx, operatorId, { ...choice, ...change })).rejects.toMatchObject({ status: 409 });
      expect(writes()).toHaveLength(0);
    });
  it.each([{ confirmedCount: 0 }, { confirmedCount: 2 }, { canonicalObservation: { expired: true } }, { sessionId: 'https://checkout.invalid/link' }])(
    'validates confirmation before taking any database locks %j', async change => {
      const { tx, db } = fixture();
      await expect(reserveShutdownExpiry(tx, operatorId, { ...choice, ...change })).rejects.toThrow();
      expect(db.$executeRaw).not.toHaveBeenCalled(); expect(db.$queryRaw).not.toHaveBeenCalled();
    });
  it('fails closed when the local basis no longer qualifies or another key already reserved this target', async () => {
    const unavailable = fixture({ eligible: [] });
    await expect(previewShutdownExpiry(unavailable.tx, operatorId, selection)).rejects.toMatchObject({ status: 409 });
    await expect(reserveShutdownExpiry(unavailable.tx, operatorId, choice)).rejects.toMatchObject({ status: 409 });
    expect(unavailable.writes()).toHaveLength(0);
    const duplicate = fixture({ duplicate: true });
    await expect(reserveShutdownExpiry(duplicate.tx, operatorId, choice)).rejects.toMatchObject({ status: 409 });
  });
  it('replays only the same authorized request, even when the local basis has changed', async () => {
    const { tx, db, writes } = fixture({ prior: true, eligible: [] });
    await expect(reserveShutdownExpiry(tx, operatorId, choice)).resolves.toMatchObject({ reservationId: saved.id, created: false,
      executionAuthorized: false });
    await expect(reserveShutdownExpiry(tx, 'another-admin', choice)).rejects.toMatchObject({ status: 409 });
    await expect(reserveShutdownExpiry(tx, operatorId, { ...choice, attemptId: 'another-attempt' })).rejects.toMatchObject({ status: 409 });
    expect(db.$queryRaw.mock.calls.every(([parts]) => !parts.join('').includes(basisSql))).toBe(true);
    expect(writes()).toHaveLength(0);
    const forbidden = fixture({ prior: true, role: 'USER' });
    await expect(reserveShutdownExpiry(forbidden.tx, operatorId, choice)).rejects.toThrow();
    expect(forbidden.db.$queryRaw).toHaveBeenCalledOnce(); expectNoProvider();
  });
  it('declares immutable reservations with SQL revalidation and a database-derived snapshot', () => {
    const sql = readFileSync('prisma/migrations/20261229120000_checkout_shutdown_expiry_reservations/migration.sql', 'utf8');
    expect(sql).toContain(`"CheckoutShutdownExpiryReservation_identity" BEFORE INSERT ON ${table}`);
    expect(sql).toContain(`"CheckoutShutdownExpiryReservation_append_only" BEFORE UPDATE OR DELETE ON ${table}`);
    expect(sql).toContain('"attemptId" TEXT NOT NULL UNIQUE REFERENCES "PaymentAttempt"');
    expect(sql).toContain(`ON ${table}("providerAccountId", "livemode", "sessionId")`);
    expect(sql).toContain('PERFORM "marketplace_finance_admin"(NEW."operatorId")');
    expect(sql).toContain('fence."incidentGeneration" IS DISTINCT FROM incident."generation"');
    expect(sql).toContain('FOR UPDATE OF o'); expect(sql).toContain('basket_formats && incident."formats"');
    expect(sql).toContain('r."outcome" IS DISTINCT FROM \'OBSERVED\'');
    expect(sql).toContain('"marketplace_checkout_dispatch_snapshot"(header."id")');
    expect(sql).toContain('NEW."snapshot" := basis."snapshot"');
    expect(sql).not.toMatch(/(UPDATE|DELETE FROM|INSERT INTO) "(Order|PaymentAttempt|CheckoutCancellationRequest|CheckoutShutdownFence)"/);
  });
});

describe('authorized expiry execution and read-only recovery', () => {
  const selection = { reservationId: 'reservation-one', incidentId: 'incident-one', attemptId: 'attempt-one',
    requestKey: 'execute-once', confirmedCount: 1, formats: ['DIGITAL', 'PHYSICAL'], basisDigest: 'a'.repeat(64),
    sessionId: 'cs_test', accountId: target.accountId, livemode: false };
  const expired = () => { const proof = closure(); proof.sessionStatus = 'expired'; proof.financialProof.status = 'EXPIRED'; return proof; };
  function fixture(options: { loseRunCommit?: boolean; loseDispatchCommit?: boolean; role?: 'USER' | 'ADMIN'; stale?: boolean } = {}) {
    const trace: string[] = [];
    const reservation = { ...selection, id: selection.reservationId, orderId: order.id, providerAccountId: selection.accountId };
    const runs = new Map<string, { id: string; operatorId: string; kind: string; createdAt: Date }>();
    const markers = new Map<string, { proofDigest: string; intentId: string | null }>();
    const results = new Map<string, { observation: unknown; proofDigest: unknown; expiryResponse: unknown; createdAt: Date }>();
    const local = { ...attempt(), order };
    const state = { changed: Boolean(options.stale), role: options.role ?? 'ADMIN' };
    const txQuery = vi.fn(async (parts: TemplateStringsArray, ...args: unknown[]) => {
      const sql = parts.join('');
      if (sql.includes('FROM "User"')) return [{ id: 'operator' }];
      if (sql.includes('r."snapshot"')) return [reservation];
      if (sql.includes('AND "requestKey"')) return [runs.get(String(args[1]))].filter(Boolean);
      if (sql.includes('INSERT INTO "CheckoutShutdownExpiryRun"')) {
        const [id, operatorId, key, kind] = args as string[];
        const executions = [...runs.values()].filter(row => row.kind === 'EXECUTE');
        const hasExecution = executions.length > 0;
        const hasUnfinished = executions.some(row => !results.has(row.id));
        const hasDispatch = executions.some(row => markers.has(row.id));
        if (kind === 'EXECUTE' ? hasUnfinished || hasDispatch || state.changed : !hasExecution) return [];
        const row = { id, operatorId, kind, createdAt: new Date() };
        if (!options.loseRunCommit) runs.set(key, row);
        trace.push('run-insert'); return [row];
      }
      if (sql.includes('INSERT INTO "CheckoutShutdownExpiryRunEvent"')) {
        if (state.changed || [...runs.values()].some(row => row.kind === 'RECOVER')) return [];
        const [proofDigest, intentId, id] = args as [string, string | null, string];
        if (!options.loseDispatchCommit && !markers.has(id)) markers.set(id, { proofDigest, intentId });
        trace.push('dispatch-insert'); return [{ runId: id }];
      }
      throw new Error('Unexpected transaction query');
    });
    const retire = vi.fn(async (parts: TemplateStringsArray) => {
      const sql = parts.join('');
      if (!sql.includes('INSERT INTO "CheckoutShutdownExpiryRunEvent"')) return 1;
      for (const row of runs.values()) {
        if (row.kind === 'EXECUTE' && row.createdAt.getTime() < Date.now() - 30_000 && !results.has(row.id) && !markers.has(row.id)) {
          results.set(row.id, { observation: 'PROVIDER_UNAVAILABLE', proofDigest: null, expiryResponse: 'NOT_ATTEMPTED', createdAt: new Date() });
        }
      }
      return 1;
    });
    const db = { $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>, options: { isolationLevel: string }) => {
      expect(options.isolationLevel).toBe('ReadCommitted');
      const result = await fn({ $queryRaw: txQuery, $executeRaw: retire, user: { findUnique: async () => ({ role: state.role }) } });
      trace.push('commit'); return result;
    }), paymentAttempt: { findUnique: vi.fn().mockResolvedValue(local) },
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...args: unknown[]) => {
      const sql = parts.join(''), id = String(args[0]);
      if (sql.includes('SELECT e."intentId"')) {
        const execution = [...runs.values()].find(row => row.kind === 'EXECUTE');
        return execution ? [markers.get(execution.id)].filter(Boolean) : [];
      }
      if (sql.includes('FROM "CheckoutShutdownExpiryRun"')) return [...runs.values()].filter(row => row.id === id);
      if (sql.includes('"phase" = \'DISPATCH\'')) {
        const marker = markers.get(id);
        return marker?.proofDigest === args[1] && marker?.intentId === args[2] ? [{ runId: id }] : [];
      }
      if (sql.includes('INSERT INTO "CheckoutShutdownExpiryRunEvent"')) {
        const result = { observation: args[1], proofDigest: args[2], expiryResponse: args[3], createdAt: now };
        results.set(id, result); trace.push('result'); return [result];
      }
      return [results.get(id)].filter(Boolean);
    }) };
    const provider = { accountId: selection.accountId, livemode: false, readCanonicalClosure: vi.fn(async (): Promise<unknown> => {
      trace.push('read'); return closure();
    }), expire: vi.fn(async (...args: string[]) => {
      expect(args[0]).toBe(selection.sessionId);
      trace.push('expire'); return { url: 'https://checkout.invalid/private' };
    }) };
    const open = vi.fn(async (_scope: unknown) => { expect(_scope).toBeDefined(); trace.push('bind'); return provider; });
    return { db: db as unknown as Parameters<typeof executeShutdownExpiry>[0], txQuery, retire, state, runs, markers, results, local, provider, open, trace };
  }
  it('commits and confirms the exact run and dispatch before provider writes, ignores the response body, and verifies closure', async () => {
    const f = fixture();
    f.provider.readCanonicalClosure.mockImplementationOnce(async () => { f.trace.push('read'); return closure(); })
      .mockImplementationOnce(async () => { f.trace.push('read'); return expired(); });
    const result = await executeShutdownExpiry(f.db, 'operator', selection, f.open);
    expect(f.trace).toEqual(['run-insert', 'commit', 'bind', 'read', 'dispatch-insert', 'commit', 'expire', 'read', 'result']);
    expect(f.open).toHaveBeenCalledWith(expect.objectContaining({ operation: 'EXECUTE', runId: result.runId,
      attemptId: selection.attemptId, sessionId: selection.sessionId, accountId: selection.accountId, livemode: false }));
    expect(f.provider.expire).toHaveBeenCalledExactlyOnceWith(selection.sessionId, `marketplace-shutdown-expiry:${result.runId}`);
    expect(result).toMatchObject({ kind: 'EXECUTE', observation: 'UNPAID_SESSION_CLOSED', expiryResponse: 'ACKNOWLEDGED', authorizesResumption: false });
    expect(f.markers.get(result.runId)?.proofDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(f.results.get(result.runId)?.proofDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(result)).not.toContain('checkout.invalid'); expect(f.local.status).toBe('OPEN'); expectNoProvider();
  });
  it('persists a provider refusal when the canonical read exceeds the preflight budget', async () => {
    vi.useFakeTimers();
    try {
      const f = fixture();
      f.provider.readCanonicalClosure.mockImplementationOnce(() => new Promise<unknown>(() => {}));
      const pending = executeShutdownExpiry(f.db, 'operator', selection, f.open);
      await vi.advanceTimersByTimeAsync(30_001);
      const result = await pending;
      expect(result).toMatchObject({ observation: 'PROVIDER_UNAVAILABLE', expiryResponse: 'NOT_ATTEMPTED' });
      expect(f.provider.expire).not.toHaveBeenCalled();
      expect(f.markers.size).toBe(0);
      expect(f.results.get(result.runId)).toMatchObject({ observation: 'PROVIDER_UNAVAILABLE',
        proofDigest: null, expiryResponse: 'NOT_ATTEMPTED' });
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
  it.each([{ confirmedCount: 2 }, { formats: ['PHYSICAL'] }, { sessionId: 'cs_other' }, { accountId: 'acct_other' },
    { livemode: true }, { basisDigest: 'b'.repeat(64) }, { proof: { closed: true } }])('refuses changed or unrecognized confirmation %j', async change => {
    const f = fixture();
    await expect(executeShutdownExpiry(f.db, 'operator', { ...selection, ...change }, f.open)).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled(); expect(f.runs.size).toBe(0);
  });
  it.each([{ role: 'USER' as const }, { stale: true }, { loseRunCommit: true }])('never opens a provider without a committed authorized run %j', async option => {
    const f = fixture(option);
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).rejects.toThrow();
    expect(f.open).not.toHaveBeenCalled();
  });
  it('records a provider-binding refusal without reading or exposing an authorization error', async () => {
    const f = fixture();
    f.provider.accountId = 'acct_other';
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ observation: 'PROVIDER_UNAVAILABLE' });
    expect(f.provider.readCanonicalClosure).not.toHaveBeenCalled();
    expect(f.provider.expire).not.toHaveBeenCalled();
  });
  it('never dispatches after a local payment or evidence change during canonical verification', async () => {
    const f = fixture();
    f.provider.readCanonicalClosure.mockImplementationOnce(async () => { f.state.changed = true; return closure(); });
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ observation: 'LOCAL_CHANGED' });
    expect(f.provider.expire).not.toHaveBeenCalled(); expect(f.markers.size).toBe(0);
  });
  it('does not dispatch when authority was revoked during the canonical read', async () => {
    const f = fixture();
    f.provider.readCanonicalClosure.mockImplementationOnce(async () => { f.state.role = 'USER'; return closure(); });
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).rejects.toThrow();
    expect(f.provider.expire).not.toHaveBeenCalled(); expect(f.markers.size).toBe(0);
  });
  it('does not dispatch when an apparent marker was not committed and does not restart on replay', async () => {
    const f = fixture({ loseDispatchCommit: true });
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).rejects.toThrow();
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ repeated: true, observation: 'AWAITING_OBSERVATION' });
    expect(f.open).toHaveBeenCalledOnce(); expect(f.provider.expire).not.toHaveBeenCalled();
    await expect(executeShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'second-execute' }, f.open)).rejects.toThrow();
  });
  it('allows a fresh execution after a terminal no-dispatch refusal', async () => {
    const f = fixture();
    f.provider.accountId = 'acct_other';
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ observation: 'PROVIDER_UNAVAILABLE' });
    const firstId = [...f.runs.values()][0].id;
    expect(f.markers.has(firstId)).toBe(false);
    f.provider.accountId = selection.accountId;
    const retry = await executeShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'execute-after-refusal' }, f.open);
    expect(retry.runId).not.toBe(firstId);
    expect(f.markers.has(retry.runId)).toBe(true);
    expect(f.runs.size).toBe(2);
  });
  it('retires only an aging undispatched execution before a fresh retry', async () => {
    const f = fixture();
    f.provider.accountId = 'acct_other';
    await executeShutdownExpiry(f.db, 'operator', selection, f.open);
    const abandoned = [...f.runs.values()][0];
    f.results.delete(abandoned.id);
    await expect(executeShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'too-soon' }, f.open)).rejects.toThrow();
    expect(f.runs.size).toBe(1);
    abandoned.createdAt = new Date(Date.now() - 31_000);
    f.provider.accountId = selection.accountId;
    const retry = await executeShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'retry-after-aging' }, f.open);
    expect(f.results.get(abandoned.id)).toMatchObject({ observation: 'PROVIDER_UNAVAILABLE', expiryResponse: 'NOT_ATTEMPTED' });
    expect(retry.runId).not.toBe(abandoned.id);
    expect(f.markers.has(retry.runId)).toBe(true);
  });
  it('never permits another execution after a committed dispatch', async () => {
    const f = fixture();
    const first = await executeShutdownExpiry(f.db, 'operator', selection, f.open);
    await expect(executeShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'second-execute' }, f.open)).rejects.toThrow();
    expect(f.runs.size).toBe(1);
    expect(f.markers.get(first.runId)).toBeDefined();
    expect(f.provider.expire).toHaveBeenCalledOnce();
  });
  it('treats matching expiry and recovery keys as different commands; a fresh recovery may observe but never write remotely', async () => {
    const f = fixture();
    f.provider.expire.mockRejectedValueOnce(new Error('provider secret details'));
    f.provider.readCanonicalClosure.mockResolvedValueOnce(closure()).mockRejectedValueOnce(new Error('network timeout'));
    const result = await executeShutdownExpiry(f.db, 'operator', selection, f.open);
    expect(result).toMatchObject({ observation: 'UNKNOWN', expiryResponse: 'UNKNOWN' });
    await expect(recoverShutdownExpiry(f.db, 'operator', selection, f.open)).rejects.toThrow();
    await expect(executeShutdownExpiry(f.db, 'different-operator', selection, f.open)).rejects.toThrow();
    const retry = { ...selection, requestKey: 'recover-once' };
    f.provider.readCanonicalClosure.mockResolvedValueOnce(expired());
    await expect(recoverShutdownExpiry(f.db, 'operator', retry, f.open)).resolves.toMatchObject({ kind: 'RECOVER',
      observation: 'UNPAID_SESSION_CLOSED', expiryResponse: 'NOT_ATTEMPTED', authorizesResumption: false });
    await expect(recoverShutdownExpiry(f.db, 'operator', retry, f.open)).resolves.toMatchObject({ repeated: true });
    expect(f.open).toHaveBeenCalledTimes(2); expect(f.provider.expire).toHaveBeenCalledOnce();
    expect(f.open).toHaveBeenLastCalledWith(expect.objectContaining({ operation: 'RECOVER' }));
  });
  it('requires continued identity of a previously observed intent after expiry and during recovery', async () => {
    const f = fixture(), before = closure();
    before.paymentIntentId = before.financialProof.paymentIntentId = 'pi_original';
    before.intentStatus = 'requires_payment_method';
    f.provider.readCanonicalClosure.mockResolvedValueOnce(before).mockResolvedValueOnce(expired());
    const result = await executeShutdownExpiry(f.db, 'operator', selection, f.open);
    expect(result).toMatchObject({ observation: 'REVIEW_REQUIRED', expiryResponse: 'ACKNOWLEDGED' });
    expect(f.markers.get(result.runId)?.intentId).toBe('pi_original');
    f.provider.readCanonicalClosure.mockResolvedValueOnce(expired());
    await expect(recoverShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'recover-intent' }, f.open)).resolves.toMatchObject({
      observation: 'REVIEW_REQUIRED', expiryResponse: 'NOT_ATTEMPTED' });
    expect(f.provider.expire).toHaveBeenCalledOnce();
  });
  it('lets committed recovery win before dispatch and records an open session without another write', async () => {
    const f = fixture();
    f.provider.readCanonicalClosure.mockImplementationOnce(async () => {
      const observed = await recoverShutdownExpiry(f.db, 'operator', { ...selection, requestKey: 'recovery-won' }, f.open);
      expect(observed).toMatchObject({ observation: 'OPEN_OBSERVED', expiryResponse: 'NOT_ATTEMPTED' });
      return closure();
    });
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ observation: 'LOCAL_CHANGED' });
    expect(f.provider.expire).not.toHaveBeenCalled();
  });
  it('does not treat an acknowledgement as unpaid closure and still records a result after admin revocation', async () => {
    const f = fixture();
    f.provider.expire.mockImplementationOnce(async () => { f.state.role = 'USER'; return { url: 'private' }; });
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({
      observation: 'OPEN_OBSERVED', expiryResponse: 'ACKNOWLEDGED', authorizesResumption: false });
    expect(f.provider.readCanonicalClosure).toHaveBeenCalledTimes(2);
  });
  it('routes payment that wins the race to independent reconciliation and does not settle or refund', async () => {
    const f = fixture(), paid = closure();
    paid.financialProof.receivedMinor = paid.financialProof.amountMinor;
    paid.sessionPaymentStatus = 'paid'; paid.sessionStatus = 'complete';
    f.provider.readCanonicalClosure.mockResolvedValueOnce(closure()).mockResolvedValueOnce(paid);
    await expect(executeShutdownExpiry(f.db, 'operator', selection, f.open)).resolves.toMatchObject({ observation: 'PAYMENT_RECONCILIATION' });
    expect(f.local.status).toBe('OPEN');
  });
  it('retains only bounded evidence and backs the one-write rule with immediate database guards', () => {
    const sql = readFileSync('prisma/migrations/20261230120000_checkout_shutdown_expiry_runs/migration.sql', 'utf8');
    // The trigger guards land in a forward migration: the run migration is
    // already applied, so editing it in place would diverge production.
    const guards = readFileSync('prisma/migrations/20270103070000_checkout_shutdown_expiry_run_guards/migration.sql', 'utf8');
    expect(sql).toContain('PRIMARY KEY ("runId", "phase")');
    expect(sql).toContain('"marketplace_shutdown_expiry_basis"');
    expect(sql).toContain('FOR SHARE');
    expect(sql).toContain('"CheckoutShutdownExpiryRun_guard" BEFORE INSERT');
    expect(sql).toContain('"CheckoutShutdownExpiryRunEvent_guard" BEFORE INSERT');
    expect(sql).toContain('"CheckoutShutdownExpiryRunEvent_retained" BEFORE TRUNCATE');
    expect(sql).not.toMatch(/(UPDATE|DELETE FROM|INSERT INTO) "(Order|PaymentAttempt|CheckoutCancellationRequest|CheckoutShutdownFence)"/);
    expect(sql).not.toContain('DEFERRABLE');
    expect(guards).toContain('DROP INDEX IF EXISTS "CheckoutShutdownExpiryRun_one_execution"');
    expect(guards).toContain('prior."kind" = \'EXECUTE\'');
    expect(guards).toContain('Checkout shutdown expiry has an unfinished execution');
    expect(guards).toContain('Checkout shutdown expiry already dispatched');
    expect(guards).not.toContain('CREATE UNIQUE INDEX');
    expect(guards).not.toMatch(/(UPDATE|DELETE FROM|INSERT INTO) "(Order|PaymentAttempt|CheckoutCancellationRequest|CheckoutShutdownFence)"/);
  });
});

describe('incident-wide review and explicit resumption request', () => {
  const incident = { id: 'incident-whole', providerAccountId: target.accountId, livemode: false,
    formats: ['DIGITAL', 'PHYSICAL'], generation: '7' };
  const counts = { orders: 0, attempts: 0, dispatches: 0, unresolvedSignedWebhooks: 0, unclassifiedOrders: 0,
    unboundOrderSessions: 0, paymentHoldOrders: 0, permanentCancellationOrders: 0, paymentReviewAttempts: 0,
    neverDispatchedAttempts: 0, attemptsRequiringCanonicalReview: 0, identityReviewAttempts: 0, dispatchReviewAttempts: 0,
    expiryRunsAwaitingObservation: 0, historicalUnpaidClosureObservations: 0 };
  const basisDigest = 'a'.repeat(64);
  const selection = { incidentId: incident.id, generation: incident.generation, formats: [...incident.formats].reverse(),
    accountId: incident.providerAccountId, livemode: incident.livemode, reason: 'Review the exact incident', basisDigest, requestKey: 'resume-review-one' };
  const saved = { id: 'request-one', incidentId: incident.id, operatorId: 'operator', basisDigest, reason: selection.reason, localCounts: counts, createdAt: now };
  const reviewFunction = '"marketplace_shutdown_incident_review"';
  const table = '"CheckoutShutdownResumptionRequest"';
  function fixture({ current = basisDigest as string | null, evidence = counts, role = 'ADMIN', prior = false, active = true } = {}) {
    const db = { user: { findUnique: vi.fn().mockResolvedValue({ role }) }, $executeRaw: vi.fn(),
      $queryRaw: vi.fn(async (...args: [TemplateStringsArray, ...unknown[]]) => {
        const sql = args[0].join('');
        if (sql.includes('FROM "User"')) return [{ id: 'operator' }];
        if (sql.includes('FROM "CheckoutShutdownIncident"')) return [incident];
        if (sql.includes(`FROM ${table}`)) return prior ? [saved] : [];
        if (sql.includes(`FROM ${reviewFunction}`)) return active ? [{ basisDigest: current, counts: evidence }] : [];
        if (sql.includes(`INSERT INTO ${table}`)) return [{ ...saved, localCounts: evidence }];
        throw new Error('Unexpected audit query');
      }) };
    return { db, tx: db as unknown as Prisma.TransactionClient,
      query: (fragment: string) => db.$queryRaw.mock.calls.filter(([parts]) => parts.join('').includes(fragment)) };
  }
  it('reports local ambiguities and historical observations separately, without implying current closure', async () => {
    const evidence = { ...counts, orders: 3, attempts: 4, dispatches: 5, attemptsRequiringCanonicalReview: 3, identityReviewAttempts: 1,
      dispatchReviewAttempts: 2, unresolvedSignedWebhooks: 1, expiryRunsAwaitingObservation: 1, historicalUnpaidClosureObservations: 2 };
    const f = fixture({ evidence });
    const report = await reviewCheckoutShutdownIncident(f.tx, 'operator', { incidentId: incident.id });
    expect(report).toMatchObject({ incidentId: incident.id, generation: '7', formats: incident.formats, localCounts: evidence,
      evidence: 'LOCAL_ONLY', localCoverage: 'BOUNDED_CENSUS', discoveryVerified: false, historicalClosureIsCurrent: false,
      resumptionAuthorized: false, blockers: expect.arrayContaining(['ACCOUNT_WIDE_DISCOVERY_UNVERIFIED', 'LOCAL_CHECKOUT_REVIEW_REQUIRED',
        'LOCAL_PAYMENT_REVIEW_REQUIRED', 'SCOPED_READINESS_RECHECK_REQUIRED', 'RESUMPTION_NOT_QUALIFIED']) });
    // BUILD_NOT_READY is no longer reported: this build does implement checkout,
    // so the review must not claim the build itself is the reason an incident
    // cannot be resumed. Resumption stays refused by RESUMPTION_NOT_QUALIFIED and
    // resumptionAuthorized: false regardless.
    expect(report.blockers).not.toContain('BUILD_NOT_READY');
    expect(f.db.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(f.db.$queryRaw.mock.invocationCallOrder[0]);
    expect(f.query('INSERT')).toHaveLength(0); expectNoProvider();
  });
  it('retains a request based on an empty local census without authorizing resumption', async () => {
    const f = fixture();
    const report = await reviewCheckoutShutdownIncident(f.tx, 'operator', { incidentId: incident.id });
    expect(report.blockers).toContain('ACCOUNT_WIDE_DISCOVERY_UNVERIFIED');
    expect(report.blockers).not.toContain('LOCAL_CHECKOUT_REVIEW_REQUIRED');
    const receipt = await requestCheckoutShutdownResumption(f.tx, 'operator', selection);
    expect(receipt).toMatchObject({ resumptionRequestId: saved.id, status: 'RECORDED_BLOCKED', discoveryVerified: false,
      resumptionAuthorized: false, localCounts: counts, formats: incident.formats, created: true });
    const [[sql, id, ...args]] = f.query('INSERT');
    expect(id).toMatch(/^[a-f0-9-]{36}$/);
    expect(sql.join('').split('RETURNING')[0]).not.toContain('localCounts');
    expect(args).toEqual([incident.id, 'operator', selection.requestKey, selection.reason, basisDigest]);
    expectNoProvider();
  });
  it('marks overflow explicitly and does not record a partial census as a request basis', async () => {
    const f = fixture({ current: null, evidence: { ...counts, orders: 1001 } });
    await expect(reviewCheckoutShutdownIncident(f.tx, 'operator', { incidentId: incident.id })).resolves.toMatchObject({
      localCoverage: 'LIMIT_EXCEEDED', basisDigest: null, blockers: expect.arrayContaining(['LOCAL_REVIEW_LIMIT_EXCEEDED']), resumptionAuthorized: false });
    await expect(requestCheckoutShutdownResumption(f.tx, 'operator', selection)).rejects.toMatchObject({ status: 409 });
    expect(f.query('INSERT')).toHaveLength(0);
  });
  it('requires a new review when late evidence changed the digest or the generation is no longer active', async () => {
    for (const f of [fixture({ current: 'b'.repeat(64) }), fixture({ active: false })]) {
      await expect(requestCheckoutShutdownResumption(f.tx, 'operator', selection)).rejects.toMatchObject({ status: 409 });
      expect(f.query('INSERT')).toHaveLength(0);
    }
  });
  it.each([{ formats: ['PHYSICAL'] }, { generation: '8' }, { accountId: 'acct_other' }, { livemode: true },
    { discoveryVerified: true }, { resumptionAuthorized: true }])('rejects a changed scope or caller-supplied clearance %j', async change => {
    const f = fixture();
    await expect(requestCheckoutShutdownResumption(f.tx, 'operator', { ...selection, ...change })).rejects.toThrow();
    expect(f.query(reviewFunction)).toHaveLength(0); expect(f.query('INSERT')).toHaveLength(0);
  });
  it('allows exact historical replay without reviving authority; enforces current admin and the same actor', async () => {
    const f = fixture({ prior: true, current: null, active: false });
    await expect(requestCheckoutShutdownResumption(f.tx, 'operator', selection)).resolves.toMatchObject({
      status: 'RECORDED_BLOCKED', created: false, resumptionAuthorized: false });
    await expect(requestCheckoutShutdownResumption(f.tx, 'different-admin', selection)).rejects.toMatchObject({ status: 409 });
    await expect(requestCheckoutShutdownResumption(f.tx, 'operator', { ...selection, reason: 'Changed' })).rejects.toMatchObject({ status: 409 });
    expect(f.query(reviewFunction)).toHaveLength(0); expect(f.query('INSERT')).toHaveLength(0);
    const forbidden = fixture({ prior: true, role: 'USER' });
    await expect(requestCheckoutShutdownResumption(forbidden.tx, 'operator', selection)).rejects.toThrow();
    await expect(reviewCheckoutShutdownIncident(forbidden.tx, 'operator', { incidentId: incident.id })).rejects.toThrow();
    expect(forbidden.query('FROM "CheckoutShutdownIncident"')).toHaveLength(0);
  });
  it('includes late dispatch, mapped and orphan events, all overlapping baskets, and SQL-side exact-basis enforcement without a release path', () => {
    const sql = readFileSync('prisma/migrations/20261231120000_checkout_shutdown_incident_review/migration.sql', 'utf8');
    expect(sql).toContain('b.formats && incident."formats"::text[]');
    expect(sql).toContain('cardinality(b.formats) = 0');
    expect(sql).toContain('LEFT JOIN "PaymentAttemptDispatchResult" r');
    expect(sql).toContain('e."attemptId" IN (SELECT a."id" FROM attempts a)');
    expect(sql).toContain('e."orderId" IS NULL AND e."attemptId" IS NULL');
    expect(sql).toContain(`'dispatches', (SELECT jsonb_agg(to_jsonb(d)`);
    expect(sql).toContain('"marketplace_shutdown_expiry_run_fence"(target_incident)');
    expect(sql).toContain('basis."basisDigest" IS DISTINCT FROM NEW."basisDigest"');
    expect(sql).toContain('NEW."localCounts" := basis."counts"');
    expect(sql).toContain(`BEFORE TRUNCATE ON ${table}`);
    expect(sql).not.toMatch(/(UPDATE|DELETE FROM|INSERT INTO) "(CheckoutShutdownFence|Order|PaymentAttempt|CheckoutCancellationRequest)"/);
    expect(sql).not.toMatch(/ALTER TABLE "CheckoutShutdownFence"|DROP TRIGGER|DEFERRABLE/);
  });
});

describe('shutdown canonical evidence is informative, not authorization', () => {
  it('distinguishes an expiry candidate, an expired unpaid session, and an unverified result without cancelling an order', () => {
    const saved = attempt(), observed = closure();
    expect(assessShutdownClosure(order, saved, observed)).toBe('EXPIRY_CANDIDATE');
    expect(assessShutdownClosure(order, { ...saved, sessionId: null }, observed)).toBe('EXPIRY_CANDIDATE');
    expect(assessShutdownClosure(order, saved, { ok: true })).toBe('REVIEW_REQUIRED');
    expect(assessShutdownClosure(order, saved, null)).toBe('REVIEW_REQUIRED');
    observed.sessionStatus = 'expired';
    expect(assessShutdownClosure(order, saved, observed)).toBe('REVIEW_REQUIRED');
    observed.financialProof.status = 'EXPIRED';
    expect(assessShutdownClosure(order, saved, observed)).toBe('UNPAID_SESSION_CLOSED');
    expect(saved.status).toBe('OPEN');
    expectNoProvider();
  });
  it.each(['processing', 'requires_capture', 'requires_confirmation', 'requires_action', 'succeeded'] as const)(
    'keeps %s out of expiry or unpaid closure, even on an expired session', intentStatus => {
      const observed = closure();
      const action = intentStatus === 'processing' || intentStatus === 'succeeded' ? 'PAYMENT_RECONCILIATION' : 'REVIEW_REQUIRED';
      observed.paymentIntentId = 'pi_test'; observed.financialProof.paymentIntentId = 'pi_test'; observed.intentStatus = intentStatus;
      expect(assessShutdownClosure(order, attempt(), observed)).toBe(action);
      observed.sessionStatus = 'expired'; observed.financialProof.status = 'EXPIRED';
      expect(assessShutdownClosure(order, attempt(), observed)).toBe(action);
    });
  it.each([
    ['received money', (observed: CheckoutClosure) => { observed.financialProof.receivedMinor = 1; }, 'PAYMENT_RECONCILIATION'],
    ['refund', (observed: CheckoutClosure) => { observed.financialProof.refunds.push({ id: 're_test', chargeId: 'ch_test', amountMinor: 1, currency: 'GBP', status: 'succeeded' }); }, 'PAYMENT_RECONCILIATION'],
    ['recovery', (observed: CheckoutClosure) => { observed.recoveryEnabled = true; }, 'REVIEW_REQUIRED'],
    ['unmatched session', (observed: CheckoutClosure) => { observed.financialProof.unmatchedSessionIds.push('cs_other'); }, 'REVIEW_REQUIRED'],
    ['account', (observed: CheckoutClosure) => { observed.financialProof.accountId = 'acct_other'; }, 'REVIEW_REQUIRED'],
    ['mode', (observed: CheckoutClosure) => { observed.financialProof.livemode = true; }, 'REVIEW_REQUIRED'],
    ['amount', (observed: CheckoutClosure) => { observed.financialProof.amountMinor++; }, 'REVIEW_REQUIRED'],
    ['session', (observed: CheckoutClosure) => { observed.sessionId = 'cs_other'; observed.financialProof.sessionId = 'cs_other'; }, 'REVIEW_REQUIRED'],
    ['incomplete intent', (observed: CheckoutClosure) => { observed.paymentIntentId = 'pi_test'; observed.financialProof.paymentIntentId = 'pi_test'; }, 'REVIEW_REQUIRED'],
  ] as const)('rejects eligibility when canonical evidence includes %s', (_name, change, action) => {
    const observed = closure(); change(observed);
    expect(assessShutdownClosure(order, attempt(), observed)).toBe(action);
  });
  it('rejects legacy, unstarted, unbound, or changed frozen attempt terms', () => {
    const observed = closure();
    expect(assessShutdownClosure({ ...order, origin: 'LEGACY_PRINT' }, attempt(), observed)).toBe('REVIEW_REQUIRED');
    for (const change of [{ requestStartedAt: null }, { providerAccountId: null }, { providerRequest: {} },
      { paymentIntentId: 'pi_different' }, { expectedMinorAmount: 2741 }]) {
      expect(assessShutdownClosure(order, { ...attempt(), ...change }, observed)).toBe('REVIEW_REQUIRED');
    }
    expectNoProvider();
  });
});
