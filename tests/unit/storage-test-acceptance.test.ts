import { afterEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { S3Client, type PutObjectCommandInput } from '@aws-sdk/client-s3';
import { storageConfiguration, storageSamples, parseStorageArguments, runStorageCli, executeStorageAcceptance,
  createStorageProvider, withStorageJournal, type ObjectHead, type StorageJournal,
  type StorageJournalStore, type StorageProvider } from '../../scripts/storage-test-acceptance.mts';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';
import { expectedGeometry, inspectPdf } from '../../src/lib/pdf/artifacts';

const runId = 'a0000000-0000-4000-8000-000000000001';
const env = { STORAGE_ACCEPTANCE_REGION: 'eu-west-2', STORAGE_ACCEPTANCE_BUCKET: 'titchybook-storage-acceptance-offline',
  STORAGE_ACCEPTANCE_ACCOUNT_ID: '123456789012', STORAGE_ACCEPTANCE_ACCESS_KEY_ID: `AKIA${'S'.repeat(16)}`,
  STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY: 'S'.repeat(40),
  STORAGE_ACCEPTANCE_APPROVAL_REFERENCE: 'Offline-only synthetic bucket approval' };
const clock = () => new Date('2026-11-22T12:00:00.000Z');
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('base64');
const md5 = (bytes: Buffer) => `"${createHash('md5').update(bytes).digest('hex')}"`;
const providerError = (name: string, status: number) => Object.assign(new Error('private provider detail'), { name, $metadata: { httpStatusCode: status } });
const ownedFiles: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks(); vi.unstubAllEnvs(); vi.useRealTimers();
  for (const path of ownedFiles.splice(0)) await rm(path, { force: true });
});
function diskRun() {
  const id = randomUUID(), path = fileURLToPath(new URL(`../../test-results/storage-acceptance/${id}.json`, import.meta.url));
  ownedFiles.push(path, `${path}.lock`); return { id, path };
}
async function fixture(id = runId) {
  const samples = await storageSamples(id), versions = new Map<string, (ObjectHead & { body: Buffer })[]>(), streams: Readable[] = [];
  let journal: StorageJournal | null = null, next = 0;
  const save = vi.fn(async (value: StorageJournal) => { journal = structuredClone(value); });
  const store: StorageJournalStore = { load: async () => journal, save };
  const lookup = (key: string, versionId?: string) => {
    const history = versions.get(key) ?? [];
    return versionId ? history.find(version => version.versionId === versionId) : history.at(-1);
  };
  const port: StorageProvider = {
    inspect: vi.fn(async () => undefined),
    assertUnused: vi.fn(async key => { if (versions.has(key)) throw new Error('preexisting history'); }),
    head: vi.fn(async (key, versionId) => { const object = lookup(key, versionId); if (!object) return null; const { body, ...head } = object; void body; return structuredClone(head); }),
    read: vi.fn(async (key, identity) => {
      const object = lookup(key, identity.versionId);
      if (!object || object.etag !== identity.etag) throw new Error('missing or changed version');
      const { body, ...head } = object, stream = Readable.from([body.subarray(0, 7), body.subarray(7)]); streams.push(stream);
      return { ...structuredClone(head), body: stream, destroy: () => { stream.destroy(); } };
    }),
    put: vi.fn(async input => {
      if (!Buffer.isBuffer(input.Body) || !input.Key) throw new Error('invalid mock request');
      const current = lookup(input.Key);
      if (input.IfNoneMatch === '*' && current || input.IfMatch && current?.etag !== input.IfMatch) throw providerError('PreconditionFailed', 412);
      const identity = { versionId: `version-${++next}`, etag: md5(input.Body) };
      const object = { ...identity, body: Buffer.from(input.Body), bytes: input.Body.length, contentType: input.ContentType,
        sha256: sha(input.Body), encryption: input.ServerSideEncryption, cacheControl: input.CacheControl, metadata: input.Metadata };
      versions.set(input.Key, [...(versions.get(input.Key) ?? []), object]); return identity;
    }),
    close: vi.fn(() => undefined),
  };
  const factory = vi.fn(() => port);
  return { samples, versions, streams, save, store, port, factory, retained: () => journal!, seed: (value: StorageJournal) => { journal = value; } };
}

