import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { Prisma, type PricingProfileKind } from '@prisma/client';
import { db } from '../fixtures/database';
import { syntheticMarketplacePricing, pricingInput } from '../fixtures/marketplace-pricing';
import { activatePricingVersion, deactivatePricingProfile, pricingActivationEvidence, publishPricingVersion,
  pricingComponentFingerprints, pricingDependencyVector, savePricingDraft, savePricingScenario, selectedPricingVersion } from '@/lib/marketplace/pricing/profiles';
import { activateScopedPricingVersion, deactivateScopedPricingVersion, readScopedPricingStates,
  selectedScopedPricingVersion, type PricingSalesFormat } from '@/lib/marketplace/pricing/scopes';
import { requireCheckoutEconomics, calculateMarketplace } from '@/lib/marketplace/pricing/engine';
import { canonicalJson, digest } from '@/lib/pricing/offer';

async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_PRICING_PROFILES');
  try { await db.$transaction(async tx => { await work(tx); await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE'); throw rollback; }, { timeout: 30000 }); }
  catch (error) { if (error !== rollback) throw error; }
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, text: string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_pricing_write');
  await expect(work()).rejects.toThrow(text);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_pricing_write');
}
async function setup(tx: Prisma.TransactionClient, kind: PricingProfileKind = 'STANDARD', overrides: Record<string, unknown> = {}) {
  const actor = await tx.user.create({ data: { email: `sprint-pricing-${randomUUID()}@example.invalid`, passwordHash: 'synthetic', role: 'ADMIN' } });
  const draft = { configuration: syntheticMarketplacePricing(), kind, code: kind === 'CODE' ? 'SYNTHETIC' : null,
    startsAt: kind === 'AUTOMATIC' ? '2030-01-01T00:00:00.000Z' : null, endsAt: kind === 'AUTOMATIC' ? '2030-02-01T00:00:00.000Z' : null, ...overrides };
  const profile = await savePricingDraft(tx, actor.id, { profileId: null, expectedRevision: null, name: `Synthetic ${kind}`, draft, reason: 'Synthetic arithmetic rehearsal only' });
  return { actor, profile, draft };
}
function activation(versionId: string, expectedRevision = 2) {
  return { versionId, expectedRevision, formats: ['DIGITAL', 'PHYSICAL'], destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }],
    reason: 'Synthetic isolated activation only', acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null };
}
// Both phases execute against a real PostgreSQL transaction and triggers, with
// an outer rollback retaining no commercial fixture rows. No provider is called.
function rollbackClient(tx: Prisma.TransactionClient, before?: (call: number) => Promise<void>) {
  let call = 0;
  return { $transaction: async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => { await before?.(++call); return work(tx); } } as unknown as typeof db;
}
async function publish(tx: Prisma.TransactionClient, actorId: string, profileId: string, expectedRevision = 1) {
  return publishPricingVersion(tx, actorId, profileId, { expectedRevision, approved: true, evidenceReference: 'Synthetic commercial approval, not launch configuration' });
}

it('saves incomplete drafts without approving, publishing, or altering legacy pricing', async () => rehearsal(async tx => {
  const { actor } = await setup(tx);
  const legacy = await tx.pricingConfig.findMany();
  const profile = await savePricingDraft(tx, actor.id, { profileId: null, expectedRevision: null, name: 'Incomplete', draft: {}, reason: 'Still needs approved inputs' });
  expect(profile.activeVersionId).toBeNull();
  await expect(publish(tx, actor.id, profile.id)).rejects.toThrow();
  await expect(selectedPricingVersion(tx, null, new Date())).rejects.toThrow();
  expect(await tx.pricingProfileVersion.count()).toBe(0);
  expect(await tx.pricingConfig.findMany()).toEqual(legacy);
}));

it('publishes immutable exact versions and keeps draft edits out of selected pricing', async () => rehearsal(async tx => {
  const f = await setup(tx); const { version } = await publish(tx, f.actor.id, f.profile.id);
  expect(version).toMatchObject({ number: 1, sourceRevision: 1, configurationDigest: digest(f.draft.configuration) });
  await expect(selectedPricingVersion(tx, null, new Date())).rejects.toThrow();
  const active = await activatePricingVersion(f.actor.id, f.profile.id, activation(version.id), rollbackClient(tx));
  expect(active).toMatchObject({ revision: 3, activeVersionId: version.id });
  const revised = { ...f.draft, configuration: { ...f.draft.configuration, digital: { ...f.draft.configuration.digital, basePence: 299 } } };
  await savePricingDraft(tx, f.actor.id, { profileId: f.profile.id, expectedRevision: 3, name: 'New draft name', draft: revised, reason: 'Unapproved edit' });
  const selected = await selectedPricingVersion(tx, null, new Date('2030-01-01T00:00:00.000Z'));
  expect(selected.configuration.digital.basePence).toBe(199);
  expect(selected.version.name).toBe('Synthetic STANDARD');
  expect(selected.previewExpiresAt.toISOString()).toBe('2030-01-01T00:10:00.000Z');
  const second = await publish(tx, f.actor.id, f.profile.id, 4);
  expect(second.version).toMatchObject({ number: 2, sourceRevision: 4 });
  expect((await selectedPricingVersion(tx, null, new Date())).version.id).toBe(version.id);
  await rejected(tx, () => tx.pricingProfileVersion.update({ where: { id: version.id }, data: { name: 'Rewrite' } }), 'append-only');
  await rejected(tx, () => tx.pricingProfileEvent.deleteMany({ where: { profileId: f.profile.id } }), 'append-only');
  await rejected(tx, () => tx.pricingProfile.delete({ where: { id: f.profile.id } }), 'retained');
}));

