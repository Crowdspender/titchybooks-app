import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { marketplaceDiagnostic } from './diagnostics';

/**
 * Durable commerce notification outbox (M10).
 *
 * Three rules govern this module:
 *
 * 1. The intent is committed inside the transaction that changes the money. A
 *    mail transport failure must never roll back paid state, and a crash must
 *    never lose a committed intent.
 * 2. Delivery is idempotent. A dedupe key makes a replayed webhook append
 *    nothing, a lease makes two dispatchers unable to claim the same intent, and
 *    the provider idempotency key makes a duplicate claim a provider-side no-op.
 * 3. No customer-facing copy is invented here. A kind without an approved
 *    template is parked as AWAITING_APPROVAL: durable, visible and recoverable,
 *    but never sent.
 */

export const COMMERCE_NOTIFICATION_KINDS = ['order-paid', 'download-available', 'refund-resolved'] as const;
export type CommerceNotificationKind = (typeof COMMERCE_NOTIFICATION_KINDS)[number];

export const MAX_DELIVERY_ATTEMPTS = 5;
export const CLAIM_LEASE_MS = 60_000;
const MAX_RETRY_DELAY_MS = 60 * 60_000;

/**
 * The migration that creates the outbox table, named in the failure below so an
 * operator never has to guess which one is missing.
 */
export const COMMERCE_NOTIFICATION_MIGRATION = '20270103090000_commerce_notification_outbox';
export const COMMERCE_NOTIFICATION_RECOVERY =
  `Financial transition refused: verify the approved ${COMMERCE_NOTIFICATION_MIGRATION} migration on the intended database with the release operator. ` +
  'Keep sales closed; do not bypass the outbox or create a replacement Checkout session. After authorized repair, replay the retained event and reconcile canonical provider state.';

/**
 * A deploy-ordering fault, not a transient one. recordCommerceNotification runs
 * inside the transaction that moves the money, so a missing table rolls the
 * financial transition back: the buyer can be charged at the provider while the
 * order never settles. Naming the migration turns that into an actionable
 * refusal instead of an opaque driver error.
 */
export class CommerceNotificationUnavailable extends Error {
  readonly code = 'COMMERCE_NOTIFICATION_UNAVAILABLE';

  constructor(message: string) {
    super(message);
    this.name = 'CommerceNotificationUnavailable';
  }
}

/** Bounded exponential backoff: 1m, 2m, 4m, 8m, then capped at one hour. */
export function retryDelayMs(attempts: number): number {
  const exponent = Math.max(1, Math.min(attempts, 12)) - 1;
  return Math.min(60_000 * 2 ** exponent, MAX_RETRY_DELAY_MS);
}

export interface ApprovedTemplate {
  subject: string;
  /** Renders only from recorded facts; it may never read a recipient address. */
  render(facts: Record<string, unknown>): { html: string; text: string };
}

/**
 * Approved customer-facing copy, keyed by kind. Deliberately empty: merchant
 * identity, receipt/tax wording, the hosted-access term and the cancellation
 * acknowledgements are D01/D03 decisions that engineering must not invent.
 * Adding an entry here is an operator action taken after that approval.
 */
export const APPROVED_TEMPLATES: Partial<Record<CommerceNotificationKind, ApprovedTemplate>> = {};

export function templateFor(kind: string): ApprovedTemplate | null {
  return APPROVED_TEMPLATES[kind as CommerceNotificationKind] ?? null;
}

export interface NotificationTransport {
  send(message: {
    to: string;
    subject: string;
    html: string;
    text: string;
    idempotencyKey: string;
  }): Promise<{ messageId: string | null }>;
}

export interface RecordNotificationInput {
  dedupeKey: string;
  kind: CommerceNotificationKind;
  orderId: string | null;
  recipientUserId: string;
  payload: Record<string, unknown>;
}

/**
 * Records the intent inside the caller's transaction. A replay is a no-op: the
 * unique dedupe key plus skipDuplicates means a retried webhook neither fails the
 * financial transaction nor appends a second intent.
 *
 * A missing table is rethrown as CommerceNotificationUnavailable. Nothing is
 * swallowed and atomicity is unchanged: the caller's transaction still rolls
 * back, which is the correct outcome, because committing the money without the
 * durable intent is exactly what this outbox exists to prevent.
 */
