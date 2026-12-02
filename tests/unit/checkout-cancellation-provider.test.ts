import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PaymentAttempt, Prisma } from '@prisma/client';
import { assessShutdownClosure } from '@/lib/marketplace/checkout-shutdown';
import { buildMarketplaceCheckoutRequest } from '@/lib/stripe';
import { checkoutMayExpire, checkoutClosedUnpaid, readCanonicalCheckoutClosure } from '@/lib/orders/checkout-cancellation-provider';

const sdk = vi.hoisted(() => ({ sessions: { retrieve: vi.fn(), list: vi.fn(), create: vi.fn(), expire: vi.fn() },
  intents: { retrieve: vi.fn(), cancel: vi.fn(), confirm: vi.fn() }, charges: { list: vi.fn(), retrieve: vi.fn() },
  refunds: { list: vi.fn(), retrieve: vi.fn() }, disputes: { list: vi.fn() } }));
vi.mock('@/lib/stripe', async original => ({ ...await original<typeof import('@/lib/stripe')>(),
  getStripeClient: () => ({ checkout: { sessions: sdk.sessions }, paymentIntents: sdk.intents,
    charges: sdk.charges, refunds: sdk.refunds, disputes: sdk.disputes }) }));
const context = { accountId: 'acct_one', livemode: false };
const attempt: PaymentAttempt = { id: 'attempt_one', orderId: 'order_one', sequence: 1, idempotencyKey: 'frozen',
  expectedMinorAmount: 2740, currency: 'GBP', livemode: false, providerAccountId: 'acct_one',
  providerRequest: { metadata: { origin: 'MARKETPLACE' } }, status: 'OPEN', sessionId: 'cs_one', paymentIntentId: null,
  requestStartedAt: new Date(), providerSnapshot: null, failureCode: null, createdAt: new Date(), updatedAt: new Date() };
