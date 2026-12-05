"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";

/**
 * "Sign out everywhere": revoke every session for this account without changing
 * the password.
 *
 * The revocation includes the session that submits this form, because a route
 * handler cannot re-issue a NextAuth JWT. The success state therefore redirects
 * to the login page rather than pretending the caller is still signed in.
 */
export default function SignOutEverywhere() {
    const router = useRouter();
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    async function revoke() {
        setBusy(true);
        setFailed(false);
        setMessage(null);
        try {
            const response = await fetch("/api/account/sessions/revoke", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({}),
            });
            const result = await response.json().catch(() => ({}));
            if (!response.ok) {
                setFailed(true);
                setMessage(
                    result.error ??
                        "This request could not be completed. Please try again.",
                );
                return;
            }
            setMessage(
                "Every session has been signed out. Redirecting you to sign in again.",
            );
            router.replace("/login");
        } catch {
            setFailed(true);
            setMessage(
                "This request could not be completed. Please try again.",
            );
        } finally {
            setBusy(false);
        }
    }

    return (
        <form
            className="space-y-4"
            aria-label="Sign out of every session"
            onSubmit={(event) => {
                event.preventDefault();
                void revoke();
            }}
        >
            <p className="text-sm text-gray-700">
                This ends every signed-in session for your account, including
                this one. Your password does not change. Use it if you think
                someone else has access to your account.
            </p>
            <button
                type="submit"
                disabled={busy}
                className="rounded-md border border-red-300 px-4 py-2 text-sm font-medium text-red-800 hover:bg-red-50 disabled:opacity-60"
            >
                {busy ? "Signing out everywhere..." : "Sign out everywhere"}
            </button>
            <p
                role="status"
                className={failed
                    ? "text-sm text-red-700"
                    : "text-sm text-gray-700"}
            >
                {message ?? ""}
            </p>
        </form>
    );
}
