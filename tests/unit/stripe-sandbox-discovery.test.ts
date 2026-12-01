import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Stripe from 'stripe';
import { assertSandboxReadRequest, createSandboxReadHttpClient, observeSandboxCheckout,
  parseSandboxDiscoveryArguments, runSandboxDiscoveryCli, sandboxDiscoveryConfiguration,
  sandboxReadLimits } from '../../scripts/stripe-sandbox-discovery.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

const runId = '10000000-0000-4000-8000-000000000001', account = 'acct_synthetic01';
const key = 'rk_test_OfflineSyntheticKey0000';
const env = { STRIPE_DISCOVERY_RESTRICTED_TEST_KEY: key, STRIPE_DISCOVERY_ACCOUNT_ID: account,
  STRIPE_DISCOVERY_APPROVAL_REFERENCE: 'Offline synthetic owner confirmation', STRIPE_DISCOVERY_READ_ONLY_CONFIRMED: 'true' };
const noAuthority = { discoveryVerified: false, absenceProven: false, closureProven: false,
  resumptionAuthorized: false, databaseAccess: false, gatesChanged: false };
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
function session(id = 'cs_synthetic_known') {
  return { object: 'checkout.session', id, livemode: false, payment_intent: null as string | null, mode: 'payment',
    status: 'expired', payment_status: 'unpaid', amount_total: 2740, currency: 'gbp',
    metadata: { origin: 'MARKETPLACE', orderId: 'synthetic-order', attemptId: 'synthetic-attempt', personal: 'private-sentinel' },
    client_reference_id: 'synthetic-order', after_expiration: { recovery: { enabled: false } },
    url: 'https://checkout.invalid/private-sentinel', customer_details: { email: 'private-sentinel@example.invalid' } };
}
function response(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function fixture() {
  const one = session(), two = session('cs_synthetic_second');
  two.metadata.attemptId = 'second-attempt';
  const pages = [{ object: 'list', has_more: true, data: [one], url: '/v1/checkout/sessions' },
    { object: 'list', has_more: false, data: [two], url: '/v1/checkout/sessions' }];
  let page = 0;
  const fetchRead = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('https://api.stripe.com'); expect(init?.method).toBe('GET');
    expect(init?.redirect).toBe('error'); expect(init?.body).toBeUndefined();
    expect(init?.headers).toEqual({ Authorization: `Bearer ${key}`, 'Stripe-Version': Stripe.API_VERSION, Accept: 'application/json' });
    if (url.pathname === '/v1/account') return response({ object: 'account', id: account, email: 'private-sentinel@example.invalid' });
    if (url.pathname === '/v1/checkout/sessions') return response(pages[page++]);
    if (url.pathname === `/v1/checkout/sessions/${one.id}`) return response(one);
    if (url.pathname === `/v1/checkout/sessions/${two.id}`) return response(two);
    if (url.pathname === '/v1/payment_intents/pi_synthetic') return response({ object: 'payment_intent', id: 'pi_synthetic',
      livemode: false, amount: 2740, amount_received: 2740, currency: 'gbp', status: 'succeeded', receipt_email: 'private-sentinel@example.invalid' });
    throw new Error('Unexpected read');
  });
  return { one, two, pages, fetchRead };
}

it('uses the installed SDK with only unfiltered GET reads and minimized non-authorizing observations', async () => {
  const f = fixture(); f.one.payment_intent = 'pi_synthetic';
  f.one.status = 'complete'; f.one.payment_status = 'paid';
  const result = await observeSandboxCheckout(runId, account, env, f.fetchRead);
  expect(result).toMatchObject({ ...noAuthority, status: 'TEST_READS_OBSERVED', evidence: 'TEST_ACCOUNT_OBSERVATIONS_ONLY',
    listingCoverage: 'TERMINAL_PAGE_OBSERVED', pages: 2, requests: 7, observations: [
      { session: { id: f.one.id, status: 'complete', paymentStatus: 'paid' }, intent: { id: 'pi_synthetic', status: 'succeeded' }, reviewRequired: true },
      { session: { id: f.two.id }, intent: null, reviewRequired: true },
    ] });
  const paths = f.fetchRead.mock.calls.map(([input]) => new URL(String(input)).pathname + new URL(String(input)).search);
  expect(paths).toEqual(['/v1/account', '/v1/checkout/sessions?limit=100',
    '/v1/checkout/sessions?limit=100&starting_after=cs_synthetic_known',
    '/v1/checkout/sessions/cs_synthetic_known', '/v1/payment_intents/pi_synthetic',
    '/v1/checkout/sessions/cs_synthetic_second', '/v1/account']);
  expect(JSON.stringify(result)).not.toMatch(/private-sentinel|receipt_email|checkout\.invalid|rk_test_|customer_details/);
  expect(result).toHaveProperty('observationsDigest', expect.stringMatching(/^[a-f0-9]{64}$/));
});