let session: Stripe.Checkout.Session, intent: Stripe.PaymentIntent;
afterEach(() => {
  for (const write of [sdk.sessions.create, sdk.sessions.expire, sdk.intents.cancel, sdk.intents.confirm]) {
    expect(write).not.toHaveBeenCalled();
  }
});
beforeEach(() => {
  vi.resetAllMocks();
  session = { id: 'cs_one', mode: 'payment', livemode: false, metadata: { orderId: 'order_one', attemptId: 'attempt_one', origin: 'MARKETPLACE' },
    client_reference_id: 'order_one', currency: 'gbp', amount_total: 2740, amount_subtotal: 2740,
    automatic_tax: { enabled: false }, total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 },
    payment_intent: null, payment_status: 'unpaid', status: 'open', billing_address_collection: 'required',
    allow_promotion_codes: false, payment_method_types: ['card'], after_expiration: { recovery: { enabled: false } },
    customer_details: { email: 'private@example.invalid', address: { country: 'GB', line1: 'private address' } },
  } as unknown as Stripe.Checkout.Session;
  intent = { id: 'pi_one', livemode: false, metadata: { ...session.metadata }, amount: 2740, amount_received: 0,
    currency: 'gbp', status: 'requires_payment_method', latest_charge: null } as unknown as Stripe.PaymentIntent;
  sdk.sessions.retrieve.mockImplementation(async () => structuredClone(session));
  sdk.sessions.list.mockImplementation(async () => ({ data: [structuredClone(session)], has_more: false }));
  sdk.intents.retrieve.mockImplementation(async () => structuredClone(intent));
  sdk.charges.list.mockResolvedValue({ data: [], has_more: false });
  sdk.refunds.list.mockResolvedValue({ data: [], has_more: false }); sdk.disputes.list.mockResolvedValue({ data: [], has_more: false });
  sdk.refunds.retrieve.mockImplementation(async (id: string) => {
    const pages = await Promise.all(sdk.refunds.list.mock.results.map(result => result.value));
    return pages.flatMap(page => page.data).find((refund: Stripe.Refund) => refund.id === id);
  });
});
it.each([false, true])('verifies open expiry and fresh expired closure with an intent: %s', async withIntent => {
  if (withIntent) session.payment_intent = intent.id;
  let proof = await readCanonicalCheckoutClosure(attempt, context);
  expect(checkoutMayExpire(proof)).toBe(true); expect(checkoutClosedUnpaid(proof)).toBe(false);
  session.status = 'expired';
  proof = await readCanonicalCheckoutClosure(attempt, context);
  expect(checkoutClosedUnpaid(proof)).toBe(!withIntent);
  if (withIntent) { intent.status = 'canceled'; expect(checkoutClosedUnpaid(await readCanonicalCheckoutClosure(attempt, context))).toBe(true); }
  expect(JSON.stringify(proof)).not.toMatch(/private|customer_details|email|address/);
  expect(sdk.sessions.create).not.toHaveBeenCalled(); expect(sdk.sessions.expire).not.toHaveBeenCalled();
  expect(sdk.intents.cancel).not.toHaveBeenCalled(); expect(sdk.intents.confirm).not.toHaveBeenCalled();
});
it('passes canonical Stripe observations through the shutdown classifier without making any provider writes', async () => {
  const order = { id: attempt.orderId, origin: 'MARKETPLACE' as const, expectedMinorAmount: 2740, currency: 'GBP' };
  const retained = { ...attempt, sessionId: null, providerRequest: JSON.parse(JSON.stringify(buildMarketplaceCheckoutRequest({
    orderId: order.id, attemptId: attempt.id, idempotencyKey: attempt.idempotencyKey, amountMinor: order.expectedMinorAmount,
  }))) as Prisma.JsonValue };
  const classify = async () => assessShutdownClosure(order, retained, await readCanonicalCheckoutClosure(retained, context));
  expect(await classify()).toBe('EXPIRY_CANDIDATE');
  session.status = 'expired';
  expect(await classify()).toBe('UNPAID_SESSION_CLOSED');
  session.payment_intent = intent.id;
  intent.status = 'processing';
  expect(await classify()).toBe('PAYMENT_RECONCILIATION');
  expect(sdk.sessions.create).not.toHaveBeenCalled();
  expect(sdk.sessions.expire).not.toHaveBeenCalled();
  expect(sdk.intents.cancel).not.toHaveBeenCalled();
});
it.each(['processing', 'requires_capture', 'requires_action', 'requires_confirmation', 'succeeded'] as const)('never expires or closes %s intents', async status => {
  session.payment_intent = intent.id; intent.status = status;
  expect(checkoutMayExpire(await readCanonicalCheckoutClosure(attempt, context))).toBe(false);
  session.status = 'expired'; expect(checkoutClosedUnpaid(await readCanonicalCheckoutClosure(attempt, context))).toBe(false);
});
it.each([
  ['session identity', () => { session.id = 'other'; }], ['origin', () => { session.metadata!.origin = 'LEGACY'; }],
  ['order', () => { session.client_reference_id = 'other'; }], ['mode', () => { session.livemode = true; }],
  ['currency', () => { session.currency = 'eur'; }], ['amount', () => { session.amount_total = 2741; }],
  ['billing', () => { session.billing_address_collection = 'auto'; }], ['promotion', () => { session.allow_promotion_codes = true; }],
  ['recovery', () => { session.after_expiration!.recovery!.enabled = true; }],
  ['tax', () => { session.automatic_tax!.enabled = true; }], ['methods', () => { session.payment_method_types = ['card', 'link']; }],
] as const)('cannot authorize expiry with %s mismatch', async (_name, mutate) => {
  mutate(); let safe = false;
  try { safe = checkoutMayExpire(await readCanonicalCheckoutClosure(attempt, context)); } catch { /* Canonical rejection also refuses writes. */ }
  expect(safe).toBe(false);
});
it.each([{ accountId: 'acct_other', livemode: false }, { accountId: 'acct_one', livemode: true }])('rejects context %j before discovery', async ctx => {
  await expect(readCanonicalCheckoutClosure(attempt, ctx)).rejects.toMatchObject({ code: 'PAYMENT_REVIEW_REQUIRED' });
  expect(sdk.sessions.list).not.toHaveBeenCalled();
});
it.each(['empty', 'multiple', 'conflict', 'incomplete'] as const)('rejects %s discovery even for a known session', async kind => {
  sdk.sessions.list.mockResolvedValue({ data: kind === 'empty' || kind === 'incomplete' ? [] : kind === 'multiple'
    ? [session, { ...session, id: 'cs_other' }] : [{ ...session, id: 'cs_other' }], has_more: kind === 'incomplete' });
  await expect(readCanonicalCheckoutClosure(attempt, context)).rejects.toThrow();
});
it('traverses direct discovery past unrelated sessions and never uses search', async () => {
  sdk.sessions.list.mockImplementation(async ({ starting_after }) => starting_after
    ? { data: [session], has_more: false } : { data: [{ ...session, id: 'cs_unrelated', metadata: {} }], has_more: true });
  expect(checkoutMayExpire(await readCanonicalCheckoutClosure({ ...attempt, sessionId: null }, context))).toBe(true);
  expect(sdk.sessions.list).toHaveBeenCalledWith({ limit: 100, starting_after: 'cs_unrelated',
    created: { gte: Math.floor(attempt.requestStartedAt!.getTime() / 1000) - 60 } });
});
it.each(['recovery', 'intent'] as const)('detects changing %s facts between reads', async kind => {
  if (kind === 'intent') {
    session.payment_intent = intent.id;
    sdk.intents.retrieve.mockResolvedValueOnce(structuredClone(intent)).mockImplementation(async () => ({ ...intent, status: 'processing' }));
  } else sdk.sessions.retrieve.mockResolvedValueOnce(structuredClone(session)).mockImplementation(async () => ({ ...session,
    after_expiration: { recovery: { enabled: true } } }));
  await expect(readCanonicalCheckoutClosure(attempt, context)).rejects.toThrow('Canonical provider state changed');
});
it('retains capture and adjustment facts without permission to expire', async () => {
  session.payment_intent = intent.id; intent.status = 'succeeded'; intent.amount_received = 2740; intent.latest_charge = 'ch_one';
  session.status = 'complete'; session.payment_status = 'paid';
  const charge = { id: 'ch_one', payment_intent: 'pi_one', currency: 'gbp', livemode: false, paid: true, captured: true,
    status: 'succeeded', amount_captured: 2740, amount_refunded: 0, disputed: false };
  sdk.charges.list.mockResolvedValue({ data: [charge], has_more: false }); sdk.charges.retrieve.mockResolvedValue(charge);
  const proof = await readCanonicalCheckoutClosure(attempt, context);
  expect(proof.financialProof).toMatchObject({ status: 'SUCCEEDED', receivedMinor: 2740, reviewReasons: [] });
  expect(checkoutMayExpire(proof)).toBe(false); expect(checkoutClosedUnpaid(proof)).toBe(false);
});

