import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { randomBase64Url } from "./base64url";

// Server-recorded session registry.
//
// A stateless JWT cannot be revoked individually and cannot prove when a session
// actually began. Elevation therefore requires a server-recorded session
// identity issued at password authentication. A JWT minted before this table
// existed has no registry row, so it can keep ordinary access until its epoch is
// revoked but can never elevate or authorize a protected action.
//
// The raw identity travels in the signed, HttpOnly session cookie and is never
// stored: only its domain-separated SHA-256 is persisted.

/** Absolute lifetime for a privileged password session. */
export const PRIVILEGED_SESSION_LIFETIME_MS = 12 * 60 * 60_000;
/** Upper bound for an ordinary session registry row; the JWT still governs. */
export const ORDINARY_SESSION_LIFETIME_MS = 30 * 24 * 60 * 60_000;

const IDENTITY_CONTEXT = "titchybooks:auth-session:v1";

export function hashSessionIdentity(identity: string): string {
  return createHash("sha256").update(IDENTITY_CONTEXT).update(identity).digest("hex");
}

export interface IssueAuthSessionInput {
  userId: string;
  privileged: boolean;
  /** Epochs the session is issued at; every elevation must match all three. */
  passwordEpoch: number;
  sessionEpoch: number;
  recoveryEpoch: number;
  now?: Date;
}

export interface IssuedAuthSession {
  sessionId: string;
  /** Raw identity for the session cookie. Never persisted. */
  identity: string;
  authenticatedAt: Date;
  expiresAt: Date;
}

export async function issueAuthSession(
  tx: Prisma.TransactionClient,
  input: IssueAuthSessionInput,
): Promise<IssuedAuthSession> {
  const authenticatedAt = input.now ?? new Date();
  const lifetime = input.privileged
    ? PRIVILEGED_SESSION_LIFETIME_MS
    : ORDINARY_SESSION_LIFETIME_MS;
  const expiresAt = new Date(authenticatedAt.getTime() + lifetime);
  const identity = randomBase64Url(32);

  const created = await tx.authSession.create({
    data: {
      identityHash: hashSessionIdentity(identity),
      userId: input.userId,
      authenticatedAt,
      expiresAt,
      passwordEpoch: input.passwordEpoch,
      sessionEpoch: input.sessionEpoch,
      recoveryEpoch: input.recoveryEpoch,
      privileged: input.privileged,
    },
    select: { id: true },
  });

  return { sessionId: created.id, identity, authenticatedAt, expiresAt };
}

export interface ResolvedAuthSession {
  sessionId: string;
  userId: string;
  privileged: boolean;
  authenticatedAt: Date;
  expiresAt: Date;
  passwordEpoch: number;
  sessionEpoch: number;
  recoveryEpoch: number;
}

/**
 * Resolves a raw session identity to a live registry row whose epochs still
 * match the account. Returns null for an unknown, revoked, expired or stale
 * session; callers must treat null as "no protected authority", never as
 * "ordinary access".
 */
export async function resolveAuthSession(
  tx: Prisma.TransactionClient,
  identity: unknown,
  now: Date = new Date(),
): Promise<ResolvedAuthSession | null> {
  if (typeof identity !== "string" || identity.length === 0) return null;

  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      userId: string;
      privileged: boolean;
      authenticatedAt: Date;
      expiresAt: Date;
      passwordEpoch: number;
      sessionEpoch: number;
      recoveryEpoch: number;
      revokedAt: Date | null;
      userSessionEpoch: number;
      userRecoveryEpoch: number;
      userPasswordHash: string;
    }>
  >`
    SELECT s."id", s."userId", s."privileged", s."authenticatedAt", s."expiresAt",
           s."passwordEpoch", s."sessionEpoch", s."recoveryEpoch", s."revokedAt",
           u."sessionEpoch" AS "userSessionEpoch",
           u."authRecoveryEpoch" AS "userRecoveryEpoch",
           u."passwordHash" AS "userPasswordHash"
      FROM "AuthSession" s
      JOIN "User" u ON u."id" = s."userId"
     WHERE s."identityHash" = ${hashSessionIdentity(identity)}
  `;

  const row = rows[0];
  if (!row) return null;
  if (row.revokedAt !== null) return null;
  if (row.expiresAt.getTime() <= now.getTime()) return null;
  // The stored epochs are compared against the account's current values. A
  // password change, an explicit revocation or a governed recovery execution
  // advances one of them and invalidates every session issued before it.
  if (row.sessionEpoch !== row.userSessionEpoch) return null;
  if (row.recoveryEpoch !== row.userRecoveryEpoch) return null;

  return {
    sessionId: row.id,
    userId: row.userId,
    privileged: row.privileged,
    authenticatedAt: row.authenticatedAt,
    expiresAt: row.expiresAt,
    passwordEpoch: row.passwordEpoch,
    sessionEpoch: row.sessionEpoch,
    recoveryEpoch: row.recoveryEpoch,
  };
}

/**
 * Re-checks an already-resolved session by id inside the caller's transaction.
 *
 * Used at the final service admission boundary: an elevation can lapse, and a
 * session or its credential can be revoked, between the route entry check and
 * the mutation. Returns false rather than throwing so the caller decides the
 * refusal shape.
 */
export async function reassertAuthSession(
  tx: Prisma.TransactionClient,
  session: ResolvedAuthSession,
  now: Date = new Date(),
): Promise<boolean> {
  const rows = await tx.$queryRaw<
    Array<{
      revokedAt: Date | null;
      expiresAt: Date;
      sessionEpoch: number;
      recoveryEpoch: number;
      userSessionEpoch: number;
      userRecoveryEpoch: number;
    }>
  >`
    SELECT s."revokedAt", s."expiresAt", s."sessionEpoch", s."recoveryEpoch",
           u."sessionEpoch" AS "userSessionEpoch",
           u."authRecoveryEpoch" AS "userRecoveryEpoch"
      FROM "AuthSession" s
      JOIN "User" u ON u."id" = s."userId"
     WHERE s."id" = ${session.sessionId}
       AND s."userId" = ${session.userId}
  `;

  const row = rows[0];
  if (!row) return false;
  if (row.revokedAt !== null) return false;
  if (row.expiresAt.getTime() <= now.getTime()) return false;
  if (row.sessionEpoch !== row.userSessionEpoch) return false;
  if (row.recoveryEpoch !== row.userRecoveryEpoch) return false;
  return true;
}

/**
 * Revokes one registered session. Revocation removes authority; it never grants
 * or reactivates another.
 */
export async function revokeAuthSession(
  tx: Prisma.TransactionClient,
  sessionId: string,
  reason: string,
): Promise<void> {
  await tx.authSession.updateMany({
    where: { id: sessionId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
}

/**
 * Revokes every live registered session for an account.
 */
export async function revokeAllAuthSessions(
  tx: Prisma.TransactionClient,
  userId: string,
  reason: string,
): Promise<number> {
  const result = await tx.authSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date(), revokedReason: reason },
  });
  return result.count;
}
