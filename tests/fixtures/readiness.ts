import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { policyDependencyManifest, readinessCanonicalJson, readinessHash, readinessPolicyContentDigest, requiredPolicies,
  requiredRetentionClasses, requiredTechnicalChecks, type ReadinessPolicyKind, type ReadinessScope } from '@/lib/marketplace/readiness-policy';
import { verifyReadinessGovernance, type ReadinessBootstrap, type ReadinessCheckpoint,
  type ReadinessRegistry, type ReadinessReceiptEnvelope } from '@/lib/marketplace/readiness-trust';
import type { ReadinessAuthorityBundle, ReadinessExpectedAuthority } from '@/lib/marketplace/readiness-authority';

// Synthetic, ephemeral signing keys exist only in test memory. No keys are read,
// persisted, registered, or exported to any application/runtime configuration.
export function syntheticReadinessKey(curve = 'prime256v1') {
  const keys = generateKeyPairSync('ec', { namedCurve: curve });
  const bytes = keys.publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey: keys.privateKey, publicSpki: bytes.toString('base64'),
    fingerprint: createHash('sha256').update(bytes).digest('hex') };
}
export function syntheticReadinessSignature(body: unknown, key: KeyObject) {
  return sign('sha256', Buffer.from(readinessCanonicalJson(body)),
    { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
}
export function readinessFixture(scope: ReadinessScope = 'DIGITAL_SALES',
  policyContents: Partial<Record<ReadinessPolicyKind, unknown>> = {}) {
  const now = Date.parse('2026-01-01T12:00:00.000Z');
  const iso = (offset: number) => new Date(now + offset).toISOString();
  const custodians = [syntheticReadinessKey(), syntheticReadinessKey()];
  const verifier = syntheticReadinessKey();
  const bootstrap: ReadinessBootstrap = {
    environmentId: 'synthetic-local', recoveryEpoch: 'synthetic-recovery-2',
    minimumRegistryRevision: 2, minimumCheckpointSequence: 10,
    maxRegistryAgeMs: 60000, maxCheckpointAgeMs: 60000, maxReportAgeMs: 30000, maxChallengeAgeMs: 30000,
    custodians: custodians.map((key, i) => ({ custodianId: `custodian-${i + 1}`,
      publicSpki: key.publicSpki, fingerprint: key.fingerprint })),
  };
  const references = requiredPolicies(scope).map(kind => ({ kind, policyId: `policy-${kind}`,
    contentDigest: Object.hasOwn(policyContents, kind) ? readinessPolicyContentDigest(bootstrap.environmentId, kind, policyContents[kind])
      : readinessHash({ kind, synthetic: true }) }));
  const expected: ReadinessExpectedAuthority = { environmentId: bootstrap.environmentId,
    recoveryEpoch: bootstrap.recoveryEpoch, scope, targetDigest: readinessHash({ target: 'synthetic', scope }),
    releaseDigest: readinessHash({ release: 'synthetic' }),
    dependencyDigest: readinessHash(policyDependencyManifest(scope, references)), references };
  const registry: ReadinessRegistry = {
    domain: 'titchybooks:readiness-trust-registry:v1', schema: 1,
    environmentId: bootstrap.environmentId, recoveryEpoch: bootstrap.recoveryEpoch,
    revision: 2, issuedAt: iso(-3000), expiresAt: iso(50000),
    operators: [
      { actorId: 'synthetic-commercial-admin', scopes: [scope], actions: ['COMMERCIAL_APPROVAL'] },
      { actorId: 'synthetic-launch-admin', scopes: [scope], actions: ['LAUNCH_APPROVAL'] },
      { actorId: 'synthetic-revoker', scopes: [scope], actions: ['REVOCATION'] },
    ],
    keys: [{ keyId: 'verifier-key-1', publicSpki: verifier.publicSpki, fingerprint: verifier.fingerprint,
      algorithm: 'ES256-P1363', status: 'ACTIVE', introducedRevision: 2, signingStoppedAt: null,
      verifierIdentity: 'verifier-workload', verifierCodeDigest: readinessHash({ verifierCode: 1 }),
      collectorIdentity: 'collector-workload', collectorCodeDigest: readinessHash({ collectorCode: 1 }),
      targetDigests: [expected.targetDigest], scopes: [scope], notBefore: iso(-10000), notAfter: iso(60000) }],
  };
  const checkpoint: ReadinessCheckpoint = {
    domain: 'titchybooks:readiness-checkpoint:v1', schema: 1,
    environmentId: bootstrap.environmentId, recoveryEpoch: bootstrap.recoveryEpoch,
    registryRevision: 2, sequence: 10, issuedAt: iso(-3000), expiresAt: iso(50000),
    scopes: (['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'] as const).map(value => ({
      scope: value, generation: 5, launchApprovalId: value === scope ? 'launch-1' : null })),
  };
  const challenge = { id: 'challenge-1', runId: 'run-1', nonce: randomBytes(32).toString('base64url'),
    environmentId: expected.environmentId, recoveryEpoch: expected.recoveryEpoch, scope,
    generation: 5, targetDigest: expected.targetDigest, releaseDigest: expected.releaseDigest,
    dependencyDigest: expected.dependencyDigest, registryRevision: 2,
    verifierIdentity: 'verifier-workload', issuedAt: iso(-2000), expiresAt: iso(20000) };
  const receiptBody: ReadinessReceiptEnvelope['body'] = {
    domain: 'titchybooks:readiness-technical-receipt:v1', schema: 1,
    serialization: 'titchybooks-canonical-json-v1', algorithm: 'ES256-P1363',
    reportId: 'report-1', runId: challenge.runId, challengeId: challenge.id, nonce: challenge.nonce,
    environmentId: expected.environmentId, recoveryEpoch: expected.recoveryEpoch, scope,
    generation: 5, targetDigest: expected.targetDigest, releaseDigest: expected.releaseDigest,
    dependencyDigest: expected.dependencyDigest, registryRevision: 2,
    keyId: 'verifier-key-1', verifierIdentity: 'verifier-workload',
    verifierCodeDigest: registry.keys[0].verifierCodeDigest, collectorIdentity: 'collector-workload',
    collectorCodeDigest: registry.keys[0].collectorCodeDigest,
    evidenceManifestDigest: readinessHash({ syntheticObservations: 1 }), issuedAt: iso(-1000), expiresAt: iso(20000),
    checks: requiredTechnicalChecks(scope).map(kind => ({ kind, result: 'PASS', observationDigest: readinessHash({ kind }) })),
    retention: requiredRetentionClasses(scope).map(value => ({ class: value, populationCount: 10, testedCount: 2,
      coverage: 'SAMPLED', manifestDigest: readinessHash({ class: value }), observationDigest: readinessHash({ restored: value }),
      retrieval: 'PASS', restore: 'PASS' })), exceptions: [],
  };
  const signReceipt = (body: ReadinessReceiptEnvelope['body'] = receiptBody): ReadinessReceiptEnvelope => ({
    body: structuredClone(body), signature: syntheticReadinessSignature(body, verifier.privateKey) });
  const signCustody = (body: unknown) => ({ body: structuredClone(body), signatures: custodians.map((key, i) => ({
    custodianId: `custodian-${i + 1}`, signature: syntheticReadinessSignature(body, key.privateKey) })) });
  const trust = () => verifyReadinessGovernance(signCustody(registry), signCustody(checkpoint), bootstrap, now);
  const receipt = signReceipt();
  const commercial = { id: 'commercial-1', manifestId: 'manifest-1', environmentId: expected.environmentId,
    recoveryEpoch: expected.recoveryEpoch, scope, targetDigest: expected.targetDigest, releaseDigest: expected.releaseDigest,
    dependencyDigest: expected.dependencyDigest, actorId: 'synthetic-commercial-admin',
    approvedAt: iso(-1500), expiresAt: iso(20000), reason: 'Synthetic commercial judgment, not technical evidence' };
  const bundle: ReadinessAuthorityBundle = {
    manifest: { id: 'manifest-1', ...expected }, challenge, receipt, commercial,
    launch: { id: 'launch-1', manifestId: commercial.manifestId, environmentId: expected.environmentId,
      recoveryEpoch: expected.recoveryEpoch, scope, targetDigest: expected.targetDigest, releaseDigest: expected.releaseDigest,
      dependencyDigest: expected.dependencyDigest, generation: 5, commercialApprovalId: commercial.id,
      receiptId: receipt.body.reportId, receiptDigest: readinessHash(receipt), actorId: 'synthetic-launch-admin',
      approvedAt: iso(-500), expiresAt: iso(20000), reason: 'Synthetic scoped launch review' }, revokedLaunchApprovalIds: [],
  };
  return { now, iso, bootstrap, registry, checkpoint, challenge, receiptBody, receipt, expected, bundle,
    custodians, verifier, signReceipt, signCustody, trust };
}
