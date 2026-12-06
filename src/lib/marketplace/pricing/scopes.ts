import { randomUUID } from 'node:crypto';
import { Prisma, type PricingProfileVersion } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { SubmissionError } from '@/lib/editor/submission-store';
import { digest } from '@/lib/pricing/offer';
import { requirePublicationAdmin } from '../publications';
import { activationInputSchema, lockPricingConfiguration, pricingActivationEvidence, pricingDependencyVector,
  requirePricingDependencyMatch } from './profiles';
import { MarketplacePricingError } from './money';
import { parsePricingConfiguration, pricingIdentity } from './schema';
import { reviewedPricingFormatsSchema } from './simulation';
import { selectPricingProfile, validateProfileSelection, type SelectableProfile } from './selection';
import { syncDependencyContinuity } from './continuity';

export type PricingSalesFormat = 'DIGITAL' | 'PHYSICAL';
const generation = z.number().int().min(0).max(2_147_483_646);
const expectedGenerationsSchema = z.object({ DIGITAL: generation.optional(), PHYSICAL: generation.optional() }).strict();
export const scopedPricingActivationSchema = activationInputSchema.extend({ expectedGenerations: expectedGenerationsSchema });
const deactivationSchema = z.object({ formats: reviewedPricingFormatsSchema, expectedGenerations: expectedGenerationsSchema,
  reason: z.string().trim().min(1).max(2000) }).strict();
const stateSchema = z.object({ profileId: pricingIdentity, format: z.enum(['DIGITAL', 'PHYSICAL']), eventId: pricingIdentity,
  generation: z.number().int().positive().max(2_147_483_647), action: z.enum(['ACTIVATE', 'DEACTIVATE']),
  versionId: pricingIdentity, activationEvidence: z.unknown().nullable() }).strict();
export type ScopedPricingState = z.infer<typeof stateSchema>;
const descriptorSchema = stateSchema.pick({ format: true, profileId: true, versionId: true, eventId: true, generation: true });
export const scopedPricingDeclarationSchema = z.object({
  domain: z.literal('titchybooks:scoped-pricing-declaration:v1'), engineVersion: z.literal(1),
  profileVersionId: pricingIdentity, configurationDigest: z.string().regex(/^[a-f0-9]{64}$/),
  formats: reviewedPricingFormatsSchema, pricingDependencies: z.unknown(), selections: z.array(descriptorSchema).min(1).max(2),
}).strict();
export type ScopedPricingDeclaration = z.infer<typeof scopedPricingDeclarationSchema>;
const retainedStateSchema = stateSchema.extend({ createdAt: z.date() });

function reviewedVersion(state: ScopedPricingState, version: PricingProfileVersion) {
  if (state.action !== 'ACTIVATE' || state.versionId !== version.id || state.profileId !== version.profileId) conflict();
  const configuration = parsePricingConfiguration(version.configuration);
  if (digest(configuration) !== version.configurationDigest) conflict('Scoped pricing version integrity check failed.');
  const evidence = z.object({ versionId: pricingIdentity, configurationDigest: z.string(), engineVersion: z.literal(1),
    formats: reviewedPricingFormatsSchema, pricingDependencies: z.unknown() }).passthrough().parse(state.activationEvidence);
  if (evidence.versionId !== version.id || evidence.configurationDigest !== version.configurationDigest || !evidence.formats.includes(state.format) ||
    digest((state.activationEvidence as { formats: unknown }).formats) !== digest(evidence.formats)) conflict();
  requirePricingDependencyMatch(configuration, evidence.formats, evidence.pricingDependencies);
  return { configuration, evidence };
}

function conflict(message = 'Scoped pricing changed. Reload and review before continuing.'): never {
  throw new SubmissionError(409, message);
}

/** A scope that has never been activated is a deliberate refusal, not an
 * integrity failure. Callers that must still render (catalog display, admin
 * screens) can distinguish this from a changed or inconsistent retained state. */
