import { afterEach, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type Stripe from 'stripe';
import { acceptanceConfiguration, acceptanceRequest, executeAcceptance, parseArguments, parseRecoveryArguments, runAcceptanceCli,
  withJournal, type Journal, type JournalStore, type TestProvider } from '../../scripts/stripe-test-acceptance.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

const runId = '10000000-0000-4000-8000-000000000001';
const env = { STRIPE_ACCEPTANCE_SECRET_KEY: 'sk_test_OfflineSyntheticKey0000', STRIPE_ACCEPTANCE_ACCOUNT_ID: 'acct_synthetic01',
  STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: 'Offline synthetic isolated sandbox approval' };
const clock = () => new Date('2026-11-22T12:00:00.000Z');
const recover = { provenance: 'SYNTHETIC', mode: 'recover' } as const;
const ownedFiles: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const path of ownedFiles.splice(0)) await rm(path, { force: true });
});
function diskRun() {
  const id = randomUUID();
  const path = fileURLToPath(new URL(`../../test-results/stripe-acceptance/${id}.json`, import.meta.url));
  ownedFiles.push(path, `${path}.lock`);
  return { id, path };
}

function fixture(id = runId) {
  let retained: Journal | null = null;
  const save = vi.fn(async (journal: Journal) => { retained = structuredClone(journal); });
  const store: JournalStore = { load: async () => retained, save };
  const request = acceptanceRequest(id).request;
  const open = { id: 'cs_test_synthetic01', livemode: false, mode: 'payment', status: 'open', payment_status: 'unpaid',
    currency: 'gbp', amount_total: 1039, amount_subtotal: 1039, metadata: request.metadata, client_reference_id: request.client_reference_id,
    automatic_tax: { enabled: false }, adaptive_pricing: { enabled: false }, billing_address_collection: 'required',
    allow_promotion_codes: false, payment_method_types: ['card'], total_details: null,
    success_url: request.success_url, cancel_url: request.cancel_url, url: 'https://checkout.stripe.com/c/pay/cs_test_synthetic01' } as Stripe.Checkout.Session;
  const expired = { ...open, status: 'expired', url: null } as Stripe.Checkout.Session;
  const port = { account: vi.fn(async () => ({ id: env.STRIPE_ACCEPTANCE_ACCOUNT_ID })),
    webhooks: vi.fn(async () => ({ has_more: false, data: [] as { status: string; livemode: boolean }[] })),
    eventDestinations: vi.fn(async () => ({ next_page_url: null as string | null, data: [] as { status: string; livemode: boolean }[] })),
    create: vi.fn<TestProvider['create']>(async () => open), retrieve: vi.fn<TestProvider['retrieve']>().mockResolvedValueOnce(open).mockResolvedValue(expired),
    expire: vi.fn<TestProvider['expire']>(async () => expired) };
  const factory = vi.fn((): TestProvider => port);
  return { store, save, port, factory, open, expired, retained: () => retained!, seed: (journal: Journal) => { retained = journal; } };
}

it('offline preflight needs no secrets, database, account, or provider', async () => {
  vi.stubEnv('NEXTAUTH_URL', 'https://production.example.invalid');
  const result = await runAcceptanceCli([], { STRIPE_SECRET_KEY: 'sk_live_never_used', DATABASE_URL: 'postgresql://remote.invalid/production' });
  expect(result).toMatchObject({ status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false, commerceActivated: false, amountPence: 1039 });
  expect(JSON.stringify(result)).not.toMatch(/sk_live|postgresql|production\.example|PROVIDER_CONTRACT_ONLY/);
  const request = acceptanceRequest(runId);
  expect(request.request.success_url).toContain('http://127.0.0.1:3100/dashboard/orders/stripe-acceptance-');
  expect(request.request).not.toHaveProperty('customer_email');
  expect(request.body).not.toMatch(/production\.example/);
});