it.each(['failed-refund', 'pending-refund', 'succeeded-refund', 'dispute'] as const)
('retains canonical %s facts even when received money is zero and blocks expiry/closure', async fault => {
  session.payment_intent = intent.id;
  const charge = { id: 'ch_one', payment_intent: intent.id, currency: 'gbp', livemode: false,
    paid: false, captured: false, status: 'failed', amount_captured: 0, amount_refunded: 0, disputed: fault === 'dispute' };
  sdk.charges.list.mockResolvedValue({ data: [charge], has_more: false });
  sdk.charges.retrieve.mockResolvedValue(charge);
  if (fault === 'dispute') sdk.disputes.list.mockResolvedValue({ data: [{ id: 'dp_one', charge: charge.id,
    payment_intent: intent.id, currency: 'gbp', livemode: false, amount: 1, status: 'needs_response' }], has_more: false });
  else sdk.refunds.list.mockResolvedValue({ data: [{ id: 're_one', charge: charge.id, payment_intent: intent.id,
    currency: 'gbp', amount: 0, status: fault.split('-')[0] }], has_more: false });
  const open = await readCanonicalCheckoutClosure(attempt, context);
  expect(open.financialProof.receivedMinor).toBe(0);
  expect(fault === 'dispute' ? open.financialProof.disputes : open.financialProof.refunds).toHaveLength(1);
  expect(checkoutMayExpire(open)).toBe(false);
  session.status = 'expired'; intent.status = 'canceled';
  expect(checkoutClosedUnpaid(await readCanonicalCheckoutClosure(attempt, context))).toBe(false);
});

