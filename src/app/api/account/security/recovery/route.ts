import { z } from "zod";
import { hash } from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { requireConfiguredWebAuthn } from "@/lib/auth/environment";
import { beginAssertion, completeAssertion } from "@/lib/auth/webauthn";
import { activeCapabilities, principalForUser } from "@/lib/auth/capabilities";
import {
  approvalActionDigest,
  approvalRequirements,
  closeRecoveryRequest,
  createRecoveryRequest,
  executeRecovery,
  recordApproval,
  recordSubjectProof,
  subjectProofActionDigest,
  type RecoveryOperation,
} from "@/lib/auth/recovery";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";
import {
  boundedJsonBody,
  requireSecurityCaller,
  requireTrustedOrigin,
  reserveRecoveryRequest,
  reserveWebAuthnAttempt,
  securityError,
  securityJson,
} from "@/lib/auth/security-http";

export const dynamic = "force-dynamic";

/**
 * Governed privileged recovery and lost-factor replacement.
 *
 * Ordinary customer password resets are unchanged and live in the existing
 * forgot/reset-password routes. This route governs only the privileged cases,
 * including for recovery approvers themselves.
 *
 * Initiation requires an authenticated subject. A subject who has lost both the
 * password and every factor cannot reach this flow at all, and no email link,
 * support endpoint, administrator or AI supplies a fallback approval: those
 * cases remain locked for separately governed handling.
 *
 * Dual control here governs recovery and initial privilege grants only. It is
 * deliberately not a blanket two-person rule for ordinary financial actions, and
 * nothing in this route grants a financial capability, bypasses readiness
 * evidence, extends an elevation window, or mints an elevation.
 */
const APPROVAL_CAPABILITIES = [
  "ACCOUNT_RECOVERY_APPROVAL",
  "FACTOR_REPLACEMENT_APPROVAL",
  "INCIDENT_OWNER_APPROVAL",
  "INCIDENT_SECURITY_APPROVAL",
] as const;

const OPERATIONS = [
  "PRIVILEGED_PASSWORD_RESET",
  "FACTOR_REPLACEMENT",
  "INCIDENT_RECOVERY",
] as const;

const requestId = z.string().min(1).max(64);

const schema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("REQUEST"),
      operation: z.enum(OPERATIONS),
      candidateCredentialRecordId: z.string().min(1).max(64).optional(),
    })
    .strict(),
  z.object({ action: z.literal("SUBJECT_PROOF_OPTIONS"), requestId }).strict(),
  z.object({ action: z.literal("SUBJECT_PROOF"), requestId, response: z.unknown() }).strict(),
  z
    .object({
      action: z.literal("APPROVAL_OPTIONS"),
      requestId,
      capability: z.enum(APPROVAL_CAPABILITIES),
    })
    .strict(),
  z
    .object({
      action: z.literal("APPROVE"),
      requestId,
      capability: z.enum(APPROVAL_CAPABILITIES),
      evidenceReference: z
        .string()
        .min(8, "Record the evidence you actually verified.")
        .max(256),
      response: z.unknown(),
    })
    .strict(),
  z
    .object({
      action: z.literal("EXECUTE"),
      requestId,
      newPassword: z.string().min(12, "Use at least 12 characters").max(256).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("CLOSE"),
      requestId,
      status: z.enum(["REJECTED", "CANCELLED"]),
    })
    .strict(),
]);

interface OpenRequest {
  id: string;
  subjectUserId: string;
  subjectPrincipalId: string | null;
  operation: RecoveryOperation;
  status: string;
  requestDigest: string;
  revision: number;
  candidateCredentialId: string | null;
}

async function loadRequest(tx: Parameters<typeof recordApproval>[0], id: string): Promise<OpenRequest> {
  const rows = await tx.$queryRaw<OpenRequest[]>`
    SELECT "id", "subjectUserId", "subjectPrincipalId", "operation"::text AS "operation",
           "status"::text AS "status", "requestDigest", "revision", "candidateCredentialId"
      FROM "AuthRecoveryRequest"
     WHERE "id" = ${id}
  `;
  const row = rows[0];
  if (!row) throw new SubmissionError(404, "Recovery request not found.");
  return row;
}

