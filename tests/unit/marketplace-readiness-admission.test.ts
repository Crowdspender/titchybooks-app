import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@prisma/client';
import * as deployment from '@/lib/marketplace/readiness-deployment';
import * as store from '@/lib/marketplace/readiness-store';
import type { ScopedReadinessGate } from '@/lib/marketplace/readiness-authority';
import { adminProductionJobs, listProductionJobs } from '@/lib/marketplace/production';
import * as publications from '@/lib/marketplace/publications';
import { evaluateMarketplaceAdmission, type MarketplaceControls } from '@/lib/marketplace/readiness';
import { readMarketplaceAdmission, requireMarketplaceProductionAdmission, requireMarketplaceQuoteAdmission,
  requireMarketplaceSalesAdmission } from '@/lib/marketplace/readiness-admission';
import { PERSONAL_USE_LICENSE } from '@/lib/marketplace/license';
import { pricingComponentFingerprints } from '@/lib/marketplace/pricing/profiles';
import { readinessHash, type ReadinessPolicyKind, type ReadinessScope } from '@/lib/marketplace/readiness-policy';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';
import { readinessFixture } from '../fixtures/readiness';

// Only this test module substitutes ready build capabilities. The application
// constant remains frozen/off and no deployment configuration is installed.
vi.mock('@/lib/marketplace/readiness', async original => ({ ...await original<typeof import('@/lib/marketplace/readiness')>(),
  MARKETPLACE_BUILD_CAPABILITIES: Object.freeze({ catalog: true, listings: true, checkout: true, production: true }) }));
const controls: MarketplaceControls = { catalogEnabled: true, listingsEnabled: true, checkoutEnabled: true, productionEnabled: true,
  releaseApprovedAt: new Date('2026-01-01T00:00:00Z'), releaseApprovedById: 'synthetic-admin', releaseReference: 'Synthetic only' };
const env = { MARKETPLACE_CHECKOUT_ENABLED: 'true', MARKETPLACE_PRODUCTION_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_synthetic', STRIPE_WEBHOOK_SECRET: 'whsec_synthetic',
  MARKETPLACE_STRIPE_ACCOUNT_ID: 'acct_synthetic', MARKETPLACE_STRIPE_MODE: 'test',
  MARKETPLACE_PRODUCTION_SECRET: 'synthetic-production-only-credential', CRON_SECRET: 'different-synthetic-secret' };
const capabilities = { catalog: true, listings: true, checkout: true, production: true };
const ready: ScopedReadinessGate = { ready: true, blockers: [] };
const gateInput = { controls, env, capabilities, now: new Date('2026-01-01T12:00:00Z') };
type PolicyContents = Partial<Record<ReadinessPolicyKind, unknown>>;
function txFixture(contents: PolicyContents = {}, onPolicyRead = () => {}) {
  const shutdown = new Map<string, bigint | null>([['DIGITAL', null], ['PHYSICAL', null]]);
  const events: string[] = [];
  const policyRows = Object.entries(contents).map(([kind, content]) => ({ id: `policy-${kind}`, environmentId: 'synthetic-local', kind, content }));
  const mock = { $executeRaw: vi.fn(async (parts: TemplateStringsArray) => { events.push(parts.join('')); return 1; }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join(''); events.push(sql);
      if (sql.includes('ReadinessAdmissionFence')) return (values[1] as string[]).map(scope => ({ scope }));
      if (sql.includes('CheckoutShutdownFence')) return (values[0] as string[]).filter(format => shutdown.has(format))
        .map(format => ({ format, incidentGeneration: shutdown.get(format) }));
      if (sql.includes('ReadinessPolicyVersion')) {
        onPolicyRead();
        return policyRows.filter(row => row.environmentId === values[0] && (values[1] as string[]).includes(row.id));
      }
      if (sql.includes('FulfillmentJob')) return [];
      return [{ id: 'marketplace' }];
    }),
    fulfillmentJob: { findMany: vi.fn(async () => []) },
    marketplaceControl: { findUnique: vi.fn(async () => controls) } };
  return { tx: mock as unknown as Prisma.TransactionClient, mock, events, policyRows, shutdown };
}
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(gateInput.now); for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers(); });

