import { afterEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, open, readFile, symlink, writeFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { assertUnpaidTransport, executeUnpaidRehearsal, parseUnpaidArguments, prepareUnpaidIntent, runUnpaidCli, sameUnpaidFileIdentity, startUnpaidDeadline, unpaidConfiguration,
  unpaidJournalSchema, unpaidLimits, unpaidRequest, validateUnpaidSession, validateUnpaidWire, withUnpaidJournal,
  type UnpaidJournal, type UnpaidOptions, type UnpaidStore } from '../../scripts/stripe-sandbox-unpaid-rehearsal.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

const runId = '10000000-0000-4000-8000-000000000001', accountId = 'acct_synthetic01';
const env = { STRIPE_UNPAID_ACCOUNT_ID: accountId, STRIPE_UNPAID_RESTRICTED_TEST_KEY: 'rk_test_OfflineSyntheticKey0000',
  STRIPE_UNPAID_APPROVAL_REFERENCE: 'Synthetic private custody and isolated sandbox approval', STRIPE_UNPAID_ISOLATION_CONFIRMED: 'true' };
const options = (mode: 'prepare' | 'execute' | 'recover'): Exclude<UnpaidOptions, { mode: 'preflight' }> => ({ mode, runId, accountId });
const epoch = new Date('2026-11-24T12:00:00.000Z');
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });
async function fixture() {
  let retained: UnpaidJournal | null = null, monotonic = 0, wall = epoch.getTime(), expired = false;
  const save = vi.fn(async (journal: UnpaidJournal) => { retained = structuredClone(journal); });
  const load = vi.fn(async () => structuredClone(retained));
  const store: UnpaidStore = { load, save };
  const clock = { wall: () => new Date(wall), monotonic: () => monotonic };
  await prepareUnpaidIntent(options('prepare'), env, store, clock.wall);
  const request = JSON.parse(retained!.requestBody);
  const session = (status = expired ? 'expired' : 'open'): Record<string, unknown> => ({
    object: 'checkout.session', id: 'cs_test_synthetic01', livemode: false, mode: 'payment', status, payment_status: 'unpaid',
    currency: 'gbp', amount_total: 1039, amount_subtotal: 1039, expires_at: request.expires_at,
    metadata: request.metadata, client_reference_id: request.client_reference_id, automatic_tax: { enabled: false },
    adaptive_pricing: { enabled: false }, billing_address_collection: 'required', allow_promotion_codes: false,
    payment_method_types: ['card'], total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 },
    success_url: request.success_url, cancel_url: request.cancel_url, payment_intent: null, recovered_from: null,
    after_expiration: null, customer: null, customer_email: null, customer_details: null,
    url: status === 'open' ? 'https://checkout.stripe.com/c/pay/cs_test_synthetic01' : null,
  });
  const response = (value: unknown) => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  const send = vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    if (init?.method === 'POST') {
      expect(retained!.status).toBe('RUNNING');
      expect(retained!.wireBody).not.toBeNull();
      if (url.pathname.endsWith('/expire')) { expect(retained!.expiryDispatches).toBe(1); expired = true; }
      else expect(retained!.createDispatches).toBeGreaterThan(0);
      return response(session());
    }
    if (url.pathname === '/v1/account') return response({ id: accountId });
    if (url.pathname === '/v1/webhook_endpoints') return response({ object: 'list', data: [], has_more: false });
    if (url.pathname === '/v2/core/event_destinations') return response({ data: [], next_page_url: null });
    return response(session());
  });
  const run = (mode: 'execute' | 'recover' = 'execute') => executeUnpaidRehearsal(options(mode), env, store, send, clock);
  return { store, save, load, clock, send, run, session, response, request, retained: () => retained!,
    seed: (patch: Partial<UnpaidJournal>) => { retained = { ...retained!, ...patch }; },
    tick: (ms: number) => { monotonic += ms; wall += ms; }, expire: () => { expired = true; } };
}

