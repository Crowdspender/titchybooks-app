import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { hash as passwordHash } from 'bcryptjs';
import { PDFDocument } from 'pdf-lib';
import { z } from 'zod';
import { expectedGeometry, inspectPdf, type ArtifactKind } from '../../src/lib/pdf/artifacts';
import { parsePricingConfiguration } from '../../src/lib/marketplace/pricing/schema';
import { PERSONAL_USE_LICENSE } from '../../src/lib/marketplace/license';
import { readinessCanonicalJson, readinessHash, readinessPolicyContentDigest, requiredPolicies,
  requiredRetentionClasses, requiredTechnicalChecks, policyDependencyManifest, type ReadinessPolicyKind } from '../../src/lib/marketplace/readiness-policy';
import { verifyReadinessDeploymentInput } from '../../src/lib/marketplace/readiness-deployment';
import { evaluateScopedReadiness, type ReadinessAuthorityBundle } from '../../src/lib/marketplace/readiness-authority';
import { limits, refuse, sha256 } from './journal.mts';

/** Newly defined SANDBOX-ONLY inputs. They are not approved commercial settings,
 * real tax/processing facts, or imports from the arithmetic-only test fixture. */
export function sandboxPricing() {
  return parsePricingConfiguration({ version: 1, currency: 'GBP', maxPhysicalCopies: 1, minimumChargePence: 30,
    physical: { basePence: 100, tiersEnabled: false, tiers: [], tax: { treatment: 'ZERO_RATED', rateBps: 0 },
      commission: { kind: 'FIXED', pencePerUnit: 10 }, productionPence: 0, setupPence: 0, weightGrams: 1 },
    digital: { basePence: 100, promotionBps: 0, tax: { treatment: 'ZERO_RATED', rateBps: 0 }, commission: { kind: 'FIXED', pencePerUnit: 10 } },
    overrides: [], basketDiscount: { enabled: false, tiers: [] },
    shipping: { packagingGrams: 0, packagingCostPence: 0, tax: { kind: 'FIXED', category: { treatment: 'ZERO_RATED', rateBps: 0 } }, services: [] },
    processing: { fixedPence: 20, rateBps: 0 }, variable: { perOrderPence: 0, perTitlePence: 0, perCopyPence: 0, perDigitalLicensePence: 0 },
    profitability: { warning: { contributionPence: 0, marginBps: 0 }, hard: { contributionPence: 0, marginBps: 0 } } });
}
export function digitalPolicyContents() {
  const c = sandboxPricing();
  const component = (kind: string, content: unknown) => readinessHash({ domain: 'titchybooks:pricing-policy-component:v1', engineVersion: 1, kind, content });
  const shared = component('SHARED_ECONOMICS', { version: c.version, currency: c.currency, maximumBasketLines: 1000,
    minimumChargePence: c.minimumChargePence, processing: c.processing, perOrderPence: 0, perTitlePence: 0, profitability: c.profitability });
  const digital = component('DIGITAL_ECONOMICS', { digital: c.digital, perDigitalLicensePence: 0, overrides: [] });
  return Object.fromEntries(requiredPolicies('DIGITAL_SALES').map(kind => [kind, kind === 'DIGITAL_TERMS' ? { license: PERSONAL_USE_LICENSE }
    : kind === 'SHARED_ECONOMICS' ? { componentDigests: [shared] }
    : kind === 'DIGITAL_ECONOMICS' ? { componentDigests: [digital] }
    : { evidence: 'SYNTHETIC_ONLY', kind }])) as Record<ReadinessPolicyKind, unknown>;
}
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { Object.values(v).forEach(freeze); Object.freeze(v); }
  return v;
}
/** Entirely ephemeral signing; only public material is returned. The caller must
 * already own a separately authorized arming scope before publishing to an app. */