export async function recordCommerceNotification(
  tx: Prisma.TransactionClient,
  input: RecordNotificationInput,
): Promise<void> {
  try {
    await tx.commerceNotification.createMany({
      data: [{
        dedupeKey: input.dedupeKey,
        kind: input.kind,
        orderId: input.orderId,
        recipientUserId: input.recipientUserId,
        payload: input.payload as Prisma.InputJsonValue,
        // An unapproved kind is parked immediately so it is visible as blocked
        // rather than silently retried until it dead-letters.
        status: templateFor(input.kind) ? 'QUEUED' : 'AWAITING_APPROVAL',
      }],
      skipDuplicates: true,
    });
  } catch (failure) {
    // P2021 is Prisma's "table does not exist". Every other failure is rethrown
    // untouched so no real fault is masked by this classification.
    if (failure instanceof Prisma.PrismaClientKnownRequestError && failure.code === 'P2021') {
      marketplaceDiagnostic({
        event: 'commerce-notification-schema-unavailable', severity: 'error', responder: 'platform-oncall',
        recovery: COMMERCE_NOTIFICATION_RECOVERY,
        context: { migration: COMMERCE_NOTIFICATION_MIGRATION, orderId: input.orderId, kind: input.kind,
          outcome: 'financial-transaction-refused' },
      });
      throw new CommerceNotificationUnavailable(
        'The commerce notification outbox table does not exist, so the financial transition that ' +
        `records this intent was rolled back. Apply prisma/migrations/${COMMERCE_NOTIFICATION_MIGRATION} ` +
        'before any settlement or refund path can run against this database.',
      );
    }
    throw failure;
  }
}

interface ClaimedNotification {
  id: string;
  dedupeKey: string;
  kind: string;
  recipientUserId: string;
  payload: Prisma.JsonValue;
  attempts: number;
}

/** Classification only: a free-text provider message may embed an address or a key. */
function classifyFailure(failure: unknown): string {
  if (failure instanceof Error) return failure.name;
  return 'UnknownError';
}

export interface DispatchOptions {
  now?: number;
  limit?: number;
  leaseMs?: number;
  transport: NotificationTransport;
}

export interface DispatchResult {
  claimed: number;
  sent: number;
  retried: number;
  deadLettered: number;
  awaitingApproval: number;
  recipientUnavailable: number;
}

/**
 * Claims due intents under a lease and delivers them outside any financial
 * transaction. A failure never propagates into paid state: it only moves the
 * intent to a later attempt or to the dead-letter queue.
 */
export async function dispatchCommerceNotifications(options: DispatchOptions): Promise<DispatchResult> {
  const now = options.now ?? Date.now();
  const limit = Math.max(1, Math.min(options.limit ?? 25, 100));
  const leaseUntil = new Date(now + (options.leaseMs ?? CLAIM_LEASE_MS));
  const due = new Date(now);
  const result: DispatchResult = { claimed: 0, sent: 0, retried: 0, deadLettered: 0, awaitingApproval: 0, recipientUnavailable: 0 };

  const claimed = await prisma.$queryRaw<ClaimedNotification[]>`
    UPDATE "CommerceNotification" SET "claimedUntil" = ${leaseUntil}, "updatedAt" = NOW()
    WHERE "id" IN (
      SELECT "id" FROM "CommerceNotification"
      WHERE "status" = 'QUEUED' AND "nextAttemptAt" <= ${due}
        AND ("claimedUntil" IS NULL OR "claimedUntil" <= ${due})
      ORDER BY "nextAttemptAt" ASC
      LIMIT ${limit}
      FOR UPDATE SKIP LOCKED
    )
    RETURNING "id", "dedupeKey", "kind", "recipientUserId", "payload", "attempts"`;
  result.claimed = claimed.length;

  for (const intent of claimed) {
    const template = templateFor(intent.kind);
    if (!template) {
      await prisma.commerceNotification.update({ where: { id: intent.id },
        data: { status: 'AWAITING_APPROVAL', claimedUntil: null, lastFailure: null } });
      result.awaitingApproval++;
      continue;
    }
    const recipient = await prisma.user.findUnique({ where: { id: intent.recipientUserId }, select: { email: true } });
    if (!recipient?.email) {
      // Nothing to retry against: the recipient row is gone or has no address.
      await prisma.commerceNotification.update({ where: { id: intent.id },
        data: { status: 'DEAD_LETTER', claimedUntil: null, lastFailure: 'RecipientUnavailable' } });
      result.deadLettered++;
      result.recipientUnavailable++;
      marketplaceDiagnostic({ event: 'commerce-notification-recipient-unavailable', severity: 'error',
        responder: 'commerce-oncall',
        recovery: 'The buyer row could not supply an address. Restore or correct the account before requeuing this intent; never guess a recipient.',
        context: { kind: intent.kind, notificationId: intent.id } });
      continue;
    }
    const facts = (intent.payload ?? {}) as Record<string, unknown>;
    const body = template.render(facts);
    try {
      const sent = await options.transport.send({ to: recipient.email, subject: template.subject,
        html: body.html, text: body.text, idempotencyKey: intent.dedupeKey });
      await prisma.commerceNotification.update({ where: { id: intent.id },
        data: { status: 'SENT', sentAt: new Date(now), providerMessageId: sent.messageId, claimedUntil: null, lastFailure: null } });
      result.sent++;
      marketplaceDiagnostic({ event: 'commerce-notification-sent', severity: 'info',
        context: { kind: intent.kind, notificationId: intent.id } });
    } catch (failure) {
      const attempts = intent.attempts + 1;
      const exhausted = attempts >= MAX_DELIVERY_ATTEMPTS;
      await prisma.commerceNotification.update({ where: { id: intent.id },
        data: { attempts, claimedUntil: null, lastFailure: classifyFailure(failure),
          ...(exhausted ? { status: 'DEAD_LETTER' } : { nextAttemptAt: new Date(now + retryDelayMs(attempts)) }) } });
      if (exhausted) result.deadLettered++; else result.retried++;
      marketplaceDiagnostic({ event: exhausted ? 'commerce-notification-dead-lettered' : 'commerce-notification-retry-scheduled',
        severity: exhausted ? 'error' : 'warn', responder: 'commerce-oncall',
        recovery: exhausted
          ? 'Delivery attempts are exhausted. Read the recorded failure classification, fix the transport or content cause, then requeue this intent from the admin notifications view.'
          : 'Delivery failed and the intent is retained. It retries on its own; a transport failure never rolls back the paid state that produced it.',
        context: { kind: intent.kind, notificationId: intent.id, attempts, failure } });
    }
  }
  return result;
}

