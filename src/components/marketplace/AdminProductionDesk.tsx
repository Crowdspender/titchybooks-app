"use client";

import { useEffect, useRef, useState } from "react";
import type {
  AdminProductionOverview,
  ProductionManifest,
} from "@/lib/marketplace/production";
import type {
  prepareProductionReservation,
  readProductionClaim,
} from "@/lib/marketplace/production-leases";
import { fulfillmentStateLabel } from "@/lib/marketplace/fulfillment-status";
import {
  ReplacementPanel,
  ReviewedRunRecovery,
} from "./ProductionReviewPanels";

type Preparation = Awaited<ReturnType<typeof prepareProductionReservation>>;
type History = Awaited<ReturnType<typeof readProductionClaim>>;
type Job = AdminProductionOverview["items"][number];
const root = "/api/admin/marketplace/production";
async function read<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store" });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(
      data.error || `Records unavailable (HTTP ${response.status}).`,
    );
  }
  return data;
}

/** Operator evidence desk, never a printer dispatch. Existing domain services
 * revalidate current roles, holds, principal ownership and all event fences. */
export default function AdminProductionDesk(
  { initialJobId = "", initialItemId = "" }: {
    initialJobId?: string;
    initialItemId?: string;
  },
) {
  const [overview, setOverview] = useState<AdminProductionOverview | null>(
    null,
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(initialJobId || null);
  const [cursor, setCursor] = useState("");
  const loadLock = useRef(false);
  async function load(next = "") {
    if (loadLock.current) return;
    loadLock.current = true;
    setBusy(true);
    try {
      const data = await read<AdminProductionOverview>(
        `${root}/overview${next ? `?cursor=${encodeURIComponent(next)}` : ""}`,
      );
      setOverview(data);
      setCursor(next);
      setError("");
    } catch (cause) {
      setError(
        cause instanceof Error
          ? cause.message
          : "Fulfillment records unavailable.",
      );
    } finally {
      loadLock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    let active = true;
    read<AdminProductionOverview>(
      `${root}/overview${
        initialJobId ? `?jobId=${encodeURIComponent(initialJobId)}` : ""
      }`,
    ).then((data) => {
      if (active) {
        setOverview(data);
        if (
          initialJobId &&
          !data.items.some((item) => item.jobId === initialJobId)
        ) {
          setSelected(null);
          setError(
            "The requested production job was not found. Refresh the register to select another job.",
          );
        }
      }
    })
      .catch((cause) => {
        if (active) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Fulfillment records unavailable.",
          );
        }
      });
    return () => {
      active = false;
    };
  }, [initialJobId]);
  const job = overview?.items.find((item) => item.jobId === selected);
  return (
    <div className="page-container py-10 space-y-6">
      <header
        className="flex flex-wrap justify-between items-end gap-5 border-b pb-6"
        style={{ borderColor: "var(--color-border)" }}
      >
        <div>
          <p className="section-label mb-3">
            Administration · physical editions
          </p>
          <h1 className="font-serif text-4xl">The fulfillment desk</h1>
          <p className="mt-3 text-sm max-w-xl">
            One sold edition. One original run. A traceable record at every
            step.
          </p>
        </div>
        <a href="/admin/marketplace/finance" className="btn btn-outline btn-sm">
          GBP finance desk
        </a>
      </header>
      <aside
        className="card p-5 text-sm"
        style={{ background: "var(--color-accent-light)" }}
      >
        <p className="font-semibold">Evidence only · no automated printing</p>
        <p className="mt-2">
          Reservations do not start equipment. Record observed cumulative
          quantities only. Reviewed recovery preserves the original operator;
          no-charge replacements have separate runs. Physical commission release
          is reviewed in the finance desk. No carrier purchase or dispatch
          occurs here.
        </p>
      </aside>
      {error && (
        <div className="card p-5" role="alert">
          <p>{error}</p>
          <p className="text-sm mt-2">
            The register is unconfirmed. Existing evidence is not permission to
            continue work.
          </p>
        </div>
      )}
      <div className="flex flex-wrap gap-3">
        <button
          className="btn btn-outline btn-sm"
          disabled={busy || selected !== null}
          onClick={() => void load(cursor)}
        >
          Refresh register
        </button>
        {cursor && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || selected !== null}
            onClick={() => void load()}
          >
            First page
          </button>
        )}
        {overview?.nextCursor && (
          <button
            className="btn btn-ghost btn-sm"
            disabled={busy || selected !== null}
            onClick={() => void load(overview.nextCursor!)}
          >
            Next jobs
          </button>
        )}
      </div>
      {!overview && !error && <p role="status">Loading fulfillment register…
      </p>}
      {overview && !overview.items.length && !error && (
        <p className="card p-6">
          No physical fulfillment records on this page. Digital licenses create
          no production work.
        </p>
      )}
      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] items-start">
        <section className="space-y-3 min-w-0" aria-label="Fulfillment jobs">
          {overview?.items.map((item) => (
            <article
              key={item.jobId}
              className="card p-5 space-y-3 min-w-0"
              style={{
                borderColor: selected === item.jobId
                  ? "var(--color-primary)"
                  : "var(--color-border)",
              }}
            >
              <p className="section-label">Order {item.orderId.slice(0, 12)}</p>
              <h2 className="font-serif text-xl">
                {fulfillmentStateLabel[item.fulfillment.state]}
              </h2>
              <p className="text-sm">
                {item.fulfillment.requiredQuantity} sold ·{" "}
                {item.fulfillment.canceledQuantity} canceled ·{" "}
                {item.fulfillment.deliveredQuantity ?? "unknown"} delivered
              </p>
              <p className="text-xs break-all">Job {item.jobId}</p>
              <button
                className="btn btn-outline btn-sm"
                disabled={selected !== null || Boolean(error)}
                onClick={() => setSelected(item.jobId)}
              >
                Review job {item.jobId.slice(0, 12)}
              </button>
            </article>
          ))}
        </section>
        <section className="min-w-0" aria-label="Selected fulfillment job">
          {job
            ? (
              <ProductionJob
                key={job.jobId}
                job={job}
                initialItemId={initialItemId}
                onClose={() => {
                  setSelected(null);
                  void load(cursor);
                }}
              />
            )
            : (
              <div className="card p-8 text-sm">
                Select a job to inspect exact requirements and retained
                execution history. Held and completed jobs stay in this review
                register.
              </div>
            )}
        </section>
      </div>
    </div>
  );
}

