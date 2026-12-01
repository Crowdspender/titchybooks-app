import { z } from 'zod';
import { policyDependencyManifest, readinessDigest, readinessHash, readinessIdentity,
  readinessPolicyReferenceSchema, readinessScopeSchema, type ReadinessScope } from './readiness-policy';
import { governedScopeCheckpoint, readinessChallengeSchema, readinessReceiptEnvelopeSchema,
  requireReadinessOperatorAuthority, verifyReadinessReceipt, verifiedReceiptRecord, type VerifiedReadinessTrust } from './readiness-trust';

const timestamp = z.string().datetime({ precision: 3, offset: false });
const context = {
  environmentId: readinessIdentity, recoveryEpoch: readinessIdentity, scope: readinessScopeSchema,
  targetDigest: readinessDigest, releaseDigest: readinessDigest, dependencyDigest: readinessDigest,
};
export const readinessCommercialApprovalSchema = z.object({
  id: readinessIdentity, manifestId: readinessIdentity, ...context,
  actorId: readinessIdentity, approvedAt: timestamp, expiresAt: timestamp, reason: z.string().trim().min(1).max(2000),
}).strict();
export const readinessLaunchApprovalSchema = z.object({
  id: readinessIdentity, manifestId: readinessIdentity, ...context,
  generation: z.number().int().positive().max(2_147_483_647),
  commercialApprovalId: readinessIdentity, receiptId: readinessIdentity, receiptDigest: readinessDigest,
  actorId: readinessIdentity, approvedAt: timestamp, expiresAt: timestamp, reason: z.string().trim().min(1).max(2000),
}).strict();
export const readinessAuthorityBundleSchema = z.object({
  manifest: z.object({ id: readinessIdentity, ...context,
    references: z.array(readinessPolicyReferenceSchema).min(1).max(18) }).strict(),
  challenge: readinessChallengeSchema,
  receipt: readinessReceiptEnvelopeSchema,
  commercial: readinessCommercialApprovalSchema,
  launch: readinessLaunchApprovalSchema,
  revokedLaunchApprovalIds: z.array(readinessIdentity).max(1000),
}).strict();
export type ReadinessAuthorityBundle = z.infer<typeof readinessAuthorityBundleSchema>;
export type ReadinessAuthorityBlocker = 'TRUST_UNAVAILABLE' | 'APPROVAL_MISSING' | 'AUTHORITY_MISMATCH' |
  'POLICY_CHANGED' | 'APPROVAL_EXPIRED' | 'APPROVAL_REVOKED' | 'TECHNICAL_EVIDENCE_REJECTED';
export interface ScopedReadinessGate { ready: boolean; blockers: ReadinessAuthorityBlocker[] }
export const readinessExpectedAuthoritySchema = z.object({
  ...context, references: z.array(readinessPolicyReferenceSchema).min(1).max(18),
}).strict();
export type ReadinessExpectedAuthority = z.infer<typeof readinessExpectedAuthoritySchema>;

function current(approvedAt: string, expiresAt: string, now: number) {
  return Date.parse(approvedAt) <= now && now < Date.parse(expiresAt) && Date.parse(approvedAt) < Date.parse(expiresAt);
}
/** Expected dependencies and governed trust are server-owned, not part of a
 * customer/admin approval DTO. No readiness checks are imposed on old purchases,
 * financial readers, webhooks, or canonical payment recovery by this resolver. */
export function evaluateScopedReadiness(raw: unknown, expectedRaw: ReadinessExpectedAuthority,
  trust: VerifiedReadinessTrust | null, now: number): ScopedReadinessGate {
  const fail = (blocker: ReadinessAuthorityBlocker): ScopedReadinessGate => ({ ready: false, blockers: [blocker] });
  if (!trust) return fail('TRUST_UNAVAILABLE');
  let checkpoint;
  try { checkpoint = governedScopeCheckpoint(trust, expectedRaw.scope, now); }
  catch { return fail('TRUST_UNAVAILABLE'); }
  if (!raw || !checkpoint.launchApprovalId) return fail('APPROVAL_MISSING');
  let expected, bundle;
  try {
    // Pre-bound size/nesting limits also prevent unbounded parsing of forged DTOs.
    readinessHash(raw); readinessHash(expectedRaw);
    expected = readinessExpectedAuthoritySchema.parse(expectedRaw);
    bundle = readinessAuthorityBundleSchema.parse(raw);
  } catch { return fail('AUTHORITY_MISMATCH'); }
  const { manifest, commercial, launch, receipt, challenge } = bundle;
  if (bundle.revokedLaunchApprovalIds.includes(launch.id)) return fail('APPROVAL_REVOKED');
  if (launch.id !== checkpoint.launchApprovalId || launch.generation !== checkpoint.generation ||
      launch.environmentId !== checkpoint.environmentId || launch.recoveryEpoch !== checkpoint.recoveryEpoch ||
      launch.commercialApprovalId !== commercial.id || launch.receiptId !== receipt.body.reportId ||
      commercial.manifestId !== manifest.id || launch.manifestId !== manifest.id) return fail('AUTHORITY_MISMATCH');
  let expectedDigest, manifestDigest;
  try {
    expectedDigest = readinessHash(policyDependencyManifest(expected.scope, expected.references));
    manifestDigest = readinessHash(policyDependencyManifest(manifest.scope, manifest.references));
  } catch { return fail('POLICY_CHANGED'); }
  if (expectedDigest !== expected.dependencyDigest || manifestDigest !== expectedDigest) return fail('POLICY_CHANGED');
  for (const value of [manifest, commercial, launch, receipt.body, challenge]) {
    for (const key of Object.keys(context) as (keyof typeof context)[]) {
      if (value[key] !== expected[key]) return fail(key === 'dependencyDigest' ? 'POLICY_CHANGED' : 'AUTHORITY_MISMATCH');
    }
  }
  if (!Number.isSafeInteger(now) || !current(commercial.approvedAt, commercial.expiresAt, now) ||
      !current(launch.approvedAt, launch.expiresAt, now) || launch.approvedAt < commercial.approvedAt ||
      launch.approvedAt < receipt.body.issuedAt || launch.expiresAt > commercial.expiresAt ||
      launch.expiresAt > receipt.body.expiresAt) return fail('APPROVAL_EXPIRED');
  try {
    requireReadinessOperatorAuthority(trust, commercial.actorId, expected.scope, 'COMMERCIAL_APPROVAL', now);
    requireReadinessOperatorAuthority(trust, launch.actorId, expected.scope, 'LAUNCH_APPROVAL', now);
    const verified = verifyReadinessReceipt(receipt, challenge, trust, now);
    if (verifiedReceiptRecord(verified, now).receiptDigest !== launch.receiptDigest) return fail('TECHNICAL_EVIDENCE_REJECTED');
  } catch { return fail('TECHNICAL_EVIDENCE_REJECTED'); }
  return { ready: true, blockers: [] };
}

/** Mixed baskets require both scoped grants; production never enables sales. */
export function requireScopedSalesReadiness(formats: readonly ('DIGITAL' | 'PHYSICAL')[],
  gates: Partial<Record<ReadinessScope, ScopedReadinessGate>>): void {
  const parsed = z.array(z.enum(['DIGITAL', 'PHYSICAL'])).min(1).max(100).parse(formats);
  for (const format of new Set(parsed)) {
    if (gates[format === 'DIGITAL' ? 'DIGITAL_SALES' : 'PHYSICAL_SALES']?.ready !== true) {
      throw new Error('The selected marketplace format is not ready for new sales.');
    }
  }
}
