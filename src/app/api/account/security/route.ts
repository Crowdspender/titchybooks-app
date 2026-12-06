import { prisma } from "@/lib/prisma";
import { resolveWebAuthnConfig } from "@/lib/auth/environment";
import { findFreshElevation } from "@/lib/auth/elevation";
import { activeCapabilities, principalForUser, type AuthCapability } from "@/lib/auth/capabilities";
import { approvalRequirements } from "@/lib/auth/recovery";
import { isEmailCurrentlyVerified } from "@/lib/auth/email-verification";
import { requireSecurityCaller, securityError, securityJson } from "@/lib/auth/security-http";

export const dynamic = "force-dynamic";

/**
 * Read-only account security overview.
 *
 * This route requires a registered session but never an elevation: a
 * nonfinancial custodian must be able to see that they hold no financial
 * capability, that a configuration is missing, or that a recovery is locked,
 * without first performing a ceremony they may not be entitled to perform.
 */

const OPEN_RECOVERY_STATUSES = [
  "REQUESTED",
  "SUBJECT_PROVED",
  "AWAITING_APPROVALS",
  "READY",
] as const;

export async function GET() {
  try {
    const caller = await requireSecurityCaller();
    const config = resolveWebAuthnConfig(caller.environment);

    const overview = await prisma.$transaction(async (tx) => {
      const credentials = await tx.webAuthnCredential.findMany({
        where: { userId: caller.userId },
        select: {
          id: true,
          deviceType: true,
          backedUp: true,
          transports: true,
          rpId: true,
          environment: true,
          status: true,
          enrolledAt: true,
          activatedAt: true,
          lastUsedAt: true,
          revokedAt: true,
          revokedReason: true,
        },
        orderBy: { enrolledAt: "desc" },
      });

      const sessions = await tx.authSession.findMany({
        where: { userId: caller.userId },
        select: {
          id: true,
          authenticatedAt: true,
          expiresAt: true,
          privileged: true,
          revokedAt: true,
          revokedReason: true,
        },
        orderBy: { authenticatedAt: "desc" },
        take: 25,
      });

      const elevation = await findFreshElevation(tx, { session: caller.session });
      const principalId = await principalForUser(tx, caller.userId);
      const capabilities: AuthCapability[] = principalId
        ? [...(await activeCapabilities(tx, principalId))].sort()
        : [];
      const emailVerified = await isEmailCurrentlyVerified(tx, caller.userId);

      const open = await tx.authRecoveryRequest.findMany({
        where: { status: { in: [...OPEN_RECOVERY_STATUSES] } },
        select: {
          id: true,
          subjectUserId: true,
          subjectPrincipalId: true,
          operation: true,
          status: true,
          revision: true,
          requestDigest: true,
          requiresIncidentAuthority: true,
          candidateCredentialId: true,
          expiresAt: true,
          createdAt: true,
        },
        orderBy: { createdAt: "desc" },
        take: 50,
      });

      const approvals = await tx.authRecoveryApproval.findMany({
        where: { requestId: { in: open.map((request) => request.id) }, consumedAt: null },
        select: {
          requestId: true,
          capability: true,
          approverPrincipalId: true,
          requestRevision: true,
        },
      });

      const describe = (request: (typeof open)[number]) => ({
        id: request.id,
        operation: request.operation,
        status: request.status,
        revision: request.revision,
        requestDigest: request.requestDigest,
        requiresIncidentAuthority: request.requiresIncidentAuthority,
        candidateCredentialId: request.candidateCredentialId,
        expiresAt: request.expiresAt.toISOString(),
        createdAt: request.createdAt.toISOString(),
        requirements: approvalRequirements(request.operation).map((requirement) => {
          const recorded = new Set(
            approvals
              .filter(
                (approval) =>
                  approval.requestId === request.id &&
                  approval.capability === requirement.capability &&
                  approval.requestRevision === request.revision,
              )
              .map((approval) => approval.approverPrincipalId),
          );
          return {
            capability: requirement.capability,
            distinctApprovers: requirement.distinctApprovers,
            recordedApprovers: recorded.size,
            satisfied: recorded.size >= requirement.distinctApprovers,
          };
        }),
      });

      const subjectRequests = open
        .filter((request) => request.subjectUserId === caller.userId)
        .map(describe);

      // A subject may never approve their own recovery, including through an
      // alias: aliases share a principal.
      const approvable = open
        .filter(
          (request) =>
            request.subjectUserId !== caller.userId &&
            (principalId === null || request.subjectPrincipalId !== principalId) &&
            approvalRequirements(request.operation).some((requirement) =>
              capabilities.includes(requirement.capability),
            ),
        )
        .map(describe);

      return {
        configuration: {
          environment: caller.environment,
          configured: config !== null,
          rpId: config?.rpId ?? null,
          origins: config?.origins ?? [],
        },
        currentSessionId: caller.session.sessionId,
        sessionExpiresAt: caller.session.expiresAt.toISOString(),
        elevation: elevation
          ? {
              id: elevation.elevationId,
              issuedAt: elevation.issuedAt.toISOString(),
              expiresAt: elevation.expiresAt.toISOString(),
            }
          : null,
        principalId,
        capabilities,
        emailVerified,
        credentials: credentials.map((credential) => ({
          id: credential.id,
          deviceType: credential.deviceType,
          backedUp: credential.backedUp,
          transports: credential.transports,
          rpId: credential.rpId,
          environment: credential.environment,
          status: credential.status,
          enrolledAt: credential.enrolledAt.toISOString(),
          activatedAt: credential.activatedAt?.toISOString() ?? null,
          lastUsedAt: credential.lastUsedAt?.toISOString() ?? null,
          revokedAt: credential.revokedAt?.toISOString() ?? null,
          revokedReason: credential.revokedReason,
        })),
        sessions: sessions.map((session) => ({
          id: session.id,
          authenticatedAt: session.authenticatedAt.toISOString(),
          expiresAt: session.expiresAt.toISOString(),
          privileged: session.privileged,
          revokedAt: session.revokedAt?.toISOString() ?? null,
          revokedReason: session.revokedReason,
          current: session.id === caller.session.sessionId,
        })),
        recovery: { subjectRequests, approvable },
      };
    });

    return securityJson(overview);
  } catch (error) {
    return securityError(error);
  }
}
