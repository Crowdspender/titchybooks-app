import type { MarketplaceListing, Prisma } from '@prisma/client';
import { z } from 'zod';
import { lockAssetReferences } from '@/lib/assets/references';
import { SubmissionError } from '@/lib/editor/submission-store';
import { digest } from '@/lib/pricing/offer';
import { lockPublicationVersion, requirePublicationAdmin } from './publications';

const id = z.string().min(1).max(100);
const reason = z.string().trim().min(1).max(2000);
const slug = z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/).max(160);
const tag = z.string().trim().transform(value => value.normalize('NFKC').toLowerCase()).pipe(z.string().min(1).max(40));
export const listingMetadataSchema = z.object({
  versionId: id, title: z.string().trim().min(1).max(200), description: z.string().trim().max(5000),
  categoryId: id.nullable(), tags: z.array(tag).max(10).transform(values => [...new Set(values)].sort()),
  physicalEnabled: z.boolean(), digitalEnabled: z.boolean(), coverMediaId: id.nullable(), previewMediaId: id.nullable(),
}).strict();
const editSchema = listingMetadataSchema.extend({ expectedRevision: z.number().int().positive() }).strict();
const createSchema = listingMetadataSchema.extend({ slug }).strict();
const submitSchema = z.object({ expectedRevision: z.number().int().positive(), policyId: id,
  policyDigest: z.string().regex(/^[a-f0-9]{64}$/), accepted: z.literal(true) }).strict();
const reviewSchema = z.object({ expectedRevision: z.number().int().positive(), reason,
  decision: z.enum(['APPROVE', 'REJECT', 'DISABLE', 'RETURN_TO_DRAFT']) }).strict();

export function listingMetadata(listing: MarketplaceListing) {
  return { rootSubmissionId: listing.rootSubmissionId, authorId: listing.authorId, versionId: listing.versionId,
    slug: listing.slug, title: listing.title, description: listing.description, categoryId: listing.categoryId,
    tags: listing.tags, physicalEnabled: listing.physicalEnabled, digitalEnabled: listing.digitalEnabled,
    coverMediaId: listing.coverMediaId, previewMediaId: listing.previewMediaId };
}

/** Use this fence before publication/listing locks. Storage I/O must never be
 * performed while holding it. Authorization always uses current database rows. */
export async function lockListing(tx: Prisma.TransactionClient, listingId: string) {
  await lockAssetReferences(tx);
  await tx.$queryRaw`SELECT "id" FROM "MarketplaceListing" WHERE "id" = ${listingId} FOR UPDATE`;
  const listing = await tx.marketplaceListing.findUnique({ where: { id: listingId } });
  if (!listing) throw new SubmissionError(404, 'Listing not found');
  return listing;
}
function owned(listing: MarketplaceListing, authorId: string) {
  if (listing.authorId !== authorId) throw new SubmissionError(404, 'Listing not found');
}
function revisionMatches(listing: MarketplaceListing, expected: number) {
  if (listing.revision !== expected) throw new SubmissionError(409, 'The listing changed. Reload before continuing.');
}
async function validateMetadata(tx: Prisma.TransactionClient, rootId: string, authorId: string, input: z.infer<typeof listingMetadataSchema>) {
  const version = await lockPublicationVersion(tx, input.versionId);
  if (version.rootSubmissionId !== rootId || version.authorId !== authorId) throw new SubmissionError(409, 'Choose an edition of your own publication');
  if (input.categoryId && !await tx.category.findFirst({ where: { id: input.categoryId, enabled: true } })) {
    throw new SubmissionError(409, 'Choose an available category');
  }
  for (const [mediaId, kind] of [[input.coverMediaId, 'COVER'], [input.previewMediaId, 'PREVIEW']] as const) {
    if (mediaId && !await tx.publicationPublicMedia.findFirst({ where: { id: mediaId, versionId: version.id, kind } })) {
      throw new SubmissionError(409, 'Public media must belong to this exact edition');
    }
  }
}
async function requireReviewable(tx: Prisma.TransactionClient, listing: MarketplaceListing) {
  if (!listing.coverMediaId || !listing.categoryId || !listing.description.trim() || (!listing.physicalEnabled && !listing.digitalEnabled)) {
    throw new SubmissionError(409, 'A cover, category, description, and at least one format are required');
  }
  if (!await tx.publicationQualification.findUnique({ where: { versionId: listing.versionId } }) ||
      (await tx.publicationSafetyState.findUnique({ where: { versionId: listing.versionId } }))?.suspended) {
    throw new SubmissionError(409, 'This edition is not qualified for commercial review');
  }
  await validateMetadata(tx, listing.rootSubmissionId, listing.authorId, listing);
}

export async function createListing(tx: Prisma.TransactionClient, authorId: string, raw: unknown) {
  const input = createSchema.parse(raw);
  await lockAssetReferences(tx);
  const version = await lockPublicationVersion(tx, input.versionId);
  if (version.authorId !== authorId) throw new SubmissionError(404, 'Publication edition not found');
  await validateMetadata(tx, version.rootSubmissionId, authorId, input);
  if (await tx.marketplaceListing.findUnique({ where: { rootSubmissionId: version.rootSubmissionId } })) {
    throw new SubmissionError(409, 'This publication already has a listing');
  }
  return tx.marketplaceListing.create({ data: { ...input, rootSubmissionId: version.rootSubmissionId, authorId } });
}