export class ScopedPricingUnconfigured extends SubmissionError {
  constructor(message = 'Scoped pricing is not configured.') { super(409, message); }
}
function expectedFormats(formats: readonly PricingSalesFormat[], expected: z.infer<typeof expectedGenerationsSchema>) {
  if (digest(Object.keys(expected).sort()) !== digest([...formats].sort())) conflict('Supply the exact selected-format generations.');
}
function selection(version: PricingProfileVersion): SelectableProfile {
  return { id: version.profileId, versionId: version.id, enabled: true, kind: version.kind, code: version.code,
    startsAt: version.startsAt?.toISOString() ?? null, endsAt: version.endsAt?.toISOString() ?? null };
}

/** Raw SQL keeps this additive foundation usable without generating a client.
 * Locks use changed per-format rows as well as the advisory fence: RepeatableRead
 * must surface obsolete-snapshot errors, never catch them as valid readiness. */
export async function readScopedPricingStates(tx: Prisma.TransactionClient, rawFormats: readonly PricingSalesFormat[]) {
  const formats = reviewedPricingFormatsSchema.parse(rawFormats);
  await lockPricingConfiguration(tx);
  const fences = await tx.$queryRaw<{ format: PricingSalesFormat; revision: number }[]>`
    SELECT "format", "revision" FROM "PricingScopeFence" WHERE "format" = ANY(${formats}::text[])
    ORDER BY "format" COLLATE "C" FOR SHARE`;
  const rows = await tx.$queryRaw<ScopedPricingState[]>`
    SELECT s."profileId", s."format", s."eventId", e."generation", e."action"::text AS action, e."versionId", e."activationEvidence"
    FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
    WHERE s."format" = ANY(${formats}::text[]) ORDER BY s."profileId" COLLATE "C", s."format" COLLATE "C" FOR SHARE OF s`;
  // Retained deactivations do not consume the active-profile bound. Keep a
  // separate finite history bound so large histories still fail closed.
  const states = z.array(stateSchema).max(4000).parse(rows);
  if (states.filter(state => state.action === 'ACTIVATE').length > 2000) conflict();
  if (fences.length > 2 || new Set(fences.map(fence => fence.format)).size !== fences.length ||
    fences.some(fence => !formats.includes(fence.format) || !Number.isSafeInteger(fence.revision) || fence.revision <= 0 || fence.revision > 2_147_483_647) ||
    states.some(state => !formats.includes(state.format)) ||
    new Set(states.map(state => `${state.profileId}:${state.format}`)).size !== states.length ||
    states.some(state => !fences.some(fence => fence.format === state.format && Number.isSafeInteger(fence.revision) && fence.revision > 0))) conflict();
  return { states, fences };
}

/** Complete retained versions, never a configuration assembled from unrelated
 * format prices. A coordinated mixed selection must name the same version. */
export function selectScopedPricingSnapshot(rawStates: unknown, versions: readonly PricingProfileVersion[],
  rawFormats: readonly PricingSalesFormat[], code: string | null, now: Date) {
  const formats = reviewedPricingFormatsSchema.parse(rawFormats);
  const states = z.array(stateSchema).max(2000).parse(rawStates);
  if (new Set(states.map(state => `${state.profileId}:${state.format}`)).size !== states.length ||
    new Set(versions.map(version => version.id)).size !== versions.length) conflict();
  const selected = formats.map(format => {
    const active = states.filter(state => state.format === format && state.action === 'ACTIVATE');
    const candidates = active.map(state => {
      const version = versions.find(version => version.id === state.versionId && version.profileId === state.profileId);
      if (!version) conflict();
      return { state, version, ...reviewedVersion(state, version) };
    });
    const choice = selectPricingProfile(candidates.map(candidate => selection(candidate.version)), code, now);
    const candidate = candidates.find(candidate => candidate.version.id === choice.profile.versionId)!;
    return { ...candidate, previewExpiresAt: new Date(choice.previewExpiresAt) };
  });
  if (selected.some(candidate => candidate.version.id !== selected[0].version.id)) {
    conflict('Mixed baskets require a coordinated pricing composite reviewed for both formats. Review your basket.');
  }
  if (formats.length === 2 && selected.some(candidate => !formats.every(format => candidate.evidence.formats.includes(format)))) {
    conflict('Mixed baskets require coordinated review of both pricing formats.');
  }
  return Object.freeze({ version: selected[0].version, configuration: selected[0].configuration,
    evaluatedAt: now.toISOString(), previewExpiresAt: new Date(Math.min(...selected.map(candidate => candidate.previewExpiresAt.getTime()))),
    pricingDependencies: pricingDependencyVector(selected[0].configuration, formats),
    selections: Object.freeze(selected.map(candidate => Object.freeze({ format: candidate.state.format,
      profileId: candidate.state.profileId, versionId: candidate.version.id, eventId: candidate.state.eventId, generation: candidate.state.generation }))) });
}

