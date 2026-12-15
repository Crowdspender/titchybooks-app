import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Order, OrderItem, PaymentAttempt, PaymentEvent, Prisma } from '@prisma/client';
import { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { POST as receiveStripeWebhook } from '@/app/api/stripe/webhook/route';
import { readMarketplaceAdmission } from '@/lib/marketplace/readiness-admission';
import { marketplaceSettlementItem } from '@/lib/marketplace/settlement';
import { recordAdminReconciliation } from '@/lib/orders/payment-reconciliation';
import type { CanonicalPaymentProof } from '@/lib/orders/payment-state';
import { syntheticMarketplaceOrder } from '../fixtures/marketplace-orders';
import { CommerceNotificationUnavailable, COMMERCE_NOTIFICATION_MIGRATION } from '@/lib/marketplace/notifications';

const mocks = vi.hoisted(() => ({ db: {}, read: vi.fn(), writes: vi.fn(() => { throw new Error('Unexpected provider write'); }) }));
vi.mock('@/lib/prisma', () => ({ prisma: mocks.db }));
vi.mock('@/lib/stripe', () => ({
  getStripeClient: () => ({ webhooks: Stripe.webhooks }),
  retrieveStripeAccountContext: async () => ({ accountId: 'acct_synthetic', livemode: false }),
  retrieveOrderCheckoutSession: mocks.writes,
  createCheckoutSession: mocks.writes,
  expireCheckoutSession: mocks.writes,
}));
vi.mock('@/lib/orders/payment-provider', async (original) => ({
  ...await original<typeof import('@/lib/orders/payment-provider')>(), readCanonicalAttempt: mocks.read,
}));

afterEach(() => vi.unstubAllEnvs());

function fixture() {
  const order = syntheticMarketplaceOrder();
  const item = order.items.find(item => item.format === 'PHYSICAL')!;
  // The deliberately overcomplete redaction fixture is not a stored quote.
  // Supply only the real accepted artifact descriptor used by settlement.
  item.productSnapshot = { printProfile: 'accepted-fold-v2', artifacts: [{ id: item.printArtifactId, kind: 'PRINT',
    sha256: 'a'.repeat(64), byteLength: 1234, pageCount: 1, widthPt: 841.89, heightPt: 595.28 }] };
  return { order, item };
}

describe('immutable marketplace settlement requirements', () => {
  it('uses sold quantity, exact artifact, original commission, and accepted print profile', () => {
    const { order, item } = fixture();
    const plan = marketplaceSettlementItem(order, item);
    expect(plan).toMatchObject({ eligibility: 'ELIGIBLE', manifest: { version: 1, orderId: order.id,
      orderItemId: item.id, versionId: item.versionId, quantity: 3, printProfile: 'accepted-fold-v2',
      artifact: { id: item.printArtifactId, sha256: 'a'.repeat(64), byteLength: 1234 } } });
    expect(plan.commissionRule).toEqual((item.pricingSnapshot as Record<string, unknown>).commissionRule);
    expect(JSON.stringify(plan)).not.toContain('storageKey');
    expect(order.status).toBe('PENDING_PAYMENT');
  });

  it('records self-purchase evidence only when sold eligible revenue and commission are both zero', () => {
    const { order, item } = fixture();
    order.userId = item.authorId;
    item.eligibleNetPence = 0; item.commissionPence = 0;
    item.pricingSnapshot = { ...(item.pricingSnapshot as Record<string, unknown>), eligibleNetPence: 0,
      commissionPence: 0, commissionEligibility: 'SELF_PURCHASE' } as OrderItem['pricingSnapshot'];
    expect(marketplaceSettlementItem(order, item).eligibility).toBe('SELF_PURCHASE');
    item.commissionPence = 1;
    expect(() => marketplaceSettlementItem(order, item)).toThrow('Invalid sold');
  });

  it.each(['order', 'currency', 'artifact', 'commission', 'eligibility', 'descriptor'] as const)('rejects inconsistent %s identity or economics', field => {
    const { order, item } = fixture();
    if (field === 'order') item.orderId = 'unrelated-order';
    if (field === 'currency') item.currency = 'EUR';
    if (field === 'artifact') item.printArtifactId = 'different-artifact';
    if (field === 'commission') item.commissionPence++;
    if (field === 'eligibility') order.userId = item.authorId;
    if (field === 'descriptor') item.productSnapshot = {};
    expect(() => marketplaceSettlementItem(order, item)).toThrow();
  });
});

function recoveryFixture() {
  const sold = syntheticMarketplaceOrder();
  const { items } = sold;
  const product = { ...(items[0].productSnapshot as Prisma.JsonObject), printProfile: 'accepted-fold-v2',
    artifacts: [{ id: items[0].printArtifactId, kind: 'PRINT', sha256: 'a'.repeat(64), byteLength: 1234,
      pageCount: 1, widthPt: 841.89, heightPt: 595.28 }, { id: items[0].readingArtifactId, kind: 'READING',
      sha256: 'b'.repeat(64), byteLength: 5678, pageCount: 8, widthPt: 600, heightPt: 800 }] };
  for (const item of items) item.productSnapshot = product;
  let order = { ...sold, quoteSnapshot: { ...sold.quoteSnapshot as Prisma.JsonObject, products: [product] } };
  const amount = sold.expectedMinorAmount!;
  const sessionId = sold.stripeSessionId!;
  const accountId = 'acct_synthetic';
  const operatorId = 'synthetic-admin';
  let attempt: PaymentAttempt = {
    id: 'historical-attempt', orderId: sold.id, sequence: 1, idempotencyKey: 'historical-key',
    expectedMinorAmount: amount, currency: 'GBP', livemode: false, providerAccountId: accountId,
    providerRequest: { metadata: { origin: 'MARKETPLACE', orderId: sold.id, attemptId: 'historical-attempt' } },
    status: 'OPEN', sessionId, paymentIntentId: null, requestStartedAt: sold.createdAt,
    providerSnapshot: null, failureCode: null, createdAt: sold.createdAt, updatedAt: sold.createdAt,
  };
  const proof: CanonicalPaymentProof = { attemptId: attempt.id, sessionId, paymentIntentId: 'pi_synthetic',
    expectedAccountId: accountId, accountId, expectedLivemode: false, livemode: false, expectedMinorAmount: amount,
    amountMinor: amount, currency: 'GBP', status: 'SUCCEEDED', receivedMinor: amount,
    refunds: [], disputes: [], reviewReasons: [], unmatchedSessionIds: [] };
  const events = new Map<string, PaymentEvent>();
  const addEvent = (data: Prisma.PaymentEventUncheckedCreateInput) => {
    const event = { orderId: null, attemptId: null, providerAccountId: null, livemode: null, providerCreatedAt: null,
      objectId: null, status: 'RECEIVED', outcome: null, processedAt: null, createdAt: sold.createdAt, updatedAt: sold.createdAt,
      ...data, id: data.providerEventId } as PaymentEvent;
    events.set(event.id, event);
    return event;
  };
  const updateEvent = (where: { id: string }, data: Partial<PaymentEvent>) => {
    const event = { ...events.get(where.id)!, ...data };
    events.set(where.id, event);
    return event;
  };
  let settlement: { id: string } | null = null;
  let transactionOpen = false;
  // Expose only retained payment and settlement tables. Fresh controls, quotes,
  // listings, pricing, and checkout fences are unavailable to this transaction.
  const tx = {
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
      if (!/FROM "(?:Order|User)"/.test(sql[0])) throw new Error('Unexpected query during payment recovery');
      return [];
    }),
    $executeRaw: vi.fn(async (sql: TemplateStringsArray) => {
      expect(sql[0]).toBe('SET CONSTRAINTS "Order_marketplace_settlement_complete" IMMEDIATE');
      return 0;
    }),
    order: {
      findUniqueOrThrow: async () => order,
      findUnique: async ({ where }: { where: { id?: string; stripeSessionId?: string } }) =>
        where.id === order.id || where.stripeSessionId === order.stripeSessionId ? order : null,
      update: vi.fn(async ({ data }: { data: Partial<Omit<Order, 'paymentRevision'>> & { paymentRevision?: { increment: number } } }) => {
        const { paymentRevision, quoteSnapshot, ...changes } = data;
        expect(quoteSnapshot).toBeUndefined();
        order = { ...order, ...changes, paymentRevision: order.paymentRevision + (paymentRevision?.increment ?? 0) };
        return order;
      }),
    },
    orderItem: { findMany: async () => items },
    user: { findUnique: vi.fn(async ({ where }: { where: { id: string } }) => where.id === operatorId ? { role: 'ADMIN' } : null) },
    paymentAttempt: {
      findUnique: async ({ where }: { where: { id?: string; sessionId?: string; paymentIntentId?: string } }) =>
        where.id === attempt.id || where.sessionId === attempt.sessionId ||
        (!!where.paymentIntentId && where.paymentIntentId === attempt.paymentIntentId) ? attempt : null,
      findMany: async () => [attempt],
      update: async ({ data }: { data: Partial<PaymentAttempt> }) => (attempt = { ...attempt, ...data }),
    },
    paymentEvent: {
      upsert: vi.fn(async ({ create }: { create: Prisma.PaymentEventUncheckedCreateInput }) => events.get(create.providerEventId) ?? addEvent(create)),
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => events.get(where.id),
      findUnique: async ({ where }: { where: { id: string } }) => events.get(where.id),
      findMany: async ({ where }: { where: { source: string } }) => [...events.values()].filter(event => event.source === where.source),
      update: async ({ where, data }: { where: { id: string }; data: Partial<PaymentEvent> }) => updateEvent(where, data),
      updateMany: async ({ where, data }: { where: { id: string }; data: Partial<PaymentEvent> }) => updateEvent(where, data),
      create: vi.fn(async ({ data }: { data: Prisma.PaymentEventUncheckedCreateInput }) => addEvent(data)),
    },
    marketplaceSettlement: { findUnique: async () => settlement,
      create: vi.fn(async () => (settlement = { id: 'settlement' })) },
    fulfillmentJob: { create: vi.fn(async () => ({ id: 'job' })) },
    downloadEntitlement: { create: vi.fn(async () => ({ id: 'entitlement' })) },
    fulfillmentItem: { create: vi.fn(async () => ({})) },
    commissionEntry: { create: vi.fn(async () => ({})) },
    // The notification outbox commits its intent inside this same transaction.
    commerceNotification: { createMany: vi.fn(async () => ({ count: 1 })) },
  };
  Object.assign(mocks.db, tx, { $transaction: async (callback: (client: typeof tx) => Promise<unknown>) => {
    expect(transactionOpen).toBe(false);
    transactionOpen = true;
    try { return await callback(tx); }
    finally { transactionOpen = false; }
  } });
  mocks.read.mockReset().mockImplementation(async () => {
    expect(transactionOpen).toBe(false);
    expect(order.paymentHold).toBe(true);
    return structuredClone(proof);
  });
  mocks.writes.mockClear();

  const eventId = 'evt_synthetic';
  const event = { id: eventId, type: 'checkout.session.completed', account: accountId,
    created: Math.floor(Date.now() / 1000), livemode: false, data: { object: {
      id: sessionId, object: 'checkout.session', metadata: { orderId: sold.id, attemptId: attempt.id },
      currency: 'gbp', amount_total: amount, payment_intent: proof.paymentIntentId, payment_status: 'paid',
      customer_details: { email: 'do-not-retain@example.invalid' },
    } } };
  const payload = JSON.stringify(event);
  const secret = 'whsec_synthetic_offline_only';
  vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);
  const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
  const request = (body = payload) => new NextRequest('http://localhost/api/stripe/webhook', {
    method: 'POST', headers: { 'stripe-signature': signature }, body,
  });
  const signedRequest = (eventChanges: Record<string, unknown> = {}, objectChanges: Record<string, unknown> = {}) => {
    const body = JSON.stringify({ ...event, ...eventChanges, data: { object: { ...event.data.object, ...objectChanges } } });
    return new NextRequest('http://localhost/api/stripe/webhook', { method: 'POST', body,
      headers: { 'stripe-signature': Stripe.webhooks.generateTestHeaderString({ payload: body, secret }) } });
  };
  return { tx, sold, proof, events, eventId, operatorId, request, signedRequest, order: () => order, attempt: () => attempt };
}

