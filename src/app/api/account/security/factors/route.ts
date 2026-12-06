import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { requireConfiguredWebAuthn } from "@/lib/auth/environment";
import {
  MAX_ACTIVE_CREDENTIALS,
  beginRegistration,
  completeRegistration,
} from "@/lib/auth/webauthn";
import { enrollmentActionDigest } from "@/lib/auth/action-digests";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";
import {
  boundedJsonBody,
  requireSecurityCaller,
  requireTrustedOrigin,
  reserveWebAuthnAttempt,
  securityError,
  securityJson,
} from "@/lib/auth/security-http";

export const dynamic = "force-dynamic";

/**
 * Passkey factors for the signed-in account.
 *
 * A registration ceremony here creates a PENDING credential and nothing else. A
 * pending credential can never satisfy an elevation or an approval, because
 * every assertion lookup requires an ACTIVE, unrevoked credential. Activation is
 * the governed bootstrap or a dual-control factor replacement, never a request
 * from this route.
 *
 * Revocation is self-service and removes authority only. It cannot create a
 * replacement, cannot reactivate anything, and does not bypass the last-factor
 * recovery path.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("REGISTER_OPTIONS") }).strict(),
  z.object({ action: z.literal("REGISTER_VERIFY"), response: z.unknown() }).strict(),
  z
    .object({
      action: z.literal("REVOKE"),
      credentialRecordId: z.string().min(1).max(64),
    })
    .strict(),
]);

const REVOKE_WINDOW = { limit: 20, windowMs: 60_000 };

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const caller = await requireSecurityCaller();
    const config = requireConfiguredWebAuthn();
    const input = schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);
    const actionDigest = enrollmentActionDigest(caller.userId, config.environment);

    if (input.action === "REVOKE") {
      const limited = await consumeRateLimit(`security:factors:${caller.userId}`, REVOKE_WINDOW);
      if (!limited.allowed) {
        throw new SubmissionError(429, "Too many attempts. Please try again later.");
      }

      const revoked = await prisma.$transaction(async (tx) => {
        const credential = await tx.webAuthnCredential.findFirst({
          where: { id: input.credentialRecordId, userId: caller.userId },
          select: { id: true, status: true, revokedAt: true, environment: true },
        });
        if (!credential) {
          throw new SubmissionError(404, "That passkey is not on this account.");
        }
        if (credential.revokedAt !== null) {
          throw new SubmissionError(409, "That passkey is already revoked.");
        }

        const now = new Date();
        await tx.webAuthnCredential.update({
          where: { id: credential.id },
          data: { revokedAt: now, revokedReason: "USER_REVOKED" },
        });
        // Every elevation minted from this credential loses authority at once
        // rather than at its natural expiry.
        const elevations = await tx.authElevation.updateMany({
          where: { credentialId: credential.id, revokedAt: null },
          data: { revokedAt: now, revokedReason: "CREDENTIAL_REVOKED" },
        });

        await recordSecurityAuditEvent(tx, {
          environment: config.environment,
          category: "REVOCATION",
          outcome: "ALLOWED",
          action: "CREDENTIAL_REVOKED",
          scope: "account/security/factors",
          actorUserId: caller.userId,
          subjectUserId: caller.userId,
          correlationId,
          resultCode: "REVOKED",
          evidence: {
            credentialRecordId: credential.id,
            previousStatus: credential.status,
            revokedElevations: elevations.count,
          },
        });

        return { credentialRecordId: credential.id, revokedElevations: elevations.count };
      });

      return securityJson({ revoked: true, ...revoked });
    }

    const release = await reserveWebAuthnAttempt(request, caller.userId);

    if (input.action === "REGISTER_OPTIONS") {
      const account = await prisma.user.findUnique({
        where: { id: caller.userId },
        select: { email: true, name: true },
      });
      if (!account) throw new SubmissionError(401, "Sign in to continue");

      // Bound the number of outstanding credentials so a caller cannot create
      // unbounded pending rows by repeatedly starting and abandoning ceremonies.
      const outstanding = await prisma.webAuthnCredential.count({
        where: { userId: caller.userId, revokedAt: null },
      });
      if (outstanding >= MAX_ACTIVE_CREDENTIALS) {
        throw new SubmissionError(
          409,
          `This account already holds ${MAX_ACTIVE_CREDENTIALS} passkeys. Revoke one first.`,
        );
      }

      const options = await prisma.$transaction((tx) =>
        beginRegistration(tx, {
          userId: caller.userId,
          userName: account.email,
          userDisplayName: account.name ?? account.email,
          sessionId: caller.session.sessionId,
          actionDigest,
          config,
        }),
      );

      // A challenge is not a success; the reservation stays counted.
      return securityJson({ options });
    }

    const enrolled = await prisma.$transaction(async (tx) => {
      const registration = await completeRegistration(tx, {
        userId: caller.userId,
        response: input.response as never,
        actionDigest,
        config,
      });

      await recordSecurityAuditEvent(tx, {
        environment: config.environment,
        category: "ENROLLMENT",
        outcome: "ALLOWED",
        action: "CREDENTIAL_ENROLLED_PENDING",
        scope: "account/security/factors",
        actorUserId: caller.userId,
        subjectUserId: caller.userId,
        correlationId,
        resultCode: "PENDING",
        evidence: {
          credentialRecordId: registration.credentialRecordId,
        },
      });

      return registration;
    });

    await release();

    return securityJson({
      enrolled: true,
      credentialRecordId: enrolled.credentialRecordId,
      status: "PENDING",
      // Stated explicitly so no interface can imply that enrollment granted
      // authority.
      activationRequired: true,
    });
  } catch (error) {
    return securityError(error);
  }
}
