import { NextRequest } from 'next/server';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { proxy } from '@/proxy';

vi.mock('@/auth', () => ({ auth: (handler: unknown) => handler }));
const secret = 'synthetic-production-credential-for-tests';
const base = '/api/production/v1/jobs/job-one/items/item-one';
const runProxy = proxy as unknown as (req: NextRequest) => Promise<Response | undefined>;
function req(path: string, headers: Record<string, string> = {}, method = 'POST') {
  return new NextRequest(`http://localhost${path}`, { method, headers: { authorization: `Bearer ${secret}`, ...headers } });
}
beforeEach(() => { vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', secret); vi.stubEnv('CRON_SECRET', 'synthetic-cron-credential-for-tests'); });
afterEach(() => vi.unstubAllEnvs());
it.each(['reservation', 'claims/claim-one/lease', 'claims/claim-one/execution'])('admits only exact stateless production POST %s', async suffix => {
  expect(await runProxy(req(`${base}/${suffix}`))).toBeUndefined();
});
it.each(['/api/orders', '/api/ai/drain', '/api/production/v1/jobs', `${base}/claims/claim-one`, `${base}/reservation/extra`,
  '/api/admin/marketplace/production/jobs/job-one/items/item-one/reservation', '/api/production/v2/jobs/job-one/items/item-one/reservation'])('never bypasses no-origin CSRF for production bearer at %s', async path => {
  expect((await runProxy(req(path)))?.status).toBe(403);
});
it.each([
  { origin: 'http://foreign.invalid' }, { referer: 'malformed' }, { 'sec-fetch-site': 'cross-site', origin: 'http://localhost' },
  { 'sec-fetch-site': 'same-site' }, { authorization: '' }, { authorization: 'Bearer synthetic-wrong-credential-for-tests' },
] as Record<string, string>[])('rejects provenance/credential %j on origin-less admission', async headers => {
  expect((await runProxy(req(`${base}/reservation`, headers)))?.status).toBe(403);
});
it('rotation/disabled configuration rejects old stateless bearer', async () => {
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', 'synthetic-replacement-production-secret');
  expect((await runProxy(req(`${base}/reservation`)))?.status).toBe(403);
  vi.stubEnv('MARKETPLACE_PRODUCTION_SECRET', '');
  expect((await runProxy(req(`${base}/reservation`)))?.status).toBe(403);
});
it('preserves same-origin API handling, signed webhook and existing cron admission', async () => {
  expect(await runProxy(req('/api/orders', { origin: 'http://localhost', authorization: '' }))).toBeUndefined();
  expect(await runProxy(req('/api/stripe/webhook', { authorization: '' }))).toBeUndefined();
  expect(await runProxy(req('/api/ai/drain', { authorization: 'Bearer synthetic-cron-credential-for-tests' }))).toBeUndefined();
  // The existing proxy admits cron callers; production handlers independently
  // reject that credential (covered by the production route tests).
  expect(await runProxy(req(`${base}/reservation`, { authorization: 'Bearer synthetic-cron-credential-for-tests' }))).toBeUndefined();
});