it('recovers a signed historical payment while fresh mixed checkout is unavailable', async () => {
  const admissionTx = { $queryRaw: async () => [], $executeRaw: async () => 0,
    marketplaceControl: { findUnique: async () => null } } as unknown as Prisma.TransactionClient;
  const gates = await readMarketplaceAdmission(admissionTx);
  // No launch record is compiled into this build and no custody authority is
  // configured, so nothing is admitted. Digital sales are refused because the
  // record cannot be verified; physical sales and production are refused
  // structurally, before any evidence is considered.
  expect(gates.DIGITAL_SALES).toMatchObject({ ready: false,
    blockers: expect.arrayContaining(['TRUST_UNAVAILABLE', 'COMMERCIAL_CONFIGURATION_UNAPPROVED', 'STORAGE_RETENTION_UNVERIFIED']) });
  expect(gates.DIGITAL_SALES.blockers).not.toContain('BUILD_NOT_READY');
  for (const scope of ['PHYSICAL_SALES', 'PRODUCTION'] as const) {
    expect(gates[scope]).toMatchObject({ ready: false, blockers: expect.arrayContaining(['BUILD_NOT_READY']) });
  }

  const { tx, sold, proof, events, eventId, operatorId, request, order } = recoveryFixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.read.mockRejectedValueOnce(new Error('Synthetic canonical read unavailable'));
  expect((await receiveStripeWebhook(request())).status).toBe(500);
  // The reconciliation wrapper adds one correlated record on top of the
  // pre-existing failure line, and neither may reproduce rejected input.
  expect(log).toHaveBeenCalledTimes(2);
  const emitted = log.mock.calls.map(call => String(call[0]));
  expect(emitted.some(line => line.includes('payment-reconciliation-failed'))).toBe(true);
  expect(emitted.join('\n')).not.toContain('do-not-retain@example.invalid');
  expect(events.get(eventId)).toMatchObject({ status: 'FAILED', orderId: sold.id, attemptId: proof.attemptId });
  expect(JSON.stringify(events.get(eventId))).not.toContain('do-not-retain@example.invalid');
  expect(order()).toMatchObject({ status: 'PENDING_PAYMENT', paymentHold: true });
  expect(tx.marketplaceSettlement.create).not.toHaveBeenCalled();

  await expect(recordAdminReconciliation(sold.id, operatorId)).resolves.toMatchObject({ state: 'PAID', hold: false, settled: true });
  expect(tx.user.findUnique).toHaveBeenCalledTimes(2);
  expect(events.get(eventId)).toMatchObject({ status: 'PROCESSED' });
  expect([...events.values()]).toContainEqual(expect.objectContaining({ source: 'ADMIN_RECONCILIATION', status: 'PROCESSED' }));
  expect(order()).toMatchObject({ status: 'PAID', paymentHold: false, licenseSnapshot: sold.licenseSnapshot });
  expect(tx.downloadEntitlement.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
    orderItemId: sold.items[0].id, versionId: sold.items[0].versionId, readingArtifactId: sold.items[0].readingArtifactId,
    licenseSnapshot: sold.licenseSnapshot,
  }) });
  expect(tx.fulfillmentItem.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({
    orderItemId: sold.items[1].id, quantity: sold.items[1].quantity, printArtifactId: sold.items[1].printArtifactId,
    manifest: expect.objectContaining({ printProfile: 'accepted-fold-v2' }),
  }) });

  expect((await receiveStripeWebhook(request())).status).toBe(200);
  expect(tx.marketplaceSettlement.create).toHaveBeenCalledOnce();
  expect(tx.commissionEntry.create).toHaveBeenCalledTimes(sold.items.length);
  expect(events.size).toBe(2);
  expect(mocks.read).toHaveBeenCalledTimes(2);
  expect(mocks.read).toHaveBeenLastCalledWith(expect.objectContaining({ id: proof.attemptId, sessionId: proof.sessionId }),
    { accountId: proof.accountId, livemode: false });
  expect(mocks.writes).not.toHaveBeenCalled();
});

