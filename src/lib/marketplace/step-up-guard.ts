/**
 * Request-bound half of administrator elevation.
 *
 * The password-only HMAC step-up cookie is gone and has no fallback. Password
 * re-entry is not a second factor, so a request that presents only a password —
 * or an old step-up cookie — is refused exactly like one that presents nothing.
 *
 * Elevation now requires all three of:
 *   1. a live server-recorded session issued at password sign-in,
 *   2. a currently granted capability for the action, and
 *   3. a fresh, unrevoked fifteen-minute WebAuthn elevation for that session.
 *
 * Each is re-checked here rather than trusted from the request, and none of them
 * is accepted from a body field. `reassertElevatedAuthorization` repeats the
 * check inside the caller's own transaction so an elevation that expired or was
 * revoked between the route entry and the final service admission boundary still
 * refuses.
 */

import type { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import {
  reassertAuthSession,
  resolveAuthSession,
  type ResolvedAuthSession,
} from "@/lib/auth/session-registry";
import { findFreshElevation, type FreshElevation } from "@/lib/auth/elevation";
import {
  MissingCapabilityError,
  UnmappedActionError,
  requireActionCapability,
  type ActionAuthorization,
  type ProtectedSurface,
} from "@/lib/auth/capabilities";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";
import { resolveAuthEnvironment, type AuthEnvironmentName } from "@/lib/auth/environment";
import { trustedClientKey } from "@/lib/auth/client-key";

/**
 * Thrown when a protected action is attempted without a fresh elevation.
 *
 * 403 rather than 401: the session is valid, the role is valid, and only this
 * additional proof is missing. Answering 401 would make a client treat the
 * request as a signed-out session and discard a still-good cookie.
 *
 * Extends SubmissionError so marketplaceError() maps it by status and records
 * it as an expected 'warn' state rather than a 500 incident.
 */
export class StepUpRequiredError extends SubmissionError {
  constructor(message = "Confirm with your passkey to continue with this action") {
    super(403, message);
  }
}

/**
 * Thrown when the actor holds no capability for the action.
 *
 * Also a SubmissionError so an authorization refusal is never reported as a
 * 500 incident. The message names the missing capability and never reveals
 * which grants other principals hold.
 */
export class CapabilityDeniedError extends SubmissionError {
  constructor(message = "You are not authorized for this action") {
    super(403, message);
  }
}

export interface ElevationAdmission {
  actorId: string;
  surface: ProtectedSurface;
  /**
   * The server-derived action discriminator, or null for a surface whose
   * protection is route-level rather than per action. Never read from a field
   * the caller uses to prove authority — it only selects which capability the
   * action requires.
   */
  action: string | null | undefined;
  correlationId: string;
}

export interface ElevatedAuthorization extends ActionAuthorization {
  session: ResolvedAuthSession;
  elevation: FreshElevation;
  environment: AuthEnvironmentName;
}

/**
 * Resolves the caller's registered session, or null.
 *
 * A token minted before the session registry existed has no identity and
 * therefore cannot authorize a protected action, even though it still grants
 * ordinary access.
 */
export async function resolveActorSession(actorId: string): Promise<ResolvedAuthSession | null> {
  const session = await auth();
  const identity = session?.user?.authSessionIdentity ?? null;
  if (!identity) return null;

  return prisma.$transaction(async (tx) => {
    const resolved = await resolveAuthSession(tx, identity);
    // A session belonging to another account is never usable for this actor.
    if (!resolved || resolved.userId !== actorId) return null;
    return resolved;
  });
}

/**
 * Appends a refusal record.
 *
 * Best effort by design: the refusal itself must stand even when its evidence
 * cannot be written. The opposite rule applies to admitted actions, where a
 * missing record must refuse the action instead.
 */
async function recordDenial(
  input: ElevationAdmission,
  environment: AuthEnvironmentName,
  resultCode: string,
  actorPrincipalId?: string | null,
): Promise<void> {
  try {
    await prisma.$transaction((tx) =>
      recordSecurityAuditEvent(tx, {
        environment,
        category: "PRIVILEGED_DENIAL",
        outcome: "DENIED",
        action: input.action ?? "SURFACE",
        scope: input.surface,
        actorUserId: input.actorId,
        actorPrincipalId: actorPrincipalId ?? null,
        correlationId: input.correlationId,
        resultCode,
      }),
    );
  } catch {
    // Nothing here may turn a refusal into an error or an admission.
  }
}

/**
 * Full admission check for a protected mutation: environment, session,
 * capability, then elevation — in that order, all before any side effect.
 *
 * An action no capability covers is denied rather than defaulted. Successful
 * admission commits its own audit record; if that record cannot be written the
 * action is refused, because a privileged action may not exist without its
 * evidence.
 */
export async function requireElevatedCapability(
  input: ElevationAdmission,
): Promise<ElevatedAuthorization> {
  const environment = resolveAuthEnvironment();
  if (!environment) {
    // An undeclared environment disables privileged action entirely rather than
    // borrowing another environment's configuration.
    throw new StepUpRequiredError(
      "Privileged actions are unavailable until this environment declares its authentication configuration.",
    );
  }

  const session = await resolveActorSession(input.actorId);
  if (!session) {
    await recordDenial(input, environment, "NO_REGISTERED_SESSION");
    throw new StepUpRequiredError();
  }

  let authorization: ActionAuthorization;
  try {
    authorization = await prisma.$transaction((tx) =>
      requireActionCapability(tx, input.actorId, input.surface, input.action),
    );
  } catch (error) {
    if (error instanceof UnmappedActionError) {
      await recordDenial(input, environment, "UNMAPPED_ACTION");
      throw new CapabilityDeniedError(error.message);
    }
    if (error instanceof MissingCapabilityError) {
      await recordDenial(input, environment, "MISSING_CAPABILITY");
      throw new CapabilityDeniedError(error.message);
    }
    throw error;
  }

  const elevation = await prisma.$transaction((tx) => findFreshElevation(tx, { session }));
  if (!elevation) {
    await recordDenial(input, environment, "NO_FRESH_ELEVATION", authorization.principalId);
    throw new StepUpRequiredError();
  }

  // Required successful-action evidence. A failure here must refuse the action.
  await prisma.$transaction((tx) =>
    recordSecurityAuditEvent(tx, {
      environment,
      category: "PRIVILEGED_ADMISSION",
      outcome: "ALLOWED",
      action: input.action ?? "SURFACE",
      scope: input.surface,
      actorUserId: input.actorId,
      actorPrincipalId: authorization.principalId,
      correlationId: input.correlationId,
      resultCode: "ADMITTED",
      evidence: {
        sessionId: session.sessionId,
        elevationId: elevation.elevationId,
        credentialRecordId: elevation.credentialRecordId,
        capabilities: [...authorization.capabilities],
      },
    }),
  );

  return { ...authorization, session, elevation, environment };
}

/**
 * Repeats the admission check inside the caller's transaction, immediately
 * before the final service boundary that performs the effect.
 *
 * This is what stops an elevation that lapsed — or a credential, session or
 * grant revoked — between route entry and the mutation from being spent anyway.
 */
export async function reassertElevatedAuthorization(
  tx: Prisma.TransactionClient,
  authorization: ElevatedAuthorization,
  surface: ProtectedSurface,
  action: string | null | undefined,
): Promise<void> {
  if (!(await reassertAuthSession(tx, authorization.session))) {
    throw new StepUpRequiredError();
  }

  try {
    await requireActionCapability(tx, authorization.session.userId, surface, action);
  } catch (error) {
    if (error instanceof UnmappedActionError || error instanceof MissingCapabilityError) {
      throw new CapabilityDeniedError(error.message);
    }
    throw error;
  }

  const elevation = await findFreshElevation(tx, { session: authorization.session });
  if (!elevation) throw new StepUpRequiredError();
}

/**
 * Convenience for a boundary that has no surrounding transaction of its own.
 */
export async function reassertElevatedAuthorizationNow(
  authorization: ElevatedAuthorization,
  surface: ProtectedSurface,
  action: string | null | undefined,
): Promise<void> {
  await prisma.$transaction((tx) =>
    reassertElevatedAuthorization(tx, authorization, surface, action),
  );
}

/**
 * Maps a guard refusal to a plain JSON response for routes that do not use
 * marketplaceError(). Returns null for anything else so the caller's own error
 * handling stays in charge.
 */
export function elevatedRefusalResponse(error: unknown): Response | null {
  if (error instanceof SubmissionError) {
    return Response.json(
      { error: error.message },
      { status: error.status, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  return null;
}

/**
 * Coarse flood bucket for privileged mutations.
 *
 * A client-supplied forwarding header is not authoritative identity: a request
 * that names someone else's address must not be able to spend that address's
 * budget. Only a platform-set header is trusted; everything else shares one
 * anonymous bucket, which is a flood cap rather than an identity claim.
 */
export const privilegedFloodKey = trustedClientKey;

const PRIVILEGED_MUTATION_WINDOW = { limit: 60, windowMs: 60_000 };
const PRIVILEGED_FLOOD_WINDOW = { limit: 300, windowMs: 60_000 };

/**
 * Durable shared limits applied before the expensive admission work.
 *
 * The 60/account/minute privileged-mutation limit matches the existing
 * marketplace mutation limit; `extra` adds the stricter per-surface limit the
 * legacy pricing configuration PUT requires.
 */
export async function consumePrivilegedMutationLimit(
  request: Request,
  actorId: string,
  extra?: { key: string; limit: number; windowMs: number },
): Promise<void> {
  const account = await consumeRateLimit(`privileged:mutation:${actorId}`, PRIVILEGED_MUTATION_WINDOW);
  if (!account.allowed) throw new SubmissionError(429, "Too many requests. Please try again shortly.");

  const flood = await consumeRateLimit(`privileged:flood:${privilegedFloodKey(request)}`, PRIVILEGED_FLOOD_WINDOW);
  if (!flood.allowed) throw new SubmissionError(429, "Too many requests. Please try again shortly.");

  if (extra) {
    const scoped = await consumeRateLimit(extra.key, { limit: extra.limit, windowMs: extra.windowMs });
    if (!scoped.allowed) throw new SubmissionError(429, "Too many requests. Please try again shortly.");
  }
}
