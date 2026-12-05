import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The collector reads canonical durable state. These tests prove the property
 * that matters operationally: a signal that cannot be read is never reported as
 * healthy, and an unapproved threshold never fires or passes silently.
 */

const { count, findFirst, collectQueueHealth } = vi.hoisted(() => ({
  count: vi.fn(),
  findFirst: vi.fn(),
  collectQueueHealth: vi.fn(),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    paymentAttempt: { count, findFirst },
    paymentEvent: { count, findFirst },
    refund: { count, findFirst },
    purchasedDownloadEvent: { count, findFirst },
    authorPayout: { count, findFirst },
  },
}));

vi.mock('@/lib/queue-health', () => ({ collectQueueHealth }));

const { evaluateMarketplaceAlerts } = await import('@/lib/marketplace/alert-observations');
const { ALERT_DEFINITIONS, ALERT_IDS } = await import('@/lib/marketplace/alerts');

function approved(id: keyof typeof ALERT_DEFINITIONS, countValue = 1, windowMs = 60_000) {
  const definition = ALERT_DEFINITIONS[id];
  return { [definition.countEnv]: String(countValue), [definition.windowEnv]: String(windowMs) };
}

function byId(evaluations: Awaited<ReturnType<typeof evaluateMarketplaceAlerts>>) {
  return new Map(evaluations.map(evaluation => [evaluation.id, evaluation]));
}

beforeEach(() => {
  vi.clearAllMocks();
  count.mockResolvedValue(0);
  findFirst.mockResolvedValue(null);
  collectQueueHealth.mockResolvedValue({ healthy: true, queues: [{ healthy: true, lastRunAgeMs: 1_000 }] });
});

describe('alert observation collection', () => {
  it('evaluates every condition the plan names', async () => {
    const evaluations = await evaluateMarketplaceAlerts();
    expect(evaluations.map(evaluation => evaluation.id).sort()).toEqual([...ALERT_IDS].sort());
  });

  it('reports a condition whose evidence is unreachable as unavailable, never healthy', async () => {
    const evaluations = byId(await evaluateMarketplaceAlerts());
    for (const id of ['expiry-backlog', 'stale-backup'] as const) {
      const evaluation = evaluations.get(id)!;
      expect(evaluation.status, id).toBe('unavailable');
      expect(evaluation.status, id).not.toBe('ok');
      expect(evaluation.unavailableReason, id).toBeTruthy();
    }
  });

  it('never reports an unreadable signal as healthy', async () => {
    count.mockRejectedValue(new Error('connection terminated unexpectedly'));
    const evaluations = byId(await evaluateMarketplaceAlerts());
    const stale = evaluations.get('stale-payment-attempt')!;
    expect(stale.status).toBe('unavailable');
    expect(stale.unavailableReason).toContain('Error');
    // The failure must not be swallowed into a passing evaluation.
    expect(evaluations.get('refund-backlog')!.status).not.toBe('ok');
  });

  it('stays unconfigured when no threshold is approved, however large the backlog', async () => {
    count.mockResolvedValue(10_000);
    findFirst.mockResolvedValue({ createdAt: new Date(0) });
    const evaluations = byId(await evaluateMarketplaceAlerts());
    for (const id of ['stale-payment-attempt', 'refund-backlog', 'failed-download', 'uncertain-payout'] as const) {
      expect(evaluations.get(id)!.status, id).toBe('unconfigured');
    }
  });

  it('fires on an approved count threshold using canonical counts and ages', async () => {
    count.mockResolvedValue(4);
    findFirst.mockResolvedValue({ createdAt: new Date(0) });
    const evaluations = byId(await evaluateMarketplaceAlerts(120_000, {
      ...approved('failed-download', 3, 60_000),
    }));
    const evaluation = evaluations.get('failed-download')!;
    expect(evaluation.status).toBe('firing');
    expect(evaluation.observed.count).toBe(4);
    expect(evaluation.observed.oldestAgeMs).toBe(120_000);
    expect(evaluation.responder).toBe(ALERT_DEFINITIONS['failed-download'].responder);
  });

  it('reports ok when an approved threshold is not reached', async () => {
    count.mockResolvedValue(0);
    findFirst.mockResolvedValue(null);
    const evaluations = byId(await evaluateMarketplaceAlerts(1_000, { ...approved('refund-backlog', 3, 60_000) }));
    expect(evaluations.get('refund-backlog')!.status).toBe('ok');
  });

  it('reuses the approved queue-health policy for the heartbeat condition', async () => {
    collectQueueHealth.mockResolvedValue({
      healthy: false,
      queues: [{ healthy: false, lastRunAgeMs: 900_000 }, { healthy: true, lastRunAgeMs: 1_000 }],
    });
    const evaluations = byId(await evaluateMarketplaceAlerts(1_000, { ...approved('queue-heartbeat', 1, 600_000) }));
    const evaluation = evaluations.get('queue-heartbeat')!;
    expect(evaluation.observed.count).toBe(1);
    expect(evaluation.observed.oldestAgeMs).toBe(900_000);
    expect(evaluation.status).toBe('firing');
  });

  it('counts only unresolved attempts as stale, never a settled one', async () => {
    await evaluateMarketplaceAlerts();
    const attemptCall = count.mock.calls.map(call => call[0]).find(arg => arg?.where?.status?.in);
    expect(attemptCall.where.status.in).toEqual(['PREPARED', 'AMBIGUOUS', 'OPEN']);
  });

  it('treats an unresolved refund and an observed payout as the backlog conditions', async () => {
    await evaluateMarketplaceAlerts();
    const where = count.mock.calls.map(call => call[0]?.where).filter(Boolean);
    expect(where).toContainEqual({ resolution: { is: null } });
    expect(where).toContainEqual({ resolution: { is: null }, observations: { some: {} } });
  });
});
