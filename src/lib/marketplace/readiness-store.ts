import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { policyDependencyManifest, readinessCanonicalJson, readinessDigest, readinessHash, readinessIdentity,
  readinessPolicyContentDigest, readinessPolicyKindSchema } from './readiness-policy';
import { evaluateScopedReadiness, readinessCommercialApprovalSchema, readinessExpectedAuthoritySchema,
  readinessLaunchApprovalSchema, type ReadinessAuthorityBundle, type ReadinessExpectedAuthority } from './readiness-authority';
import { createReadinessChallenge, governedScopeCheckpoint, readinessChallengeSchema,
  readinessReceiptEnvelopeSchema, requireReadinessIngestionIdentity, requireReadinessOperatorAuthority,
  verifyReadinessReceipt, type VerifiedReadinessTrust } from './readiness-trust';

const reason = z.string().trim().min(1).max(2000);
const timestamp = z.string().datetime({ precision: 3, offset: false });
const policyInput = z.object({ kind: readinessPolicyKindSchema,
  version: z.number().int().positive().max(2_147_483_647),
  content: z.record(z.string(), z.unknown()).refine(value => Object.keys(value).length > 0), reason }).strict();
const challengeInput = z.object({ manifestId: readinessIdentity, verifierIdentity: readinessIdentity }).strict();
const commercialInput = z.object({ manifestId: readinessIdentity, expiresAt: timestamp, reason }).strict();
const launchInput = z.object({ manifestId: readinessIdentity, commercialApprovalId: readinessIdentity,
  receiptId: readinessIdentity, expiresAt: timestamp, reason }).strict();
const revokeInput = z.object({ launchApprovalId: readinessIdentity, reason }).strict();
export class ReadinessRecordConflict extends Error {
  readonly code = 'READINESS_RECORD_CONFLICT';
  readonly status = 409;
  constructor() { super('Readiness records changed or do not match. Retained evidence is not overwritten.'); }
}
function check(value: unknown): asserts value { if (!value) throw new ReadinessRecordConflict(); }
function parse<T>(schema: z.ZodType<T>, raw: unknown): T { readinessCanonicalJson(raw); return schema.parse(raw); }
async function fence(tx: Prisma.TransactionClient) { await tx.$executeRaw`SELECT pg_advisory_xact_lock(741010, 1)`; }
async function admin(tx: Prisma.TransactionClient, actorId: string) {
  readinessIdentity.parse(actorId);
  const actors = await tx.$queryRaw<{ role: string }[]>`SELECT "role" FROM "User" WHERE "id" = ${actorId} FOR SHARE`;
  check(actors[0]?.role === 'ADMIN');
}
const tables = ['ReadinessPolicyManifest', 'ReadinessVerificationChallenge', 'ReadinessTechnicalReceipt',
  'ReadinessCommercialApproval', 'ReadinessLaunchApproval'] as const;