export async function editListing(tx: Prisma.TransactionClient, authorId: string, listingId: string, raw: unknown) {
  const { expectedRevision, ...input } = editSchema.parse(raw);
  const listing = await lockListing(tx, listingId);
  owned(listing, authorId); revisionMatches(listing, expectedRevision);
  if (listing.status === 'DISABLED') throw new SubmissionError(409, 'An administrator must release this disabled listing');
  await validateMetadata(tx, listing.rootSubmissionId, authorId, input);
  return tx.marketplaceListing.update({ where: { id: listingId }, data: { ...input, status: 'DRAFT', revision: { increment: 1 } } });
}

export async function submitListing(tx: Prisma.TransactionClient, authorId: string, listingId: string, raw: unknown) {
  const input = submitSchema.parse(raw);
  const listing = await lockListing(tx, listingId);
  owned(listing, authorId); revisionMatches(listing, input.expectedRevision);
  if (listing.status !== 'DRAFT') throw new SubmissionError(409, 'Only a draft can request commercial review');
  await requireReviewable(tx, listing);
  const policy = await tx.rightsPolicy.findFirst({ orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
  if (!policy || policy.id !== input.policyId || policy.textDigest !== input.policyDigest) {
    throw new SubmissionError(409, 'Read and accept the current approved rights policy');
  }
  await tx.rightsAcceptance.create({ data: { listingId, versionId: listing.versionId, listingRevision: listing.revision,
    metadataDigest: digest(listingMetadata(listing)), policyId: policy.id, authorId } });
  return tx.marketplaceListing.update({ where: { id: listingId }, data: { status: 'PENDING_REVIEW' } });
}

/** Ordinary withdrawal affects visibility/new sales only, not purchased access. */
export async function withdrawListing(tx: Prisma.TransactionClient, authorId: string, listingId: string, expectedRevision: number) {
  const listing = await lockListing(tx, listingId);
  owned(listing, authorId); revisionMatches(listing, z.number().int().positive().parse(expectedRevision));
  if (listing.status === 'DISABLED') throw new SubmissionError(409, 'This listing remains administrator-disabled');
  return tx.marketplaceListing.update({ where: { id: listingId }, data: { status: 'WITHDRAWN' } });
}

export async function reviewListing(tx: Prisma.TransactionClient, operatorId: string, listingId: string, raw: unknown) {
  const input = reviewSchema.parse(raw);
  const listing = await lockListing(tx, listingId);
  await requirePublicationAdmin(tx, operatorId); revisionMatches(listing, input.expectedRevision);
  if (input.decision === 'APPROVE' || input.decision === 'REJECT') {
    if (listing.status !== 'PENDING_REVIEW') throw new SubmissionError(409, 'This listing is not pending review');
  } else if (input.decision === 'RETURN_TO_DRAFT' && listing.status !== 'DISABLED') {
    throw new SubmissionError(409, 'Only an administrator-disabled listing needs release');
  }
  if (input.decision === 'APPROVE') await requireReviewable(tx, listing);
  const acceptance = await tx.rightsAcceptance.findUnique({ where: { listingId_listingRevision: { listingId, listingRevision: listing.revision } } });
  const snapshot = listingMetadata(listing);
  if (input.decision === 'APPROVE' && (!acceptance || acceptance.metadataDigest !== digest(snapshot))) {
    throw new SubmissionError(409, 'Rights acceptance does not match this edition and metadata');
  }
  await tx.listingReview.create({ data: { listingId, versionId: listing.versionId, listingRevision: listing.revision,
    decision: input.decision, metadataSnapshot: snapshot, metadataDigest: digest(snapshot),
    rightsAcceptanceId: acceptance?.id, operatorId, reason: input.reason } });
  const status = { APPROVE: 'ACTIVE', REJECT: 'REJECTED', DISABLE: 'DISABLED', RETURN_TO_DRAFT: 'DRAFT' } as const;
  return tx.marketplaceListing.update({ where: { id: listingId }, data: { status: status[input.decision],
    ...(input.decision === 'RETURN_TO_DRAFT' ? { revision: { increment: 1 } } : {}) } });
}

export async function publishRightsPolicy(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const input = z.object({ version: z.string().trim().min(1).max(100), text: z.string().trim().min(1).max(30000), evidenceReference: reason }).strict().parse(raw);
  await lockAssetReferences(tx);
  await requirePublicationAdmin(tx, operatorId);
  return tx.rightsPolicy.create({ data: { ...input, textDigest: digest(input.text), approvedById: operatorId } });
}

export async function saveCategory(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const input = z.object({ slug: slug.max(100), name: z.string().trim().min(1).max(100), enabled: z.boolean() }).strict().parse(raw);
  await lockAssetReferences(tx);
  await requirePublicationAdmin(tx, operatorId);
  return tx.category.upsert({ where: { slug: input.slug }, create: input, update: input });
}

/** Legal/content suspension is separate from commercial withdrawal. Consumers
 * must check this state even for a previously sold or withdrawn edition. */
export async function setPublicationSuspension(tx: Prisma.TransactionClient, operatorId: string, versionId: string, raw: unknown) {
  const input = z.object({ expectedRevision: z.number().int().nonnegative(), suspended: z.boolean(), reason }).strict().parse(raw);
  await lockAssetReferences(tx);
  await lockPublicationVersion(tx, versionId);
  await requirePublicationAdmin(tx, operatorId);
  const current = await tx.publicationSafetyState.upsert({ where: { versionId }, create: { versionId }, update: {} });
  if (current.revision !== input.expectedRevision) throw new SubmissionError(409, 'Safety state changed. Reload before continuing.');
  const state = await tx.publicationSafetyState.update({ where: { versionId }, data: { suspended: input.suspended, revision: { increment: 1 } } });
  await tx.publicationSafetyEvent.create({ data: { versionId, revision: state.revision, suspended: state.suspended, operatorId, reason: input.reason } });
  return state;
}
