import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { lockAssetReferences } from '@/lib/assets/references';
import { SubmissionError } from '@/lib/editor/submission-store';
import { lockPublicationVersion, requirePublicationAdmin } from './publications';
import { retainPublicationBytes } from './retained-storage';

const inputSchema = z.object({ kind: z.enum(['COVER', 'PREVIEW']), evidenceReference: z.string().trim().min(1).max(2000) }).strict();
export const MAX_PUBLIC_MEDIA_UPLOAD_BYTES = 8 * 1024 * 1024;

export async function preparePublicMedia(tx: Prisma.TransactionClient, operatorId: string, versionId: string, raw: unknown) {
  const input = inputSchema.parse(raw);
  await lockAssetReferences(tx);
  const version = await lockPublicationVersion(tx, versionId);
  await requirePublicationAdmin(tx, operatorId);
  if (!await tx.publicationQualification.findUnique({ where: { versionId } })) throw new SubmissionError(409, 'Qualify this edition before preparing public images');
  return { input, versionId, sourceDigest: version.sourceDigest, operatorId };
}

/** Explicit administrator-selected image only. Decode/re-encode removes embedded
 * metadata; source assets and complete PDFs are never public media inputs. */
export async function retainPublicMedia(prepared: Awaited<ReturnType<typeof preparePublicMedia>>, bytes: Buffer) {
  if (!bytes.length || bytes.length > MAX_PUBLIC_MEDIA_UPLOAD_BYTES) throw new SubmissionError(400, 'Image upload exceeds the 8 MiB limit');
  const image = sharp(bytes, { limitInputPixels: 20_000_000, animated: false, failOn: 'warning' });
  const metadata = await image.metadata();
  if (!['png', 'jpeg', 'webp'].includes(metadata.format ?? '') || (metadata.pages ?? 1) !== 1) {
    throw new SubmissionError(400, 'Choose a single PNG, JPEG, or WebP image');
  }
  const output = await image.rotate().resize({ width: 1200, height: 1600, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 80 }).toBuffer({ resolveWithObject: true });
  if (output.data.length > 2 * 1024 * 1024) throw new SubmissionError(400, 'The public image is too large');
  const retained = await retainPublicationBytes(prepared.versionId, `media-${randomUUID()}`, output.data, 'image/webp');
  return { ...retained, width: output.info.width, height: output.info.height };
}
export async function publishPublicMedia(tx: Prisma.TransactionClient, prepared: Awaited<ReturnType<typeof preparePublicMedia>>,
  retained: Awaited<ReturnType<typeof retainPublicMedia>>) {
  await lockAssetReferences(tx);
  const version = await lockPublicationVersion(tx, prepared.versionId);
  await requirePublicationAdmin(tx, prepared.operatorId);
  if (version.sourceDigest !== prepared.sourceDigest) throw new SubmissionError(409, 'Publication identity changed');
  return tx.publicationPublicMedia.create({ data: { ...retained, ...prepared.input, versionId: version.id, createdById: prepared.operatorId } });
}
export async function createPublicMedia(operatorId: string, versionId: string, raw: unknown, bytes: Buffer) {
  const prepared = await prisma.$transaction(tx => preparePublicMedia(tx, operatorId, versionId, raw));
  const retained = await retainPublicMedia(prepared, bytes);
  return prisma.$transaction(tx => publishPublicMedia(tx, prepared, retained));
}
