import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { isEmailCurrentlyVerified } from "@/lib/auth/email-verification";
import SignOutEverywhere from "@/components/account/SignOutEverywhere";
import RequestEmailVerification from "@/components/account/RequestEmailVerification";
import SecurityConsole from "@/components/account/SecurityConsole";

export const dynamic = "force-dynamic";

export default async function AccountSecurityPage() {
    const session = await auth();
    if (!session?.user?.id) redirect("/login?callbackUrl=/dashboard/security");

    const emailVerified = await prisma.$transaction((tx) =>
        isEmailCurrentlyVerified(tx, session.user!.id)
    );

    return (
        <main className="mx-auto max-w-2xl px-4 py-10">
            <h1 className="mb-2 text-2xl font-semibold">Account security</h1>
            <p className="mb-8 text-sm text-gray-600">{session.user.email}</p>

            <section
                aria-labelledby="email-heading"
                className="rounded-lg border p-6"
            >
                <h2 id="email-heading" className="mb-2 text-lg font-medium">
                    Email address
                </h2>
                <RequestEmailVerification verified={emailVerified} />
            </section>

            {
                /*
              The console is deliberately not gated on the ADMIN role: a nonfinancial
              custodian must be able to hold an approval capability, enrol a passkey,
              revoke a session or see that a recovery is locked without being granted
              financial administration. Every authority it acts on is read from the
              server's own overview, never from the role.
            */
            }
            <div className="mt-8">
                <SecurityConsole />
            </div>

            <section
                aria-labelledby="sign-out-everywhere-heading"
                className="mt-8 rounded-lg border p-6"
            >
                <h2
                    id="sign-out-everywhere-heading"
                    className="mb-4 text-lg font-medium"
                >
                    Sign out everywhere
                </h2>
                <SignOutEverywhere />
            </section>

            <section
                aria-labelledby="password-reset-heading"
                className="mt-8 rounded-lg border p-6"
            >
                <h2
                    id="password-reset-heading"
                    className="mb-2 text-lg font-medium"
                >
                    Forgotten password
                </h2>
                <p className="text-sm text-gray-700">
                    Resetting your password this way also ends every signed-in
                    session. If this account holds any privileged capability,
                    the governed recovery above is the only route that can
                    complete a reset.{" "}
                    <a className="underline" href="/forgot-password">
                        Request a password reset
                    </a>
                    .
                </p>
            </section>
        </main>
    );
}
