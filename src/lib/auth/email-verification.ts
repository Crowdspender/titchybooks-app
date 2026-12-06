import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { randomBase64Url } from "./base64url";

// Current-address email verification.
//
// Verification is bound to the address revision the account holds right now, so
// an A -> B -> A change cannot restore a previous verification. Tokens are
// 32 random bytes, stored only as a SHA-256 hash, expire after thirty minutes,
// and are consumed exactly once under a User row lock so a concurrent address
// change cannot race a confirmation.
//
// No migration, login, payment history or password reset ever verifies an
// existing account: verification is only ever established by consuming a token
// issued for the current revision.

export const EMAIL_VERIFICATION_TOKEN_BYTES = 32;
export const EMAIL_VERIFICATION_LIFETIME_MS = 30 * 60_000;

export class EmailVerificationError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "EmailVerificationError";
    this.code = code;
    this.status = status;
  }
}

export function hashVerificationToken(token: string): string {
  return createHash("sha256").update("titchybooks:email-verification:v1").update(token).digest("hex");
}

/**
 * True when the account currently holds a verified address.
 *
 * Both columns must agree: a verification recorded for an earlier revision does
 * not count for the address the account holds now.
 */
export async function isEmailCurrentlyVerified(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ verified: boolean }>>`
    SELECT ("emailVerifiedAt" IS NOT NULL AND "emailVerifiedRevision" = "emailRevision") AS "verified"
      FROM "User" WHERE "id" = ${userId}
  `;
  return rows[0]?.verified === true;
}

export class BuyerEmailUnverifiedError extends Error {
  readonly code = "BUYER_EMAIL_UNVERIFIED";
  readonly status = 403;

  constructor() {
    super("Verify the email address on this account before continuing.");
    this.name = "BuyerEmailUnverifiedError";
  }
}

/**
 * Refuses a new sale or a payment admission for an unverified buyer.
 *
 * The buyer is always identified by the immutable order user id, never by a
 * session or JWT email, so an administrator acting on a buyer's behalf cannot
 * substitute their own verification.
 */
export async function requireVerifiedBuyer(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  if (!(await isEmailCurrentlyVerified(tx, userId))) throw new BuyerEmailUnverifiedError();
}

export interface IssuedVerificationToken {
  token: string;
  expiresAt: Date;
  emailRevision: number;
}

/**
 * Issues a verification token for the address the account holds now, replacing
 * any outstanding token for that account.
 */
export async function issueEmailVerificationToken(
  tx: Prisma.TransactionClient,
  input: { userId: string; now?: Date },
): Promise<IssuedVerificationToken> {
  const now = input.now ?? new Date();

  const rows = await tx.$queryRaw<Array<{ emailRevision: number }>>`
    SELECT "emailRevision" FROM "User" WHERE "id" = ${input.userId} FOR UPDATE
  `;
  const row = rows[0];
  if (!row) throw new EmailVerificationError("USER_NOT_FOUND", "Account not found.", 404);

  // One outstanding token per account; issuing a new one invalidates the old.
  await tx.emailVerificationToken.updateMany({
    where: { userId: input.userId, consumedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  });

  const token = randomBase64Url(EMAIL_VERIFICATION_TOKEN_BYTES);
  const expiresAt = new Date(now.getTime() + EMAIL_VERIFICATION_LIFETIME_MS);

  await tx.emailVerificationToken.create({
    data: {
      userId: input.userId,
      tokenHash: hashVerificationToken(token),
      emailRevision: row.emailRevision,
      expiresAt,
      createdAt: now,
    },
  });

  return { token, expiresAt, emailRevision: row.emailRevision };
}

export interface ConsumedVerificationToken {
  userId: string;
  emailRevision: number;
}

/**
 * Consumes a verification token and marks the current address verified.
 *
 * The User row is locked first so an address change cannot interleave between
 * the revision check and the verification write.
 */
export async function consumeEmailVerificationToken(
  tx: Prisma.TransactionClient,
  input: { token: unknown; now?: Date },
): Promise<ConsumedVerificationToken> {
  const now = input.now ?? new Date();
  if (typeof input.token !== "string" || input.token.length === 0) {
    throw new EmailVerificationError("TOKEN_MISSING", "A verification token is required.");
  }

  const stored = await tx.emailVerificationToken.findUnique({
    where: { tokenHash: hashVerificationToken(input.token) },
    select: {
      id: true,
      userId: true,
      emailRevision: true,
      expiresAt: true,
      consumedAt: true,
      invalidatedAt: true,
    },
  });

  if (!stored) throw new EmailVerificationError("TOKEN_INVALID", "This verification link is not valid.");
  if (stored.consumedAt !== null) {
    throw new EmailVerificationError("TOKEN_SPENT", "This verification link has already been used.");
  }
  if (stored.invalidatedAt !== null) {
    throw new EmailVerificationError("TOKEN_INVALIDATED", "This verification link is no longer valid.");
  }
  if (stored.expiresAt.getTime() <= now.getTime()) {
    throw new EmailVerificationError("TOKEN_EXPIRED", "This verification link has expired.");
  }

  const userRows = await tx.$queryRaw<Array<{ emailRevision: number }>>`
    SELECT "emailRevision" FROM "User" WHERE "id" = ${stored.userId} FOR UPDATE
  `;
  const user = userRows[0];
  if (!user) throw new EmailVerificationError("USER_NOT_FOUND", "Account not found.", 404);

  // The address changed after the token was issued. Confirming it now would
  // verify an address the account no longer holds.
  if (user.emailRevision !== stored.emailRevision) {
    throw new EmailVerificationError(
      "TOKEN_STALE",
      "The email address changed after this link was sent. Request a new one.",
      409,
    );
  }

  const consumed = await tx.emailVerificationToken.updateMany({
    where: { id: stored.id, consumedAt: null, invalidatedAt: null },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) {
    throw new EmailVerificationError("TOKEN_SPENT", "This verification link has already been used.");
  }

  await tx.user.update({
    where: { id: stored.userId },
    data: { emailVerifiedAt: now, emailVerifiedRevision: user.emailRevision },
  });

  return { userId: stored.userId, emailRevision: user.emailRevision };
}

/**
 * Invalidates every outstanding token for an account. Called by any writer that
 * changes the address, in addition to the database trigger that advances the
 * revision.
 */
export async function invalidateOutstandingTokens(
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date = new Date(),
): Promise<number> {
  const result = await tx.emailVerificationToken.updateMany({
    where: { userId, consumedAt: null, invalidatedAt: null },
    data: { invalidatedAt: now },
  });
  return result.count;
}
