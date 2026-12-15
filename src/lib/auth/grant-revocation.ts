import type { Prisma } from "@prisma/client";
import { recordSecurityAuditEvent } from "./audit";
import { AUTH_CAPABILITIES, type AuthCapability } from "./capabilities";
import type { AuthEnvironmentName } from "./environment";

// Explicit, audited grant revocation.
//
// Activation never withdraws authority: a later manifest revision only adds to
// the governed set, and a grant whose validity has elapsed still occupies its
// single active slot until something revokes it. Expiry alone is therefore not
// an emergency control, and a manifest cannot shorten an existing grant's
// validity. This module is the withdrawal path.
//
// It is deliberately NOT an HTTP surface and NOT reachable from a request body.
// It is a library operation used by the operator ceremony, it names one
// principal and an explicit capability set, it requires a reason and a
// correlation id, and it commits its audit evidence in the same transaction as
// the mutation. `AuthGrant_retain` makes `revokedAt` and `revokedReason`
// write-once, so a revocation can never be rewritten or un-done.
//
// The proposal lock below is issued inline rather than imported so this module
// depends only on files that exist in the production-supported tree. Its key
// matches the lock proposeBootstrapManifest takes in that tree; see the note at
// the call site for why the pinned-ceremony key is deliberately not used.

export type GrantRevocationReason =
  | "APPOINTMENT_WITHDRAWN"
  | "EMERGENCY_REVOCATION"
  | "OPERATOR_REVOKED";

const REVOCATION_REASONS: readonly GrantRevocationReason[] = [
  "APPOINTMENT_WITHDRAWN",
  "EMERGENCY_REVOCATION",
  "OPERATOR_REVOKED",
];

export class GrantRevocationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "GrantRevocationError";
    this.code = code;
    this.status = status;
  }
}

export interface RevokeGrantsInput {
  environment: AuthEnvironmentName;
  principalId: string;
  /** Empty is refused: withdrawing authority must name what it withdraws. */
  capabilities: readonly AuthCapability[];
  reason: GrantRevocationReason;
  /** Operator rationale, retained in the grant history and the audit event. */
  detail: string;
  correlationId: string;
  actorUserId?: string | null;
  now?: Date;
}

export interface RevokedGrant {
  grantId: string;
  capability: AuthCapability;
}

function assertInput(input: RevokeGrantsInput): void {
  if (typeof input.principalId !== "string" || input.principalId.length === 0) {
    throw new GrantRevocationError("PRINCIPAL_REQUIRED", "A principal is required.", 400);
  }
  if (!Array.isArray(input.capabilities) || input.capabilities.length === 0) {
    throw new GrantRevocationError(
      "CAPABILITIES_REQUIRED",
      "Revocation must name at least one capability.",
      400,
    );
  }
  const seen = new Set<string>();
  for (const capability of input.capabilities) {
    if (!(AUTH_CAPABILITIES as readonly string[]).includes(capability)) {
      throw new GrantRevocationError("CAPABILITY_UNKNOWN", "That capability does not exist.", 400);
    }
    if (seen.has(capability)) {
      throw new GrantRevocationError("CAPABILITY_REPEATED", "A capability may be named once.", 400);
    }
    seen.add(capability);
  }
  if (!REVOCATION_REASONS.includes(input.reason)) {
    throw new GrantRevocationError("REASON_UNKNOWN", "A known revocation reason is required.", 400);
  }
  const detail = typeof input.detail === "string" ? input.detail.trim() : "";
  if (detail.length === 0 || detail.length > 500) {
    throw new GrantRevocationError(
      "DETAIL_REQUIRED",
      "A revocation rationale of 1 to 500 characters is required.",
      400,
    );
  }
  if (typeof input.correlationId !== "string" || input.correlationId.trim().length === 0) {
    throw new GrantRevocationError("CORRELATION_REQUIRED", "A correlation id is required.", 400);
  }
}