function ProductionJob(
  { job, initialItemId, onClose }: {
    job: Job;
    initialItemId: string;
    onClose: () => void;
  },
) {
  const [manifest, setManifest] = useState<ProductionManifest | null>(null);
  const [error, setError] = useState("");
  const [open, setOpen] = useState<string | null>(
    job.items.some((item) => item.itemId === initialItemId)
      ? initialItemId
      : null,
  );
  async function loadManifest() {
    try {
      setManifest(
        await read<ProductionManifest>(
          `${root}?jobId=${encodeURIComponent(job.jobId)}`,
        ),
      );
      setError("");
    } catch (cause) {
      setManifest(null);
      setError(
        cause instanceof Error ? cause.message : "Requirements unavailable.",
      );
    }
  }
  return (
    <div className="space-y-5">
      <div className="card p-5 space-y-3">
        <h2 className="font-serif text-2xl">Original physical requirements</h2>
        <p className="text-xs break-all">{job.orderId} · {job.jobId}</p>
        <div className="flex flex-wrap gap-3">
          <button
            className="btn btn-outline btn-sm"
            disabled={open !== null || !job.requirementsAvailable}
            onClick={() => void loadManifest()}
          >
            Inspect exact manifest
          </button>
          <button
            className="btn btn-ghost btn-sm"
            disabled={open !== null}
            onClick={onClose}
          >
            Close job
          </button>
        </div>
        {!job.requirementsAvailable && (
          <p role="status" className="text-sm">
            Requirements are held or fully canceled. History remains
            inspectable; no new work is granted.
          </p>
        )}
        {error && <p role="alert">{error}</p>}
        {manifest && (
          <details open>
            <summary className="font-medium">
              Validated shipping snapshot
            </summary>
            <address className="not-italic text-sm mt-3 break-words">
              {manifest.shippingAddress.name}
              <br />
              {manifest.shippingAddress.line1}
              <br />
              {manifest.shippingAddress.line2}
              <br />
              {manifest.shippingAddress.city} ·{" "}
              {manifest.shippingAddress.postcode} ·{" "}
              {manifest.shippingAddress.country}
            </address>
            <p className="mt-2 text-sm">{manifest.shippingService}</p>
          </details>
        )}
      </div>
      {job.items.map((item) => (
        <article key={item.itemId} className="card p-5 space-y-4 min-w-0">
          <div>
            <p className="section-label mb-2">Edition {item.edition}</p>
            <h3 className="font-serif text-2xl">{item.title}</h3>
            <p className="text-xs mt-2 break-all">
              Sold version {item.versionId} · Item {item.itemId}
            </p>
          </div>
          {manifest?.items.filter((requirement) =>
            requirement.fulfillmentItemId === item.itemId
          ).map((requirement) => (
            <div
              key={requirement.fulfillmentItemId}
              className="text-sm space-y-2"
            >
              <p>
                {requirement.quantity} original · {requirement.canceledQuantity}
                {" "}
                canceled · {requirement.remainingQuantity} remaining requirement
              </p>
              <details>
                <summary>Exact print descriptor</summary>
                <pre className="whitespace-pre-wrap break-all text-xs mt-2">{JSON.stringify({ artifact: requirement.artifact, printProfile: requirement.printProfile }, null, 2)}</pre>
              </details>
              {requirement.remainingQuantity > 0 && (
                <a
                  className="btn btn-outline btn-sm"
                  href={`${root}/jobs/${job.jobId}/items/${item.itemId}/artifact`}
                >
                  Request retained print PDF
                </a>
              )}
            </div>
          ))}
          {open === item.itemId
            ? (
              <ProductionItem
                jobId={job.jobId}
                item={item}
                requirementsAvailable={job.requirementsAvailable}
                onClose={() => setOpen(null)}
              />
            )
            : (
              <button
                className="btn btn-outline btn-sm"
                disabled={open !== null}
                onClick={() => setOpen(item.itemId)}
              >
                Inspect reservation and history
              </button>
            )}
        </article>
      ))}
    </div>
  );
}

