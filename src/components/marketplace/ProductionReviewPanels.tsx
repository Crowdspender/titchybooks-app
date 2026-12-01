"use client";

import { useEffect, useRef, useState } from "react";
import type { readProductionClaim } from "@/lib/marketplace/production-leases";
import type {
  listReprints,
  prepareReprintAuthorization,
  prepareReprintClaim,
  readReprint,
  readReprintClaims,
  readReprintEvents,
} from "@/lib/marketplace/production-reprints";

type OriginalHistory = Awaited<ReturnType<typeof readProductionClaim>>;
type Replacement = Awaited<ReturnType<typeof readReprint>>;
type Review = Awaited<ReturnType<typeof prepareReprintAuthorization>>;
type Preparation = Awaited<ReturnType<typeof prepareReprintClaim>>;
type Field = {
  name: string;
  label: string;
  type?: "number" | "textarea";
  min?: number;
  max?: number;
  initial?: string;
  options?: { value: string; label: string }[];
};
type Operation = {
  id: string;
  label: string;
  url: string;
  fields: Field[];
  confirmation: string;
  build: (form: FormData) => Record<string, unknown>;
};
const root = "/api/admin/marketplace/production/reprints";
const requestField: Field = {
  name: "requestKey",
  label: "Original request key",
};
const durationField: Field = {
  name: "leaseSeconds",
  label: "Lease seconds (30–900)",
  type: "number",
  min: 30,
  max: 900,
  initial: "300",
};
const reviewFields: Field[] = [{
  name: "reason",
  label: "Reviewed reason",
  type: "textarea",
  min: 10,
  max: 1000,
}, { name: "evidenceReference", label: "Evidence reference", max: 500 }];
const value = (form: FormData, name: string) =>
  String(form.get(name) ?? "").trim();
const reviewValues = (form: FormData) => ({
  reason: value(form, "reason"),
  evidenceReference: value(form, "evidenceReference"),
});
async function read<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { cache: "no-store", signal });
  const body = await response.json();
  if (!response.ok) {
    throw new Error(
      body.error || `History unavailable (HTTP ${response.status}).`,
    );
  }
  return body;
}

async function replacementSnapshot(path: string, signal?: AbortSignal) {
  const detail = await read<Replacement>(path, signal);
  let preparation: Preparation | null = null, error = "";
  if (detail.state === "UNRESOLVED") {
    try {
      preparation = await read<Preparation>(`${path}/reservation`, signal);
    } catch (cause) {
      if (signal?.aborted) throw cause;
      error = cause instanceof Error
        ? cause.message
        : "Fresh approved requirements unavailable.";
    }
  }
  return { detail, preparation, error };
}

