import NextAuth from "next-auth";
import Credentials from "next-auth/providers/credentials";
import { prisma } from "@/lib/prisma";
import { clientIp, consumeRateLimit, releaseRateLimit } from "@/lib/rate-limit";
import { sessionBinding, SessionRevokedError, verifySessionBinding, verifySessionEpoch } from "@/lib/session-binding";
import { compare } from "bcryptjs";

declare module "next-auth" {
  interface User {
    role: string;
    // Credential binding issued at sign-in; never exposed through the session.
    sessionBinding?: string | null;
    // Revocation counter the token was issued at; never exposed through the session.
    sessionEpoch?: number;
  }
  interface Session {
    user: {
      id: string;
      email: string;
      name?: string | null;
      role: string;
    };
  }
}

declare module "@auth/core/jwt" {
  interface JWT {
    id: string;
    role: string;
    binding?: string | null;
    epoch?: number;
  }
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: [
    Credentials({
      name: "credentials",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
      },
      async authorize(credentials, request) {
        if (!credentials?.email || !credentials?.password) {
          return null;
        }

        const email = credentials.email as string;
        const password = credentials.password as string;

        // Durable brute-force guard: cap failed verifications per email and
        // per client IP per window, so one client cannot exhaust the per-email
        // allowance across many accounts. This also bounds the bcrypt CPU cost
        // an attacker can force. Exceeding either limit looks exactly like a
        // wrong password to the caller (no account-enumeration signal).
        const emailWindow = { limit: 15, windowMs: 15 * 60_000 };
        const ipWindow = { limit: 30, windowMs: 15 * 60_000 };
        const emailKey = `login:${email.toLowerCase()}`;
        const ipKey = `login-ip:${clientIp(request)}`;
        // Atomically reserve capacity before the expensive password
        // comparison; a read-only peek would let concurrent requests all pass
        // the gate and run bcrypt before any of them counted. The IP bucket
        // is admitted FIRST: it is the coarse anti-spray gate, and an email
        // denial must not spend the client's shared IP budget (that would let
        // an attacker lock out a whole NAT by hammering one rate-limited
        // account). Denied admissions never reach bcrypt.
        const ipRl = await consumeRateLimit(ipKey, ipWindow);
        if (!ipRl.allowed) return null;
        const emailRl = await consumeRateLimit(emailKey, emailWindow);
        if (!emailRl.allowed) {
          // Refund the IP reservation, bound to the exact window that created
          // it so the refund cannot land in a later replacement window.
          await releaseRateLimit(ipKey, ipRl.windowExpiresAt);
          return null;
        }

        const user = await prisma.user.findUnique({
          where: { email },
        });

        const isValid = user ? await compare(password, user.passwordHash) : false;
        if (!user || !isValid) {
          // The reservation already counted this failure against both the
          // account and the client; nothing more to consume.
          return null;
        }

        // Success refunds both reservations so legitimate sign-ins never spend
        // the brute-force budget, while every wrong guess stays counted. Each
        // refund is bound to the window its reservation was made in.
        await Promise.all([
          releaseRateLimit(emailKey, emailRl.windowExpiresAt),
          releaseRateLimit(ipKey, ipRl.windowExpiresAt),
        ]);

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          sessionBinding: sessionBinding(user.passwordHash),
          sessionEpoch: user.sessionEpoch,
        };
      },
    }),
  ],
  session: { strategy: "jwt" },
  pages: {
    signIn: "/login",
  },
  // Trust the Host header only when explicitly configured (AUTH_TRUST_HOST=true
  // on Vercel, where the host varies per deployment). Blanket trust lets a
  // spoofed Host header influence callback URLs and redirects.
  trustHost: process.env.AUTH_TRUST_HOST === "true",
  callbacks: {
    // Page protection lives in src/proxy.ts: passing a custom handler to auth()
    // bypasses the `authorized` callback, so it must not be relied on here.
    async jwt({ token, user }) {
      if (user) {
        token.id = user.id!;
        token.role = user.role;
        token.binding = user.sessionBinding ?? null;
        // Only stamped at sign-in. A refresh must not restamp it, or a revoked
        // token would silently re-adopt the account's current epoch.
        token.epoch = user.sessionEpoch ?? 0;
      }
      return token;
    },
    async session({ session, token }) {
      session.user.id = token.id;
      // JWT roles are identity hints, not current authority. All auth() consumers,
      // including the proxy and privileged resource routes, receive the current role.
      // A lookup failure must not throw: Auth.js clears the session cookie when
      // this callback rejects, signing out a user whose JWT is still valid. Degrade
      // to USER instead — fail closed for privilege, keep the session alive.
      try {
        const currentUser = await prisma.user.findUnique({
          where: { id: token.id },
          select: { role: true, passwordHash: true, sessionEpoch: true },
        });
        // A credential change, an explicit revocation or a deleted account must
        // end the session outright: downgrading the role would leave a session
        // issued before a password reset usable for everything a customer can
        // still reach. The epoch check needs no session secret, so it still
        // applies in environments where the credential binding is UNENFORCED.
        if (
          !currentUser ||
          verifySessionBinding(token.binding, currentUser.passwordHash) === "REVOKED" ||
          verifySessionEpoch(token.epoch, currentUser.sessionEpoch) === "STALE"
        ) {
          throw new SessionRevokedError();
        }
        session.user.role = currentUser.role;
      } catch (error) {
        if (error instanceof SessionRevokedError) throw error;
        session.user.role = "USER";
      }
      return session;
    },
  },
});
