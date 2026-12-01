import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  cancel: vi.fn(),
}));

vi.mock('@/auth', () => ({ auth: mocks.auth }));
vi.mock('@/lib/ai/ai-book-job', () => ({ cancelAiBookJob: mocks.cancel }));

import { POST } from '@/app/api/ai/books/[id]/cancel/route';

const params = Promise.resolve({ id: 'j1' });
const request = () => new Request('http://x/api/ai/books/j1/cancel', { method: 'POST' });

beforeEach(() => {
  mocks.auth.mockReset();
  mocks.cancel.mockReset();
  mocks.auth.mockResolvedValue({ user: { id: 'u1', role: 'CUSTOMER' } });
});

describe('POST /api/ai/books/:id/cancel', () => {
  it('rejects an unauthenticated caller', async () => {
    mocks.auth.mockResolvedValue(null);
    const res = await POST(request(), { params });
    expect(res.status).toBe(401);
    expect(mocks.cancel).not.toHaveBeenCalled();
  });

  it('passes the session identity and admin flag to the cancel guard', async () => {
    mocks.auth.mockResolvedValue({ user: { id: 'admin', role: 'ADMIN' } });
    mocks.cancel.mockResolvedValue('cancelled');
    const res = await POST(request(), { params });
    expect(res.status).toBe(200);
    expect(mocks.cancel).toHaveBeenCalledWith('j1', { userId: 'admin', isAdmin: true });
    expect(await res.json()).toMatchObject({ id: 'j1', cancelled: true });
  });

  it('maps guard outcomes to 404, 403 and 409', async () => {
    mocks.cancel.mockResolvedValue('not-found');
    expect((await POST(request(), { params })).status).toBe(404);
    mocks.cancel.mockResolvedValue('forbidden');
    expect((await POST(request(), { params })).status).toBe(403);
    mocks.cancel.mockResolvedValue('not-active');
    const conflict = await POST(request(), { params });
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toContain('no longer active');
  });
});