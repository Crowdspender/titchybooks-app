import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ after: vi.fn(), aiCount: vi.fn(), renderCount: vi.fn() }));
vi.mock('next/server', () => ({ after: mocks.after }));
vi.mock('@/lib/prisma', () => ({
  prisma: { aiBookJob: { count: mocks.aiCount }, renderJob: { count: mocks.renderCount } },
}));

import { continueQueue, wakeQueue } from '@/lib/queue-trigger';

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  process.env = { ...ORIGINAL_ENV };
  mocks.after.mockReset();
  mocks.aiCount.mockReset().mockResolvedValue(0);
  mocks.renderCount.mockReset().mockResolvedValue(0);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 200 })));
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function runAfter() {
  const callback = mocks.after.mock.calls[0][0] as () => Promise<void>;
  await callback();
}

describe('wakeQueue', () => {
  it('dispatches an authenticated drain to the configured canonical origin after the response', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com/some/path');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    wakeQueue('ai');
    expect(fetch).not.toHaveBeenCalled();

    await runAfter();

    expect(fetch).toHaveBeenCalledExactlyOnceWith('https://app.example.com/api/ai/drain', expect.objectContaining({
      method: 'POST', headers: { authorization: 'Bearer test-secret' }, cache: 'no-store',
    }));
  });

  it.each(['http://evil.example.com', 'not-a-url'])('refuses an unsafe or invalid origin: %s', async (origin) => {
    vi.stubEnv('NEXTAUTH_URL', origin);
    vi.stubEnv('CRON_SECRET', 'test-secret');
    wakeQueue('render');
    await runAfter();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never dispatches without the shared secret', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    delete process.env.CRON_SECRET;
    wakeQueue('ai');
    await runAfter();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('delays continuation polling without delaying the response', async () => {
    vi.useFakeTimers();
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    wakeQueue('ai', 15_000);
    const callback = mocks.after.mock.calls[0][0] as () => Promise<void>;
    const running = callback();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetch).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('continueQueue', () => {
  it.each([
    ['ai', 2, 0, 'aiCount'],
    ['render', 0, 1, 'renderCount'],
  ] as const)('continues %s while work remains', async (queue, ai, render, countMock) => {
    mocks.aiCount.mockResolvedValue(ai);
    mocks.renderCount.mockResolvedValue(render);
    await continueQueue(queue);
    expect(mocks[countMock]).toHaveBeenCalledExactlyOnceWith({ where: { OR: [
      { status: 'QUEUED' },
      { status: 'PROCESSING', leaseExpiresAt: { lte: expect.any(Date) } },
    ] } });
    expect(mocks.after).toHaveBeenCalledTimes(1);
  });

  it('stops the chain when the queue is empty', async () => {
    await continueQueue('ai');
    await continueQueue('render');
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
