import { randomUUID } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { Prisma, PrismaClient } from '@prisma/client';
import { db, cleanupFixtures, createDraft, createUser } from '../fixtures/database';
import { createEmptySubmissionPageSeeds } from '@/lib/editor/validation';
import { registerPublicationVersion } from '@/lib/marketplace/publications';
import { duplicateAsDraft } from '@/lib/editor/submission-store';
import { preparePublicationQualification, publishPublicationQualification } from '@/lib/marketplace/publication-qualification';
import { removeAssetFromLibrary } from '@/lib/assets/references';

const qualification = { printProfile: 'synthetic-reviewed-a4-fold', evidenceReference: 'Synthetic geometry and print review' };
afterEach(cleanupFixtures);
async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_PUBLICATION_REGISTRY');
  try { await db.$transaction(async tx => { await work(tx); throw rollback; }, { timeout: 30000 }); }
  catch (error) { if (error !== rollback) throw error; }
}
async function book(tx: Prisma.TransactionClient) {
  const author = await tx.user.create({ data: { email: `sprint-${randomUUID()}@example.invalid`, name: 'Émilie', passwordHash: 'synthetic' } });
  const admin = await tx.user.create({ data: { email: `sprint-${randomUUID()}@example.invalid`, role: 'ADMIN', passwordHash: 'synthetic' } });
  const source = await tx.submission.create({ data: { userId: author.id, mode: 'EDITOR', status: 'APPROVED', title: 'Exact first edition',
    pdfS3Key: `synthetic/${randomUUID()}/print.pdf`, pages: { create: createEmptySubmissionPageSeeds().map(({ pageLabel, order, sceneJson }) => ({ pageLabel, order, sceneJson })) } } });
  return { author, admin, source };
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, message: string) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_publication_write');
  await expect(work()).rejects.toThrow(message);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_publication_write');
}
function retained(versionId: string) {
  return { artifacts: [{ kind: 'PRINT' as const, storageKey: `publications/${versionId}/print/${'a'.repeat(64)}`, storageVersionId: 'v1',
    sha256: 'a'.repeat(64), byteLength: 100, contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 }], sources: [] };
}

