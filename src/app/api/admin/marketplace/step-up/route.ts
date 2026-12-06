import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { clientIp, consumeRateLimit, releaseRateLimit } from "@/lib/rate-limit";
import {
  marketplaceActor,
  marketplaceBody,
  marketplaceError,
  marketplaceJson,
} from "@/lib/marketplace/http";
import { requireConfiguredWebAuthn } from "@/lib/auth/environment";
import { beginAssertion, completeAssertion, WebAuthnError } from "@/lib/auth/webauthn";
import { resolveAuthSession } from "@/lib/auth/session-registry";
import { issueElevation, ELEVATION_WINDOW_MS } from "@/lib/auth/elevation";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";

export const dynamic = 'force-dynamic';

/**
 * Administrator elevation ceremony.
 *
 * The password-only step-up that used to live here is removed with no fallback:
 * the schema below no longer accepts a `password` field, so a password payload
 * is rejected by validation rather than being quietly downgraded. Password
 * re-entry is not a second factor.
 *
 * OPTIONS issues a challenge bound to this session and environment. VERIFY
 * submits the browser's assertion, which is checked against a stored public key
 * with user verification required and an exact RP ID and origin allowlist. A
 * verified assertion records a new immutable fifteen-minute elevation; it never
 * extends an existing one.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("OPTIONS") }).strict(),
  z.object({ action: z.literal("VERIFY"), response: z.unknown() }).strict(),
]);

const ACCOUNT_WINDOW = { limit: 10, windowMs: 15 * 60_000 };
const IP_WINDOW = { limit: 30, windowMs: 15 * 60_000 };

export async function POST(request: Request) {
  try {
    const actor = await marketplaceActor(true);
    const input = schema.parse(await marketplaceBody(request));

    // Absent or inconsistent environment configuration disables the ceremony
    // entirely rather than falling back to another environment's values.
    const config = requireConfiguredWebAuthn();

    const accountKey = `elevation:${actor.id}`;
    const ipKey = `elevation-ip:${clientIp(request)}`;

    // Reserve capacity before the ceremony, and admit the coarse IP gate first
    // so one rate-limited account cannot exhaust a shared NAT's budget.
    const ipRl = await consumeRateLimit(ipKey, IP_WINDOW);
    if (!ipRl.allowed) {
      return marketplaceJson({ error: 'Too many attempts. Please try again later.' }, 429);
    }
    const accountRl = await consumeRateLimit(accountKey, ACCOUNT_WINDOW);
    if (!accountRl.allowed) {
      await releaseRateLimit(ipKey, ipRl.windowExpiresAt);
      return marketplaceJson({ error: 'Too many attempts. Please try again later.' }, 429);
    }

    const session = await auth();
    const identity = session?.user?.authSessionIdentity ?? null;

    if (input.action === "OPTIONS") {
      const options = await prisma.$transaction(async (tx) => {
        const resolved = await resolveAuthSession(tx, identity);
        if (!resolved || resolved.userId !== actor.id) return null;
        return beginAssertion(tx, {
          userId: actor.id,
          sessionId: resolved.sessionId,
          purpose: "ELEVATION",
          actionDigest: null,
          config,
        });
      });

      if (!options) {
        return marketplaceJson(
          { error: 'This session cannot be elevated. Sign in again.' },
          403,
        );
      }

      // A challenge is not a success; keep the attempt counted.
      return marketplaceJson({ options });
    }

    const result = await prisma.$transaction(async (tx) => {
      const resolved = await resolveAuthSession(tx, identity);
      if (!resolved || resolved.userId !== actor.id) return null;

      const assertion = await completeAssertion(tx, {
        userId: actor.id,
        response: input.response as never,
        purpose: "ELEVATION",
        actionDigest: null,
        config,
      });

      const elevation = await issueElevation(tx, {
        session: resolved,
        credentialRecordId: assertion.credentialRecordId,
      });

      // Required successful-action evidence commits with the mutation.
      await recordSecurityAuditEvent(tx, {
        environment: config.environment,
        category: "PRIVILEGED_ADMISSION",
        outcome: "ALLOWED",
        action: "ELEVATION_ISSUED",
        scope: "ELEVATION",
        actorUserId: actor.id,
        subjectUserId: actor.id,
        correlationId: elevation.elevationId,
        resultCode: "ELEVATED",
        evidence: {
          elevationId: elevation.elevationId,
          credentialRecordId: assertion.credentialRecordId,
          expiresAt: elevation.expiresAt.toISOString(),
        },
      });

      return { elevation, assertion };
    });

    if (!result) {
      return marketplaceJson({ error: 'This session cannot be elevated. Sign in again.' }, 403);
    }

    // A verified assertion is a real factor success, so the reservations are
    // refunded; a failure above keeps them counted.
    await Promise.all([
      releaseRateLimit(accountKey, accountRl.windowExpiresAt),
      releaseRateLimit(ipKey, ipRl.windowExpiresAt),
    ]);

    return marketplaceJson({
      verified: true,
      expiresInMs: ELEVATION_WINDOW_MS,
      expiresAt: result.elevation.expiresAt.toISOString(),
    });
  } catch (error) {
    if (error instanceof WebAuthnError) {
      // A missing, pending, revoked or unverifiable credential is an expected
      // operator state, not an incident: the panel has to be able to tell the
      // operator to enrol or re-enrol instead of reporting a server failure.
      return marketplaceJson({ error: error.message, code: error.code }, error.status);
    }
    return marketplaceError(error);
  }
}