function installSynthetic(scope: 'DIGITAL_SALES' | 'PHYSICAL_SALES' | 'PRODUCTION' = 'DIGITAL_SALES') {
  const f = readinessFixture(scope);
  const authority = deployment.verifyReadinessDeploymentInput({ bootstrap: f.bootstrap,
    registry: f.signCustody(f.registry), checkpoint: f.signCustody(f.checkpoint), expected: [f.expected] }, f.now)!;
  expect(authority).not.toBeNull();
  vi.spyOn(deployment, 'loadReadinessDeploymentAuthority').mockReturnValue(authority);
  vi.spyOn(store, 'loadScopedReadinessBundle').mockResolvedValue(f.bundle);
  return f;
}

function installSyntheticQuotePolicies(scopes: ReadinessScope[], contents: PolicyContents) {
  const fixtures = scopes.map(scope => readinessFixture(scope, contents));
  const root = fixtures[0];
  const expected = fixtures.map(fixture => fixture.expected);
  const registry = { ...root.registry, operators: root.registry.operators.map(operator => ({ ...operator, scopes })),
    keys: [{ ...root.registry.keys[0], scopes, targetDigests: expected.map(value => value.targetDigest) }] };
  const checkpoint = { ...root.checkpoint, scopes: root.checkpoint.scopes.map(value => ({
    ...value, launchApprovalId: scopes.includes(value.scope) ? `launch-${value.scope}` : null,
  })) };
  const authority = deployment.verifyReadinessDeploymentInput({ bootstrap: root.bootstrap,
    registry: root.signCustody(registry), checkpoint: root.signCustody(checkpoint), expected }, root.now);
  expect(authority).not.toBeNull();
  vi.spyOn(deployment, 'loadReadinessDeploymentAuthority').mockReturnValue(authority);
  const bundles = fixtures.map(fixture => {
    const receipt = root.signReceipt(fixture.receiptBody);
    return { ...fixture.bundle, receipt, launch: { ...fixture.bundle.launch,
      id: `launch-${fixture.expected.scope}`, receiptDigest: readinessHash(receipt) } };
  });
  const load = vi.spyOn(store, 'loadScopedReadinessBundle').mockImplementation(async (_tx, basis) =>
    bundles.find(bundle => bundle.manifest.scope === basis.scope) ?? null);
  return { load, now: root.now };
}

