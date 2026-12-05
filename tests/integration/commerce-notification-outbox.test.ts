import { afterEach, describe, expect, it } from 'vitest';
import { db, createUser, cleanupFixtures } from '../fixtures/database';
import { createOrderForUser } from '../fixtures/orders';
import {
  APPROVED_TEMPLATES,
  MAX_DELIVERY_ATTEMPTS,
  dispatchCommerceNotifications,
  recordCommerceNotification,
  retryDeadLetter,
  summarizeCommerceNotifications,
  type ApprovedTemplate,
  type NotificationTransport,
} from '@/lib/marketplace/notifications';

const approved: ApprovedTemplate = {
  subject: 'Approved subject',
  render: facts => ({ html: `<p>${String(facts.settlementId ?? '')}</p>`, text: 'approved text' }),
};
const transport = (behaviour: () => Promise<{ messageId: string | null }>): NotificationTransport => ({ send: behaviour });
const failing = () => transport(async () => { throw Object.assign(new Error('provider rejected'), { name: 'EmailTransportRejected' }); });
const succeeding = () => transport(async () => ({ messageId: 'provider-1' }));

afterEach(async () => {
  for (const kind of Object.keys(APPROVED_TEMPLATES)) delete APPROVED_TEMPLATES[kind as keyof typeof APPROVED_TEMPLATES];
  await cleanupFixtures();
});

async function paidOrderWithIntent(kind: 'order-paid' | 'refund-resolved' = 'order-paid') {
  const user = await createUser();
  const { order } = await createOrderForUser(user.id, { status: 'PAID' });
  await db.$transaction(async tx => {
    await tx.order.update({ where: { id: order.id }, data: { paidAt: new Date(), notes: 'settled' } });
    await recordCommerceNotification(tx, { dedupeKey: `${kind}:${order.id}`, kind, orderId: order.id,
      recipientUserId: user.id, payload: { settlementId: order.id } });
  });
  return { user, order };
}

describe('durable commerce notification outbox', () => {
  it('commits the intent with the paid state and a replayed event appends nothing', async () => {
    const { user, order } = await paidOrderWithIntent();
    await db.$transaction(tx => recordCommerceNotification(tx, { dedupeKey: `order-paid:${order.id}`, kind: 'order-paid',
      orderId: order.id, recipientUserId: user.id, payload: { settlementId: order.id } }));
    expect(await db.commerceNotification.count({ where: { dedupeKey: `order-paid:${order.id}` } })).toBe(1);
    expect(await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `order-paid:${order.id}` } }))
      .toMatchObject({ kind: 'order-paid', orderId: order.id, status: 'AWAITING_APPROVAL', attempts: 0 });
  });

  it('a mail transport failure cannot roll back the paid state that produced the intent', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    const { order } = await paidOrderWithIntent();
    const result = await dispatchCommerceNotifications({ transport: failing() });
    expect(result).toMatchObject({ claimed: 1, sent: 0, retried: 1, deadLettered: 0 });
    // The money is untouched; only the intent moved to a later attempt.
    expect(await db.order.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ status: 'PAID', notes: 'settled' });
    const intent = await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `order-paid:${order.id}` } });
    expect(intent).toMatchObject({ status: 'QUEUED', attempts: 1, lastFailure: 'EmailTransportRejected', claimedUntil: null });
    expect(intent.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() - 1_000);
  });

  it('lets exactly one dispatcher claim an intent, even concurrently', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    const { order } = await paidOrderWithIntent();
    const [first, second] = await Promise.all([
      dispatchCommerceNotifications({ transport: succeeding() }),
      dispatchCommerceNotifications({ transport: succeeding() }),
    ]);
    expect(first.claimed + second.claimed).toBe(1);
    expect(first.sent + second.sent).toBe(1);
    expect(await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `order-paid:${order.id}` } }))
      .toMatchObject({ status: 'SENT', providerMessageId: 'provider-1', claimedUntil: null });
  });

  it('dead-letters an exhausted intent, keeps it visible, and recovers it on request', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    const { order } = await paidOrderWithIntent();
    await db.commerceNotification.update({ where: { dedupeKey: `order-paid:${order.id}` }, data: { attempts: MAX_DELIVERY_ATTEMPTS - 1 } });
    expect(await dispatchCommerceNotifications({ transport: failing() })).toMatchObject({ deadLettered: 1 });
    const summary = await summarizeCommerceNotifications();
    expect(summary.counts.DEAD_LETTER).toBeGreaterThanOrEqual(1);
    // Scoped to this intent: another file may legitimately retain its own rows.
    const dead = summary.deadLetters.find(row => row.orderId === order.id);
    expect(dead).toMatchObject({ kind: 'order-paid', attempts: MAX_DELIVERY_ATTEMPTS, lastFailure: 'EmailTransportRejected' });
    // Recovery is an operator action, not an automatic retry storm.
    expect(await retryDeadLetter(dead!.id)).toBe(true);
    expect(await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `order-paid:${order.id}` } }))
      .toMatchObject({ status: 'QUEUED', attempts: 0, lastFailure: null });
  });

  it('parks a kind with no approved copy and never sends it', async () => {
    const { order } = await paidOrderWithIntent('refund-resolved');
    let sent = 0;
    const counting = transport(async () => { sent++; return { messageId: null }; });
    expect(await dispatchCommerceNotifications({ transport: counting })).toMatchObject({ claimed: 0, awaitingApproval: 0 });
    expect(sent).toBe(0);
    expect(await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `refund-resolved:${order.id}` } }))
      .toMatchObject({ status: 'AWAITING_APPROVAL' });
  });

  it('stores no recipient address and exposes none through the operator summary', async () => {
    const { user, order } = await paidOrderWithIntent();
    const stored = JSON.stringify(await db.commerceNotification.findUniqueOrThrow({ where: { dedupeKey: `order-paid:${order.id}` } }));
    expect(stored).not.toContain(user.email);
    expect(JSON.stringify(await summarizeCommerceNotifications())).not.toContain(user.email);
  });
});
