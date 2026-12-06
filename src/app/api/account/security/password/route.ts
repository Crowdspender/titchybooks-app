import { z } from "zod";
import { compare, hash } from "bcryptjs";
import { prisma } from "@/lib/prisma";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { requireConfiguredWebAuthn } from "@/lib/auth/environment";
import { beginAssertion, completeAssertion } from "@/lib/auth/webauthn";
import { passwordChangeActionDigest } from "@/lib/auth/action-digests";
import { revokeAllAuthSessions } from "@/lib/auth/session-registry";
import { revokeAllElevations } from "@/lib/auth/elevation";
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
 * Authenticated password change.
 *
 * This is not recovery. It requires the current password plus a fresh,
 * action-bound WebAuthn assertion, and it then invalidates every session and
 * elevation. It never verifies an email address implicitly and never clears or
 * replaces a passkey implicitly.
 *
 * An account with no active passkey cannot change its password here at all: the
 * assertion ceremony fails closed, and the governed recovery path is the only
 * route for a subject who has lost both factors.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("OPTIONS") }).strict(),
  z
    .object({
      action: z.literal("CHANGE"),
      currentPassword: z.string().min(1).max(256),
      newPassword: z.string().min(12, "Use at least 12 characters").max(256),
      response: z.unknown(),
    })
    .strict(),
]);

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const caller = await requireSecurityCaller();
    const config = requireConfiguredWebAuthn();
    const input = schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);
    const actionDigest = passwordChangeActionDigest(caller.userId, config.environment);

    const release = await reserveWebAuthnAttempt(request, caller.userId);

    if (input.action === "OPTIONS") {
      const options = await prisma.$transaction((tx) =>
        beginAssertion(tx, {
          userId: caller.userId,
          sessionId: caller.session.sessionId,
          purpose: "PASSWORD_CHANGE",
          actionDigest,
          config,
        }),
      );
      // A challenge is not a success; the reservation stays counted.
      return securityJson({ options });
    }

    if (input.currentPassword === input.newPassword) {
      throw new SubmissionError(400, "Choose a password you have not used here.");
    }

    const account = await prisma.user.findUnique({
      where: { id: caller.userId },
      select: { passwordHash: true },
    });
    if (!account) throw new SubmissionError(401, "Sign in to continue");

    // The current password is verified before the assertion so a stolen session
    // alone cannot change the credential, and the assertion is verified before
    // the write so a stolen password alone cannot either.
    if (!(await compare(input.currentPassword, account.passwordHash))) {
      throw new SubmissionError(403, "That current password is not correct.");
    }

    // Hashing is deliberately outside the transaction: bcrypt is expensive and
    // holding a row lock across it would serialize unrelated writers.
    const passwordHash = await hash(input.newPassword, 12);

    const changed = await prisma.$transaction(async (tx) => {
      const assertion = await completeAssertion(tx, {
        userId: caller.userId,
        response: input.response as never,
        purpose: "PASSWORD_CHANGE",
        actionDigest,
        config,
      });

      const now = new Date();
      const updated = await tx.user.updateMany({
        where: { id: caller.userId },
        data: { passwordHash, sessionEpoch: { increment: 1 } },
      });
      if (updated.count !== 1) throw new SubmissionError(401, "Sign in to continue");

      const sessions = await revokeAllAuthSessions(tx, caller.userId, "PASSWORD_CHANGED");
      const elevations = await revokeAllElevations(tx, caller.userId, "PASSWORD_CHANGED");
      await tx.webAuthnChallenge.updateMany({
        where: { userId: caller.userId, consumedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });

      await recordSecurityAuditEvent(tx, {
        environment: config.environment,
        category: "AUTHENTICATION",
        outcome: "ALLOWED",
        action: "PASSWORD_CHANGED",
        scope: "account/security/password",
        actorUserId: caller.userId,
        subjectUserId: caller.userId,
        correlationId,
        resultCode: "CHANGED",
        evidence: {
          credentialRecordId: assertion.credentialRecordId,
          revokedSessions: sessions,
          revokedElevations: elevations,
        },
      });

      return { revokedSessions: sessions, revokedElevations: elevations };
    });

    await release();

    return securityJson({
      changed: true,
      revokedSessions: changed.revokedSessions,
      revokedElevations: changed.revokedElevations,
      reauthenticationRequired: true,
    });
  } catch (error) {
    return securityError(error);
  }
}