it('offline preflight needs no credentials or provider and creates no application objects', async () => {
  const report = await runStorageCli([], { AWS_ACCESS_KEY_ID: 'production', S3_BUCKET_NAME: 'production', DATABASE_URL: 'postgresql://remote.invalid/app' });
  expect(report).toMatchObject({ status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false, commerceActivated: false });
  expect(JSON.stringify(report)).not.toMatch(/postgresql|remote.invalid|SYNTHETIC_PROVIDER_VERSION_RECOVERY_ONLY/);
  if (!('artifacts' in report)) throw new Error('expected offline preflight');
  expect(report.artifacts).toHaveLength(3);
});
it('synthetic image/PDF bytes and manifests are deterministic and use the actual print/reading geometry', async () => {
  const first = await storageSamples(runId), second = await storageSamples(runId);
  expect(first.map(sample => sample.bytes)).toEqual(second.map(sample => sample.bytes));
  for (const sample of first) {
    expect(sample.key.startsWith(`acceptance/storage/v1/${runId}/`)).toBe(true);
    expect(sample.bytes.length).toBeLessThan(65536); expect(sample.bytes).not.toEqual(sample.changed);
    if (sample.kind !== 'source') {
      const inspection = await inspectPdf(sample.bytes), geometry = expectedGeometry(sample.kind);
      expect(inspection.pageCount).toBe(geometry.pageCount);
      expect(inspection.pageWidthsPt[0]).toBeCloseTo(geometry.widthPt, 2);
      expect(inspection.pageHeightsPt[0]).toBeCloseTo(geometry.heightPt, 2);
    }
  }
});
it.each([
  [], ['--preflight'],
])('permits safe preflight %j', (...args) => { expect(parseStorageArguments(args)).toEqual({ execute: false }); });
it.each([
  ['--execute'], ['--execute', '--run-id', runId], ['--execute', '--confirm-isolated-test-writes', '--run-id', '../escape'],
  ['--execute', '--confirm-isolated-test-writes', '--run-id', runId, '--endpoint', 'https://other.invalid'],
  ['--execute', '--confirm-isolated-test-writes', '--run-id', runId.toUpperCase()],
])('rejects missing consent/unknown flags/noncanonical IDs %j', (...args) => { expect(() => parseStorageArguments(args)).toThrow(); });
it('accepts only exact future consent and a canonical UUID', () => {
  expect(parseStorageArguments(['--execute', '--confirm-isolated-test-writes', '--run-id', runId])).toEqual({ execute: true, runId });
});
it.each([
  { STORAGE_ACCEPTANCE_REGION: '' }, { STORAGE_ACCEPTANCE_REGION: 'http://other.invalid' },
  { STORAGE_ACCEPTANCE_BUCKET: 'titchybook-uploads' }, { STORAGE_ACCEPTANCE_BUCKET: 'titchybook-storage-acceptance-a.b' },
  { STORAGE_ACCEPTANCE_BUCKET: 'titchybook-storage-acceptance-x--x-s3' }, { STORAGE_ACCEPTANCE_ACCOUNT_ID: '000000000000' },
  { STORAGE_ACCEPTANCE_ACCESS_KEY_ID: 'app-key' }, { STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY: 'short' },
  { STORAGE_ACCEPTANCE_APPROVAL_REFERENCE: '' }, { STORAGE_ACCEPTANCE_APPROVAL_REFERENCE: ' padded approval ' },
])('invalid dedicated target/credentials/approval %j fails before journal or provider access', async patch => {
  const store = { load: vi.fn(async () => null), save: vi.fn() }, factory = vi.fn();
  await expect(executeStorageAcceptance(runId, { ...env, ...patch }, store, factory, clock)).rejects.toThrow();
  expect(store.load).not.toHaveBeenCalled(); expect(store.save).not.toHaveBeenCalled(); expect(factory).not.toHaveBeenCalled();
});
it('never inherits application credentials, bucket, region, or profiles', () => {
  expect(() => storageConfiguration({ AWS_ACCESS_KEY_ID: env.STORAGE_ACCEPTANCE_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY, AWS_REGION: env.STORAGE_ACCEPTANCE_REGION,
    S3_BUCKET_NAME: env.STORAGE_ACCEPTANCE_BUCKET })).toThrow();
  expect(storageConfiguration(env).credentials).toEqual({ accessKeyId: env.STORAGE_ACCEPTANCE_ACCESS_KEY_ID, secretAccessKey: env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY });
});
it.each(['', ' token with spaces ', 'short'])('temporary credentials require a separate valid token %s', token => {
  expect(() => storageConfiguration({ ...env, STORAGE_ACCEPTANCE_ACCESS_KEY_ID: `ASIA${'S'.repeat(16)}`, STORAGE_ACCEPTANCE_SESSION_TOKEN: token })).toThrow();
});
it('explicit temporary credentials support a dedicated token but static credentials reject one', () => {
  expect(storageConfiguration({ ...env, STORAGE_ACCEPTANCE_ACCESS_KEY_ID: `ASIA${'S'.repeat(16)}`, STORAGE_ACCEPTANCE_SESSION_TOKEN: 'synthetic-session-token' }).credentials.sessionToken).toBe('synthetic-session-token');
  expect(() => storageConfiguration({ ...env, STORAGE_ACCEPTANCE_SESSION_TOKEN: 'synthetic-session-token' })).toThrow();
});

