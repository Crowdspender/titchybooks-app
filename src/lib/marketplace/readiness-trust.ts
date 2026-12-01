import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { z } from 'zod';
import {
  readinessCanonicalJson, readinessDigest, readinessHash, readinessIdentity, readinessScopeSchema,
  readinessTechnicalCheckSchema, requiredRetentionClasses, requiredTechnicalChecks, retentionClassSchema,
} from './readiness-policy';

const timestamp = z.string().datetime({ precision: 3, offset: false });
const counter = z.number().int().positive().max(2_147_483_647);
const base64Signature = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
const publicSpki = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).max(1024);
const custodySignature = z.object({ custodianId: readinessIdentity, signature: base64Signature }).strict();
const validity = { issuedAt: timestamp, expiresAt: timestamp };
const targetBinding = {
  environmentId: readinessIdentity, recoveryEpoch: readinessIdentity,
  scope: readinessScopeSchema, generation: counter,
  targetDigest: readinessDigest, releaseDigest: readinessDigest, dependencyDigest: readinessDigest,
};
const verifierKeySchema = z.object({
  keyId: readinessIdentity, publicSpki, fingerprint: readinessDigest,
  algorithm: z.literal('ES256-P1363'), status: z.enum(['ACTIVE', 'RETIRED', 'COMPROMISED']),
  introducedRevision: counter, signingStoppedAt: timestamp.nullable(),
  verifierIdentity: readinessIdentity, verifierCodeDigest: readinessDigest,
  collectorIdentity: readinessIdentity, collectorCodeDigest: readinessDigest,
  targetDigests: z.array(readinessDigest).min(1).max(20),
  scopes: z.array(readinessScopeSchema).min(1).max(3),
  notBefore: timestamp, notAfter: timestamp,
}).strict();
export const readinessRegistrySchema = z.object({
  domain: z.literal('titchybooks:readiness-trust-registry:v1'), schema: z.literal(1),
  environmentId: readinessIdentity, recoveryEpoch: readinessIdentity,
  revision: counter, ...validity, keys: z.array(verifierKeySchema).min(1).max(100),
  operators: z.array(z.object({ actorId: readinessIdentity, scopes: z.array(readinessScopeSchema).min(1).max(3),
    actions: z.array(z.enum(['COMMERCIAL_APPROVAL', 'LAUNCH_APPROVAL', 'REVOCATION'])).min(1).max(3) }).strict()).max(100),
}).strict();
export const readinessCheckpointSchema = z.object({
  domain: z.literal('titchybooks:readiness-checkpoint:v1'), schema: z.literal(1),
  environmentId: readinessIdentity, recoveryEpoch: readinessIdentity,
  registryRevision: counter, sequence: counter, ...validity,
  scopes: z.array(z.object({ scope: readinessScopeSchema, generation: counter,
    launchApprovalId: readinessIdentity.nullable() }).strict()).length(3),
}).strict();
const registryEnvelopeSchema = z.object({ body: readinessRegistrySchema,
  signatures: z.array(custodySignature).min(2).max(10) }).strict();
const checkpointEnvelopeSchema = z.object({ body: readinessCheckpointSchema,
  signatures: z.array(custodySignature).min(2).max(10) }).strict();

/** Must come from independent deployment/custody configuration, never a database
 * restore, administrator input, an uploaded report, or a self-registration API.
 * No default identities, freshness intervals, checkpoint floors, or epochs. */
