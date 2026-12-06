import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit, releaseRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import { resolveAuthSession, type ResolvedAuthSession } from "./session-registry";
import { resolveAuthEnvironment, WebAuthnNotConfiguredError, type AuthEnvironmentName } from "./environment";
import { WebAuthnError } from "./webauthn";
import { RecoveryError } from "./recovery";
import { ElevationError } from "./elevation";
import { EmailVerificationError } from "./email-verification";
import { BootstrapError } from "./bootstrap";
import { trustedClientKey } from "./client-key";

// Shared request handling for the account security console.
//
// Every browser mutation here is same-origin, JSON, bounded and rate limited
// before the expensive work. The console is reachable by nonfinancial
// custodians, so nothing in this module requires the ADMIN role.

export const SECURITY_PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, max-age=0",
  "X-Content-Type-Options": "nosniff",
};

export function securityJson(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: SECURITY_PRIVATE_HEADERS });
}

/**
 * Exact trusted origin plus fetch-metadata check. A cross-site POST must never
 * be able to enrol, revoke or change a password on a victim's account.
 */
export function requireTrustedOrigin(request: Request): void {
  const refusal = "Use a same-origin request from your account security page.";
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") {
    throw new SubmissionError(403, refusal);
  }
  const target = new URL(request.url).origin;
  for (const header of ["origin", "referer"]) {
    const value = request.headers.get(header);
    if (!value) continue;
    let presented: string;
    try {
      presented = new URL(value).origin;
    } catch {
      throw new SubmissionError(403, refusal);
    }
    if (presented !== target) throw new SubmissionError(403, refusal);
  }
}

/** Bounded, JSON-typed body. Anything else is refused before parsing. */
export async function boundedJsonBody(request: Request, maxBytes = 64 * 1024): Promise<unknown> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json\s*(;|$)/i.test(contentType)) {
    throw new SubmissionError(415, "A JSON request body is required.");
  }
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
    throw new SubmissionError(413, "Request is too large");
  }
  if (!request.body) throw new SubmissionError(400, "Request body is required");

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new SubmissionError(413, "Request is too large");
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }

  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new SubmissionError(400, "Invalid JSON");
  }
}

export interface SecurityCaller {
  userId: string;
  session: ResolvedAuthSession;
  environment: AuthEnvironmentName;
}

/**
 * Resolves the caller for a security-console mutation.
 *
 * A JWT minted before the session registry existed has no identity and cannot
 * manage factors, sessions or recovery: those actions require a fresh password
 * sign-in. Ordinary access is unaffected.
 */
export async function requireSecurityCaller(): Promise<SecurityCaller> {
  const session = await auth();
  const userId = session?.user?.id ?? null;
  if (!userId) throw new SubmissionError(401, "Sign in to continue");

  const environment = resolveAuthEnvironment();
  if (!environment) {
    throw new SubmissionError(
      503,
      "Account security is not configured for this environment.",
    );
  }

  const identity = session?.user?.authSessionIdentity ?? null;
  const resolved = await prisma.$transaction((tx) => resolveAuthSession(tx, identity));
  if (!resolved || resolved.userId !== userId) {
    throw new SubmissionError(401, "Sign in again to manage account security.");
  }
  return { userId, session: resolved, environment };
}

// Durable shared limits, applied before the expensive ceremony work.
export const WEBAUTHN_ACCOUNT_WINDOW = { limit: 10, windowMs: 15 * 60_000 };
export const WEBAUTHN_IP_WINDOW = { limit: 30, windowMs: 15 * 60_000 };
export const VERIFICATION_ACCOUNT_WINDOW = { limit: 3, windowMs: 60 * 60_000 };
export const VERIFICATION_IP_WINDOW = { limit: 10, windowMs: 60 * 60_000 };
export const RECOVERY_SUBJECT_WINDOW = { limit: 3, windowMs: 24 * 60 * 60_000 };
export const RECOVERY_IP_WINDOW = { limit: 10, windowMs: 60 * 60_000 };

