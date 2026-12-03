import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  after: vi.fn(), authorized: vi.fn(), runDrain: vi.fn(), record: vi.fn(),
  continueQueue: vi.fn(), wakeQueue: vi.fn(), dispatchDeadline: vi.fn(), claimAi: vi.fn(), claimRender: vi.fn(),
  processAi: vi.fn(), processRender: vi.fn(),
}));
vi.mock('next/server', async (importOriginal) => ({
  ...await importOriginal<typeof import('next/server')>(), after: mocks.after,
}));
vi.mock('@/lib/ai/ai-book-job', () => ({ claimAiBookJob: mocks.claimAi }));
vi.mock('@/lib/ai/pipeline', () => ({ processAiBookJob: mocks.processAi }));
vi.mock('@/lib/pdf/render-job', () => ({ claimRenderJob: mocks.claimRender, processRenderJob: mocks.processRender }));
vi.mock('@/lib/queue-drain', () => ({
  drainBudgetMs: vi.fn(() => 35_000), isCronAuthorized: mocks.authorized, runDrain: mocks.runDrain,
}));
vi.mock('@/lib/queue-health', () => ({ recordDrainRun: mocks.record }));
vi.mock('@/lib/queue-trigger', () => ({
  continueQueue: mocks.continueQueue, wakeQueue: mocks.wakeQueue,
  drainDispatchDeadline: mocks.dispatchDeadline,
}));

import { POST as drainAi } from '@/app/api/ai/drain/route';
import { POST as drainRender } from '@/app/api/render/drain/route';

const emptySummary = {
  claimed: 0, finished: 0, yielded: 0, errored: false,
  startedAt: new Date(0), finishedAt: new Date(0), durationMs: 0,
};
const request = () => new Request('http://localhost/api/ai/drain', { method: 'POST' });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authorized.mockReturnValue(true);
  mocks.runDrain.mockResolvedValue(emptySummary);
  mocks.record.mockResolvedValue(undefined);
  mocks.continueQueue.mockResolvedValue(undefined);
  mocks.dispatchDeadline.mockReturnValue(58_000);
});

describe('application-triggered drains', () => {
  it.each([drainAi, drainRender])('rejects unauthorized requests without scheduling work', async (post) => {
    mocks.authorized.mockReturnValue(false);
    expect((await post(request())).status).toBe(401);
    expect(mocks.after).not.toHaveBeenCalled();
    expect(mocks.wakeQueue).not.toHaveBeenCalled();
  });

  it('continues AI retries and yielded work after the response', async () => {
    mocks.runDrain.mockResolvedValue({ ...emptySummary, claimed: 1, finished: 0, yielded: 1 });
    const response = await drainAi(request());
    expect(response.status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await (mocks.after.mock.calls[0][0] as () => Promise<void>)();
    expect(mocks.continueQueue).toHaveBeenCalledExactlyOnceWith('ai', 58_000);
    expect(mocks.wakeQueue).toHaveBeenCalledExactlyOnceWith('render', 0, 58_000);
  });

  it('continues render retries after the response', async () => {
    mocks.runDrain.mockResolvedValue({ ...emptySummary, claimed: 1, finished: 1 });
    expect((await drainRender(request())).status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    await (mocks.after.mock.calls[0][0] as () => Promise<void>)();
    expect(mocks.continueQueue).toHaveBeenCalledExactlyOnceWith('render', 58_000);
  });

  it('allows the continuation check to stop an empty AI queue without waking render', async () => {
    expect((await drainAi(request())).status).toBe(200);
    expect(mocks.after).toHaveBeenCalledTimes(1);
    expect(mocks.wakeQueue).not.toHaveBeenCalled();
  });
});
