"use client";

import { useState } from "react";
import { startAuthentication } from "@simplewebauthn/browser";

/**
 * Passkey elevation for privileged marketplace actions.
 *
 * Password re-entry is not a second factor, so this panel performs a real
 * WebAuthn assertion against a stored public key with user verification
 * required. The old password payload and its HMAC cookie are gone with no
 * fallback: the server rejects a password body outright.
 *
 * The panel stays separate from the action forms rather than folding a
 * credential prompt into each submit. A privileged mutation already carries a
 * confirmation checkbox and a frozen request body; a successful elevation here
 * never replays or resubmits anything. When the window lapses the server refuses
 * with 403 and the action form restores itself for resubmission, so an
 * unattended session cannot quietly keep moving money.
 */
export default function AdminStepUpPanel() {
    const [busy, setBusy] = useState(false);
    const [verified, setVerified] = useState(false);
    const [expiresAt, setExpiresAt] = useState<string | null>(null);
    const [message, setMessage] = useState("");

    async function elevate() {
        if (busy) return;
        setBusy(true);
        setMessage("");
        setVerified(false);
        setExpiresAt(null);
        try {
            if (typeof window === "undefined" || !window.PublicKeyCredential) {
                setMessage(
                    "This browser cannot use a passkey, so privileged actions stay locked.",
                );
                return;
            }

            const optionsResponse = await fetch(
                "/api/admin/marketplace/step-up",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ action: "OPTIONS" }),
                },
            );
            const optionsBody: { options?: unknown; error?: string } =
                await optionsResponse
                    .json()
                    .catch(() => ({}));
            if (!optionsResponse.ok || !optionsBody.options) {
                setMessage(
                    optionsBody.error ??
                        "A passkey challenge could not be issued. Nothing was changed.",
                );
                return;
            }

            // A cancelled or failed ceremony throws here; it is never treated as
            // a success and never unlocks anything.
            const assertion = await startAuthentication(
                optionsBody.options as Parameters<
                    typeof startAuthentication
                >[0],
            );

            const verifyResponse = await fetch(
                "/api/admin/marketplace/step-up",
                {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        action: "VERIFY",
                        response: assertion,
                    }),
                },
            );
            const verifyBody: {
                verified?: boolean;
                expiresAt?: string;
                error?: string;
            } = await verifyResponse.json().catch(() => ({}));
            if (!verifyResponse.ok || verifyBody.verified !== true) {
                setMessage(
                    verifyBody.error ??
                        "That passkey could not be verified. Nothing was changed.",
                );
                return;
            }

            setVerified(true);
            setExpiresAt(verifyBody.expiresAt ?? null);
            setMessage("Privileged actions are unlocked for fifteen minutes.");
        } catch (error) {
            const name = error instanceof Error ? error.name : "";
            setMessage(
                name === "NotAllowedError" || name === "AbortError"
                    ? "The passkey prompt was cancelled. Nothing was changed."
                    : "The passkey ceremony could not be completed. Nothing was changed.",
            );
        } finally {
            setBusy(false);
        }
    }

    return (
        <section
            aria-label="Elevate with your passkey"
            className="min-w-0 space-y-2 rounded border border-border p-3"
        >
            <h2 className="text-sm font-semibold">
                Confirm your passkey for privileged actions
            </h2>
            <p className="text-xs leading-relaxed text-text-muted">
                Refunds, payouts, releases, cancellations, order changes and
                pricing changes each move money or custody and cannot be undone
                by you afterwards. Confirm with your passkey to authorise them
                for a fifteen-minute window.
            </p>
            <button
                className="btn btn-secondary btn-sm"
                type="button"
                disabled={busy}
                onClick={elevate}
            >
                {busy ? "Waiting for your passkey…" : "Confirm with passkey"}
            </button>
            <p role="status" className="break-words text-sm">
                {message}
            </p>
            {verified && (
                <p className="text-xs leading-relaxed text-text-muted">
                    The window does not extend with activity
                    {expiresAt
                        ? ` and ends at ${
                            new Date(expiresAt).toLocaleTimeString()
                        }`
                        : ""}. If an action is refused again, confirm once more.
                </p>
            )}
        </section>
    );
}
