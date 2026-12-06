import { createHmac } from "crypto";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import type { Prisma } from "@prisma/client";
import { resolveSessionSecret } from "@/lib/env-validation";
import { fromBase64Url, randomBase64Url, toBase64Url } from "./base64url";
import { type WebAuthnEnvironmentConfig } from "./environment";
import { verifyEs256Assertion } from "./es256-signature";

// WebAuthn ceremonies.
//
// Password re-entry is not a second factor. Every privileged elevation and every
// privileged enrollment is a real signature verification against a stored public
// key, with user verification required and an exact RP ID and origin allowlist.
//
// The types below are derived from the installed v9 function signatures rather
// than imported from @simplewebauthn/types, which is a transitive dependency of
// the server package and is therefore not a declared dependency of this project.

export const CHALLENGE_BYTES = 32;
export const CHALLENGE_LIFETIME_MS = 5 * 60_000;
export const MAX_ACTIVE_CREDENTIALS = 10;
/** ES256 is the initially supported algorithm. */
export const SUPPORTED_ALGORITHM_IDS = [-7];

export type ChallengePurpose =
  | "ENROLLMENT"
  | "ELEVATION"
  | "PASSWORD_CHANGE"
  | "RECOVERY_SUBJECT_PROOF"
  | "RECOVERY_APPROVAL";

type RegistrationOptions = Awaited<ReturnType<typeof generateRegistrationOptions>>;
type AuthenticationOptions = Awaited<ReturnType<typeof generateAuthenticationOptions>>;
type RegistrationResponse = Parameters<typeof verifyRegistrationResponse>[0]["response"];
type AuthenticationResponse = Parameters<typeof verifyAuthenticationResponse>[0]["response"];

export class WebAuthnError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 400) {
    super(message);
    this.name = "WebAuthnError";
    this.code = code;
    this.status = status;
  }
}

/**
 * Stable per-account user handle.
 *
 * WebAuthn requires the same user.id for every credential belonging to one
 * account. It is derived from the account id under the session secret so it is
 * stable, is not guessable by an observer, and needs no extra column.
 */
export function stableUserHandle(
  userId: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const secret = resolveSessionSecret(env);
  if (!secret) {
    throw new WebAuthnError(
      "WEBAUTHN_UNCONFIGURED",
      "A session secret is required to derive a WebAuthn user handle.",
      503,
    );
  }
  return createHmac("sha256", secret).update("titchybooks:webauthn-user-handle:v1").update(userId).digest("base64url");
}

export interface IssueChallengeInput {
  userId: string;
  sessionId: string | null;
  purpose: ChallengePurpose;
  /** Digest of the action or enrollment this challenge is bound to. */
  actionDigest: string | null;
  config: WebAuthnEnvironmentConfig;
  now?: Date;
}

/**
 * Issues one challenge, replacing any outstanding challenge for the same session
 * and purpose. Replacing invalidates the previous one rather than leaving two
 * usable challenges.
 */
export async function issueChallenge(
  tx: Prisma.TransactionClient,
  input: IssueChallengeInput,
): Promise<{ challengeId: string; challenge: string; expiresAt: Date }> {
  const now = input.now ?? new Date();
  const expiresAt = new Date(now.getTime() + CHALLENGE_LIFETIME_MS);
  const challenge = randomBase64Url(CHALLENGE_BYTES);

  await tx.webAuthnChallenge.updateMany({
    where: input.sessionId
      ? { sessionId: input.sessionId, purpose: input.purpose, consumedAt: null, supersededAt: null }
      : {
          userId: input.userId,
          purpose: input.purpose,
          sessionId: null,
          consumedAt: null,
          supersededAt: null,
        },
    data: { supersededAt: now },
  });

  const created = await tx.webAuthnChallenge.create({
    data: {
      challenge,
      userId: input.userId,
      sessionId: input.sessionId,
      purpose: input.purpose,
      environment: input.config.environment,
      rpId: input.config.rpId,
      actionDigest: input.actionDigest,
      expiresAt,
      createdAt: now,
    },
    select: { id: true },
  });

  return { challengeId: created.id, challenge, expiresAt };
}

export interface ConsumedChallenge {
  challengeId: string;
  challenge: string;
}

/**
 * Consumes a challenge exactly once.
 *
 * The update is conditional on the challenge still being unconsumed, so two
 * concurrent ceremonies cannot both spend the same challenge.
 */
