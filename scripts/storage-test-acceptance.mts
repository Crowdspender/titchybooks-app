import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { Readable } from 'node:stream';
import { PDFDocument, rgb } from 'pdf-lib';
import sharp from 'sharp';
import { z } from 'zod';
import { S3Client, HeadBucketCommand, GetBucketVersioningCommand, GetPublicAccessBlockCommand,
  GetBucketOwnershipControlsCommand, GetBucketEncryptionCommand, GetBucketNotificationConfigurationCommand,
  GetBucketReplicationCommand, GetBucketLifecycleConfigurationCommand, HeadObjectCommand,
  GetObjectCommand, PutObjectCommand, ListObjectVersionsCommand, type PutObjectCommandInput } from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { expectedGeometry, inspectPdf } from '../src/lib/pdf/artifacts';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const SCOPE = 'S3_TEST_VERSION_RECOVERY_V1';
const MAX_BYTES = 64 * 1024;
const WINDOW_MS = 24 * 3600000;
const KINDS = ['source', 'print', 'reading'] as const;
const CHECKS = ['private versioned isolated bucket', 'conditional creation replay', 'original versions retained',
  'synthetic current versions changed', 'exact-byte recovery to new keys', 'image and both PDF geometries'] as const;
const NAMES = ['STORAGE_ACCEPTANCE_REGION', 'STORAGE_ACCEPTANCE_BUCKET', 'STORAGE_ACCEPTANCE_ACCOUNT_ID',
  'STORAGE_ACCEPTANCE_ACCESS_KEY_ID', 'STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY', 'STORAGE_ACCEPTANCE_SESSION_TOKEN',
  'STORAGE_ACCEPTANCE_APPROVAL_REFERENCE'] as const;
const externalGates = ['real retained production artifacts and retention window', 'IAM and Object Lock policy approval',
  'isolated PITR and provider permissions drill', 'physical print/delivery proof', 'launch approval'];
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
const checksum = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64');
class StorageHarnessError extends Error { constructor(readonly code: string) { super(code); } }
function check(ok: unknown, code: string): asserts ok { if (!ok) throw new StorageHarnessError(code); }

export function parseStorageArguments(args: string[]) {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return { execute: false as const };
  check(args.length === 4 && args[0] === '--execute' && args[1] === '--confirm-isolated-test-writes' && args[2] === '--run-id', 'EXPLICIT_STORAGE_TEST_WRITE_CONSENT_REQUIRED');
  const runId = z.uuid().parse(args[3]);
  check(runId === runId.toLowerCase(), 'CANONICAL_RUN_ID_REQUIRED');
  return { execute: true as const, runId };
}
export function storageConfiguration(env: Record<string, string | undefined>) {
  const region = env.STORAGE_ACCEPTANCE_REGION ?? '', bucket = env.STORAGE_ACCEPTANCE_BUCKET ?? '';
  check(['eu-west-1', 'eu-west-2', 'eu-central-1', 'us-east-1', 'us-west-2'].includes(region), 'DEDICATED_STORAGE_REGION_REQUIRED');
  check(/^titchybook-storage-acceptance-[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(bucket) && bucket.length <= 63 && !bucket.includes('--'), 'DEDICATED_STORAGE_TEST_BUCKET_REQUIRED');
  const accountId = env.STORAGE_ACCEPTANCE_ACCOUNT_ID ?? '';
  check(/^\d{12}$/.test(accountId) && accountId !== '000000000000', 'EXPECTED_BUCKET_OWNER_REQUIRED');
  const accessKeyId = env.STORAGE_ACCEPTANCE_ACCESS_KEY_ID ?? '', secretAccessKey = env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY ?? '';
  check(/^(AKIA|ASIA)[A-Z0-9]{16}$/.test(accessKeyId) && /^[A-Za-z0-9/+=]{40}$/.test(secretAccessKey), 'DEDICATED_STORAGE_CREDENTIALS_REQUIRED');
  const sessionToken = env.STORAGE_ACCEPTANCE_SESSION_TOKEN;
  check((!sessionToken || sessionToken.length >= 16 && sessionToken.length <= 4096 && !/\s/.test(sessionToken)) &&
    (accessKeyId.startsWith('ASIA') ? Boolean(sessionToken) : !sessionToken), 'DEDICATED_STORAGE_SESSION_TOKEN_INVALID');
  const approval = env.STORAGE_ACCEPTANCE_APPROVAL_REFERENCE ?? '';
  check(approval.length >= 10 && approval.length <= 500 && approval === approval.trim(), 'ISOLATED_STORAGE_APPROVAL_REQUIRED');
  return { region, bucket, accountId, credentials: { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) }, approvalDigest: hash(approval) };
}
export type StorageConfiguration = ReturnType<typeof storageConfiguration>;
type Kind = typeof KINDS[number];
type Role = 'original' | 'changed' | 'recovered';
export interface Sample { kind: Kind; bytes: Buffer; changed: Buffer; contentType: string; key: string; recoveryKey: string }

