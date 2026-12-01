import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma, ProductionClaim, ProductionLeaseEvent, ProductionExecutionEvent } from '@prisma/client';
import { prepareProductionReservation, productionClaimSchema, productionClaimView, productionLeaseActionSchema, reserveProductionItem, updateProductionLease,
  recordProductionExecution, productionExecutionActionSchema, productionExecutionView, readProductionClaim,
  recoverStartedProduction, productionRecoveryActionSchema } from '@/lib/marketplace/production-leases';
import * as production from '@/lib/marketplace/production';
import * as admission from '@/lib/marketplace/readiness-admission';
import * as publications from '@/lib/marketplace/publications';

vi.mock('@/lib/marketplace/production', () => ({ requireProductionArtifact: vi.fn() }));
vi.mock('@/lib/marketplace/publications', () => ({ requirePublicationAdmin: vi.fn() }));
const credential = 'synthetic-production-reservation-credential';
const operator = { kind: 'INTEGRATION' as const, credential };
const input = { requestKey: 'reserve-one', requirementsDigest: 'a'.repeat(64), leaseSeconds: 60 };
const renew = { requestKey: 'renew-one', kind: 'RENEW' as const, claimSequence: 1, eventSequence: 0, leaseSeconds: 120 };
const release = { requestKey: 'clear-one', kind: 'RELEASE_UNSTARTED' as const, claimSequence: 1, eventSequence: 0,
  noProductionConfirmed: true as const, reason: 'No production was initiated', evidenceReference: 'synthetic-operator-confirmation' };
const now = new Date('2030-01-01T00:00:00Z');
const claim = { id: 'claim-one', itemId: 'item-one', sequence: 1, quantity: 3, requirementsDigest: input.requirementsDigest,
  expiresAt: new Date(now.getTime() + 60_000), createdAt: now, principalHash: 'private-principal', authority: 'INTEGRATION', actorId: null,
  requestKey: input.requestKey, payloadDigest: 'private-digest', leaseSeconds: 60 } as ProductionClaim;
const renewal = { id: 'event-one', claimId: claim.id, sequence: 1, kind: 'RENEW', expiresAt: new Date(now.getTime() + 120_000),
  requestKey: renew.requestKey, principalHash: 'private-principal', createdAt: now, reviewedExecutionEventId: null } as ProductionLeaseEvent;
