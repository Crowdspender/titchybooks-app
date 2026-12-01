import { Prisma, type PricingProfile, type PricingProfileVersion } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { digest } from '@/lib/pricing/offer';
import { SubmissionError } from '@/lib/editor/submission-store';
import { requirePublicationAdmin } from '../publications';
import { MAX_BASKET_LINES, parsePricingConfiguration, pricingConfigurationSchema, pricingIdentity } from './schema';
import { selectableProfileSchema, selectPricingProfile, validateProfileSelection } from './selection';
import { calculateMarketplace, type PricingInput } from './engine';
import { activationScenarios, reviewedPricingFormatsSchema } from './simulation';
import { MarketplacePricingError } from './money';
import { affectedReadinessScopes, readinessCanonicalJson, type ReadinessPolicyKind } from '../readiness-policy';

const revision = z.number().int().min(1).max(2_147_483_646);
const reason = z.string().trim().min(1).max(2000);
const jsonObject = z.record(z.string(), z.json()).refine(value => Buffer.byteLength(JSON.stringify(value)) <= 128 * 1024, 'Configuration is too large.');
const saveSchema = z.object({ profileId: pricingIdentity.nullable(), expectedRevision: revision.nullable(),
  name: z.string().trim().min(1).max(100), draft: jsonObject, reason }).strict();
const publishSchema = z.object({ expectedRevision: revision, approved: z.literal(true), evidenceReference: reason }).strict();
const completeDraftSchema = z.object({ configuration: z.unknown(), kind: z.enum(['STANDARD', 'AUTOMATIC', 'CODE']),
  code: z.string().nullable(), startsAt: z.string().nullable(), endsAt: z.string().nullable() }).strict();
const destinationSchema = z.object({ billingCountry: z.literal('GB'), shippingCountry: z.literal('GB'), postcode: z.string().min(1).max(16) }).strict();
export const activationInputSchema = z.object({ expectedRevision: revision, versionId: pricingIdentity,
  formats: reviewedPricingFormatsSchema, destinations: z.array(destinationSchema).max(100), reason,
  acknowledgeWarnings: z.boolean(), acknowledgeManualQuotes: z.boolean(),
  hardLimitOverrideReason: reason.nullable() }).strict();