/** Only deterministic synthetic bytes; never read developer files or database artifacts. */
export async function storageSamples(runId: string): Promise<Sample[]> {
  z.uuid().parse(runId);
  check(runId === runId.toLowerCase(), 'CANONICAL_RUN_ID_REQUIRED');
  const image = await sharp({ create: { width: 16, height: 12, channels: 3, background: '#ead8bf' } }).png().toBuffer();
  const samples: Sample[] = [];
  for (const kind of KINDS) {
    let bytes = image;
    if (kind !== 'source') {
      const doc = await PDFDocument.create();
      doc.setCreationDate(new Date('2000-01-01T00:00:00.000Z')); doc.setModificationDate(new Date('2000-01-01T00:00:00.000Z'));
      doc.setTitle('Synthetic storage acceptance'); doc.setProducer('Titchybooks storage acceptance v1'); doc.setCreator('Offline synthetic fixture');
      const geometry = expectedGeometry(kind), embedded = await doc.embedPng(image);
      for (let page = 0; page < geometry.pageCount; page++) {
        const sheet = doc.addPage([geometry.widthPt, geometry.heightPt]);
        sheet.drawImage(embedded, { x: 8, y: 8, width: geometry.widthPt - 16, height: geometry.heightPt - 16 });
        sheet.drawRectangle({ x: 12, y: 12 + page, width: 10, height: 10, color: rgb(0.3, 0.4, 0.5) });
      }
      bytes = Buffer.from(await doc.save({ useObjectStreams: false }));
    }
    check(bytes.length > 0 && bytes.length <= MAX_BYTES, 'SYNTHETIC_SAMPLE_SIZE_INVALID');
    const prefix = `acceptance/storage/v1/${runId}/${kind}`;
    samples.push({ kind, bytes, changed: Buffer.from(`Synthetic changed current object: ${runId}/${kind}\n`),
      contentType: kind === 'source' ? 'image/png' : 'application/pdf', key: `${prefix}/original`, recoveryKey: `${prefix}/recovered` });
  }
  return samples;
}
function manifest(samples: Sample[]) {
  return JSON.stringify(samples.map(sample => ({ kind: sample.kind, key: sample.key, recoveryKey: sample.recoveryKey,
    contentType: sample.contentType, sha256: hash(sample.bytes), bytes: sample.bytes.length,
    changedSha256: hash(sample.changed), changedBytes: sample.changed.length })));
}
const identitySchema = z.object({ versionId: z.string().regex(/^[A-Za-z0-9+/=._-]{1,1024}$/).refine(value => value !== 'null'),
  etag: z.string().regex(/^"[a-f0-9]{32}"$/) }).strict();
export type StorageIdentity = z.infer<typeof identitySchema>;
const entrySchema = z.object({ kind: z.enum(KINDS), originalAttempted: z.boolean(), original: identitySchema.nullable(), originalReplay: z.boolean(),
  changedAttempted: z.boolean(), changed: identitySchema.nullable(), recoveredAttempted: z.boolean(), recovered: identitySchema.nullable(), recoveredReplay: z.boolean() }).strict();
