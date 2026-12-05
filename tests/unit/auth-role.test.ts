import { afterEach, expect, it, vi } from 'vitest';

type Session = { user: { id: string; email: string; role: string } };
type SessionArgs = { session: Session; token: { id: string; role: string; binding?: string | null; epoch?: number } };
const captured = vi.hoisted(() => ({ callback: null as null | ((args: SessionArgs) => Promise<Session>), user: vi.fn() }));
vi.mock('next-auth', () => ({ default: (config: { callbacks: { session: (args: SessionArgs) => Promise<Session> } }) => {
  captured.callback = config.callbacks.session;
  return { handlers: {}, signIn: vi.fn(), signOut: vi.fn(), auth: vi.fn() };
} }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: captured.user } } }));
import '@/auth';
import { sessionBinding, SessionRevokedError } from '@/lib/session-binding';

const CURRENT_HASH = 'current-fixture-password-hash';
const SELECT = { role: true, passwordHash: true, sessionEpoch: true };
const args = (role = 'ADMIN', binding: string | null | undefined = sessionBinding(CURRENT_HASH), epoch = 0): SessionArgs => ({
  session: { user: { id: '', email: 'fixture@example.invalid', role } },
  token: { id: 'fixture-user', role, binding, epoch },
});
afterEach(() => { captured.user.mockReset(); });

it('replaces an old ADMIN claim with the current database USER role', async () => {
  captured.user.mockResolvedValue({ role: 'USER', passwordHash: CURRENT_HASH, sessionEpoch: 0 });
  expect((await captured.callback!(args())).user).toMatchObject({ id: 'fixture-user', role: 'USER' });
  expect(captured.user).toHaveBeenCalledWith({ where: { id: 'fixture-user' }, select: SELECT });
});
it('preserves current administrator access and sees promotion without trusting the old JWT', async () => {
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 0 });
  expect((await captured.callback!(args('USER'))).user.role).toBe('ADMIN');
});
it('ends a deleted account session instead of downgrading it to USER', async () => {
  captured.user.mockResolvedValue(null);
  await expect(captured.callback!(args())).rejects.toBeInstanceOf(SessionRevokedError);
});
it('fails closed for privilege without destroying a valid session when authority cannot be checked', async () => {
  captured.user.mockRejectedValue(new Error('Database unavailable'));
  // Auth.js clears the session cookie when this callback throws, so a database
  // outage must degrade to USER rather than sign out a still-valid JWT holder.
  expect((await captured.callback!(args())).user).toMatchObject({ id: 'fixture-user', role: 'USER' });
});
it('ends every session issued before the stored credential changed', async () => {
  captured.user.mockResolvedValue({ role: 'USER', passwordHash: 'replacement-fixture-password-hash', sessionEpoch: 0 });
  await expect(captured.callback!(args())).rejects.toBeInstanceOf(SessionRevokedError);
});
it('ends a token issued before credential binding existed rather than trusting it', async () => {
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 0 });
  // No binding claim at all, as issued by a deployment that predates this check.
  const legacy: SessionArgs = {
    session: { user: { id: '', email: 'fixture@example.invalid', role: 'ADMIN' } },
    token: { id: 'fixture-user', role: 'ADMIN', epoch: 0 },
  };
  await expect(captured.callback!(legacy)).rejects.toBeInstanceOf(SessionRevokedError);
});

it('ends every session issued before a security revocation that kept the password', async () => {
  // The credential binding still matches, so only the epoch can revoke this.
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 1 });
  await expect(captured.callback!(args('ADMIN', sessionBinding(CURRENT_HASH), 0))).rejects.toBeInstanceOf(SessionRevokedError);
});
it('keeps a session whose token was issued at the account current epoch', async () => {
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 3 });
  expect((await captured.callback!(args('ADMIN', sessionBinding(CURRENT_HASH), 3))).user.role).toBe('ADMIN');
});
it('accepts a token predating the epoch column against an untouched account', async () => {
  // Deploying the column must not sign anyone out: no claim reads as epoch 0.
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 0 });
  const preEpoch: SessionArgs = {
    session: { user: { id: '', email: 'fixture@example.invalid', role: 'ADMIN' } },
    token: { id: 'fixture-user', role: 'ADMIN', binding: sessionBinding(CURRENT_HASH) },
  };
  expect((await captured.callback!(preEpoch)).user.role).toBe('ADMIN');
});
it('rejects a token claiming an epoch ahead of the account rather than trusting it', async () => {
  captured.user.mockResolvedValue({ role: 'ADMIN', passwordHash: CURRENT_HASH, sessionEpoch: 1 });
  await expect(captured.callback!(args('ADMIN', sessionBinding(CURRENT_HASH), 9))).rejects.toBeInstanceOf(SessionRevokedError);
});

