import type { Prisma } from "@prisma/client";
import type { ResolvedAuthSession } from "./session-registry";

// Elevation.
//
// An elevation is an immutable fifteen-minute window created by a verified
// WebAuthn assertion. Activity never extends one and nothing overrides it: a
// new assertion creates a new row. The window is additionally clipped by the
// session's own absolute expiry, and the database enforces the fifteen-minute
// bound independently of this module.

export const ELEVATION_WINDOW_MS = 15 * 60_000;

export class ElevationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "ElevationError";
    this.code = code;
    this.status = status;
  }
}

export interface IssuedElevation {
  elevationId: string;
  issuedAt: Date;
  expiresAt: Date;
}

/**
 * Records an elevation for a session that has just completed a verified
 * assertion. The credential must be the one the assertion was verified against.
 */
export async function issueElevation(
  tx: Prisma.TransactionClient,
  input: {
    session: ResolvedAuthSession;
    credentialRecordId: string;
    now?: Date;
  },
): Promise<IssuedElevation> {
  const issuedAt = input.now ?? new Date();
  const windowEnd = new Date(issuedAt.getTime() + ELEVATION_WINDOW_MS);

  // Clipped by the session's absolute expiry: an elevation may never outlive the
  // password session that produced it.
  const expiresAt =
    input.session.expiresAt.getTime() < windowEnd.getTime() ? input.session.expiresAt : windowEnd;

  if (expiresAt.getTime() <= issuedAt.getTime()) {
    throw new ElevationError("SESSION_EXPIRED", "This session can no longer be elevated.", 403);
  }

  const created = await tx.authElevation.create({
    data: {
      userId: input.session.userId,
      sessionId: input.session.sessionId,
      credentialId: input.credentialRecordId,
      issuedAt,
      expiresAt,
      passwordEpoch: input.session.passwordEpoch,
      sessionEpoch: input.session.sessionEpoch,
      recoveryEpoch: input.session.recoveryEpoch,
    },
    select: { id: true },
  });

  return { elevationId: created.id, issuedAt, expiresAt };
}

export interface FreshElevation {
  elevationId: string;
  credentialRecordId: string;
  issuedAt: Date;
  expiresAt: Date;
}

/**
 * Returns the live elevation for a session, or null.
 *
 * Every binding is rechecked: the elevation must be unrevoked and unexpired, its
 * epochs must still match both the account and the session, and the credential
 * it was minted from must still be active and unrevoked. Revoking the credential
 * therefore ends the elevation immediately rather than at its natural expiry.
 */
export async function findFreshElevation(
  tx: Prisma.TransactionClient,
  input: { session: ResolvedAuthSession; now?: Date },
): Promise<FreshElevation | null> {
  const now = input.now ?? new Date();

  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      credentialId: string;
      issuedAt: Date;
      expiresAt: Date;
      passwordEpoch: number;
      sessionEpoch: number;
      recoveryEpoch: number;
    }>
  >`
    SELECT e."id", e."credentialId", e."issuedAt", e."expiresAt",
           e."passwordEpoch", e."sessionEpoch", e."recoveryEpoch"
      FROM "AuthElevation" e
      JOIN "WebAuthnCredential" c ON c."id" = e."credentialId"
     WHERE e."userId" = ${input.session.userId}
       AND e."sessionId" = ${input.session.sessionId}
       AND e."revokedAt" IS NULL
       AND e."expiresAt" > ${now}
       AND c."status" = 'ACTIVE'
       AND c."revokedAt" IS NULL
     ORDER BY e."expiresAt" DESC
     LIMIT 1
  `;

  const row = rows[0];
  if (!row) return null;

  // A credential change, an explicit session revocation or a governed recovery
  // execution advances one of these, which ends every elevation issued before it.
  if (
    row.passwordEpoch !== input.session.passwordEpoch ||
    row.sessionEpoch !== input.session.sessionEpoch ||
    row.recoveryEpoch !== input.session.recoveryEpoch
  ) {
    return null;
  }

  return {
    elevationId: row.id,
    credentialRecordId: row.credentialId,
    issuedAt: row.issuedAt,
    expiresAt: row.expiresAt,
  };
}

/**
 * Revokes one elevation. Revocation removes authority; it never grants any.
 */
export async function revokeElevation(
  tx: Prisma.TransactionClient,
  elevationId: string,
  reason: string,
): Promise<void> {
  await tx.authElevation.updateMany({
    where: { id: elevationId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
}

/**
 * Revokes every live elevation for an account. Used by recovery execution and by
 * explicit revocation, so a recovered or compromised account cannot spend an
 * elevation minted before the event.
 */
export async function revokeAllElevations(
  tx: Prisma.TransactionClient,
  userId: string,
  reason: string,
): Promise<number> {
  const result = await tx.authElevation.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count;
}