const journalSchema = z.object({ scope: z.literal(SCOPE), runId: z.uuid(), bucket: z.string(), region: z.string(), accountId: z.string(),
  approvalDigest: z.string().regex(/^[a-f0-9]{64}$/), startedAt: z.string().datetime(), manifestBody: z.string(), manifestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  entries: z.array(entrySchema).length(3), status: z.enum(['PREPARED', 'UNCONFIRMED', 'PASSED']),
  checks: z.array(z.enum(CHECKS)), errorCode: z.string().nullable() }).strict();
export type StorageJournal = z.infer<typeof journalSchema>;
export interface StorageJournalStore { load(): Promise<unknown | null>; save(journal: StorageJournal): Promise<void> }
export interface ObjectHead { versionId?: string; etag?: string; bytes?: number; contentType?: string; sha256?: string;
  encryption?: string; cacheControl?: string; metadata?: Record<string, string>; deleteMarker?: boolean }
export interface ObjectRead extends ObjectHead { body: AsyncIterable<Uint8Array>; destroy(): void }
export interface StorageProvider {
  inspect(): Promise<void>;
  assertUnused(key: string): Promise<void>;
  head(key: string, versionId?: string): Promise<ObjectHead | null>;
  read(key: string, identity: StorageIdentity): Promise<ObjectRead>;
  put(input: PutObjectCommandInput): Promise<StorageIdentity>;
  close(): void;
}
function httpError(cause: unknown, status: number, names: string[]) {
  const error = cause as { name?: string; $metadata?: { httpStatusCode?: number } };
  return error?.$metadata?.httpStatusCode === status && names.includes(error.name ?? '');
}
function metadata(runId: string, sample: Sample, role: Role) {
  return { scope: 'storage-acceptance-v1', runid: runId, kind: sample.kind, role, sha256: hash(role === 'changed' ? sample.changed : sample.bytes) };
}
function validateHead(head: ObjectHead | null, runId: string, sample: Sample, role: Role, expected?: StorageIdentity): StorageIdentity {
  check(head, 'RETAINED_OBJECT_MISSING');
  const identity = identitySchema.parse({ versionId: head.versionId, etag: head.etag }), bytes = role === 'changed' ? sample.changed : sample.bytes;
  check(!expected || identity.versionId === expected.versionId && identity.etag === expected.etag, 'RETAINED_VERSION_IDENTITY_CHANGED');
  check(head.deleteMarker !== true && head.bytes === bytes.length && head.contentType === (role === 'changed' ? 'application/octet-stream' : sample.contentType) &&
    head.sha256 === checksum(bytes) && head.encryption === 'AES256' && head.cacheControl === 'private, no-store' &&
    Object.entries(metadata(runId, sample, role)).every(([key, value]) => head.metadata?.[key] === value), 'RETAINED_OBJECT_CONTRACT_CHANGED');
  return identity;
}
async function verifiedBytes(provider: StorageProvider, key: string, identity: StorageIdentity, runId: string, sample: Sample, role: Role) {
  const response = await provider.read(key, identity);
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; response.destroy(); }, 15000);
  try {
    validateHead(response, runId, sample, role, identity);
    const expected = role === 'changed' ? sample.changed : sample.bytes, chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      check(chunk instanceof Uint8Array, 'OBJECT_STREAM_INVALID');
      length += chunk.length; check(length <= expected.length && length <= MAX_BYTES, 'OBJECT_STREAM_LIMIT_EXCEEDED'); chunks.push(Buffer.from(chunk));
    }
    const bytes = Buffer.concat(chunks);
    check(!timedOut && bytes.length === expected.length && hash(bytes) === hash(expected), 'OBJECT_BYTES_UNVERIFIED');
    if (role !== 'changed') {
      if (sample.kind === 'source') {
        const decoded = await sharp(bytes, { limitInputPixels: 1024 }).raw().toBuffer({ resolveWithObject: true });
        check(decoded.info.width === 16 && decoded.info.height === 12 && decoded.data.length === 16 * 12 * 3, 'SOURCE_IMAGE_UNVERIFIED');
      } else {
        const inspected = await inspectPdf(bytes), geometry = expectedGeometry(sample.kind);
        check(inspected.pageCount === geometry.pageCount && inspected.imageXObjects >= 1 && inspected.pageWidthsPt.every((width, index) =>
          Math.abs(width - geometry.widthPt) < 0.01 && Math.abs(inspected.pageHeightsPt[index] - geometry.heightPt) < 0.01), 'PDF_GEOMETRY_UNVERIFIED');
      }
    }
    return bytes;
  } finally { clearTimeout(timer); response.destroy(); }
}

