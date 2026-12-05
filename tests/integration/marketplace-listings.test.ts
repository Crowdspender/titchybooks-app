import { randomUUID } from 'node:crypto';
import { expect, it, vi, afterEach } from 'vitest';
import type { Prisma } from '@prisma/client';
import { db } from '../fixtures/database';
import { createEmptySubmissionPageSeeds } from '@/lib/editor/validation';
import { registerPublicationVersion } from '@/lib/marketplace/publications';
import { preparePublicationQualification, publishPublicationQualification } from '@/lib/marketplace/publication-qualification';
import { createListing, editListing, listingMetadataSchema, publishRightsPolicy, reviewListing, saveCategory,
  setPublicationSuspension, submitListing, withdrawListing } from '@/lib/marketplace/listings';
import { catalogBasket, catalogMedia, catalogProduct, catalogSearch } from '@/lib/marketplace/catalog';
import * as readiness from '@/lib/marketplace/readiness';
import { activatePricingVersion, publishPricingVersion, savePricingDraft } from '@/lib/marketplace/pricing/profiles';
import { activateScopedPricingVersion, deactivateScopedPricingVersion } from '@/lib/marketplace/pricing/scopes';
import { syntheticMarketplacePricing } from '../fixtures/marketplace-pricing';
import { canonicalJson } from '@/lib/pricing/offer';

afterEach(() => vi.restoreAllMocks());
async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_COMMERCIAL_REGISTRY');
  try { await db.$transaction(async tx => { await work(tx); throw rollback; }, { timeout: 30000 }); }
  catch (error) { if (error !== rollback) throw error; }
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, text: string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_commercial_write');
  await expect(work()).rejects.toThrow(text);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_commercial_write');
}
async function setup(tx: Prisma.TransactionClient) {
  const key = randomUUID();
  const author = await tx.user.create({ data: { email: `sprint-${key}@example.invalid`, passwordHash: 'synthetic', name: 'Zoë' } });
  const admin = await tx.user.create({ data: { email: `sprint-admin-${key}@example.invalid`, passwordHash: 'synthetic', role: 'ADMIN' } });
  const source = await tx.submission.create({ data: { userId: author.id, mode: 'EDITOR', status: 'APPROVED', title: 'The little moon',
    pdfS3Key: `private/${key}.pdf`, pages: { create: createEmptySubmissionPageSeeds().map(({ pageLabel, order, sceneJson }) => ({ pageLabel, order, sceneJson })) } } });
  const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
  const qualification = await preparePublicationQualification(tx, admin.id, version.id, { printProfile: 'synthetic-reviewed', evidenceReference: 'Synthetic only' });
  await publishPublicationQualification(tx, qualification, { artifacts: [{ kind: 'PRINT', storageKey: `publications/${version.id}/print/${'a'.repeat(64)}`,
    storageVersionId: 'synthetic-v1', sha256: 'a'.repeat(64), byteLength: 100, contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 }], sources: [] });
  const cover = await tx.publicationPublicMedia.create({ data: { versionId: version.id, kind: 'COVER', storageKey: `publications/${version.id}/media-${key}/${'b'.repeat(64)}`,
    sha256: 'b'.repeat(64), byteLength: 100, contentType: 'image/webp', width: 600, height: 800, createdById: admin.id, evidenceReference: 'Synthetic public derivative' } });
  const category = await saveCategory(tx, admin.id, { slug: `stories-${key}`, name: 'Stories', enabled: true });
  const policy = await publishRightsPolicy(tx, admin.id, { version: key, text: 'Synthetic test consent. Not launch legal terms.', evidenceReference: 'Synthetic legal review' });
  const input = { versionId: version.id, slug: `little-moon-${key}`, title: 'The little moon', description: 'A small story about the night sky.',
    categoryId: category.id, tags: ['Space', ' space ', 'MOON'], physicalEnabled: true, digitalEnabled: true, coverMediaId: cover.id, previewMediaId: null };
  const listing = await createListing(tx, author.id, input);
  const consent = { expectedRevision: 1, policyId: policy.id, policyDigest: policy.textDigest, accepted: true };
  return { author, admin, source, version, cover, category, policy, listing, input, consent };
}
function catalogEnabledForTest() {
  return vi.spyOn(readiness, 'requireMarketplaceCapability').mockImplementation(() => {});
}

