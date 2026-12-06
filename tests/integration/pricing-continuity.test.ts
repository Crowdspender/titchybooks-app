import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { db } from '../fixtures/database';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';
import { createEmptySubmissionPageSeeds } from '@/lib/editor/validation';
import { registerPublicationVersion } from '@/lib/marketplace/publications';
import { preparePublicationQualification, publishPublicationQualification } from '@/lib/marketplace/publication-qualification';
import { createListing, publishRightsPolicy, reviewListing, saveCategory, submitListing } from '@/lib/marketplace/listings';
import { publishPricingVersion, savePricingDraft } from '@/lib/marketplace/pricing/profiles';
import { createCheckoutQuote } from '@/lib/marketplace/checkout-quotes';
import { activateScopedPricingVersion, deactivateScopedPricingVersion } from '@/lib/marketplace/pricing/scopes';
import { applicableDependencyRefs, readContinuityProjection, recordQuoteDependencyEvidence, refId,
  requireQuoteDependencyContinuity, ContinuityChanged } from '@/lib/marketplace/pricing/continuity';
import { declareCommerceProtocol } from '@/lib/auth/protocol';
import { consumeEmailVerificationToken, issueEmailVerificationToken } from '@/lib/auth/email-verification';
import * as readiness from '@/lib/marketplace/readiness';
import * as admission from '@/lib/marketplace/readiness-admission';

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });

/** Every case here is an isolated rollback rehearsal: nothing this file writes can
 * reach a qualification database, a restore lane or a production schema. */
