// Session-to-credential binding for the stateless JWT strategy.
//
// Rationale: a JWT session has no server-side record, so changing the stored
// password hash left every previously issued cookie usable — a stolen session
// survived a password reset. Binding an HMAC of the account's current password
// hash into the token, and re-checking it in the session callback that already
// re-reads the account for its role, makes any credential change revoke every
// session issued before it.
//
// The binding is keyed with the session secret and never leaves the signed
// cookie, so it discloses nothing about the stored hash. It deliberately needs
// no column and no migration: adding a User field to prisma/schema.prisma
// without applying its migration would break every implicit User read in
// production (P2022), and the CI migrate-diff gate requires the migration
// history and the datamodel to agree.

import { createHmac, timingSafeEqual } from "crypto";
import { resolveSessionSecret } from "@/lib/env-validation";

const BINDING_CONTEXT = "titchybooks:session-binding:v1";

function bindingFor(secret: string, passwordHash: string): string {
  return createHmac("sha256", secret).update(BINDING_CONTEXT).update(passwordHash).digest("hex");
}

/**
 * The token claim issued for a credential. Returns null when no session secret
 * is configured, which means enforcement must be skipped rather than guessed:
 * src/instrumentation.ts already refuses to boot production without one, so
 * this only relaxes a secretless local environment.
 */
export function sessionBinding(
  passwordHash: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const secret = resolveSessionSecret(env);
  if (!secret) return null;
  return bindingFor(secret, passwordHash);
}

export type SessionBindingVerdict = "VALID" | "REVOKED" | "UNENFORCED";

/**
 * VALID: the token was issued for the account's current credential.
 * REVOKED: the credential changed, the account row is unusable, or the token
 *          predates binding — the session must be rejected, not downgraded.
 * UNENFORCED: no session secret is configured, so nothing can be verified.
 */
export function verifySessionBinding(
  tokenBinding: unknown,
  passwordHash: unknown,
  env: Record<string, string | undefined> = process.env,
): SessionBindingVerdict {
  const secret = resolveSessionSecret(env);
  if (!secret) return "UNENFORCED";
  if (typeof passwordHash !== "string" || passwordHash.length === 0) return "REVOKED";
  const expected = bindingFor(secret, passwordHash);
  if (typeof tokenBinding !== "string" || tokenBinding.length !== expected.length) return "REVOKED";
  return timingSafeEqual(Buffer.from(tokenBinding, "utf8"), Buffer.from(expected, "utf8"))
    ? "VALID"
    : "REVOKED";
}

/**
 * Thrown from the session callback. Auth.js clears the session cookie when that
 * callback rejects and resolves the request as unauthenticated, which is the
 * required outcome for a revoked session — unlike a lookup failure, which must
 * degrade to USER so a database outage cannot sign out valid holders.
 */
export class SessionRevokedError extends Error {
  readonly code = "SESSION_REVOKED";

  constructor() {
    super("This session was issued before the account credentials changed.");
    this.name = "SessionRevokedError";
  }
}

export type SessionEpochVerdict = "CURRENT" | "STALE";

/**
 * Compares the epoch a token was issued at against the account's current epoch.
 *
 * This exists because the credential binding above can only revoke by changing
 * the stored password hash. A suspected compromise, an operator-initiated
 * revocation, or an explicit "sign out everywhere" must be able to end every
 * session while the account keeps its password, which requires server-side state
 * the stateless JWT cannot carry.
 *
 * A token minted before this column existed carries no epoch claim. It is read
 * as 0, which is what every pre-existing row was created with, so adding the
 * column revokes nothing; the first revocation moves the row to 1 and every
 * token issued before it becomes STALE.
 *
 * There is deliberately no UNENFORCED outcome. The credential binding is skipped
 * when no session secret is configured, because it cannot be computed without
 * one; this compares two integers and needs no secret, so it holds in every
 * environment. Anything unreadable on either side is STALE rather than trusted.
 */
export function verifySessionEpoch(
  tokenEpoch: unknown,
  accountEpoch: unknown,
): SessionEpochVerdict {
  if (!Number.isInteger(accountEpoch) || (accountEpoch as number) < 0) return "STALE";
  // Absent and null both mean "issued before the column existed".
  const presented = tokenEpoch === undefined || tokenEpoch === null ? 0 : tokenEpoch;
  if (!Number.isInteger(presented) || (presented as number) < 0) return "STALE";
  return presented === accountEpoch ? "CURRENT" : "STALE";
}
