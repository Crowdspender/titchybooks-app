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
  vi.unstubAllEnvs();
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

  it.each(['development', 'preview'])('never forwards a cron secret from %s to an inherited production origin', async environment => {
    vi.stubEnv('VERCEL_ENV', environment);
    vi.stubEnv('VERCEL_URL', 'preview.example.invalid');
    vi.stubEnv('NEXTAUTH_URL', 'https://production.example.invalid');
    vi.stubEnv('CRON_SECRET', 'synthetic-production-secret');
    vi.stubEnv('PREVIEW_WRITE_AUTHORITY', 'test-only');
    vi.stubEnv('NON_PRODUCTION_WRITE_AUTHORITY', 'test-only');
    wakeQueue('ai');
    await runAfter();
    expect(fetch).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('synthetic-production-secret');
  });

  it.each([
    ['development', 'http://localhost:3000', 'localhost:3000'],
    ['preview', 'https://preview.example.invalid', 'preview.example.invalid'],
  ])('allows only isolated %s wake targets without following redirects', async (environment, origin, ownHost) => {
    vi.stubEnv('VERCEL_ENV', environment);
    vi.stubEnv('VERCEL_URL', ownHost);
    vi.stubEnv('NEXTAUTH_URL', origin);
    vi.stubEnv('CRON_SECRET', 'synthetic-only');
    vi.stubEnv('PREVIEW_WRITE_AUTHORITY', 'test-only');
    vi.stubEnv('NON_PRODUCTION_WRITE_AUTHORITY', 'test-only');
    wakeQueue('render');
    await runAfter();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(`${origin}/api/render/drain`, expect.objectContaining({ redirect: 'error' }));
  });

  it('refuses a local development wake until opaque credentials are explicitly isolated', async () => {
    vi.stubEnv('VERCEL_ENV', 'development');
    vi.stubEnv('NEXTAUTH_URL', 'http://localhost:3000');
    vi.stubEnv('PREVIEW_WRITE_AUTHORITY', 'test-only');
    vi.stubEnv('NON_PRODUCTION_WRITE_AUTHORITY', '');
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

  it('keeps the callback pending until dispatch is acknowledged', async () => {
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    let acknowledge!: (response: Response) => void;
    vi.mocked(fetch).mockReturnValueOnce(new Promise<Response>((resolve) => { acknowledge = resolve; }));
    wakeQueue('ai');
    const running = runAfter();
    let settled = false;
    void running.then(() => { settled = true; });
    await Promise.resolve();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    acknowledge(new Response(null, { status: 200 }));
    await running;
    expect(settled).toBe(true);
  });

  it('bounds an unacknowledged dispatch to the five-second callback budget', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    vi.mocked(fetch).mockImplementationOnce((_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('dispatch timed out')), { once: true });
    }));
    wakeQueue('ai');
    const running = runAfter();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('queue-wake-failed'));
  });

  it('uses one clock reading for an explicit deadline and its guard', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000).mockReturnValue(1_100);
    wakeQueue('ai', 0, 6_000);
    await runAfter();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('skips dispatch when the callback starts after its absolute deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    wakeQueue('ai', 0, Date.now() + 5_000);
    await vi.advanceTimersByTimeAsync(5_001);
    await runAfter();
    expect(fetch).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('insufficient-dispatch-budget'));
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

  it('passes the drain deadline through to continuation dispatch', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    vi.stubEnv('NEXTAUTH_URL', 'https://app.example.com');
    vi.stubEnv('CRON_SECRET', 'test-secret');
    mocks.aiCount.mockResolvedValue(1);
    const deadline = Date.now() + 20_000;
    await continueQueue('ai', deadline);
    const running = runAfter();
    await vi.advanceTimersByTimeAsync(15_000);
    await running;
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('does not schedule a continuation that cannot finish its delay and acknowledgement', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-03T00:00:00Z'));
    mocks.aiCount.mockResolvedValue(1);
    await continueQueue('ai', Date.now() + 19_999);
    await runAfter();
    expect(fetch).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('insufficient-dispatch-budget'));
  });

  it('stops the chain when the queue is empty', async () => {
    await continueQueue('ai');
    await continueQueue('render');
    expect(mocks.after).not.toHaveBeenCalled();
  });
});
