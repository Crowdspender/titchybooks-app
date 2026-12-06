import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Prisma, PricingProfileVersion } from '@prisma/client';
import { digest } from '@/lib/pricing/offer';
import { pricingActivationEvidence } from '@/lib/marketplace/pricing/profiles';
import { activateScopedPricingVersion, deactivateScopedPricingVersion, readScopedPricingStates,
  selectedScopedPricingVersion, selectScopedPricingSnapshot, createScopedPricingDeclaration, verifyScopedPricingDeclaration,
  readScopedPricingDeclaration, requireHistoryAwareScopedPricingDeclaration, type PricingSalesFormat, type ScopedPricingState } from '@/lib/marketplace/pricing/scopes';
import { pricingInput, syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';

const now = new Date('2030-01-01T00:00:00.000Z');
function version(id = 'standard-v1', profileId = 'standard', configuration = syntheticMarketplacePricing(),
  terms: Partial<PricingProfileVersion> = {}): PricingProfileVersion {
  return { id, profileId, number: 1, sourceRevision: 1, name: 'Synthetic pricing', configuration,
    configurationDigest: digest(configuration), kind: 'STANDARD', code: null, startsAt: null, endsAt: null,
    approvedById: 'synthetic-admin', evidenceReference: 'Synthetic only', createdAt: now, ...terms } as PricingProfileVersion;
}
function input(v: PricingProfileVersion, formats: PricingSalesFormat[] = ['DIGITAL', 'PHYSICAL'], generation = 0) {
  return { expectedRevision: 2, versionId: v.id, formats, expectedGenerations: Object.fromEntries(formats.map(format => [format, generation])),
    destinations: formats.includes('PHYSICAL') ? [pricingInput().destination] : [], reason: 'Synthetic scoped review',
    acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null };
}
function state(v: PricingProfileVersion, format: PricingSalesFormat, reviewed: PricingSalesFormat[] = ['DIGITAL', 'PHYSICAL'], generation = 1): ScopedPricingState {
  const { expectedGenerations: _generations, ...qualification } = input(v, reviewed);
  void _generations;
  return { profileId: v.profileId, format, versionId: v.id, generation, eventId: `${v.id}-${format}-${generation}`,
    action: 'ACTIVATE', activationEvidence: pricingActivationEvidence(v, qualification, now) };
}
function mockTransaction(states: ScopedPricingState[] = [], versions = [version()],
  events: (ScopedPricingState & { createdAt: Date })[] = states.map(row => ({ ...row, createdAt: now }))) {
  const commands: { sql: string; values: unknown[] }[] = [];
  // Rows this transaction retains replace the superseded scope state, exactly as
  // the deferred PricingScopeEvent_selection constraint does inside one real
  // fenced transaction.
  const retained = new Map<string, ScopedPricingState>(states.map(row => [`${row.profileId}:${row.format}`, row]));
  const live = () => [...retained.values()];
  const tx = { $executeRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join(''); commands.push({ sql, values });
      if (sql.includes('INSERT INTO "PricingScopeEvent"')) {
        const [eventId, profileId, format, generation, , versionId, action, , , evidence] = values as unknown[];
        retained.set(`${profileId}:${format}`, { eventId, profileId, format, generation, versionId, action,
          activationEvidence: evidence === null ? null : JSON.parse(evidence as string) } as ScopedPricingState);
      }
      return 1;
    }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join(''); commands.push({ sql, values });
      const requested = Array.isArray(values[0]) ? values[0] as string[] : null;
      if (sql.includes('PricingScopeFence')) {
        return [...new Set(live().map(row => row.format))].filter(format => !requested || requested.includes(format))
          .map(format => ({ format, revision: 1 }));
      }
      if (sql.includes('PricingScopeState')) {
        const rows = requested ? live().filter(row => requested.includes(row.format)) : live();
        return sql.includes(`e."action" = 'ACTIVATE'`) ? rows.filter(row => row.action === 'ACTIVATE') : rows;
      }
      if (sql.includes('FROM "PricingScopeEvent"')) return events;
      // Continuity state starts empty: authority is only ever established by a
      // governed activation, never by a fixture or a migration.
      if (sql.includes('PricingDependencyState')) return [];
      return [{ id: 'synthetic-admin' }];
    }),
    user: { findUnique: vi.fn().mockResolvedValue({ role: 'ADMIN' }) },
    pricingScopeEvent: { findMany: vi.fn(async ({ where }: { where: { format: { in: string[] }; createdAt: { lte: Date } } }) =>
      events.filter(row => where.format.in.includes(row.format) && row.createdAt <= where.createdAt.lte)
        .map(row => ({ id: row.eventId, profileId: row.profileId, format: row.format, action: row.action, versionId: row.versionId, generation: row.generation }))) },
    pricingProfile: { findUnique: vi.fn().mockResolvedValue({ id: 'standard', revision: 2 }) },
    pricingProfileVersion: { findUnique: vi.fn().mockImplementation(async ({ where }: { where: { id: string } }) => versions.find(v => v.id === where.id)),
      findMany: vi.fn().mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => versions.filter(v => where.id.in.includes(v.id))) } };
  const client = { $transaction: vi.fn(async (work: (transaction: Prisma.TransactionClient) => Promise<unknown>) =>
    work(tx as unknown as Prisma.TransactionClient)) } as unknown as NonNullable<Parameters<typeof activateScopedPricingVersion>[3]>;
  return { tx: tx as unknown as Prisma.TransactionClient, mock: tx, commands, client };
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('coordinated composite scoped pricing selection', () => {
  it.each([{ formats: ['DIGITAL'] }, { formats: ['PHYSICAL'] }, { formats: ['DIGITAL', 'PHYSICAL'] }, { formats: ['PHYSICAL', 'DIGITAL'] }])(
    'selects explicit $formats with immutable scope provenance', ({ formats }) => {
      const v = version(), states = [state(v, 'DIGITAL'), state(v, 'PHYSICAL')];
      const result = selectScopedPricingSnapshot(states, [v], formats as PricingSalesFormat[], null, now);
      expect(result.version.id).toBe(v.id); expect(result.previewExpiresAt.toISOString()).toBe('2030-01-01T00:10:00.000Z');
      expect(result.selections.map(s => s.format)).toEqual([...formats].sort());
      expect(result.selections.every(s => s.generation === 1 && s.versionId === v.id)).toBe(true);
      expect(Object.isFrozen(result)).toBe(true); expect(Object.isFrozen(result.selections)).toBe(true);
    });
  it('keeps the original digital selection when only physical shipping is replaced', () => {
    const previous = version(), changed = syntheticMarketplacePricing(); changed.shipping.packagingCostPence++;
    const next = version('standard-v2', 'standard', changed);
    const digital = state(previous, 'DIGITAL', ['DIGITAL']), physical = state(previous, 'PHYSICAL', ['PHYSICAL']);
    const before = selectScopedPricingSnapshot([digital, physical], [previous], ['DIGITAL'], null, now);
    const states = [digital, state(next, 'PHYSICAL', ['PHYSICAL'], 2)];
    const after = selectScopedPricingSnapshot(states, [previous, next], ['DIGITAL'], null, now);
    expect(after).toEqual(before);
    expect(selectScopedPricingSnapshot(states, [previous, next], ['PHYSICAL'], null, now).version.id).toBe(next.id);
    expect(() => selectScopedPricingSnapshot(states, [previous, next], ['DIGITAL', 'PHYSICAL'], null, now)).toThrow('coordinated pricing composite');
    expect(digital).toEqual(state(previous, 'DIGITAL', ['DIGITAL']));
  });
  it('does not treat equal component hashes on different versions as coordinated mixed pricing', () => {
    const first = version(), second = version('standard-v2');
    expect(() => selectScopedPricingSnapshot([state(first, 'DIGITAL'), state(second, 'PHYSICAL')], [first, second], ['DIGITAL', 'PHYSICAL'], null, now)).toThrow('coordinated pricing composite');
  });
  it('requires both selected approvals to include the coordinated two-format review', () => {
    const v = version();
    expect(() => selectScopedPricingSnapshot([state(v, 'DIGITAL', ['DIGITAL']), state(v, 'PHYSICAL', ['PHYSICAL'])], [v], ['DIGITAL', 'PHYSICAL'], null, now)).toThrow('coordinated review');
  });
  it('does not require shipping or physical approval for a digital selection', () => {
    const c = syntheticMarketplacePricing(); c.shipping.services = []; c.physical.tiersEnabled = false; c.physical.tiers = []; c.physical.basePence = 99_999_999;
    const v = version('digital-only', 'standard', c);
    expect(selectScopedPricingSnapshot([state(v, 'DIGITAL', ['DIGITAL'])], [v], ['DIGITAL'], null, now).version.id).toBe(v.id);
    expect(() => selectScopedPricingSnapshot([state(v, 'DIGITAL', ['DIGITAL'])], [v], ['PHYSICAL'], null, now)).toThrow();
  });
  it('does not fall back to global active versions when a scope is missing or inactive', () => {
    const v = version(), inactive = { ...state(v, 'DIGITAL'), action: 'DEACTIVATE' as const, activationEvidence: null };
    for (const states of [[], [inactive]]) expect(() => selectScopedPricingSnapshot(states, [v], ['DIGITAL'], null, now)).toThrow();
  });
  it('preserves automatic schedule boundaries per scope and never blends an active promotion with Standard', () => {
    const base = version(), auto = version('auto-v1', 'automatic', syntheticMarketplacePricing(), {
      kind: 'AUTOMATIC', startsAt: now, endsAt: new Date(now.getTime() + 60_000) });
    const states = [state(base, 'DIGITAL'), state(base, 'PHYSICAL'), state(auto, 'DIGITAL', ['DIGITAL'])];
    const result = selectScopedPricingSnapshot(states, [base, auto], ['DIGITAL'], null, now);
    expect(result.version.id).toBe(auto.id); expect(result.previewExpiresAt.toISOString()).toBe(auto.endsAt!.toISOString());
    expect(() => selectScopedPricingSnapshot(states, [base, auto], ['DIGITAL', 'PHYSICAL'], null, now)).toThrow('coordinated pricing composite');
    expect(selectScopedPricingSnapshot(states, [base, auto], ['DIGITAL', 'PHYSICAL'], null, auto.endsAt!).version.id).toBe(base.id);
  });
  it('rejects a code not reviewed for every selected format without silent fallback', () => {
    const base = version(), promo = version('code-v1', 'promotion', syntheticMarketplacePricing(), { kind: 'CODE', code: 'SYNTHETIC' });
    const states = [state(base, 'DIGITAL'), state(base, 'PHYSICAL'), state(promo, 'DIGITAL', ['DIGITAL'])];
    expect(selectScopedPricingSnapshot(states, [base, promo], ['DIGITAL'], 'synthetic', now).version.id).toBe(promo.id);
    expect(() => selectScopedPricingSnapshot(states, [base, promo], ['PHYSICAL'], 'synthetic', now)).toThrow('invalid or expired');
    expect(() => selectScopedPricingSnapshot(states, [base, promo], ['DIGITAL', 'PHYSICAL'], 'synthetic', now)).toThrow('invalid or expired');
  });
  it.each(['DIGEST', 'VERSION', 'PROFILE', 'FORMAT', 'DEPENDENCY', 'DUPLICATE', 'MISSING', 'LEGACY'] as const)(
    'rejects forged or incomplete scoped pricing %s', kind => {
      const v = version(), s = state(v, 'DIGITAL'), raw = [s];
      const evidence = structuredClone(s.activationEvidence) as Record<string, unknown>;
      if (kind === 'DIGEST') v.configurationDigest = 'a'.repeat(64);
      if (kind === 'VERSION') evidence.versionId = 'different';
      if (kind === 'PROFILE') s.profileId = 'different';
      if (kind === 'FORMAT') evidence.formats = ['PHYSICAL'];
      if (kind === 'DEPENDENCY') evidence.pricingDependencies = {};
      if (kind === 'DUPLICATE') raw.push(s);
      if (kind === 'MISSING') s.versionId = 'missing';
      if (kind === 'LEGACY') delete evidence.formats;
      s.activationEvidence = evidence;
      expect(() => selectScopedPricingSnapshot(raw, [v], ['DIGITAL'], null, now)).toThrow();
    });
  it.each([{ formats: [] }, { formats: ['DIGITAL', 'DIGITAL'] }, { formats: ['PRODUCTION'] }])('rejects invalid selected formats $formats', ({ formats }) => {
    const v = version();
    expect(() => selectScopedPricingSnapshot([state(v, 'DIGITAL')], [v], formats as never, null, now)).toThrow();
  });
});

