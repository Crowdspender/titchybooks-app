"use client";
import Link from "next/link";
import FinanceAction from "./FinanceAction";
import type {
  AdminFinanceOverview,
  AdminOrderFinance,
} from "@/lib/marketplace/finance-readers";
import { financeDate, formatGbpPence } from "@/lib/marketplace/finance-format";

const text = (form: FormData, name: string) => String(form.get(name) ?? "");
function allocation(form: FormData, order: AdminOrderFinance) {
  return {
    lines: order.items.map((item) => ({
      orderItemId: item.id,
      grossPence: Number(text(form, `gross:${item.id}`)),
      canceledQuantity: Number(text(form, `quantity:${item.id}`)),
    })).filter((line) => line.grossPence || line.canceledQuantity),
    shippingPence: Number(text(form, "shippingPence")),
  };
}
export default function OrderFinancePanel(
  { order, policies }: {
    order: AdminOrderFinance;
    policies: AdminFinanceOverview["policies"];
  },
) {
  const allocationFields = order.items.flatMap((item) => [
    {
      name: `gross:${item.id}`,
      label:
        `${item.title} / ${item.format} · Refund pence (remaining ${item.remainingGrossPence})`,
      type: "number" as const,
      min: 0,
      max: Number(item.remainingGrossPence),
      initial: "0",
    },
    {
      name: `quantity:${item.id}`,
      label:
        `${item.title} / ${item.format} · Canceled units (remaining ${item.remainingQuantity})`,
      type: "number" as const,
      min: 0,
      max: item.remainingQuantity,
      initial: "0",
    },
  ]);
  const reason = {
    name: "reason",
    label: "Reason and review reference",
    type: "textarea" as const,
  };
  const shipping = {
    name: "shippingPence",
    label: `Shipping refund pence (remaining ${order.remainingShippingPence})`,
    type: "number" as const,
    min: 0,
    max: Number(order.remainingShippingPence),
    initial: "0",
  };
  const canonical = order.providerRefunds.filter((fact) =>
    fact.status === "succeeded" && fact.currency === "GBP"
  );
  const lost = order.disputes.filter((fact) =>
    fact.status === "lost" && fact.currency === "GBP" && !fact.recorded &&
    order.disputes.filter((row) => row.id === fact.id).length === 1
  );
  return (
    <section className="mt-10 space-y-8" aria-label="Marketplace order finance">
      <div className="border-y border-border py-6">
        <p className="section-label mb-2">
          {order.source
            ? `Original ${order.source} settlement`
            : "No settlement recorded"} ·{" "}
          {order.paymentState?.replaceAll("_", " ") ??
            "Payment state unavailable"}
        </p>
        <h2 className="break-all font-serif text-2xl">Order {order.id}</h2>
        <p className="mt-3 text-sm">
          Accepted charge {formatGbpPence(order.amountPence)} ·{" "}
          {order.unresolvedRefunds} unresolved refund reservation(s)
        </p>
        <p className="mt-2 text-sm">
          {order.cleanPayment
            ? "Payment evidence is currently clean."
            : "Financial eligibility is held. Accounting and same-request recovery remain available."}
        </p>
        <Link
          className="mt-3 inline-block text-sm underline"
          href={`/admin/orders?orderId=${encodeURIComponent(order.id)}`}
        >
          Order administration
        </Link>
      </div>
      <ul className="space-y-3">
        {order.items.map((item) => (
          <li
            key={item.id}
            className="rounded border border-border p-4 text-sm"
          >
            <h3 className="font-semibold">
              {item.title} · Edition {item.edition} · {item.format}
            </h3>
            <p className="my-2">
              Original quantity {item.quantity} ·{" "}
              {formatGbpPence(item.grossPence)} incl. tax · Remaining charge
              {" "}
              {formatGbpPence(item.remainingGrossPence)}
            </p>
            <p className="break-all font-mono text-xs text-text-muted">
              Item {item.id}
              <br />Author {item.authorId}
              <br />Version {item.versionId}
            </p>
          </li>
        ))}
      </ul>
      <section
        aria-label="Separate cancellation workflow"
        className="border-l-4 border-border pl-6"
      >
        <h2 className="mb-3 font-serif text-2xl">Cancellation intent</h2>
        <p className="mb-5 text-sm">
          Order history:{" "}
          {order.status.replaceAll("_", " ")}. Cancellation is separate from
          refunds and shipping. Shipped quantities and retained obligations are
          never erased.
        </p>
        {order.source
          ? (
            <FinanceAction
              title="Request paid cancellation with refund reservation"
              replayable
              recoveryTerm="cancellation request"
              disabled={!order.cleanPayment || order.unresolvedRefunds > 0}
              description="Specify canceled units and their original-term refund amounts, with shipping separately. This records intent and reserves a refund; it does not send money, change shipping status, or recall delivered files. Recover and resolve the linked refund through its retained history. Price-only refunds use the separate refund form."
              fields={[...allocationFields, shipping, reason, {
                name: "requestKey",
                label:
                  "Original cancellation request key (blank only for a new intent)",
                optional: true,
              }]}
              build={(form) => ({
                action: "CANCEL_ORDER",
                orderId: order.id,
                data: {
                  kind: "PAID_REFUND_REQUESTED",
                  ...allocation(form, order),
                  reason: text(form, "reason"),
                  requestKey: text(form, "requestKey") || crypto.randomUUID(),
                },
              })}
            />
          )
          : (
            <>
              {!order.unpaidCancellationSafe && (
                <p className="mb-5 text-sm text-text-muted">
                  Unpaid closure is unavailable. Started or ambiguous provider
                  requests require separate closing and reconciliation recovery;
                  this form never expires a session or assumes no charge.
                </p>
              )}
              <FinanceAction
                title="Close unstarted unpaid issuance"
                replayable
                recoveryTerm="cancellation request"
                disabled={!order.unpaidCancellationSafe}
                description="Close only issuance that never started at the provider. No money is returned and no provider request is made. The retained order, accepted terms, and prepared attempts remain unchanged apart from the closed status."
                fields={[reason, {
                  name: "requestKey",
                  label:
                    "Original cancellation request key (blank only for a new intent)",
                  optional: true,
                }]}
                build={(form) => ({
                  action: "CANCEL_ORDER",
                  orderId: order.id,
                  data: {
                    kind: "UNPAID_CLOSED",
                    reason: text(form, "reason"),
                    requestKey: text(form, "requestKey") || crypto.randomUUID(),
                  },
                })}
              />
            </>
          )}
        {!order.source && !order.checkoutCancellation && (
          <div className="mt-6 rounded border border-border p-5">
            <FinanceAction
              title="Fence started checkout cancellation"
              replayable
              recoveryTerm="checkout cancellation request"
              disabled={!order.checkoutCancellationRequestable}
              description="Permanently block new payment issuance and retain this request. This does not expire a session, cancel a payment, or return money. After checking the retained history, separately confirm recovery to expire only verified open unpaid sessions."
              fields={[reason, {
                name: "requestKey",
                label:
                  "Original checkout cancellation request key (blank only for a new request)",
                optional: true,
              }]}
              build={(form) => ({
                action: "REQUEST_CHECKOUT_CANCELLATION",
                orderId: order.id,
                data: {
                  reason: text(form, "reason"),
                  requestKey: text(form, "requestKey") || crypto.randomUUID(),
                },
              })}
            />
          </div>
        )}
        {order.checkoutCancellation && (
          <div
            className="mt-6 rounded border border-border p-5"
            role="region"
            aria-label="Retained checkout cancellation recovery"
          >
            <p className="section-label mb-3">
              {order.checkoutCancellation.status}
            </p>
            <p className="break-all font-mono text-xs">
              Request {order.checkoutCancellation.id}
              <br />Key {order.checkoutCancellation.requestKey}
            </p>
            <p className="my-3 text-sm">
              {financeDate(order.checkoutCancellation.createdAt)} ·{" "}
              {order.checkoutCancellation.reason}
            </p>
            <p className="mb-4 text-sm">
              {order.checkoutCancellation.status === "CLOSED_UNPAID"
                ? "Verified unpaid checkout closed. Session references and original terms are retained. No money was returned."
                : order.checkoutCancellation.status === "PAYMENT_WON"
                ? "Payment won the race and ordinary settlement is retained. No refund was sent. Use the separately confirmed itemized paid cancellation form above."
                : "Pending recovery. New issuance is permanently fenced; neither absence of payment nor a refund is confirmed."}
            </p>
            <p className="mb-5 text-xs text-text-muted">
              Unfinished dispatches:{" "}
              {order.checkoutRecovery.unfinishedDispatches} · Unknown results:
              {" "}
              {order.checkoutRecovery.unknownDispatches}{" "}
              · Untracked started attempts:{" "}
              {order.checkoutRecovery.untrackedAttempts}. These block unpaid
              closure; elapsed time never proves completion.
            </p>
            {order.checkoutCancellation.status === "PENDING_RECOVERY" && (
              <FinanceAction
                title="Recover retained checkout cancellation"
                replayable
                recoveryTerm="checkout recovery"
                description="Read every started session canonically and expire only verified open unpaid sessions. A timeout is not closure. Clean payment uses ordinary settlement, never an automatic refund. Unknown or in-flight requests remain fenced."
                build={() => ({
                  action: "RECOVER_CHECKOUT_CANCELLATION",
                  requestId: order.checkoutCancellation!.id,
                })}
              />
            )}
            <ul className="mt-5 space-y-2 text-xs">
              {order.checkoutRecovery.observations.map((row) => (
                <li key={row.id}>
                  {financeDate(row.createdAt)} · {row.outcome}
                </li>
              ))}
            </ul>
            <nav
              aria-label="Checkout recovery history pages"
              className="mt-5 flex flex-wrap gap-4 text-sm"
            >
              {order.page > 1 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page - 1
                  }`}
                >
                  Previous recovery observations
                </Link>
              )}
              {order.checkoutRecovery.observationsHasNext &&
                order.page < 10000 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page + 1
                  }`}
                >
                  Next recovery observations
                </Link>
              )}
            </nav>
          </div>
        )}
        <div
          className="mt-6"
          role="region"
          aria-label="Retained cancellation intents"
        >
          {!order.cancellations.length && (
            <p className="text-sm text-text-muted">
              No cancellation intents on this page.
            </p>
          )}
          <ul className="space-y-4">
            {order.cancellations.map((intent) => (
              <li
                key={intent.id}
                className="rounded border border-border p-4 text-sm"
              >
                <p className="break-all font-mono text-xs">
                  {intent.id} · {intent.kind}
                </p>
                <p className="my-2">
                  {financeDate(intent.createdAt)} · Prior history{" "}
                  {intent.priorStatus.replaceAll("_", " ")} · {intent.reason}
                </p>
                <p className="break-all text-xs">
                  Request key: {intent.requestKey}
                </p>
                <p className="mt-2">
                  {intent.refundId
                    ? (
                      <>
                        Linked refund {intent.refundId} ·{" "}
                        {intent.refundStatus}. Only the verified refund outcome
                        confirms returned money; shipping history is unchanged.
                      </>
                    )
                    : "Unpaid issuance closed. No refund or transfer is inferred."}
                </p>
              </li>
            ))}
          </ul>
          <nav
            aria-label="Cancellation history pages"
            className="mt-5 flex gap-4 text-sm"
          >
            {order.page > 1 && (
              <Link
                className="underline"
                href={`?orderId=${encodeURIComponent(order.id)}&page=${
                  order.page - 1
                }`}
              >
                Previous cancellations
              </Link>
            )}
            {order.cancellationsHasNext && order.page < 10000 && (
              <Link
                className="underline"
                href={`?orderId=${encodeURIComponent(order.id)}&page=${
                  order.page + 1
                }`}
              >
                Next cancellations
              </Link>
            )}
          </nav>
        </div>
      </section>
      {order.source && (
        <>
          {order.source === "STRIPE" && (
            <div className="grid gap-6 lg:grid-cols-2">
              <div className="card p-6">
                <FinanceAction
                  title="Refresh canonical payment facts"
                  description="Read Stripe’s current payment/refund/dispute facts. A failed fetch retains its audited hold. This neither sends money nor waives a dispute or content hold."
                  build={() => ({
                    action: "RECONCILE_ORDER",
                    orderId: order.id,
                  })}
                />
              </div>
              <div className="rounded border border-border p-6 text-sm">
                <h3 className="mb-3 font-semibold">Canonical adjustments</h3>
                {!order.providerRefunds.length && !order.disputes.length && (
                  <p className="text-text-muted">
                    No provider refunds or disputes in the current persisted
                    facts.
                  </p>
                )}
                {order.providerRefunds.map((fact, index) => (
                  <p key={`refund:${index}`} className="mb-2 break-all">
                    Refund {fact.id} · {fact.status} · {fact.currency === "GBP"
                      ? formatGbpPence(fact.amountPence)
                      : `${fact.amountPence} minor ${fact.currency}`}
                  </p>
                ))}
                {order.disputes.map((fact, index) => (
                  <p key={`dispute:${index}`} className="mb-2 break-all">
                    Dispute {fact.id} · {fact.status} · {fact.currency === "GBP"
                      ? formatGbpPence(fact.amountPence)
                      : `${fact.amountPence} minor ${fact.currency}`}
                  </p>
                ))}
                {order.disputes.length > 0 && (
                  <p className="mt-4 text-xs text-text-muted">
                    Open and unknown disputes cannot post losses. Recorded
                    losses retain financial holds even if later provider facts
                    disappear or report a win.
                  </p>
                )}
              </div>
            </div>
          )}
          <div className="grid items-start gap-6 lg:grid-cols-2">
            <div className="card p-6">
              <FinanceAction
                key={`reserve:${order.id}:${order.fingerprint}:${order.unresolvedRefunds}`}
                title="Reserve an itemized refund"
                replayable
                disabled={!order.cleanPayment || order.unresolvedRefunds > 0}
                description="Reserve original refundable balances only. No money is sent. Use zero canceled units for a price-only adjustment. Copy the retained request key for recovery; never start a second request after an ambiguous response."
                fields={[...allocationFields, shipping, reason, {
                  name: "requestKey",
                  label:
                    "Existing request key for recovery (leave blank only for a new request)",
                  optional: true,
                }]}
                build={(form) => ({
                  action: "RESERVE_REFUND",
                  orderId: order.id,
                  data: {
                    ...allocation(form, order),
                    reason: text(form, "reason"),
                    requestKey: text(form, "requestKey") || crypto.randomUUID(),
                  },
                })}
              />
            </div>
            {order.source === "STRIPE" && (
              <div className="card p-6">
                <FinanceAction
                  key={`external:${order.fingerprint}`}
                  title="Account for an external refund"
                  disabled={!order.fingerprint || !canonical.length ||
                    order.unresolvedRefunds > 0}
                  description="Money already returned through Stripe. This action only records original-term allocations and never issues a refund or clears holds. Partial refunds require exact item/shipping allocations; FULL is valid only for the entire remaining order balance."
                  fields={[
                    {
                      name: "providerRefundId",
                      label: "Succeeded provider refund",
                      options: canonical.map((fact) => ({
                        value: fact.id,
                        label: `${fact.id} · ${
                          formatGbpPence(fact.amountPence)
                        }`,
                      })),
                    },
                    {
                      name: "mode",
                      label: "Allocation mode",
                      options: [{
                        value: "ITEMS",
                        label: "Explicit partial item and shipping allocations",
                      }, {
                        value: "FULL",
                        label:
                          "Full remaining order balance (ignore fields below)",
                      }],
                    },
                    ...allocationFields,
                    shipping,
                    reason,
                  ]}
                  build={(form) => ({
                    action: "EXTERNAL_REFUND",
                    orderId: order.id,
                    data: {
                      providerRefundId: text(form, "providerRefundId"),
                      fingerprint: order.fingerprint,
                      reason: text(form, "reason"),
                      allocation: text(form, "mode") === "FULL"
                        ? { mode: "FULL" }
                        : { mode: "ITEMS", ...allocation(form, order) },
                    },
                  })}
                />
              </div>
            )}
          </div>
          {order.source === "STRIPE" && (
            <div className="card p-6">
              <FinanceAction
                key={`loss:${order.fingerprint}`}
                title="Account for a canonical dispute loss"
                replayable
                recoveryTerm="accounting request"
                disabled={!order.fingerprint || !lost.length ||
                  order.unresolvedRefunds > 0}
                description="Review and record money already lost through Stripe, using fresh unchanged facts. This only posts original-term loss allocations and commission reversals; it never sends money or releases payment/content holds. FULL must equal the entire remaining charge. Keep the exact request for recovery."
                fields={[
                  {
                    name: "providerDisputeId",
                    label: "Lost GBP provider dispute",
                    options: lost.map((fact) => ({
                      value: fact.id,
                      label: `${fact.id} · ${formatGbpPence(fact.amountPence)}`,
                    })),
                  },
                  {
                    name: "mode",
                    label: "Loss allocation mode",
                    options: [{
                      value: "ITEMS",
                      label: "Explicit partial item and shipping allocations",
                    }, {
                      value: "FULL",
                      label:
                        "Full remaining order balance (ignore fields below)",
                    }],
                  },
                  ...allocationFields.map((field) => ({
                    ...field,
                    label: field.label.replace("Refund pence", "Loss pence"),
                  })),
                  {
                    ...shipping,
                    label: shipping.label.replace("refund", "loss"),
                  },
                  reason,
                ]}
                build={(form) => ({
                  action: "DISPUTE_LOSS",
                  orderId: order.id,
                  data: {
                    providerDisputeId: text(form, "providerDisputeId"),
                    fingerprint: order.fingerprint,
                    reason: text(form, "reason"),
                    allocation: text(form, "mode") === "FULL"
                      ? { mode: "FULL" }
                      : { mode: "ITEMS", ...allocation(form, order) },
                  },
                })}
              />
            </div>
          )}
          <section aria-label="Retained dispute losses">
            <h2 className="mb-5 font-serif text-2xl">
              Retained dispute-loss history
            </h2>
            <p className="mb-5 text-xs text-text-muted">
              Accounting only. Loss records and posted reversals are immutable;
              no recovery or hold release is inferred from subsequent provider
              status.
            </p>
            {!order.losses.length && (
              <p className="text-sm text-text-muted">
                No recorded dispute losses on this page.
              </p>
            )}
            <ul className="space-y-6">
              {order.losses.map((loss) => (
                <li key={loss.id} className="card p-6">
                  <p className="section-label mb-2">
                    Recorded loss · {financeDate(loss.createdAt)}
                  </p>
                  <h3 className="break-all font-mono text-sm">{loss.id}</h3>
                  <p className="my-3 text-sm">
                    {formatGbpPence(loss.amountPence)} total ·{" "}
                    {formatGbpPence(loss.shippingPence)} shipping ·{" "}
                    {loss.reason}
                  </p>
                  <p className="mb-4 break-all text-xs">
                    Provider dispute: {loss.providerDisputeId}
                  </p>
                  <ul className="space-y-2 text-xs">
                    {loss.allocations.map((line) => (
                      <li key={line.orderItemId} className="break-all">
                        Item {line.orderItemId} · {line.canceledQuantity}{" "}
                        canceled units · {formatGbpPence(line.grossPence)}{" "}
                        gross · {formatGbpPence(line.taxPence)} tax ·{" "}
                        {formatGbpPence(line.commissionPence)}{" "}
                        posted commission reversal
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
            <nav
              aria-label="Dispute-loss history pages"
              className="mt-6 flex gap-4 text-sm"
            >
              {order.page > 1 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page - 1
                  }`}
                >
                  Previous losses
                </Link>
              )}
              {order.lossesHasNext && order.page < 10000 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page + 1
                  }`}
                >
                  Next losses
                </Link>
              )}
            </nav>
          </section>
          <section>
            <h2 className="mb-5 font-serif text-2xl">
              Retained refund history
            </h2>
            {!order.refunds.length && (
              <p className="text-sm text-text-muted">
                No refund requests on this page.
              </p>
            )}
            <ul className="space-y-6">
              {order.refunds.map((refund) => (
                <li
                  key={`${refund.id}:${refund.status}:${refund.providerRefundId}`}
                  className="card p-6"
                >
                  <p className="section-label mb-2">
                    {refund.external
                      ? "External accounting only"
                      : refund.source} · {refund.status} ·{" "}
                    {financeDate(refund.createdAt)}
                  </p>
                  <h3 className="break-all font-mono text-sm">{refund.id}</h3>
                  <p className="my-3 text-sm">
                    {formatGbpPence(refund.amountPence)} total ·{" "}
                    {formatGbpPence(refund.shippingPence)} shipping ·{" "}
                    {refund.reason}
                  </p>
                  <p className="mb-4 break-all text-xs">
                    Request key: {refund.requestKey}
                    {refund.providerRefundId && (
                      <>
                        <br />Provider identity: {refund.providerRefundId}
                      </>
                    )}
                  </p>
                  <ul className="mb-5 space-y-2 text-xs">
                    {refund.allocations.map((line) => (
                      <li key={line.orderItemId} className="break-all">
                        Item {line.orderItemId} · {line.canceledQuantity}{" "}
                        canceled units · {formatGbpPence(line.grossPence)}{" "}
                        gross · {formatGbpPence(line.taxPence)} tax ·{" "}
                        {formatGbpPence(line.commissionPence)}{" "}
                        {refund.status === "SUCCEEDED"
                          ? "posted commission reversal"
                          : "allocated commission (not posted)"}
                      </li>
                    ))}
                  </ul>
                  {refund.observations.length > 0 && (
                    <p className="mb-4 text-xs">
                      Recovery observations: {refund.observations.join(", ")}
                    </p>
                  )}
                  {refund.status === "RESERVED" && !refund.external &&
                    (refund.source === "STRIPE"
                      ? (
                        <div className="grid gap-6 sm:grid-cols-2">
                          <FinanceAction
                            title={refund.dispatched
                              ? "Recover the original Stripe refund"
                              : "Issue the reserved Stripe refund"}
                            description="This may send money to Stripe using only the frozen request and deterministic idempotency key. Expired or ambiguous outcomes stay reserved; no second request is created."
                            build={() => ({
                              action: "ISSUE_REFUND",
                              refundId: refund.id,
                            })}
                          />
                          <FinanceAction
                            title="Reconcile this refund canonically"
                            disabled={!refund.providerRefundId}
                            description="Read fresh facts for the retained provider identity, then post only a verified terminal outcome. An observed receipt alone is not success."
                            build={() => ({
                              action: "RECONCILE_REFUND",
                              refundId: refund.id,
                            })}
                          />
                        </div>
                      )
                      : (
                        <FinanceAction
                          title="Record actual manual refund outcome"
                          description="Record reconciled transfer or non-transfer evidence. This does not send money. Unknown outcomes must stay reserved; do not guess from time elapsed."
                          fields={[{
                            name: "status",
                            label: "Verified refund outcome",
                            options: [{
                              value: "SUCCEEDED",
                              label: "Money returned (verified)",
                            }, {
                              value: "FAILED",
                              label: "No money returned (verified)",
                            }],
                          }, {
                            name: "reference",
                            label: "External evidence reference",
                          }]}
                          build={(form) => ({
                            action: "MANUAL_REFUND_RESULT",
                            refundId: refund.id,
                            data: {
                              status: text(form, "status"),
                              reference: text(form, "reference"),
                            },
                          })}
                        />
                      ))}
                </li>
              ))}
            </ul>
            <nav
              aria-label="Refund history pages"
              className="mt-6 flex gap-4 text-sm"
            >
              {order.page > 1 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page - 1
                  }`}
                >
                  Previous refunds
                </Link>
              )}
              {order.hasNext && order.page < 10000 && (
                <Link
                  className="underline"
                  href={`?orderId=${encodeURIComponent(order.id)}&page=${
                    order.page + 1
                  }`}
                >
                  Next refunds
                </Link>
              )}
            </nav>
          </section>
          <section className="border-t border-border pt-8">
            <h2 className="mb-4 font-serif text-2xl">
              Explicit digital commission release
            </h2>
            <p className="mb-6 text-xs text-text-muted">
              Digital entitlement holds are separate from physical completion.
              No release is inferred from the order’s header status.
            </p>
            <div className="grid gap-6 lg:grid-cols-2">
              {order.items.filter((item) => item.format === "DIGITAL").map(
                (item) => (
                  <div key={item.id} className="card p-6">
                    <FinanceAction
                      title={`Release digital commission · ${item.title}`}
                      description="Requires current clean payment, active entitlement, no content hold, and the explicitly approved elapsed policy. The service rechecks eligibility transactionally."
                      disabled={!order.cleanPayment ||
                        order.unresolvedRefunds > 0 ||
                        item.remainingQuantity === 0 || !policies.length}
                      fields={[{
                        name: "policyId",
                        label: "Approved hold policy",
                        options: policies.map((policy) => ({
                          value: policy.id,
                          label:
                            `${policy.id} · digital ${policy.digitalHoldDays} days`,
                        })),
                      }]}
                      build={(form) => ({
                        action: "RELEASE_DIGITAL",
                        orderItemId: item.id,
                        policyId: text(form, "policyId"),
                      })}
                    />
                  </div>
                )
              )}
            </div>
          </section>
          <section
            aria-label="Physical commission release"
            className="border-t border-border pt-8"
          >
            <p className="section-label mb-2">
              Verified copies · Original earnings
            </p>
            <h2 className="mb-4 font-serif text-2xl">
              Physical commission release
            </h2>
            <p className="mb-6 max-w-2xl text-sm">
              A single complete original run must cover every noncanceled copy.
              Partial delivery plus cancellations is not completion proof.
              Replacement copies earn no additional commission. Open cases hold
              new release and unpaid allocation; delivered replacements restart
              the selected policy hold. Historical releases and payouts stay
              unchanged.
            </p>
            <div className="grid items-start gap-6 lg:grid-cols-2">
              {order.items.filter((item) => item.format === "PHYSICAL").map(
                (item) => {
                  const physical = order.physicalCommissions.find((row) =>
                    row.orderItemId === item.id
                  );
                  return (
                    <article key={item.id} className="card min-w-0 p-6">
                      <h3 className="mb-3 font-serif text-xl">
                        {item.title} · Edition {item.edition}
                      </h3>
                      <p className="text-sm">
                        Original sold quantity {item.quantity}{" "}
                        · Remaining original units {item.remainingQuantity}
                      </p>
                      <p className="mt-3 text-sm">
                        {physical?.originalDeliveryEventId
                          ? `Verified completion anchor: ${
                            financeDate(physical.completedAt!)
                          }`
                          : "Complete original-run delivery is not verified. Release stays unavailable."}
                      </p>
                      {physical && (
                        <>
                          <p className="mt-2 text-sm">
                            {physical.unresolvedReprints}{" "}
                            unresolved replacement case(s) · Net original
                            commission{" "}
                            {formatGbpPence(physical.remainingCommissionPence)}
                          </p>
                          <Link
                            className="my-4 inline-block text-sm underline"
                            href={`/admin/marketplace/production?jobId=${
                              encodeURIComponent(physical.jobId)
                            }&itemId=${encodeURIComponent(physical.itemId)}`}
                          >
                            Review original run and replacement cases
                          </Link>
                          {physical.release && (
                            <div className="mb-5 border-l-4 border-border pl-4 text-sm">
                              <p>
                                Retained release {physical.release.id} ·{" "}
                                {formatGbpPence(physical.release.amountPence)} ·
                                {" "}
                                {financeDate(physical.release.createdAt)}
                              </p>
                              <p className="mt-2 break-all">
                                Original bound policy:{" "}
                                {physical.release.policyId}
                              </p>
                              <p className="mt-2">
                                {physical.payable
                                  ? "Current unpaid allocation eligibility is clean."
                                  : "New unpaid allocation is held; the historical release remains confirmed."}
                                {physical.holdUntil &&
                                  ` Current hold deadline: ${
                                    financeDate(physical.holdUntil)
                                  }.`}
                              </p>
                            </div>
                          )}
                          {!physical.release && (
                            <ul
                              aria-label={`Policy hold deadlines · ${item.title}`}
                              className="mb-5 space-y-2 text-xs text-text-muted"
                            >
                              {physical.policies.map((policy) => (
                                <li
                                  key={policy.policyId}
                                  className="break-words"
                                >
                                  {policy.policyId} · {policy.physicalHoldDays}
                                  {" "}
                                  days · {policy.holdUntil
                                    ? financeDate(policy.holdUntil)
                                    : "No verified completion anchor"} ·{" "}
                                  {policy.eligible ? "Eligible now" : "Held"}
                                </li>
                              ))}
                            </ul>
                          )}
                        </>
                      )}
                      <FinanceAction
                        title={`Release physical commission · ${item.title}`}
                        replayable
                        recoveryTerm="physical release"
                        description="Explicitly select an approved immutable policy and confirm the original delivery proof. The service rechecks current eligibility using database time. This records commission eligibility only; it never authorizes or sends a banking transfer."
                        disabled={Boolean(physical?.release) ||
                          !physical?.originalDeliveryEventId ||
                          !physical.policies.some((policy) => policy.eligible)}
                        fields={[{
                          name: "policyId",
                          label: "Explicit physical hold policy",
                          initial: "",
                          options: [
                            { value: "", label: "Select an approved policy" },
                            ...(physical?.policies ?? []).map((policy) => ({
                              value: policy.policyId,
                              label:
                                `${policy.policyId} · physical ${policy.physicalHoldDays} days`,
                            })),
                          ],
                        }]}
                        build={(form) => ({
                          action: "RELEASE_PHYSICAL",
                          orderItemId: item.id,
                          policyId: text(form, "policyId"),
                          physicalDeliveryEventId: physical
                            ?.originalDeliveryEventId,
                        })}
                      />
                    </article>
                  );
                },
              )}
            </div>
          </section>
        </>
      )}
    </section>
  );
}
