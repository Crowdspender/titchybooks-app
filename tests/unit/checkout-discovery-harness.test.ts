import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseDiscoveryHarnessArguments, replaySyntheticDiscovery, runDiscoveryHarnessCli,
  syntheticDiscoveryFixture } from '../../scripts/checkout-discovery-harness.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

const noAuthority = { evidence: 'SYNTHETIC_ONLY', providerCalls: 0, credentialAccess: false,
  databaseAccess: false, gatesChanged: false, discoveryVerified: false, absenceProven: false,
  closureProven: false, resumptionAuthorized: false };
afterEach(() => vi.unstubAllEnvs());
async function collected(fixture = syntheticDiscoveryFixture()) {
  const result = await replaySyntheticDiscovery(fixture);
  expect(result).toMatchObject({ ...noAuthority, status: 'SYNTHETIC_REHEARSAL_ONLY' });
  if (!('collection' in result)) throw new Error('Expected a synthetic collection');
  expect(result.collection).toMatchObject({ evidence: 'SYNTHETIC_ONLY', discoveryVerified: false,
    absenceProven: false, closureProven: false, resumptionAuthorized: false });
  return result;
}

describe('offline read-only discovery harness', () => {
  it('preflights without importing a provider or reading credential configuration', async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'sk_live_never_used');
    vi.stubEnv('STRIPE_ACCEPTANCE_SECRET_KEY', 'sk_test_never_used');
    vi.stubEnv('DATABASE_URL', 'postgresql://remote.invalid/production');
    const result = await runDiscoveryHarnessCli([]);
    expect(result).toMatchObject({ ...noAuthority, status: 'OFFLINE_PREFLIGHT_ONLY' });
    expect(result).not.toHaveProperty('syntheticReadTrace');
    expect(result).not.toHaveProperty('collection');
    expect(JSON.stringify(result)).not.toMatch(/sk_live|sk_test|postgresql|remote\.invalid/);
    expect(await runDiscoveryHarnessCli(['--preflight'])).toEqual(result);
  });

  it('serially replays account binding, full pagination and two census snapshots', async () => {
    const fixture = syntheticDiscoveryFixture();
    const result = await collected(fixture);
    expect(result.syntheticReadTrace).toEqual([
      { operation: 'SYNTHETIC_ACCOUNT_READ' }, { operation: 'SYNTHETIC_LOCAL_READ' },
      { operation: 'SYNTHETIC_PAGE_READ', startingAfter: null, limit: 100 },
      { operation: 'SYNTHETIC_PAGE_READ', startingAfter: 'cs_synthetic_unmatched', limit: 100 },
      { operation: 'SYNTHETIC_LOCAL_READ' },
    ]);
    expect(result.collection).toMatchObject({ coverage: 'PAGINATED', transcriptDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      findings: [{ attemptId: 'synthetic-attempt', orderId: 'synthetic-order', formats: ['DIGITAL', 'PHYSICAL'],
        disposition: 'CANONICAL_REVIEW_REQUIRED' }], reviewSessionIds: ['cs_synthetic_unmatched'],
      blockers: expect.arrayContaining(['ACCOUNT_WIDE_DISCOVERY_UNVERIFIED', 'UNMATCHED_OR_CONTRADICTORY_SESSIONS']) });
  });

  it('is deterministic, clones its replay input, and does not mutate retained snapshots', async () => {
    const fixture = syntheticDiscoveryFixture(), before = structuredClone(fixture);
    const first = await replaySyntheticDiscovery(fixture);
    expect(await replaySyntheticDiscovery(fixture)).toEqual(first);
    expect(fixture).toEqual(before);
    expect(await runDiscoveryHarnessCli(['--synthetic'])).toEqual(first);
    fixture.pages[0].sessions[0].id = 'cs_changed';
    expect(syntheticDiscoveryFixture()).toEqual(before);
  });

  it.each([
    ['--execute'], ['--execute', '--confirm-isolated-test-writes'], ['--live'],
    ['--synthetic', '--account', 'acct_real'], ['--synthetic', '--input', '.env'],
    ['--synthetic', '--output', '../escape'], ['--preflight', '--synthetic'],
    ['--secret-key', 'sk_test_never_used'], ['--database-url', 'postgresql://remote.invalid/production'],
  ])('refuses non-offline invocation %j', (...args) => {
    expect(() => parseDiscoveryHarnessArguments(args)).toThrow('SYNTHETIC_ONLY_INVOCATION_REQUIRED');
  });

  it.each(['source', 'extra-field', 'callback', 'too-many-pages'])('rejects invalid replay envelope %s', async fault => {
    const fixture = syntheticDiscoveryFixture();
    if (fault === 'source') fixture.source = 'PROVIDER_REPORT';
    if (fault === 'extra-field') Object.assign(fixture, { credentials: 'private-sentinel' });
    if (fault === 'callback') Object.assign(fixture.pages[0], { read: vi.fn() });
    if (fault === 'too-many-pages') fixture.pages = Array.from({ length: 101 }, () => fixture.pages[0]);
    const result = await replaySyntheticDiscovery(fixture);
    expect(result).toMatchObject({ ...noAuthority, status: 'NOT_REPLAYED', errorCode: 'INVALID_SYNTHETIC_FIXTURE' });
    expect(result).not.toHaveProperty('collection');
    expect(JSON.stringify(result)).not.toContain('private-sentinel');
  });

  it.each(['wrong-account', 'live-account', 'live-scope', 'missing-account'])('stops before local/page reads for %s', async fault => {
    const fixture = syntheticDiscoveryFixture();
    if (fault === 'wrong-account') fixture.accountRead.accountId = 'acct_wrong';
    if (fault === 'live-account') fixture.accountRead.livemode = true;
    if (fault === 'live-scope') fixture.requestedScope.livemode = true;
    const result = fault === 'missing-account' ? await replaySyntheticDiscovery({ ...fixture, accountRead: null }) : await collected(fixture);
    expect(result).toMatchObject({ ...noAuthority, syntheticReadTrace: [{ operation: 'SYNTHETIC_ACCOUNT_READ' }],
      collection: { coverage: 'NOT_EVALUATED', transcriptDigest: null, blockers: expect.arrayContaining(['DISCOVERY_NOT_AUTHORIZED']) } });
  });

  it('rejects an invalid requested scope before even a synthetic account read', async () => {
    const fixture = syntheticDiscoveryFixture(); fixture.requestedScope.formats = [];
    const result = await collected(fixture);
    expect(result.syntheticReadTrace).toEqual([]);
    expect(result.collection.blockers).toContain('INVALID_DISCOVERY_REQUEST');
  });

  it.each(['digest', 'projection'])('rejects changed final census %s without qualifying the transcript', async fault => {
    const fixture = syntheticDiscoveryFixture();
    if (fault === 'digest') fixture.localSnapshots[1].basisDigest = 'c'.repeat(64);
    if (fault === 'projection') fixture.localSnapshots[1].attempts[0].status = 'REVIEW';
    expect((await collected(fixture)).collection).toMatchObject({ coverage: 'NOT_EVALUATED', transcriptDigest: null,
      blockers: expect.arrayContaining(['LOCAL_BASIS_CHANGED_OR_UNAVAILABLE']) });
  });

  it('requires a complete initial local projection before reading session pages', async () => {
    const fixture = syntheticDiscoveryFixture(); fixture.localSnapshots[0].counts.attempts = 2;
    const result = await collected(fixture);
    expect(result.syntheticReadTrace).toHaveLength(2);
    expect(result.collection.blockers).toContain('LOCAL_PROJECTION_INCOMPLETE_OR_CONFLICTING');
  });

  it.each(['wrong-cursor', 'duplicate', 'account', 'mode', 'raw-payload', 'failed', 'missing', 'oversized'])
  ('retains incomplete coverage and redacts unsafe page %s', async fault => {
    const fixture = syntheticDiscoveryFixture();
    if (fault === 'wrong-cursor') fixture.pages[1].startingAfter = 'cs_wrong';
    if (fault === 'duplicate') fixture.pages[1].sessions[0].id = fixture.pages[0].sessions[0].id;
    if (fault === 'account') fixture.pages[1].accountId = 'acct_wrong';
    if (fault === 'mode') fixture.pages[1].livemode = true;
    if (fault === 'raw-payload') Object.assign(fixture.pages[1].sessions[0], { url: 'https://checkout.invalid/private-sentinel', customer_email: 'private-sentinel@example.invalid' });
    if (fault === 'failed') Object.assign(fixture.pages[1], { result: 'FAILED', error: 'private-sentinel' });
    if (fault === 'missing') fixture.pages.pop();
    if (fault === 'oversized') fixture.pages[1].sessions = Array.from({ length: 101 }, () => fixture.pages[1].sessions[0]);
    const result = await collected(fixture);
    expect(result.collection).toMatchObject({ coverage: 'INCOMPLETE', transcriptDigest: null });
    expect(JSON.stringify(result)).not.toMatch(/private-sentinel|customer_email|checkout\.invalid/);
    expect(result.syntheticReadTrace.at(-1)?.operation).toBe('SYNTHETIC_PAGE_READ');
  });

  it('refuses a nonterminal hundredth page without retry or final census read', async () => {
    const fixture = syntheticDiscoveryFixture(), page = fixture.pages[0];
    fixture.pages = Array.from({ length: 100 }, (_, index) => ({ ...page,
      startingAfter: index ? `cs_synthetic_${index - 1}` : null,
      sessions: [{ ...page.sessions[0], id: `cs_synthetic_${index}` }] }));
    const result = await collected(fixture);
    expect(result.collection.blockers).toContain('DISCOVERY_PAGE_LIMIT_EXCEEDED');
    expect(result.collection.transcriptDigest).toBeNull();
    expect(result.syntheticReadTrace.filter(step => step.operation === 'SYNTHETIC_PAGE_READ')).toHaveLength(100);
    expect(result.syntheticReadTrace.filter(step => step.operation === 'SYNTHETIC_LOCAL_READ')).toHaveLength(1);
  });

  it('does not accept hidden pages after a terminal page', async () => {
    const fixture = syntheticDiscoveryFixture(); fixture.pages[0].hasMore = false;
    const result = await replaySyntheticDiscovery(fixture);
    expect(result).toMatchObject({ ...noAuthority, status: 'NOT_REPLAYED', errorCode: 'TRAILING_SYNTHETIC_PAGES' });
    expect(result).not.toHaveProperty('collection');
  });

  it('never upgrades an empty terminal listing to absence or closure proof', async () => {
    const fixture = syntheticDiscoveryFixture(); fixture.pages = [{ ...fixture.pages[0], hasMore: false, sessions: [] }];
    expect((await collected(fixture)).collection).toMatchObject({ coverage: 'EMPTY', transcriptDigest: null,
      findings: [expect.objectContaining({ disposition: 'SESSION_NOT_LISTED' })],
      blockers: expect.arrayContaining(['EMPTY_LISTING_NOT_ABSENCE']) });
  });

  it.each(['expired-unpaid', 'complete-paid', 'wrong-amount'])('requires review for synthetic financial state %s', async state => {
    const fixture = syntheticDiscoveryFixture(), session = fixture.pages[1].sessions[0];
    if (state === 'complete-paid') { session.status = 'complete'; session.paymentStatus = 'paid'; }
    if (state === 'wrong-amount') session.amountMinor++;
    const result = await collected(fixture);
    expect(result.collection.findings[0].disposition).toBe(state === 'wrong-amount' ? 'IDENTITY_REVIEW_REQUIRED' : 'CANONICAL_REVIEW_REQUIRED');
    expect(result.remainingGates).toContain('Fresh scoped readiness review and separate explicit checkout release');
  });
});