describe('immutable scoped pricing declarations', () => {
  function fixture(formats: PricingSalesFormat[] = ['DIGITAL', 'PHYSICAL']) {
    const v = version(), states = formats.map(format => state(v, format));
    const declaration = createScopedPricingDeclaration(selectScopedPricingSnapshot(states, [v], formats, null, now));
    return { v, states, declaration, events: states.map(row => ({ ...row, createdAt: now })) };
  }
  it.each([{ formats: ['DIGITAL'] }, { formats: ['PHYSICAL'] }, { formats: ['DIGITAL', 'PHYSICAL'] }])(
    'binds exact $formats events and the full composite without shipping on digital-only', ({ formats }) => {
      const f = fixture(formats as PricingSalesFormat[]);
      expect(verifyScopedPricingDeclaration(f.declaration, f.v, formats as PricingSalesFormat[], f.events, now)).toEqual(f.declaration);
      expect(f.declaration.configurationDigest).toBe(digest(f.v.configuration));
      expect(f.declaration.selections.map(row => row.eventId)).toEqual(f.states.map(row => row.eventId));
      const dependencies = f.declaration.pricingDependencies as { references: { kind: string }[] };
      expect(dependencies.references.some(row => row.kind === 'SHIPPING')).toBe(formats.includes('PHYSICAL'));
    });
  it('freezes every declaration container without freezing caller-owned version or evidence', () => {
    const f = fixture(), declaration = f.declaration;
    const dependencies = declaration.pricingDependencies as { formats: string[]; references: object[] };
    for (const value of [declaration, declaration.formats, declaration.selections, ...declaration.selections,
      dependencies, dependencies.formats, dependencies.references, ...dependencies.references]) expect(Object.isFrozen(value)).toBe(true);
    const raw = structuredClone(declaration);
    const verified = verifyScopedPricingDeclaration(raw, f.v, ['DIGITAL', 'PHYSICAL'], f.events, now);
    raw.selections[0].generation++;
    expect(verified.selections[0].generation).toBe(1);
    expect(Object.isFrozen(f.v)).toBe(false);
    expect(Object.isFrozen(f.events[0].activationEvidence)).toBe(false);
  });
  it.each(['DOMAIN', 'ENGINE', 'VERSION', 'DIGEST', 'DEPENDENCIES', 'ORDER', 'FORMATS', 'OMISSION', 'EXTRA',
    'DESCRIPTOR_EXTRA', 'PROFILE', 'DESCRIPTOR_VERSION', 'EVENT', 'GENERATION', 'DUPLICATE'] as const)(
    'rejects forged or noncanonical declaration %s', kind => {
      const f = fixture(), raw = structuredClone(f.declaration);
      if (kind === 'DOMAIN') Object.assign(raw, { domain: 'different' });
      if (kind === 'ENGINE') Object.assign(raw, { engineVersion: 2 });
      if (kind === 'VERSION') raw.profileVersionId = 'different';
      if (kind === 'DIGEST') raw.configurationDigest = 'a'.repeat(64);
      if (kind === 'DEPENDENCIES') raw.pricingDependencies = {};
      if (kind === 'ORDER') raw.selections.reverse();
      if (kind === 'FORMATS') raw.formats.reverse();
      if (kind === 'OMISSION') raw.selections.pop();
      if (kind === 'EXTRA') Object.assign(raw, { authorized: true });
      if (kind === 'DESCRIPTOR_EXTRA') Object.assign(raw.selections[0], { authorized: true });
      if (kind === 'PROFILE') raw.selections[0].profileId = 'different';
      if (kind === 'DESCRIPTOR_VERSION') raw.selections[0].versionId = 'different';
      if (kind === 'EVENT') raw.selections[0].eventId = 'different';
      if (kind === 'GENERATION') raw.selections[0].generation++;
      if (kind === 'DUPLICATE') raw.selections[1] = raw.selections[0];
      expect(() => verifyScopedPricingDeclaration(raw, f.v, ['DIGITAL', 'PHYSICAL'], f.events, now)).toThrow();
    });
  it.each([0, -1, 1.5, 2_147_483_648, Infinity])('rejects invalid retained generation %s', generation => {
    const f = fixture(['DIGITAL']), raw = structuredClone(f.declaration); raw.selections[0].generation = generation;
    expect(() => verifyScopedPricingDeclaration(raw, f.v, ['DIGITAL'], f.events, now)).toThrow();
  });
  it.each(['MISSING', 'DUPLICATE', 'FUTURE', 'INVALID_DATE', 'DEACTIVATED', 'FORMAT', 'PROFILE', 'VERSION',
    'GENERATION', 'EVIDENCE', 'NONCANONICAL_REVIEW', 'UNCOORDINATED'] as const)('rejects invalid retained event %s', kind => {
    const f = fixture(), events = structuredClone(f.events);
    if (kind === 'MISSING') events.pop();
    if (kind === 'DUPLICATE') events[1] = events[0];
    if (kind === 'FUTURE') events[0].createdAt = new Date(now.getTime() + 1);
    if (kind === 'INVALID_DATE') events[0].createdAt = new Date(NaN);
    if (kind === 'DEACTIVATED') events[0].action = 'DEACTIVATE';
    if (kind === 'FORMAT') events[0].format = 'PHYSICAL';
    if (kind === 'PROFILE') events[0].profileId = 'different';
    if (kind === 'VERSION') events[0].versionId = 'different';
    if (kind === 'GENERATION') events[0].generation++;
    if (kind === 'EVIDENCE') events[0].activationEvidence = {};
    if (kind === 'NONCANONICAL_REVIEW') Object.assign(events[0].activationEvidence as object, { formats: ['PHYSICAL', 'DIGITAL'] });
    if (kind === 'UNCOORDINATED') events[0] = { ...state(f.v, 'DIGITAL', ['DIGITAL']), createdAt: now };
    expect(() => verifyScopedPricingDeclaration(f.declaration, f.v, ['DIGITAL', 'PHYSICAL'], events, now)).toThrow();
  });
  it('rejects an invalid historical evaluation time and tampered full composite', () => {
    const f = fixture();
    expect(() => verifyScopedPricingDeclaration(f.declaration, f.v, ['DIGITAL', 'PHYSICAL'], f.events, new Date(NaN))).toThrow();
    const configuration = syntheticMarketplacePricing(); configuration.shipping.packagingCostPence++;
    expect(() => verifyScopedPricingDeclaration(f.declaration, { ...f.v, configuration } as PricingProfileVersion,
      ['DIGITAL', 'PHYSICAL'], f.events, now)).toThrow();
  });
  it('reads only retained review events with no current state, authority, role or write lookup', async () => {
    const f = fixture(), tx = mockTransaction(f.states, [f.v]);
    tx.mock.user.findUnique.mockResolvedValue({ role: 'USER' });
    expect(await readScopedPricingDeclaration(tx.tx, f.declaration, f.v, ['PHYSICAL', 'DIGITAL'], now)).toEqual(f.declaration);
    expect(tx.commands).toHaveLength(1);
    expect(tx.commands[0].sql).toContain('FROM "PricingScopeEvent"');
    expect(tx.commands[0].values).toEqual([f.declaration.selections.map(row => row.eventId)]);
    expect(tx.mock.user.findUnique).not.toHaveBeenCalled(); expect(tx.mock.$executeRaw).not.toHaveBeenCalled();
    expect(tx.mock.pricingProfileVersion.findMany).not.toHaveBeenCalled();
  });
  it('preserves historical interpretation after current deactivation but blocks fresh acceptance', async () => {
    const f = fixture(['DIGITAL']), inactive = { ...f.states[0], action: 'DEACTIVATE' as const, activationEvidence: null };
    expect(verifyScopedPricingDeclaration(f.declaration, f.v, ['DIGITAL'], f.events, now)).toEqual(f.declaration);
    const tx = mockTransaction([inactive], [f.v]);
    await expect(requireHistoryAwareScopedPricingDeclaration(tx.tx, f.declaration, f.v, ['DIGITAL'], null, now, () => now)).rejects.toMatchObject({ status: 409 });
  });
  it('accepts unchanged historical provenance and rejects a review that already moved at quote time', async () => {
    const f = fixture(['DIGITAL']), tx = mockTransaction(f.states, [f.v]);
    await expect(requireHistoryAwareScopedPricingDeclaration(tx.tx, f.declaration, f.v, ['DIGITAL'], null, now, () => now)).resolves.toBeUndefined();
    const changed = mockTransaction([state(f.v, 'DIGITAL', ['DIGITAL', 'PHYSICAL'], 3)], [f.v]);
    await expect(requireHistoryAwareScopedPricingDeclaration(changed.tx, f.declaration, f.v, ['DIGITAL'], null, now, () => now)).rejects.toMatchObject({ status: 409 });
  });
  it('keeps digital acceptance independent of a later physical-only replacement and still refuses a divergent mixed composite', async () => {
    const f = fixture(), configuration = syntheticMarketplacePricing(); configuration.shipping.packagingCostPence++;
    const next = version('standard-v2', 'standard', configuration), states = [f.states[0], state(next, 'PHYSICAL', ['PHYSICAL'], 2)];
    // The replacement is retained history created after the quote's own timepoint,
    // so it cannot change what the quote was issued against.
    const later = new Date(now.getTime() + 3_600_000);
    const history = [{ ...f.states[0], createdAt: now }, { ...f.states[1], createdAt: now }, { ...states[1], createdAt: later }];
    const digital = fixture(['DIGITAL']), tx = mockTransaction([states[0]], [f.v, next], history);
    await expect(requireHistoryAwareScopedPricingDeclaration(tx.tx, digital.declaration, f.v, ['DIGITAL'], null, now, () => now)).resolves.toBeUndefined();
    const mixed = mockTransaction(states, [f.v, next], history);
    await expect(requireHistoryAwareScopedPricingDeclaration(mixed.tx, f.declaration, f.v, ['DIGITAL', 'PHYSICAL'], null, now, () => now)).rejects.toThrow('coordinated pricing composite');
  });
  it('no longer refuses an acceptance purely because today selects a different composite', async () => {
    const base = version(), auto = version('auto-v1', 'automatic', syntheticMarketplacePricing(), {
      kind: 'AUTOMATIC', startsAt: now, endsAt: new Date(now.getTime() + 1000) });
    const states = [state(base, 'DIGITAL'), state(auto, 'DIGITAL')], formats: PricingSalesFormat[] = ['DIGITAL'];
    const declaration = createScopedPricingDeclaration(selectScopedPricingSnapshot(states, [base, auto], formats, null, now));
    const tx = mockTransaction(states, [base, auto]), clock = vi.fn(() => {
      // The current selection is still sampled only after the fence waits.
      expect(tx.commands.at(-1)?.sql).toContain('FOR SHARE OF s');
      return auto.endsAt!;
    });
    // The promotion has ended, so today's winner is the Standard composite. That is
    // not a staleness reason on its own: the quote's own preview expiry and the
    // continuity generations decide, so this basis check resolves.
    await expect(requireHistoryAwareScopedPricingDeclaration(tx.tx, declaration, auto, formats, null, now, clock)).resolves.toBeUndefined();
    expect(clock).toHaveBeenCalledOnce();
  });
  it('propagates serialization failure before clock evaluation', async () => {
    const f = fixture(['DIGITAL']), tx = mockTransaction(f.states, [f.v]), clock = vi.fn(() => now);
    const error = Object.assign(new Error('obsolete scope snapshot'), { code: '40001' });
    tx.mock.$queryRaw.mockRejectedValueOnce(error);
    await expect(requireHistoryAwareScopedPricingDeclaration(tx.tx, f.declaration, f.v, ['DIGITAL'], null, now, clock)).rejects.toBe(error);
    expect(clock).not.toHaveBeenCalled();
  });
});

