import { createHash, randomUUID } from "node:crypto";
import type { EditorElement } from "@/lib/editor/schema";
import { buildAiCoverKey, downloadFromS3, headS3Object, putS3ObjectOnce } from "@/lib/s3";
import { getOpenAIClient } from "./client";
import { moderateText } from "./qa";
import type { AiTemplateImage } from "./template-contract";

export type CoverSlot = "front" | "back";

export interface CoverArtState {
  front?: string;
  back?: string;
  skipped?: Partial<Record<CoverSlot, string>>;
}

export interface GeneratedCoverImage {
  assetId: string;
  s3Key: string;
  width: number;
  height: number;
  fileSize: number;
  mimeType: "image/png";
}

interface CoverJob {
  id: string;
  userId: string;
  coverFrontPrompt: string | null;
  coverBackPrompt: string | null;
}

interface CoverBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Lower-half art region shared by the text-first seed recipes. */
export const COVER_ART_BOX: CoverBox = { x: 110, y: 540, width: 480, height: 380 };
const MAX_COVER_BYTES = 15 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export class CoverImageError extends Error {
  constructor(message: string, public retryable: boolean) {
    super(message);
  }
}

/** Prefer a recipe-provided lower-half image area; seed recipes use the fallback. */
export function resolveCoverArtBox(images: AiTemplateImage[]): CoverBox {
  const lowerHalfImage = images.find((image) => image.box.y + image.box.height / 2 > 500);
  return lowerHalfImage
    ? { ...lowerHalfImage.box }
    : { ...COVER_ART_BOX };
}

export function buildCoverPrompt(description: string): string {
  return `${description.trim()}\n\nCreate a premium, print-ready book-cover illustration. Use a cohesive, polished composition with a clear focal point. Do not include any text, lettering, logos, borders, or watermarks; the book layout supplies its own typography.`;
}

export function buildCoverElement(
  slot: CoverSlot,
  assetId: string,
  images: AiTemplateImage[],
): Extract<EditorElement, { type: "image" }> {
  return {
    type: "image",
    id: `ai-cover-${slot}`,
    assetId,
    ...resolveCoverArtBox(images),
    rotation: 0,
    opacity: 1,
    locked: false,
    visible: true,
    zIndex: 1000,
    crop: { x: 0, y: 0, scaleX: 1, scaleY: 1 },
  };
}

/** Validate PNG chunk structure and read dimensions without an image dependency. */
export function parsePngDimensions(bytes: Buffer): { width: number; height: number } {
  const invalid = () => { throw new CoverImageError("The image provider returned an invalid PNG.", false); };
  if (bytes.length < 45 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) invalid();
  let offset = 8;
  let sawHeader = false;
  let sawData = false;
  let ended = false;
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) invalid();
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("ascii", offset + 4, offset + 8);
    const end = offset + 12 + length;
    if (end > bytes.length || length > 0x7fffffff) invalid();
    if (!sawHeader) {
      if (type !== "IHDR" || length !== 13) invalid();
      sawHeader = true;
    } else if (type === "IHDR") invalid();
    if (type === "IDAT") {
      if (length === 0) invalid();
      sawData = true;
    } else if (sawData && type !== "IEND") invalid();
    if (type === "IEND") {
      if (length !== 0 || !sawData || end !== bytes.length) invalid();
      ended = true;
    }
    offset = end;
  }
  if (!sawHeader || !sawData || !ended) invalid();
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width <= 0 || height <= 0) throw new CoverImageError("The image provider returned invalid dimensions.", false);
  return { width, height };
}

export function restoreCoverArt(value: unknown): CoverArtState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const result: CoverArtState = {};
  for (const slot of ["front", "back"] as const) {
    if (typeof record[slot] === "string" && record[slot]) result[slot] = record[slot] as string;
  }
  if (record.skipped && typeof record.skipped === "object" && !Array.isArray(record.skipped)) {
    result.skipped = {};
    for (const slot of ["front", "back"] as const) {
      const reason = (record.skipped as Record<string, unknown>)[slot];
      if (typeof reason === "string" && reason) result.skipped[slot] = reason;
    }
  }
  return result.front || result.back || result.skipped ? result : null;
}

async function existingCover(job: CoverJob, slot: CoverSlot): Promise<GeneratedCoverImage | null> {
  const s3Key = buildAiCoverKey(job.userId, job.id, slot);
  const head = await headS3Object(s3Key);
  if (!head) return null;
  const bytes = await downloadFromS3(s3Key, { maxBytes: MAX_COVER_BYTES });
  const { width, height } = parsePngDimensions(bytes);
  return { assetId: randomUUID(), s3Key, width, height, fileSize: bytes.length, mimeType: "image/png" };
}