export type ReleaseReservation = () => Promise<void>;

/**
 * Reserves capacity for a WebAuthn challenge or assertion.
 *
 * The coarse IP gate is admitted first so one rate-limited account cannot
 * exhaust a shared address's budget. The returned function refunds both
 * reservations and must only be called after a verified success, so failures
 * keep counting against the limit.
 */
export async function reserveWebAuthnAttempt(
  request: Request,
  userId: string,
): Promise<ReleaseReservation> {
  const ipKey = `webauthn:ip:${trustedClientKey(request)}`;
  const accountKey = `webauthn:account:${userId}`;

  const ip = await consumeRateLimit(ipKey, WEBAUTHN_IP_WINDOW);
  if (!ip.allowed) throw new SubmissionError(429, "Too many attempts. Please try again later.");
  const account = await consumeRateLimit(accountKey, WEBAUTHN_ACCOUNT_WINDOW);
  if (!account.allowed) {
    await releaseRateLimit(ipKey, ip.windowExpiresAt);
    throw new SubmissionError(429, "Too many attempts. Please try again later.");
  }

  return async () => {
    await releaseRateLimit(ipKey, ip.windowExpiresAt).catch(() => undefined);
    await releaseRateLimit(accountKey, account.windowExpiresAt).catch(() => undefined);
  };
}

/**
 * Reserves capacity for an email verification send.
 */
export async function reserveVerificationSend(
  request: Request,
  userId: string,
): Promise<void> {
  const ipKey = `verification:ip:${trustedClientKey(request)}`;
  const accountKey = `verification:account:${userId}`;

  const ip = await consumeRateLimit(ipKey, VERIFICATION_IP_WINDOW);
  if (!ip.allowed) throw new SubmissionError(429, "Too many attempts. Please try again later.");
  const account = await consumeRateLimit(accountKey, VERIFICATION_ACCOUNT_WINDOW);
  if (!account.allowed) {
    await releaseRateLimit(ipKey, ip.windowExpiresAt);
    throw new SubmissionError(429, "Too many attempts. Please try again later.");
  }
}

/**
 * Reserves capacity for a recovery request: 3 per subject per day and 10 per
 * address per hour.
 */
export async function reserveRecoveryRequest(
  request: Request,
  subjectUserId: string,
): Promise<void> {
  const ipKey = `recovery:ip:${trustedClientKey(request)}`;
  const subjectKey = `recovery:subject:${subjectUserId}`;

  const ip = await consumeRateLimit(ipKey, RECOVERY_IP_WINDOW);
  if (!ip.allowed) throw new SubmissionError(429, "Too many attempts. Please try again later.");
  const subject = await consumeRateLimit(subjectKey, RECOVERY_SUBJECT_WINDOW);
  if (!subject.allowed) {
    await releaseRateLimit(ipKey, ip.windowExpiresAt);
    throw new SubmissionError(429, "Too many attempts. Please try again later.");
  }
}

/**
 * Maps a known refusal to a response. Anything unrecognised is a 500 with no
 * detail, so an internal failure never discloses state.
 */
export function securityError(error: unknown): Response {
  if (error instanceof SubmissionError) {
    return securityJson({ error: error.message }, error.status);
  }
  if (error instanceof WebAuthnError) {
    return securityJson({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof RecoveryError) {
    return securityJson({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof ElevationError) {
    return securityJson({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof EmailVerificationError) {
    return securityJson({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof BootstrapError) {
    return securityJson({ error: error.message, code: error.code }, error.status);
  }
  if (error instanceof WebAuthnNotConfiguredError) {
    return securityJson({ error: error.message, code: error.code }, 503);
  }
  if (error instanceof z.ZodError) {
    return securityJson({ error: "Invalid request" }, 400);
  }
  console.error("account-security-failed", {
    errorName: error instanceof Error ? error.name : "unknown",
  });
  return securityJson({ error: "This operation could not be completed." }, 500);
}