it('shows only selected approved retail prices and never draft costs or commission rules', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx); catalogEnabledForTest();
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Synthetic commercial approval' });
    expect((await catalogProduct(tx, f.listing.slug)).prices).toBeNull();
    const configuration = syntheticMarketplacePricing();
    configuration.overrides = [{ rootId: f.source.id, physical: { ...configuration.physical, basePence: 300, tiersEnabled: false, tiers: [] } }];
    const draft = { configuration, kind: 'STANDARD', code: null, startsAt: null, endsAt: null };
    const profile = await savePricingDraft(tx, f.admin.id, { profileId: null, expectedRevision: null, name: 'Synthetic Standard', draft, reason: 'Synthetic pricing' });
    const { version } = await publishPricingVersion(tx, f.admin.id, profile.id, { expectedRevision: 1, approved: true, evidenceReference: 'Synthetic approval' });
    expect((await catalogProduct(tx, f.listing.slug)).prices).toBeNull();
    const client = { $transaction: (work: (value: Prisma.TransactionClient) => Promise<unknown>) => work(tx) } as unknown as typeof db;
    // Whole-profile legacy activation is retained provenance only. It must never
    // display a price: the catalog prices exclusively from scoped decisions.
    await activatePricingVersion(f.admin.id, profile.id, { expectedRevision: 2, versionId: version.id, formats: ['DIGITAL', 'PHYSICAL'],
      destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic legacy activation',
      acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, client);
    expect((await catalogProduct(tx, f.listing.slug)).prices).toBeNull();
    expect((await catalogSearch(tx, {})).products[0].prices).toBeNull();
    await activateScopedPricingVersion(f.admin.id, profile.id, { expectedRevision: 3, versionId: version.id, formats: ['DIGITAL', 'PHYSICAL'],
      expectedGenerations: { DIGITAL: 0, PHYSICAL: 0 },
      destinations: [{ billingCountry: 'GB', shippingCountry: 'GB', postcode: 'SW1A 1AA' }], reason: 'Synthetic scoped activation',
      acknowledgeWarnings: true, acknowledgeManualQuotes: true, hardLimitOverrideReason: null }, client);
    const product = await catalogProduct(tx, f.listing.slug);
    expect(product.prices).toMatchObject({ currency: 'GBP', physical: { singleCopyPence: 300 }, digital: { licensePence: 199 } });
    for (const secret of ['configuration', 'Digest', 'commission', 'productionPence', 'costs', 'rootSubmissionId', f.admin.email, f.author.email]) expect(JSON.stringify(product)).not.toContain(secret);
    const changed = structuredClone(configuration); changed.digital.basePence = 999;
    await savePricingDraft(tx, f.admin.id, { profileId: profile.id, expectedRevision: 3, name: profile.name, draft: { ...draft, configuration: changed }, reason: 'Unapproved edit' });
    expect((await catalogProduct(tx, f.listing.slug)).prices?.digital?.licensePence).toBe(199);
    expect((await catalogSearch(tx, {})).products[0].prices?.physical?.singleCopyPence).toBe(300);
    const basket = await catalogBasket(tx, { version: 1, lines: [{ listingId: f.listing.id, versionId: f.version.id, format: 'PHYSICAL', quantity: 20 }] });
    expect(basket.lines[0].product?.prices).toMatchObject({ currency: 'GBP', physical: { singleCopyPence: 300 }, digital: { licensePence: 199 } });
    for (const secret of ['configuration', 'Digest', 'commission', 'productionPence', 'costs', 'rootSubmissionId', f.admin.email, f.author.email]) expect(JSON.stringify(basket)).not.toContain(secret);
    // Withdrawing one scope must withdraw the mixed row's prices too: a row that
    // offers both formats needs one coordinated composite reviewed for both.
    await deactivateScopedPricingVersion(tx, f.admin.id, profile.id, { formats: ['PHYSICAL'], expectedGenerations: { PHYSICAL: 1 }, reason: 'Synthetic physical withdrawal' });
    expect((await catalogProduct(tx, f.listing.slug)).prices).toBeNull();
    expect((await catalogSearch(tx, {})).products[0].prices).toBeNull();
  });
});