/** Fresh selection samples time only after loading the fenced pricing facts. */
export async function selectedScopedPricingVersion(tx: Prisma.TransactionClient, formats: readonly PricingSalesFormat[], code: string | null, now: Date | (() => Date)) {
  const { states, fences } = await readScopedPricingStates(tx, formats);
  if (reviewedPricingFormatsSchema.parse(formats).some(format => !fences.some(fence => fence.format === format))) throw new ScopedPricingUnconfigured();
  const ids = [...new Set(states.filter(state => state.action === 'ACTIVATE').map(state => state.versionId))];
  const versions = await tx.pricingProfileVersion.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  return selectScopedPricingSnapshot(states, versions, formats, code, typeof now === 'function' ? now() : now);
}

/** Immutable provenance inside a quote snapshot, never a grant of sales authority.
 * Full configuration remains one retained composite; components are not blended. */
export function createScopedPricingDeclaration(selected: ReturnType<typeof selectScopedPricingSnapshot>): ScopedPricingDeclaration {
  const declaration = { domain: 'titchybooks:scoped-pricing-declaration:v1' as const, engineVersion: 1 as const,
    profileVersionId: selected.version.id, configurationDigest: selected.version.configurationDigest,
    formats: selected.selections.map(value => value.format), pricingDependencies: selected.pricingDependencies, selections: selected.selections };
  return checkedDeclaration(declaration, selected.version, declaration.formats);
}
function checkedDeclaration(raw: unknown, version: PricingProfileVersion, rawFormats: readonly PricingSalesFormat[]) {
  const declaration = scopedPricingDeclarationSchema.parse(raw), formats = reviewedPricingFormatsSchema.parse(rawFormats);
  if (digest(raw) !== digest(declaration) || digest(declaration.formats) !== digest(formats) ||
    digest(declaration.selections.map(value => value.format)) !== digest(formats) ||
    declaration.profileVersionId !== version.id || declaration.configurationDigest !== version.configurationDigest ||
    digest(parsePricingConfiguration(version.configuration)) !== version.configurationDigest ||
    declaration.selections.some(value => value.versionId !== version.id || value.profileId !== version.profileId)) conflict();
  declaration.pricingDependencies = requirePricingDependencyMatch(version.configuration, formats, declaration.pricingDependencies);
  Object.freeze(declaration.formats);
  declaration.selections.forEach(value => Object.freeze(value));
  Object.freeze(declaration.selections);
  return Object.freeze(declaration);
}

/** Historical interpretation uses retained events, not current activation or an
 * administrator's current role. Deactivation must not erase accepted evidence. */