async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_PRICING_CONTINUITY');
  try { await db.$transaction(async tx => { await work(tx); await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE'); throw rollback; }, { timeout: 30000 }); }
  catch (error) { if (error !== rollback) throw error; }
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, text: string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_continuity_write');
  await expect(work()).rejects.toThrow(text);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_continuity_write');
}
/** Synthetic gates only inside isolated rollback rehearsals, never runtime authority. */
function enableForTest() {
  vi.spyOn(readiness, 'requireMarketplaceCapability').mockImplementation(() => {});
  vi.spyOn(admission, 'requireMarketplaceSalesAdmission').mockResolvedValue();
  vi.spyOn(admission, 'requireMarketplaceQuoteAdmission').mockResolvedValue();
  vi.spyOn(admission, 'requireMarketplaceProductionAdmission').mockResolvedValue();
}
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;

async function pricing(tx: Prisma.TransactionClient, adminId: string, configuration = syntheticMarketplacePricing()) {
  const draft = { configuration, kind: 'STANDARD' as const, code: null, startsAt: null, endsAt: null };
  const profile = await savePricingDraft(tx, adminId, { profileId: null, expectedRevision: null, name: 'Synthetic continuity pricing', draft, reason: 'Synthetic continuity rehearsal' });
  const { version } = await publishPricingVersion(tx, adminId, profile.id, { expectedRevision: 1, approved: true, evidenceReference: 'Not launch commercial approval' });
  const client = { $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
  await activateScopedPricingVersion(adminId, profile.id, { expectedRevision: 2, versionId: version.id, formats: ['DIGITAL', 'PHYSICAL'],
    expectedGenerations: { DIGITAL: 0, PHYSICAL: 0 },
    destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic activation',
    acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: 'Synthetic activation only; actual quotes still enforce hard limits' }, client);
  return { profile, version, draft, client };
}

/** Publishes a replacement version of the same profile whose configuration differs
 * only by `mutate`, then activates it for exactly `formats`. */
async function replace(tx: Prisma.TransactionClient, f: Awaited<ReturnType<typeof setup>>, formats: ('DIGITAL' | 'PHYSICAL')[],
  mutate: (configuration: ReturnType<typeof syntheticMarketplacePricing>) => void, reason: string) {
  const profile = await tx.pricingProfile.findUniqueOrThrow({ where: { id: f.selected.profile.id } });
  const configuration = structuredClone(f.selected.draft.configuration);
  mutate(configuration);
  const draft = { configuration, kind: 'STANDARD' as const, code: null, startsAt: null, endsAt: null };
  await savePricingDraft(tx, f.admin.id, { profileId: profile.id, expectedRevision: profile.revision, name: profile.name, draft, reason });
  const published = await publishPricingVersion(tx, f.admin.id, profile.id, { expectedRevision: profile.revision + 1, approved: true, evidenceReference: 'Synthetic continuity replacement' });
  const current = await tx.pricingProfile.findUniqueOrThrow({ where: { id: profile.id } });
  const expectedGenerations: { DIGITAL?: number; PHYSICAL?: number } = {};
  for (const format of formats) expectedGenerations[format] = await scopeGeneration(tx, profile.id, format);
  await activateScopedPricingVersion(f.admin.id, profile.id, { expectedRevision: current.revision, versionId: published.version.id, formats,
    expectedGenerations, destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }],
    reason, acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.selected.client);
  return published.version;
}
/** A second live profile: the only legal way to change the selector set, because a
 * scope may hold exactly one Standard plus nonoverlapping scheduled promotions. */
async function activateScheduledProfile(tx: Prisma.TransactionClient, f: Awaited<ReturnType<typeof setup>>,
  formats: ('DIGITAL' | 'PHYSICAL')[], reason: string) {
  const draft = { configuration: structuredClone(f.selected.draft.configuration), kind: 'AUTOMATIC' as const, code: null,
    startsAt: new Date(Date.now() - 60_000).toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString() };
  const profile = await savePricingDraft(tx, f.admin.id, { profileId: null, expectedRevision: null, name: 'Synthetic scheduled promotion', draft, reason });
  const { version } = await publishPricingVersion(tx, f.admin.id, profile.id, { expectedRevision: 1, approved: true, evidenceReference: 'Synthetic promotion only' });
  const expectedGenerations: { DIGITAL?: number; PHYSICAL?: number } = {};
  for (const format of formats) expectedGenerations[format] = 0;
  await activateScopedPricingVersion(f.admin.id, profile.id, { expectedRevision: 2, versionId: version.id, formats,
    expectedGenerations, destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }],
    reason, acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.selected.client);
  return { profile, version };
}
async function scopeGeneration(tx: Prisma.TransactionClient, profileId: string, format: 'DIGITAL' | 'PHYSICAL') {
  const rows = await tx.$queryRaw<Array<{ generation: number }>>`
    SELECT e."generation" FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
     WHERE s."profileId" = ${profileId} AND s."format" = ${format}`;
  return rows[0]?.generation ?? 0;
}

async function setup(tx: Prisma.TransactionClient, config = syntheticMarketplacePricing()) {
  const key = randomUUID();
  const author = await tx.user.create({ data: { email: `continuity-author-${key}@example.invalid`, passwordHash: 'synthetic', name: 'Zoë' } });
  const buyer = await tx.user.create({ data: { email: `continuity-buyer-${key}@example.invalid`, passwordHash: 'synthetic' } });
  const admin = await tx.user.create({ data: { email: `continuity-admin-${key}@example.invalid`, passwordHash: 'synthetic', role: 'ADMIN' } });
  // Acceptance and payment admission require a currently verified buyer address.
  // Confirm through the production token path so this fixture can never drift from
  // the gate it has to satisfy.
  for (const account of [author, buyer]) {
    const issued = await issueEmailVerificationToken(tx, { userId: account.id });
    await consumeEmailVerificationToken(tx, { token: issued.token });
  }
  const source = await tx.submission.create({ data: { userId: author.id, mode: 'EDITOR', status: 'APPROVED', title: 'The continuous moon', pdfS3Key: `private/${key}.pdf`,
    pages: { create: createEmptySubmissionPageSeeds().map(({ pageLabel, order, sceneJson }) => ({ pageLabel, order, sceneJson })) } } });
  const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
  const qualification = await preparePublicationQualification(tx, admin.id, version.id, { printProfile: 'synthetic-fold', evidenceReference: 'Synthetic only' });
  const printDigest = 'a'.repeat(64);
  await publishPublicationQualification(tx, qualification, { artifacts: [{ kind: 'PRINT', storageKey: `publications/${version.id}/print/${printDigest}`,
    storageVersionId: 'synthetic-v1', sha256: printDigest, byteLength: 100, contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 }], sources: [] });
  const cover = await tx.publicationPublicMedia.create({ data: { versionId: version.id, kind: 'COVER', storageKey: `publications/${version.id}/media-cover/${'b'.repeat(64)}`,
    sha256: 'b'.repeat(64), byteLength: 100, contentType: 'image/webp', width: 600, height: 800, createdById: admin.id, evidenceReference: 'Synthetic cover' } });
  const category = await saveCategory(tx, admin.id, { slug: `continuity-stories-${key}`, name: 'Stories', enabled: true });
  const policy = await publishRightsPolicy(tx, admin.id, { version: key, text: 'Synthetic consent only', evidenceReference: 'Synthetic legal review' });
  const metadata = { versionId: version.id, title: 'The continuous moon', description: 'A synthetic continuity test.', categoryId: category.id, tags: [],
    physicalEnabled: true, digitalEnabled: true, coverMediaId: cover.id, previewMediaId: null };
  const listing = await createListing(tx, author.id, { ...metadata, slug: `continuous-moon-${key}` });
  await submitListing(tx, author.id, listing.id, { expectedRevision: 1, policyId: policy.id, policyDigest: policy.textDigest, accepted: true });
  await reviewListing(tx, admin.id, listing.id, { expectedRevision: 1, decision: 'APPROVE', reason: 'Synthetic review' });
  const selected = await pricing(tx, admin.id, config);
  const digital = { listingId: listing.id, versionId: version.id, format: 'DIGITAL' as const, quantity: 1 };
  const physical = { ...digital, format: 'PHYSICAL' as const, quantity: 3 };
  const input = { basket: { version: 1, lines: [digital, physical] }, code: null, billingCountry: 'GB',
    shippingAddress: { name: 'Synthetic Reader', line1: '1 Test Lane', line2: null, city: 'London', region: null, postcode: 'SW1A 1AA', country: 'GB' } };
  const digitalInput = { ...input, basket: { version: 1, lines: [digital] }, shippingAddress: null };
  return { author, buyer, admin, source, version, listing, selected, digital, physical, input, digitalInput };
}

/** The exact refusal the database itself produces for a recorded quote. The void
 * result is materialised inside a CTE so the outer projection stays deserialisable. */
const sqlEvidence = (tx: Prisma.TransactionClient, quoteId: string) => tx.$queryRaw<Array<{ checked: number }>>`
  WITH checked AS (SELECT "marketplace_require_quote_dependency_evidence"(q) FROM "CheckoutQuote" q WHERE q."id" = ${quoteId})
  SELECT count(*)::int AS "checked" FROM checked`;
const appEvidence = (tx: Prisma.TransactionClient, quoteId: string, formats: readonly ('DIGITAL' | 'PHYSICAL')[]) =>
  requireQuoteDependencyContinuity(tx, quoteId, formats);

/** A clone of a real quote that carries no recorded dependency evidence at all.
 * This is exactly the shape of a quote issued before evidence existed: nothing
 * backfills it, so it must fail closed. */
async function quoteWithoutEvidence(tx: Prisma.TransactionClient, quoteId: string, overrides: Record<string, unknown> = {}) {
  const original = await tx.checkoutQuote.findUniqueOrThrow({ where: { id: quoteId } });
  const clone = await tx.checkoutQuote.create({ data: { ...original, id: randomUUID(),
    input: json(original.input), snapshot: json(original.snapshot), ...overrides } });
  return clone;
}

describe('governed activation is the only thing that establishes continuity authority', () => {
  it('creates every applicable pair at generation 0 and never invents one for a scope nobody activated', async () => rehearsal(async tx => {
    await setup(tx);
    const pairs = applicableDependencyRefs(['DIGITAL', 'PHYSICAL']);
    expect(pairs.map(refId).sort()).toEqual([
      'AUTHORITY/ALL', 'AUTHORITY/DIGITAL', 'AUTHORITY/PHYSICAL', 'DIGITAL_ECONOMICS/DIGITAL',
      'PHYSICAL_ECONOMICS/PHYSICAL', 'SELECTOR/ALL', 'SHARED_ECONOMICS/ALL', 'SHIPPING/PHYSICAL',
    ]);
    const states = await tx.$queryRaw<Array<{ dependencyKey: string; scope: string; generation: number; active: boolean; eventGeneration: number; eventKey: string; eventScope: string }>>`
      SELECT s."dependencyKey", s."scope", s."generation", s."active", e."generation" AS "eventGeneration", e."dependencyKey" AS "eventKey", e."scope" AS "eventScope"
        FROM "PricingDependencyState" s JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
       ORDER BY s."dependencyKey" COLLATE "C", s."scope" COLLATE "C"`;
    expect(states.map(row => `${row.dependencyKey}/${row.scope}`)).toEqual(pairs.map(refId).sort());
    // Regression: the state guard previously compared NEW against a NULL OLD on
    // INSERT, so no governed activation could ever establish a pair and every
    // marketplace acceptance failed closed.
    for (const row of states) {
      expect(row).toMatchObject({ generation: 0, active: true });
      expect(row.eventGeneration).toBe(row.generation);
      expect(row.eventKey).toBe(row.dependencyKey);
      expect(row.eventScope).toBe(row.scope);
    }
    expect(await tx.pricingDependencyEvent.count()).toBe(pairs.length);

    // A basket whose scope nobody activated has no pair at all and is refused
    // rather than served from an invented authority.
    const projection = await readContinuityProjection(tx);
    expect(projection.active.get(refId({ key: 'SHIPPING', scope: 'PHYSICAL' }))).toBe(true);
    expect(await tx.$queryRaw<Array<{ key: string }>>`
      SELECT "dependencyKey" AS key FROM "PricingDependencyState" WHERE "scope" = 'DIGITAL' AND "dependencyKey" = 'SHIPPING'`).toEqual([]);
  }));
});

describe('the dependency state guard refuses every unsafe write', () => {
  it('accepts a first row for a new pair but still validates its event linkage', async () => rehearsal(async tx => {
    await setup(tx);
    // A pair the application never derives: the guard must still be a real guard
    // on INSERT, not a bypass introduced by the UPDATE-only identity checks.
    const eventId = randomUUID();
    await tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${eventId}, 'SHIPPING', 'DIGITAL', 0, NULL, ${'d'.repeat(64)}, 'ACTIVATED', NULL, NULL, NULL, 'Synthetic undeclared pair')`;

    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
      VALUES ('SHIPPING', 'DIGITAL', 0, ${randomUUID()}, true, CURRENT_TIMESTAMP)`, 'Pricing dependency state references a missing event');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
      VALUES ('SHIPPING', 'DIGITAL', 1, ${eventId}, true, CURRENT_TIMESTAMP)`, 'Pricing dependency state must match its event');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
      VALUES ('SHIPPING', 'ALL', 0, ${eventId}, true, CURRENT_TIMESTAMP)`, 'Pricing dependency state must match its event');

    await tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
      VALUES ('SHIPPING', 'DIGITAL', 0, ${eventId}, true, CURRENT_TIMESTAMP)`;
    expect(await tx.$queryRaw<Array<{ generation: number; active: boolean }>>`
      SELECT "generation", "active" FROM "PricingDependencyState" WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`)
      .toEqual([{ generation: 0, active: true }]);
  }));

  it('keeps identity, monotonicity, event linkage and retention on update and delete', async () => rehearsal(async tx => {
    await setup(tx);
    const eventId = randomUUID();
    await tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${eventId}, 'SHIPPING', 'DIGITAL', 0, NULL, ${'d'.repeat(64)}, 'ACTIVATED', NULL, NULL, NULL, 'Synthetic undeclared pair')`;
    await tx.$executeRaw`INSERT INTO "PricingDependencyState" ("dependencyKey", "scope", "generation", "eventId", "active", "updatedAt")
      VALUES ('SHIPPING', 'DIGITAL', 0, ${eventId}, true, CURRENT_TIMESTAMP)`;
    const next = randomUUID();
    await tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${next}, 'SHIPPING', 'DIGITAL', 1, ${eventId}, ${'e'.repeat(64)}, 'CONTENT_CHANGED', NULL, NULL, NULL, 'Synthetic advance')`;

    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "dependencyKey" = 'SELECTOR' WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency state identity is immutable');
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "scope" = 'ALL' WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency state identity is immutable');
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "generation" = -1 WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency generation is monotonic');
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "eventId" = ${next} WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'A new dependency generation requires a new event');
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "generation" = 1 WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency state must match its event');
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyState" SET "generation" = 1, "eventId" = ${randomUUID()} WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency state references a missing event');
    await rejected(tx, () => tx.$executeRaw`DELETE FROM "PricingDependencyState" WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`,
      'Pricing dependency state rows are retained');

    // The one legal move: a strictly newer generation backed by its own event.
    await tx.$executeRaw`UPDATE "PricingDependencyState" SET "generation" = 1, "eventId" = ${next}, "active" = false, "updatedAt" = CURRENT_TIMESTAMP
      WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`;
    expect(await tx.$queryRaw<Array<{ generation: number; active: boolean }>>`
      SELECT "generation", "active" FROM "PricingDependencyState" WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'DIGITAL'`)
      .toEqual([{ generation: 1, active: false }]);
  }));

  it('keeps the dependency event chain append-only and exactly sequential', async () => rehearsal(async tx => {
    await setup(tx);
    const [first] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "PricingDependencyEvent" WHERE "dependencyKey" = 'SHIPPING' AND "scope" = 'PHYSICAL'`;
    await rejected(tx, () => tx.$executeRaw`UPDATE "PricingDependencyEvent" SET "reason" = 'Synthetic rewrite' WHERE "id" = ${first.id}`,
      'Pricing dependency events are append-only');
    await rejected(tx, () => tx.$executeRaw`DELETE FROM "PricingDependencyEvent" WHERE "id" = ${first.id}`,
      'Pricing dependency events are append-only');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${randomUUID()}, 'SHIPPING', 'PHYSICAL', 1, NULL, ${'f'.repeat(64)}, 'CONTENT_CHANGED', NULL, NULL, NULL, 'Synthetic first event')`,
      'The first dependency event for a key must be generation 0');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${randomUUID()}, 'SHIPPING', 'PHYSICAL', 1, ${randomUUID()}, ${'f'.repeat(64)}, 'CONTENT_CHANGED', NULL, NULL, NULL, 'Synthetic missing predecessor')`,
      'Dependency event chain references a missing predecessor');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${randomUUID()}, 'SHARED_ECONOMICS', 'ALL', 1, ${first.id}, ${'f'.repeat(64)}, 'CONTENT_CHANGED', NULL, NULL, NULL, 'Synthetic crossed chain')`,
      'Dependency event chain cannot cross keys or scopes');
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "PricingDependencyEvent"
      ("id", "dependencyKey", "scope", "generation", "previousEventId", "contentDigest", "action", "profileId", "versionId", "actorId", "reason")
      VALUES (${randomUUID()}, 'SHIPPING', 'PHYSICAL', 2, ${first.id}, ${'f'.repeat(64)}, 'CONTENT_CHANGED', NULL, NULL, NULL, 'Synthetic skipped generation')`,
      'Dependency event generation must advance by exactly one');
  }));
});