describe('scoped pricing transaction foundations remain separate from checkout', () => {
  it('uses changed scope row fences and never swallows serialization errors', async () => {
    const v = version(), f = mockTransaction([state(v, 'DIGITAL')]);
    await selectedScopedPricingVersion(f.tx, ['DIGITAL'], null, now);
    expect(f.commands[0].sql).toContain('741010, 1');
    expect(f.commands[1].sql).toContain('PricingScopeFence'); expect(f.commands[1].sql).toContain('FOR SHARE');
    expect(f.commands[2].sql).toContain('FOR SHARE OF s');
    const obsolete = Object.assign(new Error('obsolete snapshot'), { code: '40001' });
    f.mock.$queryRaw.mockRejectedValueOnce(obsolete);
    await expect(readScopedPricingStates(f.tx, ['DIGITAL'])).rejects.toBe(obsolete);
  });
  it('fails closed on missing or malformed row fences', async () => {
    const v = version(), f = mockTransaction([state(v, 'DIGITAL')]);
    f.mock.$queryRaw.mockResolvedValueOnce([]);
    await expect(selectedScopedPricingVersion(f.tx, ['DIGITAL'], null, now)).rejects.toThrow('Scoped pricing changed');
    const empty = mockTransaction();
    await expect(selectedScopedPricingVersion(empty.tx, ['DIGITAL'], null, now)).rejects.toThrow('not configured');
  });
  it.each([0, -1, 1.5, NaN, 2_147_483_648])('rejects invalid fence revision %s even with no active states', async revision => {
    const f = mockTransaction();
    f.mock.$queryRaw.mockResolvedValueOnce([{ format: 'DIGITAL', revision }]);
    await expect(readScopedPricingStates(f.tx, ['DIGITAL'])).rejects.toMatchObject({ status: 409 });
  });
  it.each([{ fences: [{ format: 'PHYSICAL' as const, revision: 1 }] },
    { fences: [{ format: 'DIGITAL' as const, revision: 1 }, { format: 'DIGITAL' as const, revision: 2 }] }])(
    'rejects duplicate or unrelated format fences $fences', async ({ fences }) => {
      const f = mockTransaction(); f.mock.$queryRaw.mockResolvedValueOnce(fences);
      await expect(readScopedPricingStates(f.tx, ['DIGITAL'])).rejects.toMatchObject({ status: 409 });
    });
  it('records only a selected digital generation without mutating global controls or old pricing', async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const v = version(), f = mockTransaction();
    expect(await activateScopedPricingVersion('synthetic-admin', v.profileId, input(v, ['DIGITAL']), f.client)).toMatchObject({ records: [{ format: 'DIGITAL', generation: 1 }] });
    const inserts = f.commands.filter(c => c.sql.includes('INSERT INTO "PricingScopeEvent"'));
    expect(inserts).toHaveLength(1);
    expect(inserts[0].values.slice(1, 7)).toEqual(['standard', 'DIGITAL', 1, null, 'standard-v1', 'ACTIVATE']);
    expect(JSON.parse(inserts[0].values[9] as string).formats).toEqual(['DIGITAL']);
    expect(f.commands.some(c => c.sql.includes('MarketplaceControl') || c.sql.includes('UPDATE "PricingProfile"') || c.sql.includes('Order'))).toBe(false);
    const constraints = f.commands.findIndex(c => c.sql.includes('SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE'));
    expect(constraints).toBeGreaterThan(-1);
    // The admitted transition then derives continuity, and only for the keys whose
    // scope this activation actually made live. A digital-only activation can never
    // establish physical economics, shipping or physical authority.
    const continuity = f.commands.filter(c => c.sql.includes('INSERT INTO "PricingDependency'));
    expect(continuity.length).toBeGreaterThan(0);
    expect(continuity.every(c => f.commands.indexOf(c) > constraints)).toBe(true);
    expect(continuity.some(c => c.values.includes('DIGITAL'))).toBe(true);
    expect(continuity.some(c => c.values.includes('PHYSICAL'))).toBe(false);
  });
  it('records coordinated review for both scopes with no partial-format input default', async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const v = version(), f = mockTransaction();
    const result = await activateScopedPricingVersion('synthetic-admin', v.profileId, input(v), f.client);
    expect(result.records.map(r => r.format)).toEqual(['DIGITAL', 'PHYSICAL']);
    expect(f.commands.filter(c => c.sql.includes('INSERT INTO "PricingScopeEvent"')).map(c => JSON.parse(c.values[9] as string).formats)).toEqual([['DIGITAL', 'PHYSICAL'], ['DIGITAL', 'PHYSICAL']]);
  });
  it.each(['GENERATION', 'ROLE', 'VERSION', 'REVISION', 'CONFIGURATION', 'OWNERSHIP', 'EXPIRY'] as const)('rechecks final %s before any scoped write', async kind => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const v = version(), f = mockTransaction();
    let calls = 0;
    vi.mocked(f.client.$transaction).mockImplementation((async (work: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      if (++calls === 2) {
        if (kind === 'ROLE') f.mock.user.findUnique.mockResolvedValueOnce({ role: 'USER' });
        if (kind === 'VERSION') f.mock.pricingProfileVersion.findUnique.mockResolvedValueOnce({ ...v, configurationDigest: 'a'.repeat(64) });
        if (kind === 'REVISION') f.mock.pricingProfile.findUnique.mockResolvedValueOnce({ id: 'standard', revision: 3 });
        if (kind === 'CONFIGURATION') {
          const configuration = syntheticMarketplacePricing(); configuration.digital.basePence++;
          f.mock.pricingProfileVersion.findUnique.mockResolvedValueOnce({ ...v, configuration });
        }
        if (kind === 'OWNERSHIP') f.mock.pricingProfileVersion.findUnique.mockResolvedValueOnce({ ...v, profileId: 'other' });
        if (kind === 'EXPIRY') f.mock.pricingProfileVersion.findUnique.mockResolvedValueOnce({ ...v, endsAt: now });
        if (kind === 'GENERATION') f.mock.$queryRaw.mockImplementationOnce(async () => [{ id: 'synthetic-admin' }])
          .mockImplementationOnce(async () => [{ format: 'DIGITAL', revision: 2 }]).mockImplementationOnce(async () => [state(v, 'DIGITAL')]);
      }
      return work(f.tx);
    }) as never);
    await expect(activateScopedPricingVersion('synthetic-admin', v.profileId, input(v, ['DIGITAL']), f.client))
      .rejects.toMatchObject({ status: kind === 'ROLE' ? 403 : 409 });
    expect(calls).toBe(2);
    expect(f.commands.filter(c => c.sql.includes('INSERT INTO'))).toHaveLength(0);
  });
  it.each([{ DIGITAL: 0, PHYSICAL: 0 }, {}, { DIGITAL: -1 }, { DIGITAL: 0, OTHER: 0 }])(
    'rejects missing, extra or invalid generations %j before transaction work', async expectedGenerations => {
      const v = version(), f = mockTransaction();
      await expect(activateScopedPricingVersion('synthetic-admin', v.profileId, { ...input(v, ['DIGITAL']), expectedGenerations }, f.client)).rejects.toThrow();
      expect(f.client.$transaction).not.toHaveBeenCalled();
    });
  it('keeps deferred constraint failures as failures, never returning partial success', async () => {
    vi.useFakeTimers(); vi.setSystemTime(now);
    const v = version(), f = mockTransaction(), error = new Error('scoped selection rejected');
    f.mock.$executeRaw.mockImplementation(async (parts, ...values) => {
      if (parts.join('').includes('SET CONSTRAINTS')) throw error;
      f.commands.push({ sql: parts.join(''), values }); return 1;
    });
    await expect(activateScopedPricingVersion('synthetic-admin', v.profileId, input(v, ['DIGITAL']), f.client)).rejects.toBe(error);
  });
  it('deactivates only the exact selected scope and preserves the other generation', async () => {
    const v = version(), digital = state(v, 'DIGITAL'), physical = state(v, 'PHYSICAL'), f = mockTransaction([digital, physical]);
    const result = await deactivateScopedPricingVersion(f.tx, 'synthetic-admin', 'standard', { formats: ['PHYSICAL'], expectedGenerations: { PHYSICAL: 1 }, reason: 'Synthetic shutdown' });
    expect(result.records).toMatchObject([{ format: 'PHYSICAL', generation: 2 }]);
    const insert = f.commands.find(c => c.sql.includes('INSERT INTO "PricingScopeEvent"'))!;
    expect(insert.values.slice(1, 7)).toEqual(['standard', 'PHYSICAL', 2, physical.eventId, v.id, 'DEACTIVATE']);
    expect(insert.values[9]).toBeNull(); expect(digital.generation).toBe(1);
    // An explicit withdrawal advances only the authority whose scope it removed.
    const continuity = f.commands.filter(c => c.sql.includes('INSERT INTO "PricingDependency'));
    expect(continuity.some(c => c.values.includes('PHYSICAL'))).toBe(false);
    expect(continuity.some(c => c.values.includes('DIGITAL'))).toBe(true);
  });
});