it('keeps an outbox-schema failure retryable and emits a bounded actionable webhook diagnostic', async () => {
  const { request, events, eventId } = recoveryFixture();
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    mocks.read.mockRejectedValueOnce(new CommerceNotificationUnavailable('private@example.invalid sk_live_sensitive_value'));
    const response = await receiveStripeWebhook(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'Processing failed' });
    expect(events.get(eventId)).toMatchObject({ status: 'FAILED' });
    const records = log.mock.calls.map(call => JSON.parse(String(call[0])));
    expect(records).toContainEqual(expect.objectContaining({
      event: 'stripe-webhook-outbox-unavailable', responder: 'platform-oncall',
      correlationId: response.headers.get('x-correlation-id'),
      recovery: expect.stringContaining(COMMERCE_NOTIFICATION_MIGRATION),
      context: expect.objectContaining({ migration: COMMERCE_NOTIFICATION_MIGRATION, outcome: 'financial-transaction-refused' }),
    }));
    expect(JSON.stringify(records)).not.toMatch(/private@example|sk_live_sensitive/);
    expect((await receiveStripeWebhook(request())).status).toBe(200);
    expect(events.get(eventId)).toMatchObject({ status: 'PROCESSED' });
    expect(mocks.writes).not.toHaveBeenCalled();
  } finally { log.mockRestore(); }
});

