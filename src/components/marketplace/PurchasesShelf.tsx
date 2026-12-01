import Link from "next/link";
import type { PurchasedEditionView } from "@/lib/marketplace/purchases";

type Props = {
  items: PurchasedEditionView[];
  page: number;
  hasNext: boolean;
  unavailable?: boolean;
};
const date = (value: string) =>
  new Date(value).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });

/** Native file links deliberately avoid prefetch/blob downloads and success claims. */
export default function PurchasesShelf(
  { items, page, hasNext, unavailable = false }: Props,
) {
  return (
    <div className="page-container py-10 sm:py-14">
      <div className="mb-10 flex flex-wrap items-start justify-between gap-5">
        <div>
          <p className="section-label mb-3">The reader’s shelf</p>
          <h1 className="font-serif text-4xl sm:text-5xl">My Purchases</h1>
          <p className="mt-4 max-w-xl text-sm leading-relaxed text-text-muted">
            Your purchased digital editions, ready to read and fold again. Each
            file belongs to the edition you bought.
          </p>
        </div>
        <Link href="/dashboard/orders" className="btn btn-outline btn-sm">
          Order history ↗
        </Link>
      </div>
      <div className="mb-8 border-y border-border py-4 text-xs leading-relaxed text-text-muted">
        Personal-use PDFs · Sign in for every download · A started request does
        not confirm a saved file. Check your browser downloads if a transfer
        fails.
      </div>
      {unavailable
        ? (
          <div className="card p-8" role="alert">
            <h2 className="font-serif text-2xl">
              Your shelf could not be loaded
            </h2>
            <p className="my-4 text-sm text-text-muted">
              We could not check your purchase records. No download access is
              confirmed. Please retry or contact support.
            </p>
            <Link
              href={`/dashboard/purchases?page=${page}`}
              className="btn btn-outline"
            >
              Retry purchases
            </Link>
          </div>
        )
        : !items.length
        ? (
          <div className="border border-dashed border-border px-6 py-16 text-center">
            <p className="section-label mb-3">
              A little space for a good story
            </p>
            <h2 className="font-serif text-3xl">
              {page === 1
                ? "No digital purchases yet"
                : "No purchases on this page"}
            </h2>
            <p className="mx-auto my-5 max-w-md text-sm text-text-muted">
              Paid digital editions appear here after payment verification.
              Physical-only orders stay in your order history.
            </p>
            <Link
              href={page === 1 ? "/shop" : "/dashboard/purchases"}
              className="btn btn-outline"
            >
              {page === 1 ? "Explore the bookshop" : "First page"}
            </Link>
          </div>
        )
        : (
          <ul
            className="grid gap-6 lg:grid-cols-2"
            aria-label="Purchased digital editions"
          >
            {items.map((item, index) => (
              <li key={item.id} className="card flex flex-col overflow-hidden">
                <div className="flex items-center justify-between border-b border-border bg-primary-muted px-6 py-3 text-xs text-primary-hover">
                  <span className="tracking-widest">
                    READER COPY /{" "}
                    {String((page - 1) * 20 + index + 1).padStart(2, "0")}
                  </span>
                  <span>Edition {item.edition}</span>
                </div>
                <div className="flex flex-1 flex-col p-6 sm:p-8">
                  <h2 className="break-words font-serif text-3xl leading-tight">
                    {item.title}
                  </h2>
                  <p className="mt-3 text-sm text-text-muted">
                    {item.author ?? "Author not recorded"} · Purchased{" "}
                    {date(item.purchasedAt)}
                  </p>
                  <p className="mb-6 mt-5 text-xs text-text-muted">
                    Includes print/fold
                    PDF{item.includedFiles.includes("reading")
                      ? " and reading PDF."
                      : " only. No reading PDF was included."}
                  </p>
                  {item.access === "AVAILABLE"
                    ? (
                      <div className="mt-auto flex flex-wrap gap-3">
                        <a
                          className="btn btn-primary btn-sm"
                          href={`/api/purchases/${
                            encodeURIComponent(item.id)
                          }/downloads?kind=print`}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`Download print/fold PDF of ${item.title}, edition ${item.edition} (opens a new tab)`}
                        >
                          ↓ Print / fold PDF
                        </a>
                        {item.includedFiles.includes("reading") && (
                          <a
                            className="btn btn-outline btn-sm"
                            href={`/api/purchases/${
                              encodeURIComponent(item.id)
                            }/downloads?kind=reading`}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={`Download reading PDF of ${item.title}, edition ${item.edition} (opens a new tab)`}
                          >
                            ↓ Reading PDF
                          </a>
                        )}
                      </div>
                    )
                    : (
                      <div
                        className="mt-auto border-l-2 border-accent pl-4 text-sm"
                        role="status"
                      >
                        <p className="font-semibold">
                          {item.access === "REVOKED"
                            ? "Digital license canceled"
                            : item.access === "CONTENT_HOLD"
                            ? "Edition under content review"
                            : "Payment review hold"}
                        </p>
                        <p className="mt-1 text-text-muted">
                          {item.access === "REVOKED"
                            ? "Future downloads are revoked. Previously downloaded bytes cannot be recalled."
                            : "Downloads are temporarily unavailable."}{" "}
                          <Link href="/contact" className="underline">
                            Contact support
                          </Link>.
                        </p>
                      </div>
                    )}
                  <details className="mt-6 border-t border-border pt-4 text-xs text-text-muted">
                    <summary className="cursor-pointer">
                      Your personal-use license
                    </summary>
                    <p className="mt-3 leading-relaxed">{item.license.text}</p>
                  </details>
                  <Link
                    className="mt-4 text-xs text-primary-hover underline"
                    href={`/dashboard/orders/${
                      encodeURIComponent(item.orderId)
                    }`}
                  >
                    View original order →
                  </Link>
                </div>
              </li>
            ))}
          </ul>
        )}
      {!unavailable && (
        <nav
          className="mt-10 flex items-center justify-center gap-5"
          aria-label="Purchase pages"
        >
          {page > 1 && (
            <Link className="btn btn-outline btn-sm" href={`?page=${page - 1}`}>
              Previous
            </Link>
          )}
          <span className="text-xs text-text-muted">Page {page}</span>
          {hasNext && (
            <Link className="btn btn-outline btn-sm" href={`?page=${page + 1}`}>
              Next
            </Link>
          )}
        </nav>
      )}
    </div>
  );
}