it.each(['', 'sk_test_OfflineSyntheticKey0000', 'sk_live_NeverUsed0000000', 'rk_live_NeverUsed0000000', 'rk_test_short', ` ${key}`])
('refuses unsafe key %s before any transport', async invalid => {
  const f = fixture();
  await expect(observeSandboxCheckout(runId, account, { ...env, STRIPE_DISCOVERY_RESTRICTED_TEST_KEY: invalid }, f.fetchRead)).rejects.toThrow('RESTRICTED_TEST_KEY_REQUIRED');
  expect(f.fetchRead).not.toHaveBeenCalled();
});
it.each([
  { STRIPE_DISCOVERY_ACCOUNT_ID: 'acct_other0001' }, { STRIPE_DISCOVERY_ACCOUNT_ID: '' },
  { STRIPE_DISCOVERY_APPROVAL_REFERENCE: '' }, { STRIPE_DISCOVERY_APPROVAL_REFERENCE: ' padded ' },
  { STRIPE_DISCOVERY_READ_ONLY_CONFIRMED: '' },
])('refuses unconfirmed target or owner scope %# before transport', async patch => {
  const f = fixture();
  await expect(observeSandboxCheckout(runId, account, { ...env, ...patch }, f.fetchRead)).rejects.toThrow();
  expect(f.fetchRead).not.toHaveBeenCalled();
});
it('does not fall back to application or acceptance credentials', () => {
  expect(() => sandboxDiscoveryConfiguration({ STRIPE_SECRET_KEY: key, STRIPE_ACCEPTANCE_SECRET_KEY: key,
    MARKETPLACE_STRIPE_ACCOUNT_ID: account }, account)).toThrow('RESTRICTED_TEST_KEY_REQUIRED');
});
it.each([
  ['--execute'], ['--execute', '--confirm-test-account-reads'], ['--live'],
  ['--execute', '--confirm-test-account-reads', '--account', account, '--run-id', runId, '--host', 'other'],
  ['--execute', '--confirm-test-account-reads', '--account', account, '--run-id', '../escape'],
])('refuses unsafe invocation %j', (...args) => expect(() => parseSandboxDiscoveryArguments(args)).toThrow());
it('requires explicit exact account/run flags', () => {
  expect(parseSandboxDiscoveryArguments(['--execute', '--confirm-test-account-reads', '--account', account, '--run-id', runId]))
    .toEqual({ execute: true, accountId: account, runId });
});
it('stops after a wrong authenticated account without listing', async () => {
  const f = fixture(); f.fetchRead.mockResolvedValue(response({ object: 'account', id: 'acct_wrong0001' }));
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'PROVIDER_ACCOUNT_MISMATCH', observations: [] });
  expect(f.fetchRead).toHaveBeenCalledTimes(1);
});

