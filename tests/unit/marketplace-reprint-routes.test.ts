import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import * as adminRoute from '@/app/api/admin/marketplace/production/reprints/[[...path]]/route';
import * as integrationRoute from '@/app/api/production/v1/reprints/[[...path]]/route';
import { authorizeReprintRequest, isAuthorizedReprintMutation } from '@/lib/marketplace/production-auth';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { MarketplaceAdminRequired } from '@/lib/marketplace/control';
const m = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), transaction: vi.fn(), constraints: vi.fn(), pdf: vi.fn(),
  list: vi.fn(), detail: vi.fn(), prepareApproval: vi.fn(), approve: vi.fn(), prepare: vi.fn(), reserve: vi.fn(), history: vi.fn(),
  lease: vi.fn(), execution: vi.fn(), recovery: vi.fn(), closure: vi.fn(), claims: vi.fn(), events: vi.fn() }));
vi.mock('@/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: m.user }, $transaction: m.transaction } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: m.rate }));
vi.mock('@/lib/marketplace/production-downloads', () => ({ productionPdfResponse: m.pdf }));
vi.mock('@/lib/marketplace/production-reprints', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/production-reprints')>('@/lib/marketplace/production-reprints'),
  listReprints: m.list, readReprint: m.detail, prepareReprintAuthorization: m.prepareApproval, authorizeReprint: m.approve,
  prepareReprintClaim: m.prepare, reserveReprint: m.reserve, readReprintClaim: m.history, updateReprintLease: m.lease,
  recordReprintExecution: m.execution, recoverStartedReprint: m.recovery, closeReprintUnstarted: m.closure,
  readReprintClaims: m.claims, readReprintEvents: m.events }));
const secret = 'synthetic-reprint-route-original-credential', integrationBase = '/api/production/v1/reprints', adminBase = '/api/admin/marketplace/production/reprints';
const tx = { $executeRawUnsafe: m.constraints };
const reservation = { requestKey: 'reserve', requirementsDigest: 'a'.repeat(64), leaseSeconds: 60 };
const approval = { requestKey: 'approve', expectedAuthorizationSequence: 0, originalDeliveryEventId: 'delivered',
  reviewedRequirementsDigest: 'a'.repeat(64), quantity: 2, incidentReference: 'incident', incidentKind: 'DEFECTIVE',
  deliveredCopyReplacementConfirmed: true, reason: 'Delivered defective copies reconciled', evidenceReference: 'synthetic' };
const lease = { requestKey: 'renew', kind: 'RENEW', claimSequence: 1, eventSequence: 0, leaseSeconds: 120 };
const execution = { requestKey: 'start', kind: 'START', claimSequence: 1, leaseEventSequence: 0, executionSequence: 0, evidenceReference: 'synthetic' };
const recovery = { requestKey: 'recover', kind: 'RECOVER_STARTED', claimSequence: 1, eventSequence: 0, executionSequence: 1,
  reviewedRequirementsDigest: 'a'.repeat(64), leaseSeconds: 60, originalRunContinuationConfirmed: true, reason: approval.reason, evidenceReference: 'synthetic' };
const closure = { requestKey: 'close', kind: 'CLOSE_UNSTARTED', claimSequence: 0, leaseEventSequence: 0, executionSequence: 0,
  noProductionConfirmed: true, reason: approval.reason, evidenceReference: 'synthetic' };