describe('shipping-only and shared replacement', () => {
  it('keeps a digital quote acceptable across a shipping-only replacement activated for both formats', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const digitalQuote = await createCheckoutQuote(tx, f.buyer.id, f.digitalInput);
    const mixedQuote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const before = await readContinuityProjection(tx);
    await replace(tx, f, ['DIGITAL', 'PHYSICAL'], configuration => { configuration.shipping.packagingCostPence = 25; },
      'Synthetic shipping-only replacement for both formats');
    const after = await readContinuityProjection(tx);

    // Only the shipping key moved. Every pair a digital basket depends on is
    // unchanged, so its quote survives even though the composite identity did not.
    expect(after.digests.get('SHIPPING/PHYSICAL')).not.toBe(before.digests.get('SHIPPING/PHYSICAL'));
    for (const id of ['SHARED_ECONOMICS/ALL', 'SELECTOR/ALL', 'AUTHORITY/ALL', 'DIGITAL_ECONOMICS/DIGITAL', 'AUTHORITY/DIGITAL']) {
      expect(after.digests.get(id)).toBe(before.digests.get(id));
    }
    await expect(appEvidence(tx, digitalQuote.id, ['DIGITAL'])).resolves.toBeUndefined();
    await expect(sqlEvidence(tx, digitalQuote.id)).resolves.toEqual([{ checked: 1 }]);

    // The physical basket really did depend on shipping, so it is refused by both
    // the application and the database.
    await expect(appEvidence(tx, mixedQuote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, mixedQuote.id), 'Quote dependency evidence no longer matches current continuity authority');

    // A fresh quote reopens the physical basket; the withdrawn preview is never repaired.
    const fresh = await createCheckoutQuote(tx, f.buyer.id, f.input);
    await expect(appEvidence(tx, fresh.id, ['DIGITAL', 'PHYSICAL'])).resolves.toBeUndefined();
  }));

  it('invalidates both a digital and a physical quote when shared economics change', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const digitalQuote = await createCheckoutQuote(tx, f.buyer.id, f.digitalInput);
    const mixedQuote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const before = await readContinuityProjection(tx);
    await replace(tx, f, ['DIGITAL', 'PHYSICAL'], configuration => { configuration.processing.fixedPence = 21; },
      'Synthetic shared economics change');
    const after = await readContinuityProjection(tx);
    expect(after.digests.get('SHARED_ECONOMICS/ALL')).not.toBe(before.digests.get('SHARED_ECONOMICS/ALL'));

    await expect(appEvidence(tx, digitalQuote.id, ['DIGITAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, digitalQuote.id), 'Quote dependency evidence no longer matches current continuity authority');
    await expect(appEvidence(tx, mixedQuote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, mixedQuote.id), 'Quote dependency evidence no longer matches current continuity authority');
  }));
});

