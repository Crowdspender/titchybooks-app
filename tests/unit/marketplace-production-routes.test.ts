import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { GET as queue } from '@/app/api/production/v1/jobs/route';
import { GET as detail } from '@/app/api/production/v1/jobs/[id]/route';
import { GET as admin } from '@/app/api/admin/marketplace/production/route';
import { GET as overview } from '@/app/api/admin/marketplace/production/overview/route';
import { authorizeProductionManifestRequest } from '@/lib/marketplace/production-http';
import { productionQueueQuerySchema } from '@/lib/marketplace/production';
import { MarketplaceUnavailable } from '@/lib/marketplace/readiness';
import { MarketplaceAdminRequired } from '@/lib/marketplace/control';
import { SubmissionError } from '@/lib/editor/submission-store';
import * as reservationRoute from '@/app/api/production/v1/jobs/[id]/items/[itemId]/reservation/route';
import * as historyRoute from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/route';
import { POST as leaseRoute } from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/lease/route';
import { POST as executionRoute } from '@/app/api/production/v1/jobs/[id]/items/[itemId]/claims/[claimId]/execution/route';
import * as adminReservationRoute from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/reservation/route';
import * as adminHistoryRoute from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/route';
import { POST as adminLeaseRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/lease/route';
import { POST as adminExecutionRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/execution/route';
import { POST as adminRecoveryRoute } from '@/app/api/admin/marketplace/production/jobs/[id]/items/[itemId]/claims/[claimId]/recovery/route';
import { productionItemResponse, PRODUCTION_BODY_LIMIT } from '@/lib/marketplace/production-mutations-http';
import { authorizeProductionReservationRequest } from '@/lib/marketplace/production-auth';

const m = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), rate: vi.fn(), transaction: vi.fn(),
  list: vi.fn(), read: vi.fn(), adminList: vi.fn(), adminRead: vi.fn(), overview: vi.fn(),
  prepare: vi.fn(), claim: vi.fn(), history: vi.fn(), lease: vi.fn(), execution: vi.fn(), recovery: vi.fn() }));
vi.mock('@/auth', () => ({ auth: m.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: m.user }, $transaction: m.transaction } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: m.rate }));
vi.mock('@/lib/marketplace/production', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/production')>('@/lib/marketplace/production'),
  listProductionJobs: m.list, readProductionManifest: m.read,
  adminProductionJobs: m.adminList, adminProductionManifest: m.adminRead, adminProductionOverview: m.overview,
}));
vi.mock('@/lib/marketplace/production-leases', async () => ({
  ...await vi.importActual<typeof import('@/lib/marketplace/production-leases')>('@/lib/marketplace/production-leases'),
  prepareProductionReservation: m.prepare, reserveProductionItem: m.claim, readProductionClaim: m.history,
  updateProductionLease: m.lease, recordProductionExecution: m.execution, recoverStartedProduction: m.recovery,
}));
const secret = 'synthetic-production-credential-for-tests';
const env = { MARKETPLACE_PRODUCTION_SECRET: secret, CRON_SECRET: 'synthetic-cron-credential-for-tests' };
const tx = { marker: 'consistent-production-read' };
const request = (path = '/api/production/v1/jobs', token: string | null = secret, method = 'GET') =>
  new Request(`http://localhost${path}`, { method, headers: token === null ? {} : { authorization: `Bearer ${token}` } });