it('rejects stale edits, revoked administrators, and cross-profile version activation', async () => rehearsal(async tx => {
  const f = await setup(tx); const second = await setup(tx);
  const { version } = await publish(tx, f.actor.id, f.profile.id);
  await expect(publish(tx, f.actor.id, f.profile.id)).rejects.toThrow('changed');
  await expect(activatePricingVersion(f.actor.id, second.profile.id, activation(version.id, 1), rollbackClient(tx))).rejects.toThrow('not found');
  await rejected(tx, () => tx.pricingProfile.update({ where: { id: second.profile.id }, data: { activeVersionId: version.id, revision: 2 } }), 'belong');
  await expect(activatePricingVersion(f.actor.id, f.profile.id, activation(version.id), rollbackClient(tx, async call => {
    if (call === 2) await tx.user.update({ where: { id: f.actor.id }, data: { role: 'USER' } });
  }))).rejects.toMatchObject({ status: 403 });
  expect((await tx.pricingProfile.findUniqueOrThrow({ where: { id: f.profile.id } })).activeVersionId).toBeNull();
}));

it('retains exact-version hard-limit explanations without bypassing actual quote limits', async () => rehearsal(async tx => {
  const config = syntheticMarketplacePricing();
  config.profitability.hard.contributionPence = 999999;
  const f = await setup(tx, 'STANDARD', { configuration: config });
  const { version } = await publish(tx, f.actor.id, f.profile.id);
  await expect(activatePricingVersion(f.actor.id, f.profile.id, activation(version.id), rollbackClient(tx))).rejects.toThrow('hard limits');
  const explanation = 'Synthetic exact-version test exception, not permission for customer quotes';
  await activatePricingVersion(f.actor.id, f.profile.id, { ...activation(version.id), hardLimitOverrideReason: explanation }, rollbackClient(tx));
  const event = await tx.pricingProfileEvent.findUniqueOrThrow({ where: { profileId_revision: { profileId: f.profile.id, revision: 3 } } });
  expect(event.hardLimitOverrideReason).toBe(explanation);
  expect(event.activationEvidence).toMatchObject({ versionId: version.id, configurationDigest: version.configurationDigest, engineVersion: 1 });
  expect(() => requireCheckoutEconomics(calculateMarketplace(config, pricingInput()))).toThrow();
}));

it('validates schedule overlaps, code priority, request-time expiry, and Standard shutdown', async () => rehearsal(async tx => {
  const standard = await setup(tx); const s = await publish(tx, standard.actor.id, standard.profile.id);
  await activatePricingVersion(standard.actor.id, standard.profile.id, activation(s.version.id), rollbackClient(tx));
  const automatic = await setup(tx, 'AUTOMATIC'); const a = await publish(tx, automatic.actor.id, automatic.profile.id);
  await activatePricingVersion(automatic.actor.id, automatic.profile.id, activation(a.version.id), rollbackClient(tx));
  const overlapping = await setup(tx, 'AUTOMATIC'); const o = await publish(tx, overlapping.actor.id, overlapping.profile.id);
  await expect(activatePricingVersion(overlapping.actor.id, overlapping.profile.id, activation(o.version.id), rollbackClient(tx))).rejects.toThrow('nonoverlapping');
  await rejected(tx, () => tx.pricingProfile.update({ where: { id: overlapping.profile.id }, data: { activeVersionId: o.version.id, revision: 3 } }), 'Conflicting');
  const coded = await setup(tx, 'CODE'); const c = await publish(tx, coded.actor.id, coded.profile.id);
  await activatePricingVersion(coded.actor.id, coded.profile.id, activation(c.version.id), rollbackClient(tx));
  expect((await selectedPricingVersion(tx, null, new Date('2030-01-01T00:00:00Z'))).version.id).toBe(a.version.id);
  expect((await selectedPricingVersion(tx, 'synthetic', new Date('2030-01-01T00:00:00Z'))).version.id).toBe(c.version.id);
  expect((await selectedPricingVersion(tx, null, new Date('2030-02-01T00:00:00Z'))).version.id).toBe(s.version.id);
  await expect(selectedPricingVersion(tx, 'unknown', new Date())).rejects.toThrow('invalid or expired');
  await expect(deactivatePricingProfile(tx, standard.actor.id, standard.profile.id, { expectedRevision: 3, reason: 'Shutdown' })).rejects.toThrow('Standard');
  await deactivatePricingProfile(tx, automatic.actor.id, automatic.profile.id, { expectedRevision: 3, reason: 'End promotion' });
  await deactivatePricingProfile(tx, coded.actor.id, coded.profile.id, { expectedRevision: 3, reason: 'End code' });
  await deactivatePricingProfile(tx, standard.actor.id, standard.profile.id, { expectedRevision: 3, reason: 'Stop new quotes' });
  await expect(selectedPricingVersion(tx, null, new Date())).rejects.toThrow();
}));