it('preflight never captures credentials, accesses custody, or constructs a provider', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('Credential capture forbidden'); } });
  expect(await runUnpaidCli([], forbidden)).toMatchObject({ status: 'NOT_EXECUTED', evidence: 'OFFLINE_PREFLIGHT_ONLY',
    providerCalls: 0, amountPence: 1039, currency: 'GBP', closureProven: false });
});
it.each([[], ['--preflight']])('allows offline invocation %j', (...args) => expect(parseUnpaidArguments(args)).toEqual({ mode: 'preflight' }));
it.each([
  ['--execute'], ['--prepare-intent'], ['--recover-read-only'], ['--preflight', 'secret'],
  ['--execute', '--confirm-one-unpaid-test-checkout', '--account', accountId, '--run-id', '../escape'],
  ['--prepare-intent', '--account', accountId, '--run-id', runId, '--output', 'private'],
  ['--execute', '--confirm-one-unpaid-test-checkout', '--account', accountId, '--run-id', runId, '--amount', '2000'],
])('refuses incomplete or expansive arguments %j', (...args) => expect(() => parseUnpaidArguments(args)).toThrow());
it.each(['prepare', 'recover', 'execute'] as const)('parses only the fixed %s mode', mode => {
  const prefix = mode === 'execute' ? ['--execute', '--confirm-one-unpaid-test-checkout'] :
    [mode === 'prepare' ? '--prepare-intent' : '--recover-read-only'];
  expect(parseUnpaidArguments([...prefix, '--account', accountId, '--run-id', runId])).toEqual(options(mode));
});
it.each(['', 'sk_test_OfflineSyntheticKey0000', 'rk_live_OfflineSyntheticKey0000', 'rk_test_short', ' rk_test_OfflineSyntheticKey0000'])
  ('rejects nonrestricted or malformed keys %s', key => {
    expect(() => unpaidConfiguration({ ...env, STRIPE_UNPAID_RESTRICTED_TEST_KEY: key }, options('execute'))).toThrow('RESTRICTED_TEST_KEY_REQUIRED');
  });