export function signedSyntheticTrust(runId: string, now: number, releaseDigest: string) {
  if (!z.uuid().safeParse(runId).success || !Number.isSafeInteger(now) || now < 0 || !/^[a-f0-9]{64}$/.test(releaseDigest)) refuse('INVALID_FIXTURE_BINDING');
  const key = () => {
    const k = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const publicSpki = k.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    return { ...k, publicSpki, fingerprint: sha256(Buffer.from(publicSpki, 'base64')) };
  };
  const custodians = [key(), key()], verifier = key(), scope = 'DIGITAL_SALES' as const;
  const environmentId = `synthetic-digital-${runId}`, recoveryEpoch = `synthetic-${runId}`;
  const timestamp = (offset = 0) => new Date(now + offset).toISOString(), expiry = timestamp(limits.lifetimeMs);
  const signature = (body: unknown, privateKey: ReturnType<typeof key>['privateKey']) =>
    sign('sha256', Buffer.from(readinessCanonicalJson(body)), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url');
  const custody = <T,>(body: T) => ({ body, signatures: custodians.map((k, index) => ({ custodianId: `synthetic-custodian-${index}`, signature: signature(body, k.privateKey) })) });
  const bootstrap = { environmentId, recoveryEpoch, minimumRegistryRevision: 1, minimumCheckpointSequence: 1,
    maxRegistryAgeMs: limits.lifetimeMs, maxCheckpointAgeMs: limits.lifetimeMs, maxReportAgeMs: limits.lifetimeMs, maxChallengeAgeMs: limits.lifetimeMs,
    custodians: custodians.map((k, index) => ({ custodianId: `synthetic-custodian-${index}`, publicSpki: k.publicSpki, fingerprint: k.fingerprint })) };
  const policies = digitalPolicyContents();
  const references = requiredPolicies(scope).map(kind => ({ kind, policyId: `${runId}-${kind}`, contentDigest: readinessPolicyContentDigest(environmentId, kind, policies[kind]) }));
  const expected = { environmentId, recoveryEpoch, scope, releaseDigest, targetDigest: readinessHash({ runId, kind: 'synthetic-target' }),
    dependencyDigest: readinessHash(policyDependencyManifest(scope, references)), references };
  const registry = { domain: 'titchybooks:readiness-trust-registry:v1', schema: 1, environmentId, recoveryEpoch,
    revision: 1, issuedAt: timestamp(), expiresAt: expiry,
    operators: [{ actorId: 'synthetic-commercial-admin', scopes: [scope], actions: ['COMMERCIAL_APPROVAL'] },
      { actorId: 'synthetic-launch-admin', scopes: [scope], actions: ['LAUNCH_APPROVAL'] }],
    keys: [{ keyId: 'synthetic-verifier-key', publicSpki: verifier.publicSpki, fingerprint: verifier.fingerprint,
      algorithm: 'ES256-P1363', status: 'ACTIVE', introducedRevision: 1, signingStoppedAt: null,
      verifierIdentity: 'synthetic-verifier', verifierCodeDigest: readinessHash({ verifier: 'synthetic' }),
      collectorIdentity: 'synthetic-collector', collectorCodeDigest: readinessHash({ collector: 'synthetic' }),
      targetDigests: [expected.targetDigest], scopes: [scope], notBefore: timestamp(), notAfter: expiry }] };
  const checkpoint = { domain: 'titchybooks:readiness-checkpoint:v1', schema: 1, environmentId, recoveryEpoch,
    registryRevision: 1, sequence: 1, issuedAt: timestamp(), expiresAt: expiry,
    scopes: (['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'] as const).map(s => ({ scope: s, generation: 1, launchApprovalId: s === scope ? `${runId}-launch` : null })) };
  const challenge = { id: `${runId}-challenge`, runId, nonce: randomBytes(32).toString('base64url'), environmentId, recoveryEpoch,
    scope, generation: 1, targetDigest: expected.targetDigest, releaseDigest, dependencyDigest: expected.dependencyDigest,
    registryRevision: 1, verifierIdentity: 'synthetic-verifier', issuedAt: timestamp(), expiresAt: expiry };
  const body = { domain: 'titchybooks:readiness-technical-receipt:v1', schema: 1, serialization: 'titchybooks-canonical-json-v1',
    algorithm: 'ES256-P1363', reportId: `${runId}-report`, runId, challengeId: challenge.id, nonce: challenge.nonce,
    environmentId, recoveryEpoch, scope, generation: 1, targetDigest: expected.targetDigest, releaseDigest,
    dependencyDigest: expected.dependencyDigest, registryRevision: 1, keyId: 'synthetic-verifier-key', verifierIdentity: 'synthetic-verifier',
    verifierCodeDigest: registry.keys[0].verifierCodeDigest, collectorIdentity: 'synthetic-collector', collectorCodeDigest: registry.keys[0].collectorCodeDigest,
    evidenceManifestDigest: readinessHash({ runId, evidence: 'SYNTHETIC_ONLY' }), issuedAt: timestamp(), expiresAt: expiry,
    checks: requiredTechnicalChecks(scope).map(kind => ({ kind, result: 'PASS', observationDigest: readinessHash({ kind, evidence: 'SYNTHETIC_ONLY' }) })),
    retention: requiredRetentionClasses(scope).map(c => ({ class: c, populationCount: 1, testedCount: 1, coverage: 'FULL',
      manifestDigest: readinessHash({ c, runId }), observationDigest: readinessHash({ c, fixture: true }), retrieval: 'PASS', restore: 'PASS' })), exceptions: [] };
  const receipt = { body, signature: signature(body, verifier.privateKey) };
  const commercial = { id: `${runId}-commercial`, manifestId: `${runId}-manifest`, ...expected, actorId: 'synthetic-commercial-admin',
    approvedAt: timestamp(), expiresAt: expiry, reason: 'TEST-TRUST synthetic judgment, not commercial approval' };
  // Approval schemas do not include policy references; only the manifest does.
  const { references: omittedReferences, ...approval } = commercial;
  void omittedReferences;
  const bundle: ReadinessAuthorityBundle = JSON.parse(JSON.stringify({ manifest: { id: approval.manifestId, ...expected }, challenge, receipt,
    commercial: approval, launch: { ...approval, id: `${runId}-launch`, generation: 1, commercialApprovalId: approval.id,
      receiptId: body.reportId, receiptDigest: readinessHash(receipt), actorId: 'synthetic-launch-admin', reason: 'TEST-TRUST synthetic launch' }, revokedLaunchApprovalIds: [] }));
  const input = { bootstrap, registry: custody(registry), checkpoint: custody(checkpoint), expected: [expected] };
  const authority = verifyReadinessDeploymentInput(input, now);
  if (!authority || !evaluateScopedReadiness(bundle, expected, authority.trust, now).ready) refuse('SYNTHETIC_TRUST_REJECTED');
  return freeze({ evidence: 'TEST-TRUST' as const, input, bundle, policies, expiresAt: now + limits.lifetimeMs });
}
export async function syntheticIdentities() {
  return Promise.all(['buyer', 'author', 'outsider', 'admin'].map(async name => {
    const password = randomBytes(24).toString('base64url');
    return { id: `synthetic-${name}`, email: `${name}@example.invalid`, role: name === 'admin' ? 'ADMIN' : 'USER',
      password, passwordHash: await passwordHash(password, 10) };
  }));
}
export async function syntheticPdf(kind: ArtifactKind) {
  const geometry = expectedGeometry(kind), pdf = await PDFDocument.create();
  pdf.setCreationDate(new Date('2026-01-01T00:00:00.000Z')); pdf.setModificationDate(new Date('2026-01-01T00:00:00.000Z'));
  for (let page = 0; page < geometry.pageCount; page++) pdf.addPage([geometry.widthPt, geometry.heightPt]).drawText(`Synthetic digital rehearsal - ${page + 1}`, { x: 12, y: 20, size: 7 });
  const bytes = Buffer.from(await pdf.save()), inspection = await inspectPdf(bytes);
  if (inspection.pageCount !== geometry.pageCount) refuse('SYNTHETIC_PDF_REJECTED');
  return { bytes, sha256: sha256(bytes), inspection };
}
