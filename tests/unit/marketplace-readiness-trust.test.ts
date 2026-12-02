import { describe, expect, it } from 'vitest';
import { readinessCanonicalJson, readinessHash } from '@/lib/marketplace/readiness-policy';
import { governedScopeCheckpoint, ReadinessTrustError, requireReadinessIngestionIdentity,
  verifiedReceiptRecord, verifyReadinessGovernance, verifyReadinessReceipt,
  type VerifiedReadinessReceipt, type VerifiedReadinessTrust } from '@/lib/marketplace/readiness-trust';
import { readinessFixture, syntheticReadinessKey, syntheticReadinessSignature } from '../fixtures/readiness';

const rejected = { code: 'READINESS_TRUST_REJECTED' };
describe('readiness canonical serialization', () => {
  it('sorts object keys, preserves Unicode and binds array order', () => {
    expect(readinessCanonicalJson({ z: ['Émilie', 3], a: 'für' })).toBe('{"a":"für","z":["Émilie",3]}');
    expect(readinessHash({ b: 2, a: 1 })).toBe(readinessHash({ a: 1, b: 2 }));
    expect(readinessHash([1, 2])).not.toBe(readinessHash([2, 1]));
  });
  it.each([undefined, NaN, Infinity, 0.5, 9007199254740992, new Date(), '\uD800', '\uDC00',
    { omitted: undefined }, new Array(2), { nested: () => true }, '\u0000', { 'é': 1 }])('rejects noncanonical value %j', value => {
    expect(() => readinessCanonicalJson(value)).toThrow();
  });
  it('counts UTF-8 bytes and punctuation while encoding instead of after allocation', () => {
    expect(readinessCanonicalJson('x'.repeat(65534))).toHaveLength(65536);
    expect(() => readinessCanonicalJson('x'.repeat(65535))).toThrow('size limit');
    expect(() => readinessCanonicalJson({ a: '🙂'.repeat(21844) })).toThrow('size limit');
  });
  it('rejects excessive nesting, size, symbols, accessors and object coercion', () => {
    let nested: unknown = {};
    for (let i = 0; i < 20; i++) nested = { nested };
    for (const raw of [nested, { a: 'x'.repeat(65536) }, { [Symbol('hidden')]: 1 },
      { get a() { throw new Error('accessor invoked'); } }, { toJSON: () => ({ valid: true }) }]) {
      expect(() => readinessCanonicalJson(raw)).toThrow();
    }
    expect(readinessCanonicalJson('🙂')).toBe('"🙂"');
    const accessor = [1]; Object.defineProperty(accessor, '0', { get() { throw new Error('array accessor invoked'); } });
    expect(() => readinessCanonicalJson(accessor)).toThrow('Invalid readiness JSON array');
  });
});

