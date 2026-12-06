"use client";

import { useState } from "react";
import { useSearchParams } from "next/navigation";

/**
 * Address-ownership confirmation.
 *
 * The token is consumed by an explicit click, never by rendering this component
 * or by a link prefetch: a GET must not be able to verify an address. A consumed,
 * expired, invalidated or stale token is reported plainly and never retried.
 */
export default function VerifyEmailForm() {
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const [state, setState] = useState<"idle" | "working" | "done" | "failed">(
    "idle",
  );
  const [message, setMessage] = useState<string>("");

  async function confirm() {
    setState("working");
    setMessage("");
    try {
      const response = await fetch("/api/account/security/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "CONFIRM", token }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
      };
      if (response.ok) {
        setState("done");
        setMessage(
          "Your email address is confirmed. You can close this page and continue your purchase.",
        );
        return;
      }
      setState("failed");
      setMessage(body.error ?? "This verification link could not be used.");
    } catch {
      setState("failed");
      setMessage("We could not reach the server. Please try again.");
    }
  }

  return (
    <main className="mx-auto max-w-lg px-4 py-16">
      <h1 className="mb-2 text-2xl font-semibold">
        Confirm your email address
      </h1>
      {!token
        ? (
          <p className="text-sm text-gray-700">
            This page needs the link from your verification email. Request a new
            link from your account security page.
          </p>
        )
        : state === "done"
        ? <p className="text-sm text-gray-700">{message}</p>
        : (
          <>
            <p className="mb-6 text-sm text-gray-700">
              Confirming proves this address belongs to your account.
              Marketplace purchases require a confirmed address.
            </p>
            <button
              type="button"
              onClick={confirm}
              disabled={state === "working"}
              className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
            >
              {state === "working" ? "Confirming…" : "Confirm email address"}
            </button>
            {state === "failed" && (
              <p role="alert" className="mt-4 text-sm text-red-700">
                {message}
              </p>
            )}
          </>
        )}
    </main>
  );
}