export const readinessBootstrapSchema = z.object({
  environmentId: readinessIdentity, recoveryEpoch: readinessIdentity,
  minimumRegistryRevision: counter, minimumCheckpointSequence: counter,
  maxRegistryAgeMs: counter, maxCheckpointAgeMs: counter, maxReportAgeMs: counter, maxChallengeAgeMs: counter,
  custodians: z.array(z.object({ custodianId: readinessIdentity, publicSpki,
    fingerprint: readinessDigest }).strict()).min(2).max(10),
}).strict();
export type ReadinessBootstrap = z.infer<typeof readinessBootstrapSchema>;
export type ReadinessRegistry = z.infer<typeof readinessRegistrySchema>;
export type ReadinessCheckpoint = z.infer<typeof readinessCheckpointSchema>;
export class ReadinessTrustError extends Error {
  readonly code = 'READINESS_TRUST_REJECTED';
  constructor() { super('Readiness evidence is missing, stale, or does not match its governed authority.'); }
}
function reject(): never { throw new ReadinessTrustError(); }
function check(value: unknown): asserts value { if (!value) reject(); }
function fresh(issuedAt: string, expiresAt: string, now: number, maxAge: number) {
  const issued = Date.parse(issuedAt), expiry = Date.parse(expiresAt);
  check(Number.isSafeInteger(now) && Number.isFinite(issued) && Number.isFinite(expiry) &&
    issued <= now && now < expiry && expiry > issued && expiry - issued <= maxAge && now - issued <= maxAge);
}
function p256PublicKey(spki: string, fingerprint: string) {
  const bytes = Buffer.from(spki, 'base64');
  check(bytes.toString('base64') === spki && createHash('sha256').update(bytes).digest('hex') === fingerprint);
  const key = createPublicKey({ key: bytes, format: 'der', type: 'spki' });
  check(key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1');
  return key;
}
function signed(body: unknown, signature: string, spki: string, fingerprint: string) {
  const bytes = Buffer.from(base64Signature.parse(signature), 'base64url');
  check(bytes.length === 64 && bytes.toString('base64url') === signature);
  check(verify('sha256', Buffer.from(readinessCanonicalJson(body), 'utf8'),
    { key: p256PublicKey(spki, fingerprint), dsaEncoding: 'ieee-p1363' }, bytes));
}
function checkCustody(body: unknown, signatures: z.infer<typeof custodySignature>[], bootstrap: ReadinessBootstrap) {
  check(new Set(signatures.map(item => item.custodianId)).size === signatures.length);
  for (const item of signatures) {
    const anchor = bootstrap.custodians.find(key => key.custodianId === item.custodianId);
    check(anchor);
    signed(body, item.signature, anchor.publicSpki, anchor.fingerprint);
  }
  check(signatures.length >= 2);
}
function immutable<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) immutable(child);
    Object.freeze(value);
  }
  return value;
}
function bounded<T>(schema: z.ZodType<T>, raw: unknown): T {
  readinessCanonicalJson(raw);
  return schema.parse(raw);
}

const trustBrand: unique symbol = Symbol('ReadinessVerifiedTrust');
export interface VerifiedReadinessTrust { readonly [trustBrand]: true }
const trusted = new WeakMap<VerifiedReadinessTrust, {
  registry: ReadinessRegistry; checkpoint: ReadinessCheckpoint; bootstrap: ReadinessBootstrap;
}>();
function trustData(trust: VerifiedReadinessTrust, now: number) {
  const data = trusted.get(trust);
  check(data);
  fresh(data.registry.issuedAt, data.registry.expiresAt, now, data.bootstrap.maxRegistryAgeMs);
  fresh(data.checkpoint.issuedAt, data.checkpoint.expiresAt, now, data.bootstrap.maxCheckpointAgeMs);
  return data;
}

/** Public-key verification only. Nothing in this module signs, fetches a provider,
 * accesses credentials, promotes a local journal, or grants an admin override. */