describe('independently governed public trust', () => {
  it('requires two pinned custodians for registry and checkpoint', () => {
    const f = readinessFixture();
    const registry = f.signCustody(f.registry), checkpoint = f.signCustody(f.checkpoint);
    expect(governedScopeCheckpoint(f.trust(), 'DIGITAL_SALES', f.now)).toMatchObject({ launchApprovalId: 'launch-1' });
    expect(() => verifyReadinessGovernance({ ...registry, signatures: registry.signatures.slice(0, 1) }, checkpoint, f.bootstrap, f.now)).toThrow(ReadinessTrustError);
    expect(() => verifyReadinessGovernance(registry, { ...checkpoint, signatures: checkpoint.signatures.slice(0, 1) }, f.bootstrap, f.now)).toThrow(ReadinessTrustError);
    expect(() => verifyReadinessGovernance({ ...registry, signatures: [registry.signatures[0], registry.signatures[0]] }, checkpoint, f.bootstrap, f.now)).toThrow(ReadinessTrustError);
  });
  it('does not let different names for the same custodian key count as independence', () => {
    const f = readinessFixture();
    f.bootstrap.custodians[1] = { ...f.bootstrap.custodians[0], custodianId: 'another-name' };
    expect(() => f.trust()).toThrow(ReadinessTrustError);
  });
  it('rejects a self-registered signer, swapped public key, wrong curve and custody/signer key sharing', () => {
    for (const mode of ['unapproved', 'fingerprint', 'curve', 'custodian'] as const) {
      const f = readinessFixture();
      const key = mode === 'custodian' ? f.custodians[0] : syntheticReadinessKey(mode === 'curve' ? 'secp384r1' : undefined);
      if (mode === 'unapproved') {
        const receipt = { body: f.receiptBody, signature: syntheticReadinessSignature(f.receiptBody, key.privateKey) };
        expect(() => verifyReadinessReceipt(receipt, f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
      } else {
        f.registry.keys[0].publicSpki = key.publicSpki;
        if (mode !== 'fingerprint') f.registry.keys[0].fingerprint = key.fingerprint;
        expect(() => f.trust()).toThrow(ReadinessTrustError);
      }
    }
  });
  it.each(['environment', 'epoch', 'registry-floor', 'checkpoint-floor', 'checkpoint-registry', 'duplicate-scope', 'stale', 'future', 'overlong'])('fails closed for %s trust', mode => {
    const f = readinessFixture();
    if (mode === 'environment') f.registry.environmentId = 'other-environment';
    if (mode === 'epoch') f.checkpoint.recoveryEpoch = 'old-recovery';
    if (mode === 'registry-floor') f.bootstrap.minimumRegistryRevision = 3;
    if (mode === 'checkpoint-floor') f.bootstrap.minimumCheckpointSequence = 11;
    if (mode === 'checkpoint-registry') f.checkpoint.registryRevision = 1;
    if (mode === 'duplicate-scope') f.checkpoint.scopes[1] = f.checkpoint.scopes[0];
    if (mode === 'stale') f.registry.expiresAt = f.iso(0);
    if (mode === 'future') f.checkpoint.issuedAt = f.iso(1);
    if (mode === 'overlong') f.registry.expiresAt = f.iso(100000);
    expect(() => f.trust()).toThrow(ReadinessTrustError);
  });
  it('rejects tampering, extra fields and forged verified-trust objects', () => {
    const f = readinessFixture(), registry = f.signCustody(f.registry);
    registry.body = { ...f.registry, revision: 3 };
    expect(() => verifyReadinessGovernance(registry, f.signCustody(f.checkpoint), f.bootstrap, f.now)).toThrow(ReadinessTrustError);
    expect(() => verifyReadinessGovernance({ ...f.signCustody(f.registry), verified: true }, f.signCustody(f.checkpoint), f.bootstrap, f.now)).toThrow(ReadinessTrustError);
    expect(() => governedScopeCheckpoint({} as VerifiedReadinessTrust, 'DIGITAL_SALES', f.now)).toThrow(ReadinessTrustError);
  });
});

describe('typed technical receipts', () => {
  it.each(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'] as const)('accepts complete synthetic %s coverage without claiming full restore from sampling', scope => {
    const f = readinessFixture(scope);
    const receipt = verifyReadinessReceipt(f.receipt, f.challenge, f.trust(), f.now);
    const record = verifiedReceiptRecord(receipt, f.now);
    expect(record.receiptDigest).toBe(readinessHash(f.receipt));
    expect(record.envelope.body.retention.every(item => item.coverage === 'SAMPLED')).toBe(true);
    expect(requireReadinessIngestionIdentity(receipt, 'verifier-workload', f.now)).toEqual(record);
    expect(() => requireReadinessIngestionIdentity(receipt, 'marketplace-admin', f.now)).toThrow();
    expect(Object.isFrozen(record.envelope.body.retention)).toBe(true);
  });
  it.each(['challengeId', 'runId', 'nonce', 'environmentId', 'recoveryEpoch', 'scope', 'generation',
    'targetDigest', 'releaseDigest', 'dependencyDigest', 'registryRevision', 'keyId',
    'verifierIdentity', 'verifierCodeDigest', 'collectorIdentity', 'collectorCodeDigest'] as const)('rejects a correctly signed wrong %s', field => {
    const f = readinessFixture();
    const body = structuredClone(f.receiptBody);
    if (field === 'generation' || field === 'registryRevision') body[field] += 1;
    else if (field === 'scope') body.scope = 'PHYSICAL_SALES';
    else if (field.endsWith('Digest')) (body[field] as string) = 'f'.repeat(64);
    else if (field === 'nonce') body.nonce = Buffer.alloc(32, 5).toString('base64url');
    else (body[field] as string) = 'wrong-identity';
    expect(() => verifyReadinessReceipt(f.signReceipt(body), f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
  });
  it('rejects unsigned journals, booleans, edited observations and unknown algorithms', () => {
    const f = readinessFixture();
    for (const raw of [{ verified: true }, { storageRetentionVerified: true }, f.receiptBody,
      { ...f.receipt, body: { ...f.receiptBody, verified: true } },
      { ...f.receipt, body: { ...f.receiptBody, algorithm: 'HS256' } },
      { ...f.receipt, signature: 'a'.repeat(86) },
      { ...f.receipt, body: { ...f.receiptBody, evidenceManifestDigest: 'a'.repeat(64) } }]) {
      expect(() => verifyReadinessReceipt(raw, f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
    }
  });
  it.each(['missing-class', 'duplicate-class', 'missing-check', 'duplicate-check', 'partial-full', 'bad-count', 'exceptions'])('rejects %s even when signed by an approved key', mode => {
    const f = readinessFixture(), body = structuredClone(f.receiptBody);
    if (mode === 'missing-class') body.retention.pop();
    if (mode === 'duplicate-class') body.retention[1] = body.retention[0];
    if (mode === 'missing-check') body.checks.pop();
    if (mode === 'duplicate-check') body.checks[1] = body.checks[0];
    if (mode === 'partial-full') body.retention[0].coverage = 'FULL';
    if (mode === 'bad-count') body.retention[0].testedCount = 20;
    if (mode === 'exceptions') body.exceptions.push('unresolved restore');
    expect(() => verifyReadinessReceipt(f.signReceipt(body), f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
  });
  it('revalidates freshness, rejects expired/future receipts and cannot mint objects by copying verification results', () => {
    const f = readinessFixture(), trust = f.trust();
    const receipt = verifyReadinessReceipt(f.receipt, f.challenge, trust, f.now);
    expect(() => verifiedReceiptRecord(receipt, f.now + 20000)).toThrow(ReadinessTrustError);
    expect(() => verifiedReceiptRecord({ ...receipt } as VerifiedReadinessReceipt, f.now)).toThrow(ReadinessTrustError);
    expect(() => verifiedReceiptRecord({} as VerifiedReadinessReceipt, f.now)).toThrow(ReadinessTrustError);
    for (const issuedAt of [f.iso(1), f.iso(-3000)]) {
      expect(() => verifyReadinessReceipt(f.signReceipt({ ...f.receiptBody, issuedAt }), f.challenge, trust, f.now)).toThrow(ReadinessTrustError);
    }
    expect(() => governedScopeCheckpoint(trust, 'DIGITAL_SALES', f.now + 50000)).toThrow(ReadinessTrustError);
  });
  it('preserves old public verification during routine rotation but refuses new ingestion by a retired signer', () => {
    const f = readinessFixture();
    f.registry.revision = 3; f.checkpoint.registryRevision = 3;
    f.registry.keys[0].status = 'RETIRED'; f.registry.keys[0].signingStoppedAt = f.iso(-500);
    const receipt = verifyReadinessReceipt(f.receipt, f.challenge, f.trust(), f.now);
    expect(verifiedReceiptRecord(receipt, f.now).envelope.body.registryRevision).toBe(2);
    expect(() => requireReadinessIngestionIdentity(receipt, 'verifier-workload', f.now)).toThrow();
    expect(() => verifyReadinessReceipt(f.signReceipt({ ...f.receiptBody, issuedAt: f.iso(-100) }), f.challenge, f.trust(), f.now)).toThrow();
  });
  it('retains valid evidence past its ingestion challenge while refusing late fresh ingestion', () => {
    const f = readinessFixture();
    f.bootstrap.maxReportAgeMs = 60000;
    const envelope = f.signReceipt({ ...f.receiptBody, expiresAt: f.iso(40000) });
    const trust = f.trust();
    const proof = verifyReadinessReceipt(envelope, f.challenge, trust, f.now + 25000);
    expect(verifiedReceiptRecord(proof, f.now + 25000).receiptDigest).toBe(readinessHash(envelope));
    expect(() => requireReadinessIngestionIdentity(proof, 'verifier-workload', f.now + 25000)).toThrow();
  });
  it('rejects compromised keys and reports predating signer registration', () => {
    const f = readinessFixture();
    f.registry.keys[0].status = 'COMPROMISED'; f.registry.keys[0].signingStoppedAt = f.iso(-500);
    expect(() => verifyReadinessReceipt(f.receipt, f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
    f.registry.keys[0].status = 'ACTIVE'; f.registry.keys[0].signingStoppedAt = null;
    f.registry.revision = 3; f.checkpoint.registryRevision = 3; f.registry.keys[0].introducedRevision = 3;
    expect(() => verifyReadinessReceipt(f.receipt, f.challenge, f.trust(), f.now)).toThrow(ReadinessTrustError);
  });
  it('redacts rejection details', () => {
    const f = readinessFixture();
    try { verifyReadinessReceipt({ secret: 'must-not-appear' }, f.challenge, f.trust(), f.now); }
    catch (error) { expect(error).toMatchObject(rejected); expect(String(error)).not.toContain('must-not-appear'); }
  });
});
