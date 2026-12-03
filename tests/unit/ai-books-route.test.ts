import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findJob: vi.fn(),
  findUser: vi.fn(),
  enqueue: vi.fn(),
  rateLimit: vi.fn(),
  wakeQueue: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: { findUnique: mocks.findUser },
    aiBookJob: { findUnique: mocks.findJob },
  },
}));
vi.mock('@/lib/ai/ai-book-job', () => ({
  enqueueAiBookJob: mocks.enqueue,
  AiBookError: class AiBookError extends Error {
    constructor(public status: number, message: string) { super(message); }
  },
}));
vi.mock('@/lib/ai/covers', () => ({ restoreCoverArt: vi.fn(() => null) }));
vi.mock('@/lib/rate-limit', () => ({
  consumeRateLimit: mocks.rateLimit,
  tooManyRequests: () => new Response('Too many requests', { status: 429 }),
}));

vi.mock('@/lib/queue-trigger', () => ({ wakeQueue: mocks.wakeQueue }));

import { POST } from '@/app/api/ai/books/route';

function request(body: Record<string, unknown>) {
  return new Request('http://localhost/api/ai/books', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

beforeEach(() => {
  mocks.auth.mockReset().mockResolvedValue({ user: { id: 'u1', role: 'CUSTOMER' } });
  mocks.findJob.mockReset().mockResolvedValue(null);
  mocks.findUser.mockReset().mockResolvedValue({ aiCoverPremium: false });
  mocks.enqueue.mockReset().mockResolvedValue({ jobId: 'job1', duplicate: false });
  mocks.rateLimit.mockReset().mockResolvedValue({ allowed: true });
  mocks.wakeQueue.mockReset();
});

describe('POST /api/ai/books queue wake-up', () => {
  it.each([false, true])('wakes the AI queue after enqueue (duplicate: %s)', async (duplicate) => {
    mocks.enqueue.mockResolvedValue({ jobId: 'job1', duplicate });
    const response = await POST(request({ concept: 'A story' }));
    expect(response.status).toBe(duplicate ? 200 : 202);
    expect(mocks.wakeQueue).toHaveBeenCalledExactlyOnceWith('ai');
  });

  it('does not wake the queue when enqueue is rejected', async () => {
    const { AiBookError } = await import('@/lib/ai/ai-book-job');
    mocks.enqueue.mockRejectedValue(new AiBookError(409, 'Too many active jobs'));
    expect((await POST(request({ concept: 'A story' }))).status).toBe(409);
    expect(mocks.wakeQueue).not.toHaveBeenCalled();
  });
});

describe('POST /api/ai/books premium covers', () => {
  it('rejects unauthenticated requests before reading the account', async () => {
    mocks.auth.mockResolvedValue(null);
    expect((await POST(request({ concept: 'A story', covers: { front: 'A cat' } }))).status).toBe(401);
    expect(mocks.findUser).not.toHaveBeenCalled();
  });

  it('rejects cover descriptions without the premium entitlement', async () => {
    const response = await POST(request({ concept: 'A story', covers: { front: 'A cat' } }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('not enabled') });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
  });

  it('forwards both descriptions for an entitled account', async () => {
    mocks.findUser.mockResolvedValue({ aiCoverPremium: true });
    const response = await POST(request({ concept: 'A story', covers: { front: ' A cat ', back: ' A harbor ' } }));
    expect(response.status).toBe(202);
    expect(mocks.enqueue).toHaveBeenCalledWith('u1', 'A story', undefined, {
      requestKey: undefined, coverFrontPrompt: 'A cat', coverBackPrompt: 'A harbor',
    });
  });

  it('does not check entitlement or generate images for omitted or empty descriptions', async () => {
    expect((await POST(request({ concept: 'A story' }))).status).toBe(202);
    expect((await POST(request({ concept: 'A story', covers: { front: '  ', back: '' } }))).status).toBe(202);
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenLastCalledWith('u1', 'A story', undefined, {
      requestKey: undefined, coverFrontPrompt: '', coverBackPrompt: '',
    });
  });

  it('lets an idempotent replay finish after the entitlement is revoked', async () => {
    mocks.findJob.mockResolvedValue({ id: 'existing-job' });
    mocks.enqueue.mockResolvedValue({ jobId: 'existing-job', duplicate: true });
    const response = await POST(request({
      concept: 'A story', covers: { front: 'A cat' }, requestKey: 'same-request',
    }));
    expect(response.status).toBe(200);
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.rateLimit).not.toHaveBeenCalled();
    expect(mocks.enqueue).toHaveBeenCalled();
  });

  it('surfaces a same-key different-cover payload conflict', async () => {
    const { AiBookError } = await import('@/lib/ai/ai-book-job');
    mocks.findUser.mockResolvedValue({ aiCoverPremium: true });
    const conflict = new AiBookError(409, 'This request key was already used with a different payload.');
    mocks.enqueue.mockImplementation(async () => { throw conflict; });
    const response = await POST(request({ concept: 'A story', covers: { front: 'A cat' }, requestKey: 'same-request' }));
    expect(response.status).toBe(409);
  });

  it('rejects cover descriptions over 500 characters', async () => {
    const response = await POST(request({ concept: 'A story', covers: { front: 'x'.repeat(501) } }));
    expect(response.status).toBe(400);
    expect(mocks.findUser).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });
});
