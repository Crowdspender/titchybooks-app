import type { Prisma, PublicationVersion } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { lockAssetReferences } from '@/lib/assets/references';
import { lockSubmission, SubmissionError } from '@/lib/editor/submission-store';
import { parseArtifactManifest, manifestCoversSubmission } from '@/lib/pdf/artifacts';
import { parseRenderSnapshot } from '@/lib/pdf/snapshot';
import { digest } from '@/lib/pricing/offer';
import { lockPublicationVersion, publicationSourcesSchema, requirePublicationAdmin } from './publications';
import { MAX_PUBLICATION_SOURCE_BYTES, PublicationStorageError, qualifyPublicationPdf,
  readPublicationObject, retainPublicationBytes, verifyRetainedPublicationObject } from './retained-storage';

const requestSchema = z.object({ printProfile: z.string().trim().min(1).max(200),
  evidenceReference: z.string().trim().min(1).max(2000) }).strict();

type QualificationRequest = z.infer<typeof requestSchema>;
async function requireUnchangedSource(tx: Prisma.TransactionClient, version: PublicationVersion) {
  const source = await lockSubmission(tx, version.sourceSubmissionId);
  if (source.status !== 'APPROVED' || source.revision !== version.sourceRevision || source.userId !== version.authorId ||
      source.pdfS3Key !== version.printSourceKey || source.readingPdfS3Key !== version.readingSourceKey ||
      digest(source.artifactManifest) !== digest(version.sourceManifest)) throw new PublicationStorageError();
}

export async function preparePublicationQualification(tx: Prisma.TransactionClient, operatorId: string, versionId: string, raw: QualificationRequest) {
  const request = requestSchema.parse(raw);
  await lockAssetReferences(tx);
  const initial = await tx.publicationVersion.findUnique({ where: { id: versionId } });
  if (!initial) throw new SubmissionError(404, 'Publication edition not found');
  const sealed = await tx.publicationQualification.findUnique({ where: { versionId } });
  if (!sealed) await requireUnchangedSource(tx, initial);
  const version = await lockPublicationVersion(tx, versionId);
  await requirePublicationAdmin(tx, operatorId);
  if (sealed && (sealed.printProfile !== request.printProfile || sealed.evidenceReference !== request.evidenceReference)) {
    throw new SubmissionError(409, 'An existing qualification cannot be rewritten');
  }
  const existingFiles = sealed ? await retainedDescriptors(tx, versionId) : null;
  const sources = publicationSourcesSchema.parse(version.sourceSnapshot).sources;
  const manifest = parseArtifactManifest(version.sourceManifest);
  let renderer: 'raster' | 'vector' | null = null;
  if (version.sourceManifest !== null) {
    if (!manifest || !manifestCoversSubmission(manifest, { id: version.sourceSubmissionId, revision: version.sourceRevision,
      pdfS3Key: version.printSourceKey, readingPdfS3Key: version.readingSourceKey }) || request.printProfile !== manifest.printProfile) {
      throw new PublicationStorageError();
    }
    const snapshot = parseRenderSnapshot(version.renderInput);
    if (snapshot.submissionId !== version.sourceSubmissionId || snapshot.userId !== version.authorId ||
        (snapshot.version === 2 && (snapshot.submissionRevision !== version.sourceRevision || snapshot.printProfile !== request.printProfile))) {
      throw new PublicationStorageError();
    }
    renderer = snapshot.renderer;
  }
  return { version, operatorId, request, sources, manifest, renderer, existingFiles };
}
export type PreparedPublicationQualification = Awaited<ReturnType<typeof preparePublicationQualification>>;

/** All object I/O happens outside the database transaction. Any partial write
 * remains private and unreferenced; a retry verifies the same retained keys. */
