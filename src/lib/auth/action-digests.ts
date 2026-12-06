import { createHash } from "crypto";
import type { AuthEnvironmentName } from "./environment";

// Server-owned action digests for the account security console.
//
// A WebAuthn challenge is bound to one of these, so a proof minted for
// enrollment can never satisfy a password change and a proof minted for one
// account can never satisfy another. The digest is derived entirely from
// server state; nothing in a request body contributes to it.

export function enrollmentActionDigest(
  userId: string,
  environment: AuthEnvironmentName,
): string {
  return createHash("sha256")
    .update("titchybooks:webauthn-enrollment:v1")
    .update(`${environment}:${userId}`)
    .digest("hex");
}

export function passwordChangeActionDigest(
  userId: string,
  environment: AuthEnvironmentName,
): string {
  return createHash("sha256")
    .update("titchybooks:password-change:v1")
    .update(`${environment}:${userId}`)
    .digest("hex");
}