describe('quote policy binding', () => {
  function commercialTerms(configuration = syntheticMarketplacePricing()): PolicyContents {
    return { ...Object.fromEntries(Object.entries(pricingComponentFingerprints(configuration)).map(([kind, hash]) =>
      [kind, { componentDigests: [hash] }])), DIGITAL_TERMS: { license: PERSONAL_USE_LICENSE } };
  }
  it('loads only the signed digital components and requires exact license text, not just a version', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    const { load } = installSyntheticQuotePolicies(['DIGITAL_SALES'], contents);
    const { tx, mock } = txFixture(contents);
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE);
    expect(load.mock.calls.map(call => call[1].scope)).toEqual(['DIGITAL_SALES']);
    expect(mock.$queryRaw.mock.calls.find(([sql]) => sql.join('').includes('ReadinessPolicyVersion'))?.slice(1)).toEqual([
      'synthetic-local', ['policy-DIGITAL_ECONOMICS', 'policy-DIGITAL_TERMS', 'policy-SHARED_ECONOMICS'],
    ]);
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, { ...PERSONAL_USE_LICENSE, text: 'Different terms' }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('admits exact mixed terms only with both sales grants and independent production readiness', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    const { load } = installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx, events } = txFixture(contents);
    await requireMarketplaceQuoteAdmission(tx, ['PHYSICAL', 'DIGITAL'], configuration, PERSONAL_USE_LICENSE);
    expect(load.mock.calls.map(call => call[1].scope)).toEqual(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION']);
    expect(events.filter(sql => sql.includes('ReadinessPolicyVersion'))).toHaveLength(2);
    load.mockImplementationOnce(async () => null);
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL', 'PHYSICAL'], configuration, PERSONAL_USE_LICENSE))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('suspends a mixed basket as a whole without affecting other sales formats or paid production', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx, events, shutdown } = txFixture(contents);
    shutdown.set('PHYSICAL', BigInt(1));
    const gates = await readMarketplaceAdmission(tx);
    expect(gates.PHYSICAL_SALES).toEqual({ ready: false, blockers: ['CHECKOUT_SUSPENDED'] });
    expect(gates.DIGITAL_SALES.ready).toBe(true);
    expect(gates.PRODUCTION.ready).toBe(true);
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL', 'PHYSICAL'], configuration, PERSONAL_USE_LICENSE))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    await expect(requireMarketplaceSalesAdmission(tx, ['PHYSICAL'])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE);
    const fenceReads = events.filter(sql => sql.includes('CheckoutShutdownFence')).length;
    await requireMarketplaceProductionAdmission(tx);
    expect(events.filter(sql => sql.includes('CheckoutShutdownFence'))).toHaveLength(fenceReads);
  });
  it('denies admission for a missing suspension fence and propagates a stale-snapshot error', async () => {
    installSynthetic();
    const { tx, mock, shutdown } = txFixture();
    shutdown.delete('DIGITAL');
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    const error = Object.assign(new Error('checkout cutover won'), { code: '40001' });
    const original = mock.$queryRaw.getMockImplementation()!;
    mock.$queryRaw.mockImplementation(async (query, ...values) => {
      if (query.join('').includes('CheckoutShutdownFence')) throw error;
      return original(query, ...values);
    });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'])).rejects.toBe(error);
  });
  it('rejects unreviewed shipping for physical and mixed quotes while leaving digital approval applicable', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx } = txFixture(contents);
    await requireMarketplaceQuoteAdmission(tx, ['PHYSICAL'], configuration, null);
    configuration.shipping.packagingCostPence++;
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE);
    await expect(requireMarketplaceQuoteAdmission(tx, ['PHYSICAL'], configuration, null)).rejects.toMatchObject({ status: 503 });
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL', 'PHYSICAL'], configuration, PERSONAL_USE_LICENSE)).rejects.toMatchObject({ status: 503 });
    // Payment issuance for accepted orders still checks current format authority,
    // without trying to rebind historical prices to current quote policies.
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL', 'PHYSICAL']);
    configuration.processing.fixedPence++;
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE)).rejects.toMatchObject({ status: 503 });
  });
  it('allows explicitly reviewed variants and rejects a price outside the signed document', async () => {
    const standard = syntheticMarketplacePricing(), promotion = syntheticMarketplacePricing();
    promotion.digital.promotionBps = 250;
    const contents = { ...commercialTerms(standard), DIGITAL_ECONOMICS: { componentDigests: [standard, promotion]
      .map(value => pricingComponentFingerprints(value).DIGITAL_ECONOMICS).sort() } };
    installSyntheticQuotePolicies(['DIGITAL_SALES'], contents);
    const { tx } = txFixture(contents);
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], standard, PERSONAL_USE_LICENSE);
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], promotion, PERSONAL_USE_LICENSE);
    promotion.digital.promotionBps++;
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], promotion, PERSONAL_USE_LICENSE)).rejects.toMatchObject({ status: 503 });
  });
  it.each(['absent', 'tampered', 'malformed', 'wrong-kind', 'wrong-environment'] as const)(
    'fails closed on %s retained policy content even with a valid scoped grant', async change => {
      const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
      if (change === 'malformed') {
        const fingerprint = pricingComponentFingerprints(configuration).DIGITAL_ECONOMICS;
        contents.DIGITAL_ECONOMICS = { componentDigests: [fingerprint, fingerprint] };
      }
      installSyntheticQuotePolicies(['DIGITAL_SALES'], contents);
      const { tx, policyRows } = txFixture(contents);
      const index = policyRows.findIndex(row => row.kind === 'DIGITAL_ECONOMICS');
      if (change === 'absent') policyRows.splice(index, 1);
      if (change === 'tampered') policyRows[index].content = { ...(policyRows[index].content as object), added: true };
      if (change === 'wrong-kind') policyRows[index].kind = 'SHIPPING';
      if (change === 'wrong-environment') policyRows[index].environmentId = 'other-target';
      await requireMarketplaceSalesAdmission(tx, ['DIGITAL']);
      await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE)).rejects.toMatchObject({ status: 503 });
    });
  it('rechecks freshness after policy reads and propagates serialization failures', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    const { now } = installSyntheticQuotePolicies(['DIGITAL_SALES'], contents);
    const error = Object.assign(new Error('obsolete snapshot'), { code: '40001' });
    const stale = txFixture(contents, () => vi.setSystemTime(now + 20000));
    await expect(requireMarketplaceQuoteAdmission(stale.tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE)).rejects.toMatchObject({ status: 503 });
    vi.setSystemTime(now);
    const failed = txFixture(contents, () => { throw error; });
    await expect(requireMarketplaceQuoteAdmission(failed.tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE)).rejects.toBe(error);
  });
});

