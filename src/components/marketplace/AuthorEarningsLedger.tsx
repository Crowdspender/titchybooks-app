import Link from "next/link";
import type { AuthorEarnings } from "@/lib/marketplace/finance-readers";
import { financeDate, formatGbpPence } from "@/lib/marketplace/finance-format";

export function EarningsFigures({ data }: { data: AuthorEarnings }) {
  const figures = [
    ["Net earned", data.earnedPence],
    ["Pending", data.pendingPence],
    ["Available to reserve", data.availablePence],
    ["Reserved", data.reservedPence],
    ["Paid", data.paidPence],
  ];
  return (
    <dl className="grid grid-cols-2 border-y border-border sm:grid-cols-3 lg:grid-cols-5">
      {figures.map(([label, value]) => (
        <div key={label} className="border-b border-border px-4 py-6 sm:px-6">
          <dt className="text-xs text-text-muted">{label}</dt>
          <dd className="mt-3 break-words font-serif text-2xl tabular-nums sm:text-3xl">
            {formatGbpPence(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export default function AuthorEarningsLedger(
  { data, page = 1, unavailable = false }: {
    data: AuthorEarnings | null;
    page?: number;
    unavailable?: boolean;
  },
) {
  return (
    <div className="page-container py-10 sm:py-14">
      <nav className="mb-8 flex flex-wrap gap-4 text-sm">
        <Link href="/dashboard" className="underline">Dashboard</Link>
        <Link href="/dashboard/listings" className="underline">
          My Listings
        </Link>
      </nav>
      <div className="mb-10 max-w-2xl">
        <p className="section-label mb-3">The author’s ledger</p>
        <h1 className="font-serif text-4xl sm:text-5xl">My Earnings</h1>
        <p className="mt-4 text-sm leading-relaxed text-text-muted">
          Original editions. Original terms. A running record of your
          marketplace sales, commission adjustments, and manually recorded
          payouts.
        </p>
      </div>
      {unavailable || !data
        ? (
          <div className="card p-8" role="alert">
            <h2 className="font-serif text-2xl">
              Your ledger could not be loaded
            </h2>
            <p className="my-4 text-sm text-text-muted">
              No balance is confirmed. Please retry or contact support.
            </p>
            <Link href={`?page=${page}`} className="btn btn-outline">
              Retry earnings
            </Link>
          </div>
        )
        : (
          <>
            <EarningsFigures data={data} />
            <p className="my-5 max-w-3xl text-xs leading-relaxed text-text-muted">
              Pending earnings are not ready for payout. Available balances
              exclude held orders and existing reservations. A negative carried
              balance offsets later earnings. No automatic transfer is made.
            </p>
            <section
              className="my-10 grid gap-8 border-l-2 border-primary pl-6 sm:grid-cols-2 lg:grid-cols-4"
              aria-label="Original marketplace sales"
            >
              <div>
                <p className="section-label">Approved listings</p>
                <p className="mt-2 font-serif text-3xl">
                  {data.listedPublications}
                </p>
              </div>
              <div>
                <p className="section-label">Originally sold</p>
                <p className="mt-2 text-sm">
                  {data.sales.physicalUnits} physical units ·{" "}
                  {data.sales.digitalLicenses} PDF licenses
                </p>
              </div>
              <div>
                <p className="section-label">Original item revenue</p>
                <p className="mt-2 text-sm">
                  {formatGbpPence(data.sales.originalGrossPence)} incl. tax
                </p>
                <p className="text-xs text-text-muted">
                  {formatGbpPence(data.sales.originalNetPence)}{" "}
                  excl. tax · no shipping
                </p>
              </div>
              <div>
                <p className="section-label">Confirmed item refunds</p>
                <p className="mt-2 text-sm">
                  {formatGbpPence(data.sales.refundedGrossPence)} incl. tax
                </p>
              </div>
            </section>
            <section>
              <div className="mb-5 flex items-baseline justify-between gap-4">
                <h2 className="font-serif text-2xl">Commission entries</h2>
                <p className="text-xs text-text-muted">
                  GBP · original order references
                </p>
              </div>
              {!data.entries.length
                ? (
                  <p className="border border-dashed border-border p-8 text-sm">
                    No commission entries on this page. Self-purchases earn no
                    commission.
                  </p>
                )
                : (
                  <ul className="divide-y divide-border border-y border-border">
                    {data.entries.map((entry) => (
                      <li
                        key={entry.id}
                        className="grid gap-4 py-6 sm:grid-cols-[1fr_auto]"
                      >
                        <div>
                          <p className="section-label mb-2">
                            {entry.kind === "ACCRUAL"
                              ? "Original accrual"
                              : "Refund adjustment"} ·{" "}
                            {financeDate(entry.createdAt)}
                          </p>
                          <h3 className="font-serif text-xl">
                            {entry.title}{" "}
                            <span className="text-sm text-text-muted">
                              / Edition {entry.edition}
                            </span>
                          </h3>
                          <p className="mt-2 text-xs text-text-muted">
                            {entry.format === "DIGITAL"
                              ? "PDF license"
                              : "Physical"} · Original quantity {entry.quantity}
                            {" "}
                            · Eligible net{" "}
                            {formatGbpPence(entry.eligibleNetPence)}
                          </p>
                          <p className="mt-3 break-all font-mono text-xs text-text-muted">
                            Order {entry.orderId}
                            <br />Item {entry.orderItemId}
                            <br />Version {entry.versionId}
                          </p>
                        </div>
                        <p className="font-serif text-2xl tabular-nums">
                          {formatGbpPence(entry.amountPence)}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
            </section>
            <section className="mt-12">
              <h2 className="mb-5 font-serif text-2xl">Payout history</h2>
              <p className="mb-4 text-xs text-text-muted">
                Reserved does not mean transferred. Unknown outcomes stay
                reserved until an administrator records reconciled evidence.
              </p>
              {!data.payouts.length
                ? (
                  <p className="text-sm text-text-muted">
                    No payout records on this page.
                  </p>
                )
                : (
                  <ul className="divide-y divide-border">
                    {data.payouts.map((row) => (
                      <li
                        key={row.id}
                        className="flex flex-wrap justify-between gap-3 py-4 text-sm"
                      >
                        <div>
                          <p>
                            {row.status.replaceAll("_", " ")} ·{" "}
                            {financeDate(row.paidAt ?? row.createdAt)}
                          </p>
                          <p className="mt-1 break-all font-mono text-xs text-text-muted">
                            {row.id}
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
            <nav
              className="mt-10 flex items-center justify-center gap-5"
              aria-label="Earnings pages"
            >
              {data.page > 1 && (
                <Link
                  className="btn btn-outline btn-sm"
                  href={`?page=${data.page - 1}`}
                >
                  Previous
                </Link>
              )}
              <span className="text-xs">Page {data.page}</span>
              {(data.hasNext || data.payoutsHasNext) && data.page < 10000 && (
                <Link
                  className="btn btn-outline btn-sm"
                  href={`?page=${data.page + 1}`}
                >
                  Next
                </Link>
              )}
            </nav>
          </>
        )}
    </div>
  );
}
