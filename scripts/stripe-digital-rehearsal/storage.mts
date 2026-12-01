import { Readable } from 'node:stream';
import { HttpResponse, type HttpRequest } from '@smithy/protocol-http';
import type { HttpHandlerOptions } from '@smithy/types';
import { z } from 'zod';
import { refuse, sha256 } from './journal.mts';

const keySchema = z.string().regex(/^publications\/[A-Za-z0-9_-]{1,100}\/[A-Za-z0-9_-]{1,100}\/[a-f0-9]{64}$/);
export type SealedObject = { key: string; versionId: string; sha256: string; bytes: number; contentType: string; etag: string };
/** In-process wire adapter; no endpoint, network delegate, IAM, or production
 * retention is represented. Copies protect sealed bytes from caller mutation. */
export class FixtureStorage {
  readonly metadata = { handlerProtocol: 'http/1.1' };
  private sealed = false;
  private objects = new Map<string, { descriptor: SealedObject; bytes: Buffer }>();
  private observations = 0;
  private totalBytes = 0;
  destroy() {}
  updateHttpClientConfig() { refuse('STORAGE_CONFIGURATION_FROZEN'); }
  httpHandlerConfigs() { return {}; }
  seal() {
    this.sealed = true;
    return Object.freeze([...this.objects.values()].map(o => Object.freeze({ ...o.descriptor })).sort((a, b) => a.key.localeCompare(b.key)));
  }
  observationCount() { return this.observations; }
  manifestHash() { return sha256(JSON.stringify(this.seal())); }
  async handle(request: HttpRequest, options?: HttpHandlerOptions) {
    if (options?.abortSignal?.aborted) refuse('STORAGE_REQUEST_ABORTED');
    if (request.hostname !== 'fixture-storage.invalid' || request.protocol !== 'https:' || request.port ||
        !request.path.startsWith('/test-only/') || request.path.includes('%') || request.path.includes('\\') || request.path.includes('..')) refuse('UNSAFE_STORAGE_TARGET');
    const key = keySchema.parse(request.path.slice('/test-only/'.length));
    const query = request.query ?? {}, queryKeys = Object.keys(query);
    if (queryKeys.some(k => !['versionId', 'x-id'].includes(k)) || (query.versionId !== undefined && typeof query.versionId !== 'string')) refuse('UNSAFE_STORAGE_QUERY');
    if (query['x-id'] !== undefined && query['x-id'] !== ({ PUT: 'PutObject', GET: 'GetObject', HEAD: 'HeadObject' } as Record<string, string>)[request.method]) refuse('UNSAFE_STORAGE_QUERY');
    const entries = Object.entries(request.headers).map(([k, v]) => [k.toLowerCase(), v]);
    if (new Set(entries.map(([k]) => k)).size !== entries.length) refuse('UNSAFE_STORAGE_HEADERS');
    const headers = Object.fromEntries(entries);
    const response = (statusCode: number, body = Buffer.alloc(0), extra: Record<string, string> = {}) => ({ response: new HttpResponse({
      statusCode, headers: { 'content-length': String(body.length), ...extra }, body: Readable.from([body]),
    }) });
    if (request.method === 'PUT') {
      if (this.sealed || query.versionId !== undefined || headers['if-none-match'] !== '*' || headers['content-type'] !== 'application/pdf') refuse('STORAGE_WRITE_NOT_AUTHORIZED');
      if (this.objects.has(key)) return response(412);
      if (!(request.body instanceof Uint8Array)) refuse('STORAGE_BODY_NOT_BOUNDED');
      const bytes = Buffer.from(request.body);
      if (!bytes.length || bytes.length > 64 * 1024 * 1024 || sha256(bytes) !== key.split('/').at(-1) ||
          headers['x-amz-checksum-sha256'] !== Buffer.from(sha256(bytes), 'hex').toString('base64')) refuse('STORAGE_CHECKSUM_MISMATCH');
      if (this.objects.size >= 8 || this.totalBytes + bytes.length > 128 * 1024 * 1024 ||
          (headers['content-length'] !== undefined && headers['content-length'] !== String(bytes.length))) refuse('STORAGE_BUDGET_OR_LENGTH_MISMATCH');
      this.totalBytes += bytes.length;
      const hash = sha256(bytes), descriptor = { key, versionId: `fixture-${hash}`, sha256: hash, bytes: bytes.length,
        contentType: 'application/pdf', etag: `"${hash}"` };
      this.objects.set(key, { descriptor, bytes }); this.observations++;
      return response(200, Buffer.alloc(0), { 'x-amz-version-id': descriptor.versionId, etag: descriptor.etag });
    }
    if (!['HEAD', 'GET'].includes(request.method)) refuse('STORAGE_METHOD_FORBIDDEN');
    const object = this.objects.get(key);
    if (!object) return response(404);
    const d = object.descriptor;
    if (this.sealed && !query.versionId && !headers['if-match']) refuse('SEALED_STORAGE_IDENTITY_REQUIRED');
    if ((query.versionId !== undefined && query.versionId !== d.versionId) || (headers['if-match'] && headers['if-match'] !== d.etag)) return response(412);
    if (sha256(object.bytes) !== d.sha256 || object.bytes.length !== d.bytes) refuse('SEALED_STORAGE_CHANGED');
    this.observations++;
    const body = request.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(object.bytes);
    return response(200, body, { 'content-length': String(d.bytes), 'content-type': d.contentType,
      'x-amz-version-id': d.versionId, etag: d.etag, 'cache-control': 'private, no-store' });
  }
}
/** Empty, permanently sealed adapter is the only staged Phase A runtime default.
 * Supplying data or publishing manifests needs the later local-setup scope. */
export function createRehearsalStorageHandler() {
  const handler = new FixtureStorage(); handler.seal(); return handler;
}
