import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { revokeAllAuthSessions, revokeAuthSession } from "@/lib/auth/session-registry";
import { revokeAllElevations } from "@/lib/auth/elevation";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";
import {
  boundedJsonBody,
  requireSecurityCaller,
  requireTrustedOrigin,
  securityError,
  securityJson,
} from "@/lib/auth/security-http";

export const dynamic = "force-dynamic";

/**
 * Registered-session revocation.
 *
 * Revocation removes authority and never grants or reactivates any. REVOKE_ALL
 * also advances the account session epoch, because a stateless JWT has nowhere
 * to record an individual revocation and an attacker may already hold one.
 * Both actions revoke the caller's own session too: there is no way to re-issue
 * a JWT from a route handler, and sparing the session an attacker may hold would
 * defeat the purpose.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("REVOKE_ONE"), sessionId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("REVOKE_ALL") }).strict(),
]);

const WINDOW = { limit: 20, windowMs: 60_000 };

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const caller = await requireSecurityCaller();
    const input = schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);

    const limited = await consumeRateLimit(`security:sessions:${caller.userId}`, WINDOW);
    if (!limited.allowed) {
      throw new SubmissionError(429, "Too many attempts. Please try again later.");
    }

    if (input.action === "REVOKE_ONE") {
      const revoked = await prisma.$transaction(async (tx) => {
        const target = await tx.authSession.findFirst({
          where: { id: input.sessionId, userId: caller.userId },
          select: { id: true, revokedAt: true },
        });
        if (!target) throw new SubmissionError(404, "That session is not on this account.");
        if (target.revokedAt !== null) {
          throw new SubmissionError(409, "That session is already revoked.");
        }

        const now = new Date();
        await revokeAuthSession(tx, target.id, "USER_REVOKED");
        const elevations = await tx.authElevation.updateMany({
          where: { sessionId: target.id, revokedAt: null },
          data: { revokedAt: now, revokedReason: "SESSION_REVOKED" },
        });

        await recordSecurityAuditEvent(tx, {
          environment: caller.environment,
          category: "REVOCATION",
          outcome: "ALLOWED",
          action: "SESSION_REVOKED",
          scope: "account/security/sessions",
          actorUserId: caller.userId,
          subjectUserId: caller.userId,
          correlationId,
          resultCode: "REVOKED",
          evidence: {
            sessionId: target.id,
            revokedElevations: elevations.count,
          },
        });

        return { sessionId: target.id, revokedElevations: elevations.count };
      });

      return securityJson({
        revoked: true,
        ...revoked,
        reauthenticationRequired: revoked.sessionId === caller.session.sessionId,
      });
    }

    const result = await prisma.$transaction(async (tx) => {
      const now = new Date();
      const sessions = await revokeAllAuthSessions(tx, caller.userId, "USER_REVOKED_ALL");
      const elevations = await revokeAllElevations(tx, caller.userId, "USER_REVOKED_ALL");
      await tx.webAuthnChallenge.updateMany({
        where: { userId: caller.userId, consumedAt: null, supersededAt: null },
        data: { supersededAt: now },
      });
      // The epoch is what ends JWTs that were minted before this revocation.
      const bumped = await tx.user.updateMany({
        where: { id: caller.userId },
        data: { sessionEpoch: { increment: 1 } },
      });
      if (bumped.count !== 1) throw new SubmissionError(401, "Sign in to continue");

      await recordSecurityAuditEvent(tx, {
        environment: caller.environment,
        category: "REVOCATION",
        outcome: "ALLOWED",
        action: "ALL_SESSIONS_REVOKED",
        scope: "account/security/sessions",
        actorUserId: caller.userId,
        subjectUserId: caller.userId,
        correlationId,
        resultCode: "REVOKED",
        evidence: { revokedSessions: sessions, revokedElevations: elevations },
      });

      return { sessions, elevations };
    });

    return securityJson({
      revoked: true,
      revokedSessions: result.sessions,
      revokedElevations: result.elevations,
      reauthenticationRequired: true,
    });
  } catch (error) {
    return securityError(error);
  }
}