function json(value: unknown): Prisma.InputJsonValue { return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue; }
function snapshot(profile: PricingProfile) { return json({ name: profile.name, draft: profile.draft, activeVersionId: profile.activeVersionId }); }
export async function lockPricingConfiguration(tx: Prisma.TransactionClient) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(741010, 1)`;
}
async function operatorLock(tx: Prisma.TransactionClient, actorId: string) {
  await lockPricingConfiguration(tx);
  await requirePublicationAdmin(tx, actorId);
}
async function currentProfile(tx: Prisma.TransactionClient, id: string, expectedRevision: number) {
  const profile = await tx.pricingProfile.findUnique({ where: { id } });
  if (!profile) throw new SubmissionError(404, 'Pricing profile not found');
  if (profile.revision !== expectedRevision) throw new SubmissionError(409, 'Pricing changed. Reload before continuing.');
  return profile;
}
function selection(version: PricingProfileVersion) {
  return { id: version.profileId, versionId: version.id, enabled: true, kind: version.kind, code: version.code,
    startsAt: version.startsAt?.toISOString() ?? null, endsAt: version.endsAt?.toISOString() ?? null };
}
async function activeVersions(tx: Prisma.TransactionClient) {
  const rows = await tx.pricingProfile.findMany({ where: { activeVersionId: { not: null } }, include: { activeVersion: true }, orderBy: { id: 'asc' } });
  return rows.map(row => row.activeVersion!);
}

/** All writers acquire the configuration fence before profile/role rows. Draft
 * storage accepts incomplete commercial values, but never supplies defaults. */
export async function savePricingDraft(tx: Prisma.TransactionClient, actorId: string, raw: unknown) {
  const input = saveSchema.parse(raw);
  await operatorLock(tx, actorId);
  if ((input.profileId === null) !== (input.expectedRevision === null)) throw new SubmissionError(400, 'Supply the current profile revision.');
  const draft = { ...input.draft };
  const complete = pricingConfigurationSchema.safeParse(draft.configuration);
  if (complete.success) draft.configuration = complete.data;
  let saved;
  if (input.profileId) {
    await currentProfile(tx, input.profileId, input.expectedRevision!);
    saved = await tx.pricingProfile.update({ where: { id: input.profileId }, data: { name: input.name, draft: json(draft), revision: { increment: 1 } } });
  } else {
    if (await tx.pricingProfile.count() >= 1000) throw new SubmissionError(409, 'The pricing profile limit has been reached.');
    saved = await tx.pricingProfile.create({ data: { name: input.name, draft: json(draft) } });
  }
  await tx.pricingProfileEvent.create({ data: { profileId: saved.id, revision: saved.revision, action: 'DRAFT', actorId, reason: input.reason, snapshot: snapshot(saved) } });
  return saved;
}

export async function publishPricingVersion(tx: Prisma.TransactionClient, actorId: string, profileId: string, raw: unknown) {
  const input = publishSchema.parse(raw);
  await operatorLock(tx, actorId);
  const profile = await currentProfile(tx, profileId, input.expectedRevision);
  const draft = completeDraftSchema.parse(profile.draft);
  const configuration = parsePricingConfiguration(draft.configuration);
  const terms = selectableProfileSchema.parse({ id: profile.id, versionId: 'unpublished', enabled: false,
    kind: draft.kind, code: draft.code, startsAt: draft.startsAt, endsAt: draft.endsAt });
  if (digest(configuration) !== digest(draft.configuration)) throw new SubmissionError(409, 'Save the normalized pricing draft before publishing.');
  // Publication IDs are administrator-selected, but must name actual registered roots.
  const roots = configuration.overrides.map(o => o.rootId);
  if (roots.length) {
    const found = await tx.publicationVersion.findMany({ where: { rootSubmissionId: { in: roots } }, distinct: ['rootSubmissionId'], select: { rootSubmissionId: true } });
    if (found.length !== roots.length) throw new SubmissionError(400, 'Every price override must reference a registered publication root.');
  }
  const last = await tx.pricingProfileVersion.findFirst({ where: { profileId }, orderBy: { number: 'desc' }, select: { number: true } });
  const version = await tx.pricingProfileVersion.create({ data: { profileId, number: (last?.number ?? 0) + 1, sourceRevision: profile.revision,
    name: profile.name, configuration: json(configuration), configurationDigest: digest(configuration), kind: terms.kind, code: terms.code,
    startsAt: terms.startsAt ? new Date(terms.startsAt) : null, endsAt: terms.endsAt ? new Date(terms.endsAt) : null,
    approvedById: actorId, evidenceReference: input.evidenceReference } });
  const saved = await tx.pricingProfile.update({ where: { id: profileId }, data: { revision: { increment: 1 } } });
  await tx.pricingProfileEvent.create({ data: { profileId, revision: saved.revision, action: 'PUBLISH', versionId: version.id,
    actorId, reason: input.evidenceReference, snapshot: snapshot(saved) } });
  return { profile: saved, version };
}

const pricingComponentKinds = ['SHARED_ECONOMICS', 'DIGITAL_ECONOMICS', 'PHYSICAL_ECONOMICS', 'SHIPPING'] as const;
type PricingComponentKind = typeof pricingComponentKinds[number];
const pricingDependencySchema = z.object({
  domain: z.literal('titchybooks:pricing-dependencies:v1'), engineVersion: z.literal(1),
  formats: reviewedPricingFormatsSchema,
  references: z.array(z.object({ kind: z.enum(pricingComponentKinds), componentDigest: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(2).max(4),
}).strict();

/** Server-owned applicability, not administrator-supplied change labels. Validate
 * the entire immutable composite before projecting its separately reviewed parts.
 * These fingerprints do not grant authority or relax existing quote/order seals. */
export function pricingComponentFingerprints(rawConfiguration: unknown) {
  const config = parsePricingConfiguration(rawConfiguration);
  const overrides = [...config.overrides].sort((a, b) => a.rootId < b.rootId ? -1 : a.rootId > b.rootId ? 1 : 0);
  const contents = {
    SHARED_ECONOMICS: { version: config.version, currency: config.currency, maximumBasketLines: MAX_BASKET_LINES,
      minimumChargePence: config.minimumChargePence, processing: config.processing,
      perOrderPence: config.variable.perOrderPence, perTitlePence: config.variable.perTitlePence, profitability: config.profitability },
    DIGITAL_ECONOMICS: { digital: config.digital, perDigitalLicensePence: config.variable.perDigitalLicensePence,
      overrides: overrides.flatMap(row => row.digital ? [{ rootId: row.rootId, digital: row.digital }] : []) },
    PHYSICAL_ECONOMICS: { physical: config.physical, maximumPhysicalCopies: config.maxPhysicalCopies,
      perCopyPence: config.variable.perCopyPence, basketDiscount: config.basketDiscount,
      overrides: overrides.flatMap(row => row.physical ? [{ rootId: row.rootId, physical: row.physical }] : []) },
    SHIPPING: { shipping: config.shipping },
  };
  return Object.freeze(Object.fromEntries(pricingComponentKinds.map(kind => [kind,
    digest({ domain: 'titchybooks:pricing-policy-component:v1', engineVersion: 1, kind, content: contents[kind] }),
  ])) as Record<PricingComponentKind, string>);
}

/** Whole-profile review vector. Composite/version IDs remain separately retained
 * as provenance; shipping alone is not a digital economic dependency. */
export function pricingDependencyVector(rawConfiguration: unknown, rawFormats: readonly ('DIGITAL' | 'PHYSICAL')[]) {
  const formats = reviewedPricingFormatsSchema.parse(rawFormats);
  const fingerprints = pricingComponentFingerprints(rawConfiguration);
  const kinds: PricingComponentKind[] = ['SHARED_ECONOMICS'];
  if (formats.includes('DIGITAL')) kinds.push('DIGITAL_ECONOMICS');
  if (formats.includes('PHYSICAL')) kinds.push('PHYSICAL_ECONOMICS', 'SHIPPING');
  const references = kinds.sort().map(kind => Object.freeze({ kind, componentDigest: fingerprints[kind] }));
  return Object.freeze({ domain: 'titchybooks:pricing-dependencies:v1' as const, engineVersion: 1 as const,
    formats: Object.freeze(formats), references: Object.freeze(references) });
}

/** Fail closed on omissions, duplicated/unrelated references, extra assertions,
 * or forged component hashes. Never accept a client declaration of applicability. */
export function requirePricingDependencyMatch(rawConfiguration: unknown, formats: readonly ('DIGITAL' | 'PHYSICAL')[], raw: unknown) {
  readinessCanonicalJson(raw);
  const parsed = pricingDependencySchema.parse(raw);
  const expected = pricingDependencyVector(rawConfiguration, formats);
  if (digest(raw) !== digest(parsed) || digest(parsed) !== digest(expected)) {
    throw new SubmissionError(409, 'Pricing dependencies changed or do not match the reviewed formats.');
  }
  return expected;
}

/** A claimed shipping-only update which also changes processing is shared impact.
 * Returned scope names describe required review, never automatic activation. */
export function pricingChangeImpact(before: unknown, after: unknown) {
  const previous = pricingComponentFingerprints(before), next = pricingComponentFingerprints(after);
  const changedPolicyKinds = pricingComponentKinds.filter(kind => previous[kind] !== next[kind]);
  return Object.freeze({ changedPolicyKinds: Object.freeze(changedPolicyKinds),
    affectedScopes: Object.freeze(affectedReadinessScopes(changedPolicyKinds as ReadinessPolicyKind[])) });
}

/** Pure computation performed outside the transaction. Input cannot supply
 * precomputed evidence or a self-purchase identity to evade commission costs. */
export function pricingActivationEvidence(version: PricingProfileVersion, raw: unknown, evaluatedAt: Date) {
  const input = activationInputSchema.parse(raw);
  if (input.versionId !== version.id) throw new SubmissionError(409, 'Activation version mismatch');
  const config = parsePricingConfiguration(version.configuration);
  if (digest(config) !== version.configurationDigest) throw new SubmissionError(409, 'Pricing version integrity check failed');
  const physical = input.formats.includes('PHYSICAL'), digital = input.formats.includes('DIGITAL');
  const physicalScenarios = physical ? 7 + [config.physical, ...config.overrides.flatMap(o => o.physical ? [o.physical] : [])]
    .reduce((sum, rule) => sum + 2 + 6 * (rule.tiers.length + config.basketDiscount.tiers.length), 0) : 0;
  const digitalScenarios = digital ? 1 + config.overrides.filter(o => o.digital).length + (physical ? 0 : 7) : 0;
  if ((physicalScenarios + digitalScenarios) * Math.max(1, input.destinations.length) > 4000) throw new SubmissionError(400, 'Reduce pricing-rule complexity before activation; all boundaries must be evaluated.');
  if (!physical && input.destinations.length) throw new SubmissionError(400, 'Digital-only activation does not accept shipping destinations.');
  if (physical && config.shipping.services.length && !input.destinations.length) throw new SubmissionError(400, 'Supply reviewed UK destinations covering every shipping service.');
  const contexts = input.destinations.length ? input.destinations : [{ billingCountry: 'GB' }];
  const results = contexts.flatMap((destination, index) => activationScenarios(config, { buyerId: 'activation-buyer', profileVersionId: version.id,
    evaluatedAt: evaluatedAt.toISOString(), destination }, input.formats).map(s => ({ ...s, id: `${index}:${s.id}` })));
  const coveredServices = new Set(results.flatMap(s => s.result?.shipping.serviceId ? [s.result.shipping.serviceId] : []));
  if (physical && config.shipping.services.some(s => !coveredServices.has(s.id))) throw new SubmissionError(400, 'Activation destinations do not cover every configured shipping service.');
  if (results.some(s => s.error && s.error.code !== 'MANUAL_QUOTE_REQUIRED')) throw new SubmissionError(400, 'Activation has invalid arithmetic or configuration scenarios. Review the simulator.');
  if (results.some(s => s.result && !s.result.chargeValid)) throw new SubmissionError(400, 'Activation includes a charge below the configured provider minimum.');
  if (results.some(s => s.error) && !input.acknowledgeManualQuotes) throw new SubmissionError(400, 'Acknowledge the scenarios that require manual quotes.');
  if (results.some(s => s.result?.warnings.length) && !input.acknowledgeWarnings) throw new SubmissionError(400, 'Acknowledge the profitability warnings.');
  if (results.some(s => s.result?.hardBreaches.length) && !input.hardLimitOverrideReason) throw new MarketplacePricingError('PROFITABILITY_LIMIT', 'Activation breaches hard limits. A current administrator must record an exact-version explanation.');
  return { engineVersion: 1, versionId: version.id, configurationDigest: version.configurationDigest, evaluatedAt: evaluatedAt.toISOString(),
    formats: input.formats, pricingDependencies: pricingDependencyVector(config, input.formats),
    destinations: input.destinations, acknowledgeWarnings: input.acknowledgeWarnings, acknowledgeManualQuotes: input.acknowledgeManualQuotes,
    scenarios: results.map(s => ({ id: s.id, format: s.id.endsWith('-digital') ? 'DIGITAL' : 'PHYSICAL', resultDigest: digest(s.result ?? s.error), error: s.error,
      chargePence: s.result?.chargePence ?? null, contributionPence: s.result?.contributionPence ?? null, marginBps: s.result?.marginBps ?? null,
      warnings: s.result?.warnings ?? [], hardBreaches: s.result?.hardBreaches ?? [], hardBreached: Boolean(s.result?.hardBreaches.length) })) };
}

// Evidence is not exported as an accepted write parameter. The only production
// activation entry point computes it from the retained version itself.
export async function activatePricingVersion(actorId: string, profileId: string, raw: unknown, client = prisma) {
  const input = activationInputSchema.parse(raw);
  const version = await client.$transaction(async tx => {
    await operatorLock(tx, actorId);
    await currentProfile(tx, profileId, input.expectedRevision);
    const found = await tx.pricingProfileVersion.findUnique({ where: { id: input.versionId } });
    if (!found || found.profileId !== profileId) throw new SubmissionError(404, 'Pricing version not found');
    return found;
  });
  const now = new Date();
  const evidence = pricingActivationEvidence(version, input, now);
  return client.$transaction(async tx => {
    await operatorLock(tx, actorId);
    const profile = await currentProfile(tx, profileId, input.expectedRevision);
    const unchanged = await tx.pricingProfileVersion.findUniqueOrThrow({ where: { id: version.id } });
    if (unchanged.configurationDigest !== version.configurationDigest ||
      digest(parsePricingConfiguration(unchanged.configuration)) !== unchanged.configurationDigest) {
      throw new SubmissionError(409, 'Pricing version changed');
    }
    requirePricingDependencyMatch(unchanged.configuration, input.formats, evidence.pricingDependencies);
    if (profile.activeVersionId === version.id) throw new SubmissionError(409, 'This version is already active. Reload before continuing.');
    if (version.endsAt && version.endsAt.getTime() <= Date.now()) throw new SubmissionError(409, 'This pricing schedule has expired.');
    const others = (await activeVersions(tx)).filter(v => v.profileId !== profileId);
    validateProfileSelection([...others, version].map(selection));
    const saved = await tx.pricingProfile.update({ where: { id: profileId }, data: { activeVersionId: version.id, revision: { increment: 1 } } });
    await tx.pricingProfileEvent.create({ data: { profileId, revision: saved.revision, action: 'ACTIVATE', versionId: version.id,
      actorId, reason: input.reason, snapshot: snapshot(saved), activationEvidence: json(evidence), hardLimitOverrideReason: input.hardLimitOverrideReason } });
    return saved;
  });
}

export async function deactivatePricingProfile(tx: Prisma.TransactionClient, actorId: string, profileId: string, raw: unknown) {
  const input = z.object({ expectedRevision: revision, reason }).strict().parse(raw);
  await operatorLock(tx, actorId);
  const profile = await currentProfile(tx, profileId, input.expectedRevision);
  if (!profile.activeVersionId) throw new SubmissionError(409, 'This profile is already inactive.');
  const remaining = (await activeVersions(tx)).filter(v => v.profileId !== profileId);
  if (remaining.length) validateProfileSelection(remaining.map(selection));
  const saved = await tx.pricingProfile.update({ where: { id: profileId }, data: { activeVersionId: null, revision: { increment: 1 } } });
  await tx.pricingProfileEvent.create({ data: { profileId, revision: saved.revision, action: 'DEACTIVATE', versionId: profile.activeVersionId,
    actorId, reason: input.reason, snapshot: snapshot(saved) } });
  return saved;
}

/** Callers accepting quotes keep this configuration lock through their final
 * eligibility checks. This returns server-private data, never a customer DTO. */
export async function selectedPricingVersion(tx: Prisma.TransactionClient, code: string | null, now: Date) {
  await lockPricingConfiguration(tx);
  const versions = await activeVersions(tx);
  const selected = selectPricingProfile(versions.map(selection), code, now);
  const version = versions.find(v => v.id === selected.profile.versionId)!;
  const configuration = parsePricingConfiguration(version.configuration);
  if (digest(configuration) !== version.configurationDigest) throw new SubmissionError(409, 'Pricing integrity check failed');
  return { version, configuration, previewExpiresAt: new Date(selected.previewExpiresAt) };
}

export async function savePricingScenario(tx: Prisma.TransactionClient, actorId: string, profileId: string, raw: unknown) {
  const input = z.object({ expectedRevision: revision, name: z.string().trim().min(1).max(100), input: jsonObject }).strict().parse(raw);
  await operatorLock(tx, actorId);
  const profile = await currentProfile(tx, profileId, input.expectedRevision);
  const configuration = parsePricingConfiguration(completeDraftSchema.parse(profile.draft).configuration);
  // Validate the exact saved input, including format, quantities, and destination.
  calculateMarketplace(configuration, input.input);
  return tx.pricingSimulationScenario.create({ data: { profileId, name: input.name, input: json(input.input as PricingInput),
    configuration: json(configuration), configurationDigest: digest(configuration), createdById: actorId } });
}