it('rejects orphan published versions and forged saved-scenario configurations', async () => rehearsal(async tx => {
  const f = await setup(tx);
  await rejected(tx, async () => {
    await tx.pricingProfileVersion.create({ data: { profileId: f.profile.id, number: 1, sourceRevision: 1, name: f.profile.name,
      configuration: f.draft.configuration, configurationDigest: digest(f.draft.configuration), kind: 'STANDARD', approvedById: f.actor.id,
      evidenceReference: 'Cannot omit publication event' } });
    await tx.$executeRawUnsafe('SET CONSTRAINTS "PricingProfileVersion_audit" IMMEDIATE');
  }, 'publication event');
  await rejected(tx, () => tx.pricingSimulationScenario.create({ data: { profileId: f.profile.id, name: 'Forged snapshot', input: pricingInput(),
    configuration: {}, configurationDigest: digest({}), createdById: f.actor.id } }), 'exact current draft');
}));

it('requires exact audit evidence and refuses forged future approval events', async () => rehearsal(async tx => {
  const f = await setup(tx);
  await rejected(tx, async () => {
    await tx.pricingProfile.update({ where: { id: f.profile.id }, data: { name: 'Unaudited', revision: 2 } });
    await tx.$executeRawUnsafe('SET CONSTRAINTS "PricingProfile_audit" IMMEDIATE');
  }, 'audit evidence');
  await rejected(tx, () => tx.pricingProfileEvent.create({ data: { profileId: f.profile.id, revision: 2, action: 'DRAFT',
    actorId: f.actor.id, reason: 'Cannot preauthorize a future edit', snapshot: { name: f.profile.name, draft: f.profile.draft, activeVersionId: null } } }), 'current profile revision');
  await rejected(tx, () => tx.pricingProfile.update({ where: { id: f.profile.id }, data: { name: 'No revision' } }), 'next revision');
}));

it('saves repeatable scenario snapshots and refuses unknown publication overrides', async () => rehearsal(async tx => {
  const f = await setup(tx);
  const saved = await savePricingScenario(tx, f.actor.id, f.profile.id, { expectedRevision: 1, name: 'One synthetic title', input: pricingInput() });
  expect(saved.configurationDigest).toBe(digest(f.draft.configuration));
  const changed = structuredClone(f.draft.configuration); changed.physical.productionPence = 55;
  await savePricingDraft(tx, f.actor.id, { profileId: f.profile.id, expectedRevision: 1, name: f.profile.name,
    draft: { ...f.draft, configuration: changed }, reason: 'Changed draft cost' });
  expect((saved.configuration as { physical: { productionPence: number } }).physical.productionPence).toBe(25);
  await rejected(tx, () => tx.pricingSimulationScenario.update({ where: { id: saved.id }, data: { name: 'Rewrite history' } }), 'append-only');
  changed.overrides = [{ rootId: 'unknown-publication', physical: changed.physical }];
  await savePricingDraft(tx, f.actor.id, { profileId: f.profile.id, expectedRevision: 2, name: f.profile.name,
    draft: { ...f.draft, configuration: changed }, reason: 'Invalid root test' });
  await expect(publish(tx, f.actor.id, f.profile.id, 3)).rejects.toThrow('registered publication');
}));

it('requires complete service coverage, explicit warnings, and bounded activation work', async () => rehearsal(async tx => {
  const f = await setup(tx); const { version } = await publish(tx, f.actor.id, f.profile.id);
  expect(() => pricingActivationEvidence(version, { ...activation(version.id), destinations: [] }, new Date())).toThrow('destinations');
  expect(() => pricingActivationEvidence(version, { ...activation(version.id), destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'ZZ1 1ZZ' }] }, new Date())).toThrow('cover every');
  expect(() => pricingActivationEvidence(version, { ...activation(version.id), versionId: 'different' }, new Date())).toThrow('mismatch');
  const config = syntheticMarketplacePricing(); config.profitability.warning.marginBps = 10000;
  const warningVersion = { ...version, configuration: config as unknown as Prisma.JsonValue, configurationDigest: digest(config) };
  expect(() => pricingActivationEvidence(warningVersion, { ...activation(version.id), acknowledgeWarnings: false }, new Date())).toThrow('warnings');
  const evidence = pricingActivationEvidence(version, activation(version.id), new Date('2030-01-01T00:00:00Z'));
  expect(evidence.scenarios.length).toBeGreaterThan(7);
  expect(evidence.scenarios.some(s => s.id.includes('digital'))).toBe(true);
  expect(() => pricingActivationEvidence(version, { ...activation(version.id), destinations: Array.from({ length: 100 }, () => activation(version.id).destinations[0]) }, new Date())).toThrow('complexity');
}));

