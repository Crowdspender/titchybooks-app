import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import {
  APPROVED_TEMPLATES,
  COMMERCE_NOTIFICATION_KINDS,
  COMMERCE_NOTIFICATION_MIGRATION,
  CommerceNotificationUnavailable,
  MAX_DELIVERY_ATTEMPTS,
  dispatchCommerceNotifications,
  recordCommerceNotification,
  requeueAwaitingApproval,
  retryDeadLetter,
  retryDelayMs,
  summarizeCommerceNotifications,
  templateFor,
  type ApprovedTemplate,
  type NotificationTransport,
} from '@/lib/marketplace/notifications';

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findUser: vi.fn(),
  update: vi.fn(),
  updateMany: vi.fn(),
  groupBy: vi.fn(),
  findFirst: vi.fn(),
  findMany: vi.fn(),
  createMany: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    $queryRaw: mocks.queryRaw,
    user: { findUnique: mocks.findUser },
    commerceNotification: {
      update: mocks.update, updateMany: mocks.updateMany, groupBy: mocks.groupBy,
      findFirst: mocks.findFirst, findMany: mocks.findMany, createMany: mocks.createMany,
    },
  },
}));

const approved: ApprovedTemplate = {
  subject: 'Approved subject',
  render: facts => ({ html: `<p>${String(facts.settlementId ?? '')}</p>`, text: 'approved text' }),
};
const intent = (overrides: Partial<Record<string, unknown>> = {}) => ({
  id: 'notification-1', dedupeKey: 'order-paid:settlement-1', kind: 'order-paid',
  recipientUserId: 'buyer-1', payload: { settlementId: 'settlement-1' }, attempts: 0, ...overrides,
});
const transport = (behaviour: (key: string) => Promise<{ messageId: string | null }>): NotificationTransport & { send: ReturnType<typeof vi.fn> } => ({
  send: vi.fn(async (message: { idempotencyKey: string }) => behaviour(message.idempotencyKey)),
});
const updates = () => mocks.update.mock.calls.map(([call]) => call.data as Record<string, unknown>);

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'info').mockImplementation(() => {});
  for (const kind of Object.keys(APPROVED_TEMPLATES)) delete APPROVED_TEMPLATES[kind as keyof typeof APPROVED_TEMPLATES];
  mocks.createMany.mockResolvedValue({ count: 1 });
  mocks.update.mockResolvedValue({});
  mocks.updateMany.mockResolvedValue({ count: 1 });
  mocks.groupBy.mockResolvedValue([]);
  mocks.findFirst.mockResolvedValue(null);
  mocks.findMany.mockResolvedValue([]);
  mocks.queryRaw.mockResolvedValue([]);
  mocks.findUser.mockResolvedValue({ email: 'buyer@example.invalid' });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('recording the intent', () => {
  const tx = () => ({ commerceNotification: { createMany: mocks.createMany } }) as unknown as Prisma.TransactionClient;

  it('parks a kind with no approved copy instead of queueing it for delivery', async () => {
    await recordCommerceNotification(tx(), { dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: { settlementId: 's1' } });
    expect(mocks.createMany.mock.calls[0][0]).toMatchObject({ skipDuplicates: true });
    expect(mocks.createMany.mock.calls[0][0].data[0]).toMatchObject({ dedupeKey: 'order-paid:s1', kind: 'order-paid', status: 'AWAITING_APPROVAL' });
  });

  it('queues a kind whose copy has been approved', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    await recordCommerceNotification(tx(), { dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: { settlementId: 's1' } });
    expect(mocks.createMany.mock.calls[0][0].data[0]).toMatchObject({ status: 'QUEUED' });
  });

  it('never stores a recipient address or a rendered body in the durable intent', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    await recordCommerceNotification(tx(), { dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: { settlementId: 's1' } });
    const stored = JSON.stringify(mocks.createMany.mock.calls[0][0].data[0]);
    expect(stored).not.toContain('buyer@example.invalid');
    expect(stored).not.toContain('Approved subject');
  });

  it('is replay safe: a duplicate key is skipped rather than failing the transaction', async () => {
    await recordCommerceNotification(tx(), { dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {} });
    await recordCommerceNotification(tx(), { dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {} });
    expect(mocks.createMany).toHaveBeenCalledTimes(2);
    expect(mocks.createMany.mock.calls.every(([call]) => call.skipDuplicates === true)).toBe(true);
  });

  it('turns a missing outbox table into an actionable refusal that names the migration', async () => {
    // This write happens inside the transaction that moves the money, so a
    // missing table rolls the financial transition back: the buyer can be
    // charged at the provider while the order never settles. The classification
    // must name the migration rather than surfacing a bare driver error.
    mocks.createMany.mockRejectedValue(new Prisma.PrismaClientKnownRequestError(
      'The table `public.CommerceNotification` does not exist in the current database.',
      { code: 'P2021', clientVersion: '5.22.0' },
    ));
    await expect(recordCommerceNotification(tx(), {
      dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {},
    })).rejects.toBeInstanceOf(CommerceNotificationUnavailable);
    await expect(recordCommerceNotification(tx(), {
      dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {},
    })).rejects.toThrow(COMMERCE_NOTIFICATION_MIGRATION);
    const records = vi.mocked(console.error).mock.calls.map(call => JSON.parse(String(call[0])));
    expect(records).toContainEqual(expect.objectContaining({
      event: 'commerce-notification-schema-unavailable', responder: 'platform-oncall',
      recovery: expect.stringContaining(COMMERCE_NOTIFICATION_MIGRATION),
      context: { migration: COMMERCE_NOTIFICATION_MIGRATION, orderId: 'o1', kind: 'order-paid',
        outcome: 'financial-transaction-refused' },
    }));
    expect(JSON.stringify(records)).not.toContain('public.CommerceNotification');
  });

  it('never swallows a real write failure behind the missing-table classification', async () => {
    const failure = new Prisma.PrismaClientKnownRequestError('Foreign key constraint failed', {
      code: 'P2003', clientVersion: '5.22.0',
    });
    mocks.createMany.mockRejectedValue(failure);
    await expect(recordCommerceNotification(tx(), {
      dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {},
    })).rejects.toBe(failure);
  });

  it('rethrows a non-Prisma failure untouched', async () => {
    const failure = new Error('connection terminated');
    mocks.createMany.mockRejectedValue(failure);
    await expect(recordCommerceNotification(tx(), {
      dedupeKey: 'order-paid:s1', kind: 'order-paid', orderId: 'o1', recipientUserId: 'b1', payload: {},
    })).rejects.toBe(failure);
  });
});

