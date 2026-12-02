import { describe, expect, it, vi } from 'vitest';
import type { Prisma, PricingProfileVersion } from '@prisma/client';
import { canonicalJson, digest } from '@/lib/pricing/offer';
import { readinessCanonicalJson } from '@/lib/marketplace/readiness-policy';
import { activatePricingVersion, activationInputSchema, pricingActivationEvidence, pricingChangeImpact, pricingComponentFingerprints,
  pricingDependencyVector, requirePricingDependencyMatch } from '@/lib/marketplace/pricing/profiles';
import { activationScenarios, maximumAdditionalDiscount, presetLines, SIMULATION_PRESETS, simulatePresets, simulateRanges } from '@/lib/marketplace/pricing/simulation';
import { calculateMarketplace } from '@/lib/marketplace/pricing/engine';
import { selectPricingProfile, validateProfileSelection, type SelectableProfile } from '@/lib/marketplace/pricing/selection';
import { pricingInput, pricingLine, syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';

const standard: SelectableProfile = { id: 'standard', versionId: 'standard-v1', kind: 'STANDARD', enabled: true, code: null, startsAt: null, endsAt: null };
const automatic: SelectableProfile = { id: 'summer', versionId: 'summer-v1', kind: 'AUTOMATIC', enabled: true, code: null, startsAt: '2026-06-01T00:00:00Z', endsAt: '2026-07-01T00:00:00Z' };
const coded: SelectableProfile = { id: 'code', versionId: 'code-v1', kind: 'CODE', enabled: true, code: 'SUMMER', startsAt: automatic.startsAt, endsAt: automatic.endsAt };

describe('single-profile selection', () => {
  it.each([['2026-05-31T23:59:59.999Z', 'standard'], ['2026-06-01T00:00:00Z', 'summer'], ['2026-06-30T23:59:59.999Z', 'summer'], ['2026-07-01T00:00:00Z', 'standard']])('uses [start,end) at %s', (at, expected) => {
    expect(selectPricingProfile([standard, automatic], null, new Date(at)).profile.id).toBe(expected);
  });
  it('prioritizes a valid code without stacking and shortens previews at expiry', () => {
    const result = selectPricingProfile([standard, automatic, coded], ' summer ', new Date('2026-06-30T23:59:00Z'));
    expect(result.profile.id).toBe('code'); expect(result.previewExpiresAt).toBe('2026-07-01T00:00:00.000Z');
    expect(selectPricingProfile([standard], null, new Date('2026-01-01T00:00:00Z')).previewExpiresAt).toBe('2026-01-01T00:10:00.000Z');
  });
  it('expires a Standard preview when the next automatic schedule starts', () => {
    const result = selectPricingProfile([standard, automatic], null, new Date('2026-05-31T23:59:00Z'));
    expect(result.profile.id).toBe('standard');
    expect(result.previewExpiresAt).toBe('2026-06-01T00:00:00.000Z');
  });
  it.each(['UNKNOWN', '<SCRIPT>', 'ÜBER', 'A'.repeat(41)])('rejects invalid code %s without falling back', code => {
    expect(() => selectPricingProfile([standard, automatic, coded], code, new Date('2026-06-15T00:00:00Z'))).toThrow(/invalid or expired/);
  });
  it('rejects expired or disabled codes and invalid evaluation times', () => {
    expect(() => selectPricingProfile([standard, coded], 'SUMMER', new Date('2026-07-01T00:00:00Z'))).toThrow();
    expect(() => selectPricingProfile([standard, { ...coded, enabled: false }], 'SUMMER', new Date('2026-06-15T00:00:00Z'))).toThrow();
    expect(() => selectPricingProfile([standard], null, new Date('invalid'))).toThrow();
  });
  it('rejects overlapping schedules under validation but accepts adjacent intervals', () => {
    const next = { ...automatic, id: 'next', versionId: 'next-v1', startsAt: automatic.endsAt, endsAt: '2026-08-01T00:00:00Z' };
    expect(validateProfileSelection([standard, automatic, next])).toHaveLength(3);
    expect(() => validateProfileSelection([standard, automatic, { ...next, startsAt: '2026-06-30T23:59:59Z' }])).toThrow();
    expect(validateProfileSelection([standard, automatic, { ...next, startsAt: automatic.startsAt, enabled: false }])).toHaveLength(3);
  });
  it('requires one Standard, unique code/profile identities, and valid schedule definitions', () => {
    for (const profiles of [[automatic], [standard, standard], [standard, coded, { ...coded, id: 'another', versionId: 'another-v1' }],
      [{ ...standard, startsAt: automatic.startsAt }], [standard, { ...automatic, startsAt: null }], [standard, { ...automatic, endsAt: automatic.startsAt }]]) {
      expect(() => validateProfileSelection(profiles)).toThrow();
    }
  });
});

describe('format-scoped activation qualification', () => {
  const activation = (formats: string[] = ['DIGITAL']) => ({ expectedRevision: 1, versionId: 'synthetic-v1', formats,
    destinations: [], reason: 'Synthetic arithmetic qualification only', acknowledgeWarnings: true,
    acknowledgeManualQuotes: true, hardLimitOverrideReason: null });
  function version(configuration = syntheticMarketplacePricing()) {
    return { id: 'synthetic-v1', configuration, configurationDigest: digest(configuration) } as unknown as PricingProfileVersion;
  }
  it.each([undefined, null, [], ['DIGITAL', 'DIGITAL'], ['PHYSICAL', 'DIGITAL', 'PHYSICAL'], ['PRODUCTION']].map(formats => ({ formats })))(
    'requires explicit, nonempty, unique sales formats $formats', ({ formats }) => {
      expect(activationInputSchema.safeParse({ ...activation(), formats }).success).toBe(false);
    });
  it('qualifies digital-only scenarios without destinations or dormant physical arithmetic', () => {
    const config = syntheticMarketplacePricing(); config.physical.basePence = 99_999_999;
    config.physical.tiersEnabled = false; config.physical.tiers = [];
    config.shipping.services.push({ ...config.shipping.services[0], id: 'ambiguous-dormant-carrier' });
    const retained = JSON.stringify(config), saved = version(config);
    const evidence = pricingActivationEvidence(saved, activation(), new Date('2030-01-01T00:00:00Z'));
    expect(evidence).toMatchObject({ formats: ['DIGITAL'], destinations: [], configurationDigest: saved.configurationDigest });
    expect(evidence.pricingDependencies).toEqual(pricingDependencyVector(config, ['DIGITAL']));
    expect(evidence.pricingDependencies.references.map(ref => ref.kind)).toEqual(['DIGITAL_ECONOMICS', 'SHARED_ECONOMICS']);
    expect(evidence.scenarios.length).toBeGreaterThan(7);
    expect(evidence.scenarios.every(s => s.format === 'DIGITAL' && s.error === null)).toBe(true);
    expect(JSON.stringify(config)).toBe(retained);
    expect(() => pricingActivationEvidence(saved, { ...activation(), destinations: [pricingInput().destination] }, new Date())).toThrow('does not accept shipping');
  });
  it('leaves dormant digital charges unqualified for a physical-only review', () => {
    const config = syntheticMarketplacePricing(); config.digital.basePence = 1;
    const raw = { ...activation(['PHYSICAL']), destinations: [pricingInput().destination] };
    const evidence = pricingActivationEvidence(version(config), raw, new Date());
    expect(evidence.formats).toEqual(['PHYSICAL']);
    expect(evidence.scenarios.every(s => s.format === 'PHYSICAL')).toBe(true);
    expect(() => pricingActivationEvidence(version(config), { ...raw, formats: ['PHYSICAL', 'DIGITAL'] }, new Date())).toThrow('provider minimum');
  });
  it('still enforces digital overrides, shared costs and immutable composite integrity', () => {
    const config = syntheticMarketplacePricing(); config.overrides = [{ rootId: 'synthetic-low-digital', digital: { ...config.digital, basePence: 1 } }];
    expect(() => pricingActivationEvidence(version(config), activation(), new Date())).toThrow('provider minimum');
    const shared = syntheticMarketplacePricing(); shared.processing.fixedPence = 100_000;
    expect(() => pricingActivationEvidence(version(shared), activation(), new Date())).toThrow('hard limits');
    shared.processing.fixedPence = 99_999_999;
    expect(() => pricingActivationEvidence(version(shared), activation(), new Date())).toThrow('invalid arithmetic');
    const saved = version(); saved.configurationDigest = 'a'.repeat(64);
    expect(() => pricingActivationEvidence(saved, activation(), new Date())).toThrow('integrity');
  });
  it('preserves physical service coverage requirements and deterministic format ordering', () => {
    expect(() => pricingActivationEvidence(version(), activation(['PHYSICAL']), new Date())).toThrow('destinations');
    const raw = { ...activation(['PHYSICAL', 'DIGITAL']), destinations: [pricingInput().destination] };
    const evidence = pricingActivationEvidence(version(), raw, new Date());
    expect(evidence.formats).toEqual(['DIGITAL', 'PHYSICAL']);
    expect(new Set(evidence.scenarios.map(s => s.format))).toEqual(new Set(['DIGITAL', 'PHYSICAL']));
    expect(raw.formats).toEqual(['PHYSICAL', 'DIGITAL']);
  });
  it('activates a one-copy physical profile without treating larger presets as invalid', () => {
    const config = syntheticMarketplacePricing(); config.maxPhysicalCopies = 1;
    const raw = { ...activation(['PHYSICAL', 'DIGITAL']), destinations: [pricingInput().destination] };
    const evidence = pricingActivationEvidence(version(config), raw, new Date('2030-01-01T00:00:00Z'));
    expect(evidence.scenarios.filter(s => s.format === 'PHYSICAL').every(s => s.error === null)).toBe(true);
    expect(evidence.scenarios.some(s => s.id === '0:one-copy')).toBe(true);
    expect(evidence.scenarios.some(s => s.id === '0:ten-copies')).toBe(false);
  });
  it('runs digital presets as distinct licenses with no physical shipping, cost or quantity', () => {
    const config = syntheticMarketplacePricing(); config.shipping.services = [];
    const results = simulatePresets(config, pricingInput(), [], 'DIGITAL');
    expect(results).toHaveLength(7);
    for (const row of results) {
      expect(row.error).toBeNull();
      expect(row.label).toContain('1 digital license each');
      expect(row.result!.lines.every(line => line.format === 'DIGITAL' && line.quantity === 1)).toBe(true);
      expect(row.result!.counts.physicalCopies).toBe(0);
      expect(row.result!.shipping.grossPence).toBe(0);
      expect(row.result!.costs.productionPence).toBe(0);
    }
  });
});

describe('pricing activation final-read integrity', () => {
  function fixture() {
    const config = syntheticMarketplacePricing();
    const version = { id: 'synthetic-v1', profileId: 'synthetic-profile', kind: 'STANDARD', code: null, startsAt: null, endsAt: null,
      configuration: config, configurationDigest: digest(config) } as unknown as PricingProfileVersion;
    const profile = { id: version.profileId, revision: 1, name: 'Synthetic profile', draft: {}, activeVersionId: null };
    const tx = { $executeRaw: vi.fn(), $queryRaw: vi.fn(), user: { findUnique: vi.fn().mockResolvedValue({ role: 'ADMIN' }) },
      pricingProfile: { findUnique: vi.fn().mockResolvedValue(profile), findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({ ...profile, activeVersionId: version.id, revision: 2 }) },
      pricingProfileVersion: { findUnique: vi.fn().mockResolvedValue(version), findUniqueOrThrow: vi.fn().mockResolvedValue(version) },
      pricingProfileEvent: { create: vi.fn() } };
    const client = { $transaction: vi.fn(async (work: (transaction: Prisma.TransactionClient) => Promise<unknown>) =>
      work(tx as unknown as Prisma.TransactionClient)) } as unknown as NonNullable<Parameters<typeof activatePricingVersion>[3]>;
    const input = { expectedRevision: 1, versionId: version.id, formats: ['DIGITAL'], destinations: [], reason: 'Synthetic offline rehearsal',
      acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null };
    return { config, version, tx, client, input };
  }
  it('stores computed dependencies only after the retained final read passes integrity', async () => {
    const f = fixture();
    await activatePricingVersion('synthetic-admin', f.version.profileId, f.input, f.client);
    expect(f.tx.pricingProfileVersion.findUniqueOrThrow).toHaveBeenCalledWith({ where: { id: f.version.id } });
    expect(f.tx.pricingProfile.update).toHaveBeenCalledOnce();
    const saved = f.tx.pricingProfileEvent.create.mock.calls[0][0].data.activationEvidence;
    expect(saved.pricingDependencies).toEqual(pricingDependencyVector(f.config, ['DIGITAL']));
    expect(saved.configurationDigest).toBe(f.version.configurationDigest);
  });
  it.each(['CONFIGURATION', 'DIGEST'] as const)('rejects a changed final-read %s before any activation write', async change => {
    const f = fixture(), altered = structuredClone(f.config); altered.shipping.packagingCostPence++;
    f.tx.pricingProfileVersion.findUniqueOrThrow.mockResolvedValue({ ...f.version,
      ...(change === 'CONFIGURATION' ? { configuration: altered } : { configurationDigest: 'a'.repeat(64) }) });
    await expect(activatePricingVersion('synthetic-admin', f.version.profileId, f.input, f.client)).rejects.toThrow('Pricing version changed');
    expect(f.tx.pricingProfile.update).not.toHaveBeenCalled();
    expect(f.tx.pricingProfileEvent.create).not.toHaveBeenCalled();
  });
});

describe('server-owned pricing dependency fingerprints', () => {
  type Configuration = ReturnType<typeof syntheticMarketplacePricing>;
  type Kind = keyof ReturnType<typeof pricingComponentFingerprints>;
  const formatSets: readonly (readonly ('DIGITAL' | 'PHYSICAL')[])[] = [['DIGITAL'], ['PHYSICAL'], ['DIGITAL', 'PHYSICAL']];
  const changes: { label: string; kind: Kind; change: (config: Configuration) => void }[] = [
    { label: 'minimum charge', kind: 'SHARED_ECONOMICS', change: c => { c.minimumChargePence++; } },
    { label: 'fixed processing', kind: 'SHARED_ECONOMICS', change: c => { c.processing.fixedPence++; } },
    { label: 'processing rate', kind: 'SHARED_ECONOMICS', change: c => { c.processing.rateBps++; } },
    { label: 'per-order cost', kind: 'SHARED_ECONOMICS', change: c => { c.variable.perOrderPence++; } },
    { label: 'per-title cost', kind: 'SHARED_ECONOMICS', change: c => { c.variable.perTitlePence++; } },
    { label: 'warning contribution', kind: 'SHARED_ECONOMICS', change: c => { c.profitability.warning.contributionPence = 5; } },
    { label: 'warning margin', kind: 'SHARED_ECONOMICS', change: c => { c.profitability.warning.marginBps = null; } },
    { label: 'hard contribution', kind: 'SHARED_ECONOMICS', change: c => { c.profitability.hard.contributionPence = 5; } },
    { label: 'hard margin', kind: 'SHARED_ECONOMICS', change: c => { c.profitability.hard.marginBps = 1; } },
    { label: 'digital price', kind: 'DIGITAL_ECONOMICS', change: c => { c.digital.basePence++; } },
    { label: 'digital promotion', kind: 'DIGITAL_ECONOMICS', change: c => { c.digital.promotionBps++; } },
    { label: 'digital tax', kind: 'DIGITAL_ECONOMICS', change: c => { c.digital.tax = { treatment: 'EXEMPT', rateBps: 0 }; } },
    { label: 'digital commission', kind: 'DIGITAL_ECONOMICS', change: c => { c.digital.commission = { kind: 'FIXED', pencePerUnit: 5 }; } },
    { label: 'digital direct cost', kind: 'DIGITAL_ECONOMICS', change: c => { c.variable.perDigitalLicensePence++; } },
    { label: 'digital override', kind: 'DIGITAL_ECONOMICS', change: c => { c.overrides = [{ rootId: 'overridden', digital: c.digital }]; } },
    { label: 'physical price', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.basePence++; } },
    { label: 'physical tier', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.tiers[1].unitPence++; } },
    { label: 'physical tier switch', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.tiersEnabled = false; } },
    { label: 'physical tax', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.tax = { treatment: 'ZERO_RATED', rateBps: 0 }; } },
    { label: 'physical commission', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.commission = { kind: 'PERCENTAGE', rateBps: 5 }; } },
    { label: 'production cost', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.productionPence++; } },
    { label: 'setup cost', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.setupPence++; } },
    { label: 'item weight', kind: 'PHYSICAL_ECONOMICS', change: c => { c.physical.weightGrams++; } },
    { label: 'physical direct cost', kind: 'PHYSICAL_ECONOMICS', change: c => { c.variable.perCopyPence++; } },
    { label: 'physical limit', kind: 'PHYSICAL_ECONOMICS', change: c => { c.maxPhysicalCopies++; } },
    { label: 'physical basket discount', kind: 'PHYSICAL_ECONOMICS', change: c => { c.basketDiscount.tiers[0].rateBps++; } },
    { label: 'physical discount switch', kind: 'PHYSICAL_ECONOMICS', change: c => { c.basketDiscount.enabled = false; } },
    { label: 'physical override', kind: 'PHYSICAL_ECONOMICS', change: c => { c.overrides = [{ rootId: 'overridden', physical: c.physical }]; } },
    { label: 'packaging weight', kind: 'SHIPPING', change: c => { c.shipping.packagingGrams++; } },
    { label: 'packaging cost', kind: 'SHIPPING', change: c => { c.shipping.packagingCostPence++; } },
    { label: 'shipping tax', kind: 'SHIPPING', change: c => { c.shipping.tax = { kind: 'PROPORTIONAL' }; } },
    { label: 'service identity', kind: 'SHIPPING', change: c => { c.shipping.services[0].id = 'replacement-service'; } },
    { label: 'service label', kind: 'SHIPPING', change: c => { c.shipping.services[0].label = 'New reviewed delivery label'; } },
    { label: 'destination inclusion', kind: 'SHIPPING', change: c => { c.shipping.services[0].allowedOutwardPrefixes.push('NW'); } },
    { label: 'destination exclusion', kind: 'SHIPPING', change: c => { c.shipping.services[0].excludedOutwardPrefixes.push('SW8'); } },
    { label: 'shipping weight band', kind: 'SHIPPING', change: c => { c.shipping.services[0].bands[0].maxWeightGrams++; } },
    { label: 'shipping price', kind: 'SHIPPING', change: c => { c.shipping.services[0].bands[0].pricePence++; } },
    { label: 'carrier cost', kind: 'SHIPPING', change: c => { c.shipping.services[0].bands[0].costPence++; } },
  ];
  it.each(changes)('classifies $label by actual content rather than claimed scope', ({ kind, change }) => {
    const before = syntheticMarketplacePricing(), after = structuredClone(before); change(after);
    const previous = pricingComponentFingerprints(before), next = pricingComponentFingerprints(after);
    expect(Object.keys(next).filter(key => next[key as Kind] !== previous[key as Kind])).toEqual([kind]);
    expect(pricingChangeImpact(before, after)).toEqual({ changedPolicyKinds: [kind], affectedScopes:
      kind === 'SHARED_ECONOMICS' ? ['DIGITAL_SALES', 'PHYSICAL_SALES'] : kind === 'DIGITAL_ECONOMICS' ? ['DIGITAL_SALES'] : ['PHYSICAL_SALES'] });
    for (const formats of formatSets) {
      const prior = pricingDependencyVector(before, formats);
      const relevant = kind === 'SHARED_ECONOMICS' || (kind === 'DIGITAL_ECONOMICS' ? formats.includes('DIGITAL') : formats.includes('PHYSICAL'));
      if (relevant) expect(() => requirePricingDependencyMatch(after, formats, prior)).toThrow('dependencies changed');
      else {
        expect(requirePricingDependencyMatch(after, formats, prior)).toEqual(prior);
        const input = pricingInput([pricingLine('title-a', formats[0] === 'DIGITAL' ? 1 : 3, formats[0])]);
        expect(calculateMarketplace(after, input)).toEqual(calculateMarketplace(before, input));
      }
    }
  });
  it('does not misclassify shipping changes that also alter shared costs', () => {
    const before = syntheticMarketplacePricing(), after = structuredClone(before);
    after.shipping.services[0].bands[0].pricePence++; after.processing.fixedPence++;
    expect(pricingChangeImpact(before, after)).toEqual({ changedPolicyKinds: ['SHARED_ECONOMICS', 'SHIPPING'], affectedScopes: ['DIGITAL_SALES', 'PHYSICAL_SALES'] });
  });
  it('detaches and freezes sorted vectors without mutating retained composites', () => {
    const config = syntheticMarketplacePricing(); config.overrides = [{ rootId: 'z', digital: config.digital }, { rootId: 'a', physical: config.physical }];
    const retained = structuredClone(config), formats = ['PHYSICAL', 'DIGITAL'] as ('DIGITAL' | 'PHYSICAL')[];
    const vector = pricingDependencyVector(config, formats), fingerprint = pricingComponentFingerprints(config);
    expect(formats).toEqual(['PHYSICAL', 'DIGITAL']); expect(config).toEqual(retained);
    expect(vector.formats).toEqual(['DIGITAL', 'PHYSICAL']); expect(Object.isFrozen(vector)).toBe(true);
    expect(Object.isFrozen(vector.formats)).toBe(true); expect(Object.isFrozen(vector.references)).toBe(true);
    expect(vector.references.every(Object.isFrozen)).toBe(true); expect(Object.isFrozen(fingerprint)).toBe(true);
    config.overrides.reverse();
    expect(pricingComponentFingerprints(config)).toEqual(fingerprint);
    expect(pricingChangeImpact(retained, config)).toEqual({ changedPolicyKinds: [], affectedScopes: [] });
    config.digital.basePence++;
    expect(vector).toEqual(pricingDependencyVector(retained, formats));
  });
  it('rejects omitted, duplicate, unrelated, unsorted and fabricated review vectors', () => {
    const config = syntheticMarketplacePricing(), valid = pricingDependencyVector(config, ['DIGITAL']);
    const invalid: unknown[] = [null, undefined, {}, { ...valid, domain: 'other' }, { ...valid, engineVersion: 2 }, { ...valid, approved: true },
      { ...valid, formats: ['PHYSICAL'] }, { ...valid, references: valid.references.slice(1) },
      { ...valid, references: [valid.references[0], valid.references[0]] }, { ...valid, references: [...valid.references].reverse() },
      { ...valid, references: valid.references.map(ref => ({ ...ref, componentDigest: 'a'.repeat(64) })) },
      { ...valid, references: [...valid.references, { kind: 'SHIPPING', componentDigest: 'a'.repeat(64) }] }];
    for (const raw of invalid) expect(() => requirePricingDependencyMatch(config, ['DIGITAL'], raw)).toThrow();
    const getter = Object.defineProperty({}, 'domain', { enumerable: true, get: () => { throw new Error('accessor executed'); } });
    expect(() => requirePricingDependencyMatch(config, ['DIGITAL'], getter)).toThrow('accessors');
  });
  it('uses sorted-key pricing JSON for normalized optional fields and Unicode labels', () => {
    const config = syntheticMarketplacePricing();
    config.shipping.services[0].label = 'Édition “test” — £ / \\ \n\t 📚';
    config.overrides = [{ rootId: 'z', digital: config.digital, physical: undefined },
      { rootId: 'a', physical: config.physical, digital: undefined }];
    const stored = JSON.parse(JSON.stringify(config));
    expect(canonicalJson(stored)).toBe(readinessCanonicalJson(stored));
    expect(digest(stored)).toBe(digest(config));
    expect(pricingComponentFingerprints(stored)).toEqual(pricingComponentFingerprints(config));
    expect(canonicalJson(stored)).not.toBe(JSON.stringify(stored));
  });
  it('does not impose the smaller readiness receipt bound on published pricing components', () => {
    const config = syntheticMarketplacePricing();
    config.overrides = Array.from({ length: 300 }, (_, i) => ({ rootId: `title-${i}-${'a'.repeat(120)}`, digital: config.digital }));
    const bytes = Buffer.byteLength(canonicalJson(config));
    expect(bytes).toBeGreaterThan(65536); expect(bytes).toBeLessThan(262144);
    expect(() => readinessCanonicalJson(config)).toThrow('size limit');
    expect(requirePricingDependencyMatch(config, ['DIGITAL'], pricingDependencyVector(config, ['DIGITAL']))).toEqual(pricingDependencyVector(config, ['DIGITAL']));
  });
  it('validates dormant configuration integrity and never invents missing review formats', () => {
    const config = syntheticMarketplacePricing(), invalid = { ...config, physical: undefined };
    expect(() => pricingDependencyVector(invalid, ['DIGITAL'])).toThrow();
    for (const formats of [[], ['DIGITAL', 'DIGITAL'], ['PRODUCTION']]) expect(() => pricingDependencyVector(config, formats as never)).toThrow();
    expect(() => pricingChangeImpact(config, { ...config, approved: true })).toThrow();
  });
});