// Source qualification for the additive component migration. Run only in an
// explicitly authorized disposable PostgreSQL environment, never as offline units.
it('matches SQL canonical pricing hashes and all scoped vectors to application computation', async () => rehearsal(async tx => {
  const plain = syntheticMarketplacePricing(), unicode = structuredClone(plain), large = structuredClone(plain);
  unicode.shipping.services[0].label = 'Édition “test” — £ / \\ \n\t 📚';
  unicode.overrides = [{ rootId: 'z', digital: unicode.digital, physical: undefined },
    { rootId: 'a', physical: unicode.physical, digital: undefined }, { rootId: 'b', physical: unicode.physical, digital: unicode.digital }];
  large.overrides = Array.from({ length: 300 }, (_, i) => ({ rootId: `title-${i}-${'a'.repeat(120)}`, digital: large.digital }));
  expect(Buffer.byteLength(canonicalJson(large))).toBeGreaterThan(65536);
  for (const config of [plain, unicode, large]) {
    const encoded = JSON.stringify(config);
    const [row] = await tx.$queryRaw<{ canonical: string; digest: string; fingerprints: Prisma.JsonValue }[]>`
      SELECT "marketplace_pricing_canonical_json"(${encoded}::jsonb) AS canonical,
        "marketplace_pricing_json_digest"(${encoded}::jsonb) AS digest,
        "marketplace_pricing_component_fingerprints"(${encoded}::jsonb) AS fingerprints`;
    expect(row.canonical).toBe(canonicalJson(config)); expect(row.digest).toBe(digest(config));
    expect(row.fingerprints).toEqual(pricingComponentFingerprints(config));
    for (const formats of [['DIGITAL'], ['PHYSICAL'], ['DIGITAL', 'PHYSICAL']] as const) {
      const [result] = await tx.$queryRaw<{ vector: Prisma.JsonValue }[]>`
        SELECT "marketplace_pricing_dependency_vector"(${encoded}::jsonb, ${[...formats]}::text[]) AS vector`;
      expect(result.vector).toEqual(pricingDependencyVector(config, formats));
    }
  }
}));

it('rejects noncanonical formats and bounded pricing JSON violations in SQL', async () => rehearsal(async tx => {
  const encoded = JSON.stringify(syntheticMarketplacePricing());
  for (const formats of [[], ['DIGITAL', 'DIGITAL'], ['PHYSICAL', 'DIGITAL'], ['PRODUCTION'], ['DIGITAL', null]]) {
    await rejected(tx, () => tx.$queryRaw`
      SELECT "marketplace_pricing_dependency_vector"(${encoded}::jsonb, ${formats}::text[])`, 'pricing formats');
  }
  for (const [value, message] of [[JSON.stringify({ cost: 1.25 }), 'safe integers'],
    [JSON.stringify({ cost: 9007199254740992 }), 'safe integers'],
    [JSON.stringify(Array.from({ length: 1001 }, () => 0)), 'array limit'],
    [JSON.stringify({ text: 'a'.repeat(262145) }), 'size limit'],
    [JSON.stringify({ 'invalid key': 1 }), 'JSON keys']] as const) {
    await rejected(tx, () => tx.$queryRaw`SELECT "marketplace_pricing_canonical_json"(${value}::jsonb)`, message);
  }
  let nested: unknown = 0;
  for (let i = 0; i < 17; i++) nested = { child: nested };
  await rejected(tx, () => tx.$queryRaw`SELECT "marketplace_pricing_canonical_json"(${JSON.stringify(nested)}::jsonb)`, 'nesting limit');
}));