it.each(['live', 'duplicate', 'oversized', 'empty-continuation', 'bad-list', 'missing-mode', 'expanded-intent'])
('rejects incomplete or unsafe list %s without publishing partial observations', async fault => {
  const f = fixture();
  if (fault === 'live') f.two.livemode = true;
  if (fault === 'duplicate') f.two.id = f.one.id;
  if (fault === 'oversized') f.pages[1].data = Array.from({ length: 101 }, () => f.two);
  if (fault === 'empty-continuation') f.pages[1].data = [];
  if (fault === 'bad-list') f.pages[1].url = '/v1/other';
  if (fault === 'missing-mode') Object.assign(f.two, { livemode: undefined });
  if (fault === 'expanded-intent') Object.assign(f.two, { payment_intent: { id: 'pi_synthetic', livemode: false } });
  const result = await observeSandboxCheckout(runId, account, env, f.fetchRead);
  expect(result).toMatchObject({ ...noAuthority, status: 'UNCONFIRMED', listingCoverage: 'INCOMPLETE', observations: [] });
  expect(result).not.toHaveProperty('observationsDigest');
  expect(f.fetchRead).toHaveBeenCalledTimes(3);
});
it('does not certify an empty account listing as absence', async () => {
  const f = fixture(); f.pages[0] = { object: 'list', has_more: false, data: [], url: '/v1/checkout/sessions' };
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'TEST_READS_OBSERVED', listingCoverage: 'EMPTY_NOT_ABSENCE_PROOF', observations: [], requests: 3 });
});
it('stops at a hundred nonterminal pages without changing list filters or retrying', async () => {
  const f = fixture();
  f.pages.splice(0, 2, ...Array.from({ length: 100 }, (_, index) => ({ object: 'list', has_more: true,
    data: [session(`cs_page_${index}`)], url: '/v1/checkout/sessions' })));
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'READ_PAGE_LIMIT_EXCEEDED', observations: [], requests: 101 });
});
it('refuses a changed retrieval after listing', async () => {
  const f = fixture(), original = f.fetchRead.getMockImplementation()!;
  f.fetchRead.mockImplementation((input, init) => String(input).endsWith(`/sessions/${f.one.id}`)
    ? Promise.resolve(response({ ...f.one, status: 'complete', payment_status: 'paid' })) : original(input, init));
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'SESSION_CHANGED_DURING_READ', observations: [], requests: 4 });
});
it.each(['live', 'identity', 'malformed'])('rejects %s PaymentIntent', async fault => {
  const f = fixture(), original = f.fetchRead.getMockImplementation()!; f.one.payment_intent = 'pi_synthetic';
  f.fetchRead.mockImplementation((input, init) => String(input).endsWith('/payment_intents/pi_synthetic') ? Promise.resolve(response({
    object: 'payment_intent', id: fault === 'identity' ? 'pi_other' : 'pi_synthetic', livemode: fault === 'live',
    amount: fault === 'malformed' ? '2740' : 2740, amount_received: 0, currency: 'gbp', status: 'processing' })) : original(input, init));
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'INVALID_TEST_PAYMENT_INTENT', observations: [] });
});
it('quarantines a PaymentIntent shared by multiple sessions', async () => {
  const f = fixture(); f.one.payment_intent = f.two.payment_intent = 'pi_synthetic';
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'SHARED_PAYMENT_INTENT_REQUIRES_REVIEW', observations: [] });
});
it.each([302, 401, 403, 429, 500])('redacts HTTP %s failures without retry or redirect', async status => {
  const f = fixture(); f.fetchRead.mockResolvedValue(response({ error: { message: `private-sentinel ${key}` } }, status, { location: 'https://evil.invalid' }));
  const result = await observeSandboxCheckout(runId, account, env, f.fetchRead);
  expect(result).toMatchObject({ ...noAuthority, status: 'UNCONFIRMED', errorCode: 'PROVIDER_READ_UNCONFIRMED', observations: [] });
  expect(f.fetchRead).toHaveBeenCalledTimes(1); expect(JSON.stringify(result)).not.toMatch(/private-sentinel|rk_test_|evil\.invalid/);
});
it('discards private SDK/transport errors', async () => {
  const f = fixture(); f.fetchRead.mockRejectedValue(new Error(`private-sentinel ${key}`));
  const result = await observeSandboxCheckout(runId, account, env, f.fetchRead);
  expect(result).toMatchObject({ status: 'UNCONFIRMED', observations: [] });
  expect(JSON.stringify(result)).not.toMatch(/private-sentinel|rk_test_/); expect(f.fetchRead).toHaveBeenCalledTimes(1);
});
it('has a monotonic run deadline across individually bounded reads and ignores late replies', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const f = fixture(), original = f.fetchRead.getMockImplementation()!;
  f.one.payment_intent = 'pi_synthetic';
  f.fetchRead.mockImplementation((input, init) => new Promise<Response>(done => {
    setTimeout(() => { void original(input, init).then(done); }, 4999);
  }));
  const pending = observeSandboxCheckout(runId, account, env, f.fetchRead);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(await pending).toMatchObject({ ...noAuthority, status: 'UNCONFIRMED', errorCode: 'READ_BUDGET_EXCEEDED', observations: [] });
  expect(f.fetchRead).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(5000);
  expect(f.fetchRead).toHaveBeenCalledTimes(7);
});
it.each(['headers', 'body'])('bounds stalled %s even when a transport ignores its abort signal', async stage => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  const f = fixture(); let complete!: (value: Response) => void;
  const cancel = vi.fn();
  f.fetchRead.mockImplementation(() => stage === 'headers' ? new Promise<Response>(done => { complete = done; }) :
    Promise.resolve(new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode('{')); }, cancel,
    }), { headers: { 'content-type': 'application/json' } })));
  const pending = observeSandboxCheckout(runId, account, env, f.fetchRead);
  await vi.advanceTimersByTimeAsync(sandboxReadLimits.requestMs);
  expect(await pending).toMatchObject({ ...noAuthority, status: 'UNCONFIRMED', observations: [], requests: 1 });
  if (stage === 'headers') complete(new Response(new ReadableStream({ cancel }), { headers: { 'content-type': 'application/json' } }));
  await vi.advanceTimersByTimeAsync(1);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(f.fetchRead).toHaveBeenCalledTimes(1);
});
it('discards all observations if the final account recheck fails', async () => {
  const f = fixture(), original = f.fetchRead.getMockImplementation()!;
  let reads = 0;
  f.fetchRead.mockImplementation((input, init) => String(input).endsWith('/v1/account') && ++reads === 2 ?
    Promise.resolve(response({ object: 'account', id: 'acct_changed01' })) : original(input, init));
  expect(await observeSandboxCheckout(runId, account, env, f.fetchRead)).toMatchObject({ ...noAuthority,
    status: 'UNCONFIRMED', errorCode: 'PROVIDER_ACCOUNT_MISMATCH', observations: [], requests: 6 });
});