/** Mock providers qualify guards offline, never actual retained-storage acceptance. */
export async function executeStorageAcceptance(runId: string, env: Record<string, string | undefined>, store: StorageJournalStore,
  providerFactory: (config: StorageConfiguration) => StorageProvider, now = () => new Date()) {
  const config = storageConfiguration(env), samples = await storageSamples(runId), body = manifest(samples), stored = await store.load();
  let journal: StorageJournal = stored === null ? {
    scope: SCOPE, runId, bucket: config.bucket, region: config.region, accountId: config.accountId, approvalDigest: config.approvalDigest,
    startedAt: now().toISOString(), manifestBody: body, manifestSha256: hash(body), status: 'PREPARED', checks: [], errorCode: null,
    entries: KINDS.map(kind => ({ kind, originalAttempted: false, original: null, originalReplay: false,
      changedAttempted: false, changed: null, recoveredAttempted: false, recovered: null, recoveredReplay: false })),
  } : journalSchema.parse(stored);
  check(journal.runId === runId && journal.bucket === config.bucket && journal.region === config.region && journal.accountId === config.accountId &&
    journal.approvalDigest === config.approvalDigest && journal.manifestBody === body && journal.manifestSha256 === hash(body) &&
    journal.entries.every((entry, index) => entry.kind === KINDS[index] && (!entry.original || entry.originalAttempted) &&
      (!entry.originalReplay || entry.original) && (!entry.changedAttempted || entry.originalReplay) &&
      (!entry.changed || entry.changedAttempted && entry.original && entry.changed.versionId !== entry.original.versionId && entry.changed.etag !== entry.original.etag) &&
      (!entry.recoveredAttempted || entry.changed) && (!entry.recovered || entry.recoveredAttempted) && (!entry.recoveredReplay || entry.recovered)), 'RETAINED_STORAGE_INTENT_CHANGED');
  if (journal.status === 'PASSED') {
    check(journal.errorCode === null && new Date(journal.startedAt).getTime() <= now().getTime() && JSON.stringify(journal.checks) === JSON.stringify(CHECKS) &&
      journal.entries.every(entry => entry.originalReplay && entry.changed && entry.recoveredReplay), 'INCOMPLETE_RETAINED_STORAGE_RESULT');
    return { ...journal, evidence: 'RETAINED_SYNTHETIC_PROVIDER_RESULT', externalGates };
  }
  const withinWindow = () => {
    const current = now().getTime(), started = new Date(journal.startedAt).getTime();
    check(current >= started && current - started < WINDOW_MS, 'STORAGE_RECOVERY_WINDOW_CLOSED');
  };
  withinWindow(); await store.save(journal); withinWindow();
  let provider: StorageProvider | undefined;
  const save = () => store.save(journal);
  try {
    provider = providerFactory(config); await provider.inspect();
    const beforeWrite = async () => { withinWindow(); await provider!.inspect(); withinWindow(); };
    const fenceAttempt = async (entry: StorageJournal['entries'][number], attempted: 'originalAttempted' | 'changedAttempted' | 'recoveredAttempted') => {
      await beforeWrite();
      const prior = entry[attempted];
      entry[attempted] = true;
      try { await save(); }
      catch (cause) {
        // No PUT was dispatched: do not retain a false unknown-write fence.
        entry[attempted] = prior;
        throw cause;
      }
      withinWindow();
    };
    const putInput = (sample: Sample, role: Role, bytes: Buffer, condition: { IfNoneMatch: '*' } | { IfMatch: string }): PutObjectCommandInput => ({
      Bucket: config.bucket, ExpectedBucketOwner: config.accountId, Key: role === 'recovered' ? sample.recoveryKey : sample.key,
      Body: bytes, ContentLength: bytes.length, ContentType: role === 'changed' ? 'application/octet-stream' : sample.contentType,
      ChecksumSHA256: checksum(bytes), ServerSideEncryption: 'AES256', CacheControl: 'private, no-store', Metadata: metadata(runId, sample, role), ...condition,
    });
    for (const [index, sample] of samples.entries()) {
      const entry = journal.entries[index];
      const ensureOnce = async (role: 'original' | 'recovered', bytes: Buffer) => {
        const key = role === 'original' ? sample.key : sample.recoveryKey;
        const attempted = role === 'original' ? 'originalAttempted' : 'recoveredAttempted';
        if (entry[role]) return entry[role]!;
        let current = await provider!.head(key);
        if (current) {
          check(entry[attempted], 'UNOWNED_EXISTING_STORAGE_OBJECT');
        } else {
          // An unknown write followed by absence is not proof it never existed.
          check(!entry[attempted], 'MISSING_AFTER_UNKNOWN_STORAGE_WRITE');
          await provider!.assertUnused(key);
          await fenceAttempt(entry, attempted);
          const result = identitySchema.parse(await provider!.put(putInput(sample, role, bytes, { IfNoneMatch: '*' })));
          current = await provider!.head(key);
          validateHead(current, runId, sample, role, result);
        }
        const identity = validateHead(current, runId, sample, role);
        await verifiedBytes(provider!, key, identity, runId, sample, role);
        entry[role] = identity; await save(); return identity;
      };
      const proveReplay = async (role: 'original' | 'recovered', identity: StorageIdentity, bytes: Buffer) => {
        const field = role === 'original' ? 'originalReplay' : 'recoveredReplay';
        if (entry[field]) return;
        const key = role === 'original' ? sample.key : sample.recoveryKey;
        validateHead(await provider!.head(key), runId, sample, role, identity);
        await beforeWrite();
        let rejected = false;
        try { await provider!.put(putInput(sample, role, bytes, { IfNoneMatch: '*' })); }
        catch (cause) { if (!httpError(cause, 412, ['PreconditionFailed'])) throw cause; rejected = true; }
        check(rejected, 'CONDITIONAL_STORAGE_REPLAY_NOT_REJECTED');
        validateHead(await provider!.head(key), runId, sample, role, identity);
        entry[field] = true; await save();
      };
      const original = await ensureOnce('original', sample.bytes);
      await verifiedBytes(provider, sample.key, original, runId, sample, 'original');
      await proveReplay('original', original, sample.bytes);
      let current = await provider.head(sample.key);
      check(current, 'SYNTHETIC_CURRENT_OBJECT_MISSING');
      if (current.versionId === original.versionId) {
        validateHead(current, runId, sample, 'original', original);
        check(!entry.changedAttempted && !entry.changed, 'UNKNOWN_OVERWRITE_REQUIRES_MANUAL_REVIEW');
        await fenceAttempt(entry, 'changedAttempted');
        const changed = identitySchema.parse(await provider.put(putInput(sample, 'changed', sample.changed, { IfMatch: original.etag })));
        current = await provider.head(sample.key); validateHead(current, runId, sample, 'changed', changed);
      } else { check(entry.changedAttempted, 'UNOWNED_CHANGED_CURRENT_VERSION'); }
      const changed = validateHead(current, runId, sample, 'changed', entry.changed ?? undefined);
      check(changed.versionId !== original.versionId && changed.etag !== original.etag, 'SYNTHETIC_OVERWRITE_UNVERIFIED');
      await verifiedBytes(provider, sample.key, changed, runId, sample, 'changed');
      entry.changed = changed; await save();
      // Recovery bytes come from the exact retained version, not regenerated local bytes.
      const retained = await verifiedBytes(provider, sample.key, original, runId, sample, 'original');
      const recovered = await ensureOnce('recovered', retained);
      await proveReplay('recovered', recovered, retained);
      await verifiedBytes(provider, sample.recoveryKey, recovered, runId, sample, 'recovered');
    }
    await provider.inspect(); withinWindow();
    for (const [index, sample] of samples.entries()) {
      const entry = journal.entries[index];
      validateHead(await provider.head(sample.key), runId, sample, 'changed', entry.changed!);
      validateHead(await provider.head(sample.recoveryKey), runId, sample, 'recovered', entry.recovered!);
      await verifiedBytes(provider, sample.key, entry.original!, runId, sample, 'original');
      await verifiedBytes(provider, sample.recoveryKey, entry.recovered!, runId, sample, 'recovered');
    }
    withinWindow();
    journal = { ...journal, status: 'PASSED', checks: [...CHECKS], errorCode: null }; await save();
    return { ...journal, evidence: 'SYNTHETIC_PROVIDER_VERSION_RECOVERY_ONLY', externalGates };
  } catch (cause) {
    journal = { ...journal, status: 'UNCONFIRMED', errorCode: cause instanceof StorageHarnessError ? cause.code : 'STORAGE_OR_JOURNAL_OPERATION_UNCONFIRMED' };
    try { await save(); } catch { /* Preserve the earlier write-attempt fences. */ }
    throw new StorageHarnessError(journal.errorCode!);
  } finally { provider?.close(); }
}