it('requires exact component evidence on new activations while retaining append-only history', async () => rehearsal(async tx => {
  const f = await setup(tx); const { version } = await publish(tx, f.actor.id, f.profile.id);
  const active = await tx.pricingProfile.update({ where: { id: f.profile.id }, data: { activeVersionId: version.id, revision: 3 } });
  const evidence = pricingActivationEvidence(version, activation(version.id), new Date()), vector = evidence.pricingDependencies;
  const missing = { ...evidence } as Record<string, unknown>; delete missing.pricingDependencies;
  const shippingChanged = syntheticMarketplacePricing(); shippingChanged.shipping.packagingCostPence++;
  const invalid: unknown[] = [missing, { ...evidence, pricingDependencies: null },
    { ...evidence, pricingDependencies: { ...vector, domain: 'other' } },
    { ...evidence, pricingDependencies: { ...vector, engineVersion: 2 } },
    { ...evidence, pricingDependencies: { ...vector, approved: true } },
    { ...evidence, pricingDependencies: pricingDependencyVector(version.configuration, ['DIGITAL']) },
    { ...evidence, pricingDependencies: { ...vector, references: vector.references.slice(1) } },
    { ...evidence, pricingDependencies: { ...vector, references: [vector.references[0], ...vector.references] } },
    { ...evidence, pricingDependencies: { ...vector, references: [...vector.references].reverse() } },
    { ...evidence, pricingDependencies: { ...vector, references: vector.references.map(ref => ({ ...ref, componentDigest: 'a'.repeat(64) })) } },
    { ...evidence, pricingDependencies: pricingDependencyVector(shippingChanged, ['DIGITAL', 'PHYSICAL']) }];
  const event = { profileId: f.profile.id, revision: 3, action: 'ACTIVATE' as const, versionId: version.id, actorId: f.actor.id,
    reason: 'Synthetic component evidence guard rehearsal', snapshot: { name: active.name, draft: active.draft, activeVersionId: active.activeVersionId } };
  for (const raw of invalid) {
    await rejected(tx, () => tx.pricingProfileEvent.create({ data: { ...event, activationEvidence: raw as Prisma.InputJsonValue } }), 'component evidence');
  }
  await rejected(tx, () => tx.pricingProfileEvent.create({ data: { ...event,
    activationEvidence: { ...evidence, configurationDigest: 'a'.repeat(64) } as unknown as Prisma.InputJsonValue } }), 'integrity');
  const saved = await tx.pricingProfileEvent.create({ data: { ...event, activationEvidence: evidence as unknown as Prisma.InputJsonValue } });
  expect(saved.activationEvidence).toEqual(JSON.parse(JSON.stringify(evidence)));
  await rejected(tx, () => tx.pricingProfileEvent.update({ where: { id: saved.id }, data: { activationEvidence: {} } }), 'append-only');
  const [legacy] = await tx.$queryRaw<{ formats: string[] }[]>`
    SELECT "marketplace_reviewed_pricing_formats"('{"engineVersion":1}'::jsonb, TRUE) AS formats`;
  expect(legacy.formats).toEqual(['DIGITAL', 'PHYSICAL']);
  await rejected(tx, () => tx.$queryRaw`
    SELECT "marketplace_reviewed_pricing_formats"('{"engineVersion":1}'::jsonb, FALSE)`, 'Explicit reviewed');
}));

it('checks the retained composite digest rather than accepting self-consistent component claims', async () => rehearsal(async tx => {
  const f = await setup(tx);
  const version = await tx.pricingProfileVersion.create({ data: { profileId: f.profile.id, number: 1, sourceRevision: 1,
    name: f.profile.name, configuration: f.draft.configuration, configurationDigest: 'a'.repeat(64), kind: 'STANDARD',
    approvedById: f.actor.id, evidenceReference: 'Synthetic forged composite digest rehearsal' } });
  const published = await tx.pricingProfile.update({ where: { id: f.profile.id }, data: { revision: 2 } });
  await tx.pricingProfileEvent.create({ data: { profileId: f.profile.id, revision: 2, action: 'PUBLISH', versionId: version.id,
    actorId: f.actor.id, reason: 'Synthetic publication', snapshot: { name: published.name, draft: published.draft, activeVersionId: null } } });
  const corrected = { ...version, configurationDigest: digest(version.configuration) };
  const evidence = pricingActivationEvidence(corrected, activation(version.id), new Date());
  await rejected(tx, async () => {
    const active = await tx.pricingProfile.update({ where: { id: f.profile.id }, data: { activeVersionId: version.id, revision: 3 } });
    await tx.pricingProfileEvent.create({ data: { profileId: f.profile.id, revision: 3, action: 'ACTIVATE', versionId: version.id,
      actorId: f.actor.id, reason: 'Cannot activate forged digest', activationEvidence: evidence as unknown as Prisma.InputJsonValue,
      snapshot: { name: active.name, draft: active.draft, activeVersionId: active.activeVersionId } } });
  }, 'integrity');
}));

