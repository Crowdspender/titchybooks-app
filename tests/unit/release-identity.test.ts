import { describe, expect, it } from 'vitest';
import {
  RELEASE_IDENTITY_SCHEMA,
  compiledReleaseIdentity,
  verifyReleaseIdentity,
  type CompiledReleaseIdentity,
} from '@/lib/release/identity';

const SHA = 'a'.repeat(40);

function identity(overrides: Partial<CompiledReleaseIdentity> = {}): CompiledReleaseIdentity {
  return {
    schema: RELEASE_IDENTITY_SCHEMA,
    commitSha: SHA,
    sourceTreeDirty: false,
    generatedAt: '2026-12-11T09:00:00.000Z',
    generator: 'scripts/build-release-identity.mts',
    ...overrides,
  };
}

describe('compiled release identity', () => {
  it('accepts a clean build that is the expected release', () => {
    const result = verifyReleaseIdentity(identity(), SHA, {});
    expect(result.ok).toBe(true);
    expect(result.commitSha).toBe(SHA);
  });

  it('refuses the checked-in unpopulated artefact', () => {
    const checkedIn = compiledReleaseIdentity();
    const result = verifyReleaseIdentity(checkedIn, SHA, {});
    expect(result.ok).toBe(false);
    expect(result.commitSha).toBeNull();
  });

  it('refuses a malformed or absent commit sha', () => {
    expect(verifyReleaseIdentity(identity({ commitSha: null }), SHA, {}).blockers).toEqual(['IDENTITY_SHA_MALFORMED']);
    expect(verifyReleaseIdentity(identity({ commitSha: 'abc' }), SHA, {}).blockers).toEqual(['IDENTITY_SHA_MALFORMED']);
  });

  it('refuses an unknown schema', () => {
    expect(verifyReleaseIdentity(identity({ schema: 'other' }), SHA, {}).blockers).toEqual(['IDENTITY_SCHEMA']);
  });

  it('refuses a dirty tree, because the sha would not describe the compiled bytes', () => {
    expect(verifyReleaseIdentity(identity({ sourceTreeDirty: true }), SHA, {}).blockers).toEqual(['IDENTITY_TREE_DIRTY']);
  });

  it('refuses a missing generation timestamp', () => {
    expect(verifyReleaseIdentity(identity({ generatedAt: null }), SHA, {}).blockers).toEqual(['IDENTITY_TIMESTAMP']);
  });

  it('refuses a build that is not the expected release', () => {
    expect(verifyReleaseIdentity(identity(), 'b'.repeat(40), {}).blockers).toEqual(['IDENTITY_MISMATCH']);
  });

  it('cross-checks platform metadata when it is supplied', () => {
    expect(verifyReleaseIdentity(identity(), SHA, { VERCEL_GIT_COMMIT_SHA: SHA }).ok).toBe(true);
    expect(verifyReleaseIdentity(identity(), SHA, { VERCEL_GIT_COMMIT_SHA: 'c'.repeat(40) }).blockers)
      .toEqual(['DEPLOYMENT_SHA_MISMATCH']);
    expect(verifyReleaseIdentity(identity(), SHA, { VERCEL_GIT_COMMIT_SHA: 'not-a-sha' }).blockers)
      .toEqual(['DEPLOYMENT_SHA_MALFORMED']);
  });

  it('does not require platform metadata to be present', () => {
    // The compiled artefact is the primary binding and must not depend on the
    // deployment provider exposing anything.
    expect(verifyReleaseIdentity(identity(), SHA, {}).ok).toBe(true);
    expect(verifyReleaseIdentity(identity(), SHA, { VERCEL_GIT_COMMIT_SHA: '' }).ok).toBe(true);
  });
});