it.each([{ STRIPE_UNPAID_ACCOUNT_ID: 'acct_foreign0001' }, { STRIPE_UNPAID_APPROVAL_REFERENCE: ' padded approval ' },
  { STRIPE_UNPAID_ISOLATION_CONFIRMED: 'false' }, { STRIPE_UNPAID_APPROVAL_REFERENCE: '' }])('requires account and owner bindings %j', patch => {
  expect(() => unpaidConfiguration({ ...env, ...patch }, options('execute'))).toThrow();
});
it('preparation does not read the key and never overwrites a grant', async () => {
  const f = await fixture();
  const prepareEnv = { ...env, get STRIPE_UNPAID_RESTRICTED_TEST_KEY(): string { throw new Error('Key capture forbidden'); } };
  expect(unpaidConfiguration(prepareEnv, options('prepare')).key).toBe('');
  await expect(prepareUnpaidIntent(options('prepare'), prepareEnv, f.store)).rejects.toThrow('EXISTING_GRANT');
  expect(f.send).not.toHaveBeenCalled();
});
it('freezes synthetic GBP, references, recovery, expiry, and noncommercial line data', async () => {
  vi.stubEnv('NEXTAUTH_URL', 'https://production.invalid');
  const frozen = await unpaidRequest(runId, epoch.toISOString());
  expect(frozen.request).toMatchObject({ mode: 'payment', allowed_payment_method_types: ['card'],
    after_expiration: { recovery: { enabled: false } }, automatic_tax: { enabled: false }, adaptive_pricing: { enabled: false },
    expires_at: Math.floor(epoch.getTime() / 1000) + 3600, metadata: { origin: 'SANDBOX_UNPAID_REHEARSAL' },
    payment_intent_data: { metadata: { origin: 'SANDBOX_UNPAID_REHEARSAL' } },
    line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: 1039 } }] });
  expect(frozen.body).not.toMatch(/production.invalid|customer_email|MARKETPLACE/);
  expect(JSON.parse(frozen.body)).toHaveProperty('allowed_payment_method_types', ['card']);
  expect(JSON.parse(frozen.body)).not.toHaveProperty('payment_method_types');
});
it('exercises installed SDK serialization and exactly sixteen synthetic requests without authority', async () => {
  const f = await fixture(), result = await f.run();
  expect(result).toMatchObject({ status: 'UNPAID_SESSION_CONTRACT_OBSERVED', evidence: 'SYNTHETIC_ONLY', providerCalls: 0,
    syntheticRequests: 16, dispatches: { create: 2, expire: 1 }, observations: { creationAcknowledged: true,
      replayAcknowledged: true, expiryAcknowledged: true, terminalObserved: true }, closureProven: false,
    absenceProven: false, gatesChanged: false, paymentAcceptanceVerified: false });
  const posts = f.send.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(posts).toHaveLength(3);
  expect(posts[0][1]?.body).toBe(posts[1][1]?.body);
  for (const [, init] of posts.slice(0, 2)) {
    const fields = new URLSearchParams(String(init?.body));
    expect(fields.getAll('allowed_payment_method_types[0]')).toEqual(['card']);
    expect([...fields.keys()].filter(name => name.startsWith('allowed_payment_method_types[')))
      .toEqual(['allowed_payment_method_types[0]']);
    expect([...fields.keys()].some(name => name === 'payment_method_types' || name.startsWith('payment_method_types['))).toBe(false);
  }
  expect(new Headers(posts[0][1]?.headers).get('idempotency-key')).toBe(f.retained().idempotencyKey);
  expect(new Headers(posts[2][1]?.headers).get('idempotency-key')).toBe(f.retained().expiryKey);
  expect(posts[2][1]?.body).toBe('');
  for (const [input, init] of f.send.mock.calls) {
    expect(String(input)).toMatch(/^https:\/\/api\.stripe\.com\/(v1|v2)\//);
    expect(init?.redirect).toBe('error');
    expect(new Headers(init?.headers).get('stripe-account')).toBeNull();
    expect(new Headers(init?.headers).get('stripe-client-telemetry')).toBeNull();
  }
  expect(JSON.stringify(f.retained())).not.toMatch(/rk_test_|checkout.stripe.com|Synthetic private custody/);
});
it.each([null, { recovery: null }, { recovery: { enabled: false } }])
  ('accepts canonical disabled after_expiration recovery %j', async after_expiration => {
    const f = await fixture();
    expect(() => validateUnpaidSession({ ...f.session(), after_expiration }, f.retained())).not.toThrow();
  });
it.each([
  { payment_intent: 'pi_started' }, { payment_intent: undefined }, { payment_status: 'paid' }, { status: 'complete' },
  { after_expiration: { recovery: { enabled: true } } }, { after_expiration: undefined }, { recovered_from: 'cs_test_foreign' },
  { livemode: true }, { currency: 'eur' }, { amount_total: 1040 }, { amount_subtotal: 1040 },
  { metadata: { origin: 'MARKETPLACE' } }, { customer: 'cus_private' }, { customer_details: { email: 'private' } },
  { total_details: null }, { payment_method_types: ['card', 'klarna'] }, { payment_method_types: [] },
  { payment_method_types: ['klarna'] }, { payment_method_types: null }, { payment_method_types: undefined },
  { allow_promotion_codes: true },
  { expires_at: 1 }, { adaptive_pricing: { enabled: true } }, { success_url: 'https://production.invalid' },
  { url: 'https://checkout.stripe.com.evil.invalid/pay' },
])('refuses unsafe canonical fields %j', async patch => {
  const f = await fixture(); expect(() => validateUnpaidSession({ ...f.session(), ...patch }, f.retained())).toThrow('UNSAFE_OR_CHANGED_SESSION');
});
it.each(['accountId', 'approvalDigest', 'requestBody', 'requestSha256', 'idempotencyKey', 'expiryKey'] as const)
  ('refuses changed retained %s before any provider construction', async field => {
    const f = await fixture(); f.seed({ [field]: 'changed' });
    await expect(f.run()).rejects.toThrow(); expect(f.send).not.toHaveBeenCalled();
  });
it.each([
  { state: 'prepared', mode: 'execute', attempted: false, known: false },
  { state: 'prepared', mode: 'recover', attempted: false, known: false },
  { state: 'unknown creation', mode: 'execute', attempted: true, known: false },
  { state: 'unknown creation', mode: 'recover', attempted: true, known: false },
  { state: 'known session', mode: 'execute', attempted: true, known: true },
  { state: 'known session', mode: 'recover', attempted: true, known: true },
] as const)('refuses a legacy $state body in $mode without migrating the grant', async ({ mode, attempted, known }) => {
  const f = await fixture(), prepared = structuredClone(f.retained());
  await f.run();
  const legacyRequest = Object.fromEntries(Object.entries(JSON.parse(prepared.requestBody)).map(([name, value]) =>
    [name === 'allowed_payment_method_types' ? 'payment_method_types' : name, value]));
  const legacyBody = JSON.stringify(legacyRequest), fields = new URLSearchParams(f.retained().wireBody!);
  fields.delete('allowed_payment_method_types[0]'); fields.set('payment_method_types[0]', 'card');
  const legacyWire = fields.toString();
  expect(() => validateUnpaidWire(legacyWire, legacyBody)).not.toThrow();
  const legacy = unpaidJournalSchema.parse({ ...prepared, requestBody: legacyBody,
    requestSha256: createHash('sha256').update(legacyBody).digest('hex'), wireBody: attempted ? legacyWire : null,
    createDispatches: attempted ? 1 : 0, sessionId: known ? 'cs_test_synthetic01' : null,
    creationAcknowledged: known, status: attempted ? 'UNCONFIRMED' : 'PREPARED',
    errorCode: attempted ? 'PROVIDER_RESPONSE_UNCONFIRMED' : null });
  f.seed(legacy); f.save.mockClear(); f.send.mockClear();
  await expect(f.run(mode)).rejects.toThrow('RETAINED_IDENTITY_MISMATCH');
  expect(f.send).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
  expect(f.retained()).toEqual(legacy);
});
it('missing or corrupt custody cannot initialize execution', async () => {
  const f = await fixture(); f.load.mockResolvedValue(null);
  await expect(f.run()).rejects.toThrow('PREPARED_JOURNAL_REQUIRED'); expect(f.send).not.toHaveBeenCalled();
});
it.each([-1, 300_000])('rejects closed preparation age %i before any calls', async delta => {
  const f = await fixture(); f.tick(delta); await expect(f.run()).rejects.toThrow('CREATION_WINDOW_CLOSED'); expect(f.send).not.toHaveBeenCalled();
});
it('unknown initial creation consumes a durable dispatch and prohibits create recovery', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'POST') throw new Error(`${env.STRIPE_UNPAID_RESTRICTED_TEST_KEY} private failure`);
    return original(input, init);
  });
  const result = await f.run(); expect(result).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 1, expire: 0 }, sessionId: null });
  expect(JSON.stringify(result)).not.toMatch(/rk_test_|private failure/);
  f.send.mockClear(); await expect(f.run()).rejects.toThrow('READ_ONLY_RECOVERY_REQUIRED');
  await expect(f.run('recover')).rejects.toThrow('UNKNOWN_SESSION_MANUAL_REVIEW_REQUIRED'); expect(f.send).not.toHaveBeenCalled();
});
it('a rejected HTTP 400 creation still consumes its reservation and cannot be rerun', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'POST') return new Response(JSON.stringify({ error: { type: 'invalid_request_error',
      param: 'payment_method_types', message: 'private-sentinel provider rejection' } }),
    { status: 400, headers: { 'content-type': 'application/json' } });
    return original(input, init);
  });
  const result = await f.run();
  expect(result).toMatchObject({ status: 'UNCONFIRMED', errorCode: 'PROVIDER_RESPONSE_UNCONFIRMED',
    providerCalls: 0, syntheticRequests: 4, sessionId: null, dispatches: { create: 1, expire: 0 },
    observations: { creationAcknowledged: false, replayAcknowledged: false, expiryAcknowledged: false, terminalObserved: false } });
  const retained = structuredClone(f.retained());
  expect(JSON.stringify(result) + JSON.stringify(retained)).not.toMatch(/private-sentinel|invalid_request_error/);
  f.send.mockClear(); f.save.mockClear();
  await expect(f.run()).rejects.toThrow('READ_ONLY_RECOVERY_REQUIRED');
  await expect(f.run('recover')).rejects.toThrow('UNKNOWN_SESSION_MANUAL_REVIEW_REQUIRED');
  expect(f.send).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
  expect(f.retained()).toEqual(retained);
});
it('failed wire reservation prevents HTTP dispatch and retains uncertainty', async () => {
  const f = await fixture(), original = f.save.getMockImplementation()!;
  f.save.mockImplementation(async journal => { if (journal.createDispatches) throw new Error('disk failure'); await original(journal); });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED' });
  expect(f.send.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});
it('stable pre-replay reads reject an appearing PaymentIntent before another write', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'GET' && String(input).includes('/checkout/sessions/')) return f.response({ ...f.session(), payment_intent: 'pi_started' });
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 1, expire: 0 } });
});
it('changing valid recovery facts between reads blocks replay', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!; let reads = 0;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'GET' && String(input).includes('/checkout/sessions/')) {
      return f.response({ ...f.session(), after_expiration: ++reads === 1 ? null : { recovery: { enabled: false } } });
    }
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', errorCode: 'CHANGING_CANONICAL_SESSION', dispatches: { create: 1, expire: 0 } });
});
it('lost expiry response stays unconfirmed after fresh read-only terminal recovery', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'POST' && String(input).endsWith('/expire')) { f.expire(); throw new Error('response lost'); }
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 2, expire: 1 } });
  f.send.mockClear(); expect(await f.run('recover')).toMatchObject({ status: 'UNCONFIRMED', errorCode: 'PRIOR_OPERATION_UNCONFIRMED',
    observations: { expiryAcknowledged: false, terminalObserved: true } });
  expect(f.send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});
