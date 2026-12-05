import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ authorized: vi.fn(), dispatch: vi.fn(), send: vi.fn() }));
vi.mock('@/lib/queue-drain', () => ({ isCronAuthorized: mocks.authorized }));
vi.mock('@/lib/marketplace/notifications', () => ({ dispatchCommerceNotifications: mocks.dispatch }));
vi.mock('@/lib/email', () => ({ sendCommerceNotification: mocks.send }));

import { GET, POST } from '@/app/api/notifications/drain/route';

const request = (method = 'POST') => new Request('http://localhost/api/notifications/drain', { method });
const empty = {
  claimed: 0, sent: 0, retried: 0, deadLettered: 0, awaitingApproval: 0, recipientUnavailable: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.authorized.mockReturnValue(true);
  mocks.dispatch.mockResolvedValue({ ...empty });
});

describe('commerce notification outbox drain', () => {
  it.each([GET, POST])('refuses an unauthorized caller without dispatching anything', async (handler) => {
    mocks.authorized.mockReturnValue(false);
    expect((await handler(request())).status).toBe(401);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it('delivers through the real mail transport and reports the outcome', async () => {
    mocks.dispatch.mockResolvedValue({ ...empty, claimed: 2, sent: 1, retried: 1 });
    const response = await POST(request());
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ queue: 'commerce-notifications', claimed: 2, sent: 1, retried: 1, deadLettered: 0, awaitingApproval: 0, recipientUnavailable: 0 });
    // The transport is the production one, not a test double: the route must not
    // be able to deliver through anything the caller supplies.
    expect(mocks.dispatch).toHaveBeenCalledExactlyOnceWith({ transport: { send: mocks.send } });
  });

  it('surfaces a database failure instead of reporting a silent empty drain', async () => {
    mocks.dispatch.mockRejectedValue(Object.assign(new Error('connection reset'), { name: 'PrismaClientKnownRequestError' }));
    // drain.yml asserts the exact 200, so a rejection must not be swallowed.
    await expect(POST(request())).rejects.toThrow('connection reset');
  });
});
