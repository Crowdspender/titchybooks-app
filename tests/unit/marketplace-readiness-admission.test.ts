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

// Custody-chain composition for the scopes this build does not authorise, and
// the pure gate composition underneath it.
//
// Only this test module substitutes ready build capabilities. The application
// constant remains frozen and the launch record's authorised-scope set stays
// real, so the structural refusal of physical sales and production is asserted
// here rather than mocked away.
//
// The launch evidence itself is stubbed because this file is about composition,
// not about the record's pricing binding: the real `digitalLaunchEvidence` and
// its digest comparison are exercised unmocked in
// tests/unit/marketplace-launch-admission.test.ts. `LAUNCH_AUTHORIZED_SCOPES`
// and `digitalScopeGate` are deliberately NOT stubbed.
vi.mock('@/lib/marketplace/readiness', async original => ({ ...await original<typeof import('@/lib/marketplace/readiness')>(),
  MARKETPLACE_BUILD_CAPABILITIES: Object.freeze({ catalog: true, listings: true, checkout: true, production: true }) }));
const launchEvidence = vi.hoisted(() => ({
  authorityVerified: true,
  retentionVerified: true,
  commercialConfigurationApproved: true,
  approvedListingDigests: ['a'.repeat(64)],
  blockers: [] as string[],
}));
vi.mock('@/lib/marketplace/launch-authority', async () => {
  const actual = await vi.importActual<typeof import('@/lib/marketplace/launch-authority')>('@/lib/marketplace/launch-authority');
  return { ...actual, digitalLaunchEvidence: vi.fn(async () => ({ ...launchEvidence })) };
});
const LISTING = 'a'.repeat(64);
const ALL_SCOPES: readonly ReadinessScope[] = ['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'];
const controls: MarketplaceControls = { catalogEnabled: true, listingsEnabled: true, checkoutEnabled: true, productionEnabled: true,
  releaseApprovedAt: new Date('2026-01-01T00:00:00Z'), releaseApprovedById: 'synthetic-admin', releaseReference: 'Synthetic only' };
const env = { MARKETPLACE_CHECKOUT_ENABLED: 'true', MARKETPLACE_PRODUCTION_ENABLED: 'true',
  STRIPE_SECRET_KEY: 'sk_test_synthetic', STRIPE_WEBHOOK_SECRET: 'whsec_synthetic',
  MARKETPLACE_STRIPE_ACCOUNT_ID: 'acct_synthetic', MARKETPLACE_STRIPE_MODE: 'test',
  MARKETPLACE_PRODUCTION_SECRET: 'synthetic-production-only-credential', CRON_SECRET: 'different-synthetic-secret' };
const capabilities = { catalog: true, listings: true, checkout: true, production: true };
const ready: ScopedReadinessGate = { ready: true, blockers: [] };
const evidence = { commercialConfigurationApproved: true, storageRetentionVerified: true };
// `authorizedScopes` is explicit here so the pure composition below keeps
// exercising all three scopes; the real build boundary is asserted separately.
const gateInput = { controls, env, capabilities, now: new Date('2026-01-01T12:00:00Z'), evidence,
  authorizedScopes: ALL_SCOPES };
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

