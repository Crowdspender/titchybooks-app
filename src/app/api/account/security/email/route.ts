import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { consumeRateLimit } from "@/lib/rate-limit";
import { SubmissionError } from "@/lib/editor/submission-store";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { sendEmailVerificationEmail } from "@/lib/email";
import { requireApplicationOrigin } from "@/lib/deployment-environment";
import { trustedClientKey } from "@/lib/auth/client-key";
import {
  EMAIL_VERIFICATION_LIFETIME_MS,
  consumeEmailVerificationToken,
  isEmailCurrentlyVerified,
  issueEmailVerificationToken,
} from "@/lib/auth/email-verification";
import { recordSecurityAuditEvent, type SecurityAuditCategory, type SecurityAuditOutcome } from "@/lib/auth/audit";
import { resolveAuthEnvironment } from "@/lib/auth/environment";
import {
  SECURITY_PRIVATE_HEADERS,
  boundedJsonBody,
  reserveVerificationSend,
  requireTrustedOrigin,
  securityError,
  securityJson,
} from "@/lib/auth/security-http";

export const dynamic = "force-dynamic";

/**
 * Current-address email verification.
 *
 * SEND is authenticated: only the account holder can ask for a link, and the
 * link is always issued for the address the account holds right now. CONFIRM is
 * deliberately reachable without a session, because the token is the proof of
 * address control and an account holder may open it from another device.
 *
 * Nothing else in the system can mark an address verified. No registration,
 * login, password reset, migration or backfill path verifies an existing
 * account, so an account that never confirmed stays unverified forever.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("SEND") }).strict(),
  z.object({
    action: z.literal("CONFIRM"),
    token: z.string().min(1, "A verification token is required.").max(512),
  }).strict(),
]);

// 32 random bytes make guessing infeasible; this only bounds a flood of
// pointless consume attempts against the unique token index.
const CONFIRM_WINDOW = { limit: 20, windowMs: 15 * 60_000 };

/**
 * Best-effort audit for a customer self-service action.
 *
 * Unlike a privileged admission, verification must never be refused because the
 * append-only audit is unavailable or because AUTH_ENVIRONMENT is undeclared:
 * that would strand every buyer behind a gate no operator can open. The durable
 * record of the action is the consumed token plus User.emailVerifiedAt and
 * emailVerifiedRevision, which no application role can rewrite. The chain entry
 * is additional correlated evidence, not the authority for the outcome.
 */
async function auditVerification(input: {
  action: string;
  outcome: SecurityAuditOutcome;
  resultCode: string;
  correlationId: string;
  actorUserId?: string | null;
  subjectUserId: string;
  revision: number;
}): Promise<void> {
  const environment = resolveAuthEnvironment();
  if (!environment) return;
  await prisma
    .$transaction((tx) =>
      recordSecurityAuditEvent(tx, {
        environment,
        category: "EMAIL_VERIFICATION" as SecurityAuditCategory,
        outcome: input.outcome,
        action: input.action,
        scope: "account/security/email",
        actorUserId: input.actorUserId ?? null,
        subjectUserId: input.subjectUserId,
        correlationId: input.correlationId,
        resultCode: input.resultCode,
        // Neither the address nor the token is ever recorded; the evidence
        // minimiser would drop those keys anyway, so they are never offered.
        evidence: { revision: input.revision },
      }),
    )
    .catch(() => undefined);
}

export async function POST(request: Request) {
  try {
    requireTrustedOrigin(request);
    const input = schema.parse(await boundedJsonBody(request));
    const correlationId = correlationIdFromRequest(request);

    if (input.action === "SEND") {
      const session = await auth();
      const userId = session?.user?.id ?? null;
      if (!userId) throw new SubmissionError(401, "Sign in to continue");
      await reserveVerificationSend(request, userId);

      const issued = await prisma.$transaction(async (tx) => {
        if (await isEmailCurrentlyVerified(tx, userId)) {
          return { alreadyVerified: true as const };
        }
        const account = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { email: true },
        });
        const token = await issueEmailVerificationToken(tx, { userId });
        return { alreadyVerified: false as const, email: account.email, token };
      });

      if (issued.alreadyVerified) {
        return securityJson({ sent: false, alreadyVerified: true });
      }

      // Transport happens after the commit. A send failure leaves the committed
      // token outstanding; it is never treated as verification and never
      // silently downgrades the account.
      const origin = requireApplicationOrigin();
      const verifyUrl = `${origin}/verify-email?token=${encodeURIComponent(issued.token.token)}`;
      const sent = await sendEmailVerificationEmail({
        to: issued.email,
        verifyUrl,
        expiresInMinutes: Math.round(EMAIL_VERIFICATION_LIFETIME_MS / 60_000),
      });
      if (!sent) {
        throw new SubmissionError(
          503,
          "We could not send the verification email. Please try again shortly.",
        );
      }

      await auditVerification({
        action: "EMAIL_VERIFICATION_SENT",
        outcome: "ALLOWED",
        resultCode: "ISSUED",
        correlationId,
        actorUserId: userId,
        subjectUserId: userId,
        revision: issued.token.emailRevision,
      });

      return securityJson({ sent: true, expiresAt: issued.token.expiresAt.toISOString() });
    }

    const limited = await consumeRateLimit(
      `verification:confirm:${trustedClientKey(request)}`,
      CONFIRM_WINDOW,
    );
    if (!limited.allowed) {
      throw new SubmissionError(429, "Too many attempts. Please try again later.");
    }

    const consumed = await prisma.$transaction((tx) =>
      consumeEmailVerificationToken(tx, { token: input.token }),
    );

    await auditVerification({
      action: "EMAIL_VERIFIED",
      outcome: "ALLOWED",
      resultCode: "VERIFIED",
      correlationId,
      subjectUserId: consumed.userId,
      revision: consumed.emailRevision,
    });

    return securityJson({ verified: true, revision: consumed.emailRevision });
  } catch (error) {
    return securityError(error);
  }
}

export async function GET() {
  return Response.json(
    { error: "Use POST to request or confirm email verification." },
    { status: 405, headers: { ...SECURITY_PRIVATE_HEADERS, Allow: "POST" } },
  );
}
