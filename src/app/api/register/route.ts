import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { hash } from "bcryptjs";
import { z } from "zod";
import { consumeRateLimit, clientIp, tooManyRequests } from "@/lib/rate-limit";
import { sendWelcomeEmail } from "@/lib/email";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import { recordSecurityAuditEvent } from "@/lib/auth/audit";
import { resolveAuthEnvironment } from "@/lib/auth/environment";

const registerSchema = z.object({
  name: z.string().min(1, "Name is required"),
  email: z.string().email("Invalid email"),
  password: z.string().min(8, "Password must be at least 8 characters"),
});

/**
 * Best-effort audit for the address this route writes.
 *
 * Registration is an email writer, so it is audited like every other one. It is
 * deliberately best effort and deliberately not inside the creating
 * transaction: a caught failure inside a write transaction would abort it, and
 * a signup must never be refused because the append-only chain is unavailable
 * or because AUTH_ENVIRONMENT is undeclared — that would strand every new
 * account behind a gate no operator can open. The durable record is the User
 * row itself, whose `emailRevision` is advanced by a database trigger for every
 * writer, and whose `emailVerifiedAt` stays null because no registration path
 * verifies an address. The chain entry is correlated evidence, not the
 * authority for the outcome.
 */
async function auditAddressWrite(input: {
  userId: string;
  revision: number;
  correlationId: string;
}): Promise<void> {
  const environment = resolveAuthEnvironment();
  if (!environment) return;
  await prisma
    .$transaction((tx) =>
      recordSecurityAuditEvent(tx, {
        environment,
        category: "EMAIL_VERIFICATION",
        outcome: "ALLOWED",
        action: "EMAIL_ADDRESS_SET",
        scope: "register",
        subjectUserId: input.userId,
        correlationId: input.correlationId,
        resultCode: "REGISTERED_UNVERIFIED",
        // The address itself is never recorded; the evidence minimiser drops
        // such keys anyway, so it is not offered.
        evidence: { revision: input.revision, verified: false, writer: "registration" },
      }),
    )
    .catch(() => undefined);
}

export async function POST(request: Request) {
  try {
    const body = await request.json();
    
    const parsed = registerSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        { error: parsed.error.issues[0].message },
        { status: 400 }
      );
    }

    const { name, email, password } = parsed.data;

    // Durable per-IP signup cap (bcrypt hashing + welcome email make
    // unbounded registration both a CPU and a sending-quota risk).
    const rl = await consumeRateLimit(`register:ip:${clientIp(request)}`, {
      limit: 5,
      windowMs: 10 * 60_000,
    });
    if (!rl.allowed) {
      return tooManyRequests(rl, "Too many sign-up attempts - please try again later.");
    }

    const existing = await prisma.user.findUnique({ where: { email } });
    if (existing) {
      return NextResponse.json(
        { error: "Email already registered" },
        { status: 400 }
      );
    }

    const passwordHash = await hash(password, 12);
    // `emailVerifiedAt` is never set here: no registration path verifies an
    // address, so a new account is unverified until it proves ownership of the
    // address it holds right now.
    const created = await prisma.user.create({
      data: {
        name,
        email,
        passwordHash,
      },
      select: { id: true, emailRevision: true },
    });
    console.info("registration-created");

    await auditAddressWrite({
      userId: created.id,
      revision: created.emailRevision,
      correlationId: correlationIdFromRequest(request),
    });

    // Send welcome email (non-blocking, don't fail registration if email fails)
    try {
      const sent = await sendWelcomeEmail({
        to: email,
        name: name || "User",
      });
      if (!sent) console.warn("registration-welcome-email-unavailable");
    } catch {
      console.warn("registration-welcome-email-unavailable");
      // Don't fail registration if email sending fails
    }

    return NextResponse.json({ success: true }, { status: 201 });
  } catch {
    console.error("registration-failed");
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    );
  }
}