describe('dispatching the outbox', () => {
  it('delivers an approved intent once and records the provider identity', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent()]);
    const sent = transport(async () => ({ messageId: 'provider-1' }));
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: sent });
    expect(result).toMatchObject({ claimed: 1, sent: 1, retried: 0, deadLettered: 0 });
    expect(sent.send).toHaveBeenCalledTimes(1);
    // The dedupe key is the provider idempotency key, so a duplicate claim is a no-op.
    expect(sent.send.mock.calls[0][0]).toMatchObject({ to: 'buyer@example.invalid', subject: 'Approved subject', idempotencyKey: 'order-paid:settlement-1' });
    expect(updates()[0]).toMatchObject({ status: 'SENT', providerMessageId: 'provider-1', claimedUntil: null });
  });

  it('retains the intent and schedules a retry when the transport fails', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent()]);
    const failing = transport(async () => { throw Object.assign(new Error('provider said buyer@example.invalid'), { name: 'EmailTransportRejected' }); });
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: failing });
    expect(result).toMatchObject({ claimed: 1, sent: 0, retried: 1, deadLettered: 0 });
    const [update] = updates();
    expect(update).toMatchObject({ attempts: 1, claimedUntil: null, lastFailure: 'EmailTransportRejected' });
    expect(update.status).toBeUndefined();
    expect((update.nextAttemptAt as Date).getTime()).toBe(1_000 + retryDelayMs(1));
  });

  it('never records the provider free text, only a bounded classification', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent()]);
    const failing = transport(async () => { throw Object.assign(new Error('rejected buyer@example.invalid'), { name: 'EmailTransportRejected' }); });
    await dispatchCommerceNotifications({ now: 1_000, transport: failing });
    expect(JSON.stringify(updates())).not.toContain('buyer@example.invalid');
  });

  it('dead-letters an intent whose attempts are exhausted and keeps it visible', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent({ attempts: MAX_DELIVERY_ATTEMPTS - 1 })]);
    const failing = transport(async () => { throw new Error('transport down'); });
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: failing });
    expect(result).toMatchObject({ deadLettered: 1, retried: 0 });
    expect(updates()[0]).toMatchObject({ status: 'DEAD_LETTER', attempts: MAX_DELIVERY_ATTEMPTS });
  });

  it('parks an unapproved kind without ever calling the transport', async () => {
    mocks.queryRaw.mockResolvedValue([intent()]);
    const unused = transport(async () => ({ messageId: null }));
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: unused });
    expect(result).toMatchObject({ awaitingApproval: 1, sent: 0 });
    expect(unused.send).not.toHaveBeenCalled();
    expect(updates()[0]).toMatchObject({ status: 'AWAITING_APPROVAL', claimedUntil: null });
  });

  it('dead-letters an intent whose recipient cannot be resolved, without guessing an address', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent()]);
    mocks.findUser.mockResolvedValue(null);
    const unused = transport(async () => ({ messageId: null }));
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: unused });
    expect(result).toMatchObject({ deadLettered: 1, recipientUnavailable: 1 });
    expect(unused.send).not.toHaveBeenCalled();
    expect(updates()[0]).toMatchObject({ status: 'DEAD_LETTER', lastFailure: 'RecipientUnavailable' });
  });

  it('claims nothing when no intent is due', async () => {
    const unused = transport(async () => ({ messageId: null }));
    const result = await dispatchCommerceNotifications({ now: 1_000, transport: unused });
    expect(result).toMatchObject({ claimed: 0, sent: 0 });
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('never touches paid state: a delivery failure only moves the intent', async () => {
    APPROVED_TEMPLATES['order-paid'] = approved;
    mocks.queryRaw.mockResolvedValue([intent()]);
    const failing = transport(async () => { throw new Error('transport down'); });
    await expect(dispatchCommerceNotifications({ now: 1_000, transport: failing })).resolves.toBeTruthy();
    // The dispatcher writes only to the outbox; there is no order or settlement
    // writer in this module at all.
    expect(Object.keys(mocks.update.mock.calls[0][0].data).sort()).toEqual(['attempts', 'claimedUntil', 'lastFailure', 'nextAttemptAt']);
  });
});

