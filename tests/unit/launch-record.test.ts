import { createHash, createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  LAUNCH_RECORD_SCHEMA,
  launchRecordApprovalPayload,
  launchRecordDigest,
  verifyDigitalLaunchRecord,
  type DigitalLaunchRecordContent,
} from '@/lib/marketplace/launch-record';
import type { BootstrapRoot } from '@/lib/auth/bootstrap';
import { RELEASE_IDENTITY_SCHEMA, type CompiledReleaseIdentity } from '@/lib/release/identity';

// The verifier is pure, so every refusal path is exercised without a database.

const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

function rootFor(keyId: string): { root: BootstrapRoot; privateKey: KeyObject } {
  const seed = createHash('sha256').update('titchybooks:launch-record-test:v1').update(keyId).digest();
  const privateKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
    format: 'der',
    type: 'pkcs8',
  });
  return { root: { keyId, publicKey: createPublicKey(privateKey) }, privateKey };
}

const ROOT_ONE = rootFor('launch-approver-one');
const ROOT_TWO = rootFor('launch-approver-two');
const ROOTS = [ROOT_ONE.root, ROOT_TWO.root];

const RELEASE_SHA = 'a'.repeat(40);
const NOW = new Date('2026-12-11T12:00:00.000Z');

const CLEAN_IDENTITY: CompiledReleaseIdentity = {
  schema: RELEASE_IDENTITY_SCHEMA,
  commitSha: RELEASE_SHA,
  sourceTreeDirty: false,
  generatedAt: '2026-12-11T09:00:00.000Z',
  generator: 'scripts/build-release-identity.mts',
};

function sha(label: string): string {
  return createHash('sha256').update(label).digest('hex');
}

function content(overrides: Partial<DigitalLaunchRecordContent> = {}): DigitalLaunchRecordContent {
  return {
    schema: LAUNCH_RECORD_SCHEMA,
    recordId: 'launch-2026-12-11-01',
    scope: 'DIGITAL_SALES',
    environment: 'LOCAL',
    releaseSha: RELEASE_SHA,
    appointmentManifestDigest: sha('appointment'),
    beneficiaryAccountId: 'account-administrator',
    signerAccountIds: ['account-holder-one', 'account-holder-two'],
    issuedAt: '2026-12-11T10:00:00.000Z',
    expiresAt: '2026-12-20T10:00:00.000Z',
    pricingDigest: sha('pricing'),
    approvedListingDigests: [sha('listing-b'), sha('listing-a')].sort(),
    technicalEvidence: [
      { id: 'technical-1', digest: sha('t1'), observedAt: '2026-12-11T09:30:00.000Z', retainedRowRef: 'SecurityAuditEvent:evt-1' },
    ],
    retentionEvidence: [
      { id: 'retention-1', digest: sha('r1'), observedAt: '2026-12-11T09:30:00.000Z', retainedRowRef: 'AuthBootstrapManifest:man-1' },
    ],
    ...overrides,
  };
}

function signed(value: DigitalLaunchRecordContent) {
  const digest = launchRecordDigest(value);
  return {
    ...value,
    approvals: [
      { keyId: ROOT_ONE.root.keyId, signature: sign(null, launchRecordApprovalPayload(digest, ROOT_ONE.root.keyId), ROOT_ONE.privateKey).toString('base64url') },
      { keyId: ROOT_TWO.root.keyId, signature: sign(null, launchRecordApprovalPayload(digest, ROOT_TWO.root.keyId), ROOT_TWO.privateKey).toString('base64url') },
    ],
  };
}

function verify(record: unknown, overrides: Partial<Parameters<typeof verifyDigitalLaunchRecord>[0]> = {}) {
  return verifyDigitalLaunchRecord({
    record,
    roots: ROOTS,
    identity: CLEAN_IDENTITY,
    environment: 'LOCAL',
    now: NOW,
    env: {},
    ...overrides,
  });
}

