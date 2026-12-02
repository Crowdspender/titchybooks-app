import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';

const mocks = vi.hoisted(() => ({
  moderate: vi.fn(),
  generate: vi.fn(),
  head: vi.fn(),
  download: vi.fn(),
  putOnce: vi.fn(),
}));

vi.mock('@/lib/ai/qa', () => ({ moderateText: mocks.moderate }));
vi.mock('@/lib/ai/client', () => ({ getOpenAIClient: () => ({ images: { generate: mocks.generate } }) }));
vi.mock('@/lib/s3', () => ({
  buildAiCoverKey: (userId: string, jobId: string, slot: string) => `ai-covers/${userId}/${jobId}/${slot}.png`,
  headS3Object: mocks.head,
  downloadFromS3: mocks.download,
  putS3ObjectOnce: mocks.putOnce,
}));

import {
  buildCoverElement,
  buildCoverPrompt,
  generateAndUploadCover,
  parsePngDimensions,
  prepareCoverAssets,
  resolveCoverArtBox,
  restoreCoverArt,
} from '@/lib/ai/covers';
import { editorElementSchema } from '@/lib/editor/schema';

const job = { id: 'job1', userId: 'user1', coverFrontPrompt: 'A cat', coverBackPrompt: null };
let png: Buffer;

beforeAll(async () => {
  png = await sharp({ create: { width: 1024, height: 1024, channels: 3, background: '#123456' } }).png().toBuffer();
});

beforeEach(() => {
  mocks.moderate.mockReset().mockResolvedValue('ok');
  mocks.generate.mockReset().mockResolvedValue({ data: [{ b64_json: png.toString('base64') }] });
  mocks.head.mockReset().mockResolvedValue(null);
  mocks.download.mockReset().mockResolvedValue(png);
  mocks.putOnce.mockReset().mockResolvedValue({ versionId: null });
});

describe('premium cover generation', () => {
  it('uses the lower-half fallback unless the recipe already provides a lower image area', () => {
    expect(resolveCoverArtBox([])).toEqual({ x: 110, y: 540, width: 480, height: 380 });
    expect(resolveCoverArtBox([
      { id: 'upper', assetId: 'a', box: { x: 1, y: 2, width: 3, height: 4 } },
      { id: 'lower', assetId: 'b', box: { x: 20, y: 600, width: 300, height: 200 } },
    ])).toEqual({ x: 20, y: 600, width: 300, height: 200 });
  });

  it('builds a schema-valid user-layer image element without template design ownership', () => {
    const element = buildCoverElement('front', 'asset1', []);
    expect(editorElementSchema.safeParse(element).success).toBe(true);
    expect(element).toMatchObject({ id: 'ai-cover-front', assetId: 'asset1', y: 540, zIndex: 1000 });
    expect(element.designRole).toBeUndefined();
    expect(element.stylePolicy).toBeUndefined();
    expect(element.paletteBinding).toBeUndefined();
  });

  it('adds a no-lettering guard to the user description', () => {
    expect(buildCoverPrompt('A cat')).toContain('A cat');
    expect(buildCoverPrompt('A cat')).toContain('Do not include any text');
  });

  it('reads PNG dimensions and rejects non-PNG or truncated payloads', () => {
    expect(parsePngDimensions(png)).toEqual({ width: 1024, height: 1024 });
    expect(() => parsePngDimensions(Buffer.from('not a png'))).toThrow(/invalid PNG/);
    expect(() => parsePngDimensions(png.subarray(0, 24))).toThrow(/invalid PNG/);
    expect(() => parsePngDimensions(png.subarray(0, -12))).toThrow(/invalid PNG/);
  });

  it('generates, uploads, and records an owned asset payload', async () => {
    const image = await generateAndUploadCover(job, 'front', 'A cat');
    expect(mocks.moderate).toHaveBeenCalledWith(['A cat']);
    expect(mocks.generate).toHaveBeenCalledWith(expect.objectContaining({ size: '1024x1024', output_format: 'png', user: 'user1' }));
    expect(mocks.putOnce).toHaveBeenCalledWith('ai-covers/user1/job1/front.png', png, 'image/png');
    expect(image).toMatchObject({ s3Key: 'ai-covers/user1/job1/front.png', width: 1024, height: 1024, mimeType: 'image/png' });
    expect(image.fileSize).toBe(png.length);
  });

  it('reuses deterministic S3 bytes without calling the model again', async () => {
    mocks.head.mockResolvedValue({ size: png.length, contentType: 'image/png' });
    const image = await generateAndUploadCover(job, 'front', 'A cat');
    expect(image.width).toBe(1024);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(mocks.putOnce).not.toHaveBeenCalled();
  });

  it('accepts an upload precondition conflict only when the stored bytes match', async () => {
    const conflict = Object.assign(new Error('exists'), { name: 'PreconditionFailed' });
    mocks.putOnce.mockRejectedValue(conflict);
    await expect(generateAndUploadCover(job, 'front', 'A cat')).resolves.toMatchObject({ width: 1024 });
    mocks.download.mockResolvedValue(Buffer.from('different'));
    await expect(generateAndUploadCover(job, 'front', 'A cat')).rejects.toThrow(/did not match/);
  });

  it('does not persist a truncated provider PNG and uses the default-cover path', async () => {
    mocks.generate.mockResolvedValue({ data: [{ b64_json: png.subarray(0, 24).toString('base64') }] });
    const persistSkip = vi.fn(async () => undefined);
    const result = await prepareCoverAssets(job, null, { persistImage: vi.fn(), persistSkip });
    expect(mocks.putOnce).not.toHaveBeenCalled();
    expect(persistSkip).toHaveBeenCalledWith('front', 'generation-unavailable');
    expect(result.skipped).toEqual({ front: 'generation-unavailable' });
  });

  it('persists a policy rejection as a skip and still completes preparation', async () => {
    mocks.moderate.mockResolvedValue('flagged');
    const persistSkip = vi.fn(async () => undefined);
    const result = await prepareCoverAssets(job, null, { persistImage: vi.fn(), persistSkip });
    expect(persistSkip).toHaveBeenCalledWith('front', 'generation-unavailable');
    expect(result.skipped).toEqual({ front: 'generation-unavailable' });
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it('throws retryable provider failures instead of silently dropping the cover', async () => {
    mocks.generate.mockRejectedValue(Object.assign(new Error('provider down'), { status: 503 }));
    await expect(prepareCoverAssets(job, null, {
      persistImage: vi.fn(),
      persistSkip: vi.fn(),
    })).rejects.toThrow(/generation failed/);
  });

  it('does not regenerate completed or skipped slots on resume', async () => {
    const persistImage = vi.fn();
    const persistSkip = vi.fn();
    await prepareCoverAssets(job, { front: 'already-generated', skipped: { front: 'unused' } }, { persistImage, persistSkip });
    await prepareCoverAssets(job, { skipped: { front: 'generation-unavailable' } }, { persistImage, persistSkip });
    expect(persistImage).not.toHaveBeenCalled();
    expect(persistSkip).not.toHaveBeenCalled();
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it('restores only recognized cover-art state fields', () => {
    expect(restoreCoverArt({ front: 'a', back: 3, skipped: { front: 'no', back: 'no' }, extra: true }))
      .toEqual({ front: 'a', skipped: { front: 'no', back: 'no' } });
    expect(restoreCoverArt({})).toBeNull();
  });
});