describe('read-only HTTP boundary', () => {
  const valid = (): Parameters<typeof assertSandboxReadRequest> => ['api.stripe.com', '443', '/v1/account', 'GET', { Authorization: `Bearer ${key}` }, '', 'https', key];
  it('accepts only exact numeric or string TLS port 443', () => {
    const args = valid(); args[1] = 443;
    expect(assertSandboxReadRequest(...args).origin).toBe('https://api.stripe.com');
    for (const port of ['0443', ' 443', '443 ', 444, 0]) {
      args[1] = port;
      expect(() => assertSandboxReadRequest(...args)).toThrow('READ_TRANSPORT_SCOPE_REFUSED');
    }
  });
  it.each(['method', 'host', 'port', 'protocol', 'path', 'body', 'account', 'context', 'key', 'filters', 'duplicate-query', 'escape',
    'telemetry', 'cookie', 'idempotency', 'expansion', 'time-filter', 'status-filter', 'search', 'fragment'])
  ('refuses unsafe %s before invoking transport', async fault => {
    const args = valid();
    if (fault === 'method') args[3] = 'POST';
    if (fault === 'host') args[0] = 'api.stripe.com.evil.invalid';
    if (fault === 'port') args[1] = '444';
    if (fault === 'protocol') args[6] = 'http';
    if (fault === 'path') args[2] = '/v1/refunds';
    if (fault === 'body') args[5] = 'amount=100';
    if (fault === 'account') args[4]['Stripe-Account'] = account;
    if (fault === 'context') args[4]['Stripe-Context'] = account;
    if (fault === 'key') args[4].Authorization = 'Bearer sk_live_never_used';
    if (fault === 'filters') args[2] = '/v1/checkout/sessions?limit=100&status=open';
    if (fault === 'duplicate-query') args[2] = '/v1/checkout/sessions?limit=100&limit=100';
    if (fault === 'escape') args[2] = '/v1/checkout/sessions/%2e%2e';
    if (fault === 'telemetry') args[4]['Stripe-Client-Telemetry'] = '{}';
    if (fault === 'cookie') args[4].Cookie = 'private-sentinel';
    if (fault === 'idempotency') args[4]['Idempotency-Key'] = 'private-sentinel';
    if (fault === 'expansion') args[2] = '/v1/checkout/sessions/cs_synthetic?expand[]=payment_intent';
    if (fault === 'time-filter') args[2] = '/v1/checkout/sessions?limit=100&created[gte]=1';
    if (fault === 'status-filter') args[2] = '/v1/checkout/sessions?limit=100&status=expired';
    if (fault === 'search') args[2] = '/v1/payment_intents/search?query=status:succeeded';
    if (fault === 'fragment') args[2] = '/v1/account#other';
    expect(() => assertSandboxReadRequest(...args)).toThrow();
    const fetchRead = vi.fn<typeof fetch>();
    const http = createSandboxReadHttpClient(key, new AbortController().signal, performance.now() + 30000, { requests: 0, bytes: 0 }, fetchRead);
    await expect(http.makeRequest(...args.slice(0, 7) as [string, string, string, string, Record<string, string>, string, string], 5000)).rejects.toThrow();
    expect(fetchRead).not.toHaveBeenCalled();
  });
  it.each(['create', 'expire', 'refund', 'confirm-payment', 'delete-account', 'account-switch', 'filtered-list'])
  ('refuses installed SDK %s operations before any fetch', async operation => {
    const fetchRead = vi.fn<typeof fetch>();
    const httpClient = createSandboxReadHttpClient(key, new AbortController().signal, performance.now() + 30000, { requests: 0, bytes: 0 }, fetchRead);
    const client = new Stripe(key, { port: 443, httpClient, maxNetworkRetries: 0, telemetry: false });
    const requests: Record<string, () => Promise<unknown>> = {
      create: () => client.checkout.sessions.create({ mode: 'payment' }),
      expire: () => client.checkout.sessions.expire('cs_synthetic'),
      refund: () => client.refunds.create({ payment_intent: 'pi_synthetic' }),
      'confirm-payment': () => client.paymentIntents.confirm('pi_synthetic'),
      'delete-account': () => client.accounts.del('acct_synthetic01'),
      'account-switch': () => client.accounts.retrieve(null, {}, { stripeAccount: 'acct_other0001' }),
      'filtered-list': () => client.checkout.sessions.list({ limit: 100, status: 'open' }),
    };
    await expect(requests[operation]()).rejects.toThrow();
    expect(fetchRead).not.toHaveBeenCalled();
  });
  it.each(['declared', 'streamed', 'aggregate', 'request-limit', 'aborted'])('enforces %s resource bounds', async bound => {
    const stats = { requests: bound === 'request-limit' ? 500 : 0, bytes: bound === 'aggregate' ? sandboxReadLimits.totalBytes : 0 };
    const controller = new AbortController(); if (bound === 'aborted') controller.abort();
    const fetchRead = vi.fn<typeof fetch>(async () => bound === 'declared' ? response({}, 200, { 'content-length': String(sandboxReadLimits.responseBytes + 1) })
      : new Response(bound === 'streamed' ? 'x'.repeat(sandboxReadLimits.responseBytes + 1) : '{}', { headers: { 'content-type': 'application/json' } }));
    const http = createSandboxReadHttpClient(key, controller.signal, performance.now() + 30000, stats, fetchRead);
    await expect(http.makeRequest('api.stripe.com', '443', '/v1/account', 'GET', { Authorization: `Bearer ${key}` }, '', 'https', 5000)).rejects.toThrow();
    expect(fetchRead).toHaveBeenCalledTimes(['request-limit', 'aborted'].includes(bound) ? 0 : 1);
  });
});