export function verifyReadinessGovernance(registryRaw: unknown, checkpointRaw: unknown,
  bootstrapRaw: ReadinessBootstrap, now: number): VerifiedReadinessTrust {
  try {
    const bootstrap = bounded(readinessBootstrapSchema, bootstrapRaw);
    check(new Set(bootstrap.custodians.map(key => key.custodianId)).size === bootstrap.custodians.length &&
      new Set(bootstrap.custodians.map(key => key.fingerprint)).size === bootstrap.custodians.length);
    const registry = bounded(registryEnvelopeSchema, registryRaw);
    const checkpoint = bounded(checkpointEnvelopeSchema, checkpointRaw);
    checkCustody(registry.body, registry.signatures, bootstrap);
    checkCustody(checkpoint.body, checkpoint.signatures, bootstrap);
    for (const body of [registry.body, checkpoint.body]) {
      check(body.environmentId === bootstrap.environmentId && body.recoveryEpoch === bootstrap.recoveryEpoch);
    }
    check(registry.body.revision >= bootstrap.minimumRegistryRevision &&
      checkpoint.body.registryRevision === registry.body.revision &&
      checkpoint.body.sequence >= bootstrap.minimumCheckpointSequence);
    check(new Set(checkpoint.body.scopes.map(item => item.scope)).size === 3);
    check(new Set(registry.body.keys.map(key => key.keyId)).size === registry.body.keys.length &&
      new Set(registry.body.keys.map(key => key.fingerprint)).size === registry.body.keys.length);
    check(new Set(registry.body.operators.map(operator => operator.actorId)).size === registry.body.operators.length);
    for (const operator of registry.body.operators) {
      check(new Set(operator.scopes).size === operator.scopes.length && new Set(operator.actions).size === operator.actions.length);
    }
    for (const key of registry.body.keys) {
      p256PublicKey(key.publicSpki, key.fingerprint);
      check(!bootstrap.custodians.some(anchor => anchor.fingerprint === key.fingerprint));
      check(key.verifierIdentity !== key.collectorIdentity && Date.parse(key.notBefore) < Date.parse(key.notAfter) &&
        key.introducedRevision <= registry.body.revision &&
        (key.status === 'ACTIVE' ? key.signingStoppedAt === null : key.signingStoppedAt !== null) &&
        new Set(key.scopes).size === key.scopes.length && new Set(key.targetDigests).size === key.targetDigests.length);
    }
    const result = Object.freeze({ [trustBrand]: true as const });
    trusted.set(result, immutable({ registry: registry.body, checkpoint: checkpoint.body, bootstrap }));
    trustData(result, now);
    return result;
  } catch { return reject(); }
}