async function revokeMatching(
  tx: Prisma.TransactionClient,
  input: RevokeGrantsInput,
  capabilities: readonly AuthCapability[] | null,
): Promise<RevokedGrant[]> {
  assertInput({ ...input, capabilities: capabilities ?? input.capabilities });

  // Serialize against manifest proposal, which allocates a revision and writes
  // grants under pg_advisory_xact_lock(741021, hashtext(environment)). That is
  // the lock the production-supported bootstrap actually takes, so it is the one
  // that matters for a build composed from the supported modules.
  //
  // It is deliberately NOT lockAuthCeremony()'s (741022, 1): that key belongs to
  // the untracked pinned-ceremony module. A revocation taking only it would not
  // serialize with proposal at all in the supported build, and importing that
  // helper would make this module depend on a file absent from that build.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(741021, hashtext(${input.environment}))`;
  await tx.$queryRaw`SELECT "id" FROM "AuthPrincipal" WHERE "id" = ${input.principalId} FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "AuthGrant" WHERE "principalId" = ${input.principalId} ORDER BY "id" FOR UPDATE`;

  const now = input.now ?? new Date();
  const grants = await tx.authGrant.findMany({
    where: {
      principalId: input.principalId,
      revokedAt: null,
      ...(capabilities ? { capability: { in: [...capabilities] } } : {}),
    },
    select: { id: true, capability: true, manifestId: true },
    orderBy: { id: "asc" },
  });

  if (grants.length === 0) {
    throw new GrantRevocationError(
      "GRANT_NOT_ACTIVE",
      "This principal holds no active grant for the named capabilities.",
      409,
    );
  }

  const detail = input.detail.trim();
  const revoked: RevokedGrant[] = [];

  for (const grant of grants) {
    // The retention guard permits exactly this NULL -> value transition.
    const updated = await tx.authGrant.updateMany({
      where: { id: grant.id, revokedAt: null },
      data: { revokedAt: now, revokedReason: input.reason },
    });
    // A concurrent writer that already revoked this grant must not produce a
    // second history row claiming a revocation that did not happen here.
    if (updated.count !== 1) continue;

    await tx.authGrantEvent.create({
      data: {
        grantId: grant.id,
        action: "REVOKED",
        actorId: input.actorUserId ?? null,
        manifestId: grant.manifestId,
        reason: `${input.reason}: ${detail}`,
        createdAt: now,
      },
    });
    revoked.push({ grantId: grant.id, capability: grant.capability });
  }

  if (revoked.length === 0) {
    throw new GrantRevocationError(
      "GRANT_NOT_ACTIVE",
      "Every named grant was revoked concurrently by another operation.",
      409,
    );
  }

  await recordSecurityAuditEvent(tx, {
    environment: input.environment,
    category: "REVOCATION",
    outcome: "ALLOWED",
    action: "CAPABILITY_REVOKED",
    scope: `principal:${input.principalId}`,
    actorUserId: input.actorUserId ?? null,
    actorPrincipalId: input.principalId,
    correlationId: input.correlationId,
    resultCode: input.reason,
    evidence: {
      principalId: input.principalId,
      reason: input.reason,
      revokedCount: revoked.length,
      grantIds: revoked.map((entry) => entry.grantId),
      capabilities: revoked.map((entry) => entry.capability),
      revokedAt: now.toISOString(),
    },
  });

  return revoked;
}

/**
 * Revokes the named capabilities for one principal.
 *
 * Fails closed when the principal holds no active grant for any of them, so a
 * revocation that would silently do nothing is reported rather than recorded as
 * a success.
 */
export async function revokePrincipalCapabilities(
  tx: Prisma.TransactionClient,
  input: RevokeGrantsInput,
): Promise<RevokedGrant[]> {
  return revokeMatching(tx, input, input.capabilities);
}

/**
 * Emergency withdrawal of every active grant held by one principal.
 *
 * The caller must still supply a reason, a rationale and a correlation id. The
 * audit event records exactly which grants were withdrawn.
 */
export async function revokeAllPrincipalGrants(
  tx: Prisma.TransactionClient,
  input: Omit<RevokeGrantsInput, "capabilities">,
): Promise<RevokedGrant[]> {
  // The capability list is not used for matching here, but the shared
  // validation still requires a well-formed input, so supply the full set and
  // match on nothing.
  return revokeMatching(tx, { ...input, capabilities: [...AUTH_CAPABILITIES] }, null);
}