it('rejects a modified webhook before recording a delivery or reading canonical payment evidence', async () => {
  const { tx, request } = recoveryFixture();
  expect((await receiveStripeWebhook(request('{"modified":true}'))).status).toBe(400);
  expect(tx.paymentEvent.upsert).not.toHaveBeenCalled();
  expect(mocks.read).not.toHaveBeenCalled();
});

function expectNoSettlementEffects(tx: ReturnType<typeof recoveryFixture>['tx']) {
  for (const model of [tx.marketplaceSettlement, tx.downloadEntitlement, tx.fulfillmentJob, tx.fulfillmentItem, tx.commissionEntry]) {
    expect(model.create).not.toHaveBeenCalled();
  }
}

it.each(['account', 'mode', 'amount', 'currency', 'foreign-session', 'missing-origin', 'foreign-order', 'missing-attempt'] as const)
('retains the whole mixed basket on canonical or retained identity fault: %s', async fault => {
  const { tx, sold, proof, operatorId, order, attempt } = recoveryFixture();
  const originalItems = structuredClone(sold.items), originalLicense = structuredClone(sold.licenseSnapshot);
  if (fault === 'account') proof.accountId = 'acct_foreign';
  if (fault === 'mode') proof.livemode = true;
  if (fault === 'amount') proof.amountMinor++;
  if (fault === 'currency') proof.currency = 'EUR';
  if (fault === 'foreign-session') { proof.sessionId = 'cs_foreign'; proof.reviewReasons = ['session-reference-mismatch']; }
  if (['missing-origin', 'foreign-order', 'missing-attempt'].includes(fault)) {
    const metadata: Record<string, string> = { origin: 'MARKETPLACE', orderId: sold.id, attemptId: proof.attemptId };
    if (fault === 'missing-origin') delete metadata.origin;
    if (fault === 'foreign-order') metadata.orderId = 'foreign-order';
    if (fault === 'missing-attempt') delete metadata.attemptId;
    await tx.paymentAttempt.update({ data: { providerRequest: { metadata } } });
  }
  const identity = structuredClone(attempt());
  await expect(recordAdminReconciliation(sold.id, operatorId)).resolves.toMatchObject({ state: 'REVIEW', hold: true, settled: false });
  expectNoSettlementEffects(tx);
  expect(order()).toMatchObject({ status: 'PENDING_PAYMENT', paymentHold: true, licenseSnapshot: originalLicense });
  expect(sold.items).toEqual(originalItems);
  expect(attempt()).toMatchObject({ id: identity.id, idempotencyKey: identity.idempotencyKey,
    sessionId: identity.sessionId, providerRequest: identity.providerRequest });
  expect(mocks.writes).not.toHaveBeenCalled();
});