/** Retention is independent of refreshed eligibility. Confirmation and refresh failures are separate outcomes. */
function EvidenceAction(
  { title, operations, disabled, onRetention, onRecorded }: {
    title: string;
    operations: Operation[];
    disabled?: boolean;
    onRetention: (pending: boolean) => void;
    onRecorded: () => Promise<void>;
  },
) {
  const [chosen, setChosen] = useState(""),
    [confirmed, setConfirmed] = useState(false),
    [busy, setBusy] = useState(false);
  const [frozen, setFrozen] = useState<{ url: string; body: string } | null>(
      null,
    ),
    [recorded, setRecorded] = useState(false);
  const [message, setMessage] = useState(""), [reset, setReset] = useState(0);
  const lock = useRef(false);
  const operation = operations.find((row) => row.id === chosen) ??
    operations[0];
  useEffect(() => {
    if (!frozen || recorded) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [frozen, recorded]);
  async function send(form: HTMLFormElement) {
    if (
      lock.current || !confirmed || recorded ||
      !frozen && (disabled || !operation)
    ) return;
    let pending = frozen;
    if (!pending) {
      const data = new FormData(form), key = value(data, "requestKey");
      if (!/^[A-Za-z0-9_-]{1,160}$/.test(key)) {
        setMessage(
          "Supply an original request key with letters, numbers, underscores, or hyphens.",
        );
        return;
      }
      pending = {
        url: operation.url,
        body: JSON.stringify({ requestKey: key, ...operation.build(data) }),
      };
      setFrozen(pending);
      onRetention(true);
    }
    lock.current = true;
    setBusy(true);
    setConfirmed(false);
    setMessage("");
    let success = false;
    try {
      const response = await fetch(pending.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: pending.body,
        cache: "no-store",
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(
          data.error || `Write unconfirmed (HTTP ${response.status}).`,
        );
      }
      if (
        typeof data.created !== "boolean" ||
        !(data.authorization?.authorizationId || data.reservation?.claimId ||
          data.progress?.claimId)
      ) throw new Error("Confirmation body is incomplete.");
      success = true;
      setRecorded(true);
      onRetention(false);
      setMessage(
        "Evidence confirmed. No new sale, additional commission, transfer, or equipment dispatch occurred.",
      );
    } catch (cause) {
      setMessage(
        `${
          cause instanceof Error ? cause.message : "Response unavailable."
        } Outcome unconfirmed. Copy and recover the exact retained URL and body before any new request.`,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (success) {
      try {
        await onRecorded();
      } catch (cause) {
        setMessage((current) =>
          `${current} History refresh failed: ${
            cause instanceof Error ? cause.message : "records unavailable"
          }. The write remains confirmed.`
        );
      }
    }
  }
  if (!operations.length && !frozen) return null;
  return (
    <form
      aria-label={title}
      className="space-y-4 min-w-0"
      onSubmit={(event) => {
        event.preventDefault();
        void send(event.currentTarget);
      }}
    >
      <h4 className="font-semibold">{title}</h4>
      <fieldset
        key={reset}
        disabled={busy || disabled || Boolean(frozen)}
        className="space-y-3"
        onChange={() => setConfirmed(false)}
      >
        <label className="block text-sm">
          Operation<select
            className="input mt-1 w-full"
            value={operation?.id ?? ""}
            onChange={(event) => setChosen(event.target.value)}
          >
            {operations.map((row) => (
              <option key={row.id} value={row.id}>{row.label}</option>
            ))}
          </select>
        </label>
        {[requestField, ...(operation?.fields ?? [])].map((field) => (
          <label
            key={`${operation?.id}:${field.name}`}
            className="block text-sm"
          >
            {field.label}
            {field.type === "textarea"
              ? (
                <textarea
                  name={field.name}
                  className="input mt-1 w-full"
                  required
                  minLength={field.min}
                  maxLength={field.max ?? 1000}
                />
              )
              : field.options
              ? (
                <select
                  name={field.name}
                  className="input mt-1 w-full"
                  required
                  defaultValue={field.initial ?? ""}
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
                  name={field.name}
                  className="input mt-1 w-full"
                  type={field.type ?? "text"}
                  required
                  min={field.min}
                  max={field.max}
                  step={field.type === "number" ? 1 : undefined}
                  defaultValue={field.initial}
                  maxLength={field.max ?? 160}
                />
              )}
          </label>
        ))}
      </fieldset>
      {!recorded && (
        <>
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              checked={confirmed}
              disabled={busy || !frozen && disabled}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            {frozen
              ? "I confirm recovery of this byte-identical retained request, not a new run."
              : operation?.confirmation}
          </label>
          <button
            className="btn btn-primary btn-sm"
            style={{ whiteSpace: "normal", maxWidth: "100%" }}
            disabled={busy || !confirmed || !frozen && disabled}
          >
            {busy
              ? "Recording evidence…"
              : frozen
              ? "Recover exact retained review"
              : operation?.label}
          </button>
        </>
      )}
      {message && (
        <p role={recorded ? "status" : "alert"} className="text-sm break-words">
          {message}
        </p>
      )}
      {frozen && (
        <details open={!recorded} className="text-xs">
          <summary>Retained exact URL and request body</summary>
          <p className="mt-2">
            Copy before leaving or reloading. This request is not stored durably
            in the browser.
          </p>
          <pre className="mt-2 whitespace-pre-wrap break-all max-h-64 overflow-auto">{frozen.url}{'\n'}{frozen.body}</pre>
        </details>
      )}
      {recorded && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={busy || disabled}
          onClick={() => {
            setFrozen(null);
            setRecorded(false);
            setConfirmed(false);
            setMessage("");
            setReset((current) => current + 1);
          }}
        >
          Review a new operation
        </button>
      )}
    </form>
  );
}

function recoveryOperation(
  history:
    | Pick<OriginalHistory, "reservation" | "progress" | "currentClaim">
    | null,
  path: string,
  eligible: boolean,
): Operation[] {
  if (
    !history || !eligible || !history.currentClaim ||
    history.reservation.state !== "EXPIRED_STARTED_REVIEW_REQUIRED" ||
    history.progress.state === "DELIVERED"
  ) return [];
  const { reservation: lease, progress } = history;
  return [{
    id: "RECOVER_STARTED",
    label: "Restore original-principal lease",
    url: `${path}/claims/${lease.claimId}/recovery`,
    fields: [durationField, ...reviewFields],
    confirmation:
      "I reviewed the unchanged edition, quantity, and original operator. Continue only that original started run; no handover, new START, or counter reset.",
    build: (form) => ({
      kind: "RECOVER_STARTED",
      claimSequence: lease.claimSequence,
      eventSequence: lease.eventSequence,
      executionSequence: progress.executionSequence,
      reviewedRequirementsDigest: lease.requirementsDigest,
      leaseSeconds: Number(value(form, "leaseSeconds")),
      originalRunContinuationConfirmed: true,
      ...reviewValues(form),
    }),
  }];
}
export function ReviewedRunRecovery(
  { history, path, eligible, disabled, onRetention, onRecorded }: {
    history: OriginalHistory | null;
    path: string;
    eligible: boolean;
    disabled?: boolean;
    onRetention: (pending: boolean) => void;
    onRecorded: () => Promise<void>;
  },
) {
  return (
    <section
      aria-label="Administrator-reviewed started-run recovery"
      className="production-review space-y-4 border-t pt-5 min-w-0"
      style={{ borderColor: "var(--color-border)" }}
    >
      <p className="section-label">Review · unchanged original run</p>
      <p className="text-sm">
        Recovery restores a bounded lease to the original principal only. The
        reviewer gains no execution rights. Revoked roles, rotated credentials,
        holds, changed requirements, and completed runs remain blocked.
      </p>
      {history?.recoveryReviews.map((review) => (
        <div key={review.id} className="text-xs break-words">
          <p>
            Recovery lease fence {review.eventSequence} · reviewed execution
            {" "}
            {review.executionSequence} · {review.createdAt}
          </p>
          <p>
            Reviewer {review.reviewerId} · {review.reason} ·{" "}
            {review.evidenceReference}
          </p>
        </div>
      ))}
      <EvidenceAction
        title="Review original started-run recovery"
        operations={recoveryOperation(history, path, eligible)}
        disabled={disabled}
        onRetention={onRetention}
        onRecorded={onRecorded}
      />
    </section>
  );
}

export function ReplacementPanel({ jobId, itemId, disabled, onRetention }: {
  jobId: string;
  itemId: string;
  disabled?: boolean;
  onRetention: (pending: boolean) => void;
}) {
  const [page, setPage] = useState<
      Awaited<ReturnType<typeof listReprints>> | null
    >(null),
    [cursor, setCursor] = useState("");
  const [review, setReview] = useState<Review | null>(null),
    [selected, setSelected] = useState(""),
    [error, setError] = useState("");
  const [busy, setBusy] = useState(false),
    [pending, setPending] = useState(false);
  const lock = useRef(false);
  const approvalPath = `${root}/jobs/${jobId}/items/${itemId}/authorization`;
  function retention(retained: boolean) {
    setPending(retained);
    onRetention(retained);
  }
  async function load(next = "", inspectApproval = false) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      setPage(
        await read(
          `${root}?itemId=${encodeURIComponent(itemId)}${
            next ? `&cursor=${encodeURIComponent(next)}` : ""
          }`,
        ),
      );
      setCursor(next);
      setError("");
      if (inspectApproval) {
        setReview(null);
        setReview(await read<Review>(approvalPath));
      }
    } catch (cause) {
      setReview(null);
      setError(
        cause instanceof Error
          ? cause.message
          : "Replacement review unavailable.",
      );
      throw cause;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const approvalOperations: Operation[] =
    review && review.latest?.state !== "UNRESOLVED"
      ? [{
        id: "AUTHORIZE",
        label: "Approve delivered-copy replacement",
        url: approvalPath,
        fields: [{
          name: "incidentReference",
          label: "Distinct incident reference",
        }, {
          name: "incidentKind",
          label: "Delivered-copy defect",
          options: [
            { value: "", label: "Select reviewed incident" },
            { value: "DAMAGED", label: "Damaged after delivery" },
            { value: "DEFECTIVE", label: "Defective delivered copy" },
          ],
        }, {
          name: "quantity",
          label: "Replacement copies only",
          type: "number",
          min: 1,
          max: review.maximumReplacementQuantity,
        }, ...reviewFields],
        confirmation:
          "I verified damaged or defective delivered copies and complete original delivery. This no-charge replacement uses the exact sold edition, artifact, and shipping snapshot. It adds no sale or commission.",
        build: (form) => ({
          expectedAuthorizationSequence: review.expectedAuthorizationSequence,
          originalDeliveryEventId: review.originalDeliveryEventId,
          reviewedRequirementsDigest: review.reviewedRequirementsDigest,
          quantity: Number(value(form, "quantity")),
          incidentKind: value(form, "incidentKind"),
          incidentReference: value(form, "incidentReference"),
          deliveredCopyReplacementConfirmed: true,
          ...reviewValues(form),
        }),
      }]
      : [];
  return (
    <section
      aria-label="Separate delivered-copy replacements"
      className="production-review border-t pt-5 space-y-4 min-w-0"
      style={{ borderColor: "var(--color-border)" }}
    >
      <p className="section-label">Aftercare · separate replacement runs</p>
      <h3 className="font-serif text-2xl">Delivered-copy replacements</h3>
      <p className="text-sm">
        Only damaged or defective copies after full original delivery. Lost or
        undelivered copies are outside this workflow. Replacement counts never
        change original fulfillment, sales, entitlements, or commission.
      </p>
      <p className="text-sm">
        An unresolved case holds new physical release and unpaid payout
        eligibility. Complete replacement delivery restarts the bound policy
        hold. Historical releases and payouts remain unchanged.
      </p>
      <div className="flex flex-wrap gap-3">
        <button
          className="btn btn-outline btn-sm"
          disabled={busy}
          onClick={() => void load(cursor).catch(() => {})}
        >
          Read replacement cases
        </button>
        <button
          className="btn btn-outline btn-sm"
          disabled={busy || disabled || pending || Boolean(selected)}
          onClick={() => void load("", true).catch(() => {})}
        >
          Prepare replacement approval
        </button>
        {cursor && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || pending || Boolean(selected)}
            onClick={() => void load().catch(() => {})}
          >
            First replacement page
          </button>
        )}
        {page?.nextCursor && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || pending || Boolean(selected)}
            onClick={() => void load(page.nextCursor!).catch(() => {})}
          >
            Next replacement cases
          </button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-sm">
          {error} Retained histories do not grant new work.
        </p>
      )}
      {page && !page.items.length && (
        <p className="text-sm">No approved replacement cases on this page.</p>
      )}
      {page?.items.map((row) => (
        <article
          key={row.authorizationId}
          className="rounded border p-4 space-y-2"
          style={{ borderColor: "var(--color-border)" }}
        >
          <p className="font-semibold text-sm">
            {row.replacementQuantity} replacement copies ·{" "}
            {row.state.replaceAll("_", " ")}
          </p>
          <p className="text-xs break-all">
            Authorization {row.authorizationId} · Sold version {row.versionId}
          </p>
          <p className="text-xs">
            {row.completedAt
              ? `Verified replacement completion ${row.completedAt}`
              : row.closedAt
              ? `Explicit unstarted closure ${row.closedAt}; original hold anchor retained.`
              : "Unresolved, including during expiry or operator unavailability."}
          </p>
          <button
            className="btn btn-ghost btn-sm"
            disabled={pending || Boolean(selected)}
            onClick={() => setSelected(row.authorizationId)}
          >
            Inspect replacement {row.authorizationSequence}
          </button>
        </article>
      ))}
      {review && (
        <p className="text-sm">
          Reviewed original delivery {review.originalDeliveryEventId} · maximum
          {" "}
          {review.maximumReplacementQuantity}{" "}
          replacement copies · unchanged sold requirements.
        </p>
      )}
      {review?.latest?.state === "UNRESOLVED" && (
        <p className="text-sm">
          Resolve the existing case before approving a distinct incident. A
          started run cannot be canceled as unstarted.
        </p>
      )}
      <EvidenceAction
        title="Review replacement authorization"
        operations={approvalOperations}
        disabled={disabled || busy || Boolean(selected)}
        onRetention={retention}
        onRecorded={() => load("", true)}
      />
      {selected && (
        <ReplacementRun
          key={selected}
          id={selected}
          disabled={disabled || pending}
          onRetention={retention}
          onRecorded={() => load(cursor)}
          onClose={() => {
            setSelected("");
            void load(cursor).catch(() => {});
          }}
        />
      )}
    </section>
  );
}

