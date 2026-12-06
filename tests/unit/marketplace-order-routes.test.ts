import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { AUTH_CAPABILITIES, type ProtectedSurface } from '@/lib/auth/capabilities';
import { GET as customerList } from '@/app/api/orders/route';
import { GET as customerDetail } from '@/app/api/orders/[id]/route';
import { GET as adminList } from '@/app/api/admin/orders/route';
import { GET as adminDetail, PATCH as adminUpdate } from '@/app/api/admin/orders/[id]/route';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), list: vi.fn(), detail: vi.fn(), count: vi.fn(),
  transaction: vi.fn(), closeSession: vi.fn(), lifecycle: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: mocks.user }, order: { findMany: mocks.list,
  findUnique: mocks.detail, count: mocks.count }, $transaction: mocks.transaction } }));
vi.mock('@/lib/orders/lifecycle', () => ({ applyOrderLifecycle: mocks.lifecycle }));
vi.mock('@/lib/orders/payment-reconciliation', () => ({ closeCheckoutSessionForManualSettlement: mocks.closeSession }));
// A real elevation needs a live session-registry row, a stored credential and a
// genuine WebAuthn assertion, which only the integration lane provides. What
// stays real here is the server-owned surface-to-capability map, so a PATCH on
// this route that is not covered by a granted capability still fails closed
// instead of being waved through by a hand-written allowlist.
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
      session: { sessionId: 'registered-session', userId: 'current-admin', privileged: true,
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
const request = () => new NextRequest('http://localhost/api/admin/orders');
const context = () => ({ params: Promise.resolve({ id: 'marketplace-order' }) });
const patch = () => new Request('http://localhost/test', { method: 'PATCH',
  body: JSON.stringify({ status: 'PAID', expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
    manualSettlement: { method: 'BANK_TRANSFER', reference: 'Synthetic evidence', confirmed: true } }) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'USER' } });
  mocks.user.mockResolvedValue({ role: 'USER' });
  mocks.list.mockResolvedValue([syntheticMarketplaceOrder()]);
  mocks.detail.mockResolvedValue(syntheticMarketplaceOrder());
  mocks.count.mockResolvedValue(1);
  mocks.transaction.mockImplementation(work => work({ order: { findUnique: mocks.detail, findMany: mocks.list, count: mocks.count } }));
  elevation.session = true; elevation.fresh = true;
  elevation.capabilities = new Set<string>(AUTH_CAPABILITIES);
});
it('returns only buyer-owned redacted marketplace list/detail with private caching', async () => {
  const list = await customerList();
  expect(list.status).toBe(200);
  expect(mocks.list.mock.calls[0][0]).toMatchObject({ where: { userId: 'independent-buyer' }, include: fulfillmentOrderInclude });
  const detail = await customerDetail(request(), context());
  expect(detail.status).toBe(200);
  expect(mocks.detail.mock.calls[0][0].include).toMatchObject(fulfillmentOrderInclude);
  for (const response of [list, detail]) {
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    const body = JSON.stringify(await response.json());
    expect(body).toContain('The accepted moon');
    for (const secret of ['private-', 'private/', 'buyer@example.invalid', 'configuration', 'commission', 'vaultEntries']) {
      expect(body).not.toContain(secret);
    }
  }
});
it('denies anonymous readers before any order lookup', async () => {
  mocks.auth.mockResolvedValue(null);
  expect((await customerList()).status).toBe(401);
  expect((await customerDetail(request(), context())).status).toBe(401);
  expect((await adminList(request())).status).toBe(403);
  expect((await adminDetail(request(), context())).status).toBe(403);
  expect(mocks.list).not.toHaveBeenCalled(); expect(mocks.detail).not.toHaveBeenCalled();
});
it('does not grant authors access to another buyer order or trust a stale admin session', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'moon-author', role: 'ADMIN' } });
  expect((await customerDetail(request(), context())).status).toBe(403);
  expect((await adminList(request())).status).toBe(403);
  expect((await adminDetail(request(), context())).status).toBe(403);
});
it('denies deleted readers and missing orders without projecting data', async () => {
  mocks.user.mockResolvedValue(null);
  expect((await customerDetail(request(), context())).status).toBe(401);
  expect(mocks.detail).not.toHaveBeenCalled();
  mocks.user.mockResolvedValue({ role: 'USER' }); mocks.detail.mockResolvedValue(null);
  expect((await customerDetail(request(), context())).status).toBe(404);
});
it('allows a currently authorized admin even when the session role is stale', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'current-admin', role: 'USER' } });
  mocks.user.mockResolvedValue({ role: 'ADMIN' });
  expect((await customerDetail(request(), context())).status).toBe(200);
  const list = await adminList(request()); const detail = await adminDetail(request(), context());
  expect(list.status).toBe(200); expect(detail.status).toBe(200);
  const body = await detail.json();
  expect(body.order.user).toEqual({ id: 'independent-buyer', email: 'buyer@example.invalid', name: 'Émilie Buyer' });
  expect(JSON.stringify(body)).not.toContain('passwordHash');
  expect(mocks.list.mock.calls[0][0].include).toMatchObject(fulfillmentOrderInclude);
});
it.each(['customer-detail', 'admin-list', 'admin-detail'])('rechecks admin revocation after order reads: %s', async surface => {
  mocks.auth.mockResolvedValue({ user: { id: 'revoked-admin', role: 'ADMIN' } });
  mocks.user.mockResolvedValueOnce({ role: 'ADMIN' }).mockResolvedValueOnce({ role: 'USER' });
  const response = surface === 'customer-detail' ? await customerDetail(request(), context())
    : surface === 'admin-list' ? await adminList(request()) : await adminDetail(request(), context());
  expect(response.status).toBe(403);
  expect(JSON.stringify(await response.json())).not.toContain('The accepted moon');
});
it('blocks legacy marketplace mutations before any provider or lifecycle work', async () => {
  mocks.user.mockResolvedValue({ role: 'ADMIN' });
  const response = await adminUpdate(patch(), context());
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'ORDER_ORIGIN_MISMATCH' });
  expect(mocks.closeSession).not.toHaveBeenCalled(); expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.lifecycle).not.toHaveBeenCalled();
});
// Every PATCH on this route is gated, not only the financial branches: an edit
// that is not financial today becomes financial the moment it can change an
// order's settled state. The refusal must land before the origin read, the
// provider session closure and the lifecycle transaction.
it.each([
  ['no registered session', false, true, AUTH_CAPABILITIES],
  ['no fresh passkey elevation', true, false, AUTH_CAPABILITIES],
  ['no ORDER_ADMINISTRATION grant', true, true, AUTH_CAPABILITIES.filter(entry => entry !== 'ORDER_ADMINISTRATION')],
] as const)('refuses an admin order PATCH with %s before any origin, provider or lifecycle work', async (_label, session, fresh, capabilities) => {
  mocks.user.mockResolvedValue({ role: 'ADMIN' });
  elevation.session = session; elevation.fresh = fresh; elevation.capabilities = new Set<string>(capabilities);
  const response = await adminUpdate(patch(), context());
  expect(response.status).toBe(403);
  expect(mocks.detail).not.toHaveBeenCalled();
  expect(mocks.closeSession).not.toHaveBeenCalled(); expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.lifecycle).not.toHaveBeenCalled();
});
it('keeps the order read available without elevation', async () => {
  mocks.user.mockResolvedValue({ role: 'ADMIN' });
  elevation.fresh = false;
  expect((await adminDetail(request(), context())).status).toBe(200);
});