async function candidateRecordId(
  tx: Parameters<typeof recordApproval>[0],
  request: OpenRequest,
): Promise<string | null> {
  if (!request.candidateCredentialId) return null;
  const credential = await tx.webAuthnCredential.findUnique({
    where: { credentialId: request.candidateCredentialId },
    select: { id: true, userId: true },
  });
  if (!credential || credential.userId !== request.subjectUserId) return null;
  return credential.id;
}

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const caller = await requireSecurityCaller();
    const config = requireConfiguredWebAuthn();
    const input = schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);

    if (input.action === "REQUEST") {
      await reserveRecoveryRequest(request, caller.userId);

      const created = await prisma.$transaction(async (tx) => {
        let candidate: {
          credentialId: string;
          publicKey: string;
          rpId: string;
          environment: "LOCAL" | "PREVIEW" | "PRODUCTION";
        } | null = null;

        if (input.candidateCredentialRecordId) {
          const credential = await tx.webAuthnCredential.findFirst({
            where: {
              id: input.candidateCredentialRecordId,
              userId: caller.userId,
              revokedAt: null,
              status: "PENDING",
              environment: config.environment,
              rpId: config.rpId,
            },
            select: { credentialId: true, publicKey: true, rpId: true, environment: true },
          });
          if (!credential) {
            throw new SubmissionError(
              409,
              "Enrol the replacement passkey on this account before requesting replacement.",
            );
          }
          candidate = {
            credentialId: credential.credentialId,
            publicKey: credential.publicKey,
            rpId: credential.rpId,
            environment: credential.environment,
          };
        } else if (input.operation !== "PRIVILEGED_PASSWORD_RESET") {
          throw new SubmissionError(
            400,
            "This operation requires a proposed replacement passkey.",
          );
        }

        const result = await createRecoveryRequest(tx, {
          subjectUserId: caller.userId,
          operation: input.operation,
          candidate,
        });

        await recordSecurityAuditEvent(tx, {
          environment: config.environment,
          category: "RECOVERY",
          outcome: "ALLOWED",
          action: "RECOVERY_REQUESTED",
          scope: `recovery:${input.operation}`,
          actorUserId: caller.userId,
          subjectUserId: caller.userId,
          correlationId,
          resultCode: "REQUESTED",
          evidence: {
            requestId: result.requestId,
            revision: result.revision,
            requestDigest: result.requestDigest,
            hasCandidate: candidate !== null,
          },
        });

        return result;
      });

      return securityJson({ requested: true, ...created });
    }

    if (input.action === "CLOSE") {
      const closed = await prisma.$transaction(async (tx) => {
        const target = await loadRequest(tx, input.requestId);
        const isSubject = target.subjectUserId === caller.userId;

        if (input.status === "CANCELLED") {
          if (!isSubject) {
            throw new SubmissionError(403, "Only the subject may cancel their own request.");
          }
        } else {
          if (isSubject) {
            throw new SubmissionError(403, "The subject cannot reject their own request.");
          }
          const principalId = await principalForUser(tx, caller.userId);
          const held = principalId ? await activeCapabilities(tx, principalId) : new Set<string>();
          const applicable = approvalRequirements(target.operation).some((requirement) =>
            held.has(requirement.capability),
          );
          if (!applicable) {
            throw new SubmissionError(403, "You do not hold an approval authority for this request.");
          }
        }

        await closeRecoveryRequest(tx, { requestId: target.id, status: input.status });

        await recordSecurityAuditEvent(tx, {
          environment: config.environment,
          category: "RECOVERY",
          outcome: "ALLOWED",
          action: "RECOVERY_CLOSED",
          scope: `recovery:${target.operation}`,
          actorUserId: caller.userId,
          subjectUserId: target.subjectUserId,
          correlationId,
          resultCode: input.status,
          evidence: { requestId: target.id, revision: target.revision },
        });

        return { requestId: target.id, status: input.status };
      });

      return securityJson({ closed: true, ...closed });
    }

    if (input.action === "EXECUTE") {
      const needsPassword = true;
      const passwordHash = input.newPassword ? await hash(input.newPassword, 12) : undefined;

      const executed = await prisma.$transaction(async (tx) => {
        const target = await loadRequest(tx, input.requestId);
        if (target.subjectUserId !== caller.userId) {
          throw new SubmissionError(403, "Only the subject may execute their own recovery.");
        }
        if (needsPassword && target.operation !== "FACTOR_REPLACEMENT" && !passwordHash) {
          throw new SubmissionError(400, "A new password is required for this operation.");
        }

        const result = await executeRecovery(tx, {
          requestId: target.id,
          newPasswordHash: passwordHash,
        });

        await recordSecurityAuditEvent(tx, {
          environment: config.environment,
          category: "RECOVERY",
          outcome: "ALLOWED",
          action: "RECOVERY_EXECUTED",
          scope: `recovery:${target.operation}`,
          actorUserId: caller.userId,
          subjectUserId: target.subjectUserId,
          correlationId,
          resultCode: "REAUTH_REQUIRED",
          evidence: { requestId: target.id, revision: target.revision },
        });

        return result;
      });

      return securityJson({ executed: true, ...executed, reauthenticationRequired: true });
    }

    const release = await reserveWebAuthnAttempt(request, caller.userId);

    if (input.action === "SUBJECT_PROOF_OPTIONS" || input.action === "SUBJECT_PROOF") {
      const options = await prisma.$transaction(async (tx) => {
        const target = await loadRequest(tx, input.requestId);
        if (target.subjectUserId !== caller.userId) {
          throw new SubmissionError(403, "Only the subject may prove this request.");
        }
        const actionDigest = subjectProofActionDigest(target.requestDigest, target.revision);
        const candidate = await candidateRecordId(tx, target);

        if (input.action === "SUBJECT_PROOF_OPTIONS") {
          return beginAssertion(tx, {
            userId: caller.userId,
            sessionId: caller.session.sessionId,
            purpose: "RECOVERY_SUBJECT_PROOF",
            actionDigest,
            config,
            additionalCredentialRecordIds: candidate ? [candidate] : [],
          });
        }

        const assertion = await completeAssertion(tx, {
          userId: caller.userId,
          response: input.response as never,
          purpose: "RECOVERY_SUBJECT_PROOF",
          actionDigest,
          config,
          allowPendingCredentialRecordId: candidate,
        });
        const proved = await recordSubjectProof(tx, {
          requestId: target.id,
          proofChallengeId: assertion.challengeId,
        });

        await recordSecurityAuditEvent(tx, {
          environment: config.environment,
          category: "RECOVERY",
          outcome: "ALLOWED",
          action: "RECOVERY_SUBJECT_PROVED",
          scope: `recovery:${target.operation}`,
          actorUserId: caller.userId,
          subjectUserId: target.subjectUserId,
          correlationId,
          resultCode: "AWAITING_APPROVALS",
          evidence: {
            requestId: target.id,
            revision: proved.revision,
            credentialRecordId: assertion.credentialRecordId,
          },
        });

        return { proved: true, revision: proved.revision };
      });

      if (input.action === "SUBJECT_PROOF_OPTIONS") return securityJson({ options });
      await release();
      return securityJson(options);
    }

    const result = await prisma.$transaction(async (tx) => {
      const target = await loadRequest(tx, input.requestId);
      if (target.subjectUserId === caller.userId) {
        throw new SubmissionError(403, "The subject of a recovery request cannot approve it.");
      }
      const principalId = await principalForUser(tx, caller.userId);
      if (!principalId) {
        throw new SubmissionError(403, "You have no governed identity.");
      }
      if (target.subjectPrincipalId && target.subjectPrincipalId === principalId) {
        throw new SubmissionError(
          403,
          "The subject of a recovery request cannot approve it, including through another account.",
        );
      }
      const held = await activeCapabilities(tx, principalId);
      if (!held.has(input.capability)) {
        throw new SubmissionError(403, "You do not hold that approval authority.");
      }
      const applicable = approvalRequirements(target.operation).some(
        (requirement) => requirement.capability === input.capability,
      );
      if (!applicable) {
        throw new SubmissionError(403, "That authority does not apply to this operation.");
      }

      const actionDigest = approvalActionDigest(target.requestDigest, target.revision);

      if (input.action === "APPROVAL_OPTIONS") {
        return beginAssertion(tx, {
          userId: caller.userId,
          sessionId: caller.session.sessionId,
          purpose: "RECOVERY_APPROVAL",
          actionDigest,
          config,
        });
      }

      const assertion = await completeAssertion(tx, {
        userId: caller.userId,
        response: input.response as never,
        purpose: "RECOVERY_APPROVAL",
        actionDigest,
        config,
      });
      const recorded = await recordApproval(tx, {
        requestId: target.id,
        approverUserId: caller.userId,
        capability: input.capability,
        proofChallengeId: assertion.challengeId,
        evidenceReference: input.evidenceReference,
      });

      await recordSecurityAuditEvent(tx, {
        environment: config.environment,
        category: "APPROVAL",
        outcome: "ALLOWED",
        action: "RECOVERY_APPROVED",
        scope: `recovery:${target.operation}`,
        actorUserId: caller.userId,
        actorPrincipalId: principalId,
        subjectUserId: target.subjectUserId,
        correlationId,
        resultCode: recorded.ready ? "READY" : "AWAITING_APPROVALS",
        evidence: {
          requestId: target.id,
          revision: target.revision,
          capability: input.capability,
          approvalId: recorded.approvalId,
        },
      });

      return { approved: true, ready: recorded.ready, approvalId: recorded.approvalId };
    });

    if (input.action === "APPROVAL_OPTIONS") return securityJson({ options: result });
    await release();
    return securityJson(result);
  } catch (error) {
    return securityError(error);
  }
}