it('persists intent, conditionally changes only synthetic objects, and recovers exactly three retained artifacts to new keys', async () => {
  const f = await fixture(); f.factory.mockImplementation(() => { expect(f.retained().status).toBe('PREPARED'); return f.port; });
  const result = await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
  expect(result).toMatchObject({ status: 'PASSED', evidence: 'SYNTHETIC_PROVIDER_VERSION_RECOVERY_ONLY' });
  expect(result.entries.every(entry => entry.originalReplay && entry.recoveredReplay)).toBe(true);
  expect([...f.versions.values()].flat()).toHaveLength(9);
  for (const sample of f.samples) {
    expect(f.versions.get(sample.key)?.map(value => value.body)).toEqual([sample.bytes, sample.changed]);
    expect(f.versions.get(sample.recoveryKey)?.map(value => value.body)).toEqual([sample.bytes]);
  }
  expect(vi.mocked(f.port.put)).toHaveBeenCalledTimes(15);
  for (const [input] of vi.mocked(f.port.put).mock.calls) {
    expect(input).toMatchObject({ Bucket: env.STORAGE_ACCEPTANCE_BUCKET, ExpectedBucketOwner: env.STORAGE_ACCEPTANCE_ACCOUNT_ID,
      ServerSideEncryption: 'AES256', CacheControl: 'private, no-store' });
    expect(input.IfMatch || input.IfNoneMatch).toBeTruthy();
  }
  expect(f.streams.every(stream => stream.destroyed)).toBe(true); expect(f.port.close).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(f.retained())).not.toContain(env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY);
  expect(JSON.stringify(f.retained())).not.toContain(env.STORAGE_ACCEPTANCE_APPROVAL_REFERENCE);
});
it('intent save failure blocks construction, and bucket inspection failure blocks all object writes', async () => {
  const f = await fixture(); f.save.mockRejectedValueOnce(new Error('disk unavailable'));
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow(); expect(f.factory).not.toHaveBeenCalled();
  vi.mocked(f.port.inspect).mockRejectedValueOnce(new Error('unsafe bucket'));
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.port.put).not.toHaveBeenCalled(); expect(f.port.close).toHaveBeenCalledTimes(1);
});
it('lost initial PUT response recovers the same canonical version without creating duplicates', async () => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!;
  put.mockImplementationOnce(async input => { await original(input); throw new Error(`${env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY} response lost`); });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.retained().entries[0]).toMatchObject({ originalAttempted: true, original: null });
  const intent = structuredClone(f.retained()); expect(JSON.stringify(intent)).not.toContain(env.STORAGE_ACCEPTANCE_SECRET_ACCESS_KEY);
  await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
  expect([...f.versions.values()].flat()).toHaveLength(9); expect(f.retained().startedAt).toBe(intent.startedAt);
});
it('absence after an unknown initial write requires manual review without another PUT', async () => {
  const f = await fixture(); vi.mocked(f.port.put).mockRejectedValueOnce(new Error('unknown'));
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  const count = vi.mocked(f.port.put).mock.calls.length;
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('MISSING_AFTER_UNKNOWN_STORAGE_WRITE');
  expect(f.port.put).toHaveBeenCalledTimes(count);
});
it.each(['changed', 'recovered'] as const)('lost %s PUT response adopts only the retained matching version', async role => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!; let lost = false;
  put.mockImplementation(async input => { const result = await original(input); if (!lost && input.Metadata?.role === role) { lost = true; throw new Error('response lost'); } return result; });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
  expect([...f.versions.values()].flat()).toHaveLength(9); expect(f.retained().status).toBe('PASSED');
});
it('unknown overwrite with the original still current cannot blindly retry', async () => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!;
  put.mockImplementation(async input => { if (input.IfMatch) throw new Error('unknown'); return original(input); });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  const count = put.mock.calls.length;
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNKNOWN_OVERWRITE_REQUIRES_MANUAL_REVIEW');
  expect(put).toHaveBeenCalledTimes(count);
});
it('existing objects and prior/deleted history cannot be appropriated as fresh intent', async () => {
  const f = await fixture(); vi.mocked(f.port.head).mockResolvedValueOnce({ versionId: 'foreign' });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNOWNED_EXISTING_STORAGE_OBJECT');
  expect(f.port.put).not.toHaveBeenCalled();
  const fresh = await fixture(); vi.mocked(fresh.port.assertUnused).mockRejectedValueOnce(new Error('delete marker exists'));
  await expect(executeStorageAcceptance(runId, env, fresh.store, fresh.factory, clock)).rejects.toThrow(); expect(fresh.port.put).not.toHaveBeenCalled();
});
it('403 HEAD errors never become object absence or permission to create', async () => {
  const f = await fixture(); vi.mocked(f.port.head).mockRejectedValueOnce(providerError('AccessDenied', 403));
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.port.put).not.toHaveBeenCalled(); expect(f.port.assertUnused).not.toHaveBeenCalled();
});
it.each([{ versionId: 'null' }, { etag: 'unquoted' }, { bytes: 1 }, { sha256: 'wrong' }, { encryption: 'aws:kms' }, { metadata: {} }, { contentType: 'text/plain' }])('rejects changed canonical head %j before replay/overwrite/recovery', async patch => {
  const f = await fixture(), head = vi.mocked(f.port.head), original = head.getMockImplementation()!;
  head.mockImplementation(async (key, version) => { const value = await original(key, version); return value ? { ...value, ...patch } : value; });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.port.put).toHaveBeenCalledTimes(1); expect(f.retained().status).toBe('UNCONFIRMED');
});
it.each(['wrong-version', 'oversize', 'truncated', 'corrupt'])('rejects %s bodies and destroys streams without additional writes', async fault => {
  const f = await fixture(), read = vi.mocked(f.port.read), original = read.getMockImplementation()!;
  read.mockImplementationOnce(async (key, identity) => {
    const value = await original(key, identity);
    if (fault === 'wrong-version') return { ...value, versionId: 'wrong-version' };
    value.destroy(); const bytes = f.samples[0].bytes;
    const stream = Readable.from([fault === 'oversize' ? Buffer.concat([bytes, bytes]) : fault === 'truncated' ? bytes.subarray(1) : Buffer.alloc(bytes.length)]);
    f.streams.push(stream); return { ...value, body: stream, destroy: () => { stream.destroy(); } };
  });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow();
  expect(f.port.put).toHaveBeenCalledTimes(1); expect(f.streams.every(stream => stream.destroyed)).toBe(true);
});
it('retained successful results are historical and incomplete/tampered journals cause no provider work', async () => {
  const f = await fixture(); await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
  f.factory.mockClear(); f.save.mockClear();
  expect(await executeStorageAcceptance(runId, env, f.store, f.factory, clock)).toMatchObject({ evidence: 'RETAINED_SYNTHETIC_PROVIDER_RESULT' });
  expect(f.factory).not.toHaveBeenCalled(); expect(f.save).not.toHaveBeenCalled();
  const good = structuredClone(f.retained());
  for (const patch of [{ bucket: 'changed' }, { manifestBody: 'changed' }, { approvalDigest: 'changed' }, { checks: [] }, { entries: [] }]) {
    f.seed({ ...good, ...patch } as StorageJournal);
    await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow(); expect(f.factory).not.toHaveBeenCalled();
  }
});
it.each([24 * 3600000, -1])('expired/future retained intent %i performs no provider work', async delta => {
  const f = await fixture(); vi.mocked(f.port.inspect).mockRejectedValueOnce(new Error('unknown'));
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow(); f.factory.mockClear();
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, () => new Date(clock().getTime() + delta))).rejects.toThrow('STORAGE_RECOVERY_WINDOW_CLOSED');
  expect(f.factory).not.toHaveBeenCalled();
});