describe('scope composition', () => {
  it('permits digital without physical authority, production controls or a printer credential', () => {
    const gates = evaluateMarketplaceAdmission({ ...gateInput, controls: { ...controls, productionEnabled: false },
      env: { ...env, MARKETPLACE_PRODUCTION_SECRET: '' }, scoped: { DIGITAL_SALES: ready } });
    expect(gates.DIGITAL_SALES).toEqual(ready); expect(gates.PHYSICAL_SALES.ready).toBe(false); expect(gates.PRODUCTION.ready).toBe(false);
  });
  it('requires fulfillment authority for physical sales, without requiring digital sales', () => {
    expect(evaluateMarketplaceAdmission({ ...gateInput, scoped: { PHYSICAL_SALES: ready } }).PHYSICAL_SALES.blockers).toContain('FULFILLMENT_NOT_READY');
    const gates = evaluateMarketplaceAdmission({ ...gateInput, scoped: { PHYSICAL_SALES: ready, PRODUCTION: ready } });
    expect(gates.PHYSICAL_SALES).toEqual(ready); expect(gates.DIGITAL_SALES.ready).toBe(false);
  });
  it('can fulfill existing paid obligations with both new-sales grants and checkout disabled', () => {
    const gates = evaluateMarketplaceAdmission({ ...gateInput, controls: { ...controls, checkoutEnabled: false },
      env: { ...env, MARKETPLACE_CHECKOUT_ENABLED: 'false', STRIPE_SECRET_KEY: '' }, scoped: { PRODUCTION: ready } });
    expect(gates.PRODUCTION).toEqual(ready); expect(gates.DIGITAL_SALES.ready).toBe(false); expect(gates.PHYSICAL_SALES.ready).toBe(false);
  });
  it('does not accept empty blockers as a grant or erase scoped revocation', () => {
    const gates = evaluateMarketplaceAdmission({ ...gateInput, scoped: {
      DIGITAL_SALES: { ready: false, blockers: [] }, PHYSICAL_SALES: { ready: false, blockers: ['APPROVAL_REVOKED'] }, PRODUCTION: ready } });
    expect(gates.DIGITAL_SALES.blockers).toContain('TECHNICAL_EVIDENCE_REJECTED');
    expect(gates.PHYSICAL_SALES.blockers).toContain('APPROVAL_REVOKED');
  });
  it('cannot activate the real build through any synthetic grant or environment flag', async () => {
    const actual = await vi.importActual<typeof import('@/lib/marketplace/readiness')>('@/lib/marketplace/readiness');
    expect(Object.isFrozen(actual.MARKETPLACE_BUILD_CAPABILITIES)).toBe(true);
    const gates = actual.evaluateMarketplaceAdmission({ ...gateInput, capabilities: actual.MARKETPLACE_BUILD_CAPABILITIES,
      scoped: { DIGITAL_SALES: ready, PHYSICAL_SALES: ready, PRODUCTION: ready } });
    for (const gate of Object.values(gates)) { expect(gate.ready).toBe(false); expect(gate.blockers).toContain('BUILD_NOT_READY'); }
  });
});

