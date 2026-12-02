import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { Readable } from 'node:stream';
import { createHash } from 'node:crypto';

export const s3Client = new S3Client({
  region: process.env.AWS_REGION!,
  credentials: {
    accessKeyId: process.env.AWS_ACCESS_KEY_ID!,
    secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY!,
  },
  // The SDK ships with both timeouts disabled: a stalled storage socket would
  // otherwise hang a streaming download forever. socketTimeout is inactivity-
  // based, so large PDFs that keep delivering bytes are never cut off.
  requestHandler: new NodeHttpHandler({ connectionTimeout: 5_000, socketTimeout: 30_000 }),
});

const BUCKET = process.env.S3_BUCKET_NAME!;

export async function getPresignedUploadUrl(
  s3Key: string,
  contentType: string
): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: BUCKET,
    Key: s3Key,
    ContentType: contentType,
  });
  return getSignedUrl(s3Client, command, { expiresIn: 600 });
}

export async function getPresignedDownloadUrl(
  s3Key: string,
  options: { filename?: string; expiresIn?: number } = {}
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: s3Key,
    // A download the customer can recognise in their downloads folder. Quotes
    // and control characters are stripped: they would break the header.
    ...(options.filename
      ? {
          ResponseContentDisposition: `attachment; filename="${options.filename.replace(/["\\\r\n]/g, "")}"`,
        }
      : {}),
  });
  return getSignedUrl(s3Client, command, { expiresIn: options.expiresIn ?? 3600 });
}

export interface S3ReadIdentity { versionId?: string; ifMatch?: string }

function readIdentity(identity: S3ReadIdentity) {
  return { ...(identity.versionId ? { VersionId: identity.versionId } : {}),
    ...(identity.ifMatch ? { IfMatch: identity.ifMatch } : {}) };
}

/** Open the object without buffering the PDF in application memory. */
export async function openS3Object(s3Key: string, signal?: AbortSignal, identity: S3ReadIdentity = {}): Promise<{
  body: Readable; size: number | undefined; contentType: string | undefined; versionId?: string; etag?: string;
}> {
  const response = await s3Client.send(new GetObjectCommand({ Bucket: BUCKET, Key: s3Key, ...readIdentity(identity) }), { abortSignal: signal });
  const body = response.Body as Readable | undefined;
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') throw new Error('S3 object body is unavailable');
  if (identity.versionId && response.VersionId !== identity.versionId) {
    body.destroy();
    throw new Error('S3 object version did not match the retained identity');
  }
  return { body, size: response.ContentLength, contentType: response.ContentType,
    ...(response.VersionId ? { versionId: response.VersionId } : {}), ...(response.ETag ? { etag: response.ETag } : {}) };
}

export class S3ObjectSizeError extends Error {}

/** Conditional creation never overwrites existing approved bytes. A conflict is
 * returned to the caller, which must verify the existing object's exact bytes.
 * This does not replace production retention, versioning, or IAM policy. */
export async function putS3ObjectOnce(s3Key: string, body: Buffer, contentType: string): Promise<{ versionId: string | null }> {
  const result = await s3Client.send(new PutObjectCommand({
    Bucket: BUCKET, Key: s3Key, Body: body, ContentType: contentType,
    IfNoneMatch: '*', ChecksumSHA256: createHash('sha256').update(body).digest('base64'),
    CacheControl: 'private, no-store',
  }));
  return { versionId: result.VersionId && result.VersionId !== 'null' ? result.VersionId : null };
}

export async function downloadFromS3(s3Key: string, options: S3ReadIdentity & { maxBytes?: number } = {}): Promise<Buffer> {
  const command = new GetObjectCommand({
    Bucket: BUCKET,
    Key: s3Key,
    ...readIdentity(options),
  });
  const response = await s3Client.send(command);
  const stream = response.Body as NodeJS.ReadableStream & { destroy?: () => void };
  if (!stream) throw new Error('S3 object body is unavailable');
  if (options.versionId && response.VersionId !== options.versionId) {
    stream.destroy?.();
    throw new Error('S3 object version did not match the retained identity');
  }
  const limit = options.maxBytes ?? Infinity;
  if ((response.ContentLength ?? 0) > limit) {
    stream.destroy?.();
    throw new S3ObjectSizeError('S3 object exceeds the bounded read limit');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.from(chunk);
      size += bytes.length;
      if (size > limit) throw new S3ObjectSizeError('S3 object exceeds the bounded read limit');
      chunks.push(bytes);
    }
    if (options.maxBytes !== undefined && response.ContentLength !== undefined && size !== response.ContentLength) {
      throw new Error('S3 object transfer was incomplete or had an inconsistent length');
    }
    return Buffer.concat(chunks);
  } catch (error) {
    stream.destroy?.();
    throw error;
  }
}

export async function uploadToS3(
  s3Key: string,
  body: Buffer,
  contentType: string
): Promise<void> {
  const command = new PutObjectCommand({
    Bucket: BUCKET,
    Key: s3Key,
    Body: body,
    ContentType: contentType,
  });
  await s3Client.send(command);
}

/**
 * Object key for a source image uploaded before its Submission exists.
 *
 * `objectId` makes every presigned object distinct: without it, uploading the
 * same page twice (a new session, a retry, a re-render) would overwrite bytes
 * that an existing book still references.
 */
export function buildUploadKey(
  userId: string,
  submissionId: string,
  pageLabel: string,
  ext: string,
  objectId: string
): string {
  return `uploads/${userId}/${submissionId}/${pageLabel}-${objectId}.${ext}`;
}

export function buildAssetUploadKey(
  userId: string,
  assetId: string,
  ext: string
): string {
  return `assets/${userId}/${assetId}.${ext}`;
}

export function buildAiCoverKey(userId: string, jobId: string, slot: "front" | "back"): string {
  return `ai-covers/${userId}/${jobId}/${slot}.png`;
}

export function buildRenderAttemptPrefix(userId: string, submissionId: string, jobId: string, attempt: number, token: string): string {
  return `renders/${userId}/${submissionId}/${jobId}/${attempt}-${token}`;
}

export function buildPdfKey(
  userId: string,
  submissionId: string
): string {
  return `pdfs/${userId}/${submissionId}/titchybook.pdf`;
}

export function buildPagePreviewKey(
  userId: string,
  submissionId: string,
  pageLabel: string
): string {
  return `previews/${userId}/${submissionId}/${pageLabel}.png`;
}

export async function deleteS3Object(s3Key: string): Promise<void> {
  const command = new DeleteObjectCommand({
    Bucket: BUCKET,
    Key: s3Key,
  });
  await s3Client.send(command);
}

/** Returns true when the object exists in the bucket. */
export async function objectExists(s3Key: string): Promise<boolean> {
  try {
    await s3Client.send(new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Object metadata for verification: returns the stored size and content type,
 * or null when the object does not exist (or HEAD fails).
 */
export async function headS3Object(
  s3Key: string,
  identity: S3ReadIdentity = {},
): Promise<{ size: number; contentType?: string; versionId?: string; etag?: string } | null> {
  try {
    const head = await s3Client.send(
      new HeadObjectCommand({ Bucket: BUCKET, Key: s3Key, ...readIdentity(identity) })
    );
    if (identity.versionId && head.VersionId !== identity.versionId) return null;
    return { size: head.ContentLength ?? 0, contentType: head.ContentType,
      ...(head.VersionId ? { versionId: head.VersionId } : {}), ...(head.ETag ? { etag: head.ETag } : {}) };
  } catch {
    return null;
  }
}
