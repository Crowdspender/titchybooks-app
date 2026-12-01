import { describe, expect, it, vi, beforeEach } from 'vitest';
import { AiBookJobStatus } from '@prisma/client';

const mocks = vi.hoisted(() => ({
  find: vi.fn(),
  updateMany: vi.fn(),
  raw: vi.fn(async () => 0),
}));

vi.mock('@/lib/prisma', () => ({
  prisma: {
    $transaction: async (work: (tx: unknown) => unknown) =>
      work({
        $executeRaw: mocks.raw,
        aiBookJob: { findUnique: mocks.find, updateMany: mocks.updateMany },
      }),
  },
}));

import { cancelAiBookJob } from '@/lib/ai/ai-book-job';
import { AI_BOOK_CANCELLED_PREFIX } from '@/lib/ai/job-status';

beforeEach(() => {
  mocks.find.mockReset();
  mocks.updateMany.mockReset();
  mocks.updateMany.mockResolvedValue({ count: 1 });
});

describe('cancelAiBookJob', () => {
  it('terminates a queued job and releases the lease atomically', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.QUEUED });
    const outcome = await cancelAiBookJob('j1', { userId: 'u1' });
    expect(outcome).toBe('cancelled');
    const args = mocks.updateMany.mock.calls[0][0];
    // The guard must only match active rows so a worker that finishes first wins.
    expect(args.where).toMatchObject({
      id: 'j1',
      status: { in: [AiBookJobStatus.QUEUED, AiBookJobStatus.PROCESSING] },
    });
    expect(args.data).toMatchObject({
      status: AiBookJobStatus.FAILED,
      claimToken: null,
      leaseExpiresAt: null,
    });
    expect(args.data.completedAt).toBeInstanceOf(Date);
    expect(args.data.errorMessage.startsWith(AI_BOOK_CANCELLED_PREFIX)).toBe(true);
    expect(args.data.errorMessage).toContain('you stopped this generation');
  });

  it('cancels a processing job so the lease-fenced worker aborts', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.PROCESSING });
    expect(await cancelAiBookJob('j1', { userId: 'u1' })).toBe('cancelled');
    expect(mocks.updateMany.mock.calls[0][0].data.claimToken).toBeNull();
  });

  it('reports a missing job without touching it', async () => {
    mocks.find.mockResolvedValue(null);
    expect(await cancelAiBookJob('nope', { userId: 'u1' })).toBe('not-found');
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a non-owner who is not an administrator', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.QUEUED });
    expect(await cancelAiBookJob('j1', { userId: 'u2' })).toBe('forbidden');
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('lets an administrator cancel another user\'s job with operator wording', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.QUEUED });
    expect(await cancelAiBookJob('j1', { userId: 'admin', isAdmin: true })).toBe('cancelled');
    expect(mocks.updateMany.mock.calls[0][0].data.errorMessage).toContain('an administrator stopped');
  });

  it('refuses to cancel an already terminal job', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.COMPLETED });
    expect(await cancelAiBookJob('j1', { userId: 'u1' })).toBe('not-active');
    expect(mocks.updateMany).not.toHaveBeenCalled();
  });

  it('loses cleanly to a worker that completes between read and update', async () => {
    mocks.find.mockResolvedValue({ userId: 'u1', status: AiBookJobStatus.PROCESSING });
    mocks.updateMany.mockResolvedValue({ count: 0 });
    expect(await cancelAiBookJob('j1', { userId: 'u1' })).toBe('not-active');
  });
});