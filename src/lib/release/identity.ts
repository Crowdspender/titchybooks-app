import compiled from "./identity.generated.json";

// Compiled release identity.
//
// A launch record names one exact release. That binding is only meaningful if
// the running build can prove which source it was compiled from, independently
// of any deployment provider's metadata. This module is that proof, and it
// fails closed: the checked-in artefact is deliberately unpopulated, so an
// unbuilt or unverified tree can never satisfy a launch record.
//
// The generator (scripts/build-release-identity.mts) refuses to write a
// populated artefact from a dirty working tree, because a SHA that does not
// describe the compiled bytes is worse than no SHA at all.

export const RELEASE_IDENTITY_SCHEMA = "titchybooks:release-identity:v1";

const COMMIT_SHA = /^[0-9a-f]{40}$/;

export interface CompiledReleaseIdentity {
  schema: string;
  commitSha: string | null;
  sourceTreeDirty: boolean;
  generatedAt: string | null;
  generator: string;
}

export type ReleaseIdentityBlocker =
  | "IDENTITY_SCHEMA"
  | "IDENTITY_SHA_MALFORMED"
  | "IDENTITY_TREE_DIRTY"
  | "IDENTITY_TIMESTAMP"
  | "IDENTITY_MISMATCH"
  | "DEPLOYMENT_SHA_MALFORMED"
  | "DEPLOYMENT_SHA_MISMATCH";

export interface ReleaseIdentityResult {
  ok: boolean;
  blockers: ReleaseIdentityBlocker[];
  /** The verified compiled SHA, or null when the identity itself is unusable. */
  commitSha: string | null;
}

/** The artefact this build was compiled with. */
export function compiledReleaseIdentity(): CompiledReleaseIdentity {
  return compiled as CompiledReleaseIdentity;
}

/**
 * Verifies that this build is the exact release a launch record names.
 *
 * Every failure is a refusal, never a warning. `VERCEL_GIT_COMMIT_SHA` is
 * cross-checked when the platform supplies it, because a build that claims one
 * SHA while the platform reports another is not the approved release. Its
 * absence is not a failure: the compiled artefact is the primary binding and
 * must not depend on provider metadata being present.
 */
export function verifyReleaseIdentity(
  identity: CompiledReleaseIdentity,
  expectedSha: string,
  env: Record<string, string | undefined> = process.env,
): ReleaseIdentityResult {
  const blockers: ReleaseIdentityBlocker[] = [];

  if (!identity || identity.schema !== RELEASE_IDENTITY_SCHEMA) {
    return { ok: false, blockers: ["IDENTITY_SCHEMA"], commitSha: null };
  }

  const commitSha = typeof identity.commitSha === "string" ? identity.commitSha : null;
  if (commitSha === null || !COMMIT_SHA.test(commitSha)) {
    // An unpopulated artefact reaches here. There is nothing further to check.
    return { ok: false, blockers: ["IDENTITY_SHA_MALFORMED"], commitSha: null };
  }

  // A dirty tree means the compiled bytes are not described by the SHA.
  if (identity.sourceTreeDirty !== false) blockers.push("IDENTITY_TREE_DIRTY");

  const generatedAt = typeof identity.generatedAt === "string" ? Date.parse(identity.generatedAt) : NaN;
  if (!Number.isFinite(generatedAt)) blockers.push("IDENTITY_TIMESTAMP");

  if (typeof expectedSha !== "string" || !COMMIT_SHA.test(expectedSha) || expectedSha !== commitSha) {
    blockers.push("IDENTITY_MISMATCH");
  }

  const deployed = env.VERCEL_GIT_COMMIT_SHA;
  if (typeof deployed === "string" && deployed.length > 0) {
    if (!COMMIT_SHA.test(deployed)) blockers.push("DEPLOYMENT_SHA_MALFORMED");
    else if (deployed !== commitSha) blockers.push("DEPLOYMENT_SHA_MISMATCH");
  }

  return { ok: blockers.length === 0, blockers, commitSha };
}
