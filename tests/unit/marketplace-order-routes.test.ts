import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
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
const request = () => new NextRequest('http://localhost/api/admin/orders');
const context = () => ({ params: Promise.resolve({ id: 'marketplace-order' }) });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'USER' } });
  mocks.user.mockResolvedValue({ role: 'USER' });
  mocks.list.mockResolvedValue([syntheticMarketplaceOrder()]);
  mocks.detail.mockResolvedValue(syntheticMarketplaceOrder());
  mocks.count.mockResolvedValue(1);
  mocks.transaction.mockImplementation(work => work({ order: { findUnique: mocks.detail, findMany: mocks.list, count: mocks.count } }));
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
  const response = await adminUpdate(new Request('http://localhost/test', { method: 'PATCH',
    body: JSON.stringify({ status: 'PAID', expectedUpdatedAt: '2026-01-01T00:00:00.000Z',
      manualSettlement: { method: 'BANK_TRANSFER', reference: 'Synthetic evidence', confirmed: true } }) }), context());
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: 'ORDER_ORIGIN_MISMATCH' });
  expect(mocks.closeSession).not.toHaveBeenCalled(); expect(mocks.transaction).not.toHaveBeenCalled();
  expect(mocks.lifecycle).not.toHaveBeenCalled();
});