describe('same-engine profitability simulation', () => {
  it('implements all seven presets with deterministic 50/100-title mixtures', () => {
    const expected = [[1, 1], [1, 10], [10, 10], [10, 30], [25, 50], [50, 150], [100, 300]];
    const context = pricingInput(); const config = syntheticMarketplacePricing();
    const results = simulatePresets(config, context);
    expect(results).toHaveLength(7);
    for (let i = 0; i < SIMULATION_PRESETS.length; i++) {
      const lines = presetLines(SIMULATION_PRESETS[i].id);
      expect([lines.length, lines.reduce((sum, l) => sum + l.quantity, 0)]).toEqual(expected[i]);
      expect(results[i].error).toBeNull(); expect(results[i].result).toEqual(calculateMarketplace(config, { ...context, lines }));
    }
    expect(presetLines('hundred-mixed').slice(0, 6).map(l => l.quantity)).toEqual([1, 2, 3, 4, 5, 1]);
  });
  it('uses actual publication overrides without modifying the draft or input', () => {
    const config = syntheticMarketplacePricing(); config.overrides = [{ rootId: 'expensive', physical: { ...config.physical, productionPence: 100, setupPence: 900 } }];
    const before = JSON.stringify(config);
    const result = simulatePresets(config, pricingInput(), [pricingLine('expensive')])[0].result!;
    expect(result.costs.productionPence).toBe(100); expect(result.costs.setupPence).toBe(900); expect(result.hardBreaches).toContain('CONTRIBUTION');
    expect(JSON.stringify(config)).toBe(before);
    expect(() => presetLines('ten-titles', [pricingLine('a'), pricingLine('a')])).toThrow(/distinct/);
  });
  it('avoids synthetic root collisions with supplied publication identities', () => {
    const supplied = pricingLine('simulation-title-2');
    const lines = presetLines('ten-titles', [supplied]);
    expect(lines[0].rootId).toBe(supplied.rootId);
    expect(new Set(lines.map(line => line.rootId)).size).toBe(lines.length);
    expect(lines[1].rootId).not.toBe(supplied.rootId);
  });
  it('retains unsupported scenarios as errors rather than profitable-looking zero results', () => {
    const config = syntheticMarketplacePricing(); config.maxPhysicalCopies = 10;
    const results = simulatePresets(config, pricingInput());
    expect(results.filter(r => r.result)).toHaveLength(3); expect(results.filter(r => r.error)).toHaveLength(4);
  });
  it('calculates every requested range with explicit mixes and exact endpoints', () => {
    const ranges = simulateRanges(syntheticMarketplacePricing(), pricingInput());
    expect(ranges).toHaveLength(12);
    expect(ranges.map(r => r.points.length).reduce((sum, n) => sum + n, 0)).toBe(1500);
    for (const range of ranges) {
      expect(range.unsupported).toEqual([]);
      expect(range.points[0].copies).toBe(range.min); expect(range.points.at(-1)!.copies).toBe(range.max);
      expect(range.contributionRangePence).toEqual([Math.min(...range.points.map(p => p.contributionPence)), Math.max(...range.points.map(p => p.contributionPence))]);
    }
    const tenSame = ranges[0].points.at(-1)!; const tenDistinct = ranges[1].points.at(-1)!;
    expect(tenSame.titles).toBe(1); expect(tenDistinct.titles).toBe(10); expect(tenSame.costsPence).not.toBe(tenDistinct.costsPence);
  }, 30_000);
  it('finds the exact highest additional rate through the same rounded engine', () => {
    const config = syntheticMarketplacePricing(); const input = pricingInput([pricingLine('a', 10)]);
    const maximum = maximumAdditionalDiscount(config, input)!;
    expect(maximum).not.toBeNull(); expect(maximum.additionalBps).toBeGreaterThan(0);
    const candidate = (rate: number) => calculateMarketplace({ ...config, basketDiscount: { enabled: true, tiers: [{ min: 1, max: null, rateBps: rate }] } }, input);
    expect(maximum.result).toEqual(candidate(maximum.totalBasketBps));
    expect(maximum.result.warnings).toEqual([]); expect(maximum.result.hardBreaches).toEqual([]);
    const next = candidate(maximum.totalBasketBps + 1);
    expect(!next.chargeValid || next.warnings.length > 0 || next.hardBreaches.length > 0).toBe(true);
  }, 30_000);
  it('returns no additional-discount result for digital-only or impossible targets', () => {
    const config = syntheticMarketplacePricing();
    expect(maximumAdditionalDiscount(config, pricingInput([pricingLine('a', 1, 'DIGITAL')]))).toBeNull();
    config.profitability.warning.contributionPence = 1_000_000;
    expect(maximumAdditionalDiscount(config, pricingInput())).toBeNull();
  }, 30_000);
  it('includes price and basket boundaries ±1, overrides, and digital activation cases', () => {
    const config = syntheticMarketplacePricing(); config.overrides = [{ rootId: 'special', digital: { ...config.digital, basePence: 1 } }];
    const scenarios = activationScenarios(config, pricingInput());
    const ids = scenarios.map(s => s.id); expect(new Set(ids).size).toBe(ids.length);
    for (const quantity of [1, 2, 3, 4, 8, 9, 10, 11, 12, 49, 50, 51, 52, 99, 100, 101, 102, 500]) expect(ids).toContain(`simulation-default-${quantity}`);
    for (const preset of SIMULATION_PRESETS) expect(ids).toContain(`${preset.id}-digital`);
    expect(scenarios.find(s => s.id === 'special-digital')!.result!.chargeValid).toBe(false);
  });
});