export const readinessChallengeSchema = z.object({
  id: readinessIdentity, runId: readinessIdentity, nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  ...targetBinding, registryRevision: counter, verifierIdentity: readinessIdentity, ...validity,
}).strict();
export type ReadinessChallenge = z.infer<typeof readinessChallengeSchema>;
export function createReadinessChallenge(binding: Pick<ReadinessChallenge,
  'environmentId' | 'recoveryEpoch' | 'scope' | 'targetDigest' | 'releaseDigest' | 'dependencyDigest' | 'verifierIdentity'>,
  trust: VerifiedReadinessTrust, now: number): ReadinessChallenge {
  try {
    const { registry, checkpoint, bootstrap } = trustData(trust, now);
    const scope = checkpoint.scopes.find(item => item.scope === binding.scope);
    const key = registry.keys.find(item => item.status === 'ACTIVE' && item.verifierIdentity === binding.verifierIdentity &&
      item.scopes.includes(binding.scope) && item.targetDigests.includes(binding.targetDigest) &&
      Date.parse(item.notBefore) <= now && now < Date.parse(item.notAfter));
    check(scope && key && binding.environmentId === bootstrap.environmentId && binding.recoveryEpoch === bootstrap.recoveryEpoch);
    const expiresAt = Math.min(now + bootstrap.maxChallengeAgeMs, Date.parse(registry.expiresAt),
      Date.parse(checkpoint.expiresAt), Date.parse(key.notAfter));
    check(expiresAt > now);
    return readinessChallengeSchema.parse({ ...binding, id: randomUUID(), runId: randomUUID(),
      nonce: randomBytes(32).toString('base64url'), generation: scope.generation, registryRevision: registry.revision,
      issuedAt: new Date(now).toISOString(), expiresAt: new Date(expiresAt).toISOString() });
  } catch { return reject(); }
}
export function requireReadinessOperatorAuthority(trust: VerifiedReadinessTrust,
  actorId: string, scope: z.infer<typeof readinessScopeSchema>,
  action: 'COMMERCIAL_APPROVAL' | 'LAUNCH_APPROVAL' | 'REVOCATION', now: number): void {
  try {
    const data = trustData(trust, now);
    check(data.registry.operators.some(operator => operator.actorId === actorId &&
      operator.scopes.includes(scope) && operator.actions.includes(action)));
  } catch { return reject(); }
}
export const readinessReceiptSchema = z.object({
  domain: z.literal('titchybooks:readiness-technical-receipt:v1'), schema: z.literal(1),
  serialization: z.literal('titchybooks-canonical-json-v1'), algorithm: z.literal('ES256-P1363'),
  reportId: readinessIdentity, runId: readinessIdentity, challengeId: readinessIdentity,
  nonce: z.string().regex(/^[A-Za-z0-9_-]{43}$/), ...targetBinding, registryRevision: counter,
  keyId: readinessIdentity, verifierIdentity: readinessIdentity, verifierCodeDigest: readinessDigest,
  collectorIdentity: readinessIdentity, collectorCodeDigest: readinessDigest,
  evidenceManifestDigest: readinessDigest, ...validity,
  checks: z.array(z.object({ kind: readinessTechnicalCheckSchema, result: z.literal('PASS'),
    observationDigest: readinessDigest }).strict()).min(1).max(6),
  retention: z.array(z.object({ class: retentionClassSchema, populationCount: counter, testedCount: counter,
    coverage: z.enum(['FULL', 'SAMPLED']), manifestDigest: readinessDigest,
    observationDigest: readinessDigest, retrieval: z.literal('PASS'), restore: z.literal('PASS') }).strict()).min(1).max(6),
  exceptions: z.array(z.string().max(2000)).max(0),
}).strict();
export const readinessReceiptEnvelopeSchema = z.object({ body: readinessReceiptSchema,
  signature: base64Signature }).strict();
export type ReadinessReceiptEnvelope = z.infer<typeof readinessReceiptEnvelopeSchema>;
const receiptBrand: unique symbol = Symbol('ReadinessVerifiedReceipt');
export interface VerifiedReadinessReceipt { readonly [receiptBrand]: true }
const receipts = new WeakMap<VerifiedReadinessReceipt, {
  envelope: ReadinessReceiptEnvelope; challenge: ReadinessChallenge; trust: VerifiedReadinessTrust;
}>();