export function verifyScopedPricingDeclaration(raw: unknown, version: PricingProfileVersion, formats: readonly PricingSalesFormat[],
  rawEvents: unknown, evaluatedAt: Date) {
  const declaration = checkedDeclaration(raw, version, formats), events = z.array(retainedStateSchema).min(1).max(2).parse(rawEvents);
  if (!Number.isFinite(evaluatedAt.getTime()) || events.length !== declaration.selections.length ||
    new Set(events.map(value => value.eventId)).size !== events.length) conflict();
  for (const descriptor of declaration.selections) {
    const event = events.find(value => value.eventId === descriptor.eventId);
    if (!event || event.createdAt > evaluatedAt || event.generation !== descriptor.generation || event.format !== descriptor.format ||
      event.profileId !== descriptor.profileId || event.versionId !== descriptor.versionId) conflict();
    const { evidence } = reviewedVersion(event, version);
    if (declaration.formats.length === 2 && !declaration.formats.every(format => evidence.formats.includes(format))) {
      conflict('Mixed baskets require coordinated review of both pricing formats.');
    }
  }
  return declaration;
}
export async function readScopedPricingDeclaration(tx: Prisma.TransactionClient, raw: unknown, version: PricingProfileVersion,
  formats: readonly PricingSalesFormat[], evaluatedAt: Date) {
  const declaration = checkedDeclaration(raw, version, formats);
  const events = await tx.$queryRaw<z.infer<typeof retainedStateSchema>[]>`
    SELECT "profileId", "format", "id" AS "eventId", "generation", "action"::text AS action, "versionId", "activationEvidence", "createdAt"
    FROM "PricingScopeEvent" WHERE "id" = ANY(${declaration.selections.map(value => value.eventId)}::text[])
    ORDER BY "format" COLLATE "C"`;
  return verifyScopedPricingDeclaration(raw, version, formats, events, evaluatedAt);
}
/**
 * Acceptance basis. Historical provenance is reconstructed from the retained
 * immutable events at the quote's own timepoint — never from today's state
 * evaluated with an old timestamp — and the current applicable selection is then
 * recomputed after the locks.
 *
 * The former whole-declaration freshness equality is deliberately gone: composite
 * identity, unrelated activation generations and the global revision are retained
 * provenance, not staleness reasons. Semantic staleness is decided by the
 * per-key, per-scope continuity generations in `./continuity`, which is what
 * preserves an unaffected digital quote across an equivalent replacement.
 */
export async function requireHistoryAwareScopedPricingDeclaration(tx: Prisma.TransactionClient, raw: unknown, version: PricingProfileVersion,
  formats: readonly PricingSalesFormat[], code: string | null, evaluatedAt: Date, clock: () => Date = () => new Date()) {
  const declaration = checkedDeclaration(raw, version, formats);
  await requireQuoteTimeScopedSelection(tx, declaration, version, formats, code, evaluatedAt);
  // Recompute the current applicable selection after the locks. This still proves
  // the scope is fenced, live and internally consistent for this basket, without
  // demanding that today's winner be the composite the quote recorded.
  await selectedScopedPricingVersion(tx, formats, code, clock).catch(error => {
    if (error instanceof MarketplacePricingError && (error.code === 'INVALID_CODE' || error.code === 'INVALID_CONFIGURATION')) conflict();
    if (error instanceof ScopedPricingUnconfigured) conflict('Scoped pricing is no longer configured for this basket.');
    throw error;
  });
}

/** Rebuilds which profiles held live authority at the quote's own timepoint from
 * the retained event chain, then requires the declared composite to be the winner
 * that a selection at that instant would have produced. */
async function requireQuoteTimeScopedSelection(tx: Prisma.TransactionClient, declaration: ScopedPricingDeclaration, version: PricingProfileVersion,
  formats: readonly PricingSalesFormat[], code: string | null, evaluatedAt: Date) {
  if (!Number.isFinite(evaluatedAt.getTime())) conflict();
  const events = await tx.pricingScopeEvent.findMany({
    where: { format: { in: [...formats] }, createdAt: { lte: evaluatedAt } },
    orderBy: [{ profileId: 'asc' }, { format: 'asc' }, { generation: 'desc' }],
    select: { id: true, profileId: true, format: true, action: true, versionId: true, generation: true },
  });
  const effective = new Map<string, (typeof events)[number]>();
  for (const event of events) {
    const key = `${event.profileId}:${event.format}`;
    if (!effective.has(key)) effective.set(key, event);
  }
  for (const descriptor of declaration.selections) {
    const retained = effective.get(`${descriptor.profileId}:${descriptor.format}`);
    if (!retained || retained.id !== descriptor.eventId || retained.generation !== descriptor.generation) {
      conflict('The quote no longer describes the pricing review that was current when it was issued.');
    }
  }
  const live = [...effective.values()].filter(event => event.action === 'ACTIVATE');
  if (new Set(live.map(event => `${event.profileId}:${event.format}`)).size !== live.length) conflict();
  const versions = await tx.pricingProfileVersion.findMany({ where: { id: { in: [...new Set(live.map(event => event.versionId))] } }, orderBy: { id: 'asc' } });
  for (const format of formats) {
    const candidates = live.filter(event => event.format === format).map(event => {
      const candidate = versions.find(row => row.id === event.versionId && row.profileId === event.profileId);
      if (!candidate) conflict();
      return selection(candidate);
    });
    if (!candidates.length) conflict('The quote no longer describes the pricing that was selected when it was issued.');
    let chosen;
    try { chosen = selectPricingProfile(candidates, code, evaluatedAt).profile; }
    catch (error) {
      if (error instanceof MarketplacePricingError) conflict('The quote no longer describes the pricing that was selected when it was issued.');
      throw error;
    }
    if (chosen.versionId !== version.id) conflict('The quote no longer describes the pricing that was selected when it was issued.');
  }
}