describe('independent deployment authority input', () => {
  function inputFixture() {
    const f = readinessFixture();
    return { f, input: { bootstrap: f.bootstrap, registry: f.signCustody(f.registry),
      checkpoint: f.signCustody(f.checkpoint), expected: [f.expected] } };
  }
  it('verifies public material without installing authority and retains an immutable detached snapshot', () => {
    const { f, input } = inputFixture();
    const authority = deployment.verifyReadinessDeploymentInput(input, f.now)!;
    expect(authority).not.toBeNull(); expect(Object.isFrozen(authority)).toBe(true);
    expect(Object.isFrozen(authority.trust)).toBe(true); expect(Object.isFrozen(authority.expected)).toBe(true);
    expect(Object.isFrozen(authority.expected.DIGITAL_SALES?.references[0])).toBe(true);
    input.expected[0].references[0].policyId = 'mutated';
    expect(authority.expected.DIGITAL_SALES?.references[0].policyId).not.toBe('mutated');
    expect(deployment.loadReadinessDeploymentAuthority(f.now)).toBeNull();
  });
  it.each(['duplicate', 'epoch', 'environment', 'dependency', 'unsigned', 'single-custodian', 'rollback', 'extra'])(
    'rejects %s input without accepting an administrator override', kind => {
      const { f, input } = inputFixture();
      const raw: Record<string, unknown> = input;
      if (kind === 'duplicate') input.expected.push(structuredClone(f.expected));
      if (kind === 'epoch') input.expected[0].recoveryEpoch = 'wrong-epoch';
      if (kind === 'environment') input.expected[0].environmentId = 'wrong-target';
      if (kind === 'dependency') input.expected[0].references[0].policyId = 'unapproved-policy';
      if (kind === 'unsigned') raw.registry = f.registry;
      if (kind === 'single-custodian') input.checkpoint.signatures.pop();
      if (kind === 'rollback') input.bootstrap.minimumCheckpointSequence = 11;
      if (kind === 'extra') raw.adminOverride = true;
      expect(deployment.verifyReadinessDeploymentInput(raw, f.now)).toBeNull();
    });
  it('requires one application release across independent scopes', () => {
    const { f, input } = inputFixture(); const physical = readinessFixture('PHYSICAL_SALES');
    input.expected.push({ ...physical.expected, releaseDigest: 'a'.repeat(64) });
    expect(deployment.verifyReadinessDeploymentInput(input, f.now)).toBeNull();
  });
  it.each([NaN, Infinity, 0, 0.5])('rejects an invalid evaluation clock %s', now => {
    const { input } = inputFixture();
    expect(deployment.verifyReadinessDeploymentInput(input, now)).toBeNull();
  });
  it('rejects stale, cyclic, accessor-bearing, and non-JSON inputs', () => {
    const { f, input } = inputFixture();
    expect(deployment.verifyReadinessDeploymentInput(input, f.now + 60000)).toBeNull();
    const cyclic: Record<string, unknown> = {}; cyclic.self = cyclic;
    const getter = vi.fn(() => input.bootstrap);
    const accessor = Object.defineProperty({}, 'bootstrap', { enumerable: true, get: getter });
    for (const raw of [null, undefined, new Date(), { ...input, extra: BigInt(1) }, cyclic, accessor]) {
      expect(deployment.verifyReadinessDeploymentInput(raw, f.now)).toBeNull();
    }
    expect(getter).not.toHaveBeenCalled();
  });
});