function ReplacementRun({ id, disabled, onRetention, onRecorded, onClose }: {
  id: string;
  disabled?: boolean;
  onRetention: (pending: boolean) => void;
  onRecorded: () => Promise<void>;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<Replacement | null>(null),
    [preparation, setPreparation] = useState<Preparation | null>(null);
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [pending, setPending] = useState("");
  const [claims, setClaims] = useState<
    Awaited<ReturnType<typeof readReprintClaims>> | null
  >(null);
  const [events, setEvents] = useState<
      Awaited<ReturnType<typeof readReprintEvents>> | null
    >(null),
    [historyClaim, setHistoryClaim] = useState("");
  const lock = useRef(false), path = `${root}/${id}`;
  function retention(source: string, retained: boolean) {
    setPending(retained ? source : "");
    onRetention(retained);
  }
  async function refresh() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setPreparation(null);
    try {
      const snapshot = await replacementSnapshot(path);
      setDetail(snapshot.detail);
      setPreparation(snapshot.preparation);
      setError(snapshot.error);
    } catch (cause) {
      setDetail(null);
      setError(
        cause instanceof Error
          ? cause.message
          : "Replacement history unavailable.",
      );
      throw cause;
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function recorded() {
    await refresh();
    await onRecorded();
  }
  useEffect(() => {
    const controller = new AbortController();
    void replacementSnapshot(path, controller.signal).then((snapshot) => {
      if (controller.signal.aborted) return;
      setDetail(snapshot.detail);
      setPreparation(snapshot.preparation);
      setError(snapshot.error);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setDetail(null);
      setError(
        cause instanceof Error
          ? cause.message
          : "Replacement history unavailable.",
      );
    }).finally(() => {
      if (!controller.signal.aborted) setBusy(false);
    });
    return () => controller.abort();
  }, [path]);
  async function loadHistory(claimId?: string, query = "") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      if (claimId) {
        setEvents(await read(`${path}/claims/${claimId}/history${query}`));
        setHistoryClaim(claimId);
      } else setClaims(await read(`${path}/history${query}`));
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Replacement audit history unavailable.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const history = detail?.claim,
    lease = history?.reservation,
    progress = history?.progress;
  const fresh = Boolean(
    preparation &&
      (!lease ||
        preparation.requirementsDigest === lease.requirementsDigest &&
          preparation.quantity === lease.quantity),
  );
  const live = Boolean(
    detail?.state === "UNRESOLVED" && history?.currentClaim &&
      history.originalPrincipal && lease &&
      ["RESERVED", "STARTED"].includes(lease.state) &&
      progress?.state !== "DELIVERED",
  );
  const operations: Operation[] = [];
  if (
    detail?.state === "UNRESOLVED" && preparation &&
    (!lease || lease.state === "CLEARED_UNSTARTED")
  ) {
    operations.push({
      id: "RESERVE",
      label: "Reserve approved replacement copies",
      url: `${path}/reservation`,
      fields: [durationField],
      confirmation:
        "I reviewed this separate approved replacement run. Reservation grants no equipment dispatch.",
      build: (form) => ({
        requirementsDigest: preparation.requirementsDigest,
        leaseSeconds: Number(value(form, "leaseSeconds")),
      }),
    });
  }
  if (lease && progress) {
    const fence = {
      claimSequence: lease.claimSequence,
      eventSequence: lease.eventSequence,
    };
    if (live && fresh) {
      operations.push({
        id: "RENEW",
        label: "Renew original replacement lease",
        url: `${path}/claims/${lease.claimId}/lease`,
        fields: [durationField],
        confirmation: "Continue only my original approved replacement run.",
        build: (form) => ({
          kind: "RENEW",
          ...fence,
          leaseSeconds: Number(value(form, "leaseSeconds")),
        }),
      });
    }
    const clearance =
      progress.state === "NOT_STARTED" && history?.currentClaim &&
        detail?.state === "UNRESOLVED"
        ? live
          ? "RELEASE_UNSTARTED"
          : lease.state === "EXPIRED_REVIEW_REQUIRED"
          ? "CLEAR_EXPIRED_UNSTARTED"
          : null
        : null;
    if (clearance) {
      operations.push({
        id: clearance,
        label: "Clear reviewed unstarted replacement claim",
        url: `${path}/claims/${lease.claimId}/lease`,
        fields: reviewFields,
        confirmation:
          "I reconciled evidence that this replacement claim never started production.",
        build: (form) => ({
          kind: clearance,
          ...fence,
          noProductionConfirmed: true,
          ...reviewValues(form),
        }),
      });
    }
    const phases = live && fresh
      ? progress.state === "NOT_STARTED"
        ? ["START"]
        : ["PRODUCED", "SHIPPED", "DELIVERED"].filter((kind) =>
          kind === "PRODUCED"
            ? progress.producedQuantity < lease.quantity
            : kind === "SHIPPED"
            ? progress.shippedQuantity < progress.producedQuantity
            : progress.deliveredQuantity < progress.shippedQuantity
        )
      : [];
    phases.forEach((kind) => {
      const lower = kind === "PRODUCED"
        ? progress.producedQuantity
        : kind === "SHIPPED"
        ? progress.shippedQuantity
        : progress.deliveredQuantity;
      const upper = kind === "PRODUCED"
        ? lease.quantity
        : kind === "SHIPPED"
        ? progress.producedQuantity
        : progress.shippedQuantity;
      operations.push({
        id: kind,
        label: kind === "START"
          ? "Record replacement START"
          : `Record replacement ${kind.toLowerCase()} total`,
        url: `${path}/claims/${lease.claimId}/execution`,
        fields: [
          ...(kind === "START"
            ? []
            : [{
              name: "quantity",
              label: "Observed cumulative replacement total",
              type: "number" as const,
              min: lower + 1,
              max: upper,
            }]),
          reviewFields[1],
        ],
        confirmation:
          "I observed these facts for my original replacement run, not additional original sold units. This does not dispatch equipment.",
        build: (form) => ({
          kind,
          claimSequence: lease.claimSequence,
          leaseEventSequence: lease.eventSequence,
          executionSequence: progress.executionSequence,
          evidenceReference: value(form, "evidenceReference"),
          ...(kind === "START"
            ? {}
            : { quantity: Number(value(form, "quantity")) }),
        }),
      });
    });
  }
  const closure: Operation[] =
    detail?.state === "UNRESOLVED" &&
      (!history || history.currentClaim && progress?.state === "NOT_STARTED")
      ? [{
        id: "CLOSE_UNSTARTED",
        label: "Close reconciled unstarted replacement case",
        url: `${path}/closure`,
        fields: reviewFields,
        confirmation:
          "I reconciled that no replacement production started. Explicitly close this case; expiry alone is not closure.",
        build: (form) => ({
          kind: "CLOSE_UNSTARTED",
          claimSequence: lease?.claimSequence ?? 0,
          leaseEventSequence: lease?.eventSequence ?? 0,
          executionSequence: 0,
          noProductionConfirmed: true,
          ...reviewValues(form),
        }),
      }]
      : [];
  return (
    <div
      className="space-y-5 rounded border p-4 min-w-0"
      style={{ borderColor: "var(--color-primary)" }}
    >
      <h4 className="font-serif text-xl">Separate replacement case and run</h4>
      <p className="text-xs break-all">{id}</p>
      <div className="flex flex-wrap gap-3">
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => void refresh().catch(() => {})}
        >
          Refresh replacement run
        </button>
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy || Boolean(pending) || disabled}
          onClick={onClose}
        >
          Close replacement review
        </button>
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => void loadHistory()}
        >
          Read replacement claim history
        </button>
      </div>
      {error && <p role="alert" className="text-sm">{error}</p>}
      {detail && (
        <div className="text-sm space-y-2">
          <p>
            {detail.replacementQuantity} replacement copies ·{" "}
            {detail.state.replaceAll("_", " ")}
          </p>
          <p className="text-xs break-all">
            Exact sold edition {detail.versionId} · artifact{" "}
            {detail.printArtifactId} · original delivery{" "}
            {detail.originalDeliveryEventId}
          </p>
          {detail.review && (
            <p>
              Reviewed incident {detail.review.incidentReference} ·{" "}
              {detail.review.reason} · {detail.review.evidenceReference}
            </p>
          )}
          {progress && lease && (
            <>
              <p>
                {progress.producedQuantity} produced ·{" "}
                {progress.shippedQuantity} shipped ·{" "}
                {progress.deliveredQuantity} delivered / {lease.quantity}{" "}
                replacement units only
              </p>
              <p>
                {lease.state.replaceAll("_", " ")} · Claim fence{" "}
                {lease.claimSequence}/{lease.eventSequence}/{progress
                  .executionSequence} · expires {lease.expiresAt}
              </p>
              {!history?.originalPrincipal && (
                <p>
                  Foreign original replacement principal. Reviewer cannot
                  execute or take over this run.
                </p>
              )}
            </>
          )}
          {detail.state === "UNRESOLVED" && (
            <p>
              The case remains unresolved through expiry, holds, or operator
              unavailability.
            </p>
          )}
          {fresh && (
            <a className="btn btn-outline btn-sm" href={`${path}/artifact`}>
              Request exact replacement PDF
            </a>
          )}
        </div>
      )}
      <EvidenceAction
        title="Record separate replacement-run evidence"
        operations={operations}
        disabled={busy || disabled && !pending ||
          Boolean(pending) && pending !== "run"}
        onRetention={(retained) => retention("run", retained)}
        onRecorded={recorded}
      />
      <section aria-label="Reviewed replacement recovery" className="space-y-3">
        <p className="text-sm">
          Started replacement recovery preserves its first claimant, approved
          quantity, edition, and cumulative counts. No second START or
          reassignment.
        </p>
        <EvidenceAction
          title="Review started replacement recovery"
          operations={recoveryOperation(
            history ?? null,
            path,
            fresh && detail?.state === "UNRESOLVED",
          )}
          disabled={busy || disabled && !pending ||
            Boolean(pending) && pending !== "recovery"}
          onRetention={(retained) => retention("recovery", retained)}
          onRecorded={recorded}
        />
      </section>
      <EvidenceAction
        title="Review unstarted replacement closure"
        operations={closure}
        disabled={busy || disabled && !pending ||
          Boolean(pending) && pending !== "closure"}
        onRetention={(retained) => retention("closure", retained)}
        onRecorded={recorded}
      />
      {claims && (
        <div className="text-xs space-y-2">
          {claims.items.map((row) => (
            <button
              key={row.reservation.claimId}
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => void loadHistory(row.reservation.claimId)}
            >
              Read claim {row.reservation.claimSequence} event history
            </button>
          ))}
          {claims.nextCursor && (
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() =>
                void loadHistory(
                  undefined,
                  `?cursor=${encodeURIComponent(claims.nextCursor!)}`,
                )}
            >
              Next replacement claims
            </button>
          )}
        </div>
      )}
      {events && (
        <div className="text-xs space-y-3">
          <p>
            Replacement lease and execution audit · historical pages do not
            replace live fences.
          </p>
          {events.leaseEvents.map((event) => (
            <p key={event.id}>
              Lease {event.sequence} · {event.kind} · {event.createdAt} ·{" "}
              {event.expiresAt}
            </p>
          ))}
          {events.executionEvents.map((event) => (
            <p key={event.id}>
              Execution {event.sequence} · {event.kind} ·{" "}
              {event.producedQuantity}/{event.shippedQuantity}/{event
                .deliveredQuantity} replacement units · {event.createdAt}
            </p>
          ))}
          {(events.nextLeaseBefore || events.nextExecutionBefore) && (
            <button
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() =>
                void loadHistory(
                  historyClaim,
                  `?leaseBefore=${
                    events.nextLeaseBefore ??
                      events.leaseEvents.at(-1)?.sequence ?? 1
                  }&executionBefore=${
                    events.nextExecutionBefore ??
                      events.executionEvents.at(-1)?.sequence ?? 1
                  }`,
                )}
            >
              Older replacement events
            </button>
          )}
        </div>
      )}
    </div>
  );
}
