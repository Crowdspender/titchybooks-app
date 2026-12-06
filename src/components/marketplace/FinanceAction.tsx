"use client";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

type Field = {
  name: string;
  label: string;
  type?: "number" | "textarea" | "text";
  min?: number;
  max?: number;
  initial?: string;
  optional?: boolean;
  options?: { value: string; label: string }[];
};
export default function FinanceAction(
  {
    title,
    description,
    fields = [],
    build,
    disabled = false,
    replayable = false,
    recoveryTerm = "reservation",
  }: {
    title: string;
    description: string;
    fields?: Field[];
    build: (form: FormData) => Record<string, unknown>;
    disabled?: boolean;
    replayable?: boolean;
    recoveryTerm?: string;
  },
) {
  const router = useRouter(),
    lock = useRef(false),
    request = useRef<string | null>(null);
  const [busy, setBusy] = useState(false),
    [confirmed, setConfirmed] = useState(false),
    [message, setMessage] = useState("");
  const [attempted, setAttempted] = useState(false),
    [failed, setFailed] = useState(false),
    [frozenBody, setFrozenBody] = useState("");
  async function send(form?: HTMLFormElement) {
    if (lock.current || !confirmed || (disabled && !request.current)) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    setConfirmed(false);
    try {
      if (!request.current) {
        if (!form) {
          throw new Error("Recover the original request from history.");
        }
        // Freeze before I/O. An exact retry never generates a second request key.
        request.current = JSON.stringify({
          ...build(new FormData(form)),
          confirmed: true,
        });
        setFrozenBody(request.current);
      }
      setAttempted(true);
      const response = await fetch("/api/admin/marketplace/finance", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: request.current,
      });
      const result = await response.json();
      if (response.status === 403) {
        // Refused BEFORE execution: a missing capability, a lapsed or revoked
        // passkey elevation, a revoked admin role or a same-origin failure all
        // stop the request before it reaches the financial service, so nothing
        // was reserved, issued or released. Discard the frozen body and restore
        // the form rather than offering ambiguous recovery, which would wrongly
        // imply money may have moved and would push the operator toward
        // reconciling a write that never happened. Entered values stay in the
        // form, and nothing is replayed automatically once a passkey is confirmed.
        request.current = null;
        setFrozenBody("");
        setAttempted(false);
        setFailed(false);
        setMessage(
          result.error ??
            "This action was refused. Confirm your passkey, then submit again.",
        );
        return;
      }
      if (!response.ok) {
        throw new Error(result.error ?? "Finance operation failed.");
      }
      const identity = result.id ?? result.refundId;
      const status = result.status ?? "RECORDED";
      setMessage(
        `${status}${identity ? ` · ${identity}` : ""}. ${
          status === "RECONCILE"
            ? "Observed identity only; reconcile canonically before treating this as a successful refund."
            : status === "RESERVED"
            ? "Funds remain reserved. This does not confirm a transfer."
            : status === "PAID_REFUND_REQUESTED"
            ? `Cancellation intent retained${
              result.refundId ? `; linked refund ${result.refundId}` : ""
            }. No money transfer or shipping change is confirmed.`
            : status === "UNPAID_CLOSED"
            ? "Unstarted unpaid issuance closed. No money was returned."
            : status === "PENDING_RECOVERY"
            ? "New issuance is permanently fenced. Separately confirm recovery from retained history; no closure or refund is confirmed."
            : status === "CLOSED_UNPAID"
            ? "Verified unpaid checkout closed. No money was returned."
            : status === "PAYMENT_WON"
            ? "Ordinary settlement retained. No automatic refund; separately confirm an itemized paid cancellation if required."
            : "Reload and check the retained record before another action."
        }`,
      );
      setFailed(false);
      setConfirmed(false);
      try {
        router.refresh();
      } catch {
        setMessage((current) =>
          `${current} The write is confirmed; history refresh failed. Keep the retained request and reload history.`
        );
      }
    } catch (error) {
      setFailed(Boolean(request.current));
      setMessage(
        `${error instanceof Error ? error.message : "Response unavailable."} ${
          request.current
            ? "The outcome may be ambiguous. Keep the original request; check history and reconcile before any new request."
            : ""
        }`,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return (
    <form
      aria-label={title}
      className="min-w-0 space-y-4 break-words"
      onSubmit={(event) => {
        event.preventDefault();
        void send(event.currentTarget);
      }}
      onChange={() => setConfirmed(false)}
    >
      <h3 className="font-semibold">{title}</h3>
      <p className="text-xs leading-relaxed text-text-muted">{description}</p>
      <fieldset disabled={disabled || busy || attempted} className="space-y-3">
        {fields.map((field) => (
          <label key={field.name} className="block text-sm">
            {field.label}
            {field.type === "textarea"
              ? (
                <textarea
                  className="input mt-2 min-h-24"
                  name={field.name}
                  defaultValue={field.initial}
                  required={!field.optional}
                  maxLength={2000}
                />
              )
              : field.options
              ? (
                <select
                  className="input mt-2"
                  name={field.name}
                  defaultValue={field.initial}
                  required={!field.optional}
                >
                  {field.options.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              )
              : (
                <input
                  className="input mt-2"
                  name={field.name}
                  type={field.type ?? "text"}
                  min={field.min}
                  max={field.max}
                  step={field.type === "number" ? 1 : undefined}
                  defaultValue={field.initial}
                  required={!field.optional}
                  maxLength={1000}
                />
              )}
          </label>
        ))}
      </fieldset>
      {!attempted && (
        <>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={disabled || busy}
              onChange={(event) => {
                event.stopPropagation();
                setConfirmed(event.target.checked);
              }}
            />I reviewed these exact details and authorize this action.
          </label>
          <button
            className="btn btn-secondary btn-sm"
            style={{ whiteSpace: "normal", maxWidth: "100%" }}
            type="submit"
            disabled={disabled || busy || !confirmed}
          >
            {busy ? "Recording…" : title}
          </button>
        </>
      )}
      <p role="status" className="break-words text-sm">{message}</p>
      {attempted && (
        <>
          <details className="text-xs">
            <summary className="cursor-pointer">
              Original request for recovery
            </summary>
            <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded border border-border p-3">{frozenBody}</pre>
          </details>
          {failed && replayable && (
            <>
              <label className="flex items-start gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={confirmed}
                  disabled={busy}
                  onChange={(event) => {
                    event.stopPropagation();
                    setConfirmed(event.target.checked);
                  }}
                />Recover this exact{" "}
                {recoveryTerm}, with the same identity and terms.
              </label>
              <button
                className="btn btn-outline btn-sm"
                style={{ whiteSpace: "normal", maxWidth: "100%" }}
                type="button"
                disabled={!confirmed || busy}
                onClick={() => void send()}
              >
                Retry original {recoveryTerm}
              </button>
            </>
          )}
          <button
            className="block text-sm underline"
            type="button"
            disabled={busy}
            onClick={() => {
              if (
                !failed ||
                window.confirm(
                  "Copy the exact original request before reloading. Browser request persistence is not available. Continue?",
                )
              ) window.location.reload();
            }}
          >
            Reload current history
          </button>
        </>
      )}
    </form>
  );
}
