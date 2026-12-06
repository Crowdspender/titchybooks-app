"use client";

import { useState } from "react";

/**
 * Requests an address-ownership link for the address the account holds now.
 *
 * Sending never verifies anything: the account stays unverified until the token
 * is consumed. A refusal to send is reported as-is and never treated as
 * verification.
 */
export default function RequestEmailVerification(
  { verified }: { verified: boolean },
) {
  const [state, setState] = useState<"idle" | "working" | "sent" | "failed">(
    "idle",
  );
  const [message, setMessage] = useState<string>("");

  if (verified) {
    return (
      <p className="text-sm text-gray-700">
        This address is confirmed. Changing it will require confirming the new
        address before the next marketplace purchase.
      </p>
    );
  }

  async function request() {
    setState("working");
    setMessage("");
    try {
      const response = await fetch("/api/account/security/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "SEND" }),
      });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string;
        alreadyVerified?: boolean;
        expiresAt?: string;
      };
      if (response.ok) {
        setState("sent");
        setMessage(
          body.alreadyVerified
            ? "This address is already confirmed."
            : "Check your inbox for the confirmation link. It expires in 30 minutes and can be used once.",
        );
        return;
      }
      setState("failed");
      setMessage(body.error ?? "We could not send the confirmation email.");
    } catch {
      setState("failed");
      setMessage("We could not reach the server. Please try again.");
    }
  }

  return (
    <div>
      <p className="mb-4 text-sm text-gray-700">
        Marketplace purchases require a confirmed email address. Browsing and
        quotes stay available without one.
      </p>
      <button
        type="button"
        onClick={request}
        disabled={state === "working" || state === "sent"}
        className="rounded-md bg-indigo-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
      >
        {state === "working" ? "Sending…" : "Send confirmation link"}
      </button>
      {message && (
        <p
          role={state === "failed" ? "alert" : "status"}
          className={`mt-4 text-sm ${
            state === "failed" ? "text-red-700" : "text-gray-700"
          }`}
        >
          {message}
        </p>
      )}
    </div>
  );
}
