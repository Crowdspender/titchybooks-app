import { describe, expect, it } from 'vitest';
import { affectedReadinessScopes, policyDependencyManifest, readinessHash, requiredPolicies,
  requiredRetentionClasses, salesScopesForFormats } from '@/lib/marketplace/readiness-policy';
import { evaluateScopedReadiness, requireScopedSalesReadiness } from '@/lib/marketplace/readiness-authority';
import { readinessFixture } from '../fixtures/readiness';

const ready = { ready: true, blockers: [] };
describe('component-scoped policy dependencies', () => {
  it('computes impact from a server-owned dependency graph', () => {
    expect(affectedReadinessScopes(['SHIPPING'])).toEqual(['PHYSICAL_SALES']);
    expect(affectedReadinessScopes(['DIGITAL_TERMS'])).toEqual(['DIGITAL_SALES']);
    expect(affectedReadinessScopes(['SHARED_ECONOMICS'])).toEqual(['DIGITAL_SALES', 'PHYSICAL_SALES']);
    expect(affectedReadinessScopes(['CONTENT_RIGHTS'])).toEqual(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION']);
    expect(affectedReadinessScopes(['RETENTION_PHYSICAL_FULFILLMENT'])).toEqual(['PHYSICAL_SALES', 'PRODUCTION']);
  });
  it('does not accept missing, duplicate or unrelated policy dependencies', () => {
    const f = readinessFixture();
    expect(() => policyDependencyManifest('DIGITAL_SALES', f.expected.references.slice(1))).toThrow();
    expect(() => policyDependencyManifest('DIGITAL_SALES', [...f.expected.references, f.expected.references[0]])).toThrow();
    expect(() => policyDependencyManifest('DIGITAL_SALES', f.expected.references.map((ref, i) => i === 0 ? { ...ref, kind: 'SHIPPING' } : ref))).toThrow();
    expect(() => policyDependencyManifest('DIGITAL_SALES', f.expected.references.map(ref => ({ ...ref, unrelated: true })))).toThrow();
    expect(requiredPolicies('DIGITAL_SALES')).not.toContain('PRODUCTION_SERVICE');
    expect(requiredRetentionClasses('DIGITAL_SALES')).not.toContain('PHYSICAL_FULFILLMENT');
    expect(requiredRetentionClasses('PHYSICAL_SALES')).not.toContain('DELIVERED_DIGITAL_COPIES');
  });
  it('requires the union of basket formats without silently changing a basket', () => {
    expect(salesScopesForFormats(['DIGITAL'])).toEqual(['DIGITAL_SALES']);
    expect(salesScopesForFormats(['PHYSICAL', 'DIGITAL', 'DIGITAL'])).toEqual(['DIGITAL_SALES', 'PHYSICAL_SALES']);
    expect(() => requireScopedSalesReadiness(['DIGITAL'], { DIGITAL_SALES: ready })).not.toThrow();
    expect(() => requireScopedSalesReadiness(['PHYSICAL'], { DIGITAL_SALES: ready, PRODUCTION: ready })).toThrow();
    expect(() => requireScopedSalesReadiness(['DIGITAL', 'PHYSICAL'], { DIGITAL_SALES: ready })).toThrow();
    expect(() => requireScopedSalesReadiness(['DIGITAL', 'PHYSICAL'], { DIGITAL_SALES: ready, PHYSICAL_SALES: ready })).not.toThrow();
    expect(() => salesScopesForFormats([])).toThrow();
  });
});

describe('scoped authority and restore fences', () => {
  it.each(['DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION'] as const)('requires complete independent %s authority', scope => {
    const f = readinessFixture(scope);
    expect(evaluateScopedReadiness(f.bundle, f.expected, f.trust(), f.now)).toEqual(ready);
    expect(evaluateScopedReadiness(f.bundle, f.expected, null, f.now).blockers).toEqual(['TRUST_UNAVAILABLE']);
    expect(evaluateScopedReadiness(null, f.expected, f.trust(), f.now).blockers).toEqual(['APPROVAL_MISSING']);
  });
  it('preserves digital applicability when physical-only policies change', () => {
    const f = readinessFixture();
    const priorDigest = f.expected.dependencyDigest;
    expect(affectedReadinessScopes(['SHIPPING', 'PHYSICAL_DELIVERY'])).not.toContain('DIGITAL_SALES');
    const reversed = { ...f.expected, references: [...f.expected.references].reverse() };
    expect(readinessHash(policyDependencyManifest('DIGITAL_SALES', reversed.references))).toBe(priorDigest);
    expect(evaluateScopedReadiness(f.bundle, reversed, f.trust(), f.now)).toEqual(ready);
  });
  it.each(['DIGITAL_TERMS', 'SHARED_ECONOMICS'] as const)('invalidates a pending digital grant for %s changes without mutating sold terms', kind => {
    const f = readinessFixture(), before = structuredClone(f.bundle);
    const references = f.expected.references.map(ref => ref.kind === kind ? { ...ref, contentDigest: 'a'.repeat(64) } : ref);
    const expected = { ...f.expected, references, dependencyDigest: readinessHash(policyDependencyManifest('DIGITAL_SALES', references)) };
    expect(evaluateScopedReadiness(f.bundle, expected, f.trust(), f.now).blockers).toEqual(['POLICY_CHANGED']);
    expect(f.bundle).toEqual(before);
  });
  it('cannot reuse approval across application releases, targets, scopes or epochs', () => {
    for (const field of ['releaseDigest', 'targetDigest', 'scope', 'recoveryEpoch'] as const) {
      const f = readinessFixture(), expected = structuredClone(f.expected);
      if (field === 'scope') expected.scope = 'PHYSICAL_SALES';
      else expected[field] = field.endsWith('Digest') ? 'a'.repeat(64) : 'recovery-3';
      expect(evaluateScopedReadiness(f.bundle, expected, f.trust(), f.now).ready).toBe(false);
    }
  });
  it('rejects revoked and restored old approvals against the independent checkpoint', () => {
    const f = readinessFixture();
    expect(evaluateScopedReadiness({ ...f.bundle, revokedLaunchApprovalIds: ['launch-1'] }, f.expected, f.trust(), f.now).blockers).toEqual(['APPROVAL_REVOKED']);
    f.checkpoint.sequence = 11;
    f.checkpoint.scopes[0].generation = 6;
    f.checkpoint.scopes[0].launchApprovalId = 'new-launch-after-recovery';
    // A restored DB with no revocation row still cannot resurrect the old grant.
    expect(evaluateScopedReadiness(f.bundle, f.expected, f.trust(), f.now).blockers).toEqual(['AUTHORITY_MISMATCH']);
    f.checkpoint.scopes[0].launchApprovalId = null;
    expect(evaluateScopedReadiness(f.bundle, f.expected, f.trust(), f.now).blockers).toEqual(['APPROVAL_MISSING']);
  });
  it('commercial and launch administrators cannot manufacture technical evidence', () => {
    const f = readinessFixture();
    for (const receipt of [{ verified: true }, { storageRetentionVerified: true },
      { ...f.receipt, signature: 'a'.repeat(86) }]) {
      expect(evaluateScopedReadiness({ ...f.bundle, receipt }, f.expected, f.trust(), f.now).ready).toBe(false);
    }
    expect(evaluateScopedReadiness({ ...f.bundle, verified: true }, f.expected, f.trust(), f.now).blockers).toEqual(['AUTHORITY_MISMATCH']);
    expect(evaluateScopedReadiness({ ...f.bundle, launch: { ...f.bundle.launch, receiptDigest: 'a'.repeat(64) } }, f.expected, f.trust(), f.now).blockers).toEqual(['TECHNICAL_EVIDENCE_REJECTED']);
  });
  it.each(['expired-commercial', 'expired-launch', 'future-launch', 'launch-outlives-receipt'])('rejects %s', mode => {
    const f = readinessFixture();
    if (mode === 'expired-commercial') f.bundle.commercial.expiresAt = f.iso(0);
    if (mode === 'expired-launch') f.bundle.launch.expiresAt = f.iso(0);
    if (mode === 'future-launch') f.bundle.launch.approvedAt = f.iso(1);
    if (mode === 'launch-outlives-receipt') f.bundle.launch.expiresAt = f.iso(25000);
    expect(evaluateScopedReadiness(f.bundle, f.expected, f.trust(), f.now).blockers).toEqual(['APPROVAL_EXPIRED']);
  });
});