it.each(['account', 'mode', 'amount', 'currency', 'order', 'attempt', 'session', 'intent'] as const)
('keeps review and all settlement effects blocked for conflicting signed %s hints', async fault => {
  const { tx, sold, proof, events, eventId, signedRequest, order } = recoveryFixture();
  const changes: Record<string, unknown> = {}, object: Record<string, unknown> = {};
  if (fault === 'account') changes.account = 'acct_foreign';
  if (fault === 'mode') changes.livemode = true;
  if (fault === 'amount') object.amount_total = proof.amountMinor + 1;
  if (fault === 'currency') object.currency = 'eur';
  if (fault === 'order') object.metadata = { orderId: 'foreign-order', attemptId: proof.attemptId };
  if (fault === 'attempt') object.metadata = { orderId: sold.id, attemptId: 'foreign-attempt' };
  if (fault === 'session') object.id = 'cs_foreign';
  if (fault === 'intent') object.payment_intent = 'pi_foreign';
  expect((await receiveStripeWebhook(signedRequest(changes, object))).status).toBe(200);
  expect(events.get(eventId)).toMatchObject({ status: 'REVIEW' });
  expect(order()).toMatchObject({ status: 'PENDING_PAYMENT', paymentHold: true });
  expectNoSettlementEffects(tx);
  expect(mocks.writes).not.toHaveBeenCalled();
});