export async function consumeChallenge(
  tx: Prisma.TransactionClient,
  input: {
    challenge: unknown;
    userId: string;
    purpose: ChallengePurpose;
    actionDigest: string | null;
    config: WebAuthnEnvironmentConfig;
    now?: Date;
  },
): Promise<ConsumedChallenge> {
  const now = input.now ?? new Date();
  if (typeof input.challenge !== "string" || input.challenge.length === 0) {
    throw new WebAuthnError("CHALLENGE_MISSING", "A challenge is required.", 400);
  }

  const existing = await tx.webAuthnChallenge.findUnique({
    where: { challenge: input.challenge },
    select: {
      id: true,
      userId: true,
      purpose: true,
      environment: true,
      rpId: true,
      actionDigest: true,
      expiresAt: true,
      consumedAt: true,
      supersededAt: true,
    },
  });

  if (!existing || existing.userId !== input.userId || existing.purpose !== input.purpose) {
    throw new WebAuthnError("CHALLENGE_INVALID", "This challenge is not valid for this request.", 400);
  }
  // An environment or RP mismatch means the ceremony crossed an environment
  // boundary, which must never be accepted.
  if (existing.environment !== input.config.environment || existing.rpId !== input.config.rpId) {
    throw new WebAuthnError("CHALLENGE_ENVIRONMENT", "This challenge belongs to another environment.", 400);
  }
  if (existing.actionDigest !== input.actionDigest) {
    throw new WebAuthnError("CHALLENGE_ACTION", "This challenge was issued for a different action.", 400);
  }
  if (existing.consumedAt !== null || existing.supersededAt !== null) {
    throw new WebAuthnError("CHALLENGE_SPENT", "This challenge has already been used.", 400);
  }
  if (existing.expiresAt.getTime() <= now.getTime()) {
    throw new WebAuthnError("CHALLENGE_EXPIRED", "This challenge has expired.", 400);
  }

  const consumed = await tx.webAuthnChallenge.updateMany({
    where: { id: existing.id, consumedAt: null, supersededAt: null },
    data: { consumedAt: now },
  });
  if (consumed.count !== 1) {
    throw new WebAuthnError("CHALLENGE_SPENT", "This challenge has already been used.", 400);
  }

  return { challengeId: existing.id, challenge: input.challenge };
}

async function activeCredentials(
  tx: Prisma.TransactionClient,
  userId: string,
  config: WebAuthnEnvironmentConfig,
  additionalRecordIds: readonly string[] = [],
) {
  return tx.webAuthnCredential.findMany({
    where: {
      userId,
      revokedAt: null,
      environment: config.environment,
      rpId: config.rpId,
      OR: [
        { status: "ACTIVE" },
        ...(additionalRecordIds.length > 0
          ? [{ status: "PENDING" as const, id: { in: [...additionalRecordIds] } }]
          : []),
      ],
    },
    select: {
      id: true,
      credentialId: true,
      publicKey: true,
      counter: true,
      transports: true,
    },
    orderBy: { enrolledAt: "asc" },
  });
}

/**
 * Begins a registration ceremony. The credential this creates is PENDING and
 * powerless: activation requires the governed bootstrap approvals.
 */
export async function beginRegistration(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    userName: string;
    userDisplayName: string;
    sessionId: string | null;
    actionDigest: string | null;
    config: WebAuthnEnvironmentConfig;
    now?: Date;
  },
): Promise<RegistrationOptions> {
  const existing = await tx.webAuthnCredential.findMany({
    where: {
      userId: input.userId,
      revokedAt: null,
      environment: input.config.environment,
      rpId: input.config.rpId,
    },
    select: { credentialId: true, transports: true },
  });

  const issued = await issueChallenge(tx, {
    userId: input.userId,
    sessionId: input.sessionId,
    purpose: "ENROLLMENT",
    actionDigest: input.actionDigest,
    config: input.config,
    now: input.now,
  });

  return generateRegistrationOptions({
    rpName: "Titchybooks",
    rpID: input.config.rpId,
    userID: stableUserHandle(input.userId),
    userName: input.userName,
    userDisplayName: input.userDisplayName,
    // v9 accepts a string challenge but treats it as UTF-8 text and re-encodes it,
    // which would hand the browser a value that is not the stored challenge and
    // make every verification fail as CHALLENGE_INVALID. The bytes are passed so
    // the option round-trips to exactly the row consumeChallenge() looks up.
    challenge: fromBase64Url(issued.challenge),
    timeout: CHALLENGE_LIFETIME_MS,
    // "none" avoids collecting attestation identity the application does not need.
    attestationType: "none",
    excludeCredentials: existing.map((credential) => ({
      // v9 takes BufferSource ids on the server side and base64url-encodes them
      // into the JSON the browser receives.
      id: fromBase64Url(credential.credentialId),
      type: "public-key" as const,
      transports: credential.transports as never,
    })),
    authenticatorSelection: {
      userVerification: "required",
      residentKey: "preferred",
    },
    supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
  });
}

export interface CompletedRegistration {
  credentialRecordId: string;
  credentialId: string;
}