let mock: ReturnType<typeof database>;
function database() {
  return { $executeRaw: vi.fn().mockResolvedValue(1), $queryRaw: vi.fn().mockImplementation(async (parts: TemplateStringsArray) =>
    parts.join('').includes('clock_timestamp') ? [{ now }] : [{ requirementsDigest: input.requirementsDigest }]),
  fulfillmentItem: { findUnique: vi.fn().mockResolvedValue({ id: 'item-one', jobId: 'job-one' }) },
  marketplaceControl: { findUnique: vi.fn().mockResolvedValue(null) },
  productionClaim: { findUnique: vi.fn().mockResolvedValue(null), findFirst: vi.fn().mockResolvedValue(null),
    create: vi.fn().mockImplementation(async ({ data }) => ({ ...claim, ...data, events: [], executionEvents: [] })) },
  productionLeaseEvent: { create: vi.fn().mockImplementation(async ({ data }) => ({ ...renewal, ...data })) },
  productionExecutionEvent: { create: vi.fn().mockImplementation(async ({ data }) => ({ id: 'execution-one', createdAt: now, ...data })) } };
}
const tx = () => mock as unknown as Prisma.TransactionClient;
beforeEach(() => {
  mock = database(); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', credential);
  vi.spyOn(admission, 'requireMarketplaceProductionAdmission').mockResolvedValue();
  vi.mocked(publications.requirePublicationAdmin).mockResolvedValue({ id: 'admin-one' } as never);
  vi.mocked(production.requireProductionArtifact).mockResolvedValue({ requirement: { remainingQuantity: 3 } } as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe('strict reservation inputs', () => {
  it.each([29, 901, 1.5, NaN, '60', null])('rejects invalid lease seconds %s', leaseSeconds => {
    expect(productionClaimSchema.safeParse({ ...input, leaseSeconds }).success).toBe(false);
  });
  it.each([{ quantity: 4 }, { artifactId: 'new-master' }, { expiresAt: now }, { executionAuthorized: true }])('rejects caller authority %j', extra => {
    expect(productionClaimSchema.safeParse({ ...input, ...extra }).success).toBe(false);
  });
  it.each([false, undefined, 'true'])('requires explicit unstarted confirmation %s', noProductionConfirmed => {
    expect(productionLeaseActionSchema.safeParse({ ...release, noProductionConfirmed }).success).toBe(false);
  });
  it('accepts both lease boundaries and explicit clearance evidence', () => {
    for (const leaseSeconds of [30, 900]) expect(productionClaimSchema.parse({ ...input, leaseSeconds }).leaseSeconds).toBe(leaseSeconds);
    expect(productionLeaseActionSchema.parse(release)).toEqual(release);
    expect(productionLeaseActionSchema.safeParse({ ...release, evidenceReference: '' }).success).toBe(false);
  });
});
it('returns whitelist-only history and uses latest renewal expiry at the exact boundary', () => {
  const dto = productionClaimView(claim, [renewal], now);
  expect(dto).toMatchObject({ purpose: 'RESERVATION_ONLY', executionAuthorized: false, claimSequence: 1, eventSequence: 1, state: 'RESERVED' });
  expect(JSON.stringify(dto)).not.toMatch(/private-|principalHash|actorId|payloadDigest|storage/);
  expect(productionClaimView(claim, [renewal], renewal.expiresAt!).state).toBe('EXPIRED_REVIEW_REQUIRED');
  expect(productionClaimView(claim, [{ ...renewal, kind: 'RELEASE_UNSTARTED', expiresAt: null }], now).state).toBe('CLEARED_UNSTARTED');
});
it.each(['', 'wrong-production-reservation-credential', 'synthetic-cron-credential-that-is-long-enough'])('rejects wrong credential before database work: %s', credential => {
  return expect(prepareProductionReservation(tx(), { kind: 'INTEGRATION', credential }, 'job-one', 'item-one')).rejects.toMatchObject({ status: 401 })
    .then(() => expect(mock.fulfillmentItem.findUnique).not.toHaveBeenCalled());
});
it.each(['missing', 'cron-reuse'] as const)('fails closed for %s credential configuration', mode => {
  if (mode === 'missing') vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', ''); else vi.stubEnv('CRON_SECRET', credential);
  return expect(prepareProductionReservation(tx(), operator, 'job-one', 'item-one')).rejects.toMatchObject({ status: 503 })
    .then(() => expect(mock.$executeRaw).not.toHaveBeenCalled());
});
it('locks exact item before fresh requirements and persists only current remaining units and principal digest', async () => {
  const result = await reserveProductionItem(tx(), operator, 'job-one', 'item-one', input);
  expect(result.created).toBe(true); expect(result.reservation.quantity).toBe(3);
  expect(mock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(production.requireProductionArtifact).mock.invocationCallOrder[0]);
  const data = mock.productionClaim.create.mock.calls[0][0].data;
  expect(data).toMatchObject({ quantity: 3, sequence: 1, actorId: null, principalHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(JSON.stringify(data)).not.toContain(credential);
});
it('wrong item/job does not lock or borrow requirements', async () => {
  await expect(reserveProductionItem(tx(), operator, 'guessed-job', 'item-one', input)).rejects.toMatchObject({ status: 404 });
  expect(mock.$executeRaw.mock.calls.every(call => !call[0].join('').includes('marketplace_production_lock'))).toBe(true);
});
it('locks configuration and assets before production finance/order locks, including replay', async () => {
  await reserveProductionItem(tx(), operator, 'job-one', 'item-one', input);
  const sql = mock.$executeRaw.mock.calls.map(call => call[0].join(''));
  expect(sql[0]).toContain('741010, 1'); expect(sql[1]).toContain('741001, 1');
  expect(sql[2]).toContain('marketplace_production_lock');
  expect(vi.mocked(admission.requireMarketplaceProductionAdmission).mock.calls.every(call => call[0] === tx())).toBe(true);
});
it('requires current independent production admission even for original reservation replay', async () => {
  await reserveProductionItem(tx(), operator, 'job-one', 'item-one', input);
  const data = mock.productionClaim.create.mock.calls[0][0].data;
  mock.productionClaim.findUnique.mockResolvedValue({ ...claim, ...data, events: [], executionEvents: [] } as never);
  vi.mocked(admission.requireMarketplaceProductionAdmission).mockRejectedValueOnce(new Error('production grant revoked'));
  await expect(reserveProductionItem(tx(), operator, 'job-one', 'item-one', input)).rejects.toThrow('revoked');
  expect(mock.productionClaim.create).toHaveBeenCalledTimes(1);
});
it('rejects stale requirements and unresolved predecessor without insertion', async () => {
  await expect(reserveProductionItem(tx(), operator, 'job-one', 'item-one', { ...input, requirementsDigest: 'b'.repeat(64) })).rejects.toThrow('changed');
  mock.productionClaim.findFirst.mockResolvedValue({ ...claim, events: [], executionEvents: [] } as never);
  await expect(reserveProductionItem(tx(), operator, 'job-one', 'item-one', input)).rejects.toThrow('clearance');
  expect(mock.productionClaim.create).not.toHaveBeenCalled();
});
it('exact replay keeps historical expiry and never performs a second claim or eligibility observation', async () => {
  await reserveProductionItem(tx(), operator, 'job-one', 'item-one', input);
  const data = mock.productionClaim.create.mock.calls[0][0].data;
  mock.productionClaim.findUnique.mockResolvedValue({ ...claim, ...data, events: [], executionEvents: [] } as never);
  vi.mocked(production.requireProductionArtifact).mockClear();
  expect((await reserveProductionItem(tx(), operator, 'job-one', 'item-one', input)).created).toBe(false);
  expect(production.requireProductionArtifact).not.toHaveBeenCalled(); expect(mock.productionClaim.create).toHaveBeenCalledTimes(1);
  await expect(reserveProductionItem(tx(), operator, 'job-one', 'item-one', { ...input, leaseSeconds: 120 })).rejects.toThrow('different terms');
});
it('fresh administrator and disabled build checks also fence replay', async () => {
  vi.mocked(publications.requirePublicationAdmin).mockRejectedValueOnce(new Error('current administrator required'));
  await expect(reserveProductionItem(tx(), { kind: 'ADMIN', actorId: 'admin-one' }, 'job-one', 'item-one', input)).rejects.toThrow('administrator');
  vi.mocked(admission.requireMarketplaceProductionAdmission).mockRestore();
  await expect(reserveProductionItem(tx(), operator, 'job-one', 'item-one', input)).rejects.toMatchObject({ status: 503 });
  expect(mock.productionClaim.create).not.toHaveBeenCalled();
});
it('another principal and stale event version cannot renew', async () => {
  mock.productionClaim.findUnique.mockResolvedValue({ ...claim, events: [], executionEvents: [] } as never);
  await expect(updateProductionLease(tx(), operator, 'job-one', 'item-one', claim.id, renew)).rejects.toMatchObject({ status: 403 });
  expect(mock.productionLeaseEvent.create).not.toHaveBeenCalled();
});

it('history stays inspectable under held/expired requirements without disclosing principal/evidence', async () => {
  const row = executionTx(); row.expiresAt = now;
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('hold'));
  const view = await readProductionClaim(tx(), operator, 'job-one', 'item-one', row.id);
  expect(view).toMatchObject({ currentClaim: true, originalPrincipal: true, executionAuthorized: false,
    reservation: { state: 'EXPIRED_REVIEW_REQUIRED', eventSequence: 0 }, progress: { executionSequence: 0 } });
  expect(production.requireProductionArtifact).not.toHaveBeenCalled();
  expect(JSON.stringify(view)).not.toMatch(/principalHash|payloadDigest|actorId|evidenceReference|credential/);
  expect(mock.productionClaim.create).not.toHaveBeenCalled(); expect(mock.productionExecutionEvent.create).not.toHaveBeenCalled();
});
it('history distinguishes superseded and foreign runs while administrators may inspect for clearance', async () => {
  const row = executionTx(); mock.productionClaim.findFirst.mockResolvedValue({ ...row, id: 'newer-claim' } as never);
  expect((await readProductionClaim(tx(), operator, 'job-one', 'item-one', row.id)).currentClaim).toBe(false);
  const admin = await readProductionClaim(tx(), { kind: 'ADMIN', actorId: 'admin-one' }, 'job-one', 'item-one', row.id);
  expect(admin.originalPrincipal).toBe(false); expect(publications.requirePublicationAdmin).toHaveBeenCalled();
  row.principalHash = 'foreign-principal';
  await expect(readProductionClaim(tx(), operator, 'job-one', 'item-one', row.id)).rejects.toMatchObject({ status: 403 });
});
it('history rechecks authority after item locks and validates item ownership', async () => {
  executionTx();
  await expect(readProductionClaim(tx(), operator, 'wrong-job', 'item-one', claim.id)).rejects.toMatchObject({ status: 404 });
  mock.$executeRaw.mockImplementationOnce(async () => { vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-replacement-production-credential'); return 1; });
  await expect(readProductionClaim(tx(), operator, 'job-one', 'item-one', claim.id)).rejects.toMatchObject({ status: 401 });
  expect(mock.productionClaim.findUnique).not.toHaveBeenCalled();
});
it('preparation includes current own history but hides foreign integration identity', async () => {
  const row = executionTx();
  expect((await prepareProductionReservation(tx(), operator, 'job-one', 'item-one')).history?.reservation.claimId).toBe(row.id);
  row.principalHash = 'foreign-principal'; mock.productionClaim.findFirst.mockResolvedValue(row as never);
  expect((await prepareProductionReservation(tx(), operator, 'job-one', 'item-one')).history).toBeNull();
});

const start = { requestKey: 'start-one', kind: 'START' as const, claimSequence: 1, leaseEventSequence: 0,
  executionSequence: 0, evidenceReference: 'synthetic-original-run' };
function executionFixture() {
  const row = { ...claim, principalHash: createHash('sha256').update(credential).digest('hex'), events: [] as ProductionLeaseEvent[],
    executionEvents: [] as ProductionExecutionEvent[] };
  mock.productionClaim.findUnique.mockImplementation(async () => row as never);
  mock.productionClaim.findFirst.mockResolvedValue(row as never);
  mock.productionExecutionEvent.create.mockImplementation(async ({ data }) => {
    const event = { id: `execution-${data.sequence}`, createdAt: now, ...data } as ProductionExecutionEvent;
    row.executionEvents.push(event); return event;
  });
  return row;
}
// The service reads an immutable snapshot from Prisma; this fake returns a clone
// so an inserted event is not seen twice in the returned projection.
function executionTx() {
  const row = executionFixture();
  mock.productionClaim.findUnique.mockImplementation(async () => structuredClone(row) as never);
  return row;
}
it.each([0, -1, 10001, 1.5, '3', null, NaN])('execution rejects invalid cumulative quantities %s', quantity => {
  expect(productionExecutionActionSchema.safeParse({ ...start, kind: 'PRODUCED', quantity }).success).toBe(false);
});
it.each([{ quantity: 3 }, { producedQuantity: 3 }, { actorId: 'admin-one' }, { createdAt: now }, { reprint: true }])('START rejects supplied authority/counters %j', extra => {
  expect(productionExecutionActionSchema.safeParse({ ...start, ...extra }).success).toBe(false);
});
it('execution rejects missing evidence and unsafe fences', () => {
  for (const change of [{ evidenceReference: ' ' }, { leaseEventSequence: -1 }, { executionSequence: 1.5 }, { claimSequence: 0 }]) {
    expect(productionExecutionActionSchema.safeParse({ ...start, ...change }).success).toBe(false);
  }
});
it('execution records exact original counters, derived phase and no private identities', async () => {
  const row = executionTx();
  const recorded = await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, start);
  expect(recorded.progress).toMatchObject({ purpose: 'EXECUTION_EVIDENCE_ONLY', executionAuthorized: false,
    producedQuantity: 0, shippedQuantity: 0, deliveredQuantity: 0, state: 'IN_PRODUCTION', executionSequence: 1 });
  expect(JSON.stringify(recorded)).not.toMatch(/principalHash|actorId|evidenceReference|payloadDigest|storageKey/);
  expect(productionClaimView(row, [], now, row.executionEvents).state).toBe('STARTED');
  expect(productionClaimView(row, [], row.expiresAt, row.executionEvents).state).toBe('EXPIRED_STARTED_REVIEW_REQUIRED');
  for (const [kind, executionSequence, state] of [['PRODUCED', 1, 'PRODUCED'], ['SHIPPED', 2, 'SHIPPED'], ['DELIVERED', 3, 'DELIVERED']] as const) {
    const result = await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id,
      { ...start, requestKey: kind, kind, quantity: 3, executionSequence });
    expect(result.progress.state).toBe(state);
  }
  expect(productionExecutionView(row, row.executionEvents).deliveredQuantity).toBe(3);
  expect(mock.productionExecutionEvent.create).toHaveBeenCalledTimes(4);
});
it('execution exact replay survives holds without another insertion or new authorization', async () => {
  executionTx(); await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, start);
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('fresh hold'));
  expect((await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, start)).created).toBe(false);
  expect(mock.productionExecutionEvent.create).toHaveBeenCalledTimes(1);
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id,
    { ...start, evidenceReference: 'changed-evidence' })).rejects.toThrow('different terms');
});
it('execution rejects foreign principal, missing item and absent credential before insertion', async () => {
  executionTx();
  await expect(recordProductionExecution(tx(), { kind: 'INTEGRATION', credential: 'wrong-production-reservation-credential' }, 'job-one', 'item-one', claim.id, start)).rejects.toMatchObject({ status: 401 });
  expect(mock.fulfillmentItem.findUnique).not.toHaveBeenCalled();
  await expect(recordProductionExecution(tx(), { kind: 'ADMIN', actorId: 'admin-one' }, 'job-one', 'item-one', claim.id, start)).rejects.toMatchObject({ status: 403 });
  await expect(recordProductionExecution(tx(), operator, 'guessed-job', 'item-one', claim.id, start)).rejects.toMatchObject({ status: 404 });
  expect(mock.productionExecutionEvent.create).not.toHaveBeenCalled();
});
it('execution refuses stale fences, quantities beyond prior phases and progress without START', async () => {
  executionTx();
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, { ...start, kind: 'PRODUCED', quantity: 3 })).rejects.toThrow('recorded START');
  await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, start);
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, { ...start, requestKey: 'stale' })).rejects.toThrow('fence');
  for (const kind of ['SHIPPED', 'DELIVERED'] as const) {
    await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id,
      { ...start, requestKey: kind, kind, quantity: 1, executionSequence: 1 })).rejects.toThrow('preceding-phase');
  }
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id,
    { ...start, requestKey: 'too-many', kind: 'PRODUCED', quantity: 4, executionSequence: 1 })).rejects.toThrow('reserved');
});
it('execution requires fresh unchanged requirements and forbids unstarted release after START', async () => {
  executionTx(); await recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id, start);
  await expect(updateProductionLease(tx(), operator, 'job-one', 'item-one', claim.id, release)).rejects.toThrow('Started');
  vi.mocked(production.requireProductionArtifact).mockResolvedValue({ requirement: { remainingQuantity: 2 } } as never);
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', claim.id,
    { ...start, requestKey: 'produced', kind: 'PRODUCED', quantity: 1, executionSequence: 1 })).rejects.toThrow('changed');
  expect(mock.productionExecutionEvent.create).toHaveBeenCalledTimes(1);
});