it('resolves anonymous basket selections only to their exact public edition and format', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx);
    const physical = { listingId: f.listing.id, versionId: f.version.id, format: 'PHYSICAL', quantity: 2 };
    const digital = { ...physical, format: 'DIGITAL', quantity: 1 };
    await expect(catalogBasket(tx, { version: 1, lines: [physical] })).rejects.toMatchObject({ status: 503 });
    catalogEnabledForTest();
    expect(await catalogBasket(tx, { version: 1, lines: [] })).toEqual({ lines: [] });
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Synthetic basket review' });
    const result = await catalogBasket(tx, { version: 1, lines: [physical, digital, physical, digital] });
    expect(result.lines).toHaveLength(2);
    expect(result.lines.map(row => row.selection)).toEqual([digital, { ...physical, quantity: 4 }]);
    expect(result.lines.every(row => row.product?.versionId === f.version.id)).toBe(true);
    expect(result.lines[0].product?.digitalFiles).toEqual(['print-fold-pdf']);
    for (const forbidden of [f.author.email, f.source.pdfS3Key!, f.cover.storageKey, 'sourceSnapshot', 'renderInput', 'sha256', 'commission', 'rootSubmissionId']) expect(JSON.stringify(result)).not.toContain(forbidden);
    for (const line of [{ ...physical, versionId: 'older-edition' }, { ...physical, listingId: 'guessed-listing' }]) {
      expect(await catalogBasket(tx, { version: 1, lines: [line] })).toEqual({ lines: [{ selection: line, product: null }] });
    }
    const metadata = listingMetadataSchema.strip().parse(f.input);
    await editListing(tx, f.author.id, f.listing.id, { ...metadata, digitalEnabled: false, expectedRevision: 1 });
    await submitListing(tx, f.author.id, f.listing.id, { ...f.consent, expectedRevision: 2 });
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 2, reason: 'Physical-only review' });
    const physicalOnly = await catalogBasket(tx, { version: 1, lines: [physical, digital] });
    expect(physicalOnly.lines[0]).toEqual({ selection: digital, product: null });
    expect(physicalOnly.lines[1].product?.versionId).toBe(f.version.id);
  });
});

it('makes private, unreviewed, withdrawn, disabled, and suspended basket entries indistinguishable', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx); catalogEnabledForTest();
    const line = { listingId: f.listing.id, versionId: f.version.id, format: 'DIGITAL', quantity: 1 };
    const input = { version: 1, lines: [line] };
    const unavailable = { lines: [{ selection: line, product: null }] };
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' });
    await saveCategory(tx, f.admin.id, { slug: f.category.slug, name: f.category.name, enabled: false });
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
    await saveCategory(tx, f.admin.id, { slug: f.category.slug, name: f.category.name, enabled: true });
    await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Synthetic hold' });
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
    await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 1, suspended: false, reason: 'Hold resolved' });
    expect((await catalogBasket(tx, input)).lines[0].product?.id).toBe(f.listing.id);
    await withdrawListing(tx, f.author.id, f.listing.id, 1);
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'DISABLE', expectedRevision: 1, reason: 'Disabled for review' });
    expect(await catalogBasket(tx, input)).toEqual(unavailable);
  });
});