// Scoped-state SQL qualification source only. These rollback rehearsals do not
// qualify separate-connection races and must not run without database authority.
function scopedActivation(versionId: string, formats: PricingSalesFormat[] = ['DIGITAL', 'PHYSICAL'], generation = 0, expectedRevision = 2) {
  return { ...activation(versionId, expectedRevision), formats, destinations: formats.includes('PHYSICAL') ? activation(versionId).destinations : [],
    expectedGenerations: Object.fromEntries(formats.map(format => [format, generation])) };
}
async function insertScopeEvent(tx: Prisma.TransactionClient, row: {
  profileId: string; versionId: string; actorId: string; format: PricingSalesFormat;
  generation: number; previousEventId?: string | null; action?: 'ACTIVATE' | 'DEACTIVATE';
  evidence: unknown; hardLimitOverrideReason?: string | null;
}) {
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "PricingScopeEvent"
    ("id", "profileId", "versionId", "actorId", "format", "generation", "previousEventId", "action", "reason", "activationEvidence", "hardLimitOverrideReason")
    VALUES (${id}, ${row.profileId}, ${row.versionId}, ${row.actorId}, ${row.format}, ${row.generation}, ${row.previousEventId ?? null},
      ${row.action ?? 'ACTIVATE'}::"PricingProfileAction", 'Synthetic scoped SQL rehearsal',
      ${row.evidence === null ? null : JSON.stringify(row.evidence)}::jsonb, ${row.hardLimitOverrideReason ?? null})`;
  return id;
}

it('does not infer scoped state from legacy pricing activation or install marketplace authority', async () => rehearsal(async tx => {
  const f = await setup(tx), { version } = await publish(tx, f.actor.id, f.profile.id);
  await activatePricingVersion(f.actor.id, f.profile.id, activation(version.id), rollbackClient(tx));
  expect((await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']))).toEqual({ states: [], fences: [] });
  await expect(selectedScopedPricingVersion(tx, ['DIGITAL'], null, new Date())).rejects.toThrow('not configured');
  expect((await selectedPricingVersion(tx, null, new Date())).version.id).toBe(version.id);
}));

it('derives coordinated scope generations and preserves digital state through physical pricing deactivation', async () => rehearsal(async tx => {
  const f = await setup(tx), { version } = await publish(tx, f.actor.id, f.profile.id);
  const control = await tx.marketplaceControl.findMany(), legacy = await tx.pricingConfig.findMany();
  const active = await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(version.id), rollbackClient(tx));
  const initial = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']);
  expect(initial.fences).toEqual([{ format: 'DIGITAL', revision: 1 }, { format: 'PHYSICAL', revision: 1 }]);
  expect(initial.states.map(s => ({ format: s.format, generation: s.generation, versionId: s.versionId })))
    .toEqual(['DIGITAL', 'PHYSICAL'].map(format => ({ format, generation: 1, versionId: version.id })));
  expect(initial.states.map(s => s.eventId)).toEqual(active.records.map(r => r.id));
  const digital = initial.states.find(s => s.format === 'DIGITAL')!, physical = initial.states.find(s => s.format === 'PHYSICAL')!;
  expect((await selectedScopedPricingVersion(tx, ['DIGITAL', 'PHYSICAL'], null, new Date())).version.id).toBe(version.id);
  await deactivateScopedPricingVersion(tx, f.actor.id, f.profile.id, { formats: ['PHYSICAL'], expectedGenerations: { PHYSICAL: 1 }, reason: 'Synthetic pricing stop' });
  const stopped = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']);
  expect(stopped.states.find(s => s.format === 'DIGITAL')).toEqual(digital);
  expect(stopped.states.find(s => s.format === 'PHYSICAL')).toMatchObject({ generation: 2, action: 'DEACTIVATE', versionId: version.id, activationEvidence: null });
  await expect(selectedScopedPricingVersion(tx, ['PHYSICAL'], null, new Date())).rejects.toThrow();
  expect((await selectedScopedPricingVersion(tx, ['DIGITAL'], null, new Date())).version.id).toBe(version.id);
  await expect(deactivateScopedPricingVersion(tx, f.actor.id, f.profile.id, { formats: ['PHYSICAL'], expectedGenerations: { PHYSICAL: 2 }, reason: 'No repeated stop' })).rejects.toMatchObject({ status: 409 });
  await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(version.id, ['PHYSICAL'], 2), rollbackClient(tx));
  const final = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']);
  expect(final.states.find(s => s.format === 'DIGITAL')).toEqual(digital);
  expect(final.fences).toEqual([{ format: 'DIGITAL', revision: 1 }, { format: 'PHYSICAL', revision: 3 }]);
  // A physical-only re-review cannot serve as the coordinated mixed review.
  await expect(selectedScopedPricingVersion(tx, ['DIGITAL', 'PHYSICAL'], null, new Date())).rejects.toThrow('coordinated review');
  const chain = await tx.$queryRaw<{ generation: number; previousEventId: string | null; id: string }[]>`
    SELECT "id", "generation", "previousEventId" FROM "PricingScopeEvent" WHERE "profileId" = ${f.profile.id} AND "format" = 'PHYSICAL' ORDER BY "generation"`;
  expect(chain.map(e => e.generation)).toEqual([1, 2, 3]);
  expect(chain[0].id).toBe(physical.eventId); expect(chain[1].previousEventId).toBe(chain[0].id); expect(chain[2].previousEventId).toBe(chain[1].id);
  expect(await tx.marketplaceControl.findMany()).toEqual(control); expect(await tx.pricingConfig.findMany()).toEqual(legacy);
  expect(await tx.pricingProfile.findUniqueOrThrow({ where: { id: f.profile.id } })).toMatchObject({ revision: 2, activeVersionId: null });
  expect(await tx.pricingProfileEvent.count({ where: { profileId: f.profile.id } })).toBe(2);
}));

it('requires a coordinated re-review after a shipping-only version replaces physical pricing', async () => rehearsal(async tx => {
  const f = await setup(tx), first = await publish(tx, f.actor.id, f.profile.id);
  await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(first.version.id), rollbackClient(tx));
  const before = await selectedScopedPricingVersion(tx, ['DIGITAL'], null, new Date('2030-01-01T00:00:00Z'));
  const configuration = structuredClone(f.draft.configuration); configuration.shipping.packagingCostPence++;
  await savePricingDraft(tx, f.actor.id, { profileId: f.profile.id, expectedRevision: 2, name: f.profile.name,
    draft: { ...f.draft, configuration }, reason: 'Synthetic shipping change' });
  const second = await publish(tx, f.actor.id, f.profile.id, 3);
  await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(second.version.id, ['PHYSICAL'], 1, 4), rollbackClient(tx));
  expect(await selectedScopedPricingVersion(tx, ['DIGITAL'], null, new Date('2030-01-01T00:00:00Z'))).toEqual(before);
  expect((await selectedScopedPricingVersion(tx, ['PHYSICAL'], null, new Date())).version.id).toBe(second.version.id);
  await expect(selectedScopedPricingVersion(tx, ['DIGITAL', 'PHYSICAL'], null, new Date())).rejects.toThrow('coordinated pricing composite');
  await activateScopedPricingVersion(f.actor.id, f.profile.id, { ...scopedActivation(second.version.id, ['DIGITAL', 'PHYSICAL'], 0, 4),
    expectedGenerations: { DIGITAL: 1, PHYSICAL: 2 } }, rollbackClient(tx));
  const mixed = await selectedScopedPricingVersion(tx, ['DIGITAL', 'PHYSICAL'], null, new Date());
  expect(mixed.version.id).toBe(second.version.id); expect(mixed.selections.map(s => s.generation)).toEqual([2, 3]);
}));

it('rejects SQL scope chain gaps, stale predecessors, cross-profile versions and revoked actors', async () => rehearsal(async tx => {
  const f = await setup(tx), { version } = await publish(tx, f.actor.id, f.profile.id);
  await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(version.id), rollbackClient(tx));
  const before = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']), digital = before.states.find(s => s.format === 'DIGITAL')!, physical = before.states.find(s => s.format === 'PHYSICAL')!;
  const evidence = pricingActivationEvidence(version, activation(version.id), new Date());
  const row = { profileId: f.profile.id, versionId: version.id, actorId: f.actor.id, format: 'DIGITAL' as const, generation: 2, previousEventId: digital.eventId, evidence };
  for (const invalid of [{ generation: 1 }, { generation: 3 }, { previousEventId: null }, { previousEventId: physical.eventId }]) {
    await rejected(tx, () => insertScopeEvent(tx, { ...row, ...invalid }), 'exact predecessor');
  }
  const other = await setup(tx), otherVersion = await publish(tx, other.actor.id, other.profile.id);
  await rejected(tx, () => insertScopeEvent(tx, { ...row, versionId: otherVersion.version.id }), 'another profile');
  await savePricingDraft(tx, f.actor.id, { profileId: f.profile.id, expectedRevision: 2, name: f.profile.name, draft: f.draft, reason: 'Synthetic second publication' });
  const next = await publish(tx, f.actor.id, f.profile.id, 3);
  await rejected(tx, () => insertScopeEvent(tx, { ...row, versionId: next.version.id, action: 'DEACTIVATE', evidence: null }), 'exact current');
  await tx.user.update({ where: { id: f.actor.id }, data: { role: 'USER' } });
  await rejected(tx, () => insertScopeEvent(tx, row), 'administrator required');
  expect(await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL'])).toEqual(before);
}));

it('rejects direct derived state/fence writes and scope history rewrites in SQL', async () => rehearsal(async tx => {
  const f = await setup(tx), { version } = await publish(tx, f.actor.id, f.profile.id);
  await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(version.id), rollbackClient(tx));
  const before = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']), eventId = before.states[0].eventId;
  await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingScopeState" ("profileId", "format", "eventId") VALUES (${f.profile.id}, 'DIGITAL', ${eventId})`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`UPDATE "PricingScopeState" SET "eventId" = ${eventId} WHERE "profileId" = ${f.profile.id}`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`DELETE FROM "PricingScopeState" WHERE "profileId" = ${f.profile.id}`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingScopeFence" ("format", "revision") VALUES ('DIGITAL', 1)`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`UPDATE "PricingScopeFence" SET "revision" = 0 WHERE "format" = 'DIGITAL'`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`DELETE FROM "PricingScopeFence" WHERE "format" = 'DIGITAL'`, 'written directly');
  await rejected(tx, () => tx.$executeRaw`UPDATE "PricingScopeEvent" SET "reason" = 'Rewrite' WHERE "id" = ${eventId}`, 'append-only');
  await rejected(tx, () => tx.$executeRaw`DELETE FROM "PricingScopeEvent" WHERE "id" = ${eventId}`, 'append-only');
  expect(await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL'])).toEqual(before);
}));

