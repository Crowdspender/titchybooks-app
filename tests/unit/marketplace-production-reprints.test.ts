import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Prisma, ReprintAuthorization, ReprintClaim, ReprintLeaseEvent, ReprintExecutionEvent, ReprintClosure } from '@prisma/client';
import { authorizeReprint, prepareReprintAuthorization, reprintAuthorizationSchema, reprintClosureSchema, reserveReprint,
  recordReprintExecution, recoverStartedReprint, closeReprintUnstarted, readReprint, updateReprintLease } from '@/lib/marketplace/production-reprints';
import * as admission from '@/lib/marketplace/readiness-admission';
import * as publications from '@/lib/marketplace/publications';
import * as production from '@/lib/marketplace/production';
vi.mock('@/lib/marketplace/publications', () => ({ requirePublicationAdmin: vi.fn() }));
vi.mock('@/lib/marketplace/production', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/production')>('@/lib/marketplace/production'), requireProductionArtifact: vi.fn() }));
const credential = 'synthetic-replacement-original-credential';
const integration = { kind: 'INTEGRATION' as const, credential }, admin = { kind: 'ADMIN' as const, actorId: 'reviewer' };
const originalDigest = 'a'.repeat(64), approvedDigest = 'b'.repeat(64), now = new Date('2030-01-01Z');
const approvalInput = { requestKey: 'approval', expectedAuthorizationSequence: 0, originalDeliveryEventId: 'original-delivered',
  reviewedRequirementsDigest: originalDigest, quantity: 2, incidentReference: 'incident-one', incidentKind: 'DAMAGED',
  deliveredCopyReplacementConfirmed: true, reason: 'Two delivered copies have verified damage', evidenceReference: 'synthetic-review' };
const approval = { id: 'replacement', itemId: 'item', sequence: 1, versionId: 'sold-edition', printArtifactId: 'sold-artifact',
  originalDeliveryEventId: 'original-delivered', shippingSnapshot: { original: true }, reviewedRequirementsDigest: originalDigest,
  quantity: 2, actorId: 'reviewer', principalHash: createHash('sha256').update('ADMIN:reviewer').digest('hex'),
  createdAt: now, requestKey: 'approval', payloadDigest: '', reason: approvalInput.reason, evidenceReference: approvalInput.evidenceReference,
  incidentKind: 'DAMAGED', incidentReference: 'incident-one' } as ReprintAuthorization;
const start = { kind: 'START', requestKey: 'start', claimSequence: 1, leaseEventSequence: 0, executionSequence: 0, evidenceReference: 'synthetic-execution' };
let row: (ReprintClaim & { events: ReprintLeaseEvent[]; executionEvents: ReprintExecutionEvent[] }) | null;
let closed: ReprintClosure | null;
let mock: ReturnType<typeof database>;
function database() {
  return {
    $executeRaw: vi.fn().mockResolvedValue(1), $queryRaw: vi.fn().mockImplementation(async (parts: TemplateStringsArray) => {
      const query = parts.join('');
      if (query.includes('clock_timestamp')) return [{ now }];
      if (query.includes('AS "completedAt"')) return [{ completedAt: row?.executionEvents.at(-1)?.deliveredQuantity === 2 ? now : null }];
      if (query.includes('AS "originalDeliveryEventId"')) return [{ originalDeliveryEventId: 'original-delivered' }];
      return [{ requirementsDigest: query.includes('marketplace_reprint_') ? approvedDigest : originalDigest, eligible: true }];
    }),
    marketplaceControl: { findUnique: vi.fn().mockResolvedValue(null) },
    fulfillmentItem: { findUnique: vi.fn().mockResolvedValue({ id: 'item', jobId: 'job' }), findUniqueOrThrow: vi.fn().mockResolvedValue({
      id: 'item', jobId: 'job', versionId: 'sold-edition', printArtifactId: 'sold-artifact', job: { shippingSnapshot: { original: true } } }) },
    reprintAuthorization: { findUnique: vi.fn().mockImplementation(async ({ where }) => where.id ? { ...approval, item: { jobId: 'job' } } : null),
      findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockImplementation(async ({ data }) => ({ ...approval, ...data })) },
    reprintClaim: { findUnique: vi.fn().mockImplementation(async ({ where }) => where.id === row?.id || where.authorizationId_principalHash_requestKey?.requestKey === row?.requestKey ? structuredClone(row) : null),
      findFirst: vi.fn().mockImplementation(async () => structuredClone(row)), create: vi.fn().mockImplementation(async ({ data }) => {
        row = { ...data, id: 'claim', createdAt: now, expiresAt: new Date(now.getTime()+60000), events: [], executionEvents: [] }; return structuredClone(row);
      }) },
    reprintLeaseEvent: { findUnique: vi.fn().mockImplementation(async ({ where }) => row?.events.find(event => event.requestKey === where.claimId_principalHash_requestKey.requestKey) ?? null),
      create: vi.fn().mockImplementation(async ({ data }) => {
        const event = { id: 'lease', createdAt: now, expiresAt: new Date(now.getTime()+data.leaseSeconds*1000), ...data } as ReprintLeaseEvent;
        row!.events.push(event); return event;
      }) },
    reprintExecutionEvent: { findUnique: vi.fn().mockImplementation(async ({ where }) => row?.executionEvents.find(event => event.requestKey === where.claimId_principalHash_requestKey.requestKey) ?? null),
      create: vi.fn().mockImplementation(async ({ data }) => {
        const event = { id: `execution-${data.sequence}`, createdAt: now, ...data } as ReprintExecutionEvent; row!.executionEvents.push(event); return event;
      }) },
    reprintClosure: { findUnique: vi.fn().mockImplementation(async () => closed), create: vi.fn().mockImplementation(async ({ data }) => {
      closed = { id: 'closure', createdAt: now, ...data }; return closed;
    }) },
  };
}
const tx = () => mock as unknown as Prisma.TransactionClient;
const reservation = { requestKey: 'reserve', requirementsDigest: approvedDigest, leaseSeconds: 60 };
beforeEach(() => {
  row = null; closed = null; mock = database(); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET',credential);
  vi.spyOn(admission, 'requireMarketplaceProductionAdmission').mockResolvedValue();
  vi.mocked(publications.requirePublicationAdmin).mockResolvedValue({ id: 'reviewer' } as never);
  vi.mocked(production.requireProductionArtifact).mockResolvedValue({ requirement: { remainingQuantity: 3 } } as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.clearAllMocks(); });
it.each([{ quantity: 0 }, { quantity: 10001 }, { quantity: '2' }, { incidentKind: 'LOST' }, { incidentKind: 'UNDELIVERED' },
  { deliveredCopyReplacementConfirmed: false }, { shippingAddress: {} }, { printArtifactId: 'new' }, { pricePence: 0 },
  { principalHash: 'raw' }, { originalDeliveryEventId: '' }, { reviewedRequirementsDigest: 'bad' }, { incidentReference: '' }])('replacement approval strictly refuses unsupported terms %j', extra => {
  expect(reprintAuthorizationSchema.safeParse({ ...approvalInput, ...extra }).success).toBe(false);
});
it.each([{ noProductionConfirmed: false }, { executionSequence: 1 }, { claimSequence: -1 }, { leaseEventSequence: -1 }])('unstarted closure strictly requires reconciled evidence %j', extra => {
  expect(reprintClosureSchema.safeParse({ kind: 'CLOSE_UNSTARTED', requestKey: 'close', claimSequence: 0, leaseEventSequence: 0,
    executionSequence: 0, noProductionConfirmed: true, reason: approvalInput.reason, evidenceReference: 'synthetic', ...extra }).success).toBe(false);
});
it('integration credentials can never approve or review recovery', async () => {
  await expect(authorizeReprint(tx(),integration,'job','item',approvalInput)).rejects.toMatchObject({ status: 403 });
  await expect(recoverStartedReprint(tx(),integration,'replacement','claim',{})).rejects.toMatchObject({ status: 403 });
  expect(mock.$executeRaw).not.toHaveBeenCalled();
});
it('approval binds server-owned exact delivery, artifact and original shipping; replay creates no replacement', async () => {
  const result = await authorizeReprint(tx(),admin,'job','item',approvalInput);
  expect(result.authorization).toMatchObject({ replacementQuantity: 2, createsSale: false, createsCommission: false, changesOriginalCounts: false });
  const data = mock.reprintAuthorization.create.mock.calls[0][0].data;
  expect(data).toMatchObject({ originalDeliveryEventId: 'original-delivered', printArtifactId: 'sold-artifact', versionId: 'sold-edition', shippingSnapshot: { original: true } });
  mock.reprintAuthorization.findUnique.mockResolvedValue({ ...approval, ...data, closure: null } as never);
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('later hold'));
  expect((await authorizeReprint(tx(),admin,'job','item',approvalInput)).created).toBe(false);
  expect(mock.reprintAuthorization.create).toHaveBeenCalledTimes(1);
  await expect(authorizeReprint(tx(),admin,'job','item',{ ...approvalInput, quantity: 1 })).rejects.toThrow('different terms');
});
it('checks production admission after remaining replacement reads and before persistence', async () => {
  mock.fulfillmentItem.findUniqueOrThrow.mockImplementationOnce(async () => {
    vi.mocked(admission.requireMarketplaceProductionAdmission).mockRejectedValueOnce(new Error('production grant expired'));
    return { id: 'item', jobId: 'job', versionId: 'sold-edition', printArtifactId: 'sold-artifact', job: { shippingSnapshot: { original: true } } };
  });
  await expect(authorizeReprint(tx(), admin, 'job', 'item', approvalInput)).rejects.toThrow('expired');
  expect(mock.reprintAuthorization.create).not.toHaveBeenCalled();
});
it('replacement admission locks configuration and assets before the production item fence', async () => {
  await reserveReprint(tx(), integration, 'replacement', reservation);
  const sql = mock.$executeRaw.mock.calls.map(call => call[0].join(''));
  expect(sql[0]).toContain('741010, 1'); expect(sql[1]).toContain('741001, 1');
  expect(sql[2]).toContain('marketplace_production_lock');
});
it('approval requires full original delivery and reviewed quantities, with one unresolved case', async () => {
  await expect(authorizeReprint(tx(),admin,'job','item',{ ...approvalInput, quantity: 4 })).rejects.toThrow('bounded');
  mock.reprintAuthorization.findFirst.mockResolvedValue({ ...approval, closure: null } as never);
  await expect(authorizeReprint(tx(),admin,'job','item',{ ...approvalInput, expectedAuthorizationSequence: 1 })).rejects.toThrow('unresolved');
  mock.$queryRaw.mockImplementation(async () => [{ requirementsDigest: originalDigest, originalDeliveryEventId: null }] as never);
  await expect(prepareReprintAuthorization(tx(),admin,'job','item')).rejects.toThrow('complete verified');
});
it('replacement progress is separate, bounded, original-principal-only and exact replay is frozen', async () => {
  const reserved = await reserveReprint(tx(),integration,'replacement',reservation);
  expect(reserved.reservation.quantity).toBe(2);
  await recordReprintExecution(tx(),integration,'replacement','claim',start);
  await expect(recordReprintExecution(tx(),admin,'replacement','claim',{ ...start, kind: 'PRODUCED', quantity: 1, executionSequence: 1 })).rejects.toMatchObject({ status: 403 });
  await expect(recordReprintExecution(tx(),integration,'replacement','claim',{ ...start, requestKey: 'too-many', kind: 'PRODUCED', quantity: 3, executionSequence: 1 })).rejects.toThrow('approved');
  await expect(recordReprintExecution(tx(),integration,'replacement','claim',{ ...start, requestKey: 'early', kind: 'SHIPPED', quantity: 1, executionSequence: 1 })).rejects.toThrow('preceding-phase');
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('later hold'));
  expect((await recordReprintExecution(tx(),integration,'replacement','claim',start)).created).toBe(false);
  expect((await reserveReprint(tx(),integration,'replacement',reservation)).created).toBe(false);
  expect(mock.reprintExecutionEvent.create).toHaveBeenCalledTimes(1); expect(mock.reprintClaim.create).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(await readReprint(tx(),integration,'replacement'))).not.toMatch(/principalHash|payloadDigest|shippingSnapshot|evidenceReference|credential/);
});
it('reviewed replacement recovery preserves original principal, counters and START uniqueness', async () => {
  await reserveReprint(tx(),integration,'replacement',reservation); await recordReprintExecution(tx(),integration,'replacement','claim',start);
  row!.expiresAt = now;
  const input = { kind: 'RECOVER_STARTED', requestKey: 'recover', claimSequence: 1, eventSequence: 0, executionSequence: 1,
    reviewedRequirementsDigest: approvedDigest, leaseSeconds: 60, originalRunContinuationConfirmed: true,
    reason: approvalInput.reason, evidenceReference: 'synthetic-recovery' };
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET','synthetic-rotated-replacement-credential');
  await expect(recoverStartedReprint(tx(),admin,'replacement','claim',input)).rejects.toThrow('unavailable');
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET',credential);
  const result = await recoverStartedReprint(tx(),admin,'replacement','claim',input);
  expect(result).toMatchObject({ reservation: { eventSequence: 1, quantity: 2, state: 'STARTED' }, progress: { producedQuantity: 0, executionSequence: 1 } });
  expect(mock.reprintLeaseEvent.create.mock.calls[0][0].data).toMatchObject({ actorId: 'reviewer', reviewedExecutionEventId: 'execution-1' });
  const action = { ...start, kind: 'PRODUCED', requestKey: 'produce', executionSequence: 1, leaseEventSequence: 1, quantity: 2 };
  await recordReprintExecution(tx(),integration,'replacement','claim',action);
  await expect(updateReprintLease(tx(),integration,'replacement','claim',{ kind: 'RELEASE_UNSTARTED', requestKey: 'clear', claimSequence: 1,
    eventSequence: 1, noProductionConfirmed: true, reason: approvalInput.reason, evidenceReference: 'synthetic' })).rejects.toThrow('Started');
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('later hold'));
  expect((await recoverStartedReprint(tx(),admin,'replacement','claim',input)).created).toBe(false);
  expect(mock.reprintClaim.create).toHaveBeenCalledTimes(1); expect(mock.reprintLeaseEvent.create).toHaveBeenCalledTimes(1);
});
it('explicit unstarted closure is fenced and replay remains confirmed during later holds', async () => {
  const input = { kind: 'CLOSE_UNSTARTED', requestKey: 'close', claimSequence: 0, leaseEventSequence: 0, executionSequence: 0,
    noProductionConfirmed: true, reason: approvalInput.reason, evidenceReference: 'synthetic-no-production' };
  await expect(closeReprintUnstarted(tx(),admin,'replacement',{ ...input, claimSequence: 1 })).rejects.toThrow('fences');
  expect((await closeReprintUnstarted(tx(),admin,'replacement',input)).authorization.state).toBe('CLOSED_UNSTARTED');
  vi.mocked(production.requireProductionArtifact).mockRejectedValue(new Error('hold'));
  expect((await closeReprintUnstarted(tx(),admin,'replacement',input)).created).toBe(false);
  expect(mock.reprintClosure.create).toHaveBeenCalledTimes(1);
});