it('keeps new drafts private and requires both exact author consent and administrator review', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx);
    expect(f.listing).toMatchObject({ status: 'DRAFT', tags: ['moon', 'space'] });
    await expect(catalogSearch(tx, {})).rejects.toMatchObject({ status: 503 });
    catalogEnabledForTest();
    expect((await catalogSearch(tx, {})).products).toEqual([]);
    await expect(reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' })).rejects.toThrow('not pending');
    await expect(submitListing(tx, f.admin.id, f.listing.id, f.consent)).rejects.toMatchObject({ status: 404 });
    await expect(submitListing(tx, f.author.id, f.listing.id, { ...f.consent, accepted: false })).rejects.toThrow();
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    expect((await catalogSearch(tx, {})).products).toEqual([]);
    const active = await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Commercial rights and media reviewed' });
    expect(active.status).toBe('ACTIVE');
    const product = await catalogProduct(tx, f.listing.slug);
    expect(product).toMatchObject({ author: 'Zoë', edition: 1, digitalFiles: ['print-fold-pdf'], formats: { physical: true, digital: true } });
    const serialized = JSON.stringify(product);
    for (const forbidden of [f.author.email, f.source.pdfS3Key!, f.cover.storageKey, 'sourceSnapshot', 'renderInput', 'sha256', 'commission']) expect(serialized).not.toContain(forbidden);
    expect(await catalogSearch(tx, { q: 'LITTLE', category: f.category.slug, tag: 'SPACE', format: 'digital' })).toMatchObject({ total: 1 });
    expect(await catalogSearch(tx, { q: 'absent' })).toMatchObject({ total: 0 });
    expect(await catalogSearch(tx, { page: 2 })).toMatchObject({ products: [] });
    await expect(catalogMedia(tx, f.listing.slug, 'guessed-private-artifact')).rejects.toMatchObject({ status: 404 });
    expect((await catalogMedia(tx, f.listing.slug, f.cover.id)).media.id).toBe(f.cover.id);
  });
});

it('database trigger binds author consent to the exact locked draft metadata', async () => {
  await rehearsal(async tx => {
    const metadata = { z: ['moon', { b: true, a: null }, 2], a: 'Zoë \\ "quote"', n: -1.5 };
    const [canonical] = await tx.$queryRaw<{ value: string }[]>`
      SELECT "marketplace_canonical_json"(${JSON.stringify(metadata)}::jsonb) AS value`;
    expect(canonical.value).toBe(canonicalJson(metadata));
    const f = await setup(tx);
    await rejected(tx, () => tx.rightsAcceptance.create({ data: { listingId: f.listing.id,
      versionId: f.version.id, listingRevision: 1, metadataDigest: 'f'.repeat(64),
      policyId: f.policy.id, authorId: f.author.id } }), 'exact draft metadata');
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
  });
});

it('invalidates approval on metadata edits and refuses stale submissions or invented prices', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx); catalogEnabledForTest();
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' });
    const metadata = listingMetadataSchema.strip().parse(f.input);
    await expect(editListing(tx, f.author.id, f.listing.id, { ...metadata, expectedRevision: 1, price: 1 })).rejects.toThrow();
    const edited = await editListing(tx, f.author.id, f.listing.id, { ...metadata, title: 'Revised public title', expectedRevision: 1 });
    expect(edited).toMatchObject({ status: 'DRAFT', revision: 2 });
    expect(await catalogSearch(tx, {})).toMatchObject({ products: [] });
    await expect(submitListing(tx, f.author.id, f.listing.id, f.consent)).rejects.toThrow('changed');
    await submitListing(tx, f.author.id, f.listing.id, { ...f.consent, expectedRevision: 2 });
    await expect(reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Stale' })).rejects.toThrow('changed');
    expect(await tx.rightsAcceptance.count({ where: { listingId: f.listing.id } })).toBe(2);
    expect(await tx.listingReview.count({ where: { listingId: f.listing.id } })).toBe(1);
  });
});

it('withdraws public images immediately without imposing a purchased-content suspension', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx); catalogEnabledForTest();
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' });
    await withdrawListing(tx, f.author.id, f.listing.id, 1);
    await expect(catalogMedia(tx, f.listing.slug, f.cover.id)).rejects.toMatchObject({ status: 404 });
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'PENDING_REVIEW' } }), 'new draft');
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'DRAFT' } }), 'new draft revision');
    expect(await tx.publicationSafetyState.findUnique({ where: { versionId: f.version.id } })).toBeNull();
    expect(await tx.publicationQualification.findUnique({ where: { versionId: f.version.id } })).not.toBeNull();
  });
});