const recovery = { requestKey: 'recover-one', kind: 'RECOVER_STARTED' as const, claimSequence: 1, eventSequence: 0,
  executionSequence: 2, reviewedRequirementsDigest: input.requirementsDigest, leaseSeconds: 60,
  originalRunContinuationConfirmed: true as const, reason: 'Original units and operator reconciled', evidenceReference: 'synthetic-recovery-review' };
const reviewer = { kind: 'ADMIN' as const, actorId: 'reviewer' };
async function expiredStarted() {
  const row = executionTx();
  await recordProductionExecution(tx(), operator, 'job-one', 'item-one', row.id, start);
  await recordProductionExecution(tx(), operator, 'job-one', 'item-one', row.id,
    { ...start, kind: 'PRODUCED', requestKey: 'produce-two', executionSequence: 1, quantity: 2 });
  row.expiresAt = now;
  mock.productionLeaseEvent.create.mockImplementation(async ({ data }) => {
    const event = { ...renewal, ...data, expiresAt: new Date(now.getTime() + data.leaseSeconds! * 1000) } as ProductionLeaseEvent;
    row.events.push(event); return event;
  });
  return row;
}
it.each([false, undefined, 'true'])('recovery requires explicit original-run continuation %s', originalRunContinuationConfirmed => {
  expect(productionRecoveryActionSchema.safeParse({ ...recovery, originalRunContinuationConfirmed }).success).toBe(false);
});
it.each([{ quantity: 3 }, { principalHash: 'other' }, { expiresAt: now }, { executionSequence: 0 },
  { reviewedRequirementsDigest: 'wrong' }, { reason: 'short' }, { leaseSeconds: 901 }, { evidenceReference: '' }])('recovery rejects supplied authority or invalid review %j', change => {
  expect(productionRecoveryActionSchema.safeParse({ ...recovery, ...change }).success).toBe(false);
});
it('recovery is administrator-only before touching the database', async () => {
  await expect(recoverStartedProduction(tx(), operator, 'job-one', 'item-one', claim.id, recovery)).rejects.toMatchObject({ status: 403 });
  expect(mock.$executeRaw).not.toHaveBeenCalled(); expect(mock.fulfillmentItem.findUnique).not.toHaveBeenCalled();
});
it('reviewed recovery preserves the run, records the reviewer, and restores only original-principal continuation', async () => {
  const row = await expiredStarted();
  const result = await recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery);
  expect(result).toMatchObject({ created: true, reservation: { claimId: row.id, quantity: 3, eventSequence: 1, state: 'STARTED', executionAuthorized: false } });
  expect(mock.productionLeaseEvent.create.mock.calls[0][0].data).toMatchObject({ authority: 'ADMIN', actorId: 'reviewer',
    reviewedExecutionEventId: row.executionEvents[1].id, sequence: 1, reason: recovery.reason });
  expect(row.principalHash).toBe(createHash('sha256').update(credential).digest('hex'));
  expect(productionExecutionView(row, row.executionEvents)).toMatchObject({ producedQuantity: 2, shippedQuantity: 0, deliveredQuantity: 0, executionSequence: 2 });
  const advance = { ...start, requestKey: 'after-recovery', kind: 'PRODUCED' as const, quantity: 3, executionSequence: 2, leaseEventSequence: 1 };
  await expect(recordProductionExecution(tx(), reviewer, 'job-one', 'item-one', row.id, advance)).rejects.toMatchObject({ status: 403 });
  await expect(recordProductionExecution(tx(), operator, 'job-one', 'item-one', row.id, { ...advance, leaseEventSequence: 0 })).rejects.toThrow('fence');
  expect((await recordProductionExecution(tx(), operator, 'job-one', 'item-one', row.id, advance)).progress.producedQuantity).toBe(3);
  expect(mock.productionClaim.create).not.toHaveBeenCalled();
  expect((await readProductionClaim(tx(), reviewer, 'job-one', 'item-one', row.id)).recoveryReviews).toMatchObject([
    { executionSequence: 2, eventSequence: 1, evidenceReference: recovery.evidenceReference }]);
  expect((await readProductionClaim(tx(), operator, 'job-one', 'item-one', row.id)).recoveryReviews).toEqual([]);
});
it('recovery exact replay survives new progress, holds, expiry and credential rotation without new work', async () => {
  const row = await expiredStarted();
  await recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery);
  row.events[0].expiresAt = now;
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('later hold'));
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-credential');
  expect((await recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).created).toBe(false);
  expect(mock.productionLeaseEvent.create).toHaveBeenCalledTimes(1);
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id,
    { ...recovery, evidenceReference: 'different' })).rejects.toThrow('different terms');
  vi.mocked(publications.requirePublicationAdmin).mockRejectedValue(new Error('reviewer revoked'));
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('revoked');
});
it.each([{ claimSequence: 2 }, { eventSequence: 1 }, { executionSequence: 1 }])('recovery refuses stale fences %j', async change => {
  const row = await expiredStarted();
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, { ...recovery, ...change })).rejects.toThrow('fences');
  expect(mock.productionLeaseEvent.create).not.toHaveBeenCalled();
});
it('new recovery refuses rotated credentials, missing configuration and revoked original administrators', async () => {
  const row = await expiredStarted();
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-rotated-production-credential');
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('unavailable');
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', '');
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('unavailable');
  row.authority = 'ADMIN'; row.actorId = 'original-admin'; row.principalHash = createHash('sha256').update('ADMIN:original-admin').digest('hex');
  vi.mocked(publications.requirePublicationAdmin).mockImplementation(async (_tx, id) => {
    if (id === 'original-admin') throw new Error('original administrator revoked');
    return { id } as never;
  });
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('revoked');
  expect(mock.productionLeaseEvent.create).not.toHaveBeenCalled();
});
it('recovery cannot forgive changed original requirements or fresh holds', async () => {
  const row = await expiredStarted();
  for (const change of [{ reviewedRequirementsDigest: 'b'.repeat(64) }, {}]) {
    if (!Object.keys(change).length) vi.mocked(production.requireProductionArtifact).mockResolvedValue({ requirement: { remainingQuantity: 2 } } as never);
    await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, { ...recovery, ...change })).rejects.toThrow('changed');
  }
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('fresh hold'));
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('hold');
  expect(mock.productionLeaseEvent.create).not.toHaveBeenCalled();
});
it('live, unstarted, superseded and delivered runs cannot be recovered', async () => {
  const row = await expiredStarted();
  row.expiresAt = claim.expiresAt;
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('expired');
  row.expiresAt = now;
  mock.productionClaim.findFirst.mockResolvedValue({ ...row, id: 'superseding' } as never);
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('fences');
  mock.productionClaim.findFirst.mockResolvedValue(row as never);
  row.executionEvents[1] = { ...row.executionEvents[1], kind: 'DELIVERED', producedQuantity: 3, shippedQuantity: 3, deliveredQuantity: 3 };
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('nonterminal');
  row.executionEvents = [];
  await expect(recoverStartedProduction(tx(), reviewer, 'job-one', 'item-one', row.id, recovery)).rejects.toThrow('started');
  expect(mock.productionLeaseEvent.create).not.toHaveBeenCalled();
});
