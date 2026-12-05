import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  session: null as { user: { id: string } } | null,
  updated: 0,
  updateArgs: null as unknown,
  rateAllowed: true,
}));

vi.mock('@/auth', () => ({ auth: async () => state.session }));
vi.mock('@/lib/prisma', () => ({
  prisma: {
    user: {
      updateMany: async (args: unknown) => {
        state.updateArgs = args;
        return { count: state.updated };
      },
    },
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  clientIp: () => '203.0.113.7',
  consumeRateLimit: async () => ({
    allowed: state.rateAllowed,
    windowExpiresAt: new Date(Date.now() + 60_000),
    retryAfterMs: 60_000,
  }),
  tooManyRequests: () => new Response(JSON.stringify({ error: 'Too many requests' }), { status: 429 }),
}));

const { POST } = await import('@/app/api/account/sessions/revoke/route');

const request = (headers: Record<string, string> = {}) =>
  new Request('https://titchybooks.example/api/account/sessions/revoke', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', origin: 'https://titchybooks.example', ...headers },
    body: JSON.stringify({}),
  });

beforeEach(() => {
  state.session = { user: { id: 'user-1' } };
  state.updated = 1;
  state.updateArgs = null;
  state.rateAllowed = true;
});

describe('session revocation', () => {
  it('bumps the epoch atomically for the authenticated account only', async () => {
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true, reauthenticationRequired: true });
    // An atomic increment, not a read-then-write: two concurrent revocations
    // must both land or one could leave a token valid.
    expect(state.updateArgs).toEqual({
      where: { id: 'user-1' },
      data: { sessionEpoch: { increment: 1 } },
    });
  });

  it('refuses an unauthenticated caller without touching the account', async () => {
    state.session = null;
    expect((await POST(request())).status).toBe(401);
    expect(state.updateArgs).toBeNull();
  });

  it('refuses a cross-site POST so a victim cannot be signed out by another site', async () => {
    const response = await POST(request({ origin: 'https://attacker.example' }));
    expect(response.status).toBe(403);
    expect(state.updateArgs).toBeNull();
  });

  it('refuses a request the browser labels cross-site even with a matching origin', async () => {
    const response = await POST(request({ 'sec-fetch-site': 'cross-site' }));
    expect(response.status).toBe(403);
    expect(state.updateArgs).toBeNull();
  });

  it('refuses a malformed referer when no origin is present', async () => {
    const response = await POST(
      new Request('https://titchybooks.example/api/account/sessions/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json', referer: 'not-a-url' },
        body: '{}',
      }),
    );
    expect(response.status).toBe(403);
    expect(state.updateArgs).toBeNull();
  });

  it('throttles before authenticating, so revocation cannot be used to probe sessions', async () => {
    state.rateAllowed = false;
    expect((await POST(request())).status).toBe(429);
    expect(state.updateArgs).toBeNull();
  });

  it('reports an account that vanished between the session read and the write', async () => {
    state.updated = 0;
    expect((await POST(request())).status).toBe(401);
  });
});