function privateResponse(response: Response) {
  expect(response.headers.get('Cache-Control')).toBe('private, no-store, max-age=0');
  expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
}
beforeEach(() => {
  Object.values(m).forEach(mock => mock.mockReset());
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', secret); vi.stubEnv('CRON_SECRET', env.CRON_SECRET);
  m.rate.mockResolvedValue({ allowed: true });
  m.auth.mockResolvedValue({ user: { id: 'operator', role: 'ADMIN' } });
  m.user.mockResolvedValue({ id: 'operator', role: 'ADMIN' });
  m.transaction.mockImplementation(work => work(tx));
  m.list.mockImplementation(async (_tx, raw) => ({ items: [], ...productionQueueQuerySchema.parse(raw) }));
  m.read.mockResolvedValue({ jobId: 'original-job', purpose: 'REQUIREMENTS_ONLY', executionAuthorized: false });
  m.adminList.mockImplementation(async (_tx, _id, raw) => ({ items: [], ...productionQueueQuerySchema.parse(raw) }));
  m.adminRead.mockResolvedValue({ jobId: 'original-job' });
  m.overview.mockImplementation(async (_tx, _id, raw) => ({ items: [], purpose: 'FULFILLMENT_EVIDENCE_ONLY', executionAuthorized: false, ...productionQueueQuerySchema.parse(raw) }));
  for (const mock of [m.prepare, m.claim, m.history, m.lease, m.execution, m.recovery]) mock.mockResolvedValue({ purpose: 'EXECUTION_EVIDENCE_ONLY', executionAuthorized: false });
});
afterEach(() => vi.unstubAllEnvs());
it.each([null, '', 'wrong-production-credential-for-tests', env.CRON_SECRET])('rejects absent/wrong/cron credentials %j before database work', async token => {
  const response = await queue(request(undefined, token));
  expect(response.status).toBe(401); privateResponse(response);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.rate).not.toHaveBeenCalled(); expect(m.auth).not.toHaveBeenCalled();
  expect(await response.text()).not.toContain(secret);
});
it.each(['', 'short', ` ${secret}`, 'x'.repeat(513), 'x'.repeat(31) + '\n', 'x'.repeat(32) + '!'])('fails closed for invalid configuration %j', async value => {
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', value);
  const response = await queue(request()); expect(response.status).toBe(503); privateResponse(response);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.rate).not.toHaveBeenCalled();
});
it('rejects credential reuse and accepts rotation only with the new exact token', async () => {
  expect(() => authorizeProductionManifestRequest(request(), { ...env, CRON_SECRET: secret })).toThrow(MarketplaceUnavailable);
  const replacement = 'synthetic-rotated-production-credential';
  expect(() => authorizeProductionManifestRequest(request(), { ...env, MARKETPLACE_PRODUCTION_SECRET: replacement })).toThrow('authentication');
  expect(() => authorizeProductionManifestRequest(request(undefined, replacement), { ...env, MARKETPLACE_PRODUCTION_SECRET: replacement })).not.toThrow();
});
it.each(['/api/orders', '/api/queue/drain', '/api/production/v1/jobs/job/artifact', '/api/production/v1/jobs-evil', '/api/production/v2/jobs'])('never grants scoped authority on %s', path => {
  expect(() => authorizeProductionManifestRequest(request(path), env)).toThrow('not valid');
});
it.each(['POST', 'PATCH', 'DELETE', 'OPTIONS'])('does not authorize production mutation method %s', method => {
  expect(() => authorizeProductionManifestRequest(request(undefined, secret, method), env)).toThrow('not valid');
});
it.each(['bearer ', 'Bearer  ', 'Basic ', 'Bearer\t'])('requires an exact single bearer credential %j', prefix => {
  const req = new Request('http://localhost/api/production/v1/jobs', { headers: { authorization: prefix + secret } });
  expect(() => authorizeProductionManifestRequest(req, env)).toThrow('authentication');
});
it('uses consistent private bounded reads without session authority or exposing secrets', async () => {
  const response = await queue(request('/api/production/v1/jobs?cursor=original-cursor&limit=3'));
  expect(response.status).toBe(200); privateResponse(response);
  expect(m.list).toHaveBeenCalledWith(tx, { cursor: 'original-cursor', limit: '3' });
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  expect(m.auth).not.toHaveBeenCalled(); expect(m.user).not.toHaveBeenCalled();
  expect(m.rate).toHaveBeenCalledWith(expect.stringMatching(/^marketplace:production:manifest-read:[a-f0-9]{64}$/),
    { limit: 120, windowMs: 60000 });
  expect(await response.text()).not.toContain(secret);
  const result = await detail(request('/api/production/v1/jobs/original-job'), { params: Promise.resolve({ id: 'original-job' }) });
  expect(result.status).toBe(200); privateResponse(result); expect(m.read).toHaveBeenCalledWith(tx, 'original-job');
});
it.each(['limit=0', 'limit=21', 'limit=1.5', 'cursor=', 'cursor=../bad', 'page=2', 'limit=2&limit=3', '__proto__=bad'])('rejects ambiguous/unbounded queue query %s', async query => {
  const response = await queue(request(`/api/production/v1/jobs?${query}`));
  expect(response.status).toBe(400); privateResponse(response);
});
it('rejects detail query overrides and passes HEAD through the same authorization', async () => {
  const response = await detail(request('/api/production/v1/jobs/original-job?version=latest'), { params: Promise.resolve({ id: 'original-job' }) });
  expect(response.status).toBe(400); expect(m.read).not.toHaveBeenCalled();
  expect(() => authorizeProductionManifestRequest(request('/api/production/v1/jobs/original-job', secret, 'HEAD'), env)).not.toThrow();
});
it.each([new MarketplaceUnavailable('production'), new SubmissionError(409, 'Retained manifest held'), new SubmissionError(404, 'Requirement not found')])('preserves private gate/hold/missing errors %#', async error => {
  m.list.mockRejectedValue(error);
  const response = await queue(request()); expect(response.status).toBe(error.status); privateResponse(response);
});
it('durably rate-limits before loading production jobs', async () => {
  m.rate.mockResolvedValue({ allowed: false }); const response = await queue(request());
  expect(response.status).toBe(429); privateResponse(response); expect(m.transaction).not.toHaveBeenCalled();
});
it('requires fresh administrator authority independently of production credentials', async () => {
  m.user.mockResolvedValue({ id: 'operator', role: 'USER' });
  const response = await admin(request('/api/admin/marketplace/production'));
  expect(response.status).toBe(403); privateResponse(response); expect(m.transaction).not.toHaveBeenCalled();
  m.auth.mockResolvedValue(null); expect((await admin(request('/api/admin/marketplace/production'))).status).toBe(401);
});
it('uses the same manifest service with transaction-time role revocation fencing', async () => {
  let response = await admin(request('/api/admin/marketplace/production?jobId=original-job', null));
  expect(response.status).toBe(200); privateResponse(response); expect(m.adminRead).toHaveBeenCalledWith(tx, 'operator', 'original-job');
  m.adminList.mockRejectedValue(new MarketplaceAdminRequired());
  response = await admin(request('/api/admin/marketplace/production', null)); expect(response.status).toBe(403); privateResponse(response);
});