it('discards a stale read, settles the original mixed obligations once, and preserves them through replay and late conflict', async () => {
  const { tx, sold, proof, request, signedRequest, operatorId, order, attempt, events, eventId } = recoveryFixture();
  const retained = structuredClone(order()), retainedAttempt = structuredClone(attempt());
  vi.stubEnv('ORDER_SHIPPING_POLICY_JSON', '{"source":"changed-synthetic-settings","amountMinor":99999}');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.read.mockRejectedValueOnce(new Error('Synthetic read unavailable'));
  expect((await receiveStripeWebhook(request())).status).toBe(500);
  expectNoSettlementEffects(tx);
  const read = mocks.read.getMockImplementation()!;
  mocks.read.mockImplementationOnce(async (...args) => {
    const stale = await read(...args);
    await tx.order.update({ data: { paymentRevision: { increment: 1 } } });
    expectNoSettlementEffects(tx);
    return stale;
  });
  await expect(recordAdminReconciliation(sold.id, operatorId)).resolves.toMatchObject({ state: 'PAID', hold: false, settled: true });
  expect(mocks.read).toHaveBeenCalledTimes(3);
  expect(order()).toMatchObject({ expectedMinorAmount: retained.expectedMinorAmount, currency: 'GBP',
    quoteSnapshot: retained.quoteSnapshot, licenseSnapshot: retained.licenseSnapshot, shippingSnapshot: retained.shippingSnapshot });
  expect(order().items).toEqual(retained.items);
  expect(attempt()).toMatchObject({ id: retainedAttempt.id, idempotencyKey: retainedAttempt.idempotencyKey,
    providerRequest: retainedAttempt.providerRequest, expectedMinorAmount: retainedAttempt.expectedMinorAmount, currency: 'GBP' });
  expect(tx.marketplaceSettlement.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ amountPence: proof.amountMinor }) });
  expect(tx.fulfillmentJob.create).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ shippingSnapshot: retained.shippingSnapshot }) });
  for (const item of retained.items) expect(tx.commissionEntry.create).toHaveBeenCalledWith({ data: expect.objectContaining({
    economicKey: `accrual:${item.id}`, orderItemId: item.id, quantity: item.quantity,
    eligibleNetPence: item.eligibleNetPence, amountPence: BigInt(item.commissionPence),
    commissionRule: (item.pricingSnapshot as Prisma.JsonObject).commissionRule,
  }) });
  const settledOutcome = structuredClone(events.get(eventId));
  expect((await receiveStripeWebhook(request())).status).toBe(200);
  expect(events.get(eventId)).toEqual(settledOutcome);
  expect((await receiveStripeWebhook(signedRequest({}, { amount_total: proof.amountMinor + 1 }))).status).toBe(500);
  expect(events.get(eventId)).toEqual(settledOutcome);
  expect((await receiveStripeWebhook(signedRequest({ id: 'evt_late_conflict' }, { payment_intent: 'pi_foreign' }))).status).toBe(200);
  expect(order()).toMatchObject({ status: 'PAID', paymentHold: true, paidAt: expect.any(Date) });
  expect(events.get('evt_late_conflict')).toMatchObject({ status: 'REVIEW' });
  expect((await receiveStripeWebhook(request())).status).toBe(200);
  expect(order().paymentHold).toBe(true);
  expect(tx.marketplaceSettlement.create).toHaveBeenCalledOnce();
  expect(tx.downloadEntitlement.create).toHaveBeenCalledOnce();
  expect(tx.fulfillmentJob.create).toHaveBeenCalledOnce();
  expect(tx.fulfillmentItem.create).toHaveBeenCalledOnce();
  expect(tx.commissionEntry.create).toHaveBeenCalledTimes(retained.items.length);
  expect(mocks.writes).not.toHaveBeenCalled();
});

it('exhausts bounded revision retries without splitting or settling the mixed basket', async () => {
  const { tx, sold, proof, operatorId, order, events } = recoveryFixture();
  mocks.read.mockImplementation(async () => {
    await tx.order.update({ data: { paymentRevision: { increment: 1 } } });
    return structuredClone(proof);
  });
  await expect(recordAdminReconciliation(sold.id, operatorId)).rejects.toThrow('Canonical provider state changed');
  expect(mocks.read).toHaveBeenCalledTimes(4);
  expectNoSettlementEffects(tx);
  expect(order()).toMatchObject({ status: 'PENDING_PAYMENT', paymentHold: true });
  expect([...events.values()]).toContainEqual(expect.objectContaining({ source: 'ADMIN_RECONCILIATION', status: 'FAILED' }));
  expect(mocks.writes).not.toHaveBeenCalled();
});
