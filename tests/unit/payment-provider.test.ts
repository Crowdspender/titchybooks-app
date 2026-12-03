import { beforeEach, expect, it, vi } from 'vitest';
import type Stripe from 'stripe';
import type { PaymentAttempt } from '@prisma/client';
import { readCanonicalAttempt, providerPages, discoverAttemptSessions } from '@/lib/orders/payment-provider';
import { projectPayment } from '@/lib/orders/payment-state';
const sdk = vi.hoisted(() => ({ sessions: { retrieve: vi.fn(), list: vi.fn() }, intents: { retrieve: vi.fn() },
  charges: { list: vi.fn(), retrieve: vi.fn() }, refunds: { list: vi.fn(), retrieve: vi.fn() }, disputes: { list: vi.fn() } }));
vi.mock('@/lib/stripe', () => ({ getStripeClient: () => ({ checkout: { sessions: sdk.sessions }, paymentIntents: sdk.intents,
  charges: sdk.charges, refunds: sdk.refunds, disputes: sdk.disputes }) }));
const context = { accountId: 'acct_one', livemode: false };
const attempt: PaymentAttempt = { id: 'attempt_one', orderId: 'order_one', sequence: 1, idempotencyKey: 'order:one:initial',
  expectedMinorAmount: 2740, currency: 'EUR', livemode: false, providerAccountId: 'acct_one', providerRequest: {},
  status: 'OPEN', sessionId: 'cs_one', paymentIntentId: null, requestStartedAt: new Date(), providerSnapshot: null,
  failureCode: null, createdAt: new Date(), updatedAt: new Date() };