/**
 * Verifies a registration response and stores the resulting public credential as
 * PENDING. No private authenticator key ever reaches the application.
 */
export async function completeRegistration(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    response: RegistrationResponse;
    actionDigest: string | null;
    config: WebAuthnEnvironmentConfig;
    manifestId?: string | null;
    now?: Date;
  },
): Promise<CompletedRegistration> {
  const now = input.now ?? new Date();

  // The challenge is consumed before verification so a failed verification
  // cannot be retried against the same challenge.
  const consumed = await consumeChallenge(tx, {
    challenge: input.response?.response?.clientDataJSON
      ? extractChallengeFromClientData(input.response.response.clientDataJSON)
      : null,
    userId: input.userId,
    purpose: "ENROLLMENT",
    actionDigest: input.actionDigest,
    config: input.config,
    now,
  });

  const verification = await verifyRegistrationResponse({
    response: input.response,
    expectedChallenge: consumed.challenge,
    expectedOrigin: input.config.origins,
    expectedRPID: input.config.rpId,
    requireUserVerification: true,
    supportedAlgorithmIDs: SUPPORTED_ALGORITHM_IDS,
  });

  if (!verification.verified || !verification.registrationInfo) {
    throw new WebAuthnError("REGISTRATION_REJECTED", "The registration could not be verified.", 400);
  }

  const info = verification.registrationInfo;
  const credentialId = toBase64Url(info.credentialID);

  if (info.rpID && info.rpID !== input.config.rpId) {
    throw new WebAuthnError("REGISTRATION_RP", "The registration used an unexpected RP ID.", 400);
  }

  const created = await tx.webAuthnCredential.create({
    data: {
      userId: input.userId,
      credentialId,
      publicKey: toBase64Url(info.credentialPublicKey),
      counter: info.counter,
      deviceType: info.credentialDeviceType,
      backedUp: info.credentialBackedUp,
      transports: (input.response.response.transports ?? []) as string[],
      rpId: input.config.rpId,
      environment: input.config.environment,
      userHandle: stableUserHandle(input.userId),
      aaguid: info.aaguid ?? null,
      attestationFormat: info.fmt ?? null,
      status: "PENDING",
      manifestId: input.manifestId ?? null,
      enrolledAt: now,
    },
    select: { id: true },
  });

  return { credentialRecordId: created.id, credentialId };
}

/**
 * Begins an assertion ceremony for elevation or another action-bound purpose.
 */
export async function beginAssertion(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    sessionId: string | null;
    purpose: ChallengePurpose;
    actionDigest: string | null;
    config: WebAuthnEnvironmentConfig;
    /**
     * PENDING credentials to offer alongside the active ones. Used only by the
     * recovery subject proof, where the subject must demonstrate control of the
     * proposed authenticator before any approval exists.
     */
    additionalCredentialRecordIds?: readonly string[];
    now?: Date;
  },
): Promise<AuthenticationOptions> {
  const credentials = await activeCredentials(
    tx,
    input.userId,
    input.config,
    input.additionalCredentialRecordIds,
  );
  if (credentials.length === 0) {
    throw new WebAuthnError(
      "NO_ACTIVE_CREDENTIAL",
      "No active passkey is enrolled for this environment.",
      403,
    );
  }

  const issued = await issueChallenge(tx, {
    userId: input.userId,
    sessionId: input.sessionId,
    purpose: input.purpose,
    actionDigest: input.actionDigest,
    config: input.config,
    now: input.now,
  });

  return generateAuthenticationOptions({
    // Bytes, not text: v9 re-encodes a string challenge from UTF-8, which would
    // not match the stored row. See beginRegistration().
    challenge: fromBase64Url(issued.challenge),
    timeout: CHALLENGE_LIFETIME_MS,
    userVerification: "required",
    rpID: input.config.rpId,
    allowCredentials: credentials.map((credential) => ({
      id: fromBase64Url(credential.credentialId),
      type: "public-key" as const,
      transports: credential.transports as never,
    })),
  });
}

export interface CompletedAssertion {
  credentialRecordId: string;
  credentialId: string;
  userVerified: boolean;
  /** The consumed challenge row, so an action-bound proof can be recorded. */
  challengeId: string;
}

/**
 * Re-verifies an assertion signature over the exact bytes the authenticator
 * signed, using a DER conversion that pads each component to the curve width.
 *
 * Returns false for anything that cannot be decoded or verified so the caller
 * keeps a single refusal path.
 */
async function verifyAssertionSignature(input: {
  response: AuthenticationResponse;
  credentialPublicKey: Uint8Array;
}): Promise<boolean> {
  const { authenticatorData, clientDataJSON, signature } = input.response.response;
  if (
    typeof authenticatorData !== "string" ||
    typeof clientDataJSON !== "string" ||
    typeof signature !== "string"
  ) {
    return false;
  }
  try {
    return await verifyEs256Assertion({
      authenticatorData: fromBase64Url(authenticatorData),
      clientDataJSON: fromBase64Url(clientDataJSON),
      signature: fromBase64Url(signature),
      credentialPublicKey: input.credentialPublicKey,
    });
  } catch {
    return false;
  }
}