it('checks explicit scope evidence, actual component dependencies and hard-limit overrides in SQL', async () => rehearsal(async tx => {
  const config = syntheticMarketplacePricing(); config.profitability.hard.contributionPence = 999999;
  const f = await setup(tx, 'STANDARD', { configuration: config }), { version } = await publish(tx, f.actor.id, f.profile.id);
  const reason = 'Synthetic exact-version scoped override, not customer quote authority';
  const evidence = pricingActivationEvidence(version, { ...activation(version.id), hardLimitOverrideReason: reason }, new Date());
  const row = { profileId: f.profile.id, versionId: version.id, actorId: f.actor.id, format: 'DIGITAL' as const, generation: 1, evidence, hardLimitOverrideReason: reason };
  const missing = { ...evidence } as Record<string, unknown>; delete missing.formats;
  await rejected(tx, () => insertScopeEvent(tx, { ...row, evidence: missing }), 'Explicit reviewed');
  for (const invalid of [{ ...evidence, versionId: 'different' }, { ...evidence, configurationDigest: 'a'.repeat(64) },
    { ...evidence, engineVersion: 2 }, { ...evidence, pricingDependencies: {} }]) {
    await rejected(tx, () => insertScopeEvent(tx, { ...row, evidence: invalid }), 'component evidence');
  }
  const physical = pricingActivationEvidence(version, { ...activation(version.id), formats: ['PHYSICAL'], hardLimitOverrideReason: reason }, new Date());
  await rejected(tx, () => insertScopeEvent(tx, { ...row, evidence: physical }), 'component evidence');
  await rejected(tx, () => insertScopeEvent(tx, { ...row, hardLimitOverrideReason: null }), 'recorded scoped administrator override');
  await insertScopeEvent(tx, row); await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
  expect((await readScopedPricingStates(tx, ['DIGITAL'])).states[0].activationEvidence).toEqual(JSON.parse(JSON.stringify(evidence)));
  expect(() => requireCheckoutEconomics(calculateMarketplace(config, pricingInput()))).toThrow();
}));