it('overview is a bounded private snapshot with principal rate limits and post-read role checks', async () => {
  const response = await overview(request('/api/admin/marketplace/production/overview?cursor=last-job&limit=7', null));
  expect(response.status).toBe(200); privateResponse(response);
  expect(await response.json()).toMatchObject({ purpose: 'FULFILLMENT_EVIDENCE_ONLY', executionAuthorized: false });
  expect(m.overview).toHaveBeenCalledWith(tx, 'operator', { cursor: 'last-job', limit: '7' });
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  expect(m.rate).toHaveBeenCalledWith('marketplace:production:overview:operator', { limit: 60, windowMs: 60000 });
  expect(m.user).toHaveBeenCalledTimes(2);
});
it.each(['limit=0', 'limit=21', 'limit=1.5', 'cursor=../bad', 'jobId=job-one&cursor=other-job', 'jobId=../bad', 'limit=2&limit=3', 'page=2'])('overview refuses ambiguous input %s', async query => {
  const response = await overview(request(`/api/admin/marketplace/production/overview?${query}`, null));
  expect(response.status).toBe(400); privateResponse(response);
});
it('administrator exact-job review supports finance deep links without widening integration manifests', async () => {
  m.overview.mockResolvedValue({ items: [], purpose: 'FULFILLMENT_EVIDENCE_ONLY', executionAuthorized: false });
  const response = await overview(request('/api/admin/marketplace/production/overview?jobId=job-one', null));
  expect(response.status).toBe(200); privateResponse(response);
  expect(m.overview).toHaveBeenCalledWith(tx, 'operator', { jobId: 'job-one' });
});
it('overview never accepts scoped credentials in place of a current administrator or writes', async () => {
  expect((await overview(request('/api/admin/marketplace/production/overview', secret, 'POST'))).status).toBe(405);
  m.auth.mockResolvedValue(null);
  expect((await overview(request('/api/admin/marketplace/production/overview'))).status).toBe(401);
  m.auth.mockResolvedValue({ user: { id: 'operator', role: 'ADMIN' } }); m.user.mockResolvedValue({ role: 'USER' });
  expect((await overview(request('/api/admin/marketplace/production/overview'))).status).toBe(403);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('overview fences revocation, unavailable production, and rate limits without leaking register data', async () => {
  m.user.mockResolvedValueOnce({ id: 'operator', role: 'ADMIN' }).mockResolvedValueOnce({ role: 'USER' });
  let response = await overview(request('/api/admin/marketplace/production/overview', null));
  expect(response.status).toBe(403); expect(await response.text()).not.toContain('FULFILLMENT_EVIDENCE_ONLY');
  m.user.mockResolvedValue({ id: 'operator', role: 'ADMIN' }); m.overview.mockRejectedValue(new MarketplaceUnavailable('production'));
  response = await overview(request('/api/admin/marketplace/production/overview', null)); expect(response.status).toBe(503); privateResponse(response);
  m.transaction.mockClear(); m.rate.mockResolvedValue({ allowed: false });
  expect((await overview(request('/api/admin/marketplace/production/overview', null))).status).toBe(429);
  expect(m.transaction).not.toHaveBeenCalled();
});

const ids = { id: 'job-one', itemId: 'item-one', claimId: 'claim-one' };
const itemBase = '/api/production/v1/jobs/job-one/items/item-one';
const adminBase = '/api/admin/marketplace/production/jobs/job-one/items/item-one';
const claimInput = { requestKey: 'reserve-one', requirementsDigest: 'a'.repeat(64), leaseSeconds: 60 };
const leaseInput = { requestKey: 'renew-one', kind: 'RENEW', claimSequence: 1, eventSequence: 0, leaseSeconds: 120 };
const executionInput = { requestKey: 'start-one', kind: 'START', claimSequence: 1, leaseEventSequence: 0, executionSequence: 0, evidenceReference: 'Synthetic original run' };
const recoveryInput = { requestKey: 'recover-one', kind: 'RECOVER_STARTED', claimSequence: 1, eventSequence: 0,
  executionSequence: 2, reviewedRequirementsDigest: 'a'.repeat(64), leaseSeconds: 60, originalRunContinuationConfirmed: true,
  reason: 'Original operator and units reconciled', evidenceReference: 'synthetic-review' };
const context = { params: Promise.resolve(ids) };
const reservationContext = { params: Promise.resolve({ id: ids.id, itemId: ids.itemId }) };
function post(path: string, body: unknown = claimInput, headers: Record<string, string> = {}) {
  return new Request(`http://localhost${path}`, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
it.each([null, env.CRON_SECRET, 'wrong-production-credential-for-tests'])('mutation refuses credentials %s before body/DB/session', async token => {
  const response = await reservationRoute.POST(post(`${itemBase}/reservation`, claimInput, { authorization: token ? `Bearer ${token}` : '' }), reservationContext);
  expect(response.status).toBe(401); privateResponse(response);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.rate).not.toHaveBeenCalled(); expect(m.auth).not.toHaveBeenCalled();
});
it.each([
  { origin: 'http://foreign.invalid' }, { referer: 'http://foreign.invalid/path' }, { origin: 'null' }, { referer: 'invalid' },
  { origin: 'http://localhost', referer: 'http://foreign.invalid/path' },
  { 'sec-fetch-site': 'cross-site', origin: 'http://localhost' }, { 'sec-fetch-site': 'same-site' },
] as Record<string, string>[])('mutation rejects browser provenance %j even with bearer', async headers => {
  const response = await reservationRoute.POST(post(`${itemBase}/reservation`, claimInput, headers), reservationContext);
  expect(response.status).toBe(403); expect(m.transaction).not.toHaveBeenCalled(); expect(m.rate).not.toHaveBeenCalled();
});
it.each([
  ['/api/orders', 'POST'], [`${itemBase}/reservation/extra`, 'POST'], [`${itemBase}/claims/claim-one`, 'POST'],
  [`${itemBase}/claims/claim-one/execution`, 'GET'], [`${itemBase}/claims/claim-one/lease`, 'HEAD'],
  [`${itemBase}/reservation`, 'PATCH'], [`${itemBase}/reservation`, 'OPTIONS'], [`${adminBase}/reservation`, 'POST'],
])('credential admission is exactly scoped to %s %s', (path, method) => {
  expect(() => authorizeProductionReservationRequest(request(path, secret, method), env)).toThrow('Production');
});
it.each([
  ['reservation', reservationRoute.POST, claimInput, m.claim],
  ['claims/claim-one/lease', leaseRoute, leaseInput, m.lease],
  ['claims/claim-one/execution', executionRoute, executionInput, m.execution],
] as const)('stateless POST %s uses strict service and READ COMMITTED', async (suffix, handler, input, service) => {
  const routeContext = suffix === 'reservation' ? reservationContext : context;
  const response = await handler(post(`${itemBase}/${suffix}`, input), routeContext as typeof context);
  expect(response.status).toBe(200); privateResponse(response);
  expect(await response.json()).toMatchObject({ executionAuthorized: false });
  expect(service).toHaveBeenCalledWith(tx, { kind: 'INTEGRATION', credential: secret }, ids.id, ids.itemId, ...(suffix === 'reservation' ? [input] : [ids.claimId, input]));
  expect(m.transaction.mock.calls[0][1]).toEqual({ isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted, timeout: 15000 });
  expect(m.auth).not.toHaveBeenCalled(); expect(m.user).not.toHaveBeenCalled();
  expect(JSON.stringify(m.rate.mock.calls)).not.toContain(secret);
});
it('preparation and fenced history GET/HEAD share private adapters without bodies', async () => {
  const response = await reservationRoute.GET(request(`${itemBase}/reservation`), reservationContext);
  expect(response.status).toBe(200); expect(m.prepare).toHaveBeenCalledWith(tx, { kind: 'INTEGRATION', credential: secret }, ids.id, ids.itemId);
  expect((await historyRoute.GET(request(`${itemBase}/claims/claim-one`), context)).status).toBe(200);
  expect(m.history).toHaveBeenCalledWith(tx, { kind: 'INTEGRATION', credential: secret }, ids.id, ids.itemId, ids.claimId);
  for (const [path, handler, ctx] of [[`${itemBase}/reservation`, reservationRoute.HEAD, reservationContext], [`${itemBase}/claims/claim-one`, historyRoute.HEAD, context]] as const) {
    const head = await handler(request(path, secret, 'HEAD'), ctx as typeof context);
    expect(head.status).toBe(200); privateResponse(head); expect(await head.text()).toBe('');
  }
  m.history.mockRejectedValue(new SubmissionError(404, 'Production reservation not found.'));
  const head = await historyRoute.HEAD(request(`${itemBase}/claims/claim-one`, secret, 'HEAD'), context);
  expect(head.status).toBe(404); privateResponse(head); expect(await head.text()).toBe('');
});
it.each([['reservation', { ...claimInput, quantity: 4 }], ['reservation', { ...claimInput, leaseSeconds: '60' }],
  ['claims/claim-one/lease', { ...leaseInput, actorId: 'other' }], ['claims/claim-one/execution', { ...executionInput, quantity: 3 }],
  ['claims/claim-one/execution', { ...executionInput, kind: 'DELIVERED', quantity: 10001 }]])('rejects caller authority/invalid input at %s', async (suffix, input) => {
  const operation = suffix === 'reservation' ? 'reservation' : suffix.endsWith('lease') ? 'lease' : 'execution';
  const response = await productionItemResponse(post(`${itemBase}/${suffix}`, input), operation === 'reservation' ? { id: ids.id, itemId: ids.itemId } : ids, operation);
  expect(response.status).toBe(400); expect(m.transaction).not.toHaveBeenCalled();
});
it.each(['text/plain', 'application/x-www-form-urlencoded', 'application/json-evil'])('rejects content type %s', async type => {
  expect((await reservationRoute.POST(post(`${itemBase}/reservation`, claimInput, { 'content-type': type }), reservationContext)).status).toBe(415);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('bounds streamed bodies, declared lengths and malformed JSON before transaction', async () => {
  const path = `${itemBase}/reservation`;
  expect((await reservationRoute.POST(post(path, claimInput, { 'content-length': String(PRODUCTION_BODY_LIMIT + 1) }), reservationContext)).status).toBe(413);
  expect((await reservationRoute.POST(post(path, { reason: 'x'.repeat(PRODUCTION_BODY_LIMIT) }), reservationContext)).status).toBe(413);
  expect((await reservationRoute.POST(post(path, claimInput, { 'content-length': 'invalid' }), reservationContext)).status).toBe(413);
  expect((await reservationRoute.POST(post(path, claimInput, { 'content-encoding': 'gzip' }), reservationContext)).status).toBe(415);
  const malformed = new Request(`http://localhost${path}`, { method: 'POST', headers: { authorization: `Bearer ${secret}`, 'content-type': 'application/json' }, body: '{' });
  expect((await reservationRoute.POST(malformed, reservationContext)).status).toBe(400);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('rejects query overrides, route/params mismatch and unsupported handler methods', async () => {
  expect((await reservationRoute.POST(post(`${itemBase}/reservation?quantity=5`), reservationContext)).status).toBe(400);
  expect((await reservationRoute.POST(post(`${itemBase}/reservation`), { params: Promise.resolve({ id: 'other-job', itemId: ids.itemId }) })).status).toBe(403);
  expect((await productionItemResponse(request(`${itemBase}/reservation`, secret, 'DELETE'), ids, 'reservation')).status).toBe(405);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('limits both principal and selected item before mutation', async () => {
  m.rate.mockResolvedValueOnce({ allowed: true }).mockResolvedValueOnce({ allowed: false });
  const response = await reservationRoute.POST(post(`${itemBase}/reservation`), reservationContext);
  expect(response.status).toBe(429); privateResponse(response); expect(m.rate).toHaveBeenCalledTimes(2); expect(m.transaction).not.toHaveBeenCalled();
});
it('admin mutations require same-origin evidence and current session role, never bearer authority', async () => {
  expect((await adminReservationRoute.POST(post(`${adminBase}/reservation`), reservationContext)).status).toBe(403);
  expect(m.auth).not.toHaveBeenCalled();
  m.auth.mockResolvedValue(null);
  expect((await adminReservationRoute.POST(post(`${adminBase}/reservation`, claimInput, { origin: 'http://localhost' }), reservationContext)).status).toBe(401);
  m.auth.mockResolvedValue({ user: { id: 'operator', role: 'ADMIN' } }); m.user.mockResolvedValue({ id: 'operator', role: 'USER' });
  expect((await adminReservationRoute.POST(post(`${adminBase}/reservation`, claimInput, { origin: 'http://localhost' }), reservationContext)).status).toBe(403);
  expect(m.transaction).not.toHaveBeenCalled();
});
it('admin adapters select session principal and preserve transaction-time revocation/gates', async () => {
  for (const [suffix, handler, input, service] of [['reservation', adminReservationRoute.POST, claimInput, m.claim],
    ['claims/claim-one/lease', adminLeaseRoute, leaseInput, m.lease], ['claims/claim-one/execution', adminExecutionRoute, executionInput, m.execution],
    ['claims/claim-one/recovery', adminRecoveryRoute, recoveryInput, m.recovery]] as const) {
    const response = await handler(post(`${adminBase}/${suffix}`, input, { origin: 'http://localhost', authorization: '' }), (suffix === 'reservation' ? reservationContext : context) as typeof context);
    expect(response.status).toBe(200);
    expect(service).toHaveBeenCalledWith(tx, { kind: 'ADMIN', actorId: 'operator' }, ids.id, ids.itemId, ...(suffix === 'reservation' ? [input] : [ids.claimId, input]));
  }
  expect((await adminReservationRoute.GET(request(`${adminBase}/reservation`, null), reservationContext)).status).toBe(200);
  expect((await adminHistoryRoute.HEAD(request(`${adminBase}/claims/claim-one`, null, 'HEAD'), context)).status).toBe(200);
  m.execution.mockRejectedValue(new MarketplaceAdminRequired());
  expect((await adminExecutionRoute(post(`${adminBase}/claims/claim-one/execution`, executionInput, { origin: 'http://localhost' }), context)).status).toBe(403);
  m.claim.mockRejectedValue(new MarketplaceUnavailable('production'));
  expect((await reservationRoute.POST(post(`${itemBase}/reservation`), reservationContext)).status).toBe(503);
});
it('recovery cannot be approved by an integration credential or bypass administrator provenance', async () => {
  expect((await productionItemResponse(post(`${itemBase}/claims/claim-one/recovery`, recoveryInput), ids, 'recovery')).status).toBe(403);
  expect(() => authorizeProductionReservationRequest(post(`${itemBase}/claims/claim-one/recovery`, recoveryInput), env)).toThrow();
  expect((await adminRecoveryRoute(post(`${adminBase}/claims/claim-one/recovery`, recoveryInput), context)).status).toBe(403);
  expect(m.transaction).not.toHaveBeenCalled(); expect(m.recovery).not.toHaveBeenCalled();
  m.auth.mockResolvedValue(null);
  expect((await adminRecoveryRoute(post(`${adminBase}/claims/claim-one/recovery`, recoveryInput, { origin: 'http://localhost' }), context)).status).toBe(401);
});
it.each([{ originalRunContinuationConfirmed: false }, { quantity: 3 }, { executionSequence: 0 }, { reviewedRequirementsDigest: 'bad' }])('recovery adapter rejects unconfirmed or supplied run authority %j', async change => {
  const response = await adminRecoveryRoute(post(`${adminBase}/claims/claim-one/recovery`, { ...recoveryInput, ...change }, { origin: 'http://localhost' }), context);
  expect(response.status).toBe(400); privateResponse(response); expect(m.transaction).not.toHaveBeenCalled();
});
it('recovery preserves fresh revocation, private errors and replay service output', async () => {
  m.recovery.mockResolvedValue({ created: false, reservation: { claimId: ids.claimId, quantity: 3, executionAuthorized: false } });
  const req = () => post(`${adminBase}/claims/claim-one/recovery`, recoveryInput, { origin: 'http://localhost' });
  let response = await adminRecoveryRoute(req(), context);
  expect(await response.json()).toMatchObject({ created: false, reservation: { quantity: 3 } }); privateResponse(response);
  m.recovery.mockRejectedValue(new MarketplaceAdminRequired());
  response = await adminRecoveryRoute(req(), context); expect(response.status).toBe(403); privateResponse(response);
  m.user.mockResolvedValue({ role: 'USER' }); m.transaction.mockClear();
  expect((await adminRecoveryRoute(req(), context)).status).toBe(403); expect(m.transaction).not.toHaveBeenCalled();
});