type Row = Record<string, unknown>;
async function row(tx: Prisma.TransactionClient, table: typeof tables[number], id: string): Promise<Row> {
  readinessIdentity.parse(id);
  check(tables.includes(table));
  const rows = await tx.$queryRaw<Row[]>(Prisma.sql`SELECT * FROM ${Prisma.raw(`"${table}"`)} WHERE "id" = ${id} FOR KEY SHARE`);
  check(rows.length === 1);
  return rows[0];
}
function iso(value: unknown) { check(value instanceof Date && Number.isFinite(value.getTime())); return value.toISOString(); }
async function manifestRecord(tx: Prisma.TransactionClient, id: string) {
  const manifest = await row(tx, 'ReadinessPolicyManifest', id);
  const references = await tx.$queryRaw<Row[]>`SELECT "kind", "policyId", "contentDigest" FROM "ReadinessPolicyDependency"
    WHERE "manifestId" = ${id} ORDER BY "kind"::text COLLATE "C"`;
  const expected = parse(readinessExpectedAuthoritySchema, { environmentId: manifest.environmentId,
    recoveryEpoch: manifest.recoveryEpoch, scope: manifest.scope, targetDigest: manifest.targetDigest,
    releaseDigest: manifest.releaseDigest, dependencyDigest: manifest.dependencyDigest, references });
  check(readinessHash(policyDependencyManifest(expected.scope, expected.references)) === expected.dependencyDigest);
  return { id: readinessIdentity.parse(manifest.id), ...expected };
}
function commercialRecord(raw: Row, manifest: Awaited<ReturnType<typeof manifestRecord>>) {
  const { references: _references, id: manifestId, ...context } = manifest;
  void _references;
  check(raw.manifestId === manifestId);
  return parse(readinessCommercialApprovalSchema, { id: raw.id, manifestId, ...context,
    actorId: raw.actorId, reason: raw.reason, approvedAt: iso(raw.approvedAt), expiresAt: iso(raw.expiresAt) });
}
function launchRecord(raw: Row, manifest: Awaited<ReturnType<typeof manifestRecord>>, receiptDigest: string) {
  const { references: _references, id: manifestId, ...context } = manifest;
  void _references;
  check(raw.manifestId === manifestId);
  return parse(readinessLaunchApprovalSchema, { id: raw.id, manifestId, ...context,
    generation: raw.generation, commercialApprovalId: raw.commercialApprovalId,
    receiptId: raw.receiptId, receiptDigest, actorId: raw.actorId, reason: raw.reason,
    approvedAt: iso(raw.approvedAt), expiresAt: iso(raw.expiresAt) });
}
function governedManifest(manifest: Awaited<ReturnType<typeof manifestRecord>>, trust: VerifiedReadinessTrust, now: number) {
  const state = governedScopeCheckpoint(trust, manifest.scope, now);
  check(state.environmentId === manifest.environmentId && state.recoveryEpoch === manifest.recoveryEpoch);
  return state;
}

/** Library-only transaction boundaries. No public/admin receipt-upload route or
 * trust-registration endpoint exists. Caller supplies a transaction; all writes
 * share the configuration fence and make no provider calls or control changes. */