it('imports unknown legacy provenance idempotently without inventing a reading PDF, qualification, or release', async () => {
  await rehearsal(async tx => {
    const { source, author } = await book(tx);
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    expect(version).toMatchObject({ edition: 1, rootSubmissionId: source.id, authorId: author.id, authorNameSnapshot: 'Émilie',
      approvalKind: 'IMPORTED_UNKNOWN', approvedAt: null, approvedById: null, approvalEvidence: null,
      readingSourceKey: null, renderInput: null, renderJobId: null });
    expect(await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id })).toEqual(version);
    expect(await tx.publicationQualification.count({ where: { versionId: version.id } })).toBe(0);
    expect(await tx.publicationArtifact.count({ where: { versionId: version.id } })).toBe(0);
    expect(await tx.marketplaceControl.count()).toBe(0);
  });
});
it('binds manual approval to the current administrator and freezes original attribution', async () => {
  await rehearsal(async tx => {
    const { source, author, admin } = await book(tx);
    await expect(registerPublicationVersion(tx, source.id, { kind: 'MANUAL', operatorId: author.id })).rejects.toMatchObject({ status: 403 });
    const version = await registerPublicationVersion(tx, source.id, { kind: 'MANUAL', operatorId: admin.id });
    expect(version).toMatchObject({ approvedById: admin.id, approvedAt: expect.any(Date), approvalKind: 'MANUAL' });
    await tx.user.update({ where: { id: author.id }, data: { name: 'Changed profile' } });
    expect((await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id })).authorNameSnapshot).toBe('Émilie');
    await tx.user.update({ where: { id: admin.id }, data: { role: 'USER' } });
    await expect(registerPublicationVersion(tx, source.id, { kind: 'MANUAL', operatorId: admin.id })).rejects.toMatchObject({ status: 403 });
  });
});
it('binds AI evidence to the validated job rather than caller-supplied evidence', async () => {
  await rehearsal(async tx => {
    const { source, author } = await book(tx);
    const job = await tx.aiBookJob.create({ data: { userId: author.id, submissionId: source.id, concept: 'Synthetic reviewed concept' } });
    const version = await registerPublicationVersion(tx, source.id, {
      kind: 'AI', jobId: job.id, evidence: { jobId: 'forged-job', review: 'synthetic' },
    });
    expect(version.approvalEvidence).toEqual({ jobId: job.id, review: 'synthetic' });
  });
});
it('separates ordinary copies from explicit author-owned revised editions', async () => {
  await rehearsal(async tx => {
    const { source, author } = await book(tx);
    const actor = { id: author.id, role: 'USER' };
    await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    const ordinary = await duplicateAsDraft(source.id, actor, { tx });
    expect((await tx.submission.findUniqueOrThrow({ where: { id: ordinary } })).rootSubmissionId).toBeNull();
    const revised = await duplicateAsDraft(source.id, actor, { tx, revisedEdition: true });
    expect(await tx.submission.findUniqueOrThrow({ where: { id: revised } })).toMatchObject({ rootSubmissionId: source.id,
      status: 'DRAFT', pdfS3Key: null, readingPdfS3Key: null, artifactManifest: null });
    await expect(registerPublicationVersion(tx, revised, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id })).rejects.toThrow('approved');
    await tx.submission.update({ where: { id: revised }, data: { status: 'APPROVED', pdfS3Key: 'synthetic/revised.pdf', revision: 1 } });
    expect(await registerPublicationVersion(tx, revised, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id }))
      .toMatchObject({ rootSubmissionId: source.id, sourceSubmissionId: revised, edition: 2, sourceRevision: 1 });
  });
});
it('rejects foreign roots and cannot reassociate a draft after creation', async () => {
  await rehearsal(async tx => {
    const { source, admin } = await book(tx);
    await rejected(tx, () => tx.submission.create({ data: { userId: admin.id, rootSubmissionId: source.id, status: 'DRAFT' } }), 'same author');
    await rejected(tx, () => tx.submission.update({ where: { id: source.id }, data: { rootSubmissionId: source.id } }), 'immutable');
    await expect(duplicateAsDraft(source.id, { id: admin.id, role: 'ADMIN' }, { tx, revisedEdition: true })).rejects.toThrow('own registered');
  });
});
it('freezes every registered field and prevents deleting its source or rewriting the same revision', async () => {
  await rehearsal(async tx => {
    const { source, author } = await book(tx);
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    await rejected(tx, () => tx.publicationVersion.update({ where: { id: version.id }, data: { titleSnapshot: 'rewrite' } }), 'immutable');
    await rejected(tx, () => tx.submission.update({ where: { id: source.id }, data: { isTemplate: true } }), 'immutable');
    await rejected(tx, () => tx.submission.delete({ where: { id: source.id } }), 'Foreign key');
    await tx.submission.update({ where: { id: source.id }, data: { pdfS3Key: 'changed.pdf' } });
    await expect(registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id })).rejects.toThrow('references changed');
    expect((await tx.publicationVersion.findUniqueOrThrow({ where: { id: version.id } })).printSourceKey).toBe(source.pdfS3Key);
  });
});
it('serializes duplicate registration into one edition', async () => {
  const author = await createUser(); const draft = await createDraft(author.id);
  await db.submission.update({ where: { id: draft.id }, data: { status: 'APPROVED', pdfS3Key: 'synthetic/concurrent.pdf' } });
  const results = await Promise.all([1, 2, 3].map(() => db.$transaction(tx => registerPublicationVersion(tx, draft.id,
    { kind: 'IMPORTED_UNKNOWN', requesterId: author.id }), { timeout: 20000 })));
  expect(new Set(results.map(row => row.id)).size).toBe(1);
  expect(await db.publicationVersion.count({ where: { authorId: author.id } })).toBe(1);
});
it('seals exact retained descriptors with qualification and preserves them on retries', async () => {
  await rehearsal(async tx => {
    const { source, author, admin } = await book(tx);
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    const prepared = await preparePublicationQualification(tx, admin.id, version.id, qualification);
    const result = await publishPublicationQualification(tx, prepared, retained(version.id));
    expect(result).toMatchObject({ qualifiedById: admin.id, sourceDigest: version.sourceDigest, renderer: null });
    expect(await publishPublicationQualification(tx, prepared, retained(version.id))).toEqual(result);
    const changed = retained(version.id);
    changed.artifacts[0].storageVersionId = 'replacement-version';
    await expect(publishPublicationQualification(tx, prepared, changed)).rejects.toThrow('verified');
    await expect(preparePublicationQualification(tx, admin.id, version.id, { ...qualification, evidenceReference: 'Changed' }))
      .rejects.toThrow('cannot be rewritten');
    await tx.submission.update({ where: { id: source.id }, data: { pdfS3Key: 'mutable-source-replaced.pdf' } });
    const replay = await preparePublicationQualification(tx, admin.id, version.id, qualification);
    expect(replay.existingFiles?.artifacts).toEqual(retained(version.id).artifacts);
    expect(await publishPublicationQualification(tx, replay, replay.existingFiles!)).toEqual(result);
    await rejected(tx, () => tx.publicationArtifact.updateMany({ where: { versionId: version.id }, data: { storageKey: 'new.pdf' } }), 'immutable');
    await rejected(tx, () => tx.publicationArtifact.deleteMany({ where: { versionId: version.id } }), 'sealed');
    await rejected(tx, () => tx.publicationQualification.delete({ where: { versionId: version.id } }), 'append-only');
    await rejected(tx, () => tx.publicationVersion.delete({ where: { id: version.id } }), 'Foreign key');
  });
});
it('rejects descriptor deletion from a Repeatable Read snapshot older than the seal', async () => {
  const { source, author, admin } = await book(db);
  const version = await db.$transaction(tx => registerPublicationVersion(tx, source.id,
    { kind: 'IMPORTED_UNKNOWN', requesterId: author.id }));
  const files = retained(version.id);
  await db.publicationArtifact.create({ data: { ...files.artifacts[0], versionId: version.id } });
  const stale = new PrismaClient({ datasources: { db: { url: process.env.TEST_DATABASE_URL! } } });
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  let release!: () => void;
  const sealed = new Promise<void>(resolve => { release = resolve; });
  try {
    const deletion = stale.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1`;
      markStarted();
      await sealed;
      await expect(tx.publicationArtifact.deleteMany({ where: { versionId: version.id } }))
        .rejects.toThrow(/could not serialize|concurrent update|write conflict/i);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 20000 });
    await started;
    await db.publicationQualification.create({ data: {
      versionId: version.id,
      sourceDigest: version.sourceDigest,
      printProfile: qualification.printProfile,
      qualifiedById: admin.id,
      evidenceReference: qualification.evidenceReference,
    } });
    release();
    await deletion;
    expect(await db.publicationArtifact.count({ where: { versionId: version.id } })).toBe(1);
    expect(await db.publicationQualification.count({ where: { versionId: version.id } })).toBe(1);
  } finally {
    release();
    await stale.$disconnect();
  }
});
it('rechecks current roles and source references after storage I/O', async () => {
  await rehearsal(async tx => {
    const { source, author, admin } = await book(tx);
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    const prepared = await preparePublicationQualification(tx, admin.id, version.id, qualification);
    await tx.user.update({ where: { id: admin.id }, data: { role: 'USER' } });
    await expect(publishPublicationQualification(tx, prepared, retained(version.id))).rejects.toMatchObject({ status: 403 });
    await tx.user.update({ where: { id: admin.id }, data: { role: 'ADMIN' } });
    await tx.submission.update({ where: { id: source.id }, data: { revision: 2 } });
    await expect(publishPublicationQualification(tx, prepared, retained(version.id))).rejects.toThrow('verified');
    expect(await tx.publicationArtifact.count({ where: { versionId: version.id } })).toBe(0);
  });
});
it('does not qualify an incomplete PDF set at the database boundary', async () => {
  await rehearsal(async tx => {
    const { source, author, admin } = await book(tx);
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    await rejected(tx, () => tx.publicationQualification.create({ data: { ...qualification, versionId: version.id,
      sourceDigest: version.sourceDigest, qualifiedById: admin.id } }), 'complete exact retained');
  });
});
it('retains frozen asset identities and refuses qualification after a mutable asset replacement', async () => {
  await rehearsal(async tx => {
    const { source, author, admin } = await book(tx);
    const asset = await tx.asset.create({ data: { userId: author.id, s3Key: `synthetic/${randomUUID()}.png`, mimeType: 'image/png', originalFilename: 'art.png', fileSize: 10 } });
    const renderId = randomUUID();
    const descriptor = { bytes: 100, sha256: 'a'.repeat(64), contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 };
    const manifest = { schemaVersion: 1, submissionId: source.id, submissionRevision: source.revision, renderJobId: renderId,
      printProfile: qualification.printProfile, templateId: null, templateVersion: null, title: source.title, createdAt: new Date().toISOString(),
      print: { ...descriptor, s3Key: source.pdfS3Key! }, reading: { ...descriptor, s3Key: `${source.pdfS3Key}.reading` } };
    await tx.submission.update({ where: { id: source.id }, data: { readingPdfS3Key: manifest.reading.s3Key, artifactManifest: manifest } });
    await tx.renderJob.create({ data: { id: renderId, submissionId: source.id, status: 'COMPLETED', pdfS3Key: source.pdfS3Key,
      readingPdfS3Key: manifest.reading.s3Key, artifactManifest: manifest,
      inputSnapshot: { version: 1, submissionId: source.id, userId: author.id, mode: 'EDITOR', renderer: 'vector', images: [],
        pages: createEmptySubmissionPageSeeds().map(({ pageLabel, scene }) => ({ pageLabel, scene })),
        assets: [{ id: asset.id, s3Key: asset.s3Key, mimeType: asset.mimeType, width: null, height: null }] } } });
    await tx.asset.update({ where: { id: asset.id }, data: { s3Key: 'synthetic/replaced.png' } });
    const version = await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    expect(version.renderJobId).toBe(renderId);
    expect(version.sourceSnapshot).toMatchObject({ sourcesComplete: false, sources: [{ sourceKey: asset.s3Key, assetId: asset.id, contentType: asset.mimeType }] });
    await expect(preparePublicationQualification(tx, admin.id, version.id, qualification)).rejects.toThrow();
    expect(await tx.publicationQualification.count({ where: { versionId: version.id } })).toBe(0);
  });
});
it('retains source asset references after mutable scenes no longer mention them', async () => {
  await rehearsal(async tx => {
    const { source, author } = await book(tx);
    const asset = await tx.asset.create({ data: { userId: author.id, s3Key: `synthetic/${randomUUID()}.png`, mimeType: 'image/png', originalFilename: 'art.png', fileSize: 10 } });
    const page = await tx.submissionPage.findFirstOrThrow({ where: { submissionId: source.id } });
    await tx.submissionPage.update({ where: { id: page.id }, data: { sceneJson: JSON.stringify({ assetId: asset.id }) } });
    await registerPublicationVersion(tx, source.id, { kind: 'IMPORTED_UNKNOWN', requesterId: author.id });
    await tx.submissionPage.update({ where: { id: page.id }, data: { sceneJson: page.sceneJson } });
    await expect(removeAssetFromLibrary(tx, asset.id, author.id)).rejects.toThrow('retained generation');
    expect((await tx.asset.findUniqueOrThrow({ where: { id: asset.id } })).deletedAt).toBeNull();
  });
});