/** Operator recovery: an approved template unblocks every parked intent of its kind. */
export async function requeueAwaitingApproval(kind: CommerceNotificationKind, now = Date.now()): Promise<number> {
  if (!templateFor(kind)) {
    throw new SubmissionError(409, 'This notification kind has no approved customer copy, so its intents stay parked.');
  }
  const { count } = await prisma.commerceNotification.updateMany({
    where: { kind, status: 'AWAITING_APPROVAL' },
    data: { status: 'QUEUED', nextAttemptAt: new Date(now), claimedUntil: null, lastFailure: null },
  });
  return count;
}

/** Operator recovery: one dead-lettered intent is retried from a clean slate. */
export async function retryDeadLetter(id: string, now = Date.now()): Promise<boolean> {
  const { count } = await prisma.commerceNotification.updateMany({
    where: { id, status: 'DEAD_LETTER' },
    data: { status: 'QUEUED', attempts: 0, nextAttemptAt: new Date(now), claimedUntil: null, lastFailure: null },
  });
  return count === 1;
}

export interface NotificationSummary {
  counts: Record<'QUEUED' | 'SENT' | 'AWAITING_APPROVAL' | 'DEAD_LETTER', number>;
  oldestQueuedAgeMs: number | null;
  deadLetters: Array<{ id: string; kind: string; orderId: string | null; attempts: number; lastFailure: string | null; createdAt: string }>;
}

/**
 * Operator visibility without personal data: no recipient address, no rendered
 * body, no provider payload. A parked or dead-lettered intent is countable and
 * actionable even when its delivery never happened.
 */
export async function summarizeCommerceNotifications(now = Date.now()): Promise<NotificationSummary> {
  const grouped = await prisma.commerceNotification.groupBy({ by: ['status'], _count: { _all: true } });
  const counts = { QUEUED: 0, SENT: 0, AWAITING_APPROVAL: 0, DEAD_LETTER: 0 };
  for (const row of grouped) counts[row.status] = row._count._all;
  const oldest = await prisma.commerceNotification.findFirst({ where: { status: 'QUEUED' },
    orderBy: { nextAttemptAt: 'asc' }, select: { nextAttemptAt: true } });
  const deadLetters = await prisma.commerceNotification.findMany({ where: { status: 'DEAD_LETTER' },
    orderBy: { createdAt: 'asc' }, take: 50,
    select: { id: true, kind: true, orderId: true, attempts: true, lastFailure: true, createdAt: true } });
  return {
    counts,
    oldestQueuedAgeMs: oldest ? Math.max(0, now - oldest.nextAttemptAt.getTime()) : null,
    deadLetters: deadLetters.map(row => ({ ...row, createdAt: row.createdAt.toISOString() })),
  };
}