export async function publishReadinessPolicy(tx: Prisma.TransactionClient, actorId: string,
  environmentId: string, raw: unknown) {
  const input = parse(policyInput, raw);
  readinessIdentity.parse(environmentId);
  await fence(tx); await admin(tx, actorId);
  const contentDigest = readinessPolicyContentDigest(environmentId, input.kind, input.content);
  const prior = await tx.$queryRaw<{ id: string; contentDigest: string }[]>`SELECT "id", "contentDigest" FROM "ReadinessPolicyVersion"
    WHERE "environmentId" = ${environmentId} AND "kind" = ${input.kind}::"ReadinessPolicyKind" AND "version" = ${input.version}`;
  if (prior.length) { check(prior[0].contentDigest === contentDigest); return prior[0]; }
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "ReadinessPolicyVersion" ("id", "environmentId", "kind", "version", "content", "contentDigest", "actorId", "reason")
    VALUES (${id}, ${environmentId}, ${input.kind}::"ReadinessPolicyKind", ${input.version},
      ${readinessCanonicalJson(input.content)}::jsonb, ${contentDigest}, ${actorId}, ${input.reason})`;
  return { id, contentDigest };
}
export async function publishReadinessManifest(tx: Prisma.TransactionClient, actorId: string, raw: ReadinessExpectedAuthority) {
  const input = parse(readinessExpectedAuthoritySchema, raw);
  check(readinessHash(policyDependencyManifest(input.scope, input.references)) === input.dependencyDigest);
  await fence(tx); await admin(tx, actorId);
  const prior = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ReadinessPolicyManifest" WHERE "environmentId" = ${input.environmentId}
    AND "recoveryEpoch" = ${input.recoveryEpoch} AND "scope" = ${input.scope}::"ReadinessScope"
    AND "targetDigest" = ${input.targetDigest} AND "releaseDigest" = ${input.releaseDigest} AND "dependencyDigest" = ${input.dependencyDigest}`;
  if (prior.length) { await manifestRecord(tx, prior[0].id); return prior[0]; }
  const id = randomUUID();
  await tx.$executeRaw`SET CONSTRAINTS "ReadinessPolicyManifest_complete", "ReadinessPolicyDependency_complete" DEFERRED`;
  await tx.$executeRaw`INSERT INTO "ReadinessPolicyManifest" ("id", "environmentId", "recoveryEpoch", "scope", "targetDigest", "releaseDigest", "dependencyDigest", "actorId")
    VALUES (${id}, ${input.environmentId}, ${input.recoveryEpoch}, ${input.scope}::"ReadinessScope", ${input.targetDigest}, ${input.releaseDigest}, ${input.dependencyDigest}, ${actorId})`;
  for (const ref of policyDependencyManifest(input.scope, input.references).references) {
    await tx.$executeRaw`INSERT INTO "ReadinessPolicyDependency" ("manifestId", "kind", "policyId", "contentDigest")
      VALUES (${id}, ${ref.kind}::"ReadinessPolicyKind", ${ref.policyId}, ${ref.contentDigest})`;
  }
  // Deferred failure must surface before a Prisma transaction result looks valid.
  await tx.$executeRaw`SET CONSTRAINTS "ReadinessPolicyManifest_complete", "ReadinessPolicyDependency_complete" IMMEDIATE`;
  return { id };
}
export async function reserveReadinessChallenge(tx: Prisma.TransactionClient, actorId: string,
  raw: unknown, trust: VerifiedReadinessTrust, now?: number) {
  const input = parse(challengeInput, raw);
  await fence(tx); await admin(tx, actorId);
  const checkedAt = now ?? Date.now();
  const manifest = await manifestRecord(tx, input.manifestId);
  const { id: _id, references: _references, ...binding } = manifest;
  void _id; void _references;
  const challenge = createReadinessChallenge({ ...binding, verifierIdentity: input.verifierIdentity }, trust, checkedAt);
  await tx.$executeRaw`INSERT INTO "ReadinessVerificationChallenge" ("id", "manifestId", "runId", "nonce", "generation", "registryRevision", "verifierIdentity", "binding", "requestedById", "issuedAt", "expiresAt")
    VALUES (${challenge.id}, ${manifest.id}, ${challenge.runId}, ${challenge.nonce}, ${challenge.generation}, ${challenge.registryRevision},
      ${challenge.verifierIdentity}, ${readinessCanonicalJson(challenge)}::jsonb, ${actorId}, ${new Date(challenge.issuedAt)}, ${new Date(challenge.expiresAt)})`;
  return challenge;
}
/** authenticatedIdentity is injected by verified workload middleware, never
 * extracted from a body/header by this function. No ADMIN evidence bypass. */