/** Dedicated client only: no default credential chain, endpoints, dotenv, or application S3 singleton. */
export function createStorageProvider(config: StorageConfiguration): StorageProvider {
  const client = new S3Client({ region: config.region, credentials: config.credentials, endpoint: `https://s3.${config.region}.amazonaws.com`,
    forcePathStyle: true, followRegionRedirects: false, maxAttempts: 1,
    requestHandler: new NodeHttpHandler({ connectionTimeout: 5000, socketTimeout: 10000 }) });
  const target = { Bucket: config.bucket, ExpectedBucketOwner: config.accountId };
  const absent = async (command: GetBucketReplicationCommand | GetBucketLifecycleConfigurationCommand, name: string) => {
    try { return await client.send(command, { abortSignal: AbortSignal.timeout(15000) }); }
    catch (cause) { if (httpError(cause, 404, [name])) return null; throw cause; }
  };
  const objectHead = (response: { VersionId?: string; ETag?: string; ContentLength?: number; ContentType?: string; ChecksumSHA256?: string;
    ServerSideEncryption?: string; CacheControl?: string; Metadata?: Record<string, string>; DeleteMarker?: boolean }): ObjectHead => ({
    versionId: response.VersionId, etag: response.ETag, bytes: response.ContentLength, contentType: response.ContentType,
    sha256: response.ChecksumSHA256, encryption: response.ServerSideEncryption, cacheControl: response.CacheControl,
    metadata: response.Metadata, deleteMarker: response.DeleteMarker,
  });
  return {
    async inspect() {
      const location = await client.send(new HeadBucketCommand(target), { abortSignal: AbortSignal.timeout(15000) });
      check(location.BucketRegion === config.region, 'STORAGE_BUCKET_REGION_UNVERIFIED');
      const versioning = await client.send(new GetBucketVersioningCommand(target), { abortSignal: AbortSignal.timeout(15000) });
      check(versioning.Status === 'Enabled', 'STORAGE_VERSIONING_REQUIRED');
      const privacy = (await client.send(new GetPublicAccessBlockCommand(target), { abortSignal: AbortSignal.timeout(15000) })).PublicAccessBlockConfiguration;
      check(privacy?.BlockPublicAcls === true && privacy.IgnorePublicAcls === true && privacy.BlockPublicPolicy === true && privacy.RestrictPublicBuckets === true, 'STORAGE_PUBLIC_ACCESS_BLOCK_REQUIRED');
      const ownership = (await client.send(new GetBucketOwnershipControlsCommand(target), { abortSignal: AbortSignal.timeout(15000) })).OwnershipControls;
      check(ownership?.Rules?.length === 1 && ownership.Rules[0].ObjectOwnership === 'BucketOwnerEnforced', 'STORAGE_OWNER_ENFORCED_REQUIRED');
      const encryption = (await client.send(new GetBucketEncryptionCommand(target), { abortSignal: AbortSignal.timeout(15000) })).ServerSideEncryptionConfiguration;
      check(encryption?.Rules?.length === 1 && encryption.Rules[0].ApplyServerSideEncryptionByDefault?.SSEAlgorithm === 'AES256', 'STORAGE_AES256_REQUIRED');
      const notifications = await client.send(new GetBucketNotificationConfigurationCommand(target), { abortSignal: AbortSignal.timeout(15000) });
      check(notifications.EventBridgeConfiguration === undefined && [notifications.LambdaFunctionConfigurations, notifications.TopicConfigurations, notifications.QueueConfigurations]
        .every(value => value === undefined || Array.isArray(value) && value.length === 0), 'STORAGE_EVENT_DESTINATIONS_FORBIDDEN');
      check(await absent(new GetBucketReplicationCommand(target), 'ReplicationConfigurationNotFoundError') === null, 'STORAGE_REPLICATION_FORBIDDEN');
      const lifecycle = await absent(new GetBucketLifecycleConfigurationCommand(target), 'NoSuchLifecycleConfiguration');
      check(lifecycle === null || 'Rules' in lifecycle && Array.isArray(lifecycle.Rules) && lifecycle.Rules.every(rule => rule.Status === 'Disabled'), 'STORAGE_ENABLED_LIFECYCLE_FORBIDDEN');
    },
    async assertUnused(key) {
      const versions = await client.send(new ListObjectVersionsCommand({ ...target, Prefix: key, MaxKeys: 1000 }), { abortSignal: AbortSignal.timeout(15000) });
      check(versions.IsTruncated === false && (!versions.Versions || versions.Versions.length === 0) &&
        (!versions.DeleteMarkers || versions.DeleteMarkers.length === 0), 'PREEXISTING_STORAGE_HISTORY_FORBIDDEN');
    },
    async head(key, versionId) {
      try { return objectHead(await client.send(new HeadObjectCommand({ ...target, Key: key, VersionId: versionId, ChecksumMode: 'ENABLED' }), { abortSignal: AbortSignal.timeout(15000) })); }
      catch (cause) { if (httpError(cause, 404, ['NotFound', 'NoSuchKey'])) return null; throw cause; }
    },
    async read(key, identity) {
      const response = await client.send(new GetObjectCommand({ ...target, Key: key, VersionId: identity.versionId, IfMatch: identity.etag, ChecksumMode: 'ENABLED' }), { abortSignal: AbortSignal.timeout(15000) });
      const stream = response.Body;
      check(stream instanceof Readable, 'STORAGE_BODY_STREAM_REQUIRED');
      return { ...objectHead(response), body: stream, destroy: () => stream.destroy() };
    },
    async put(input) {
      const allowed = ['Bucket', 'ExpectedBucketOwner', 'Key', 'Body', 'ContentLength', 'ContentType', 'ChecksumSHA256',
        'ServerSideEncryption', 'CacheControl', 'Metadata', 'IfNoneMatch', 'IfMatch'];
      const path = /^acceptance\/storage\/v1\/([a-f0-9-]{36})\/(source|print|reading)\/(original|recovered)$/.exec(input.Key ?? '');
      check(Object.keys(input).every(key => allowed.includes(key)) && path && z.uuid().safeParse(path[1]).success &&
        input.Bucket === config.bucket && input.ExpectedBucketOwner === config.accountId &&
        Buffer.isBuffer(input.Body) && input.Body.length > 0 && input.Body.length <= MAX_BYTES && input.ContentLength === input.Body.length &&
        input.ChecksumSHA256 === checksum(input.Body) && input.ServerSideEncryption === 'AES256' && input.CacheControl === 'private, no-store', 'UNSAFE_STORAGE_WRITE_REQUEST');
      // The adapter accepts only the same deterministic synthetic artifact contract.
      const sample = (await storageSamples(path[1])).find(value => value.kind === path[2])!;
      const role: Role = input.Metadata?.role === 'changed' ? 'changed' : path[3] as 'original' | 'recovered';
      const bytes = role === 'changed' ? sample.changed : sample.bytes, expectedMetadata = metadata(path[1], sample, role);
      check(input.Body.equals(bytes) && input.ContentType === (role === 'changed' ? 'application/octet-stream' : sample.contentType) &&
        input.Metadata && Object.keys(input.Metadata).length === Object.keys(expectedMetadata).length &&
        Object.entries(expectedMetadata).every(([key, value]) => input.Metadata![key] === value) &&
        (role === 'changed' ? path[3] === 'original' && input.IfNoneMatch === undefined && /^"[a-f0-9]{32}"$/.test(input.IfMatch ?? '') :
          input.IfNoneMatch === '*' && input.IfMatch === undefined), 'UNSAFE_STORAGE_WRITE_REQUEST');
      const result = await client.send(new PutObjectCommand({ ...input, Body: Buffer.from(bytes), Metadata: expectedMetadata }), { abortSignal: AbortSignal.timeout(15000) });
      return identitySchema.parse({ versionId: result.VersionId, etag: result.ETag });
    },
    close: () => client.destroy(),
  };
}
export async function withStorageJournal<T>(runId: string, action: (store: StorageJournalStore) => Promise<T>) {
  z.uuid().parse(runId); check(runId === runId.toLowerCase(), 'CANONICAL_RUN_ID_REQUIRED');
  const directory = fileURLToPath(new URL('../test-results/storage-acceptance/', import.meta.url));
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `${runId}.json`), lockPath = `${path}.lock`;
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); } catch { throw new StorageHarnessError('STORAGE_RUN_LOCKED_MANUAL_REVIEW_REQUIRED'); }
  try {
    return await action({
      async load() {
        try { return journalSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null; throw cause; }
      },
      async save(journal) {
        const temporary = `${path}.${randomUUID()}.tmp`, handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(`${JSON.stringify(journal, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, path);
      },
    });
  } finally { await lock.close(); await unlink(lockPath); }
}
export async function runStorageCli(args: string[], env: Record<string, string | undefined>) {
  const options = parseStorageArguments(args);
  if (!options.execute) {
    const samples = await storageSamples('00000000-0000-4000-8000-000000000001');
    return { scope: SCOPE, status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false, commerceActivated: false,
      manifestSha256: hash(manifest(samples)), artifacts: samples.map(sample => ({ kind: sample.kind, bytes: sample.bytes.length, sha256: hash(sample.bytes) })),
      requiredEnvironment: NAMES, futureExecution: '--execute --confirm-isolated-test-writes --run-id <UUID>', recoveryWindowHours: 24,
      journalDirectory: 'test-results/storage-acceptance/<UUID>.json',
      prerequisites: 'Dedicated bucket with the required test name, explicit owner/region, private owner-enforced AES256 storage, versioning enabled, no notifications/replication or enabled lifecycle rules. Approval must cover IAM isolation, no concurrent writers/configuration changes, and test storage costs.',
      recovery: 'Keep the same UUID and journal. Unknown writes recover only from canonically verified versions; absence after an attempted write requires manual review. Missing/corrupt journals, stale locks, or a closed window are not permission to start another run.',
      limitations: 'Up to nine tiny synthetic versions remain, including intentionally changed current test objects. No deletes, bucket configuration changes, production objects, Object Lock/long-term retention proof, database/PITR, application, or physical acceptance. Local journals are unsigned and not power-loss/tamper-proof.', externalGates };
  }
  const config = storageConfiguration(env);
  return withStorageJournal(options.runId, async store => {
    const result = await executeStorageAcceptance(options.runId, env, store, () => createStorageProvider(config));
    return { scope: result.scope, runId: result.runId, status: result.status, evidence: result.evidence, bucket: result.bucket,
      accountId: result.accountId, region: result.region, manifestSha256: result.manifestSha256, entries: result.entries,
      checks: result.checks, commerceActivated: false, externalGates };
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2), dedicated = Object.fromEntries(NAMES.map(name => [name, process.env[name]]));
  applyTestEnvironment(offlineTestEnvironment());
  try {
    if (!args.includes('--execute')) await import('./test-network-guard.mjs');
    console.log(JSON.stringify(await runStorageCli(args, dedicated), null, 2));
  } catch (cause) {
    console.error(JSON.stringify({ scope: SCOPE, status: 'NOT_ACCEPTED', errorCode: cause instanceof StorageHarnessError ? cause.code : 'INVALID_STORAGE_CONFIGURATION_OR_UNCONFIRMED_OPERATION',
      instruction: 'Retain the same UUID, journal, and test object versions. Do not infer absence, cleanup, retention, or permission for another run after an unknown response.' }));
    process.exitCode = 1;
  }
}