it.each(['original', 'changed', 'recovered'] as const)('expiry during the %s attempt-fence save blocks that PUT', async role => {
  const f = await fixture(), save = f.save.getMockImplementation()!; let elapsed = 0;
  const field = role === 'original' ? 'originalAttempted' : role === 'changed' ? 'changedAttempted' : 'recoveredAttempted';
  f.save.mockImplementation(async value => { await save(value); if (value.entries[0][field]) elapsed = 24 * 3600000; });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, () => new Date(clock().getTime() + elapsed))).rejects.toThrow('STORAGE_RECOVERY_WINDOW_CLOSED');
  expect(f.port.put).toHaveBeenCalledTimes(role === 'original' ? 0 : role === 'changed' ? 2 : 3);
  expect(f.retained().entries[0][field]).toBe(true); expect(f.retained().status).toBe('UNCONFIRMED');
});
it('expiry during initial intent save blocks provider construction', async () => {
  const f = await fixture(), save = f.save.getMockImplementation()!; let elapsed = 0;
  f.save.mockImplementation(async value => { await save(value); elapsed = 24 * 3600000; });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, () => new Date(clock().getTime() + elapsed))).rejects.toThrow('STORAGE_RECOVERY_WINDOW_CLOSED');
  expect(f.factory).not.toHaveBeenCalled(); expect(f.retained().startedAt).toBe(clock().toISOString());
});
it.each(['original', 'changed', 'recovered'] as const)('failed %s attempt-fence save blocks that PUT', async role => {
  const f = await fixture(), save = f.save.getMockImplementation()!; let failed = false;
  const field = role === 'original' ? 'originalAttempted' : role === 'changed' ? 'changedAttempted' : 'recoveredAttempted';
  f.save.mockImplementation(async value => {
    if (!failed && value.entries[0][field]) { failed = true; throw new Error('private disk failure'); }
    await save(value);
  });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(f.port.put).toHaveBeenCalledTimes(role === 'original' ? 0 : role === 'changed' ? 2 : 3);
  expect(f.retained().entries[0][field]).toBe(false);
  expect(f.port.close).toHaveBeenCalledTimes(1);
});
it.each([['ConditionalRequestConflict', 409], ['AccessDenied', 403], ['PreconditionFailed', 409], ['Unknown', 412]] as const)('conditional replay %s/%i is not treated as established rejection', async (name, status) => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!;
  put.mockImplementation(async input => { if (f.versions.has(input.Key!) && input.IfNoneMatch) throw providerError(name, status); return original(input); });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(put).toHaveBeenCalledTimes(2); expect(f.retained().entries[0].changedAttempted).toBe(false);
});
it('bounded stream timeout destroys a stalled body and blocks subsequent writes', async () => {
  vi.useFakeTimers();
  const f = await fixture(), read = vi.mocked(f.port.read), original = read.getMockImplementation()!;
  let entered!: () => void; const ready = new Promise<void>(resolve => { entered = resolve; });
  read.mockImplementationOnce(async (key, identity) => {
    const value = await original(key, identity); value.destroy();
    const body = new Readable({ read() {} }); f.streams.push(body); entered();
    return { ...value, body, destroy: () => { body.destroy(); } };
  });
  const result = expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  await ready; await vi.advanceTimersByTimeAsync(15000); await result;
  expect(f.port.put).toHaveBeenCalledTimes(1); expect(f.streams.every(stream => stream.destroyed)).toBe(true);
});
it('final verification refuses a disappeared retained original rather than reporting acceptance', async () => {
  const f = await fixture(), inspect = vi.mocked(f.port.inspect); let removed = false;
  inspect.mockImplementation(async () => {
    if (!removed && [...f.versions.values()].flat().length === 9) {
      removed = true; f.versions.set(f.samples[0].key, [f.versions.get(f.samples[0].key)!.at(-1)!]);
    }
  });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  expect(removed).toBe(true); expect(f.retained().status).toBe('UNCONFIRMED'); expect(f.retained().checks).toEqual([]);
});