/**
 * Verifies an assertion against a stored credential and advances its counter.
 *
 * The verifier's own counter and backup-state rules are used rather than
 * assuming every credential reports a monotonic counter, so a synced passkey
 * with a zero counter is accepted while a genuine replay is still rejected.
 */
export async function completeAssertion(
  tx: Prisma.TransactionClient,
  input: {
    userId: string;
    response: AuthenticationResponse;
    purpose: ChallengePurpose;
    actionDigest: string | null;
    config: WebAuthnEnvironmentConfig;
    /**
     * One PENDING credential to accept for this ceremony only. Used by the
     * recovery subject proof, where the subject proves control of the proposed
     * authenticator before any approval exists. Never widens ordinary elevation.
     */
    allowPendingCredentialRecordId?: string | null;
    now?: Date;
  },
): Promise<CompletedAssertion> {
  const now = input.now ?? new Date();

  const consumed = await consumeChallenge(tx, {
    challenge: extractChallengeFromClientData(input.response?.response?.clientDataJSON),
    userId: input.userId,
    purpose: input.purpose,
    actionDigest: input.actionDigest,
    config: input.config,
    now,
  });

  const presentedId = input.response?.id;
  if (typeof presentedId !== "string" || presentedId.length === 0) {
    throw new WebAuthnError("ASSERTION_MISSING", "An assertion credential id is required.", 400);
  }

  const credential = await tx.webAuthnCredential.findFirst({
    where: {
      userId: input.userId,
      credentialId: presentedId,
      revokedAt: null,
      environment: input.config.environment,
      rpId: input.config.rpId,
      OR: [
        { status: "ACTIVE" },
        ...(input.allowPendingCredentialRecordId
          ? [
              {
                status: "PENDING" as const,
                id: input.allowPendingCredentialRecordId,
              },
            ]
          : []),
      ],
    },
    select: {
      id: true,
      credentialId: true,
      publicKey: true,
      counter: true,
      transports: true,
    },
  });

  if (!credential) {
    throw new WebAuthnError("ASSERTION_CREDENTIAL", "That passkey is not active for this account.", 403);
  }

  const verification = await verifyAuthenticationResponse({
    response: input.response,
    expectedChallenge: consumed.challenge,
    expectedOrigin: input.config.origins,
    expectedRPID: input.config.rpId,
    requireUserVerification: true,
    authenticator: {
      credentialID: fromBase64Url(credential.credentialId),
      credentialPublicKey: fromBase64Url(credential.publicKey),
      counter: credential.counter,
      transports: credential.transports as never,
    },
  });

  if (!verification.verified) {
    // v9.0.3 does not left-pad a short DER INTEGER to the P-256 width, so a
    // genuine signature whose r or s is under 32 bytes is reported unverified.
    // Re-verify the same signed bytes with a correct conversion before refusing.
    // The library has already accepted the challenge, origin, RP ID, user
    // verification and counter rules by this point, so this only re-checks the
    // cryptography and cannot widen what the ceremony accepts.
    const recovered = await verifyAssertionSignature({
      response: input.response,
      credentialPublicKey: fromBase64Url(credential.publicKey),
    });
    if (!recovered) {
      throw new WebAuthnError("ASSERTION_REJECTED", "The assertion could not be verified.", 403);
    }
  }
  if (!verification.authenticationInfo.userVerified) {
    throw new WebAuthnError("ASSERTION_UNVERIFIED_USER", "User verification is required.", 403);
  }

  await tx.webAuthnCredential.update({
    where: { id: credential.id },
    data: {
      counter: verification.authenticationInfo.newCounter,
      lastUsedAt: now,
    },
  });

  return {
    credentialRecordId: credential.id,
    credentialId: credential.credentialId,
    userVerified: verification.authenticationInfo.userVerified,
    challengeId: consumed.challengeId,
  };
}

/**
 * Reads the challenge the browser signed over. The challenge is not carried in
 * the request body, so it is taken from the signed clientDataJSON and then
 * matched against the stored row by consumeChallenge.
 */
function extractChallengeFromClientData(clientDataJSON: unknown): string | null {
  if (typeof clientDataJSON !== "string") return null;
  try {
    const parsed = JSON.parse(Buffer.from(clientDataJSON, "base64url").toString("utf8")) as {
      challenge?: unknown;
    };
    return typeof parsed.challenge === "string" ? parsed.challenge : null;
  } catch {
    return null;
  }
}
