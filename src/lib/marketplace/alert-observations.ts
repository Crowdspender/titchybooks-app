import type { PaymentAttemptStatus } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import { collectQueueHealth } from '@/lib/queue-health';
import {
  ALERT_IDS,
  alertThreshold,
  evaluateAlert,
  unavailableAlert,
  type AlertEvaluation,
  type AlertId,
  type AlertObservation,
} from './alerts';

/**
 * Canonical observations for each marketplace alert condition.
 *
 * Every observation is read from durable state that already exists; nothing
 * here estimates, samples or infers a condition. A condition whose evidence is
 * not reachable from the application is reported `unavailable` with the reason,
 * because an unobservable condition must never be reported as healthy.
 *
 * Thresholds stay operator-owned: this module observes, `alerts.ts` decides.
 */

/** Attempts that were issued or prepared but never reached a terminal state. */
const UNRESOLVED_ATTEMPT_STATUSES: PaymentAttemptStatus[] = ['PREPARED', 'AMBIGUOUS', 'OPEN'];

function observation(count: number, oldest: Date | null, now: number): AlertObservation {
  return { count, oldestAgeMs: oldest ? Math.max(0, now - oldest.getTime()) : null };
}

async function staleAttempts(now: number): Promise<AlertObservation> {
  const where = { status: { in: UNRESOLVED_ATTEMPT_STATUSES } };
  const [count, oldest] = await Promise.all([
    prisma.paymentAttempt.count({ where }),
    prisma.paymentAttempt.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

/** An event whose provider reference matched no canonical attempt. */
async function unknownAttempts(now: number): Promise<AlertObservation> {
  const where = { status: 'UNMATCHED' as const };
  const [count, oldest] = await Promise.all([
    prisma.paymentEvent.count({ where }),
    prisma.paymentEvent.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

/** Retained reconciliation failures; a non-2xx answer keeps the evidence. */
async function settlementExceptions(now: number): Promise<AlertObservation> {
  const where = { status: 'FAILED' as const };
  const [count, oldest] = await Promise.all([
    prisma.paymentEvent.count({ where }),
    prisma.paymentEvent.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

/** An absent resolution reserves the balance, including an unknown transfer. */
async function refundBacklog(now: number): Promise<AlertObservation> {
  const where = { resolution: { is: null } };
  const [count, oldest] = await Promise.all([
    prisma.refund.count({ where }),
    prisma.refund.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

async function failedDownloads(now: number): Promise<AlertObservation> {
  const where = { outcome: 'FAILED' };
  const [count, oldest] = await Promise.all([
    prisma.purchasedDownloadEvent.count({ where }),
    prisma.purchasedDownloadEvent.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

/** A recorded unknown transfer that still has no final resolution. */
async function uncertainPayouts(now: number): Promise<AlertObservation> {
  const where = { resolution: { is: null }, observations: { some: {} } };
  const [count, oldest] = await Promise.all([
    prisma.authorPayout.count({ where }),
    prisma.authorPayout.findFirst({ where, orderBy: { createdAt: 'asc' }, select: { createdAt: true } }),
  ]);
  return observation(count, oldest?.createdAt ?? null, now);
}

/** Reuses the approved queue-health policy rather than restating its rules. */
async function queueHeartbeat(now: number): Promise<AlertObservation> {
  const report = await collectQueueHealth(now);
  const unhealthy = report.queues.filter(queue => !queue.healthy);
  const ages = report.queues
    .map(queue => queue.lastRunAgeMs)
    .filter((age): age is number => typeof age === 'number');
  return { count: unhealthy.length, oldestAgeMs: ages.length ? Math.max(...ages) : null };
}

/**
 * Why a condition is not observable from the application today. Each reason
 * names the evidence that would be required, so the gap is actionable rather
 * than a silent pass.
 */
const UNAVAILABLE_REASONS: Partial<Record<AlertId, string>> = {
  'expiry-backlog':
    'The shutdown-expiry lane records runs and per-phase observations, but no canonical projection states that an expired session was reclaimed. Observing it would require inventing a completion rule.',
  'stale-backup':
    'Backup age is only knowable by listing the backups/ prefix in the object store. No authorized bucket access is available to the application, so the newest backup cannot be read.',
};

const OBSERVERS: Partial<Record<AlertId, (now: number) => Promise<AlertObservation>>> = {
  'stale-payment-attempt': staleAttempts,
  'unknown-payment-attempt': unknownAttempts,
  'settlement-exception': settlementExceptions,
  'refund-backlog': refundBacklog,
  'failed-download': failedDownloads,
  'uncertain-payout': uncertainPayouts,
  'queue-heartbeat': queueHeartbeat,
};

/**
 * Evaluates every alert condition against canonical state. A failed observation
 * is reported as unavailable, never as healthy: an unreadable signal must not
 * be able to clear an alert.
 */
export async function evaluateMarketplaceAlerts(
  now = Date.now(),
  env: Record<string, string | undefined> = process.env,
): Promise<AlertEvaluation[]> {
  return Promise.all(ALERT_IDS.map(async id => {
    const observer = OBSERVERS[id];
    if (!observer) return unavailableAlert(id, UNAVAILABLE_REASONS[id] ?? 'No observer is implemented for this condition.', env);
    try {
      return evaluateAlert(id, await observer(now), alertThreshold(id, env));
    } catch (error) {
      const name = error instanceof Error ? error.name : 'UnknownError';
      return unavailableAlert(id, `Observation failed (${name}). An unreadable signal is not a healthy one.`, env);
    }
  }));
}
