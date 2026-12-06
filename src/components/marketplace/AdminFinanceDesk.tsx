"use client";
import Link from "next/link";
import FinanceAction from "./FinanceAction";
import AdminStepUpPanel from "./AdminStepUpPanel";
import OrderFinancePanel from "./OrderFinancePanel";
import { EarningsFigures } from "./AuthorEarningsLedger";
import type {
  AdminFinanceOverview,
  AdminOrderFinance,
  AuthorEarnings,
} from "@/lib/marketplace/finance-readers";
import { financeDate, formatGbpPence } from "@/lib/marketplace/finance-format";

const text = (form: FormData, name: string) => String(form.get(name) ?? "");
export default function AdminFinanceDesk(
  { overview, order = null, author = null, loadError = null }: {
    overview: AdminFinanceOverview;
    order?: AdminOrderFinance | null;
    author?: {
      author: { id: string; name: string | null };
      earnings: AuthorEarnings;
    } | null;
    loadError?: string | null;
  },
) {
  return (
    <div className="page-container py-10 sm:py-14">
      <nav className="mb-8 flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/admin">Administration</Link>
        <Link className="underline" href="/admin/marketplace">Marketplace</Link>
        <Link className="underline" href="/admin/orders">Orders</Link>
      </nav>
      <div className="mb-10 max-w-2xl">
        <p className="section-label mb-3">Operations / GBP</p>
        <h1 className="font-serif text-4xl sm:text-5xl">Finance desk</h1>
        <p className="mt-4 text-sm leading-relaxed text-text-muted">
          Reserve first. Reconcile the evidence. Keep the history. Refunds and
          manual payout accounting remain available when new sales are off.
        </p>
      </div>
      <section
        className="mb-10 max-w-2xl"
        aria-label="Financial action confirmation"
      >
        <AdminStepUpPanel />
      </section>
      <div className="grid gap-6 border-y border-border py-6 sm:grid-cols-2">
        <form className="space-y-3" action="/admin/marketplace/finance">
          <label className="block text-sm">
            Marketplace order ID<input
              className="input mt-2"
              name="orderId"
              required
              maxLength={100}
            />
          </label>
          <button className="btn btn-outline btn-sm">
            Review order finance
          </button>
        </form>
        <form className="space-y-3" action="/admin/marketplace/finance">
          <label className="block text-sm">
            Author ID<input
              className="input mt-2"
              name="authorId"
              required
              maxLength={100}
            />
          </label>
          <button className="btn btn-outline btn-sm">
            Review author balance
          </button>
        </form>
      </div>
      {loadError && (
        <p
          className="mt-6 rounded border border-border p-5 text-sm"
          role="alert"
        >
          {loadError} No selected record or balance is confirmed.
        </p>
      )}
      {order && (
        <OrderFinancePanel
          key={`${order.id}:${order.page}`}
          order={order}
          policies={overview.policies}
        />
      )}
      {author && (
        <section
          className="mt-10 space-y-6"
          aria-label="Selected author finance"
        >
          <div>
            <p className="section-label mb-2">Selected author</p>
            <h2 className="font-serif text-2xl">
              {author.author.name ?? "Unnamed author"}
            </h2>
            <p className="mt-2 break-all font-mono text-xs">
              {author.author.id}
            </p>
          </div>
          <EarningsFigures data={author.earnings} />
          <div className="card max-w-xl p-6">
            <FinanceAction
              key={`payout:${author.author.id}:${author.earnings.reservedPence}:${author.earnings.paidPence}`}
              title="Reserve a manual payout"
              replayable
              description="Reserve clean available original-author commission before a separate manual transfer. This does not transfer money. Existing reservations and negative carried balances reduce eligibility. Recover the same request after an ambiguous response."
              fields={[{
                name: "amountPence",
                label: "Amount in whole GBP pence",
                type: "number",
                min: 1,
                max: 99999999,
              }, {
                name: "requestKey",
                label:
                  "Existing request key for recovery (leave blank only for a new request)",
                optional: true,
              }]}
              build={(form) => ({
                action: "RESERVE_PAYOUT",
                authorId: author.author.id,
                data: {
                  amountPence: text(form, "amountPence"),
                  requestKey: text(form, "requestKey") || crypto.randomUUID(),
                },
              })}
            />
          </div>
        </section>
      )}
      <section className="mt-12" aria-label="Checkout cancellation register">
        <h2 className="mb-4 font-serif text-2xl">
          Checkout cancellation register
        </h2>
        <p className="mb-5 text-xs text-text-muted">
          Permanent issuance fences. Open the retained order to explicitly
          recover; payment won is not a refund.
        </p>
        <ul className="divide-y divide-border border-y border-border">
          {overview.checkoutCancellations.map((row) => (
            <li key={row.id} className="py-4 text-sm">
              <Link
                className="break-all underline"
                href={`?orderId=${encodeURIComponent(row.orderId)}`}
              >
                {row.orderId}
              </Link>
              <p className="my-2">
                {row.status} · {financeDate(row.createdAt)}
              </p>
              <p className="break-all font-mono text-xs">{row.id}</p>
            </li>
          ))}
        </ul>
        {!overview.checkoutCancellations.length && (
          <p className="text-sm text-text-muted">
            No checkout cancellation requests on this page.
          </p>
        )}
      </section>
      <section className="mt-12">
        <h2 className="mb-4 font-serif text-2xl">Refund register</h2>
        <p className="mb-5 text-xs text-text-muted">
          Reserved/issued does not mean money returned. Open the order to
          recover its original request and inspect allocations.
        </p>
        {!overview.refunds.length
          ? <p className="text-sm text-text-muted">No refunds on this page.</p>
          : (
            <ul className="divide-y divide-border border-y border-border">
              {overview.refunds.map((row) => (
                <li
                  key={row.id}
                  className="flex flex-wrap justify-between gap-4 py-4 text-sm"
                >
                  <div>
                    <Link
                      className="break-all underline"
                      href={`?orderId=${encodeURIComponent(row.orderId)}`}
                    >
                      {row.orderId}
                    </Link>
                    <p className="my-1">
                      {row.source} · {row.status} · {financeDate(row.createdAt)}
                    </p>
                    <p className="break-all font-mono text-xs text-text-muted">
                      Refund {row.id}
                      <br />Request key {row.requestKey}
                    </p>
                  </div>
                  <p className="tabular-nums">
                    {formatGbpPence(row.amountPence)}
                  </p>
                </li>
              ))}
            </ul>
          )}
      </section>
      <section className="mt-12">
        <h2 className="mb-4 font-serif text-2xl">Manual payout register</h2>
        <p className="mb-5 text-xs text-text-muted">
          Do not transfer twice. Unknown outcomes remain reserved. NOT PAID
          requires explicit reconciled non-transfer evidence, never an elapsed
          timeout.
        </p>
        {!overview.payouts.length
          ? <p className="text-sm text-text-muted">No payouts on this page.</p>
          : (
            <ul className="space-y-6">
              {overview.payouts.map((row) => (
                <li key={`${row.id}:${row.status}`} className="card p-6">
                  <div className="mb-5 flex flex-wrap justify-between gap-4">
                    <div>
                      <p className="section-label mb-2">
                        {row.status} · {financeDate(row.createdAt)}
                      </p>
                      <h3 className="break-all font-mono text-sm">{row.id}</h3>
                      <Link
                        className="mt-2 block break-all text-xs underline"
                        href={`?authorId=${encodeURIComponent(row.authorId)}`}
                      >
                        Author {row.authorId}
                      </Link>
                      <p className="mt-2 break-all text-xs">
                        Request key {row.requestKey}
                      </p>
                    </div>
                    <p className="font-serif text-2xl">
                      {formatGbpPence(row.amountPence)}
                    </p>
                  </div>
                  {row.observationCount > 0 && (
                    <div className="mb-5 rounded border border-border p-4 text-xs">
                      <p className="mb-2 font-semibold">
                        Unknown-outcome history · {row.observationCount}{" "}
                        retained observation(s)
                      </p>
                      <ul className="space-y-2">
                        {row.observations.map((value) => (
                          <li key={value.id}>
                            {financeDate(value.createdAt)} · {value.explanation}
                          </li>
                        ))}
                      </ul>
                      {row.observationCount > row.observations.length && (
                        <p className="mt-2 text-text-muted">
                          Showing the latest five observations.
                        </p>
                      )}
                    </div>
                  )}
                  {row.result && (
                    <div className="mb-5 rounded border border-border p-4 text-sm">
                      <p>
                        Verified {row.result.status.replaceAll("_", " ")}
                        {row.result.paidAt &&
                          ` · ${financeDate(row.result.paidAt)}`}
                      </p>
                      <p className="mt-2 break-all text-xs">
                        External evidence: {row.result.externalReference}
                      </p>
                      <p className="mt-2 text-xs">{row.result.explanation}</p>
                    </div>
                  )}
                  {row.status === "RESERVED" && (
                    <div className="grid items-start gap-6 lg:grid-cols-2">
                      <FinanceAction
                        title="Record unknown transfer outcome"
                        description="Append an observation and keep the full reservation. This does not release funds or confirm any transfer."
                        fields={[{
                          name: "explanation",
                          label: "What remains uncertain",
                          type: "textarea",
                        }]}
                        build={(form) => ({
                          action: "PAYOUT_UNKNOWN",
                          payoutId: row.id,
                          explanation: text(form, "explanation"),
                        })}
                      />
                      <FinanceAction
                        title="Record verified payout result"
                        description="Record actual transfer evidence even if a later refund arrived. PAID needs the actual UTC timestamp. NOT PAID needs verified non-transfer evidence; leave the timestamp blank."
                        fields={[{
                          name: "status",
                          label: "Reconciled transfer outcome",
                          options: [{
                            value: "PAID",
                            label: "PAID — actual transfer verified",
                          }, {
                            value: "NOT_PAID",
                            label: "NOT PAID — non-transfer verified",
                          }],
                        }, {
                          name: "paidAt",
                          label:
                            "Actual paid timestamp (UTC ISO, e.g. 2026-01-02T12:30:00Z)",
                          optional: true,
                        }, {
                          name: "externalReference",
                          label:
                            "Unique external transfer / reconciliation reference",
                        }, {
                          name: "explanation",
                          label: "Evidence and explanation",
                          type: "textarea",
                        }]}
                        build={(form) => ({
                          action: "PAYOUT_RESULT",
                          payoutId: row.id,
                          data: {
                            status: text(form, "status"),
                            paidAt: text(form, "paidAt") || null,
                            externalReference: text(form, "externalReference"),
                            explanation: text(form, "explanation"),
                          },
                        })}
                      />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
      </section>
      <section className="mt-12 grid items-start gap-8 border-t border-border pt-8 lg:grid-cols-2">
        <div>
          <h2 className="mb-5 font-serif text-2xl">Explicit hold policies</h2>
          <p className="mb-5 text-xs text-text-muted">
            No hold duration is assumed. These immutable records do not
            automatically release earnings or enable commerce.
          </p>
          <ul className="space-y-3">
            {overview.policies.map((policy) => (
              <li
                key={policy.id}
                className="rounded border border-border p-4 text-sm"
              >
                <p>
                  Digital {policy.digitalHoldDays} days · Physical{" "}
                  {policy.physicalHoldDays} days
                </p>
                <p className="my-2 text-xs">{policy.evidenceReference}</p>
                <p className="break-all font-mono text-xs text-text-muted">
                  {policy.id}
                </p>
              </li>
            ))}
          </ul>
          <p className="mt-4 text-xs text-text-muted">
            Showing hold policies on register page{" "}
            {overview.page}. Use register pages to inspect older policies. Copy
            any unconfirmed request before navigating.
          </p>
        </div>
        <div className="card p-6">
          <FinanceAction
            title="Record an approved hold policy"
            description="Enter independently approved durations and the evidence reference. No sample or default duration is activated. Physical release remains unavailable until delivered quantities can be verified."
            fields={[{
              name: "digitalHoldDays",
              label: "Approved digital hold days",
              type: "number",
              min: 0,
              max: 3650,
            }, {
              name: "physicalHoldDays",
              label: "Approved physical hold days",
              type: "number",
              min: 0,
              max: 3650,
            }, {
              name: "evidenceReference",
              label: "Approval evidence reference",
            }]}
            build={(form) => ({
              action: "POLICY",
              data: {
                digitalHoldDays: Number(text(form, "digitalHoldDays")),
                physicalHoldDays: Number(text(form, "physicalHoldDays")),
                evidenceReference: text(form, "evidenceReference"),
              },
            })}
          />
        </div>
      </section>
      <nav
        className="mt-10 flex flex-wrap items-center justify-center gap-5"
        aria-label="Finance register pages"
      >
        {overview.page > 1 && (
          <Link
            className="btn btn-outline btn-sm"
            href={`?page=${overview.page - 1}${
              order
                ? `&orderId=${encodeURIComponent(order.id)}`
                : author
                ? `&authorId=${encodeURIComponent(author.author.id)}`
                : ""
            }`}
          >
            Previous register page
          </Link>
        )}
        <span className="text-xs">Page {overview.page}</span>
        {overview.hasNext && overview.page < 10000 && (
          <Link
            className="btn btn-outline btn-sm"
            href={`?page=${overview.page + 1}${
              order
                ? `&orderId=${encodeURIComponent(order.id)}`
                : author
                ? `&authorId=${encodeURIComponent(author.author.id)}`
                : ""
            }`}
          >
            Next register page
          </Link>
        )}
      </nav>
    </div>
  );
}