it('natural expiry is observed without dispatching expiry', async () => {
  const f = await fixture(); f.expire();
  expect(await f.run()).toMatchObject({ status: 'UNPAID_SESSION_CONTRACT_OBSERVED', dispatches: { create: 2, expire: 0 },
    observations: { expiryAcknowledged: false, terminalObserved: true } });
});
it.each([
  ['/v1/account', { id: 'acct_wrong0001' }],
  ['/v1/webhook_endpoints', { data: [], has_more: true }],
  ['/v1/webhook_endpoints', { data: [{ livemode: false, status: 'enabled' }], has_more: false }],
  ['/v2/core/event_destinations', { data: [], next_page_url: '/next' }],
  ['/v2/core/event_destinations', { data: [null], next_page_url: null }],
])('routing refusal for %s prevents writes', async (path, response) => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => new URL(String(input)).pathname === path ? f.response(response) : original(input, init));
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 0, expire: 0 } });
});
it('rechecks routing immediately before expiry', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!; let routing = 0;
  f.send.mockImplementation(async (input, init) => {
    if (String(input).includes('/webhook_endpoints') && ++routing === 2) return f.response({ has_more: false, data: [{ livemode: false, status: 'enabled' }] });
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 2, expire: 0 } });
});
it('deadline sampled after journal persistence prevents a late write', async () => {
  const f = await fixture(), original = f.save.getMockImplementation()!;
  f.save.mockImplementation(async journal => { await original(journal); if (journal.createDispatches) f.tick(60_000); });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED' });
  expect(f.send.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});
it.each(['declared', 'streamed', 'wrong-status', 'wrong-type'])('refuses bounded or invalid %s responses', async fault => {
  const f = await fixture();
  f.send.mockImplementation(async () => fault === 'streamed' ? new Response('x'.repeat(unpaidLimits.responseBytes + 1), {
    headers: { 'content-type': 'application/json' } }) : new Response('{}', { status: fault === 'wrong-status' ? 403 : 200,
      headers: { 'content-type': fault === 'wrong-type' ? 'text/plain' : 'application/json',
        ...(fault === 'declared' ? { 'content-length': String(unpaidLimits.responseBytes + 1) } : {}) } }));
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 0, expire: 0 } });
});
it('noncooperative fetch times out locally without subsequent operations', async () => {
  const f = await fixture(); vi.useFakeTimers();
  f.send.mockImplementation(() => new Promise(() => undefined));
  const pending = f.run(); await vi.advanceTimersByTimeAsync(6000);
  expect(await pending).toMatchObject({ status: 'UNCONFIRMED' }); expect(f.send).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
it('standalone watchdog reports an unconfirmed deadline and can be cancelled', () => {
  vi.useFakeTimers();
  const expire = vi.fn(), cancel = startUnpaidDeadline(expire, 65000);
  expect(expire).not.toHaveBeenCalled();
  vi.advanceTimersByTime(65000); expect(expire).toHaveBeenCalledTimes(1);
  cancel();
  const cancelled = vi.fn(), stop = startUnpaidDeadline(cancelled, 1000);
  stop(); vi.advanceTimersByTime(1000); expect(cancelled).not.toHaveBeenCalled();
});
it('a noncooperative response stream is also interrupted', async () => {
  const f = await fixture(); vi.useFakeTimers();
  f.send.mockImplementation(async () => new Response(new ReadableStream({ pull: () => new Promise(() => undefined) }),
    { headers: { 'content-type': 'application/json' } }));
  const pending = f.run(); await vi.advanceTimersByTimeAsync(6000);
  expect(await pending).toMatchObject({ status: 'UNCONFIRMED' }); expect(vi.getTimerCount()).toBe(0);
});

function diskDirectory() { return fileURLToPath(new URL(`../../test-results/stripe-unpaid-fixtures/${randomUUID()}`, import.meta.url)); }
it('checks native handle and path identity representation', async () => {
  const directory = diskDirectory(); await mkdir(directory, { recursive: true });
  const path = resolve(directory, 'identity.fixture'), handle = await open(path, 'wx');
  try {
    const actual = await handle.stat({ bigint: true }), expected = await lstat(path, { bigint: true });
    expect(actual.ino).toBe(expected.ino);
    expect(sameUnpaidFileIdentity(actual, expected)).toBe(true);
    expect(sameUnpaidFileIdentity(actual, { ...expected, ino: expected.ino + BigInt(1) })).toBe(false);
  } finally { await handle.close(); }
});
it('disk preparation is exclusive and missing execution custody cannot bootstrap', async () => {
  const directory = diskDirectory(); await mkdir(directory, { recursive: true });
  const f = await fixture();
  await expect(withUnpaidJournal(false, store => executeUnpaidRehearsal(options('execute'), env, store, f.send, f.clock), directory)).rejects.toThrow();
  expect(f.send).not.toHaveBeenCalled();
  await withUnpaidJournal(true, store => prepareUnpaidIntent(options('prepare'), env, store, f.clock.wall), directory);
  await expect(withUnpaidJournal(true, store => prepareUnpaidIntent(options('prepare'), env, store, f.clock.wall), directory)).rejects.toThrow('EXISTING_GRANT');
  const saved = unpaidJournalSchema.parse(JSON.parse(await readFile(resolve(directory, 'grant.json'), 'utf8')));
  expect(saved.status).toBe('PREPARED'); expect(JSON.stringify(saved)).not.toContain('rk_test_');
});
it('overlapping disk work cannot steal the invocation-owned lock', async () => {
  const directory = diskDirectory(); await mkdir(directory, { recursive: true });
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(r => { release = r; }), ready = new Promise<void>(r => { entered = r; });
  const first = withUnpaidJournal(true, async () => { entered(); await gate; }, directory);
  await ready;
  try { await expect(withUnpaidJournal(true, async () => undefined, directory)).rejects.toThrow('GRANT_LOCKED'); }
  finally { release(); }
  await first; await expect(lstat(resolve(directory, 'grant.lock'))).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['null', '{}', '{truncated', '[]'])('disk corruption %s is never rewritten as fresh intent', async text => {
  const directory = diskDirectory(); await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, 'grant.json'), text, { flag: 'wx' });
  await expect(withUnpaidJournal(true, store => prepareUnpaidIntent(options('prepare'), env, store), directory)).rejects.toThrow();
  expect(await readFile(resolve(directory, 'grant.json'), 'utf8')).toBe(text);
});
it('disk path escape and stale locks are refused without taking custody', async () => {
  await expect(withUnpaidJournal(true, async () => undefined, resolve('scripts'))).rejects.toThrow('JOURNAL_PATH_REFUSED');
  const directory = diskDirectory(); await mkdir(directory, { recursive: true });
  await writeFile(resolve(directory, 'grant.lock'), 'stale owned by another invocation', { flag: 'wx' });
  await expect(withUnpaidJournal(true, async () => undefined, directory)).rejects.toThrow('GRANT_LOCKED');
  expect(await readFile(resolve(directory, 'grant.lock'), 'utf8')).toBe('stale owned by another invocation');
});

it('real disk custody persists wire reservations and acknowledgments across read-only recovery', async () => {
  const directory = diskDirectory(), f = await fixture();
  await withUnpaidJournal(true, store => prepareUnpaidIntent(options('prepare'), env, store, f.clock.wall), directory);
  const result = await withUnpaidJournal(false, async store => {
    const observedStore = { load: store.load, save: async (journal: UnpaidJournal) => { await store.save(journal); f.seed(journal); } };
    return executeUnpaidRehearsal(options('execute'), env, observedStore, f.send, f.clock);
  }, directory);
  expect(result.status).toBe('UNPAID_SESSION_CONTRACT_OBSERVED');
  expect(JSON.parse(await readFile(resolve(directory, 'grant.json'), 'utf8'))).toMatchObject({ status: 'OBSERVED',
    createDispatches: 2, expiryDispatches: 1, expiryAcknowledged: true });
  f.send.mockClear();
  expect(await withUnpaidJournal(false, store => executeUnpaidRehearsal(options('recover'), env, store, f.send, f.clock), directory))
    .toMatchObject({ status: 'UNPAID_SESSION_CONTRACT_OBSERVED' });
  expect(f.send.mock.calls.every(([, init]) => init?.method === 'GET')).toBe(true);
});
it('junction directories and hard-linked journals cannot supply custody', async () => {
  const directory = diskDirectory(), target = diskDirectory(); await mkdir(target, { recursive: true });
  await symlink(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(withUnpaidJournal(false, async () => undefined, directory)).rejects.toThrow('JOURNAL_PATH_REFUSED');
  const hardDirectory = diskDirectory(); await mkdir(hardDirectory, { recursive: true });
  const source = resolve(target, 'shared.fixture'); await writeFile(source, '{}', { flag: 'wx' });
  await link(source, resolve(hardDirectory, 'grant.json'));
  await expect(withUnpaidJournal(false, store => store.load(), hardDirectory)).rejects.toThrow('JOURNAL_FILE_REFUSED');
});
it('another ID returned on replay stops expiry without changing the retained original', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!; let creates = 0;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'POST' && !String(input).endsWith('/expire') && ++creates === 2) return f.response({ ...f.session(), id: 'cs_test_foreign' });
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', sessionId: 'cs_test_synthetic01', dispatches: { create: 2, expire: 0 } });
});
it('final account mismatch cannot publish terminal success after expiry', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!; let accounts = 0;
  f.send.mockImplementation(async (input, init) => {
    if (String(input).endsWith('/v1/account') && ++accounts === 3) return f.response({ id: 'acct_foreign0001' });
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', observations: { terminalObserved: false, expiryAcknowledged: true } });
});
const readOperation = { method: 'GET' as const, path: '/v1/account', kind: 'read' as const };
const transportArgs = (): Parameters<typeof assertUnpaidTransport>[0] => ['api.stripe.com', '443', '/v1/account', 'GET',
  { Authorization: `Bearer ${env.STRIPE_UNPAID_RESTRICTED_TEST_KEY}` }, '', 'https', 5000];
it.each([443, '443'])('accepts only the numeric/string TLS port representation %s', port => {
  const args = transportArgs(); args[1] = port as string;
  expect(() => assertUnpaidTransport(args, readOperation, env.STRIPE_UNPAID_RESTRICTED_TEST_KEY)).not.toThrow();
});
it.each([
  [0, 'other.invalid'], [1, '80'], [2, '/v1/account?expand[]=private'], [2, '/v1/account#fragment'],
  [2, '/v1/%61ccount'], [2, 'https://api.stripe.com/v1/account'], [3, 'POST'], [5, 'unapproved-body'], [6, 'http'],
])('refuses transport alteration %i=%s', (index, value) => {
  const args = transportArgs(); (args as unknown[])[index as number] = value;
  expect(() => assertUnpaidTransport(args, readOperation, env.STRIPE_UNPAID_RESTRICTED_TEST_KEY)).toThrow();
});
it.each(['Stripe-Account', 'STRIPE-CONTEXT', 'Cookie', 'stripe-client-telemetry', 'Idempotency-Key'])('refuses extra read header %s', name => {
  const args = transportArgs(); args[4] = { ...args[4], [name]: 'unapproved' };
  expect(() => assertUnpaidTransport(args, readOperation, env.STRIPE_UNPAID_RESTRICTED_TEST_KEY)).toThrow('TRANSPORT_HEADERS_REFUSED');
});
it('rejects arbitrary paths even when a forged operation matches them', () => {
  const args = transportArgs(); args[2] = '/v1/payment_intents/pi_foreign';
  expect(() => assertUnpaidTransport(args, { ...readOperation, path: args[2] }, env.STRIPE_UNPAID_RESTRICTED_TEST_KEY)).toThrow();
  expect(() => assertUnpaidTransport(transportArgs(), null, env.STRIPE_UNPAID_RESTRICTED_TEST_KEY)).toThrow();
});
it('rejects a changed SDK wire body before provider access', async () => {
  const f = await fixture(); await f.run();
  expect(() => validateUnpaidWire(f.retained().wireBody!, f.retained().requestBody)).not.toThrow();
  for (const body of [f.retained().wireBody! + '&amount=2000', f.retained().wireBody! + '&mode=payment',
    f.retained().wireBody!.replace('allowed_payment_method_types', 'payment_method_types'),
    f.retained().wireBody!.replace('card', 'klarna'),
    f.retained().wireBody!.replace('1039', '1040')]) expect(() => validateUnpaidWire(body, f.retained().requestBody)).toThrow('WIRE_BODY_REFUSED');
});
it('aggregate response bytes are independently bounded', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    const response = await original(input, init), value = await response.json();
    return f.response({ ...value, ignoredPadding: 'p'.repeat(1024 * 1024) });
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', errorCode: 'RESPONSE_BOUND_EXCEEDED' });
});
it('a deadline reached during pre-expiry reads stops the expiry write', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!; let reads = 0;
  f.send.mockImplementation(async (input, init) => {
    const response = await original(input, init);
    if (init?.method === 'GET' && String(input).includes('/checkout/sessions/') && ++reads === 4) f.tick(60_000);
    return response;
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED', dispatches: { create: 2, expire: 0 } });
});
it('a failed expiry acknowledgment cannot be promoted by later terminal reads', async () => {
  const f = await fixture(), original = f.send.getMockImplementation()!;
  f.send.mockImplementation(async (input, init) => {
    if (init?.method === 'POST' && String(input).endsWith('/expire')) { f.expire(); return f.response(f.session('open')); }
    return original(input, init);
  });
  expect(await f.run()).toMatchObject({ status: 'UNCONFIRMED' });
  expect(await f.run('recover')).toMatchObject({ status: 'UNCONFIRMED', observations: { terminalObserved: true, expiryAcknowledged: false } });
});
const root = fileURLToPath(new URL('../../', import.meta.url));
const loader = pathToFileURL(resolve(root, 'node_modules/tsx/dist/loader.mjs')).href;
it.each([[], ['--preflight'], ['--execute', '--key', 'secret-sentinel']])('real subprocess installs offline guards with no inherited loaders %j', (...args) => {
  const child = spawnSync(process.execPath, ['--import', loader, resolve(root, 'scripts/stripe-sandbox-unpaid-rehearsal.mts'), ...args], {
    cwd: root, env: { ...offlineTestEnvironment(), NODE_OPTIONS: '', STRIPE_SECRET_KEY: 'sk_live_never_used',
      STRIPE_UNPAID_RESTRICTED_TEST_KEY: 'rk_test_NeverReadSentinel000', DATABASE_URL: 'postgresql://remote.invalid/production' },
    encoding: 'utf8', timeout: 20000,
  });
  expect(child.error).toBeUndefined(); expect(child.status).toBe((args as string[]).includes('--execute') ? 1 : 0);
  const output = child.stdout + child.stderr;
  expect(JSON.parse(output)).toMatchObject({ status: 'NOT_EXECUTED', databaseAccess: false, gatesChanged: false });
  expect(output).not.toMatch(/sk_live|NeverRead|remote.invalid|secret-sentinel/);
}, 25000);
it('standalone preflight blocks credential reads and remote transports before their underlying operations', () => {
  const child = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e', `
    const fs = (await import('node:fs')).default, net = (await import('node:net')).default;
    let reads = 0, sockets = 0;
    const original = fs.readFileSync;
    fs.readFileSync = function(path, ...args) {
      if (String(path).endsWith('.env')) { reads++; throw new Error('Unexpected credential read'); }
      return original.call(this, path, ...args);
    };
    net.Socket.prototype.connect = function() { sockets++; throw new Error('Unexpected socket'); };
    const adapter = await import('./scripts/stripe-sandbox-unpaid-rehearsal.mts');
    await adapter.runUnpaidCli([], {});
    const tls = await import('node:tls'), https = await import('node:https'), codes = [];
    for (const probe of [() => fs.readFileSync('.env'), () => net.connect({host:'remote.invalid',port:443}),
      () => tls.connect({host:'remote.invalid',port:443}), () => https.get('https://remote.invalid'), () => fetch('https://remote.invalid')]) {
      try { await probe(); process.exitCode = 1; } catch(error) { codes.push(error.code); }
    }
    console.log(JSON.stringify({reads,sockets,codes}));
  `], { cwd: root, env: { ...offlineTestEnvironment(), NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 20000 });
  expect(child.error).toBeUndefined(); expect(child.status).toBe(0);
  expect(JSON.parse(child.stdout)).toEqual({ reads: 0, sockets: 0,
    codes: ['ENOENT', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED', 'TEST_EGRESS_BLOCKED'] });
}, 25000);