function checkReceipt(envelope: ReadinessReceiptEnvelope, challenge: ReadinessChallenge,
  trust: VerifiedReadinessTrust, now: number) {
  const { registry, checkpoint, bootstrap } = trustData(trust, now);
  const body = envelope.body;
  // Challenge validity governs report issuance/ingestion, not the lifetime of
  // already retained evidence. The separately approved report freshness applies
  // when an old receipt is evaluated again for current authority.
  fresh(challenge.issuedAt, challenge.expiresAt, Date.parse(body.issuedAt), bootstrap.maxChallengeAgeMs);
  fresh(body.issuedAt, body.expiresAt, now, bootstrap.maxReportAgeMs);
  const nonceBytes = Buffer.from(challenge.nonce, 'base64url');
  check(nonceBytes.length === 32 && nonceBytes.toString('base64url') === challenge.nonce);
  check(body.challengeId === challenge.id && body.runId === challenge.runId && body.nonce === challenge.nonce &&
    body.registryRevision === challenge.registryRevision && body.registryRevision <= registry.revision);
  for (const name of Object.keys(targetBinding) as (keyof typeof targetBinding)[]) check(body[name] === challenge[name]);
  check(body.environmentId === bootstrap.environmentId && body.recoveryEpoch === bootstrap.recoveryEpoch);
  check(checkpoint.scopes.some(item => item.scope === body.scope && item.generation === body.generation));
  const key = registry.keys.find(item => item.keyId === body.keyId);
  check(key && key.status !== 'COMPROMISED' && key.introducedRevision <= body.registryRevision);
  // Retirement stops new issuance without erasing historical verification. An
  // unexpired receipt signed inside the governed validity interval remains usable.
  check(Date.parse(body.issuedAt) >= Date.parse(key.notBefore) && Date.parse(body.issuedAt) < Date.parse(key.notAfter) &&
    Date.parse(body.expiresAt) <= Date.parse(key.notAfter) &&
    (key.signingStoppedAt === null || Date.parse(body.issuedAt) < Date.parse(key.signingStoppedAt)));
  check(key.scopes.includes(body.scope) && key.targetDigests.includes(body.targetDigest) &&
    body.verifierIdentity === challenge.verifierIdentity && body.verifierIdentity === key.verifierIdentity &&
    body.verifierCodeDigest === key.verifierCodeDigest && body.collectorIdentity === key.collectorIdentity &&
    body.collectorCodeDigest === key.collectorCodeDigest);
  signed(body, envelope.signature, key.publicSpki, key.fingerprint);
  const requiredChecks = requiredTechnicalChecks(body.scope), requiredClasses = requiredRetentionClasses(body.scope);
  check(body.checks.length === requiredChecks.length && new Set(body.checks.map(item => item.kind)).size === body.checks.length &&
    body.checks.every(item => requiredChecks.includes(item.kind)));
  check(body.retention.length === requiredClasses.length && new Set(body.retention.map(item => item.class)).size === body.retention.length &&
    body.retention.every(item => requiredClasses.includes(item.class) && item.testedCount <= item.populationCount &&
      (item.coverage !== 'FULL' || item.testedCount === item.populationCount)));
}
export function verifyReadinessReceipt(raw: unknown, challengeRaw: ReadinessChallenge,
  trust: VerifiedReadinessTrust, now: number): VerifiedReadinessReceipt {
  try {
    const envelope = bounded(readinessReceiptEnvelopeSchema, raw);
    const challenge = bounded(readinessChallengeSchema, challengeRaw);
    checkReceipt(envelope, challenge, trust, now);
    const result = Object.freeze({ [receiptBrand]: true as const });
    receipts.set(result, immutable({ envelope, challenge, trust }));
    return result;
  } catch { return reject(); }
}
/** Revalidate on every use: a previous success is not a timeless verified boolean. */
export function verifiedReceiptRecord(receipt: VerifiedReadinessReceipt, now: number) {
  try {
    const data = receipts.get(receipt);
    check(data);
    checkReceipt(data.envelope, data.challenge, data.trust, now);
    return { envelope: data.envelope, challenge: data.challenge, receiptDigest: readinessHash(data.envelope) };
  } catch { return reject(); }
}
/** authenticatedIdentity must be supplied by verified workload middleware, not a
 * header/body string. This helper is not itself a network authentication endpoint. */
export function requireReadinessIngestionIdentity(receipt: VerifiedReadinessReceipt,
  authenticatedIdentity: string, now: number) {
  const record = verifiedReceiptRecord(receipt, now);
  const data = receipts.get(receipt)!;
  const context = trustData(data.trust, now);
  fresh(data.challenge.issuedAt, data.challenge.expiresAt, now, context.bootstrap.maxChallengeAgeMs);
  const key = context.registry.keys.find(item => item.keyId === record.envelope.body.keyId);
  check(key?.status === 'ACTIVE' && authenticatedIdentity === key.verifierIdentity);
  return record;
}
export function governedScopeCheckpoint(trust: VerifiedReadinessTrust,
  scope: z.infer<typeof readinessScopeSchema>, now: number) {
  try {
    const data = trustData(trust, now);
    const state = data.checkpoint.scopes.find(item => item.scope === readinessScopeSchema.parse(scope));
    check(state);
    return { ...state, recoveryEpoch: data.checkpoint.recoveryEpoch, environmentId: data.checkpoint.environmentId,
      registryRevision: data.registry.revision, sequence: data.checkpoint.sequence };
  } catch { return reject(); }
}