function request(path: string, body?: unknown, headers: Record<string,string> = {}, method = body === undefined ? 'GET' : 'POST') {
  return new Request(`http://localhost${path}`,{ method, headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
function privateResponse(response: Response) {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0'); expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
}
beforeEach(() => {
  Object.values(m).forEach(mock => mock.mockReset()); vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET',secret);
  m.auth.mockResolvedValue({ user: { id: 'reviewer', role: 'ADMIN' } }); m.user.mockResolvedValue({ id: 'reviewer',role: 'ADMIN' });
  m.rate.mockResolvedValue({ allowed: true }); m.constraints.mockResolvedValue(0); m.transaction.mockImplementation(work => work(tx));
  for (const service of [m.list,m.detail,m.prepareApproval,m.approve,m.prepare,m.reserve,m.history,m.lease,m.execution,m.recovery,m.closure,m.claims,m.events]) {
    service.mockResolvedValue({ purpose: 'DELIVERED_COPY_REPLACEMENT_ONLY',executionAuthorized: false,created: false });
  }
  m.pdf.mockResolvedValue(new Response('synthetic-pdf'));
});
afterEach(() => vi.unstubAllEnvs());
it.each([
  ['',undefined,m.list], ['/replacement',undefined,m.detail], ['/replacement/reservation',undefined,m.prepare],
  ['/replacement/claims/claim',undefined,m.history], ['/replacement/history',undefined,m.claims],
  ['/replacement/claims/claim/history',undefined,m.events], ['/replacement/reservation',reservation,m.reserve],
  ['/replacement/claims/claim/lease',lease,m.lease], ['/replacement/claims/claim/execution',execution,m.execution],
] as const)('integration exact approved-work adapter %s uses current principal and appropriate isolation', async (suffix,body,service) => {
  const response = await (body ? integrationRoute.POST : integrationRoute.GET)(request(integrationBase+suffix,body));
  expect(response.status).toBe(200); privateResponse(response); expect(service).toHaveBeenCalled();
  expect(service.mock.calls[0][1]).toEqual({ kind: 'INTEGRATION',credential: secret });
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: suffix === '' ? Prisma.TransactionIsolationLevel.RepeatableRead : Prisma.TransactionIsolationLevel.ReadCommitted,timeout: 15000 });
  expect(m.constraints).toHaveBeenCalledTimes(body ? 1 : 0); expect(m.auth).not.toHaveBeenCalled();
});
it.each(['/replacement/closure','/replacement/claims/claim/recovery','/jobs/job/items/item/authorization'])('integration cannot approve administrator operation %s', async suffix => {
  expect(() => authorizeReprintRequest(request(integrationBase+suffix,closure))).toThrow('not valid');
  expect(isAuthorizedReprintMutation(request(integrationBase+suffix,closure))).toBe(false);
  const response = await integrationRoute.POST(request(integrationBase+suffix,closure)); expect([403,404]).toContain(response.status);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.auth).not.toHaveBeenCalled();
});
it.each(['/replacement/reservation/extra','/replacement/claims/claim/lease/extra','/replacement/claims/claim/execution/extra','/replacement/artifact'])('proxy does not admit a nonmutation or unsupported route %s', suffix => {
  expect(isAuthorizedReprintMutation(request(integrationBase+suffix,reservation))).toBe(false);
});
it.each(['','wrong','synthetic-cron-token-that-is-long-enough'])('integration refuses invalid credential %s before database work', async token => {
  const response = await integrationRoute.GET(request(integrationBase,undefined,{ authorization: token ? `Bearer ${token}` : '' }));
  expect(response.status).toBe(401); expect(m.transaction).not.toHaveBeenCalled();
});
it.each([['/jobs/job/items/item/authorization',approval,m.approve], ['/replacement/closure',closure,m.closure],
  ['/replacement/claims/claim/recovery',recovery,m.recovery]] as const)('admin reviewed mutation %s requires session provenance and exact confirmed input', async (suffix,input,service) => {
  expect((await adminRoute.POST(request(adminBase+suffix,input))).status).toBe(403); expect(m.auth).not.toHaveBeenCalled();
  const response = await adminRoute.POST(request(adminBase+suffix,input,{ origin: 'http://localhost' }));
  expect(response.status).toBe(200); privateResponse(response); expect(service.mock.calls[0][1]).toEqual({ kind: 'ADMIN',actorId: 'reviewer' });
  expect(m.constraints).toHaveBeenCalledWith('SET CONSTRAINTS ALL IMMEDIATE');
});
it.each([{ deliveredCopyReplacementConfirmed: false }, { incidentKind: 'LOST' }, { quantity: 0 }, { shippingAddress: {} }, { actorId: 'forged' }])('admin approval rejects unsupported or caller authority %j', extra => {
  return adminRoute.POST(request(adminBase+'/jobs/job/items/item/authorization',{ ...approval,...extra },{ origin: 'http://localhost' })).then(response => {
    expect(response.status).toBe(400); expect(m.transaction).not.toHaveBeenCalled();
  });
});
it('pagination is bounded and unknown or duplicate query parameters never reach readers', async () => {
  expect((await integrationRoute.GET(request(integrationBase+'?limit=3&cursor=last'))).status).toBe(200);
  expect(m.list).toHaveBeenCalledWith(tx,{ kind: 'INTEGRATION',credential: secret },{ limit: 3,cursor: 'last' });
  m.transaction.mockClear();
  for (const query of ['limit=21','limit=2&limit=3','page=1']) expect((await integrationRoute.GET(request(integrationBase+'?'+query))).status).toBe(400);
  expect((await integrationRoute.GET(request(integrationBase+'/replacement?quantity=2'))).status).toBe(400); expect(m.transaction).not.toHaveBeenCalled();
});
it('separate claim and event pages accept only bounded independent cursors and are never proxy mutations', async () => {
  expect((await integrationRoute.GET(request(integrationBase+'/replacement/history?cursor=old&limit=2'))).status).toBe(200);
  expect(m.claims).toHaveBeenCalledWith(tx, { kind: 'INTEGRATION', credential: secret }, 'replacement', { cursor: 'old', limit: 2 });
  expect((await integrationRoute.GET(request(integrationBase+'/replacement/claims/claim/history?leaseBefore=22&executionBefore=19&limit=3'))).status).toBe(200);
  expect(m.events).toHaveBeenCalledWith(tx, { kind: 'INTEGRATION', credential: secret }, 'replacement', 'claim', { leaseBefore: 22, executionBefore: 19, limit: 3 });
  for (const query of ['limit=21', 'leaseBefore=0', 'executionBefore=-1', 'claimId=forged', 'leaseBefore=1&leaseBefore=2']) {
    expect((await integrationRoute.GET(request(integrationBase+'/replacement/claims/claim/history?'+query))).status).toBe(400);
  }
  expect(isAuthorizedReprintMutation(request(integrationBase+'/replacement/history', reservation))).toBe(false);
  expect((await adminRoute.POST(request(adminBase+'/replacement/history', reservation, { origin: 'http://localhost' }))).status).toBe(405);
});
it('HEAD is private and body-free; artifact adapter binds the approved replacement identifier', async () => {
  const response = await integrationRoute.HEAD(request(integrationBase+'/replacement',undefined,{},'HEAD'));
  expect(await response.text()).toBe(''); privateResponse(response);
  await integrationRoute.GET(request(integrationBase+'/replacement/artifact'));
  expect(m.pdf).toHaveBeenCalledWith(expect.any(Request),'reprint','reprint',false,'replacement');
});
it('fresh role, capability, body bounds and rate failures remain private and never confirm new writes', async () => {
  m.user.mockResolvedValue({ role: 'USER' }); expect((await adminRoute.POST(request(adminBase+'/replacement/closure',closure,{ origin: 'http://localhost' }))).status).toBe(403);
  m.user.mockResolvedValue({ id: 'reviewer',role: 'ADMIN' }); m.closure.mockRejectedValue(new MarketplaceAdminRequired());
  expect((await adminRoute.POST(request(adminBase+'/replacement/closure',closure,{ origin: 'http://localhost' }))).status).toBe(403);
  m.reserve.mockRejectedValue(new MarketplaceUnavailable('production'));
  expect((await integrationRoute.POST(request(integrationBase+'/replacement/reservation',reservation))).status).toBe(503);
  m.transaction.mockClear(); m.rate.mockResolvedValue({ allowed: false });
  expect((await integrationRoute.POST(request(integrationBase+'/replacement/reservation',reservation))).status).toBe(429); expect(m.transaction).not.toHaveBeenCalled();
});