type Action =
  | "RESERVE"
  | "RENEW"
  | "RELEASE_UNSTARTED"
  | "CLEAR_EXPIRED_UNSTARTED"
  | "START"
  | "PRODUCED"
  | "SHIPPED"
  | "DELIVERED";
const actionLabel: Record<Action, string> = {
  RESERVE: "Reserve original remaining units",
  RENEW: "Renew original lease",
  RELEASE_UNSTARTED: "Release live unstarted reservation",
  CLEAR_EXPIRED_UNSTARTED: "Clear reviewed expired unstarted reservation",
  START: "Record production start",
  PRODUCED: "Record produced total",
  SHIPPED: "Record shipped total",
  DELIVERED: "Record delivered total",
};
function ProductionItem(
  { jobId, item, requirementsAvailable, onClose }: {
    jobId: string;
    item: Job["items"][number];
    requirementsAvailable: boolean;
    onClose: () => void;
  },
) {
  const path = `${root}/jobs/${jobId}/items/${item.itemId}`;
  const [preparation, setPreparation] = useState<Preparation | null>(null);
  const [history, setHistory] = useState<History | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(true);
  const [action, setAction] = useState<Action>("RESERVE");
  const [requestKey, setRequestKey] = useState("");
  const [leaseSeconds, setLeaseSeconds] = useState("300");
  const [quantity, setQuantity] = useState("");
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [frozen, setFrozen] = useState<{ url: string; body: string } | null>(
    null,
  );
  const lock = useRef(false);
  const [reviewPending, setReviewPending] = useState("");
  useEffect(() => {
    if (!frozen) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [frozen]);
  async function refresh(preferredClaimId?: string) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setPreparation(null);
    setConfirmed(false);
    try {
      let latest: Preparation | null = null;
      if (requirementsAvailable) {
        try {
          latest = await read<Preparation>(`${path}/reservation`);
          setPreparation(latest);
        } catch (cause) {
          setError(
            cause instanceof Error
              ? cause.message
              : "Fresh requirements unavailable.",
          );
        }
      }
      const claimId = latest?.history?.reservation.claimId ??
        preferredClaimId ?? history?.reservation.claimId ?? item.claimId;
      if (claimId) setHistory(await read<History>(`${path}/claims/${claimId}`));
      else setHistory(null);
      if (latest) setError("");
    } catch (cause) {
      setHistory(null);
      setPreparation(null);
      setError(cause instanceof Error ? cause.message : "History unavailable.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  useEffect(() => {
    const timer = setTimeout(() => void refresh(), 0);
    return () => clearTimeout(timer);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const lease = history?.reservation, progress = history?.progress;
  const live = Boolean(
    history?.currentClaim && history.originalPrincipal && lease &&
      ["RESERVED", "STARTED"].includes(lease.state) &&
      progress?.state !== "DELIVERED",
  );
  const fresh = Boolean(
    preparation &&
      (!history ||
        preparation.requirementsDigest === lease?.requirementsDigest &&
          preparation.quantity === lease?.quantity),
  );
  const allowed: Action[] = [];
  if (preparation && (!history || lease?.state === "CLEARED_UNSTARTED")) {
    allowed.push("RESERVE");
  }
  if (live && fresh) allowed.push("RENEW");
  if (live && progress?.state === "NOT_STARTED") {
    allowed.push("RELEASE_UNSTARTED");
  }
  if (
    history?.currentClaim && lease?.state === "EXPIRED_REVIEW_REQUIRED" &&
    progress?.state === "NOT_STARTED"
  ) allowed.push("CLEAR_EXPIRED_UNSTARTED");
  if (live && fresh && progress) {
    if (progress.state === "NOT_STARTED") allowed.push("START");
    else {
      if (progress.producedQuantity < progress.reservedQuantity) {
        allowed.push("PRODUCED");
      }
      if (progress.shippedQuantity < progress.producedQuantity) {
        allowed.push("SHIPPED");
      }
      if (progress.deliveredQuantity < progress.shippedQuantity) {
        allowed.push("DELIVERED");
      }
    }
  }
  const selected = allowed.includes(action) ? action : allowed[0];
  const clearance = selected === "RELEASE_UNSTARTED" ||
    selected === "CLEAR_EXPIRED_UNSTARTED";
  const minimum = progress
    ? (selected === "PRODUCED"
      ? progress.producedQuantity
      : selected === "SHIPPED"
      ? progress.shippedQuantity
      : progress.deliveredQuantity) + 1
    : 1;
  const maximum = progress
    ? selected === "PRODUCED"
      ? progress.reservedQuantity
      : selected === "SHIPPED"
      ? progress.producedQuantity
      : progress.shippedQuantity
    : 10000;
  async function submit() {
    if (lock.current || reviewPending) return;
    let pending = frozen;
    if (!pending) {
      if (
        !selected || !confirmed || !/^[A-Za-z0-9_-]{1,160}$/.test(requestKey)
      ) {
        setError(
          "Review the operation and supply an original request key and confirmation.",
        );
        return;
      }
      const body: Record<string, unknown> = { requestKey };
      let url = `${path}/reservation`;
      if (selected === "RESERVE") {
        Object.assign(body, {
          requirementsDigest: preparation!.requirementsDigest,
          leaseSeconds: Number(leaseSeconds),
        });
      } else {
        Object.assign(body, {
          kind: selected,
          claimSequence: lease!.claimSequence,
        });
        if (selected === "RENEW" || clearance) {
          url = `${path}/claims/${lease!.claimId}/lease`;
          body.eventSequence = lease!.eventSequence;
          if (selected === "RENEW") body.leaseSeconds = Number(leaseSeconds);
          else {Object.assign(body, {
              noProductionConfirmed: true,
              reason: reason.trim(),
              evidenceReference: evidence.trim(),
            });}
        } else {
          url = `${path}/claims/${lease!.claimId}/execution`;
          Object.assign(body, {
            leaseEventSequence: lease!.eventSequence,
            executionSequence: progress!.executionSequence,
            evidenceReference: evidence.trim(),
          });
          if (selected !== "START") body.quantity = Number(quantity);
        }
      }
      if (
        (selected === "RESERVE" || selected === "RENEW") &&
          (!Number.isInteger(Number(leaseSeconds)) ||
            Number(leaseSeconds) < 30 || Number(leaseSeconds) > 900) ||
        selected !== "RESERVE" && selected !== "RENEW" && !evidence.trim() ||
        clearance && reason.trim().length < 10 ||
        ["PRODUCED", "SHIPPED", "DELIVERED"].includes(selected) &&
          (!Number.isInteger(Number(quantity)) || Number(quantity) < minimum ||
            Number(quantity) > maximum)
      ) {
        setError(
          "Supply bounded quantities, lease duration, and the required evidence.",
        );
        return;
      }
      pending = { url, body: JSON.stringify(body) };
      setFrozen(pending);
    }
    lock.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    let recorded = false;
    let recordedClaimId: string | undefined;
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
          data.error || `Evidence not confirmed (HTTP ${response.status}).`,
        );
      }
      if (!data.reservation?.claimId && !data.progress?.claimId) {
        throw new Error("Confirmation body is incomplete.");
      }
      recordedClaimId = data.reservation?.claimId ?? data.progress?.claimId;
      recorded = true;
      setNotice(
        "Evidence confirmed. No printer dispatch or commission release occurred.",
      );
      setFrozen(null);
      setConfirmed(false);
      setRequestKey("");
    } catch (cause) {
      setError(
        `${
          cause instanceof Error ? cause.message : "Response unavailable."
        } Recover the exact retained request; do not create another run.`,
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
    if (recorded) await refresh(recordedClaimId);
  }
  return (
    <div
      className="border-t pt-4 space-y-4"
      style={{ borderColor: "var(--color-border)" }}
    >
      <div className="flex flex-wrap gap-3">
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy}
          onClick={() => void refresh()}
        >
          Read current reservation history
        </button>
        <button
          className="btn btn-ghost btn-sm"
          disabled={busy || frozen !== null || Boolean(reviewPending)}
          onClick={onClose}
        >
          Close item
        </button>
      </div>
      {busy && <p role="status">Reading or recording evidence…</p>}
      {error && <p role="alert" className="text-sm break-words">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      {history && (
        <div className="space-y-2 text-sm">
          <p className="font-semibold">
            {lease!.state.replaceAll("_", " ")} ·{" "}
            {progress!.state.replaceAll("_", " ")}
          </p>
          <p>
            {progress!.producedQuantity} produced · {progress!.shippedQuantity}
            {" "}
            shipped · {progress!.deliveredQuantity} delivered /{" "}
            {progress!.reservedQuantity} original reserved units
          </p>
          <p>
            Lease expires {new Date(lease!.expiresAt).toLocaleString("en-US")}
            {" "}
            · Claim fence{" "}
            {lease!.claimSequence}/{lease!.eventSequence}/{progress!
              .executionSequence}
          </p>
          <p className="text-xs break-all">Claim {lease!.claimId}</p>
          {!history.originalPrincipal && (
            <p>
              Foreign original principal: inspect only; no live lease or
              execution changes.
            </p>
          )}
          {lease!.state === "EXPIRED_STARTED_REVIEW_REQUIRED" && (
            <p>
              Started-run expiry needs audited recovery. No clearance or
              reassignment is available.
            </p>
          )}
        </div>
      )}
      {!allowed.length && !frozen && (
        <p className="text-sm">
          No new operation is available from this evidence. Review holds,
          expiry, original-principal ownership, or terminal delivery.
        </p>
      )}
      {(allowed.length > 0 || frozen) && (
        <form
          aria-label="Record original-run evidence"
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <fieldset
            disabled={busy || frozen !== null || Boolean(reviewPending)}
            className="space-y-3"
          >
            <label className="block text-sm">
              Operation<select
                className="input mt-1 w-full"
                value={selected ?? action}
                onChange={(event) => {
                  setAction(event.target.value as Action);
                  setConfirmed(false);
                }}
              >
                {allowed.map((kind) => (
                  <option key={kind} value={kind}>{actionLabel[kind]}</option>
                ))}
              </select>
            </label>
            <label className="block text-sm">
              Original request key<input
                className="input mt-1 w-full"
                maxLength={160}
                value={requestKey}
                onChange={(event) => {
                  setRequestKey(event.target.value);
                  setConfirmed(false);
                }}
              />
            </label>
            {(selected === "RESERVE" || selected === "RENEW") && (
              <label className="block text-sm">
                Lease seconds (30–900)<input
                  className="input mt-1 w-full"
                  type="number"
                  min={30}
                  max={900}
                  step={1}
                  value={leaseSeconds}
                  onChange={(event) => {
                    setLeaseSeconds(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
            )}
            {selected &&
              ["PRODUCED", "SHIPPED", "DELIVERED"].includes(selected) && (
              <label className="block text-sm">
                Observed cumulative total, not additional units<input
                  className="input mt-1 w-full"
                  type="number"
                  min={minimum}
                  max={maximum}
                  step={1}
                  value={quantity}
                  onChange={(event) => {
                    setQuantity(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
            )}
            {selected !== "RESERVE" && selected !== "RENEW" && (
              <label className="block text-sm">
                Evidence reference (no personal banking data)<input
                  className="input mt-1 w-full"
                  maxLength={500}
                  value={evidence}
                  onChange={(event) => {
                    setEvidence(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
            )}
            {clearance && (
              <label className="block text-sm">
                Unstarted review reason<textarea
                  className="input mt-1 w-full"
                  minLength={10}
                  maxLength={1000}
                  value={reason}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
            )}
            <label className="flex gap-3 items-start text-sm">
              <input
                type="checkbox"
                checked={confirmed}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              {clearance
                ? "I verified that no production was started for this original reservation."
                : "I reviewed the exact original run and evidence. This records facts; it does not dispatch equipment."}
            </label>
          </fieldset>
          {frozen && (
            <div className="text-xs space-y-2">
              <p>
                Retained exact request. Copy this record before leaving; it is
                not stored across a full page reload.
              </p>
              <pre className="whitespace-pre-wrap break-all">{frozen.url}\n{frozen.body}</pre>
            </div>
          )}
          <button
            className="btn btn-primary btn-sm"
            disabled={busy || Boolean(reviewPending) ||
              !frozen && (!selected || !confirmed)}
          >
            {frozen
              ? "Recover exact retained request"
              : selected
              ? actionLabel[selected]
              : "Unavailable"}
          </button>
        </form>
      )}
      <ReviewedRunRecovery
        history={history}
        path={path}
        eligible={fresh}
        disabled={busy || Boolean(frozen) || reviewPending === "replacement"}
        onRetention={(pending) => setReviewPending(pending ? "recovery" : "")}
        onRecorded={() => refresh()}
      />
      <ReplacementPanel
        jobId={jobId}
        itemId={item.itemId}
        disabled={busy || Boolean(frozen) || reviewPending === "recovery"}
        onRetention={(pending) =>
          setReviewPending(pending ? "replacement" : "")}
      />
    </div>
  );
}