describe('operator recovery', () => {
  it('refuses to requeue a kind that still has no approved copy', async () => {
    await expect(requeueAwaitingApproval('order-paid')).rejects.toThrow('no approved customer copy');
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('requeues parked intents once their copy is approved', async () => {
    APPROVED_TEMPLATES['refund-resolved'] = approved;
    expect(await requeueAwaitingApproval('refund-resolved', 5_000)).toBe(1);
    expect(mocks.updateMany.mock.calls[0][0]).toMatchObject({ where: { kind: 'refund-resolved', status: 'AWAITING_APPROVAL' },
      data: { status: 'QUEUED', nextAttemptAt: new Date(5_000), claimedUntil: null } });
  });

  it('retries only a dead-lettered intent, from a clean attempt count', async () => {
    expect(await retryDeadLetter('notification-1', 7_000)).toBe(true);
    expect(mocks.updateMany.mock.calls[0][0]).toMatchObject({ where: { id: 'notification-1', status: 'DEAD_LETTER' },
      data: { status: 'QUEUED', attempts: 0, nextAttemptAt: new Date(7_000) } });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect(await retryDeadLetter('notification-1')).toBe(false);
  });

  it('summarizes without exposing a recipient address', async () => {
    mocks.groupBy.mockResolvedValue([{ status: 'QUEUED', _count: { _all: 2 } }, { status: 'DEAD_LETTER', _count: { _all: 1 } }]);
    mocks.findFirst.mockResolvedValue({ nextAttemptAt: new Date(0) });
    mocks.findMany.mockResolvedValue([{ id: 'n1', kind: 'order-paid', orderId: 'o1', attempts: 5, lastFailure: 'EmailTransportRejected', createdAt: new Date(0) }]);
    const summary = await summarizeCommerceNotifications(60_000);
    expect(summary.counts).toMatchObject({ QUEUED: 2, DEAD_LETTER: 1, SENT: 0, AWAITING_APPROVAL: 0 });
    expect(summary.oldestQueuedAgeMs).toBe(60_000);
    expect(JSON.stringify(summary)).not.toContain('buyer@example.invalid');
  });
});

it('bounds the retry delay', () => {
  expect(retryDelayMs(1)).toBe(60_000);
  expect(retryDelayMs(2)).toBe(120_000);
  expect(retryDelayMs(30)).toBe(3_600_000);
});

it('exposes every recorded kind through the approved-template lookup', () => {
  for (const kind of COMMERCE_NOTIFICATION_KINDS) expect(templateFor(kind)).toBeNull();
});