it('requires current administrator authority and fresh consent after a disabled listing is released', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'DISABLE', expectedRevision: 1, reason: 'Rights question' });
    const metadata = listingMetadataSchema.strip().parse(f.input);
    await expect(editListing(tx, f.author.id, f.listing.id, { ...metadata, expectedRevision: 1 })).rejects.toThrow('administrator');
    await expect(withdrawListing(tx, f.author.id, f.listing.id, 1)).rejects.toThrow('administrator');
    await tx.user.update({ where: { id: f.admin.id }, data: { role: 'USER' } });
    await expect(reviewListing(tx, f.admin.id, f.listing.id, { decision: 'RETURN_TO_DRAFT', expectedRevision: 1, reason: 'Resolved' })).rejects.toMatchObject({ status: 403 });
    await tx.user.update({ where: { id: f.admin.id }, data: { role: 'ADMIN' } });
    expect(await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'RETURN_TO_DRAFT', expectedRevision: 1, reason: 'Resolved with evidence' }))
      .toMatchObject({ status: 'DRAFT', revision: 2 });
    await expect(submitListing(tx, f.author.id, f.listing.id, f.consent)).rejects.toThrow('changed');
  });
});

it('audits legal suspension separately, fences stale changes, and restores only that hold', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx); catalogEnabledForTest();
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' });
    await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: true, reason: 'Legal investigation' });
    await tx.$executeRawUnsafe('SET CONSTRAINTS "PublicationSafetyState_audit" IMMEDIATE');
    await expect(catalogProduct(tx, f.listing.slug)).rejects.toMatchObject({ status: 404 });
    await expect(setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 0, suspended: false, reason: 'Stale' })).rejects.toThrow('changed');
    await tx.$executeRawUnsafe('SET CONSTRAINTS "PublicationSafetyState_audit" DEFERRED');
    await setPublicationSuspension(tx, f.admin.id, f.version.id, { expectedRevision: 1, suspended: false, reason: 'Evidence reviewed' });
    await tx.$executeRawUnsafe('SET CONSTRAINTS "PublicationSafetyState_audit" IMMEDIATE');
    expect((await catalogProduct(tx, f.listing.slug)).id).toBe(f.listing.id);
    expect(await tx.publicationSafetyEvent.count({ where: { versionId: f.version.id } })).toBe(2);
    await rejected(tx, () => tx.publicationSafetyEvent.create({ data: { versionId: f.version.id, revision: 3, suspended: true,
      operatorId: f.admin.id, reason: 'Future evidence cannot authorize a later hold' } }), 'current safety state');
  });
});

it('enforces immutable evidence, exact reviews, and active metadata protection at the database boundary', async () => {
  await rehearsal(async tx => {
    const f = await setup(tx);
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'ACTIVE' } }), 'pending review');
    await rejected(tx, () => tx.rightsPolicy.update({ where: { id: f.policy.id }, data: { text: 'Rewrite' } }), 'append-only');
    await rejected(tx, () => tx.publicationPublicMedia.delete({ where: { id: f.cover.id } }), 'append-only');
    await submitListing(tx, f.author.id, f.listing.id, f.consent);
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'ACTIVE' } }), 'exact administrator review');
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'REJECTED' } }), 'recorded review');
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { status: 'DISABLED' } }), 'recorded review');
    await reviewListing(tx, f.admin.id, f.listing.id, { decision: 'APPROVE', expectedRevision: 1, reason: 'Reviewed' });
    await rejected(tx, () => tx.marketplaceListing.update({ where: { id: f.listing.id }, data: { title: 'Sneaky change' } }), 'new draft revision');
    await rejected(tx, () => tx.marketplaceListing.delete({ where: { id: f.listing.id } }), 'retained');
    await rejected(tx, () => tx.listingReview.deleteMany({ where: { listingId: f.listing.id } }), 'append-only');
  });
});
