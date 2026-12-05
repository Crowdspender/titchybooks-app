import { beforeEach, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/orders/[id]/terms/route';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';

const mocks = vi.hoisted(() => ({ auth: vi.fn(), user: vi.fn(), detail: vi.fn(), transaction: vi.fn() }));
vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: mocks.user }, $transaction: mocks.transaction } }));

const request = () => new Request('http://localhost/api/orders/marketplace-order/terms');
const context = () => ({ params: Promise.resolve({ id: 'marketplace-order' }) });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'USER' } });
  mocks.user.mockResolvedValue({ role: 'USER' });
  mocks.detail.mockResolvedValue(syntheticMarketplaceOrder());
  mocks.transaction.mockImplementation(work => work({ order: { findUnique: mocks.detail } }));
});

it('returns the accepted evidence to the owning buyer, privately cached and buyer-anonymous', async () => {
  const response = await GET(request(), context());

  expect(response.status).toBe(200);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
  const body = await response.json();
  expect(body.terms).toMatchObject({
    orderId: 'marketplace-order',
    quoteId: 'private-quote-id',
    currency: 'GBP',
    amountsReconciled: true,
  });
  expect(body.terms.evidenceDigest).toMatch(/^[0-9a-f]{64}$/);
  // The retrieval half must report the disclosure gap rather than read as closed.
  expect(body.terms.disclosure.complete).toBe(false);
  expect(body.terms.disclosure.missing.map((entry: { id: string }) => entry.id))
    .toEqual(expect.arrayContaining(['merchant-identity', 'hosted-access-term', 'privacy-consent']));
  // The evidence may be quoted in a dispute, so it must carry no buyer identity
  // and none of the internal request, payment or operator material on the row.
  const serialized = JSON.stringify(body);
  for (const secret of ['buyer@example.invalid', 'Émilie Buyer', 'private-password-hash', 'private-request-key',
    'private-request-digest', 'private-operator-notes', 'private-payment-proof', 'private-provider-session',
    'Must not leak', 'unrelated-vault']) {
    expect(serialized).not.toContain(secret);
  }
});

it('denies anonymous and deleted readers before reading any order', async () => {
  mocks.auth.mockResolvedValue(null);
  expect((await GET(request(), context())).status).toBe(401);
  expect(mocks.user).not.toHaveBeenCalled();
  expect(mocks.transaction).not.toHaveBeenCalled();

  mocks.auth.mockResolvedValue({ user: { id: 'independent-buyer', role: 'USER' } });
  mocks.user.mockResolvedValue(null);
  expect((await GET(request(), context())).status).toBe(401);
  expect(mocks.transaction).not.toHaveBeenCalled();
});

it('answers 404 for a missing order without projecting anything', async () => {
  mocks.detail.mockResolvedValue(null);

  const response = await GET(request(), context());

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'Not found' });
});

it('does not let another buyer or an author read someone else’s accepted terms', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'moon-author', role: 'ADMIN' } });

  const response = await GET(request(), context());

  expect(response.status).toBe(403);
  expect(JSON.stringify(await response.json())).not.toContain('evidenceDigest');
});

it('rechecks administrator revocation after the order read', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'revoked-admin', role: 'ADMIN' } });
  mocks.user.mockResolvedValueOnce({ role: 'ADMIN' }).mockResolvedValueOnce({ role: 'USER' });

  const response = await GET(request(), context());

  expect(response.status).toBe(403);
  expect(JSON.stringify(await response.json())).not.toContain('evidenceDigest');
});

it('allows a currently authorized administrator despite a stale session role', async () => {
  mocks.auth.mockResolvedValue({ user: { id: 'current-admin', role: 'USER' } });
  mocks.user.mockResolvedValue({ role: 'ADMIN' });

  const response = await GET(request(), context());

  expect(response.status).toBe(200);
  expect((await response.json()).terms.orderId).toBe('marketplace-order');
});

it('refuses to fabricate terms for a legacy Studio print order', async () => {
  const legacy = syntheticMarketplaceOrder();
  legacy.origin = 'LEGACY_PRINT';
  mocks.detail.mockResolvedValue(legacy);

  const response = await GET(request(), context());

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'No marketplace acceptance evidence exists for this order.' });
});

it('refuses an unsealed row that carries no acceptance evidence', async () => {
  const unsealed = syntheticMarketplaceOrder();
  unsealed.checkoutQuoteId = null;
  mocks.detail.mockResolvedValue(unsealed);

  const response = await GET(request(), context());

  expect(response.status).toBe(404);
  expect(response.headers.get('Cache-Control')).toBe('private, no-store');
});

it('refuses a marketplace row whose stored evidence no longer reconciles', async () => {
  const tampered = syntheticMarketplaceOrder();
  const accepted = tampered.expectedMinorAmount;
  if (accepted === null) throw new Error('The fixture must carry an accepted charge to tamper with.');
  tampered.expectedMinorAmount = accepted + 1;
  mocks.detail.mockResolvedValue(tampered);

  const response = await GET(request(), context());

  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: 'No marketplace acceptance evidence exists for this order.' });
});

it('answers a clean 500 without leaking driver details when the read fails', async () => {
  mocks.transaction.mockRejectedValue(new Error('connect failed: postgresql://user:secret@host/db'));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  const response = await GET(request(), context());

  expect(response.status).toBe(500);
  const body = await response.json();
  expect(body).toEqual({ error: 'This operation could not be completed. Please retry.' });
  expect(JSON.stringify(body)).not.toContain('secret');
  expect(JSON.stringify(log.mock.calls)).not.toContain('secret@host');
  expect(log).toHaveBeenCalledTimes(1);
  log.mockRestore();
});
