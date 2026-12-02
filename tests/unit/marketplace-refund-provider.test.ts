import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createMarketplaceProviderRefund, discoverMarketplaceProviderRefund, marketplaceRefundProviderRequest } from '@/lib/marketplace/refund-provider';

const sdk = vi.hoisted(() => ({ refunds: { create: vi.fn(), list: vi.fn() } }));
vi.mock('@/lib/stripe', () => ({ getStripeClient: () => sdk }));
const request = { amount: 199, currency: 'gbp' as const, payment_intent: 'pi_sold',
  metadata: { origin: 'MARKETPLACE' as const, orderId: 'order_sold', refundId: 'refund_reserved' } };
const observed = () => ({ ...request, id: 're_one', status: 'succeeded', charge: 'ch_sold', receipt_number: 'private-receipt',
  destination_details: { private_value: 'must not persist' } });
beforeEach(() => { vi.resetAllMocks(); sdk.refunds.create.mockResolvedValue(observed()); sdk.refunds.list.mockResolvedValue({ data: [], has_more: false }); });
afterEach(() => { vi.restoreAllMocks(); });

it('sends frozen pence without FX and minimizes observed data without treating it as canonical success', async () => {
  const result = await createMarketplaceProviderRefund(request, 'marketplace-refund:refund_reserved');
  expect(sdk.refunds.create).toHaveBeenCalledWith(request, { idempotencyKey: 'marketplace-refund:refund_reserved' });
  expect(result).toEqual({ ...request, id: 're_one', status: 'succeeded' });
  expect(JSON.stringify(result)).not.toMatch(/private|destination|receipt_number|charge/);
});
it('accepts expanded original intent identity and nullable nonterminal provider status', async () => {
  sdk.refunds.create.mockResolvedValue({ ...observed(), payment_intent: { id: 'pi_sold' }, status: null });
  expect(await createMarketplaceProviderRefund(request, 'same-key')).toMatchObject({ payment_intent: 'pi_sold', status: null });
});
it.each([
  ['amount', { amount: 198 }], ['currency', { currency: 'eur' }], ['intent', { payment_intent: 'pi_other' }],
  ['ID', { id: 'ch_not_refund' }], ['origin', { metadata: { ...request.metadata, origin: 'LEGACY_PRINT' } }],
  ['order', { metadata: { ...request.metadata, orderId: 'foreign' } }], ['reservation', { metadata: { ...request.metadata, refundId: 'foreign' } }],
  ['missing metadata', { metadata: null }],
])('rejects a provider %s mismatch without a usable receipt', async (_name, changes) => {
  sdk.refunds.create.mockResolvedValue({ ...observed(), ...changes });
  await expect(createMarketplaceProviderRefund(request, 'same-key')).rejects.toThrow('identity needs review');
});
it('recovers exact reservation metadata through every direct provider page without creating a refund', async () => {
  sdk.refunds.list.mockResolvedValueOnce({ data: [{ ...observed(), id: 're_unrelated', metadata: {} }], has_more: true })
    .mockResolvedValueOnce({ data: [observed()], has_more: false });
  expect(await discoverMarketplaceProviderRefund(request)).toEqual({ ...request, id: 're_one', status: 'succeeded' });
  expect(sdk.refunds.list.mock.calls[1][0]).toEqual({ payment_intent: 'pi_sold', limit: 100, starting_after: 're_unrelated' });
  expect(sdk.refunds.create).not.toHaveBeenCalled();
});
it('rejects matching refunds split across provider pages without creating a refund', async () => {
  sdk.refunds.list.mockResolvedValueOnce({ data: [observed()], has_more: true })
    .mockResolvedValueOnce({ data: [{ ...observed(), id: 're_two' }], has_more: false });
  await expect(discoverMarketplaceProviderRefund(request)).rejects.toThrow('identity needs review');
  expect(sdk.refunds.list.mock.calls[1][0]).toEqual({ payment_intent: 'pi_sold', limit: 100, starting_after: 're_one' });
  expect(sdk.refunds.create).not.toHaveBeenCalled();
});
it('absence is only absence, not failed-transfer evidence', async () => {
  expect(await discoverMarketplaceProviderRefund(request)).toBeNull(); expect(sdk.refunds.create).not.toHaveBeenCalled();
});
it('refuses multiple candidates and mismatched same-reservation metadata instead of reissuing', async () => {
  sdk.refunds.list.mockResolvedValueOnce({ data: [observed(), { ...observed(), id: 're_two' }], has_more: false });
  await expect(discoverMarketplaceProviderRefund(request)).rejects.toThrow('identity needs review');
  sdk.refunds.list.mockResolvedValueOnce({ data: [{ ...observed(), amount: 1 }], has_more: false });
  await expect(discoverMarketplaceProviderRefund(request)).rejects.toThrow('identity needs review');
  expect(sdk.refunds.create).not.toHaveBeenCalled();
});
it.each([
  { amount: 0 }, { amount: 1.1 }, { amount: 100000000 }, { currency: 'huf' }, { manual: true },
  { metadata: { ...request.metadata, email: 'private@example.invalid' } },
])('rejects unsafe or nonmarketplace frozen requests %j', change => {
  expect(marketplaceRefundProviderRequest.safeParse({ ...request, ...change }).success).toBe(false);
});