function childProcess(args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', ...args], {
    // No inherited preload: exercise the harness's own guards and sanitization.
    env: { ...offlineTestEnvironment(), NODE_OPTIONS: '', STRIPE_SECRET_KEY: 'sk_live_never_used',
      STRIPE_ACCEPTANCE_SECRET_KEY: 'sk_test_never_used', DATABASE_URL: 'postgresql://remote.invalid/production',
      NEXTAUTH_URL: 'https://production.invalid' }, encoding: 'utf8', timeout: 15000,
  });
}
const cli = (args: string[]) => childProcess(['scripts/checkout-discovery-harness.mts', ...args]);
describe('standalone discovery CLI', () => {
  it('installs credential-file and transport guards even without a caller preload', () => {
    const child = childProcess(['--input-type=module', '-e', `
      await import('./scripts/checkout-discovery-harness.mts');
      const { readFileSync } = await import('node:fs');
      const { connect } = await import('node:net');
      for (const probe of [() => readFileSync('.env'), () => connect({ host: 'remote.invalid', port: 443 })]) {
        try { probe(); process.exitCode = 1; }
        catch (error) { console.log(JSON.stringify({ code: error.code, message: error.message })); }
      }
    `]);
    expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0); expect(child.stderr).toBe('');
    const errors = child.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    expect(errors).toEqual([
      { code: 'ENOENT', message: 'Credential files are unavailable during offline qualification.' },
      { code: 'TEST_EGRESS_BLOCKED', message: 'External network forbidden in isolated tests: remote.invalid' },
    ]);
  }, 20000);
  it.each(['--preflight', '--synthetic'])('runs %s safely despite inherited application/provider configuration', flag => {
    const child = cli([flag]);
    expect(child.error).toBeUndefined(); expect(child.status, child.stderr).toBe(0); expect(child.stderr).toBe('');
    expect(JSON.parse(child.stdout)).toMatchObject({ ...noAuthority,
      status: flag === '--preflight' ? 'OFFLINE_PREFLIGHT_ONLY' : 'SYNTHETIC_REHEARSAL_ONLY' });
    expect(child.stdout).not.toMatch(/sk_live|sk_test|postgresql|production\.invalid/);
  }, 20000);
  it('rejects execution and secret-bearing arguments without echoing them', () => {
    const child = cli(['--execute', '--secret-key', 'private-sentinel', '--input', '.env']);
    expect(child.error).toBeUndefined(); expect(child.status).toBe(1); expect(child.stdout).toBe('');
    expect(JSON.parse(child.stderr)).toMatchObject({ ...noAuthority, status: 'NOT_REPLAYED', errorCode: 'SYNTHETIC_ONLY_INVOCATION_REQUIRED' });
    expect(child.stderr).not.toMatch(/private-sentinel|sk_live|sk_test|postgresql|\.env/);
  }, 20000);
});