it.each([
  ['--execute'], ['--execute', '--run-id', runId], ['--confirm-isolated-test-writes'], ['--preflight', '--execute'],
  ['--execute', '--confirm-isolated-test-writes', '--run-id', runId, '--host', 'other'],
  ['--execute', '--confirm-isolated-test-writes', '--run-id', '../escape'],
])('rejects incomplete/unknown/path-injected invocation %j', (...args) => { expect(() => parseArguments(args)).toThrow(); });
it('requires the exact consent flags and a valid explicit run identity', () => {
  expect(parseArguments(['--execute', '--confirm-isolated-test-writes', '--run-id', runId])).toEqual({ execute: true, runId });
  expect(parseArguments(['--preflight'])).toEqual({ execute: false });
});
it.each(['', 'sk_live_LiveKeyNotAccepted0000', 'rk_test_RestrictedKey0000000', 'sk_test_short', ' sk_test_PaddedKey0000000'])('refuses unsafe dedicated key %s before constructing a provider', async key => {
  const f = fixture();
  await expect(executeAcceptance(runId, { ...env, STRIPE_ACCEPTANCE_SECRET_KEY: key }, f.store, f.factory, clock)).rejects.toThrow('DEDICATED_TEST_KEY_REQUIRED');
  expect(f.factory).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
});
it.each([
  { STRIPE_ACCEPTANCE_ACCOUNT_ID: '' }, { STRIPE_ACCEPTANCE_ACCOUNT_ID: 'acct_' },
  { STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: '' }, { STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: ' padded approval ' },
])('refuses missing account or approval %j', patch => { expect(() => acceptanceConfiguration({ ...env, ...patch })).toThrow(); });
it('never falls back to application Stripe credentials', () => {
  expect(() => acceptanceConfiguration({ STRIPE_SECRET_KEY: env.STRIPE_ACCEPTANCE_SECRET_KEY,
    MARKETPLACE_STRIPE_ACCOUNT_ID: env.STRIPE_ACCEPTANCE_ACCOUNT_ID, ...{ STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: env.STRIPE_ACCEPTANCE_APPROVAL_REFERENCE } })).toThrow();
});