it.each(['acknowledgment', 'generic-unpaid', 'unknown', 'incomplete-financials'] as const)
('never treats %s as fresh canonical unpaid closure proof', async fault => {
  session.status = 'expired';
  if (fault === 'acknowledgment') sdk.sessions.retrieve.mockResolvedValue({ id: session.id, status: 'expired', payment_status: 'unpaid' });
  if (fault === 'generic-unpaid') session.status = null;
  if (fault === 'unknown') sdk.sessions.retrieve.mockResolvedValue(undefined);
  if (fault === 'incomplete-financials') session.amount_subtotal = null;
  let closed = false;
  try { closed = checkoutClosedUnpaid(await readCanonicalCheckoutClosure(attempt, context)); } catch { /* Unknown remains unqualified. */ }
  expect(closed).toBe(false);
});

it.each(['amount', 'currency', 'order', 'payment-status', 'identity'] as const)
('rejects a changing session %s during stable financial rechecks', async fault => {
  const changed = structuredClone(session);
  if (fault === 'amount') changed.amount_total!++;
  if (fault === 'currency') changed.currency = 'eur';
  if (fault === 'order') changed.metadata!.orderId = 'foreign-order';
  if (fault === 'payment-status') changed.payment_status = 'paid';
  if (fault === 'identity') changed.id = 'cs_foreign';
  sdk.sessions.retrieve.mockResolvedValueOnce(structuredClone(session)).mockResolvedValueOnce(structuredClone(session)).mockResolvedValue(changed);
  await expect(readCanonicalCheckoutClosure(attempt, context)).rejects.toThrow('Canonical provider state changed');
});

it.each(['received-money', 'currency', 'mode', 'order', 'latest-charge'] as const)
('rejects a changing intent %s without replacing request identity', async fault => {
  session.payment_intent = intent.id;
  const retained = structuredClone(attempt), changed = structuredClone(intent);
  if (fault === 'received-money') changed.amount_received = 1;
  if (fault === 'currency') changed.currency = 'eur';
  if (fault === 'mode') changed.livemode = true;
  if (fault === 'order') changed.metadata.orderId = 'foreign-order';
  if (fault === 'latest-charge') changed.latest_charge = 'ch_late';
  sdk.intents.retrieve.mockResolvedValueOnce(structuredClone(intent)).mockResolvedValue(changed);
  await expect(readCanonicalCheckoutClosure(attempt, context)).rejects.toThrow('Canonical provider state changed');
  expect(attempt).toEqual(retained);
});

it('retains an unknown response and recovers only through fresh exact-identity reads of the same attempt', async () => {
  const retained = structuredClone(attempt);
  sdk.sessions.retrieve.mockRejectedValueOnce(new Error('Synthetic read unavailable'));
  await expect(readCanonicalCheckoutClosure(attempt, context)).rejects.toThrow('Synthetic read unavailable');
  expect(attempt).toEqual(retained);
  const open = await readCanonicalCheckoutClosure(attempt, context);
  expect(open).toMatchObject({ attemptId: retained.id, sessionId: retained.sessionId, financialProof: {
    expectedMinorAmount: retained.expectedMinorAmount, currency: 'GBP', receivedMinor: 0, refunds: [], disputes: [], reviewReasons: [] } });
  expect(checkoutMayExpire(open)).toBe(true); expect(checkoutClosedUnpaid(open)).toBe(false);
  session.status = 'expired';
  expect(checkoutClosedUnpaid(await readCanonicalCheckoutClosure(attempt, context))).toBe(true);
  expect(attempt).toEqual(retained);
});