it('applies SQL fallback/code/schedule conflicts within each format and rolls back rejected derivation', async () => rehearsal(async tx => {
  const standard = await setup(tx), s = await publish(tx, standard.actor.id, standard.profile.id);
  await activateScopedPricingVersion(standard.actor.id, standard.profile.id, scopedActivation(s.version.id), rollbackClient(tx));
  const coded = await setup(tx, 'CODE'), c = await publish(tx, coded.actor.id, coded.profile.id);
  const otherCode = await setup(tx, 'CODE'), oc = await publish(tx, otherCode.actor.id, otherCode.profile.id);
  const auto = await setup(tx, 'AUTOMATIC'), a = await publish(tx, auto.actor.id, auto.profile.id);
  const otherAuto = await setup(tx, 'AUTOMATIC'), oa = await publish(tx, otherAuto.actor.id, otherAuto.profile.id);
  for (const [f, version, format] of [[coded, c.version, 'DIGITAL'], [otherCode, oc.version, 'PHYSICAL'],
    [auto, a.version, 'DIGITAL'], [otherAuto, oa.version, 'PHYSICAL']] as const) {
    await activateScopedPricingVersion(f.actor.id, f.profile.id, scopedActivation(version.id, [format]), rollbackClient(tx));
  }
  const before = await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']);
  for (const version of [oc.version, oa.version]) {
    await rejected(tx, async () => {
      await insertScopeEvent(tx, { profileId: version.profileId, versionId: version.id, actorId: standard.actor.id,
        format: 'DIGITAL', generation: 1, evidence: pricingActivationEvidence(version, activation(version.id), new Date()) });
      await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
    }, 'schedules and codes');
    expect(await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL'])).toEqual(before);
  }
  const duplicateStandard = await setup(tx), ds = await publish(tx, duplicateStandard.actor.id, duplicateStandard.profile.id);
  await rejected(tx, async () => {
    await insertScopeEvent(tx, { profileId: duplicateStandard.profile.id, versionId: ds.version.id, actorId: standard.actor.id,
      format: 'DIGITAL', generation: 1, evidence: pricingActivationEvidence(ds.version, activation(ds.version.id), new Date()) });
    await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
  }, 'Standard fallback');
  const digital = before.states.find(state => state.profileId === standard.profile.id && state.format === 'DIGITAL')!;
  await rejected(tx, async () => {
    await insertScopeEvent(tx, { profileId: standard.profile.id, versionId: s.version.id, actorId: standard.actor.id,
      format: 'DIGITAL', generation: 2, previousEventId: digital.eventId, action: 'DEACTIVATE', evidence: null });
    await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
  }, 'Standard fallback');
  const at = new Date('2030-01-01T00:00:00Z');
  expect((await selectedScopedPricingVersion(tx, ['DIGITAL'], 'synthetic', at)).version.id).toBe(c.version.id);
  expect((await selectedScopedPricingVersion(tx, ['PHYSICAL'], 'synthetic', at)).version.id).toBe(oc.version.id);
  await expect(selectedScopedPricingVersion(tx, ['DIGITAL', 'PHYSICAL'], 'synthetic', at)).rejects.toThrow('coordinated pricing composite');
  expect((await selectedScopedPricingVersion(tx, ['DIGITAL'], null, new Date('2030-02-01T00:00:00Z'))).version.id).toBe(s.version.id);
  expect(await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL'])).toEqual(before);
}));

it('rolls back initial scope state and fences when SQL qualification has no Standard fallback', async () => rehearsal(async tx => {
  const f = await setup(tx, 'CODE'), { version } = await publish(tx, f.actor.id, f.profile.id);
  await rejected(tx, async () => {
    await insertScopeEvent(tx, { profileId: f.profile.id, versionId: version.id, actorId: f.actor.id, format: 'DIGITAL',
      generation: 1, evidence: pricingActivationEvidence(version, activation(version.id), new Date()) });
    await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
  }, 'Standard fallback');
  expect(await readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL'])).toEqual({ states: [], fences: [] });
}));