let session: Stripe.Checkout.Session, intent: Stripe.PaymentIntent, charge: Stripe.Charge;
beforeEach(() => {
  vi.resetAllMocks();
  session = { id: 'cs_one', mode: 'payment', livemode: false, metadata: { orderId: 'order_one', attemptId: 'attempt_one' },
    client_reference_id: 'order_one', currency: 'eur', amount_total: 2740, amount_subtotal: 2740,
    automatic_tax: { enabled: false }, total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 },
    payment_intent: 'pi_one', payment_status: 'paid', status: 'complete' } as unknown as Stripe.Checkout.Session;
  intent = { id: 'pi_one', livemode: false, metadata: { orderId: 'order_one', attemptId: 'attempt_one' }, amount: 2740,
    amount_received: 2740, currency: 'eur', status: 'succeeded', latest_charge: 'ch_one' } as unknown as Stripe.PaymentIntent;
  charge = { id: 'ch_one', payment_intent: 'pi_one', currency: 'eur', livemode: false, paid: true, captured: true,
    status: 'succeeded', amount_captured: 2740, amount_refunded: 0, disputed: false } as Stripe.Charge;
  sdk.sessions.retrieve.mockImplementation(async () => ({ ...session })); sdk.sessions.list.mockResolvedValue({ data: [], has_more: false });
  sdk.intents.retrieve.mockImplementation(async () => ({ ...intent }));
  sdk.charges.list.mockImplementation(async () => ({ data: [{ ...charge }], has_more: false }));
  sdk.charges.retrieve.mockImplementation(async () => ({ ...charge }));
  sdk.refunds.list.mockResolvedValue({ data: [], has_more: false }); sdk.disputes.list.mockResolvedValue({ data: [], has_more: false });
  sdk.refunds.retrieve.mockImplementation(async (id: string) => {
    const pages = await Promise.all(sdk.refunds.list.mock.results.map(result => result.value));
    return pages.flatMap(page => page.data).find((refund: Stripe.Refund) => refund.id === id);
  });
});
async function projection(patch: Partial<PaymentAttempt> = {}, ctx = context) {
  const proof = await readCanonicalAttempt({ ...attempt, ...patch }, ctx);
  return projectPayment({ expectedMinorAmount: 2740, currency: 'EUR', fulfillment: 'PENDING_PAYMENT', hasManualSettlement: false }, [proof]);
}
it('proves session, intent, captured total, exact charge and account before settlement', async () => {
  expect(await projection()).toMatchObject({ state: 'PAID', hold: false, canSettle: true, summary: { receivedMinor: 2740 } });
  expect(sdk.charges.list).toHaveBeenCalledWith({ payment_intent: 'pi_one', limit: 100, starting_after: undefined });
});
it.each([
  null,
  { amount_discount: 0, amount_tax: 0, amount_shipping: null },
] as const)('accepts adjustment-free sessions with omitted details %j', async totalDetails => {
  session.total_details = totalDetails as Stripe.Checkout.Session['total_details'];
  expect(await projection()).toMatchObject({ state: 'PAID', hold: false, canSettle: true });
});
it.each([
  ['session identity', () => { session.id = 'cs_other'; }], ['order reference', () => { session.client_reference_id = 'other'; }],
  ['attempt reference', () => { session.metadata = { orderId: 'order_one', attemptId: 'other' }; }],
  ['subscription', () => { session.mode = 'subscription'; }], ['mode', () => { session.livemode = true; }],
  ['currency', () => { session.currency = 'gbp'; }], ['amount', () => { session.amount_total = 2800; }],
  ['tax', () => { session.automatic_tax!.enabled = true; }],
  ['adaptive pricing', () => { session.adaptive_pricing = { enabled: true }; }],
  ['discount', () => { session.total_details!.amount_discount = 100; }],
  ['intent identity', () => { intent.id = 'pi_other'; }], ['intent metadata', () => { intent.metadata = {}; }],
  ['intent mode', () => { intent.livemode = true; }], ['intent amount', () => { intent.amount = 2800; }],
  ['captured underpayment', () => { intent.amount_received = 2600; }], ['charge reference', () => { charge.payment_intent = 'pi_other'; }],
  ['charge currency', () => { charge.currency = 'gbp'; }], ['charge mode', () => { charge.livemode = true; }],
  ['unconfirmed capture', () => { charge.captured = false; }], ['latest charge', () => { intent.latest_charge = 'ch_missing'; }],
] as const)('holds canonical %s mismatches without settlement', async (_name, mutate) => {
  mutate(); expect(await projection()).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it('holds account mismatch and changed persisted PaymentIntent references', async () => {
  expect(await projection({}, { ...context, accountId: 'acct_other' })).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
  expect(await projection({ paymentIntentId: 'pi_previous' })).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it('supports legacy proofs without inventing new attempt metadata', async () => {
  session.metadata = { orderId: 'order_one' }; intent.metadata = { orderId: 'order_one' };
  expect(await projection({ providerRequest: { origin: 'LEGACY_STRIPE_SESSION' } })).toMatchObject({ state: 'PAID', canSettle: true });
});
function marketplaceAttempt() {
  session.currency = 'gbp'; session.metadata = { ...session.metadata, origin: 'MARKETPLACE' };
  session.billing_address_collection = 'required'; session.allow_promotion_codes = false;
  session.customer_details = { address: { country: 'GB', line1: 'private synthetic billing address' },
    email: 'private-buyer@example.invalid' } as Stripe.Checkout.Session['customer_details'];
  intent.currency = 'gbp'; intent.metadata = { ...intent.metadata, origin: 'MARKETPLACE' };
  charge.currency = 'gbp';
  return { ...attempt, currency: 'GBP', providerRequest: {
    metadata: { orderId: attempt.orderId, attemptId: attempt.id, origin: 'MARKETPLACE' },
    billing_address_collection: 'required', allow_promotion_codes: false, automatic_tax: { enabled: false },
  } };
}
async function marketplaceProjection(current: PaymentAttempt) {
  const proof = await readCanonicalAttempt(current, context);
  return { proof, result: projectPayment({ expectedMinorAmount: 2740, currency: 'GBP',
    fulfillment: 'PENDING_PAYMENT', hasManualSettlement: false }, [proof]) };
}
it('proves GBP marketplace captures with canonical UK billing without persisting provider personal data', async () => {
  const { proof, result } = await marketplaceProjection(marketplaceAttempt());
  expect(result).toMatchObject({ state: 'PAID', hold: false, canSettle: true });
  expect(proof.reviewReasons).toEqual([]);
  expect(JSON.stringify(proof)).not.toMatch(/private synthetic|private-buyer|customer_details|address|email/);
});
it.each([undefined, null, '', 'US', 'FR', 'gb', ' GB '])('holds unverified marketplace billing country %s after capture', async country => {
  const current = marketplaceAttempt(); session.customer_details!.address!.country = country as string | null;
  const { proof, result } = await marketplaceProjection(current);
  expect(proof.reviewReasons).toContain('marketplace-uk-billing-unverified');
  expect(result).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it.each([
  ['session origin', () => { delete session.metadata!.origin; }],
  ['intent origin', () => { delete intent.metadata.origin; }],
  ['billing collection', () => { session.billing_address_collection = 'auto'; }],
  ['provider codes', () => { session.allow_promotion_codes = true; }],
  ['provider currency', () => { session.currency = 'eur'; intent.currency = 'eur'; charge.currency = 'eur'; }],
] as const)('holds marketplace %s mismatches', async (_name, mutate) => {
  const current = marketplaceAttempt(); mutate();
  expect((await marketplaceProjection(current)).result).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it('holds marketplace processing with missing UK proof but does not condemn an open, not-yet-paid Checkout', async () => {
  const current = marketplaceAttempt(); session.customer_details = null; session.status = 'open';
  session.payment_status = 'unpaid'; intent.amount_received = 0; intent.latest_charge = null;
  sdk.charges.list.mockResolvedValue({ data: [], has_more: false });
  intent.status = 'processing';
  expect((await marketplaceProjection(current)).result).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
  intent.status = 'requires_payment_method';
  expect((await marketplaceProjection(current)).result).toMatchObject({ state: 'UNPAID', hold: false, canSettle: false });
  session.payment_intent = null;
  expect((await marketplaceProjection(current)).proof.reviewReasons).toEqual([]);
});
it('rechecks marketplace billing country during canonical retrieval', async () => {
  const current = marketplaceAttempt();
  sdk.sessions.retrieve.mockResolvedValueOnce({ ...session }).mockResolvedValueOnce({ ...session,
    customer_details: { ...session.customer_details, address: { ...session.customer_details!.address, country: 'US' } } });
  await expect(readCanonicalAttempt(current, context)).rejects.toThrow('Canonical provider state changed');
});
it('preserves historical GBP owner captures without inventing a marketplace billing requirement', async () => {
  session.currency = 'gbp'; intent.currency = 'gbp'; charge.currency = 'gbp'; session.customer_details = null;
  // A provider-added marker is not the persisted order/request origin.
  session.metadata!.origin = 'MARKETPLACE';
  expect((await marketplaceProjection({ ...attempt, currency: 'GBP' })).result).toMatchObject({ state: 'PAID', hold: false, canSettle: true });
});
it.each(['processing', 'requires_payment_method', 'canceled'] as const)('does not settle async %s', async status => {
  session.payment_status = 'unpaid'; intent.status = status; intent.amount_received = 0; intent.latest_charge = null;
  sdk.charges.list.mockResolvedValue({ data: [], has_more: false });
  expect(await projection()).toMatchObject({ canSettle: false });
});
it('does not replace an open recoverable async session with another charge', async () => {
  session.status = 'open'; session.payment_status = 'unpaid'; intent.status = 'requires_payment_method'; intent.amount_received = 0;
  intent.latest_charge = null; sdk.charges.list.mockResolvedValue({ data: [], has_more: false });
  expect(await projection()).toMatchObject({ state: 'UNPAID', hold: false });
});
it('retains canonical pending, failed and completed refunds across every page', async () => {
  const refund = { id: 're_one', charge: 'ch_one', payment_intent: 'pi_one', currency: 'eur', amount: 1000, status: 'succeeded' };
  sdk.refunds.list.mockImplementation(async ({ starting_after }) => starting_after
    ? { data: [{ ...refund, id: 're_pending', amount: 100, status: 'pending' }, { ...refund, id: 're_failed', amount: 200, status: 'failed' }], has_more: false }
    : { data: [refund], has_more: true });
  charge.amount_refunded = 1000;
  expect(await projection()).toMatchObject({ state: 'PARTIALLY_REFUNDED', hold: true,
    summary: { refundedMinor: 1000, pendingRefundMinor: 100, failedRefundMinor: 200, netReceivedMinor: 1740 } });
  expect(sdk.refunds.list).toHaveBeenCalledWith({ charge: 'ch_one', limit: 100, starting_after: 're_one' });
});
it('accepts an amount_refunded aggregate that includes in-flight refunds', async () => {
  const succeeded = { id: 're_one', charge: 'ch_one', payment_intent: 'pi_one', currency: 'eur', amount: 1000, status: 'succeeded' };
  const pending = { ...succeeded, id: 're_pending', amount: 100, status: 'pending' };
  sdk.refunds.list.mockResolvedValue({ data: [succeeded, pending], has_more: false });
  // Stripe may report amount_refunded including pending refunds; the succeeded+pending
  // aggregate must reconcile without a false snapshot-changed rejection.
  charge.amount_refunded = 1100;
  expect(await projection()).toMatchObject({ state: 'PARTIALLY_REFUNDED', hold: true,
    summary: { refundedMinor: 1000, pendingRefundMinor: 100, netReceivedMinor: 1740 } });
});
it('rejects a refund that changes from pending to succeeded during canonical retrieval', async () => {
  const pending = { id: 're_one', charge: 'ch_one', payment_intent: 'pi_one', currency: 'eur', amount: 1000, status: 'pending' };
  sdk.refunds.list.mockResolvedValue({ data: [pending], has_more: false });
  sdk.refunds.retrieve.mockResolvedValue({ ...pending, status: 'succeeded' });
  charge.amount_refunded = 1000;
  await expect(projection()).rejects.toThrow('Canonical provider state changed');
});
it('re-reads refunds after final session validation so a late status transition is rejected', async () => {
  let refund = { id: 're_one', charge: 'ch_one', payment_intent: 'pi_one', currency: 'eur', amount: 1000, status: 'pending' };
  sdk.refunds.list.mockResolvedValue({ data: [refund], has_more: false });
  sdk.refunds.retrieve.mockImplementation(async () => ({ ...refund }));
  let sessionReads = 0;
  sdk.sessions.retrieve.mockImplementation(async () => {
    if (++sessionReads === 2) refund = { ...refund, status: 'succeeded' };
    return { ...session };
  });
  charge.amount_refunded = 1000;
  await expect(projection()).rejects.toThrow('Canonical provider state changed');
  expect(sdk.refunds.retrieve).toHaveBeenCalledTimes(1);
});
it('catches a metadata-orderId re-point that lands during refund retrieval on the later reference check', async () => {
  const pending = { id: 're_one', charge: 'ch_one', payment_intent: 'pi_one', currency: 'eur', amount: 1000, status: 'pending' };
  sdk.refunds.list.mockResolvedValue({ data: [pending], has_more: false });
  sdk.refunds.retrieve.mockImplementation(async () => {
    // Only metadata.orderId moves, after the pre-refund session/intent stamp
    // re-read already passed, so this proof remains attributed to the durable
    // attempt's order rather than to whatever the provider metadata now says.
    session = { ...session, metadata: { ...session.metadata, orderId: 'order_other' } } as Stripe.Checkout.Session;
    return { ...pending };
  });
  charge.amount_refunded = 1000;
  const proof = await readCanonicalAttempt(attempt, context);
  expect(proof.sessionId).toBe('cs_one');
  expect(proof.reviewReasons).toEqual([]);
  // Any later canonical read re-validates session references and holds.
  const drifted = await readCanonicalAttempt(attempt, context);
  expect(drifted.reviewReasons).toContain('session-reference-mismatch');
  expect(projectPayment({ expectedMinorAmount: 2740, currency: 'EUR', fulfillment: 'PENDING_PAYMENT', hasManualSettlement: false }, [drifted]))
    .toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it.each([
  ['charge', 'ch_other', 'pi_one'], ['payment intent', 'ch_one', 'pi_other'],
] as const)('rejects refund %s references rather than trusting delivered amounts', async (_name, chargeId, intentId) => {
  const invalidRefund = { id: 're_one', charge: chargeId, payment_intent: intentId, currency: 'eur', amount: 1000, status: 'failed' };
  sdk.refunds.list.mockResolvedValue({ data: [invalidRefund], has_more: false });
  sdk.refunds.retrieve.mockResolvedValue(invalidRefund);
  await expect(projection()).rejects.toThrow('Canonical provider state changed');
});
it('holds mismatched dispute references without settlement', async () => {
  sdk.disputes.list.mockResolvedValue({ data: [{ id: 'dp_one', charge: 'ch_other', payment_intent: 'pi_other', livemode: true, currency: 'eur', amount: 2740, status: 'won' }], has_more: false });
  expect(await projection()).toMatchObject({ state: 'REVIEW', hold: true, canSettle: false });
});
it.each(['needs_response', 'won', 'lost'] as const)('canonically reconciles a %s dispute', async status => {
  charge.disputed = true;
  sdk.disputes.list.mockResolvedValue({ data: [{ id: 'dp_one', charge: 'ch_one', payment_intent: 'pi_one', livemode: false, currency: 'eur', amount: 2740, status }], has_more: false });
  expect(await projection()).toMatchObject({ state: status === 'won' ? 'PAID' : status === 'lost' ? 'DISPUTE_LOST' : 'DISPUTED', hold: status !== 'won' });
});
it('rejects incomplete/changing snapshots instead of publishing partial refunds', async () => {
  charge.amount_refunded = 100;
  await expect(projection()).rejects.toThrow('Canonical provider state changed');
});
it('detects intent/session changes during canonical retrieval', async () => {
  sdk.intents.retrieve.mockResolvedValueOnce(intent).mockResolvedValueOnce({ ...intent, status: 'processing' });
  await expect(projection()).rejects.toThrow('Canonical provider state changed');
});
it('recovers an unpublished session through paginated recorded metadata', async () => {
  sdk.sessions.list.mockResolvedValueOnce({ data: [{ ...session, id: 'unrelated', metadata: {} }], has_more: true })
    .mockResolvedValueOnce({ data: [session], has_more: false });
  expect((await readCanonicalAttempt({ ...attempt, sessionId: null }, context)).sessionId).toBe('cs_one');
  expect(sdk.sessions.list.mock.calls[1][0].starting_after).toBe('unrelated');
});
it('retains ambiguous absence and multiple issued-session outcomes for review', async () => {
  expect(await projection({ sessionId: null, status: 'AMBIGUOUS' })).toMatchObject({ state: 'REVIEW', hold: true });
  sdk.sessions.list.mockResolvedValue({ data: [session, { ...session, id: 'cs_two' }], has_more: false });
  expect((await readCanonicalAttempt({ ...attempt, sessionId: null }, context)).reviewReasons).toContain('multiple-issued-sessions');
});
it('does not access the provider for an unstarted attempt discovery', async () => {
  expect(await discoverAttemptSessions({ ...attempt, requestStartedAt: null })).toEqual([]);
  expect(sdk.sessions.list).not.toHaveBeenCalled();
});
it('fails closed on repeated cursors, empty unfinished pages and page bounds', async () => {
  await expect(providerPages(async () => ({ data: [], has_more: true }))).rejects.toThrow('Incomplete provider pagination');
  await expect(providerPages(async () => ({ data: [{ id: 'same' }], has_more: true }))).rejects.toThrow('Incomplete provider pagination');
  let index = 0;
  await expect(providerPages(async () => ({ data: [{ id: String(index++) }], has_more: true }))).rejects.toThrow('pagination limit');
});