describe('A -> B -> A histories still invalidate the earlier quote', () => {
  it('refuses a quote after a scoped revoke and re-enable of the identical version', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const before = await readContinuityProjection(tx);
    const recorded = await tx.checkoutQuoteDependency.findMany({ where: { quoteId: quote.id }, orderBy: [{ dependencyKey: 'asc' }, { scope: 'asc' }] });

    await deactivateScopedPricingVersion(tx, f.admin.id, f.selected.profile.id, { formats: ['DIGITAL', 'PHYSICAL'],
      expectedGenerations: { DIGITAL: 1, PHYSICAL: 1 }, reason: 'Synthetic scoped revocation' });
    const withdrawn = await readContinuityProjection(tx);
    expect(withdrawn.active.get('AUTHORITY/ALL')).toBe(false);
    await expect(appEvidence(tx, quote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    // No authority at all: the database refuses to record new evidence either.
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "CheckoutQuoteDependency" ("id", "quoteId", "dependencyKey", "scope", "generation", "contentDigest", "createdAt")
      VALUES (${randomUUID()}, ${quote.id}, 'SHARED_ECONOMICS', 'ALL', 0, ${'0'.repeat(64)}, CURRENT_TIMESTAMP)`,
      'No active continuity authority for SHARED_ECONOMICS/ALL');

    const profile = await tx.pricingProfile.findUniqueOrThrow({ where: { id: f.selected.profile.id } });
    await activateScopedPricingVersion(f.admin.id, f.selected.profile.id, { expectedRevision: profile.revision, versionId: f.selected.version.id,
      formats: ['DIGITAL', 'PHYSICAL'], expectedGenerations: { DIGITAL: 2, PHYSICAL: 2 },
      destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic scoped re-enable',
      acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, f.selected.client);

    // The final content is byte-identical to the original, so a digest-only check
    // would wrongly accept the old quote. The generation is what refuses it.
    const reenabled = await readContinuityProjection(tx);
    for (const id of before.digests.keys()) expect(reenabled.digests.get(id)).toBe(before.digests.get(id));
    const current = await tx.$queryRaw<Array<{ dependencyKey: string; scope: string; generation: number; active: boolean }>>`
      SELECT "dependencyKey", "scope", "generation", "active" FROM "PricingDependencyState" ORDER BY "dependencyKey" COLLATE "C", "scope" COLLATE "C"`;
    for (const row of current) {
      const old = recorded.find(entry => entry.dependencyKey === row.dependencyKey && entry.scope === row.scope)!;
      expect(row.active).toBe(true);
      expect(row.generation).toBeGreaterThan(old.generation);
    }
    await expect(appEvidence(tx, quote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, quote.id), 'Quote dependency evidence no longer matches current continuity authority');

    const fresh = await createCheckoutQuote(tx, f.buyer.id, f.input);
    await expect(appEvidence(tx, fresh.id, ['DIGITAL', 'PHYSICAL'])).resolves.toBeUndefined();
    await expect(sqlEvidence(tx, fresh.id)).resolves.toEqual([{ checked: 1 }]);
  }));

  it('refuses a quote after a second live selector is added and then withdrawn again', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const before = await readContinuityProjection(tx);

    // A second live profile is the only legal way to change the selector set: one
    // Standard plus one scheduled automatic promotion. Both are active at once.
    const scheduled = await activateScheduledProfile(tx, f, ['DIGITAL', 'PHYSICAL'], 'Synthetic scheduled promotion');
    const withPromotion = await readContinuityProjection(tx);
    expect(withPromotion.digests.get('SELECTOR/ALL')).not.toBe(before.digests.get('SELECTOR/ALL'));
    await expect(appEvidence(tx, quote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);

    // Withdrawing it restores the original selector digest exactly.
    await deactivateScopedPricingVersion(tx, f.admin.id, scheduled.profile.id, { formats: ['DIGITAL', 'PHYSICAL'],
      expectedGenerations: { DIGITAL: 1, PHYSICAL: 1 }, reason: 'Synthetic promotion withdrawal' });
    const restored = await readContinuityProjection(tx);
    expect(restored.digests.get('SELECTOR/ALL')).toBe(before.digests.get('SELECTOR/ALL'));
    expect(restored.digests.get('AUTHORITY/ALL')).toBe(before.digests.get('AUTHORITY/ALL'));
    await expect(appEvidence(tx, quote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, quote.id), 'Quote dependency evidence no longer matches current continuity authority');

    const fresh = await createCheckoutQuote(tx, f.buyer.id, f.input);
    await expect(appEvidence(tx, fresh.id, ['DIGITAL', 'PHYSICAL'])).resolves.toBeUndefined();
    await expect(sqlEvidence(tx, fresh.id)).resolves.toEqual([{ checked: 1 }]);
  }));
});

describe('missing, inapplicable and fabricated evidence fails closed', () => {
  it('refuses a quote that carries no recorded dependency evidence and never backfills it', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const orphan = await quoteWithoutEvidence(tx, quote.id);
    expect(await tx.checkoutQuoteDependency.count({ where: { quoteId: orphan.id } })).toBe(0);

    await rejected(tx, () => sqlEvidence(tx, orphan.id), 'Quote is missing dependency evidence for SHARED_ECONOMICS/ALL');
    await expect(appEvidence(tx, orphan.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    // Nothing in the acceptance path repairs it: the buyer must take a fresh quote.
    expect(await tx.checkoutQuoteDependency.count({ where: { quoteId: orphan.id } })).toBe(0);
    const fresh = await createCheckoutQuote(tx, f.buyer.id, f.input);
    await expect(sqlEvidence(tx, fresh.id)).resolves.toEqual([{ checked: 1 }]);
  }));

  it('refuses a quote that predates the evidence schema and one carrying inapplicable evidence', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.digitalInput);
    await expect(sqlEvidence(tx, quote.id)).resolves.toEqual([{ checked: 1 }]);

    // The database never lets a new quote be born without the evidence contract, and
    // a retained quote can never be downgraded to an older schema afterwards. A
    // quote that predates the contract therefore cannot be manufactured at all.
    await rejected(tx, () => quoteWithoutEvidence(tx, quote.id, { evidenceSchemaVersion: 1 }),
      'New quotes must declare evidence schema version 2');
    await rejected(tx, () => tx.$executeRaw`UPDATE "CheckoutQuote" SET "evidenceSchemaVersion" = 1 WHERE "id" = ${quote.id}`,
      'CheckoutQuote records are append-only');

    // A digital-only basket never depends on shipping. Recording it anyway is
    // refused by the database, so an administrator label cannot widen a basket.
    const digital = await createCheckoutQuote(tx, f.buyer.id, f.digitalInput);
    await declareCommerceProtocol(tx);
    const [shipping] = await tx.$queryRaw<Array<{ generation: number; contentDigest: string }>>`
      SELECT s."generation", e."contentDigest" FROM "PricingDependencyState" s JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
       WHERE s."dependencyKey" = 'SHIPPING' AND s."scope" = 'PHYSICAL'`;
    await tx.$executeRaw`INSERT INTO "CheckoutQuoteDependency" ("id", "quoteId", "dependencyKey", "scope", "generation", "contentDigest", "createdAt")
      VALUES (${randomUUID()}, ${digital.id}, 'SHIPPING', 'PHYSICAL', ${shipping.generation}, ${shipping.contentDigest}, CURRENT_TIMESTAMP)`;
    await rejected(tx, () => sqlEvidence(tx, digital.id), 'Quote records inapplicable dependency evidence for SHIPPING/PHYSICAL');
  }));

  it('refuses fabricated generation, digest, authority and quote identity in raw evidence rows', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    const orphan = await quoteWithoutEvidence(tx, quote.id);
    await declareCommerceProtocol(tx);
    const insert = (key: string, scope: string, generation: number, contentDigest: string, quoteId = orphan.id) =>
      tx.$executeRaw`INSERT INTO "CheckoutQuoteDependency" ("id", "quoteId", "dependencyKey", "scope", "generation", "contentDigest", "createdAt")
        VALUES (${randomUUID()}, ${quoteId}, ${key}, ${scope}, ${generation}, ${contentDigest}, CURRENT_TIMESTAMP)`;

    await rejected(tx, () => insert('SHARED_ECONOMICS', 'ALL', 7, 'a'.repeat(64)),
      'Recorded dependency evidence must match current continuity state');
    await rejected(tx, () => insert('SHARED_ECONOMICS', 'ALL', 0, 'a'.repeat(64)),
      'Recorded dependency evidence must match current continuity state');
    await rejected(tx, () => insert('SHIPPING', 'ALL', 0, 'a'.repeat(64)),
      'No active continuity authority for SHIPPING/ALL');
    await rejected(tx, () => insert('SHARED_ECONOMICS', 'ALL', 0, 'a'.repeat(64), randomUUID()),
      'Quote dependency evidence requires an existing quote');

    // A quote that predates the evidence schema cannot be created, and a retained
    // quote cannot be downgraded into one, so no writer can reach that refusal path
    // by editing a quote after the fact.
    await rejected(tx, () => quoteWithoutEvidence(tx, quote.id, { evidenceSchemaVersion: 1 }),
      'New quotes must declare evidence schema version 2');
    await rejected(tx, () => tx.$executeRaw`UPDATE "CheckoutQuote" SET "evidenceSchemaVersion" = 1 WHERE "id" = ${orphan.id}`,
      'CheckoutQuote records are append-only');

    // The genuine current state is accepted, which proves the refusals above are
    // about the fabricated values rather than about raw SQL being impossible.
    const [shared] = await tx.$queryRaw<Array<{ generation: number; contentDigest: string }>>`
      SELECT s."generation", e."contentDigest" FROM "PricingDependencyState" s JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
       WHERE s."dependencyKey" = 'SHARED_ECONOMICS' AND s."scope" = 'ALL'`;
    await insert('SHARED_ECONOMICS', 'ALL', shared.generation, shared.contentDigest);
    expect(await tx.checkoutQuoteDependency.count({ where: { quoteId: orphan.id } })).toBe(1);

    // Evidence rows are retained: an accepted quote's evidence can never be edited
    // or removed, and no writer can delete one to force a fresh quote.
    await rejected(tx, () => tx.$executeRaw`DELETE FROM "CheckoutQuoteDependency" WHERE "quoteId" = ${orphan.id}`,
      'Quote dependency evidence requires an existing quote');
    expect(await tx.checkoutQuoteDependency.count({ where: { quoteId: orphan.id } })).toBe(1);
  }));

  it('refuses a protected write that never declared the application commerce protocol', async () => {
    // A separate connection that declares nothing must be refused outright. The
    // statement fails, so this transaction commits nothing.
    await expect(db.$transaction(tx => tx.$queryRaw`SELECT "marketplace_require_declared_protocol"()`))
      .rejects.toThrow('Protected write did not declare an application commerce protocol');
  });
});

describe('races and lock waits', () => {
  it('observes a real PostgreSQL lock wait behind the pricing configuration fence', async () => {
    let announce!: () => void, release!: () => void, holdingPid = 0, waitingPid = 0;
    const held = new Promise<void>(resolve => { announce = resolve; });
    const ready = new Promise<void>(resolve => { release = resolve; });
    const holder = db.$transaction(async tx => {
      holdingPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(741010, 1)`;
      announce(); await ready;
      throw new Error('ROLLBACK_FENCE_HOLDER');
    }, { timeout: 30000 }).then(() => null, error => error as Error);
    await held;
    const waiter = db.$transaction(async tx => {
      waitingPid = (await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(741010, 1)`;
      return 'acquired';
    }, { timeout: 30000 }).then(value => ({ value, error: null }), error => ({ value: null, error: error as Error }));
    try {
      await expect.poll(async () => (await db.$queryRaw<Array<{ waiting: boolean }>>`
        SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${waitingPid}`)[0]?.waiting,
      { timeout: 15000, interval: 100 }).toBe(true);
      expect(holdingPid).not.toBe(waitingPid);
    } finally { release(); }
    expect((await holder)?.message).toBe('ROLLBACK_FENCE_HOLDER');
    expect((await waiter).value).toBe('acquired');
  });

  it('re-reads continuity after the fence so a stale reader cannot spend an advanced generation', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const quote = await createCheckoutQuote(tx, f.buyer.id, f.input);
    // The reader observed live state before the writer advanced it inside the same
    // transaction. Both the state rows and the recomputed projection are checked,
    // so the earlier observation cannot authorise the later acceptance.
    const observed = await readContinuityProjection(tx);
    expect(observed.active.get('SHARED_ECONOMICS/ALL')).toBe(true);
    await replace(tx, f, ['DIGITAL', 'PHYSICAL'], configuration => { configuration.minimumChargePence = 31; },
      'Synthetic shared change after observation');
    await expect(appEvidence(tx, quote.id, ['DIGITAL', 'PHYSICAL'])).rejects.toBeInstanceOf(ContinuityChanged);
    await rejected(tx, () => sqlEvidence(tx, quote.id), 'Quote dependency evidence no longer matches current continuity authority');
  }));
});

describe('the application and the database agree on the applicable set', () => {
  it('derives the same pairs from the basket lines and refuses the same withdrawn scope', async () => rehearsal(async tx => {
    const f = await setup(tx); enableForTest();
    const digitalQuote = await createCheckoutQuote(tx, f.buyer.id, f.digitalInput);
    const mixedQuote = await createCheckoutQuote(tx, f.buyer.id, f.input);

    const sqlPairs = (quoteId: string) => tx.$queryRaw<Array<{ dependencyKey: string; scope: string }>>`
      SELECT "dependencyKey", "scope" FROM "marketplace_applicable_dependency_keys"(
        (SELECT "input" FROM "CheckoutQuote" WHERE "id" = ${quoteId})) ORDER BY "dependencyKey" COLLATE "C", "scope" COLLATE "C"`;
    expect((await sqlPairs(digitalQuote.id)).map(row => `${row.dependencyKey}/${row.scope}`))
      .toEqual(applicableDependencyRefs(['DIGITAL']).map(refId).sort());
    expect((await sqlPairs(mixedQuote.id)).map(row => `${row.dependencyKey}/${row.scope}`))
      .toEqual(applicableDependencyRefs(['DIGITAL', 'PHYSICAL']).map(refId).sort());

    // A basket with no lines at all is refused rather than silently treated as empty.
    await rejected(tx, () => tx.$queryRaw`SELECT * FROM "marketplace_applicable_dependency_keys"(${json({})}::jsonb)`,
      'Quote dependency evidence requires explicit basket lines');

    // With every scope withdrawn, both halves refuse to issue evidence for a new
    // quote: the application reports the missing authority and the database refuses
    // the row. Nothing invents continuity for a scope nobody has activated.
    const orphan = await quoteWithoutEvidence(tx, mixedQuote.id);
    await deactivateScopedPricingVersion(tx, f.admin.id, f.selected.profile.id, { formats: ['DIGITAL', 'PHYSICAL'],
      expectedGenerations: { DIGITAL: 1, PHYSICAL: 1 }, reason: 'Synthetic full withdrawal' });
    await expect(recordQuoteDependencyEvidence(tx, orphan.id, ['DIGITAL'])).rejects.toMatchObject({ code: 'CONTINUITY_AUTHORITY_UNAVAILABLE' });
    await declareCommerceProtocol(tx);
    await rejected(tx, () => tx.$executeRaw`INSERT INTO "CheckoutQuoteDependency" ("id", "quoteId", "dependencyKey", "scope", "generation", "contentDigest", "createdAt")
      VALUES (${randomUUID()}, ${orphan.id}, 'SHARED_ECONOMICS', 'ALL', 0, ${'0'.repeat(64)}, CURRENT_TIMESTAMP)`,
      'No active continuity authority for SHARED_ECONOMICS/ALL');
    expect(await tx.checkoutQuoteDependency.count({ where: { quoteId: orphan.id } })).toBe(0);
  }));
});