describe('quote policy binding for scopes outside the launch authority', () => {
  function commercialTerms(configuration = syntheticMarketplacePricing()): PolicyContents {
    return { ...Object.fromEntries(Object.entries(pricingComponentFingerprints(configuration)).map(([kind, hash]) =>
      [kind, { componentDigests: [hash] }])), DIGITAL_TERMS: { license: PERSONAL_USE_LICENSE } };
  }
  it('still reads the signed physical components, then refuses because the build does not authorise them', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    const { load } = installSyntheticQuotePolicies(['PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx, mock } = txFixture(contents);
    // The custody chain is live for physical sales: its evidence is loaded and
    // its policy content is read. The build boundary then refuses the scope.
    await expect(requireMarketplaceQuoteAdmission(tx, ['PHYSICAL'], configuration, null, [LISTING]))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(load.mock.calls.map(call => call[1].scope)).toEqual(['PHYSICAL_SALES', 'PRODUCTION']);
    expect(mock.$queryRaw.mock.calls.some(([sql]) => sql.join('').includes('ReadinessPolicyVersion'))).toBe(true);
  });
  it('never consults the custody chain for digital sales, which the launch record authorises', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    const { load } = installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx } = txFixture(contents);
    await requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], configuration, PERSONAL_USE_LICENSE, [LISTING]);
    expect(load).not.toHaveBeenCalled();
  });
  it('refuses a digital basket whose listing is not on the record allowlist', async () => {
    installSyntheticQuotePolicies(['DIGITAL_SALES'], commercialTerms());
    const { tx } = txFixture(commercialTerms());
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], syntheticMarketplacePricing(), PERSONAL_USE_LICENSE,
      ['b'.repeat(64)])).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    await expect(requireMarketplaceQuoteAdmission(tx, ['DIGITAL'], syntheticMarketplacePricing(), PERSONAL_USE_LICENSE, []))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('suspends a sales format as a whole and never gates paid production on it', async () => {
    const configuration = syntheticMarketplacePricing(), contents = commercialTerms(configuration);
    installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], contents);
    const { tx, events, shutdown } = txFixture(contents);
    shutdown.set('DIGITAL', BigInt(1));
    const gates = await readMarketplaceAdmission(tx);
    expect(gates.DIGITAL_SALES.blockers).toContain('CHECKOUT_SUSPENDED');
    expect(gates.DIGITAL_SALES.ready).toBe(false);
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    const fenceReads = events.filter(sql => sql.includes('CheckoutShutdownFence')).length;
    // Production is outside this build's scope boundary, so it is refused, and
    // the refusal is decided without consulting the sales suspension fence at all.
    await expect(requireMarketplaceProductionAdmission(tx)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(events.filter(sql => sql.includes('CheckoutShutdownFence'))).toHaveLength(fenceReads);
  });
  it('denies admission for a missing suspension fence and propagates a stale-snapshot error', async () => {
    installSynthetic();
    const { tx, mock, shutdown } = txFixture();
    shutdown.delete('DIGITAL');
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    const error = Object.assign(new Error('checkout cutover won'), { code: '40001' });
    const original = mock.$queryRaw.getMockImplementation()!;
    mock.$queryRaw.mockImplementation(async (query, ...values) => {
      if (query.join('').includes('CheckoutShutdownFence')) throw error;
      return original(query, ...values);
    });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null })).rejects.toBe(error);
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
  it('refuses every scope this build did not authorise, whatever else is satisfied', async () => {
    const actual = await vi.importActual<typeof import('@/lib/marketplace/readiness')>('@/lib/marketplace/readiness');
    expect(Object.isFrozen(actual.MARKETPLACE_BUILD_CAPABILITIES)).toBe(true);
    expect(actual.MARKETPLACE_BUILD_CAPABILITIES.production).toBe(false);
    const gates = actual.evaluateMarketplaceAdmission({ ...gateInput, capabilities: actual.MARKETPLACE_BUILD_CAPABILITIES,
      authorizedScopes: ['DIGITAL_SALES'], scoped: { DIGITAL_SALES: ready, PHYSICAL_SALES: ready, PRODUCTION: ready } });
    expect(gates.PHYSICAL_SALES.ready).toBe(false);
    expect(gates.PHYSICAL_SALES.blockers).toEqual(expect.arrayContaining(['BUILD_NOT_READY', 'FULFILLMENT_NOT_READY']));
    expect(gates.PRODUCTION).toEqual({ ready: false, blockers: ['BUILD_NOT_READY'] });
    expect(gates.DIGITAL_SALES.blockers).not.toContain('BUILD_NOT_READY');
  });
  it('refuses sales when the launch record cannot be verified', async () => {
    // The gate must not admit on an assertion. readAdmission must source its
    // evidence from digitalLaunchEvidence and pass it through: with every other
    // input ready and the record unverifiable, the sales path must refuse.
    installSynthetic();
    const { tx } = txFixture();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null });
    launchEvidence.authorityVerified = false;
    launchEvidence.retentionVerified = false;
    launchEvidence.commercialConfigurationApproved = false;
    try {
      const gates = await readMarketplaceAdmission(tx, ['DIGITAL_SALES']);
      expect(gates.DIGITAL_SALES.ready).toBe(false);
      expect(gates.DIGITAL_SALES.blockers).toEqual(expect.arrayContaining([
        'COMMERCIAL_CONFIGURATION_UNAPPROVED', 'STORAGE_RETENTION_UNVERIFIED',
      ]));
      await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    } finally {
      launchEvidence.authorityVerified = true;
      launchEvidence.retentionVerified = true;
      launchEvidence.commercialConfigurationApproved = true;
    }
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
  it('refuses every sale when the launch record cannot be verified and never loads custody evidence as a trust root', async () => {
    launchEvidence.authorityVerified = false;
    const { tx } = txFixture(); const load = vi.spyOn(store, 'loadScopedReadinessBundle');
    try {
      expect((await readMarketplaceAdmission(tx)).DIGITAL_SALES.blockers).toContain('TRUST_UNAVAILABLE');
      expect(load).not.toHaveBeenCalled();
      await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    } finally { launchEvidence.authorityVerified = true; }
  });
  it('locks configuration before controls and before any pricing read', async () => {
    installSynthetic(); const { tx, events } = txFixture();
    await requireMarketplaceSalesAdmission(tx, ['DIGITAL', 'DIGITAL'], { code: null });
    expect(events[0]).toContain('741010, 1'); expect(events[1]).toContain('MarketplaceControl');
  });
  it.each([{ formats: ['PHYSICAL'] as const }, { formats: ['DIGITAL', 'PHYSICAL'] as const }])(
    'rejects crafted $formats even with full custody authority installed', async ({ formats }) => {
      installSyntheticQuotePolicies(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'], {});
      const { tx } = txFixture();
      await expect(requireMarketplaceSalesAdmission(tx, formats, { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    });
  it('deduplicates large valid baskets without widening the accepted format vocabulary', async () => {
    installSynthetic(); const { tx } = txFixture();
    await requireMarketplaceSalesAdmission(tx, Array(1000).fill('DIGITAL'), { code: null });
    await expect(requireMarketplaceSalesAdmission(tx, Array(1001).fill('DIGITAL'), { code: null }))
      .rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
  });
  it('checks production on its own without reading either sales grant', async () => {
    installSynthetic('PRODUCTION'); const { tx } = txFixture();
    await expect(requireMarketplaceProductionAdmission(tx)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(vi.mocked(store.loadScopedReadinessBundle).mock.calls.map(call => call[1].scope)).toEqual(['PRODUCTION']);
  });
  it('never catches an obsolete-snapshot serialization failure to grant admission', async () => {
    installSynthetic(); const { tx, mock } = txFixture();
    const error = Object.assign(new Error('obsolete snapshot'), { code: '40001' });
    mock.$queryRaw.mockImplementation(async (query: TemplateStringsArray) => {
      if (query.join('').includes('CheckoutShutdownFence')) throw error;
      return [{ id: 'marketplace' }];
    });
    await expect(requireMarketplaceSalesAdmission(tx, ['DIGITAL'], { code: null })).rejects.toBe(error);
    expect(store.loadScopedReadinessBundle).not.toHaveBeenCalled();
  });
  it('refuses production reads in this build without consulting the sales grant', async () => {
    installSynthetic('PRODUCTION'); vi.stubEnv('MARKETPLACE_CHECKOUT_ENABLED', 'false');
    const { tx } = txFixture();
    await expect(listProductionJobs(tx)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    // Only the production custody scope is loaded, and no queue row is read.
    expect(vi.mocked(store.loadScopedReadinessBundle).mock.calls.map(call => call[1].scope)).toEqual(['PRODUCTION']);
    expect(tx.fulfillmentJob.findMany).not.toHaveBeenCalled();
  });
  it('refuses production reads before taking any administrator role lock', async () => {
    installSynthetic('PRODUCTION'); const { tx, events } = txFixture();
    const role = vi.spyOn(publications, 'requirePublicationAdmin').mockResolvedValue();
    await expect(adminProductionJobs(tx, 'synthetic-admin', {})).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    // The configuration fence is still taken first, and the build boundary refuses
    // the read before an administrator role lock is ever reached.
    expect(events[0]).toContain('741010, 1');
    expect(role).not.toHaveBeenCalled();
  });
  it('never reads a production queue row while this build refuses production', async () => {
    const f = installSynthetic('PRODUCTION'); const { tx, mock } = txFixture();
    mock.fulfillmentJob.findMany.mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(f.now + 20000)); return [];
    });
    await expect(listProductionJobs(tx)).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(mock.fulfillmentJob.findMany).not.toHaveBeenCalled();
  });
  it('rejects a revoked custody grant without rewriting orders or making provider calls', async () => {
    const f = installSynthetic('PHYSICAL_SALES'); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockResolvedValue({ ...f.bundle, revokedLaunchApprovalIds: [f.bundle.launch.id] });
    const gates = await readMarketplaceAdmission(tx, ['PHYSICAL_SALES']);
    expect(gates.PHYSICAL_SALES.blockers).toContain('APPROVAL_REVOKED');
    expect(gates.PHYSICAL_SALES.blockers).toContain('BUILD_NOT_READY');
    await expect(requireMarketplaceSalesAdmission(tx, ['PHYSICAL'], { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
    expect(vi.mocked(tx.$executeRaw).mock.calls.every(call => (call[0] as TemplateStringsArray).join('').includes('pg_advisory_xact_lock'))).toBe(true);
  });
  it('rechecks report/approval and registry freshness after database waits', async () => {
    const f = installSynthetic('PHYSICAL_SALES'); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockImplementationOnce(async () => {
      vi.setSystemTime(new Date(f.now + 20000)); return f.bundle;
    });
    expect((await readMarketplaceAdmission(tx, ['PHYSICAL_SALES'])).PHYSICAL_SALES.blockers).toContain('APPROVAL_EXPIRED');
  });
  it('blocks missing/corrupt evidence without exposing raw failure details', async () => {
    installSynthetic('PHYSICAL_SALES'); const { tx } = txFixture();
    vi.mocked(store.loadScopedReadinessBundle).mockRejectedValueOnce(new Error('private provider payload'));
    const gates = await readMarketplaceAdmission(tx, ['PHYSICAL_SALES']);
    expect(gates.PHYSICAL_SALES.blockers).toContain('TECHNICAL_EVIDENCE_REJECTED');
    expect(JSON.stringify(gates)).not.toContain('private provider payload');
  });
  it.each([{ formats: [] }, { formats: ['PRODUCTION'] }, { formats: ['DIGITAL', 'INVALID'] }])(
    'rejects invalid format vectors $formats before database work', async ({ formats }) => {
      const { tx } = txFixture();
      await expect(requireMarketplaceSalesAdmission(tx, formats as never, { code: null })).rejects.toMatchObject({ code: 'MARKETPLACE_UNAVAILABLE' });
      expect(tx.$executeRaw).not.toHaveBeenCalled();
    });
});
