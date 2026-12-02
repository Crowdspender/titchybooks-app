import { Prisma, type PublicationVersion } from '@prisma/client';
import { z } from 'zod';
import { lockSubmission, SubmissionError } from '@/lib/editor/submission-store';
import { parseArtifactManifest, manifestCoversSubmission } from '@/lib/pdf/artifacts';
import { digest } from '@/lib/pricing/offer';
import { retainedRenderSnapshotSchema } from '@/lib/pdf/snapshot';
import { MarketplaceAdminRequired } from './control';

export type ApprovalProvenance =
  | { kind: 'MANUAL'; operatorId: string }
  | { kind: 'AI'; jobId: string; evidence: Prisma.InputJsonObject }
  | { kind: 'IMPORTED_UNKNOWN'; requesterId: string };

export const publicationSourcesSchema = z.object({
  sourcesComplete: z.literal(true),
  sources: z.array(z.object({ sourceKey: z.string().min(1), assetId: z.string().nullable(), contentType: z.string().min(1) })),
});

export async function requirePublicationAdmin(tx: Prisma.TransactionClient, operatorId: string) {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${operatorId} FOR SHARE`;
  const operator = await tx.user.findUnique({ where: { id: operatorId }, select: { role: true } });
  if (operator?.role !== 'ADMIN') throw new MarketplaceAdminRequired();
}

function assetIdsIn(value: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach(item => assetIdsIn(item, found));
  else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      if (key === 'assetId' && typeof item === 'string') found.add(item);
      else assetIdsIn(item, found);
    }
  }
  return found;
}

/** Called inside the existing approval fence, after technical approval. No S3,
 * listing, rights, price, buyer, or Vault changes occur at registration. */
export async function registerPublicationVersion(tx: Prisma.TransactionClient, submissionId: string, approval: ApprovalProvenance) {
  const submission = await lockSubmission(tx, submissionId);
  if (submission.isTemplate || submission.status !== 'APPROVED' || !submission.pdfS3Key) {
    throw new SubmissionError(409, 'Only an approved, rendered book can register an edition');
  }
  if (approval.kind === 'MANUAL') await requirePublicationAdmin(tx, approval.operatorId);
  if (approval.kind === 'IMPORTED_UNKNOWN' && approval.requesterId !== submission.userId) {
    await requirePublicationAdmin(tx, approval.requesterId);
  }
  if (approval.kind === 'AI') {
    const job = await tx.aiBookJob.findUnique({ where: { id: approval.jobId }, select: { submissionId: true, userId: true } });
    if (job?.submissionId !== submissionId || job.userId !== submission.userId) throw new SubmissionError(409, 'AI approval provenance does not match this book');
  }
  const existing = await tx.publicationVersion.findUnique({
    where: { sourceSubmissionId_sourceRevision: { sourceSubmissionId: submissionId, sourceRevision: submission.revision } },
  });
  if (existing) {
    if (existing.printSourceKey !== submission.pdfS3Key || existing.readingSourceKey !== submission.readingPdfS3Key ||
        existing.titleSnapshot !== submission.title || digest(existing.sourceManifest) !== digest(submission.artifactManifest)) {
      throw new SubmissionError(409, 'Registered edition references changed. Create a revised edition.');
    }
    return existing;
  }
  const root = submission.rootSubmissionId ? await lockSubmission(tx, submission.rootSubmissionId) : submission;
  if (root.userId !== submission.userId || root.isTemplate || root.rootSubmissionId) throw new SubmissionError(409, 'Invalid publication root');
  const author = await tx.user.findUniqueOrThrow({ where: { id: submission.userId }, select: { name: true } });
  const manifest = parseArtifactManifest(submission.artifactManifest);
  const render = manifest && manifestCoversSubmission(manifest, submission)
    ? await tx.renderJob.findUnique({ where: { id: manifest.renderJobId } }) : null;
  const matchingRender = render?.status === 'COMPLETED' && render.submissionId === submissionId &&
    render.pdfS3Key === submission.pdfS3Key && render.readingPdfS3Key === submission.readingPdfS3Key &&
    digest(render.artifactManifest) === digest(submission.artifactManifest) ? render : null;
  const pages = await tx.submissionPage.findMany({ where: { submissionId }, orderBy: { order: 'asc' },
    select: { pageLabel: true, order: true, sceneJson: true } });
  const images = await tx.submissionImage.findMany({ where: { submissionId }, orderBy: { order: 'asc' },
    select: { pageLabel: true, order: true, s3Key: true, mimeType: true } });
  let sourcesComplete = true;
  const ids = assetIdsIn(matchingRender?.inputSnapshot ?? submission.pinnedTemplate);
  for (const page of pages) {
    try { assetIdsIn(JSON.parse(page.sceneJson), ids); } catch { sourcesComplete = false; }
  }
  // Frozen render assets include template-derived artwork absent from user scenes.
  const parsedFrozen = matchingRender ? retainedRenderSnapshotSchema.safeParse(matchingRender.inputSnapshot) : null;
  const frozen = parsedFrozen?.success ? parsedFrozen.data : null;
  if (matchingRender && !frozen) sourcesComplete = false;
  for (const asset of frozen?.assets ?? []) ids.add(asset.id);
  const assets = await tx.asset.findMany({ where: { id: { in: [...ids] } }, select: { id: true, s3Key: true, mimeType: true } });
  if (assets.length !== ids.size) sourcesComplete = false;
  const sources = new Map<string, { sourceKey: string; assetId: string | null; contentType: string }>();
  for (const image of images) sources.set(image.s3Key, { sourceKey: image.s3Key, assetId: null, contentType: image.mimeType });
  for (const asset of assets) {
    const original = frozen?.assets.find(value => value.id === asset.id);
    if (original && (original.s3Key !== asset.s3Key || original.mimeType !== asset.mimeType)) sourcesComplete = false;
    const identity = original ?? asset;
    sources.set(identity.s3Key, { sourceKey: identity.s3Key, assetId: asset.id, contentType: identity.mimeType });
  }
  for (const image of frozen?.images ?? []) {
    if (!sources.has(image.s3Key)) sourcesComplete = false;
  }
  const sourceSnapshot = { version: 1, pages, images, pinnedTemplate: submission.pinnedTemplate,
    sourcesComplete, sources: [...sources.values()].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey, 'en')) };
  const input = {
    rootSubmissionId: root.id, sourceSubmissionId: submissionId, sourceRevision: submission.revision,
    authorId: submission.userId, titleSnapshot: submission.title,
    printSourceKey: submission.pdfS3Key, readingSourceKey: submission.readingPdfS3Key,
    sourceManifest: submission.artifactManifest, renderJobId: matchingRender?.id ?? null,
    renderInput: matchingRender?.inputSnapshot ?? null, sourceSnapshot,
  };
  const last = await tx.publicationVersion.aggregate({ where: { rootSubmissionId: root.id }, _max: { edition: true } });
  return tx.publicationVersion.create({ data: {
    ...input, edition: (last._max.edition ?? 0) + 1, authorNameSnapshot: author.name,
    sourceSnapshot: sourceSnapshot as Prisma.InputJsonObject,
    sourceManifest: input.sourceManifest ?? Prisma.DbNull, renderInput: input.renderInput ?? Prisma.DbNull,
    sourceDigest: digest(input), approvalKind: approval.kind,
    approvedAt: approval.kind === 'IMPORTED_UNKNOWN' ? null : new Date(),
    approvedById: approval.kind === 'MANUAL' ? approval.operatorId : null,
    approvalEvidence: approval.kind === 'AI' ? { ...approval.evidence, jobId: approval.jobId } : Prisma.DbNull,
  } });
}

/** Public/purchaser DTOs must be built separately; this internal record contains
 * source keys and private render input and must never be serialized publicly. */
export async function lockPublicationVersion(tx: Prisma.TransactionClient, id: string): Promise<PublicationVersion> {
  await tx.$queryRaw`SELECT "id" FROM "PublicationVersion" WHERE "id" = ${id} FOR UPDATE`;
  const publication = await tx.publicationVersion.findUnique({ where: { id } });
  if (!publication) throw new SubmissionError(404, 'Publication edition not found');
  return publication;
}
