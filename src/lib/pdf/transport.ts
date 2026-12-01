import { createHash } from 'node:crypto';
import { headS3Object, openS3Object, type S3ReadIdentity } from '@/lib/s3';

export class PdfTransferError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export type PdfTransferOutcome = 'HEAD_VERIFIED' | 'STREAM_STARTED' | 'SOURCE_VERIFIED' | 'FAILED' | 'CANCELED';
type TransferOptions = {
  method: 'GET' | 'HEAD';
  descriptor?: { bytes: number; sha256: string };
  retained?: { storageVersionId: string | null; maxBytes: number };
  recheck?: () => Promise<void>;
  recheckEachChunk?: boolean;
  outcome?: (value: PdfTransferOutcome) => void | Promise<void>;
};
const missing = () => new PdfTransferError(404,
  'The stored PDF is missing. Please contact support; retrying will not regenerate or replace an approved master.');
const invalidLength = () => new PdfTransferError(502,
  'The stored PDF length could not be verified. Please retry or contact support.');
const invalidIdentity = () => new PdfTransferError(502,
  'The exact stored PDF identity could not be verified. Please retry or contact support.');

/** Storage/transport only: callers must authorize the exact object first. Retained
 * editions require a bounded descriptor and either a pinned version or an ETag.
 * Outcomes describe server-side observations, never a completed customer save. */
export async function preparePdfTransfer(request: Request, key: string, options: TransferOptions) {
  const { descriptor, retained } = options;
  if (retained && (!descriptor || !Number.isSafeInteger(retained.maxBytes) || retained.maxBytes <= 0 ||
      !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes <= 0 || descriptor.bytes > retained.maxBytes ||
      !/^[0-9a-f]{64}$/.test(descriptor.sha256) || retained.storageVersionId === 'null' ||
      (retained.storageVersionId !== null && !retained.storageVersionId.trim()))) throw invalidIdentity();
  const length = (size: number | undefined) => {
    if (!Number.isSafeInteger(size) || !size || size < 0 ||
        (descriptor && size !== descriptor.bytes) || (retained && size > retained.maxBytes)) throw invalidLength();
    return size;
  };
  let source: Awaited<ReturnType<typeof openS3Object>>['body'] | undefined;
  let identity: S3ReadIdentity | undefined;
  try {
    if (request.signal.aborted) throw new Error('PDF request canceled');
    await options.recheck?.();
    if (options.method === 'HEAD' || retained) {
      identity = retained?.storageVersionId ? { versionId: retained.storageVersionId } : undefined;
      const head = identity ? await headS3Object(key, identity) : await headS3Object(key);
      if (!head) throw missing();
      const size = length(head.size);
      if (retained) {
        if (head.contentType !== 'application/pdf' ||
            (identity?.versionId && head.versionId !== identity.versionId)) throw invalidIdentity();
        if (!identity) {
          const versionId = head.versionId && head.versionId !== 'null' ? head.versionId : undefined;
          if (!versionId && !head.etag) throw invalidIdentity();
          identity = versionId ? { versionId } : { ifMatch: head.etag! };
        }
      }
      if (options.method === 'HEAD') {
        await options.recheck?.();
        if (request.signal.aborted) throw new Error('PDF request canceled');
        await options.outcome?.('HEAD_VERIFIED');
        if (request.signal.aborted) throw new Error('PDF request canceled');
        return { size, body: null };
      }
    }
    if (request.signal.aborted) throw new Error('PDF request canceled');
    let object: Awaited<ReturnType<typeof openS3Object>>;
    try {
      object = identity ? await openS3Object(key, request.signal, identity) : await openS3Object(key, request.signal);
    } catch (cause) {
      const error = cause as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (error.name === 'NoSuchKey' || error.name === 'NotFound' || error.$metadata?.httpStatusCode === 404) throw missing();
      throw cause;
    }
    source = object.body;
    const size = length(object.size);
    if (retained && (object.contentType !== 'application/pdf' ||
        (identity?.versionId && object.versionId !== identity.versionId) ||
        (identity?.ifMatch && object.etag !== identity.ifMatch))) throw invalidIdentity();
    await options.recheck?.();
    if (request.signal.aborted) throw new Error('PDF request canceled');
    await options.outcome?.('STREAM_STARTED');
    if (request.signal.aborted) throw new Error('PDF request canceled');
    const storage = source;
    const iterator = storage[Symbol.asyncIterator]();
    const hash = descriptor ? createHash('sha256') : null;
    let received = 0;
    let pending: Uint8Array | undefined;
    let finished = false;
    let firstPull = true;
    let terminal: Promise<void> | undefined;
    const recordTerminal = (value: PdfTransferOutcome) => {
      terminal ??= Promise.resolve().then(() => options.outcome?.(value));
      return terminal;
    };
    const stop = () => { storage.destroy(); };
    request.signal.addEventListener('abort', stop, { once: true });
    const cleanup = () => { request.signal.removeEventListener('abort', stop); storage.destroy(); };
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          if (request.signal.aborted) throw new Error('PDF request canceled');
          if (firstPull) { firstPull = false; await options.recheck?.(); }
          if (finished) return;
          // Withhold the final chunk until exact length/checksum, fresh eligibility,
          // and the server-side audit hook pass. This cannot recall earlier bytes.
          while (!finished) {
            const next = await iterator.next();
            if (finished) return;
            if (request.signal.aborted) throw new Error('PDF request canceled');
            if (next.done) {
              if (received !== size || (descriptor && hash!.digest('hex') !== descriptor.sha256)) {
                throw new Error('Incomplete or changed PDF transfer');
              }
              await options.recheck?.();
              if (finished) return;
              if (request.signal.aborted) throw new Error('PDF request canceled');
              await recordTerminal('SOURCE_VERIFIED');
              if (options.recheckEachChunk) await options.recheck?.();
              if (finished) return;
              if (request.signal.aborted) throw new Error('PDF request canceled');
              finished = true;
              if (pending) controller.enqueue(pending);
              controller.close(); cleanup(); return;
            }
            const bytes = new Uint8Array(next.value);
            received += bytes.byteLength;
            if (received > size) throw new Error('PDF transfer exceeds its advertised length');
            hash?.update(bytes);
            const previous = pending;
            pending = bytes;
            if (previous) {
              if (options.recheckEachChunk) await options.recheck?.();
              if (finished) return;
              if (request.signal.aborted) throw new Error('PDF request canceled');
              controller.enqueue(previous); return;
            }
          }
        } catch {
          if (finished) return;
          finished = true; cleanup();
          try { await recordTerminal(request.signal.aborted ? 'CANCELED' : 'FAILED'); } catch { /* Fail closed if auditing is unavailable. */ }
          controller.error(new Error('The PDF transfer failed. Check browser downloads and retry.'));
        }
      },
      async cancel() { finished = true; cleanup(); await recordTerminal('CANCELED'); },
    }, { highWaterMark: 0 });
    return { size, body };
  } catch (cause) {
    source?.destroy();
    throw cause;
  }
}
