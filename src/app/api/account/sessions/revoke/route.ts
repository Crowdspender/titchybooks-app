import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { clientIp, consumeRateLimit, tooManyRequests } from "@/lib/rate-limit";

/**
 * Security revocation: end every session for this account WITHOUT changing its
 * password.
 *
 * This is the reason User.sessionEpoch exists. The credential binding in
 * src/lib/session-binding.ts already revokes on a password change, so a reset
 * needs no help — but a suspected compromise must be revocable while the owner
 * keeps their password, and a stateless JWT has nowhere to record that.
 *
 * The revocation is deliberately total: the caller's own session is revoked too,
 * because there is no way to re-issue a NextAuth JWT from a route handler. That
 * is the safe direction — "sign out everywhere" that silently spares the session
 * an attacker may already hold would be worse than a forced re-login.
 */

function sameOrigin(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const target = new URL(request.url).origin;
  for (const header of ["origin", "referer"]) {
    const value = request.headers.get(header);
    if (value) {
      try {
        if (new URL(value).origin !== target) return false;
      } catch {
        return false;
      }
    }
  }
  return true;
}

export async function POST(request: Request) {
  try {
    // A cross-site POST must not be able to sign a victim out, so the origin
    // check is the security control here, not the rate limit.
    if (!sameOrigin(request)) {
      return NextResponse.json({ error: "Use a same-origin request from your account page." }, { status: 403 });
    }

    const rl = await consumeRateLimit(`session-revoke:ip:${clientIp(request)}`, {
      limit: 10,
      windowMs: 15 * 60_000,
    });
    if (!rl.allowed) {
      return tooManyRequests(rl, "Too many requests - please try again later.");
    }

    // auth() revalidates the caller's own session first, so an already-revoked
    // token cannot be used to keep bumping the epoch.
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Sign in to continue" }, { status: 401 });
    }

    // Atomic increment. Two concurrent revocations must both land; a
    // read-then-write would lose one and could leave a token valid.
    const revoked = await prisma.user.updateMany({
      where: { id: session.user.id },
      data: { sessionEpoch: { increment: 1 } },
    });
    if (revoked.count !== 1) {
      // The account disappeared between the session read and this write.
      return NextResponse.json({ error: "Sign in to continue" }, { status: 401 });
    }

    console.info("session-revoked", { actorId: session.user.id });
    return NextResponse.json({ success: true, reauthenticationRequired: true });
  } catch {
    console.error("session-revocation-failed");
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