export async function retainPreparedPublication(prepared: PreparedPublicationQualification) {
  const { version, renderer, manifest } = prepared;
  if (prepared.existingFiles) {
    for (const object of [...prepared.existingFiles.artifacts, ...prepared.existingFiles.sources]) {
      await verifyRetainedPublicationObject(object);
    }
    return prepared.existingFiles;
  }
  const artifacts = [{ kind: 'PRINT' as const, ...await qualifyPublicationPdf({ versionId: version.id,
    kind: 'print', sourceKey: version.printSourceKey, descriptor: manifest?.print ?? null, renderer }) }];
  const reading = version.readingSourceKey ? { kind: 'READING' as const, ...await qualifyPublicationPdf({ versionId: version.id,
    kind: 'reading', sourceKey: version.readingSourceKey, descriptor: manifest?.reading ?? null, renderer }) } : null;
  const sources = [];
  for (const source of prepared.sources) {
    const { bytes, contentType } = await readPublicationObject(source.sourceKey, MAX_PUBLICATION_SOURCE_BYTES);
    if (contentType !== source.contentType) throw new PublicationStorageError();
    const retained = await retainPublicationBytes(version.id, `source-${digest(source.sourceKey).slice(0, 40)}`, bytes, source.contentType);
    sources.push({ ...retained, sourceKey: source.sourceKey, assetId: source.assetId });
  }
  return { artifacts: reading ? [...artifacts, reading] : artifacts, sources };
}

export async function publishPublicationQualification(tx: Prisma.TransactionClient, prepared: PreparedPublicationQualification,
  retained: Awaited<ReturnType<typeof retainPreparedPublication>>) {
  await lockAssetReferences(tx);
  if (!prepared.existingFiles) await requireUnchangedSource(tx, prepared.version);
  const version = await lockPublicationVersion(tx, prepared.version.id);
  await requirePublicationAdmin(tx, prepared.operatorId);
  if (version.sourceDigest !== prepared.version.sourceDigest) throw new PublicationStorageError();
  const existing = await tx.publicationQualification.findUnique({ where: { versionId: version.id } });
  if (existing) {
    if (existing.printProfile !== prepared.request.printProfile || existing.evidenceReference !== prepared.request.evidenceReference ||
        digest(canonicalFiles(await retainedDescriptors(tx, version.id))) !== digest(canonicalFiles(retained))) {
      throw new PublicationStorageError();
    }
    return existing;
  }
  for (const artifact of retained.artifacts) await tx.publicationArtifact.create({ data: { ...artifact, versionId: version.id } });
  for (const source of retained.sources) await tx.publicationSourceReference.create({ data: { ...source, versionId: version.id } });
  return tx.publicationQualification.create({ data: { versionId: version.id, sourceDigest: version.sourceDigest,
    printProfile: prepared.request.printProfile, renderer: prepared.renderer, qualifiedById: prepared.operatorId,
    evidenceReference: prepared.request.evidenceReference } });
}

async function retainedDescriptors(tx: Prisma.TransactionClient, versionId: string) {
  const artifacts = await tx.publicationArtifact.findMany({ where: { versionId }, select: {
    kind: true, storageKey: true, storageVersionId: true, sha256: true, byteLength: true,
    contentType: true, pageCount: true, widthPt: true, heightPt: true,
  } });
  const sources = await tx.publicationSourceReference.findMany({ where: { versionId }, select: {
    sourceKey: true, assetId: true, storageKey: true, storageVersionId: true, sha256: true, byteLength: true, contentType: true,
  } });
  return { artifacts, sources };
}
function canonicalFiles(files: Awaited<ReturnType<typeof retainedDescriptors>>) {
  return { artifacts: [...files.artifacts].sort((a, b) => a.kind.localeCompare(b.kind)),
    sources: [...files.sources].sort((a, b) => a.sourceKey.localeCompare(b.sourceKey)) };
}

export async function qualifyPublication(operatorId: string, versionId: string, request: QualificationRequest) {
  const prepared = await prisma.$transaction(tx => preparePublicationQualification(tx, operatorId, versionId, request), { timeout: 20000 });
  const retained = await retainPreparedPublication(prepared);
  return prisma.$transaction(tx => publishPublicationQualification(tx, prepared, retained), { timeout: 20000 });
}