async function adapterInput(): Promise<PutObjectCommandInput> {
  const sample = (await storageSamples(runId))[0];
  return { Bucket: env.STORAGE_ACCEPTANCE_BUCKET, ExpectedBucketOwner: env.STORAGE_ACCEPTANCE_ACCOUNT_ID, Key: sample.key,
    Body: sample.bytes, ContentLength: sample.bytes.length, ContentType: sample.contentType, ChecksumSHA256: sha(sample.bytes),
    ServerSideEncryption: 'AES256', CacheControl: 'private, no-store', IfNoneMatch: '*',
    Metadata: { scope: 'storage-acceptance-v1', runid: runId, kind: sample.kind, role: 'original', sha256: createHash('sha256').update(sample.bytes).digest('hex') } };
}
function adapterFixture(patch: Record<string, unknown> = {}) {
  const responses: Record<string, unknown> = {
    HeadBucketCommand: { BucketRegion: env.STORAGE_ACCEPTANCE_REGION }, GetBucketVersioningCommand: { Status: 'Enabled' },
    GetPublicAccessBlockCommand: { PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true } },
    GetBucketOwnershipControlsCommand: { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] } },
    GetBucketEncryptionCommand: { ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'AES256' } }] } },
    GetBucketNotificationConfigurationCommand: {}, GetBucketReplicationCommand: providerError('ReplicationConfigurationNotFoundError', 404),
    GetBucketLifecycleConfigurationCommand: providerError('NoSuchLifecycleConfiguration', 404), ListObjectVersionsCommand: { IsTruncated: false },
    HeadObjectCommand: providerError('NotFound', 404), ...patch,
  };
  const send = vi.spyOn(S3Client.prototype, 'send').mockImplementation(async command => {
    const response = responses[command.constructor.name]; if (response instanceof Error) throw response; return response;
  });
  return { send, port: createStorageProvider(storageConfiguration(env)) };
}
it('installed SDK adapter pins owner/region and treats only explicit absence as absent', async () => {
  const f = adapterFixture(); await f.port.inspect(); await f.port.assertUnused(`acceptance/storage/v1/${runId}/source/original`);
  expect(await f.port.head('synthetic-key')).toBeNull();
  for (const [command] of f.send.mock.calls) expect(command.input).toMatchObject({ Bucket: env.STORAGE_ACCEPTANCE_BUCKET, ExpectedBucketOwner: env.STORAGE_ACCEPTANCE_ACCOUNT_ID });
  f.port.close();
});
it.each([
  { HeadBucketCommand: { BucketRegion: 'us-east-1' } }, { GetBucketVersioningCommand: {} }, { GetBucketVersioningCommand: { Status: 'Suspended' } },
  { GetPublicAccessBlockCommand: { PublicAccessBlockConfiguration: { BlockPublicAcls: false } } },
  { GetBucketOwnershipControlsCommand: { OwnershipControls: { Rules: [{ ObjectOwnership: 'ObjectWriter' }] } } },
  { GetBucketEncryptionCommand: { ServerSideEncryptionConfiguration: { Rules: [{ ApplyServerSideEncryptionByDefault: { SSEAlgorithm: 'aws:kms' } }] } } },
  { GetBucketNotificationConfigurationCommand: { EventBridgeConfiguration: {} } },
  { GetBucketNotificationConfigurationCommand: { QueueConfigurations: [{ Id: 'external' }] } },
  { GetBucketReplicationCommand: { ReplicationConfiguration: { Rules: [] } } },
  { GetBucketLifecycleConfigurationCommand: { Rules: [{ Status: 'Enabled', NoncurrentVersionExpiration: { NoncurrentDays: 30 } }] } },
  { GetBucketLifecycleConfigurationCommand: providerError('AccessDenied', 403) },
])('SDK bucket guards reject unsafe/unproven state %j without PUTs', async patch => {
  const f = adapterFixture(patch); await expect(f.port.inspect()).rejects.toThrow();
  expect(f.send.mock.calls.some(([command]) => command.constructor.name === 'PutObjectCommand')).toBe(false); f.port.close();
});
it.each([{ IsTruncated: true }, {}, { IsTruncated: false, Versions: [{ VersionId: 'prior' }] }, { IsTruncated: false, DeleteMarkers: [{ VersionId: 'deleted' }] }])('SDK refuses prior or incomplete version history %j', async result => {
  const f = adapterFixture({ ListObjectVersionsCommand: result }); await expect(f.port.assertUnused('key')).rejects.toThrow('PREEXISTING_STORAGE_HISTORY_FORBIDDEN'); f.port.close();
});
it('SDK access errors are not swallowed and unsafe writes cannot reach transport', async () => {
  const f = adapterFixture({ HeadObjectCommand: providerError('AccessDenied', 403) });
  await expect(f.port.head('key')).rejects.toMatchObject({ name: 'AccessDenied' });
  await expect(f.port.put({ Bucket: 'production', Key: 'uploads/private', Body: Buffer.from('bad') })).rejects.toThrow('UNSAFE_STORAGE_WRITE_REQUEST');
  expect(f.send).toHaveBeenCalledTimes(1); f.port.close();
});
it.each([
  { ACL: 'public-read' }, { GrantRead: 'uri=external' }, { Tagging: 'trigger=true' }, { RequestPayer: 'requester' },
  { SSEKMSKeyId: 'external-key' }, { ObjectLockMode: 'GOVERNANCE' }, { WebsiteRedirectLocation: 'https://other.invalid' },
  { Key: `acceptance/storage/v1/${'a'.repeat(36)}/source/original` }, { ExpectedBucketOwner: '111111111111' },
  { Metadata: {} }, { ContentType: 'text/plain' }, { ContentLength: 1 }, { ChecksumSHA256: 'wrong' },
  { ServerSideEncryption: 'aws:kms' }, { CacheControl: 'public' }, { IfNoneMatch: undefined },
  { IfMatch: `"${'0'.repeat(32)}"` }, { Body: Readable.from(['not fixed synthetic bytes']) },
])('SDK write allowlist rejects unsafe input %j before transport', async patch => {
  const f = adapterFixture();
  try { await expect(f.port.put({ ...await adapterInput(), ...patch } as PutObjectCommandInput)).rejects.toThrow('UNSAFE_STORAGE_WRITE_REQUEST'); expect(f.send).not.toHaveBeenCalled(); }
  finally { f.port.close(); }
});
it('SDK rejects arbitrary bytes, extra metadata, and role/conditional mismatches', async () => {
  const f = adapterFixture(), input = await adapterInput(), body = Buffer.from('arbitrary content');
  const changedMetadata = { ...input.Metadata!, role: 'changed', sha256: createHash('sha256').update(body).digest('hex') };
  for (const patch of [
    { Body: body, ContentLength: body.length, ChecksumSHA256: sha(body), ContentType: 'application/octet-stream', Metadata: changedMetadata },
    { Metadata: { ...input.Metadata, extra: 'not allowed' } },
    { Key: input.Key!.replace('/original', '/recovered'), Metadata: { ...input.Metadata, role: 'changed' }, IfNoneMatch: undefined, IfMatch: `"${'0'.repeat(32)}"` },
    { Metadata: { ...input.Metadata, runid: randomUUID() } },
  ]) await expect(f.port.put({ ...input, ...patch })).rejects.toThrow('UNSAFE_STORAGE_WRITE_REQUEST');
  expect(f.send).not.toHaveBeenCalled(); f.port.close();
});
it('installed SDK accepts only bounded synthetic PUTs and binds GETs to exact version and ETag', async () => {
  const input = await adapterInput(), identity = { versionId: 'synthetic-version', etag: md5(input.Body as Buffer) }, body = Readable.from([input.Body]);
  const response = { VersionId: identity.versionId, ETag: identity.etag, ContentLength: input.ContentLength,
    ContentType: input.ContentType, ChecksumSHA256: input.ChecksumSHA256, ServerSideEncryption: input.ServerSideEncryption,
    CacheControl: input.CacheControl, Metadata: input.Metadata };
  const f = adapterFixture({ PutObjectCommand: response, HeadObjectCommand: response, GetObjectCommand: { ...response, Body: body } });
  try {
    expect(await f.port.put(input)).toEqual(identity); expect(await f.port.head(input.Key!, identity.versionId)).toMatchObject(identity);
    const read = await f.port.read(input.Key!, identity); read.destroy(); expect(body.destroyed).toBe(true);
    const commands = f.send.mock.calls.map(([command, options]) => { expect(options?.abortSignal).toBeDefined(); return command; });
    expect(commands[0].input).toMatchObject(input);
    expect(commands[1].input).toMatchObject({ VersionId: identity.versionId, ChecksumMode: 'ENABLED' });
    expect(commands[2].input).toMatchObject({ VersionId: identity.versionId, IfMatch: identity.etag, ChecksumMode: 'ENABLED' });
  } finally { f.port.close(); }
});
it('all three artifact roles traverse the installed PUT adapter without duplicate versions', async () => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!, adapter = adapterFixture();
  adapter.send.mockImplementation(async command => {
    expect(command.constructor.name).toBe('PutObjectCommand');
    const identity = await original(command.input as PutObjectCommandInput);
    return { VersionId: identity.versionId, ETag: identity.etag };
  });
  put.mockImplementation(input => adapter.port.put(input));
  try {
    await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
    expect(adapter.send).toHaveBeenCalledTimes(15); expect([...f.versions.values()].flat()).toHaveLength(9);
  } finally { adapter.port.close(); }
});
it('SDK configuration pins the regional HTTPS endpoint, credentials, addressing, and single-attempt policy', async () => {
  const f = adapterFixture();
  try {
    await f.port.inspect(); const client = f.send.mock.contexts[0] as S3Client;
    expect(await client.config.region()).toBe(env.STORAGE_ACCEPTANCE_REGION);
    expect(await client.config.maxAttempts()).toBe(1);
    expect(await client.config.credentials()).toMatchObject(storageConfiguration(env).credentials);
    expect(client.config.forcePathStyle).toBe(true); expect(client.config.followRegionRedirects).toBe(false);
    expect(await client.config.endpoint!()).toMatchObject({ protocol: 'https:', hostname: 's3.eu-west-2.amazonaws.com' });
  } finally { f.port.close(); }
});
it('offline preload blocks the actual SDK before external HTTP transport', async () => {
  const transport = await import('node:https'), request = vi.spyOn(transport.default, 'request');
  const port = createStorageProvider(storageConfiguration(env));
  try {
    await expect(port.inspect()).rejects.toMatchObject({ code: 'TEST_EGRESS_BLOCKED' });
    expect(request).toHaveBeenCalledTimes(1);
  } finally { port.close(); }
});
it('missing recovery object after an unknown PUT never permits a second creation', async () => {
  const f = await fixture(), put = vi.mocked(f.port.put), original = put.getMockImplementation()!;
  put.mockImplementation(async input => { if (input.Metadata?.role === 'recovered') throw new Error('unknown'); return original(input); });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  const count = put.mock.calls.length;
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('MISSING_AFTER_UNKNOWN_STORAGE_WRITE');
  expect(put).toHaveBeenCalledTimes(count);
});
it('failed canonical identity save resumes from the same durable attempted version', async () => {
  const f = await fixture(), save = f.save.getMockImplementation()!; let failed = false;
  f.save.mockImplementation(async value => { if (!failed && value.entries[0].original) { failed = true; throw new Error('lost save'); } await save(value); });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, clock)).rejects.toThrow('UNCONFIRMED');
  await executeStorageAcceptance(runId, env, f.store, f.factory, clock);
  expect([...f.versions.values()].flat()).toHaveLength(9);
});
it('expiry during final byte verification cannot produce a passed journal', async () => {
  const f = await fixture(), read = vi.mocked(f.port.read), original = read.getMockImplementation()!; let elapsed = 0;
  read.mockImplementation(async (key, identity) => {
    const value = await original(key, identity);
    if ([...f.versions.values()].flat().length === 9 && key === f.samples[0].key) elapsed = 24 * 3600000;
    return value;
  });
  await expect(executeStorageAcceptance(runId, env, f.store, f.factory, () => new Date(clock().getTime() + elapsed))).rejects.toThrow('STORAGE_RECOVERY_WINDOW_CLOSED');
  expect(f.retained().status).toBe('UNCONFIRMED'); expect(f.retained().checks).toEqual([]);
});
it('real disk persists attempt fences before mock writes and reopens exact historical evidence', async () => {
  const disk = diskRun(), f = await fixture(disk.id), put = vi.mocked(f.port.put), original = put.getMockImplementation()!;
  put.mockImplementation(async input => {
    const saved = JSON.parse(readFileSync(disk.path, 'utf8')) as StorageJournal, role = input.Metadata!.role;
    const entry = saved.entries.find(value => value.kind === input.Metadata!.kind)!;
    expect(entry[role === 'original' ? 'originalAttempted' : role === 'changed' ? 'changedAttempted' : 'recoveredAttempted']).toBe(true);
    return original(input);
  });
  await withStorageJournal(disk.id, store => executeStorageAcceptance(disk.id, env, store, f.factory, clock));
  f.factory.mockClear();
  expect(await withStorageJournal(disk.id, store => executeStorageAcceptance(disk.id, env, store, f.factory, clock))).toMatchObject({ evidence: 'RETAINED_SYNTHETIC_PROVIDER_RESULT' });
  expect(f.factory).not.toHaveBeenCalled(); await expect(readFile(`${disk.path}.lock`)).rejects.toMatchObject({ code: 'ENOENT' });
});
it.each(['null', '{}', '[]', '{truncated'])('corrupt existing disk content %s never becomes new intent', async content => {
  const disk = diskRun(), f = await fixture(disk.id); await withStorageJournal(disk.id, async () => undefined); await writeFile(disk.path, content);
  await expect(withStorageJournal(disk.id, store => executeStorageAcceptance(disk.id, env, store, f.factory, clock))).rejects.toThrow();
  expect(f.factory).not.toHaveBeenCalled(); expect(await readFile(disk.path, 'utf8')).toBe(content);
});
it('exclusive disk lock blocks overlapping work and stale locks are not stolen', async () => {
  const disk = diskRun(); let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), ready = new Promise<void>(resolve => { entered = resolve; });
  const first = withStorageJournal(disk.id, async () => { entered(); await gate; }); await ready;
  const action = vi.fn(async () => undefined);
  try { await expect(withStorageJournal(disk.id, action)).rejects.toThrow('STORAGE_RUN_LOCKED'); } finally { release(); }
  await first; expect(action).not.toHaveBeenCalled();
  await writeFile(`${disk.path}.lock`, 'offline stale');
  await expect(withStorageJournal(disk.id, action)).rejects.toThrow('STORAGE_RUN_LOCKED'); expect(await readFile(`${disk.path}.lock`, 'utf8')).toBe('offline stale');
});
it('real CLI preflight strips inherited developer configuration and remains offline', () => {
  const result = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/storage-test-acceptance.mts'], {
    env: { ...offlineTestEnvironment(), AWS_ACCESS_KEY_ID: 'inherited-production', S3_BUCKET_NAME: 'production', DATABASE_URL: 'postgresql://remote.invalid/app',
      STORAGE_ACCEPTANCE_ACCESS_KEY_ID: 'inherited-private-value' }, encoding: 'utf8', timeout: 20000,
  });
  expect(result.error).toBeUndefined(); expect(result.status, result.stderr).toBe(0); expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toMatchObject({ status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false });
  expect(result.stdout).not.toMatch(/inherited-private|inherited-production|postgresql/);
}, 25000);
it('CLI invalid execution rejects before any disk journal or provider access', () => {
  const disk = diskRun();
  const result = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/storage-test-acceptance.mts', '--execute', '--confirm-isolated-test-writes', '--run-id', disk.id], {
    env: { ...offlineTestEnvironment(), STORAGE_ACCEPTANCE_REGION: 'https://wrong.invalid' }, encoding: 'utf8', timeout: 20000,
  });
  expect(result.error).toBeUndefined(); expect(result.status).toBe(1); expect(result.stdout).toBe('');
  expect(JSON.parse(result.stderr)).toMatchObject({ status: 'NOT_ACCEPTED', errorCode: 'DEDICATED_STORAGE_REGION_REQUIRED' });
  expect(() => readFileSync(disk.path)).toThrow();
}, 25000);