it('persists intent before provider construction and qualifies only the bounded Checkout contract', async () => {
  const f = fixture();
  f.factory.mockImplementation(() => { expect(f.retained().status).toBe('PREPARED'); return f.port; });
  const result = await executeAcceptance(runId, env, f.store, f.factory, clock);
  expect(result).toMatchObject({ status: 'PASSED', evidence: 'SYNTHETIC_PROVIDER_CONTRACT_ONLY', sessionId: 'cs_test_synthetic01' });
  expect(result.externalGates).toContain('signed webhook delivery and application settlement');
  expect(f.port.create).toHaveBeenCalledTimes(2);
  expect(f.port.create.mock.calls[0]).toEqual(f.port.create.mock.calls[1]);
  expect(f.port.expire).toHaveBeenCalledWith('cs_test_synthetic01', `stripe-acceptance:v1:${runId}:expire`);
  expect(f.port.retrieve).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(f.retained())).not.toContain(env.STRIPE_ACCEPTANCE_SECRET_KEY);
  expect(JSON.stringify(f.retained())).not.toContain(env.STRIPE_ACCEPTANCE_APPROVAL_REFERENCE);
  expect(JSON.stringify(f.retained())).not.toContain('checkout.stripe.com');
});
it('durable intent failure prevents all provider calls', async () => {
  const f = fixture(); f.save.mockRejectedValue(new Error('disk unavailable'));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.factory).not.toHaveBeenCalled();
});
it('account mismatch is rejected before webhook inspection or financial resource creation', async () => {
  const f = fixture(); f.port.account.mockResolvedValue({ id: 'acct_wrong0001' });
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('PROVIDER_ACCOUNT_MISMATCH');
  expect(f.port.create).not.toHaveBeenCalled(); expect(f.port.webhooks).not.toHaveBeenCalled();
  expect(f.retained().status).toBe('UNCONFIRMED');
});
it.each([
  { has_more: true, data: [] }, { has_more: false, data: [{ status: 'enabled', livemode: false }] },
  { has_more: false, data: [{ status: 'disabled', livemode: true }] },
])('blocks enabled/unknown/mode-mismatched webhook endpoints %j before writes', async endpoints => {
  const f = fixture(); f.port.webhooks.mockResolvedValue(endpoints);
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('WITHOUT_ENABLED_WEBHOOKS');
  expect(f.port.create).not.toHaveBeenCalled(); expect(f.port.eventDestinations).not.toHaveBeenCalled();
});
it.each([
  { next_page_url: '/v2/core/event_destinations?page=next', data: [] },
  { next_page_url: null, data: [{ status: 'enabled', livemode: false }] },
  { next_page_url: null, data: [{ status: 'disabled', livemode: true }] },
  { next_page_url: null, data: [{ status: 'unknown', livemode: false }] },
  { data: [] }, { next_page_url: null, data: null }, { next_page_url: null, data: [null] },
])('refuses incomplete/unsafe v2 event destination inspection %j before writes', async destinations => {
  const f = fixture(); f.port.eventDestinations.mockResolvedValue(destinations as Awaited<ReturnType<TestProvider['eventDestinations']>>);
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('WITHOUT_ENABLED_EVENT_DESTINATIONS');
  expect(f.port.create).not.toHaveBeenCalled(); expect(f.retained().status).toBe('UNCONFIRMED');
});
it('unavailable event destination inspection cannot authorize writes', async () => {
  const f = fixture(); f.port.eventDestinations.mockRejectedValue(new Error('not supported'));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.port.create).not.toHaveBeenCalled();
});
it('fully inspected disabled test destinations are allowed without being changed', async () => {
  const f = fixture();
  f.port.webhooks.mockResolvedValue({ has_more: false, data: [{ status: 'disabled', livemode: false }] });
  f.port.eventDestinations.mockResolvedValue({ next_page_url: null, data: [{ status: 'disabled', livemode: false }] });
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock)).toMatchObject({ status: 'PASSED' });
});
it.each([
  { id: 'cs_live_wrong' }, { livemode: true }, { currency: 'eur' }, { amount_total: 1040 }, { amount_subtotal: 1040 },
  { metadata: { orderId: 'other' } }, { status: 'complete', payment_status: 'paid' }, { automatic_tax: { enabled: true } },
  { adaptive_pricing: { enabled: true } }, { billing_address_collection: 'auto' }, { allow_promotion_codes: true },
  { payment_method_types: ['card', 'klarna'] }, { success_url: 'https://production.invalid' },
  { total_details: { amount_discount: 1, amount_tax: 0, amount_shipping: 0 } },
  { url: 'https://checkout.stripe.com.evil.invalid/c/pay/fake' },
])('rejects changed/live/paid/unprovable session %j without replay or expiry', async patch => {
  const f = fixture(); f.port.create.mockResolvedValue({ ...f.open, ...patch } as Stripe.Checkout.Session);
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.port.create).toHaveBeenCalledTimes(1); expect(f.port.expire).not.toHaveBeenCalled();
  expect(f.retained().status).toBe('UNCONFIRMED');
});
it('rejects another session on replay without expiring it', async () => {
  const f = fixture(); f.port.create.mockResolvedValueOnce(f.open).mockResolvedValueOnce({ ...f.open, id: 'cs_test_other0001' });
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNSAFE_OR_CHANGED_SESSION');
  expect(f.port.expire).not.toHaveBeenCalled(); expect(f.retained().sessionId).toBe(f.open.id);
});
it('lost creation response retains exact intent and same-key recovery; provider errors are redacted', async () => {
  const f = fixture(); f.port.create.mockRejectedValueOnce(new Error(`${env.STRIPE_ACCEPTANCE_SECRET_KEY} private provider detail`));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('PROVIDER_OR_JOURNAL_OPERATION_UNCONFIRMED');
  const original = structuredClone(f.retained());
  expect(original.sessionId).toBeNull(); expect(JSON.stringify(original)).not.toContain('private provider');
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock, recover)).rejects.toThrow('RETAINED_SESSION_REQUIRED_FOR_RECOVERY');
  expect(f.factory).toHaveBeenCalledTimes(2);
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('INITIALIZATION_REQUIRES_ABSENT_JOURNAL');
  expect(f.retained().requestBody).toBe(original.requestBody); expect(f.retained().idempotencyKey).toBe(original.idempotencyKey);
});
it('retained successful result is historical evidence and creates no new provider work', async () => {
  const f = fixture(); await executeAcceptance(runId, env, f.store, f.factory, clock);
  const calls = f.factory.mock.calls.length;
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock, recover)).toMatchObject({ evidence: 'RETAINED_SYNTHETIC_PROVIDER_CONTRACT_RESULT' });
  expect(f.factory).toHaveBeenCalledTimes(calls);
});
it.each(['accountId', 'approvalDigest', 'requestBody', 'idempotencyKey', 'requestSha256'] as const)('rejects changed retained %s before provider work', async field => {
  const f = fixture(); await executeAcceptance(runId, env, f.store, f.factory, clock);
  f.seed({ ...f.retained(), [field]: 'changed' }); f.factory.mockClear();
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.factory).not.toHaveBeenCalled();
});
it.each([23 * 3600000, -1])('expired or future-dated unknown intent (%i ms) requires manual review', async delta => {
  const f = fixture(); f.port.create.mockRejectedValueOnce(new Error('unknown'));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow(); f.factory.mockClear();
  await expect(executeAcceptance(runId, env, f.store, f.factory, () => new Date(clock().getTime() + delta), recover)).rejects.toThrow('RECOVERY_WINDOW_CLOSED');
  expect(f.factory).not.toHaveBeenCalled();
});
it('rechecks the recovery window after account lookup before creating anything', async () => {
  const f = fixture(); let time = clock(); f.port.account.mockImplementation(async () => { time = new Date(time.getTime() + 23 * 3600000); return { id: env.STRIPE_ACCEPTANCE_ACCOUNT_ID }; });
  await expect(executeAcceptance(runId, env, f.store, f.factory, () => time)).rejects.toThrow('RECOVERY_WINDOW_CLOSED');
  expect(f.port.create).not.toHaveBeenCalled();
});
it('already expired canonical recovery does not expire again and still verifies the terminal state', async () => {
  const f = fixture(); f.port.retrieve.mockReset().mockResolvedValue(f.expired);
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock)).toMatchObject({ status: 'PASSED' });
  expect(f.port.expire).not.toHaveBeenCalled();
});
it('missing canonical expiration never reports success or refunds a payment', async () => {
  const f = fixture(); f.port.retrieve.mockReset().mockResolvedValue(f.open);
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('EXPIRATION_UNCONFIRMED');
  expect(f.retained().status).toBe('UNCONFIRMED');
});
it.each([
  { sessionId: null }, { errorCode: 'UNCONFIRMED' }, { checks: ['canonical expired unpaid session'] },
  { checks: [] }, { startedAt: '2026-11-23T12:00:00.000Z' },
])('incomplete retained success %j is not evidence and performs no provider work', async patch => {
  const f = fixture(); await executeAcceptance(runId, env, f.store, f.factory, clock);
  f.seed({ ...f.retained(), ...patch } as Journal); f.factory.mockClear(); f.save.mockClear();
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock, recover)).rejects.toThrow('INCOMPLETE_RETAINED_RESULT');
  expect(f.factory).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
});
it('invalid retained session identity is refused before provider construction', async () => {
  const f = fixture(); f.port.create.mockRejectedValueOnce(new Error('unknown'));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  f.seed({ ...f.retained(), sessionId: 'cs_live_bad' }); f.factory.mockClear();
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.factory).not.toHaveBeenCalled();
});
it('journal failure after creation stops replay and retains the same session for recovery', async () => {
  const f = fixture(); let saves = 0;
  f.save.mockImplementation(async journal => {
    if (++saves === 3) throw new Error('disk interrupted');
    f.seed(structuredClone(journal));
  });
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.port.create).toHaveBeenCalledTimes(1); expect(f.port.expire).not.toHaveBeenCalled();
  expect(f.retained()).toMatchObject({ sessionId: f.open.id, status: 'UNCONFIRMED' });
  f.port.retrieve.mockReset().mockResolvedValue(f.expired);
  await executeAcceptance(runId, env, f.store, f.factory, clock, recover);
  expect(f.port.create).toHaveBeenCalledTimes(1);
});
it('unknown expiration response recovers canonically without a second expiration', async () => {
  const f = fixture(); f.port.expire.mockRejectedValueOnce(new Error('response lost'));
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.retained()).toMatchObject({ sessionId: f.open.id, status: 'UNCONFIRMED' });
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock, recover)).toMatchObject({ status: 'PASSED' });
  expect(f.port.expire).toHaveBeenCalledTimes(1);
});
it('rechecks the recovery window before same-key replay too', async () => {
  const f = fixture(); let time = clock();
  f.port.create.mockImplementation(async () => { time = new Date(time.getTime() + 23 * 3600000); return f.open; });
  await expect(executeAcceptance(runId, env, f.store, f.factory, () => time)).rejects.toThrow('RECOVERY_WINDOW_CLOSED');
  expect(f.port.create).toHaveBeenCalledTimes(1); expect(f.port.expire).not.toHaveBeenCalled();
});
it('real disk journal preserves intent before the mock provider and reopens exact historical evidence', async () => {
  const disk = diskRun(), f = fixture(disk.id);
  f.factory.mockImplementation(() => {
    expect(JSON.parse(readFileSync(disk.path, 'utf8'))).toMatchObject({ status: 'PREPARED', sessionId: null });
    return f.port;
  });
  await withJournal(disk.id, store => executeAcceptance(disk.id, env, store, f.factory, clock));
  const saved = JSON.parse(await readFile(disk.path, 'utf8'));
  expect(saved).toMatchObject({ status: 'PASSED', runId: disk.id });
  expect(JSON.stringify(saved)).not.toMatch(/sk_test_|checkout\.stripe\.com/);
  f.factory.mockClear();
  expect(await withJournal(disk.id, store => executeAcceptance(disk.id, env, store, f.factory, clock, recover)))
    .toMatchObject({ evidence: 'RETAINED_SYNTHETIC_PROVIDER_CONTRACT_RESULT' });
  expect(f.factory).not.toHaveBeenCalled();
  await expect(readFile(`${disk.path}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
});
it('exclusive disk lock blocks overlapping work and releases after action failure', async () => {
  const disk = diskRun(); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const action = withJournal(disk.id, async () => { entered(); await gate; throw new Error('offline action failure'); });
  const failure = expect(action).rejects.toThrow('offline action failure');
  await ready;
  const forbidden = vi.fn(async () => undefined);
  try { await expect(withJournal(disk.id, forbidden)).rejects.toThrow('RUN_LOCKED_MANUAL_REVIEW_REQUIRED'); }
  finally { release(); }
  await failure; expect(forbidden).not.toHaveBeenCalled();
  expect(await withJournal(disk.id, store => store.load())).toBeNull();
});
it('stale disk locks are retained for manual review instead of stolen', async () => {
  const disk = diskRun(); await withJournal(disk.id, async () => undefined);
  await writeFile(`${disk.path}.lock`, 'offline stale lock', { flag: 'wx' });
  const action = vi.fn(async () => undefined);
  await expect(withJournal(disk.id, action)).rejects.toThrow('RUN_LOCKED_MANUAL_REVIEW_REQUIRED');
  expect(action).not.toHaveBeenCalled(); expect(await readFile(`${disk.path}.lock`, 'utf8')).toBe('offline stale lock');
});
it.each(['{truncated', 'null', '{}', '[]'])('corrupt disk journal %s remains unchanged and never becomes new provider intent', async content => {
  const disk = diskRun(), f = fixture(disk.id);
  await withJournal(disk.id, async () => undefined); await writeFile(disk.path, content);
  await expect(withJournal(disk.id, store => executeAcceptance(disk.id, env, store, f.factory, clock))).rejects.toThrow();
  expect(f.factory).not.toHaveBeenCalled(); expect(await readFile(disk.path, 'utf8')).toBe(content);
});
it('parses explicit read-only recovery separately from initialization', () => {
  expect(parseRecoveryArguments(['--recover', '--confirm-read-only-recovery', '--run-id', runId]))
    .toEqual({ execute: true, runId, recovery: true });
  expect(() => parseRecoveryArguments(['--execute', '--confirm-isolated-test-writes', '--run-id', runId])).toThrow();
});
it('recovery cannot bootstrap a missing journal and authenticated execution rejects synthetic evidence', async () => {
  const f = fixture();
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock, recover)).rejects.toThrow('RETAINED_JOURNAL_REQUIRED_FOR_RECOVERY');
  expect(f.factory).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
  await executeAcceptance(runId, env, f.store, f.factory, clock);
  expect(f.retained().provenance).toBe('SYNTHETIC');
  await expect(executeAcceptance(runId, env, f.store, f.factory, clock,
    { provenance: 'AUTHENTICATED_PROVIDER', mode: 'recover' })).rejects.toThrow('JOURNAL_PROVENANCE_MISMATCH');
});
it('authenticated initialization and recovery retain authenticated evidence labels', async () => {
  const f = fixture();
  const authenticated = { provenance: 'AUTHENTICATED_PROVIDER', mode: 'initialize' } as const;
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock, authenticated))
    .toMatchObject({ evidence: 'PROVIDER_CONTRACT_ONLY', provenance: 'AUTHENTICATED_PROVIDER' });
  expect(await executeAcceptance(runId, env, f.store, f.factory, clock,
    { provenance: 'AUTHENTICATED_PROVIDER', mode: 'recover' }))
    .toMatchObject({ evidence: 'RETAINED_PROVIDER_CONTRACT_RESULT' });
});
it('CLI rejects invalid execution before journaling, without exposing inherited secrets', () => {
  const disk = diskRun();
  const child = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/stripe-test-acceptance.mts',
    '--execute', '--confirm-isolated-test-writes', '--run-id', disk.id], {
    env: { ...offlineTestEnvironment(), STRIPE_ACCEPTANCE_SECRET_KEY: 'sk_live_never_used' }, encoding: 'utf8', timeout: 60000,
  });
  expect(child.error).toBeUndefined(); expect(child.status).toBe(1); expect(child.stdout).toBe('');
  expect(JSON.parse(child.stderr)).toMatchObject({ status: 'NOT_ACCEPTED', errorCode: 'DEDICATED_TEST_KEY_REQUIRED' });
  expect(child.stderr).not.toContain('sk_live'); expect(() => readFileSync(disk.path)).toThrow();
}, 120000);
it('real CLI preflight remains offline even with inherited application/live credentials', () => {
  const child = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/stripe-test-acceptance.mts'], {
    env: { ...offlineTestEnvironment(), STRIPE_SECRET_KEY: 'sk_live_never_used', DATABASE_URL: 'postgresql://remote.invalid/production',
      NEXTAUTH_URL: 'https://production.invalid', STRIPE_ACCEPTANCE_SECRET_KEY: 'sk_live_never_used' }, encoding: 'utf8', timeout: 60000,
  });
  expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0); expect(child.stderr).toBe('');
  expect(JSON.parse(child.stdout)).toMatchObject({ status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false });
  expect(child.stdout).not.toMatch(/sk_live|postgresql|production.invalid/);
}, 120000);