describe('fenced server-owned admission', () => {
  it('fails closed with no deployment authority and never loads database evidence as a trust root', async () => {
    const { tx } = txFixture(); const load = vi.spyOn(store, 'loadScopedReadinessBundle');
    expect((await readMarketplaceAdmission(tx)).DIGITAL_SALES.blockers).toContain('TRUST_UNAVAILABLE');
    expect(load).not.toHaveBeenCalled();
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('loads only digital evidence for a digital basket and locks configuration before controls', async () => {
    const f = installSynthetic(); const { tx, events } = txFixture();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL', 'DIGITAL']);
    expect(events[0]).toContain('741010, 1'); expect(events[1]).toContain('MarketplaceControl');
    const calls = vi.mocked(store.loadScopedReadinessBundle).mock.calls;
    expect(calls).toHaveLength(1); expect(calls[0][1]).toEqual(f.expected);
  });
  it.each([{ formats: ['PHYSICAL'] as const }, { formats: ['DIGITAL', 'PHYSICAL'] as const }])(
    'rejects crafted $formats when only digital authority exists', async ({ formats }) => {
      installSynthetic(); const { tx } = txFixture();
      await expect(requireMarketplaceSalesAdmission(tx, formats)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    });
  it('deduplicates large valid baskets without widening the accepted format vocabulary', async () => {
    installSynthetic(); const { tx } = txFixture();
    await requireMarketplaceSalesAdmission(tx, Array(1000).fill('DIGITAL'));
    expect(store.loadScopedReadinessBundle).toHaveBeenCalledTimes(1);
    await expect(requireMarketplaceSalesAdmission(tx, Array(1001).fill('DIGITAL')))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(store.loadScopedReadinessBundle).toHaveBeenCalledTimes(1);
  });
  it('does not infer production readiness from a physical sales approval', async () => {
    installSynthetic('PHYSICAL_SALES'); const { tx } = txFixture();
    await expect(requireMarketplaceSalesAdmission(tx, ['PHYSICAL'])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('checks production on its own without reading either sales grant', async () => {
    installSynthetic('PRODUCTION'); const { tx } = txFixture();
    await requireMarketplaceProductionAdmission(tx);
    expect(vi.mocked(store.loadScopedReadinessBundle).mock.calls.map(call => call[1].scope)).toEqual(['PRODUCTION']);
  });
  it('requires the applicable derived row fence, not just a fresh clock after advisory waits', async () => {
    installSynthetic(); const { tx, mock } = txFixture();
    mock.$queryRaw.mockImplementation(async (query: TemplateStringsArray) =>
      query.join('').includes('ReadinessAdmissionFence') ? [] : [{ id: 'marketplace' }]);
    expect((await readMarketplaceAdmission(tx, ['DIGITAL_SALES'])).DIGITAL_SALES.blockers).toContain('TRUST_UNAVAILABLE');
    expect(store.loadScopedReadinessBundle).not.toHaveBeenCalled();
  });
  it('never catches an obsolete-snapshot serialization failure to grant admission', async () => {
    installSynthetic(); const { tx, mock } = txFixture();
    const error = Object.assign(new Error('obsolete snapshot'), { code: '40001' });
    mock.$queryRaw.mockImplementation(async (query: TemplateStringsArray) => {
      if (query.join('').includes('ReadinessAdmissionFence')) throw error;
      return [{ id: 'marketplace' }];
    });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'])).rejects.toBe(error);
    expect(store.loadScopedReadinessBundle).not.toHaveBeenCalled();
  });
  it('serves production requirements under only production authority with checkout disabled', async () => {
    installSynthetic('PRODUCTION'); vi.stubEnv('MARKETPLACE_CHECKOUT_ENABLED', 'false');
    const { tx } = txFixture();
    expect(await listProductionJobs(tx)).toMatchObject({ items: [], executionAuthorized: false });
    expect(vi.mocked(store.loadScopedReadinessBundle).mock.calls.map(call => call[1].scope)).toEqual(['PRODUCTION', 'PRODUCTION']);
  });
  it('acquires configuration before administrator role locks for production reads', async () => {
    installSynthetic('PRODUCTION'); const { tx } = txFixture();
    const role = vi.spyOn(publications, 'requirePublicationAdmin').mockResolvedValue();
    await adminProductionJobs(tx, 'synthetic-admin', {});
    expect(vi.mocked(tx.$executeRaw).mock.invocationCallOrder[0]).toBeLessThan(role.mock.invocationCallOrder[0]);
  });
  it('rechecks production expiry after the final queue read before returning requirements', async () => {
    const f = installSynthetic('PRODUCTION'); const { tx, mock } = txFixture();
    mock.fulfillmentJob.findMany.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(f.now + 20000)); return [];
    });
    await expect(listProductionJobs(tx)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('rejects a revoked grant without rewriting orders or making provider calls', async () => {
    const f = installSynthetic(); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockResolvedValue({ ...f.bundle, revokedLaunchApprovalIds: [f.bundle.launch.id] });
    const gates = await readMarketplaceAdmission(tx, ['DIGITAL_SALES']);
    expect(gates.DIGITAL_SALES.blockers).toEqual(['APPROVAL_REVOKED']);
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(vi.mocked(tx.$executeRaw).mock.calls.every(call => (call[0] as TemplateStringsArray).join('').includes('pg_advisory_xact_lock'))).toBe(true);
  });
  it('rechecks report/approval and registry freshness after database waits', async () => {
    const f = installSynthetic(); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(f.now + 20000)); return f.bundle;
    });
    expect((await readMarketplaceAdmission(tx, ['DIGITAL_SALES'])).DIGITAL_SALES.blockers).toContain('APPROVAL_EXPIRED');
    vi.setSystemTime(new Date(f.now + 60000));
    expect((await readMarketplaceAdmission(tx, ['DIGITAL_SALES'])).DIGITAL_SALES.blockers).toContain('TRUST_UNAVAILABLE');
  });
  it('blocks missing/corrupt evidence without exposing raw failure details', async () => {
    installSynthetic(); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockRejectedValueOnce(new Error('private provider payload'));
    const gates = await readMarketplaceAdmission(tx, ['DIGITAL_SALES']);
    expect(gates.DIGITAL_SALES.blockers).toEqual(['TECHNICAL_EVIDENCE_REJECTED']);
    expect(JSON.stringify(gates)).not.toContain('private provider payload');
  });
  it.each([{ formats: [] }, { formats: ['PRODUCTION'] }, { formats: ['DIGITAL', 'INVALID'] }])(
    'rejects invalid format vectors $formats before database work', async ({ formats }) => {
      const { tx } = txFixture();
      await expect(requireMarketplaceSalesAdmission(tx, formats as never)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
});