export async function ingestReadinessReceipt(tx: Prisma.TransactionClient, authenticatedIdentity: string,
  raw: unknown, trust: VerifiedReadinessTrust, now?: number) {
  const envelope = parse(readinessReceiptEnvelopeSchema, raw);
  await fence(tx);
  const checkedAt = now ?? Date.now();
  const challenge = await row(tx, 'ReadinessVerificationChallenge', envelope.body.challengeId);
  const proof = verifyReadinessReceipt(envelope, parse(readinessChallengeSchema, challenge.binding), trust, checkedAt);
  const record = requireReadinessIngestionIdentity(proof, authenticatedIdentity, checkedAt);
  const prior = await tx.$queryRaw<{ id: string; receiptDigest: string }[]>`SELECT "id", "receiptDigest" FROM "ReadinessTechnicalReceipt" WHERE "challengeId" = ${envelope.body.challengeId}`;
  if (prior.length) { check(prior[0].id === envelope.body.reportId && prior[0].receiptDigest === record.receiptDigest); return prior[0]; }
  await tx.$executeRaw`INSERT INTO "ReadinessTechnicalReceipt" ("id", "challengeId", "manifestId", "generation", "keyId", "verifierIdentity", "envelope", "receiptDigest", "issuedAt", "expiresAt")
    VALUES (${envelope.body.reportId}, ${envelope.body.challengeId}, ${challenge.manifestId}, ${envelope.body.generation}, ${envelope.body.keyId},
      ${authenticatedIdentity}, ${readinessCanonicalJson(record.envelope)}::jsonb, ${record.receiptDigest}, ${new Date(envelope.body.issuedAt)}, ${new Date(envelope.body.expiresAt)})`;
  return { id: envelope.body.reportId, receiptDigest: record.receiptDigest };
}
export async function approveReadinessCommercialPolicy(tx: Prisma.TransactionClient, actorId: string,
  raw: unknown, trust: VerifiedReadinessTrust, now?: number) {
  const input = parse(commercialInput, raw);
  await fence(tx); await admin(tx, actorId);
  const checkedAt = now ?? Date.now();
  check(Date.parse(input.expiresAt) > checkedAt);
  const manifest = await manifestRecord(tx, input.manifestId);
  governedManifest(manifest, trust, checkedAt);
  requireReadinessOperatorAuthority(trust, actorId, manifest.scope, 'COMMERCIAL_APPROVAL', checkedAt);
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "ReadinessCommercialApproval" ("id", "manifestId", "actorId", "reason", "approvedAt", "expiresAt")
    VALUES (${id}, ${manifest.id}, ${actorId}, ${input.reason}, ${new Date(checkedAt)}, ${new Date(input.expiresAt)})`;
  return { id };
}
export async function approveReadinessLaunch(tx: Prisma.TransactionClient, actorId: string,
  raw: unknown, trust: VerifiedReadinessTrust, now?: number) {
  const input = parse(launchInput, raw);
  await fence(tx); await admin(tx, actorId);
  const checkedAt = now ?? Date.now();
  const manifest = await manifestRecord(tx, input.manifestId);
  const state = governedManifest(manifest, trust, checkedAt);
  requireReadinessOperatorAuthority(trust, actorId, manifest.scope, 'LAUNCH_APPROVAL', checkedAt);
  const commercial = commercialRecord(await row(tx, 'ReadinessCommercialApproval', input.commercialApprovalId), manifest);
  requireReadinessOperatorAuthority(trust, commercial.actorId, manifest.scope, 'COMMERCIAL_APPROVAL', checkedAt);
  const savedReceipt = await row(tx, 'ReadinessTechnicalReceipt', input.receiptId);
  check(savedReceipt.manifestId === manifest.id);
  const challenge = await row(tx, 'ReadinessVerificationChallenge', readinessIdentity.parse(savedReceipt.challengeId));
  const proof = verifyReadinessReceipt(savedReceipt.envelope, parse(readinessChallengeSchema, challenge.binding), trust, checkedAt);
  const envelope = parse(readinessReceiptEnvelopeSchema, savedReceipt.envelope);
  check(envelope.body.reportId === input.receiptId && envelope.body.generation === state.generation &&
    readinessHash(envelope) === savedReceipt.receiptDigest);
  for (const key of ['environmentId', 'recoveryEpoch', 'scope', 'targetDigest', 'releaseDigest', 'dependencyDigest'] as const) {
    check(envelope.body[key] === manifest[key]);
  }
  // A launch record alone cannot activate anything: the independently signed
  // checkpoint must subsequently name this exact grant, scope and generation.
  const id = randomUUID();
  const candidate = launchRecord({ id, manifestId: manifest.id, generation: envelope.body.generation,
    commercialApprovalId: commercial.id, receiptId: input.receiptId, actorId, reason: input.reason,
    approvedAt: new Date(checkedAt), expiresAt: new Date(input.expiresAt) }, manifest, readinessHash(envelope));
  check(Date.parse(candidate.expiresAt) > checkedAt && candidate.approvedAt >= commercial.approvedAt &&
    candidate.expiresAt <= commercial.expiresAt && candidate.expiresAt <= envelope.body.expiresAt);
  void proof;
  const prior = await tx.$queryRaw<Row[]>`SELECT * FROM "ReadinessLaunchApproval" WHERE "manifestId" = ${manifest.id} AND "generation" = ${state.generation}`;
  if (prior.length) {
    const existing = launchRecord(prior[0], manifest, readinessHash(envelope));
    check(existing.commercialApprovalId === commercial.id && existing.receiptId === input.receiptId &&
      existing.actorId === actorId && existing.reason === input.reason && existing.expiresAt === input.expiresAt);
    return { id: existing.id };
  }
  check(state.launchApprovalId === null);
  await tx.$executeRaw`INSERT INTO "ReadinessLaunchApproval" ("id", "manifestId", "generation", "commercialApprovalId", "receiptId", "actorId", "reason", "approvedAt", "expiresAt")
    VALUES (${id}, ${manifest.id}, ${candidate.generation}, ${commercial.id}, ${input.receiptId}, ${actorId}, ${input.reason}, ${new Date(checkedAt)}, ${new Date(input.expiresAt)})`;
  return { id };
}
export async function revokeReadinessLaunch(tx: Prisma.TransactionClient, actorId: string,
  raw: unknown, trust: VerifiedReadinessTrust, now?: number) {
  const input = parse(revokeInput, raw);
  await fence(tx); await admin(tx, actorId);
  const checkedAt = now ?? Date.now();
  const launch = await row(tx, 'ReadinessLaunchApproval', input.launchApprovalId);
  const manifest = await manifestRecord(tx, readinessIdentity.parse(launch.manifestId));
  governedManifest(manifest, trust, checkedAt);
  requireReadinessOperatorAuthority(trust, actorId, manifest.scope, 'REVOCATION', checkedAt);
  const prior = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ReadinessRevocation" WHERE "launchApprovalId" = ${input.launchApprovalId}`;
  if (prior.length) return { id: prior[0].id, previouslyIssuedSessionsMayRemainPayable: true };
  const id = randomUUID();
  await tx.$executeRaw`INSERT INTO "ReadinessRevocation" ("id", "launchApprovalId", "actorId", "reason", "createdAt")
    VALUES (${id}, ${input.launchApprovalId}, ${actorId}, ${input.reason}, ${new Date(checkedAt)})`;
  return { id, previouslyIssuedSessionsMayRemainPayable: true };
}
export async function loadScopedReadinessBundle(tx: Prisma.TransactionClient, expected: ReadinessExpectedAuthority,
  trust: VerifiedReadinessTrust | null, now?: number): Promise<ReadinessAuthorityBundle | null> {
  if (!trust) return null;
  await fence(tx);
  const checkedAt = now ?? Date.now();
  const state = governedScopeCheckpoint(trust, expected.scope, checkedAt);
  if (!state.launchApprovalId) return null;
  const launch = await row(tx, 'ReadinessLaunchApproval', state.launchApprovalId);
  const manifest = await manifestRecord(tx, readinessIdentity.parse(launch.manifestId));
  const receipt = await row(tx, 'ReadinessTechnicalReceipt', readinessIdentity.parse(launch.receiptId));
  const challenge = await row(tx, 'ReadinessVerificationChallenge', readinessIdentity.parse(receipt.challengeId));
  const commercial = commercialRecord(await row(tx, 'ReadinessCommercialApproval', readinessIdentity.parse(launch.commercialApprovalId)), manifest);
  const revoked = await tx.$queryRaw<{ launchApprovalId: string }[]>`SELECT "launchApprovalId" FROM "ReadinessRevocation" WHERE "launchApprovalId" = ${state.launchApprovalId}`;
  const bundle: ReadinessAuthorityBundle = { manifest, challenge: parse(readinessChallengeSchema, challenge.binding),
    receipt: parse(readinessReceiptEnvelopeSchema, receipt.envelope), commercial,
    launch: launchRecord(launch, manifest, readinessDigest.parse(receipt.receiptDigest)),
    revokedLaunchApprovalIds: revoked.map(value => value.launchApprovalId) };
  return bundle;
}
export async function readScopedReadiness(tx: Prisma.TransactionClient, expected: ReadinessExpectedAuthority,
  trust: VerifiedReadinessTrust | null, now?: number) {
  const bundle = await loadScopedReadinessBundle(tx, expected, trust, now);
  const checkedAt = now ?? Date.now();
  return evaluateScopedReadiness(bundle, expected, trust, checkedAt);
}