async function uploadCover(job: CoverJob, slot: CoverSlot, bytes: Buffer): Promise<GeneratedCoverImage> {
  const { width, height } = parsePngDimensions(bytes);
  const s3Key = buildAiCoverKey(job.userId, job.id, slot);
  try {
    await putS3ObjectOnce(s3Key, bytes, "image/png");
  } catch (error) {
    // A previous attempt may have uploaded before its lease-fenced asset write.
    // Reuse only exact bytes; never attach a different image to this job.
    const preconditionFailed = (error as { name?: string }).name === "PreconditionFailed"
      || (error as { Code?: string }).Code === "PreconditionFailed"
      || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 412;
    if (!preconditionFailed) throw error;
    const existing = await downloadFromS3(s3Key, { maxBytes: MAX_COVER_BYTES });
    if (!createHash("sha256").update(existing).digest().equals(createHash("sha256").update(bytes).digest())) {
      throw new CoverImageError("The stored cover image did not match this generation.", false);
    }
  }
  return { assetId: randomUUID(), s3Key, width, height, fileSize: bytes.length, mimeType: "image/png" };
}

/** Generate one cover, reusing deterministic S3 bytes after an interrupted attempt. */
export async function generateAndUploadCover(job: CoverJob, slot: CoverSlot, description: string): Promise<GeneratedCoverImage> {
  const existing = await existingCover(job, slot);
  if (existing) return existing;

  const moderation = await moderateText([description]);
  if (moderation === "flagged") throw new CoverImageError("The cover description was not allowed.", false);
  if (moderation === "unavailable") throw new CoverImageError("Cover moderation is temporarily unavailable.", true);

  let response;
  try {
    response = await getOpenAIClient().images.generate({
      model: process.env.OPENAI_IMAGE_MODEL || "gpt-image-1",
      prompt: buildCoverPrompt(description),
      size: "1024x1024",
      n: 1,
      output_format: "png",
      quality: "high",
      user: job.userId,
    });
  } catch (error) {
    const status = (error as { status?: number }).status;
    const retryable = status === 408 || status === 409 || status === 429 || (typeof status === "number" && status >= 500);
    throw new CoverImageError(
      status === 400 || status === 403 ? "The cover image request was rejected." : "Cover image generation failed.",
      retryable,
    );
  }
  const encoded = response.data?.[0]?.b64_json;
  if (!encoded || encoded.length > Math.ceil((MAX_COVER_BYTES * 4) / 3)) {
    throw new CoverImageError("The image provider returned no usable cover image.", false);
  }
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0 || bytes.length > MAX_COVER_BYTES) {
    throw new CoverImageError("The generated cover image exceeded the size limit.", false);
  }
  return uploadCover(job, slot, bytes);
}

export interface PrepareCoverOptions {
  persistImage: (slot: CoverSlot, image: GeneratedCoverImage) => Promise<void>;
  persistSkip: (slot: CoverSlot, reason: string) => Promise<void>;
}

/**
 * Durable COMPOSE pre-step. Completed and skipped slots are persisted after each
 * result so a retry resumes without paying for the same generation twice.
 */
export async function prepareCoverAssets(
  job: CoverJob,
  state: CoverArtState | null,
  options: PrepareCoverOptions,
): Promise<CoverArtState> {
  const current: CoverArtState = { ...(state ?? {}) };
  const requests: Array<{ slot: CoverSlot; description: string | null }> = [
    { slot: "front", description: job.coverFrontPrompt },
    { slot: "back", description: job.coverBackPrompt },
  ];
  for (const { slot, description } of requests) {
    if (!description || current[slot] || current.skipped?.[slot]) continue;
    try {
      const image = await generateAndUploadCover(job, slot, description);
      await options.persistImage(slot, image);
      current[slot] = image.assetId;
      if (current.skipped) delete current.skipped[slot];
      console.info(JSON.stringify({ event: "ai-book-cover-generated", jobId: job.id, slot }));
    } catch (error) {
      if (!(error instanceof CoverImageError) || error.retryable) throw error;
      const reason = error instanceof Error ? error.message : "Cover image generation failed.";
      await options.persistSkip(slot, "generation-unavailable");
      current.skipped = { ...(current.skipped ?? {}), [slot]: "generation-unavailable" };
      console.warn(JSON.stringify({ event: "ai-book-cover-skipped", jobId: job.id, slot, reason }));
    }
  }
  return current;
}