/** Admin display and precondition read only. It never grants sales authority:
 * activation and deactivation recheck every generation inside their own fenced
 * transactions. An unconfigured or inconsistent retained state is reported as
 * unavailable so an operator can still reach the screen and repair it. */
export async function readScopedPricingAdminStates(client: Pick<typeof prisma, '$transaction'> = prisma) {
  try {
    const { states } = await client.$transaction(tx => readScopedPricingStates(tx, ['DIGITAL', 'PHYSICAL']));
    return { states, available: true as const };
  } catch (error) {
    if (error instanceof SubmissionError || error instanceof z.ZodError) return { states: [] as ScopedPricingState[], available: false as const };
    throw error;
  }
}

/** Bounded retained scope decisions for one profile. Display provenance only. */
export async function readScopedPricingAdminEvents(profileId: string, take: number, client: Pick<typeof prisma, 'pricingScopeEvent'> = prisma) {
  pricingIdentity.parse(profileId);
  const rows = await client.pricingScopeEvent.findMany({
    where: { profileId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: Math.min(Math.max(Math.trunc(take), 1), 50),
    select: { id: true, format: true, generation: true, action: true, versionId: true, actorId: true, reason: true,
      hardLimitOverrideReason: true, activationEvidence: true, createdAt: true },
  });
  return rows.map(row => ({ ...row, createdAt: row.createdAt.toISOString() }));
}

async function admin(tx: Prisma.TransactionClient, actorId: string) {
  await lockPricingConfiguration(tx);
  await requirePublicationAdmin(tx, actorId);
}
async function profileVersion(tx: Prisma.TransactionClient, profileId: string, versionId: string, expectedRevision: number) {
  pricingIdentity.parse(profileId);
  const profile = await tx.pricingProfile.findUnique({ where: { id: profileId } });
  if (!profile || profile.revision !== expectedRevision) conflict();
  const version = await tx.pricingProfileVersion.findUnique({ where: { id: versionId } });
  if (!version || version.profileId !== profileId) conflict();
  return version;
}
function checkGenerations(states: ScopedPricingState[], profileId: string, formats: readonly PricingSalesFormat[], expected: z.infer<typeof expectedGenerationsSchema>) {
  expectedFormats(formats, expected);
  for (const format of formats) {
    const current = states.find(state => state.profileId === profileId && state.format === format);
    if ((current?.generation ?? 0) !== expected[format]) conflict();
  }
}
async function validateNextSelection(tx: Prisma.TransactionClient, states: ScopedPricingState[], profileId: string,
  formats: readonly PricingSalesFormat[], replacement: PricingProfileVersion | null) {
  const ids = [...new Set(states.filter(state => state.action === 'ACTIVATE' && state.profileId !== profileId).map(state => state.versionId))];
  const versions = await tx.pricingProfileVersion.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  for (const format of formats) {
    const remaining = states.filter(state => state.action === 'ACTIVATE' && state.format === format && state.profileId !== profileId)
      .map(state => { const version = versions.find(version => version.id === state.versionId && version.profileId === state.profileId); if (!version) conflict(); return selection(version); });
    if (replacement) remaining.push(selection(replacement));
    if (remaining.length) validateProfileSelection(remaining);
  }
}
async function record(tx: Prisma.TransactionClient, actorId: string, profileId: string, format: PricingSalesFormat,
  prior: ScopedPricingState | undefined, versionId: string, action: 'ACTIVATE' | 'DEACTIVATE', reason: string,
  evidence: unknown, hardLimitOverrideReason: string | null) {
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "PricingScopeEvent" ("id", "profileId", "format", "generation", "previousEventId", "versionId", "action", "actorId", "reason", "activationEvidence", "hardLimitOverrideReason")
    VALUES (${id}, ${profileId}, ${format}, ${(prior?.generation ?? 0) + 1}, ${prior?.eventId ?? null}, ${versionId}, ${action}::"PricingProfileAction",
      ${actorId}, ${reason}, ${evidence === null ? null : JSON.stringify(evidence)}::jsonb, ${hardLimitOverrideReason})`;
  return { id, format, generation: (prior?.generation ?? 0) + 1 };
}

/** Pure qualification occurs between transactions; final role, revision, digest,
 * scope generations and selections are rechecked before any retained writes.
 * Pricing qualification is not sales/production authority or gate activation. */
export async function activateScopedPricingVersion(actorId: string, profileId: string, raw: unknown, client = prisma) {
  const input = scopedPricingActivationSchema.parse(raw);
  expectedFormats(input.formats, input.expectedGenerations);
  const version = await client.$transaction(async tx => {
    await admin(tx, actorId);
    const version = await profileVersion(tx, profileId, input.versionId, input.expectedRevision);
    const { states } = await readScopedPricingStates(tx, input.formats);
    checkGenerations(states, profileId, input.formats, input.expectedGenerations);
    return version;
  });
  const { expectedGenerations: _expected, ...qualificationInput } = input;
  void _expected;
  const evidence = pricingActivationEvidence(version, qualificationInput, new Date());
  return client.$transaction(async tx => {
    await admin(tx, actorId);
    const final = await profileVersion(tx, profileId, version.id, input.expectedRevision);
    if (final.configurationDigest !== version.configurationDigest || digest(parsePricingConfiguration(final.configuration)) !== final.configurationDigest) conflict();
    requirePricingDependencyMatch(final.configuration, input.formats, evidence.pricingDependencies);
    if (final.endsAt && final.endsAt.getTime() <= Date.now()) conflict('This pricing schedule expired.');
    const { states } = await readScopedPricingStates(tx, input.formats);
    checkGenerations(states, profileId, input.formats, input.expectedGenerations);
    await validateNextSelection(tx, states, profileId, input.formats, final);
    const records = [];
    for (const format of input.formats) records.push(await record(tx, actorId, profileId, format,
      states.find(state => state.profileId === profileId && state.format === format), final.id, 'ACTIVATE', input.reason, evidence, input.hardLimitOverrideReason));
    await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
    // Derive the changed semantic keys from this admitted transition and advance
    // exactly those continuity generations. An equivalent replacement advances
    // only the keys whose content actually moved.
    await syncDependencyContinuity(tx, { actorId, reason: input.reason, profileId, versionId: final.id });
    return { records };
  });
}
export async function deactivateScopedPricingVersion(tx: Prisma.TransactionClient, actorId: string, profileId: string, raw: unknown) {
  const input = deactivationSchema.parse(raw); pricingIdentity.parse(profileId);
  expectedFormats(input.formats, input.expectedGenerations);
  await admin(tx, actorId);
  const { states } = await readScopedPricingStates(tx, input.formats);
  checkGenerations(states, profileId, input.formats, input.expectedGenerations);
  if (input.formats.some(format => !states.some(state => state.profileId === profileId && state.format === format && state.action === 'ACTIVATE'))) conflict();
  await validateNextSelection(tx, states, profileId, input.formats, null);
  const records = [];
  const withdrawn = new Set<string>();
  for (const format of input.formats) {
    const prior = states.find(state => state.profileId === profileId && state.format === format)!;
    withdrawn.add(prior.versionId);
    records.push(await record(tx, actorId, profileId, format, prior, prior.versionId, 'DEACTIVATE', input.reason, null, null));
  }
  await tx.$executeRaw`SET CONSTRAINTS "PricingScopeEvent_selection" IMMEDIATE`;
  // An explicit withdrawal advances the affected authority generations, so a
  // revoke -> re-enable history still invalidates a quote that recorded the
  // earlier generation even though the final content is equal.
  await syncDependencyContinuity(tx, { actorId, reason: input.reason, profileId,
    versionId: withdrawn.size === 1 ? [...withdrawn][0] : null });
  return { records };
}
