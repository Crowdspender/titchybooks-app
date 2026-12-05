import { redirect } from "next/navigation";
import { auth } from "@/auth";
import SignOutEverywhere from "@/components/account/SignOutEverywhere";

export const dynamic = "force-dynamic";

export default async function AccountSecurityPage() {
    const session = await auth();
    if (!session?.user?.id) redirect("/login?callbackUrl=/dashboard/security");

    return (
        <main className="mx-auto max-w-2xl px-4 py-10">
            <h1 className="mb-2 text-2xl font-semibold">Account security</h1>
            <p className="mb-8 text-sm text-gray-600">{session.user.email}</p>

            <section
                aria-labelledby="sign-out-everywhere-heading"
                className="rounded-lg border p-6"
            >
                <h2
                    id="sign-out-everywhere-heading"
                    className="mb-4 text-lg font-medium"
                >
                    Signed-in sessions
                </h2>
                <SignOutEverywhere />
            </section>

            <section
                aria-labelledby="password-heading"
                className="mt-8 rounded-lg border p-6"
            >
                <h2 id="password-heading" className="mb-2 text-lg font-medium">
                    Password
                </h2>
                <p className="text-sm text-gray-700">
                    Resetting your password also ends every signed-in session.
                    {" "}
                    <a className="underline" href="/forgot-password">
                        Request a password reset
                    </a>
                    .
                </p>
            </section>
        </main>
    );
}
