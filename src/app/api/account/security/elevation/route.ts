import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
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
 * Elevation revocation.
 *
 * An elevation is an immutable fifteen-minute window that activity never
 * extends. Revocation is the only way to end one early, and it removes authority
 * only: it never grants a new window, never extends one, and never bypasses the
 * next ceremony.
 */
const schema = z.object({ action: z.literal("REVOKE") }).strict();

const WINDOW = { limit: 20, windowMs: 60_000 };

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const caller = await requireSecurityCaller();
    schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);

    const limited = await consumeRateLimit(`security:elevation:${caller.userId}`, WINDOW);
    if (!limited.allowed) {
      throw new SubmissionError(429, "Too many attempts. Please try again later.");
    }

    const revoked = await prisma.$transaction(async (tx) => {
      const count = await revokeAllElevations(tx, caller.userId, "USER_REVOKED");
      await recordSecurityAuditEvent(tx, {
        environment: caller.environment,
        category: "REVOCATION",
        outcome: "ALLOWED",
        action: "ELEVATION_REVOKED",
        scope: "account/security/elevation",
        actorUserId: caller.userId,
        subjectUserId: caller.userId,
        correlationId,
        resultCode: "REVOKED",
        evidence: { revokedElevations: count },
      });
      return count;
    });

    return securityJson({ revoked: true, revokedElevations: revoked });
  } catch (error) {
    return securityError(error);
  }
}