it.each(['application/json-evil', 'text/html', ''])('rejects invalid response content type %s without raw diagnostics', async type => {
  const f = fixture();
  f.fetchRead.mockResolvedValue(response({ private: 'private-sentinel' }, 200, { 'content-type': type }));
  const result = await observeSandboxCheckout(runId, account, env, f.fetchRead);
  expect(result).toMatchObject({ ...noAuthority, status: 'UNCONFIRMED', observations: [], requests: 1 });
  expect(JSON.stringify(result)).not.toContain('private-sentinel');
});
it('preflight ignores inherited live credentials and database configuration', async () => {
  expect(await runSandboxDiscoveryCli([], { STRIPE_SECRET_KEY: 'sk_live_never_used', DATABASE_URL: 'postgresql://remote.invalid/production' }))
    .toMatchObject({ ...noAuthority, status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0 });
});
it.each(['preflight', 'invalid', 'wrong-key'])('real CLI %s makes no provider calls and leaks no secrets', mode => {
  const args = mode === 'preflight' ? ['--preflight'] : mode === 'invalid' ? ['--execute', '--key', 'private-sentinel'] :
    ['--execute', '--confirm-test-account-reads', '--account', account, '--run-id', runId];
  const child = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/stripe-sandbox-discovery.mts', ...args], {
    env: { ...offlineTestEnvironment(), NODE_OPTIONS: '', ...env, STRIPE_DISCOVERY_RESTRICTED_TEST_KEY: 'sk_live_private-sentinel',
      STRIPE_SECRET_KEY: 'sk_live_private-sentinel', DATABASE_URL: 'postgresql://remote.invalid/production' }, encoding: 'utf8', timeout: 15000,
  });
  expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(mode === 'preflight' ? 0 : 1);
  const output = mode === 'preflight' ? child.stdout : child.stderr;
  expect(JSON.parse(output)).toMatchObject({ ...noAuthority, status: mode === 'preflight' ? 'OFFLINE_PREFLIGHT_ONLY' : 'NOT_EXECUTED' });
  expect(child.stdout + child.stderr).not.toMatch(/private-sentinel|sk_live_|postgresql|remote\.invalid/);
}, 20000);