describe('digital launch record', () => {
  it('accepts a correctly signed, unexpired, digital-only record bound to this build', () => {
    const result = verify(signed(content()));
    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.approvedListingDigests).toHaveLength(2);
  });

  it('refuses an absent record', () => {
    expect(verify(null).blockers).toEqual(['RECORD_MISSING']);
    expect(verify(undefined).blockers).toEqual(['RECORD_MISSING']);
  });

  it('refuses the unpopulated compiled placeholder', () => {
    // The checked-in artefact is deliberately not a usable record.
    expect(verify({ schema: LAUNCH_RECORD_SCHEMA }).ok).toBe(false);
  });

  it('refuses an unknown field, so nothing can be smuggled past the digest', () => {
    const record = { ...signed(content()), extra: 'smuggled' };
    expect(verify(record).blockers).toEqual(['RECORD_SHAPE']);
  });

  it('refuses any scope other than digital sales', () => {
    expect(verify(signed(content({ scope: 'PHYSICAL_SALES' }))).blockers).toEqual(['RECORD_SCOPE']);
  });

  it('refuses a record for another environment', () => {
    expect(verify(signed(content({ environment: 'PRODUCTION' }))).blockers).toEqual(['RECORD_ENVIRONMENT']);
  });

  it('refuses validity longer than thirty days', () => {
    const record = signed(content({
      issuedAt: '2026-12-01T00:00:00.000Z',
      expiresAt: '2027-01-05T00:00:00.000Z',
    }));
    expect(verify(record).blockers).toEqual(['RECORD_VALIDITY']);
  });

  it('refuses an expired record', () => {
    const record = signed(content({
      issuedAt: '2026-11-01T00:00:00.000Z',
      expiresAt: '2026-11-20T00:00:00.000Z',
    }));
    expect(verify(record).blockers).toEqual(['RECORD_EXPIRED']);
  });

  it('refuses a record that is not yet valid', () => {
    const record = signed(content({
      issuedAt: '2026-12-20T00:00:00.000Z',
      expiresAt: '2026-12-25T00:00:00.000Z',
    }));
    expect(verify(record).blockers).toEqual(['RECORD_EXPIRED']);
  });

  it('refuses two signatures from the same root', () => {
    const value = content();
    const digest = launchRecordDigest(value);
    const signature = sign(null, launchRecordApprovalPayload(digest, ROOT_ONE.root.keyId), ROOT_ONE.privateKey).toString('base64url');
    const record = { ...value, approvals: [
      { keyId: ROOT_ONE.root.keyId, signature },
      { keyId: ROOT_ONE.root.keyId, signature },
    ] };
    expect(verify(record).blockers).toEqual(['RECORD_ROOTS_NOT_DISTINCT']);
  });

  it('refuses a signature from a root that is not configured', () => {
    const value = content();
    const digest = launchRecordDigest(value);
    const stranger = rootFor('launch-approver-stranger');
    const record = { ...value, approvals: [
      { keyId: ROOT_ONE.root.keyId, signature: sign(null, launchRecordApprovalPayload(digest, ROOT_ONE.root.keyId), ROOT_ONE.privateKey).toString('base64url') },
      { keyId: stranger.root.keyId, signature: sign(null, launchRecordApprovalPayload(digest, stranger.root.keyId), stranger.privateKey).toString('base64url') },
    ] };
    expect(verify(record).blockers).toEqual(['RECORD_ROOT_UNKNOWN']);
  });

  it('refuses a record whose content was altered after signing', () => {
    const record = signed(content());
    const tampered = { ...record, pricingDigest: sha('different-pricing') };
    expect(verify(tampered).blockers).toEqual(['RECORD_APPROVAL_INVALID']);
  });

  it('refuses a signature transplanted from another record', () => {
    const other = signed(content({ recordId: 'launch-other' }));
    const record = signed(content());
    const transplanted = { ...record, approvals: other.approvals };
    expect(verify(transplanted).blockers).toEqual(['RECORD_APPROVAL_INVALID']);
  });

  it('refuses the administrator signing their own commercial authority', () => {
    const record = signed(content({ signerAccountIds: ['account-administrator', 'account-holder-two'] }));
    expect(verify(record).blockers).toEqual(['RECORD_SIGNER_IS_BENEFICIARY']);
  });

  it('refuses a signer list that is not two distinct humans', () => {
    expect(verify(signed(content({ signerAccountIds: ['account-holder-one'] }))).blockers).toEqual(['RECORD_SIGNERS']);
    expect(verify(signed(content({ signerAccountIds: ['a', 'a'] }))).blockers).toEqual(['RECORD_SIGNERS']);
  });

  it('refuses an empty evidence list rather than treating it as present', () => {
    expect(verify(signed(content({ technicalEvidence: [] }))).blockers).toEqual(['RECORD_TECHNICAL_EVIDENCE']);
    expect(verify(signed(content({ retentionEvidence: [] }))).blockers).toEqual(['RECORD_RETENTION_EVIDENCE']);
  });

  it('refuses evidence that names no retained row', () => {
    const vacuous = [{ id: 'retention-1', digest: sha('r1'), observedAt: '2026-12-11T09:30:00.000Z', retainedRowRef: '' }];
    expect(verify(signed(content({ retentionEvidence: vacuous }))).blockers).toEqual(['RECORD_RETENTION_EVIDENCE']);
  });

  it('refuses an allowlist that is empty, duplicated or unordered', () => {
    expect(verify(signed(content({ approvedListingDigests: [] }))).blockers).toEqual(['RECORD_LISTING_ALLOWLIST']);
    const duplicated = [sha('listing-a'), sha('listing-a')];
    expect(verify(signed(content({ approvedListingDigests: duplicated }))).blockers).toEqual(['RECORD_LISTING_ALLOWLIST']);
    const unordered = [sha('listing-b'), sha('listing-a')];
    expect(verify(signed(content({ approvedListingDigests: unordered }))).blockers).toEqual(['RECORD_LISTING_ALLOWLIST']);
  });

  it('refuses a record whose appointment binding is missing or malformed', () => {
    expect(verify(signed(content({ appointmentManifestDigest: '' }))).blockers).toEqual(['RECORD_APPOINTMENT_BINDING']);
  });

  it('refuses a record bound to a release other than the running build', () => {
    const record = signed(content({ releaseSha: 'b'.repeat(40) }));
    expect(verify(record).blockers).toEqual(['IDENTITY_MISMATCH']);
  });

  it('refuses a record when the build cannot prove its own identity', () => {
    const result = verify(signed(content()), {
      identity: { ...CLEAN_IDENTITY, commitSha: null },
    });
    expect(result.blockers).toEqual(['IDENTITY_SHA_MALFORMED']);
  });

  it('refuses a record when the build was compiled from a dirty tree', () => {
    const result = verify(signed(content()), {
      identity: { ...CLEAN_IDENTITY, sourceTreeDirty: true },
    });
    expect(result.blockers).toEqual(['IDENTITY_TREE_DIRTY']);
  });

  it('refuses a record when the platform reports a different commit', () => {
    const result = verify(signed(content()), { env: { VERCEL_GIT_COMMIT_SHA: 'c'.repeat(40) } });
    expect(result.blockers).toEqual(['DEPLOYMENT_SHA_MISMATCH']);
  });

  it('accepts a matching platform commit', () => {
    const result = verify(signed(content()), { env: { VERCEL_GIT_COMMIT_SHA: RELEASE_SHA } });
    expect(result.ok).toBe(true);
  });
});
