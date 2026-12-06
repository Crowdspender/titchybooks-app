import { afterEach, expect, it, vi } from 'vitest';
import { format } from 'node:util';
const send = vi.hoisted(() => vi.fn());
const account = vi.hoisted(() => ({ findUnique: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: { user: account } }));
vi.mock('@/lib/rate-limit', () => ({ consumeRateLimit: async () => ({ allowed: true }), clientIp: () => 'synthetic' }));
vi.mock('resend', () => ({ Resend: class { emails = { send }; } }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); send.mockReset(); account.findUnique.mockReset(); account.update.mockReset(); vi.resetModules(); });
it.each(['', ' ', 'http://remote.invalid', 'not-a-url'])('refuses welcome links without a safe origin: %s', async origin => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.stubEnv('NEXTAUTH_URL', origin);
  const { sendWelcomeEmail } = await import('@/lib/email');
  expect(await sendWelcomeEmail({ to: 'test@example.invalid', name: 'Test' })).toBe(false);
  expect(send).not.toHaveBeenCalled();
});

it.each(['', ' ', 'http://remote.invalid', 'not-a-url'])('refuses reset token creation and email for origin %s without enumerating users', async origin => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.stubEnv('NEXTAUTH_URL', origin);
  const { POST } = await import('@/app/api/auth/forgot-password/route');
  for (const email of ['known@example.invalid', 'unknown@example.invalid']) {
    const response = await POST(new Request('http://localhost/api/auth/forgot-password', { method: 'POST',
      body: JSON.stringify({ email }) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
  }
  expect(account.findUnique).not.toHaveBeenCalled();
  expect(account.update).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('sends reset and welcome links only to the explicitly configured origin', async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  vi.stubEnv('NEXTAUTH_URL', 'https://preview.example.invalid/path');
  vi.stubEnv('VERCEL_ENV', 'preview');
  vi.stubEnv('VERCEL_URL', 'preview.example.invalid');
  account.findUnique.mockResolvedValue({ id: 'fixture-user' });
  account.update.mockResolvedValue({});
  send.mockResolvedValue({ data: { id: 'fixture' }, error: null });
  const { POST } = await import('@/app/api/auth/forgot-password/route');
  const response = await POST(new Request('http://localhost/api/auth/forgot-password', { method: 'POST',
    body: JSON.stringify({ email: 'known@example.invalid' }) }));
  expect(response.status).toBe(200);
  expect(account.update).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].html).toMatch(/https:\/\/preview\.example\.invalid\/reset-password\?token=[a-f0-9]{64}/);
  const { sendWelcomeEmail } = await import('@/lib/email');
  expect(await sendWelcomeEmail({ to: 'test@example.invalid', name: 'Test' })).toBe(true);
  expect(send.mock.calls[1][0].html).toContain('https://preview.example.invalid/login');
});

it('returns false for provider-reported errors without sending live email', async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  send.mockResolvedValue({ data: null, error: { message: 'Rejected' } });
  const { sendWelcomeEmail, sendPasswordResetEmail } = await import('@/lib/email');
  expect(await sendWelcomeEmail({ to: 'test@example.invalid', name: 'Test' })).toBe(false);
  expect(await sendPasswordResetEmail({ to: 'test@example.invalid', resetUrl: 'http://localhost/reset' })).toBe(false);
  expect(send).toHaveBeenCalledTimes(2);
});

it('escapes welcome names and reset URLs without losing accents', async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  send.mockResolvedValue({ data: { id: 'fixture' }, error: null });
  const { sendWelcomeEmail, sendPasswordResetEmail } = await import('@/lib/email');
  await sendWelcomeEmail({ to: 'test@example.invalid', name: 'Émilie <img src=x> & "friends"' });
  const html = send.mock.calls[0][0].html as string;
  expect(html).toContain('Émilie &lt;img src=x&gt; &amp; &quot;friends&quot;');
  expect(html).not.toContain('<img src=x>');
  await sendPasswordResetEmail({ to: 'test@example.invalid', resetUrl: 'http://localhost/reset?token=fixture&source="test"' });
  expect(send.mock.calls[1][0].html).toContain('token=fixture&amp;source=&quot;test&quot;');
});

it('minimizes logs when a provider exception includes personal data or tokens', async () => {
  vi.stubEnv('RESEND_API_KEY', 'test-only');
  const { sendWelcomeEmail, sendPasswordResetEmail, sendContactEmail } = await import('@/lib/email');
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const info = vi.spyOn(console, 'info').mockImplementation(() => {});
  send.mockRejectedValue(new Error('private@example.invalid secret-reset-token'));
  expect(await sendWelcomeEmail({ to: 'private@example.invalid', name: 'Private name' })).toBe(false);
  expect(await sendPasswordResetEmail({ to: 'private@example.invalid', resetUrl: 'http://localhost/reset?token=secret-reset-token' })).toBe(false);
  expect(await sendContactEmail({ name: 'Private name', email: 'private@example.invalid', topic: 'general', message: 'Private message' })).toBe(false);
  // Format each call the way Node would print it: JSON.stringify drops
  // Error.message, which console.error does render.
  const output = [warn, error, log, info].flatMap(spy => spy.mock.calls.map(args => format(...args))).join('\n');
  expect(output).not.toContain('private@example.invalid');
  expect(output).not.toContain('secret-reset-token');
  expect(output).not.toContain('Private name');
});
