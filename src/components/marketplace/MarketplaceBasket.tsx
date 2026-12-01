"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  type BasketChange,
  type BasketLine,
  basketLineKey,
} from "@/lib/marketplace/basket";
import {
  basketServerSnapshot,
  basketStorageSnapshot,
  decodeBasketSnapshot,
  subscribeBasket,
  updateStoredBasket,
} from "@/lib/marketplace/basket-storage";
import { MAX_PHYSICAL_COPIES } from "@/lib/marketplace/pricing/schema";
import type { CatalogBasket, CatalogProduct } from "@/lib/marketplace/catalog";

const gbp = (pence: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(
    pence / 100,
  );
function useBasket() {
  const snapshot = useSyncExternalStore(
    subscribeBasket,
    basketStorageSnapshot,
    basketServerSnapshot,
  );
  const read = useMemo(() => decodeBasketSnapshot(snapshot), [snapshot]);
  return { snapshot, read };
}
function quantityValue(value: FormDataEntryValue | null) {
  if (
    typeof value !== "string" || !/^[1-9]\d*$/.test(value) ||
    Number(value) > MAX_PHYSICAL_COPIES
  ) {
    throw new Error(
      `Enter a whole quantity between 1 and ${MAX_PHYSICAL_COPIES}.`,
    );
  }
  return Number(value);
}

export function AddToBasket(
  { book }: { book: Pick<CatalogProduct, "id" | "versionId" | "formats"> },
) {
  const { read } = useBasket();
  const [format, setFormat] = useState<BasketLine["format"]>(
    book.formats.physical ? "PHYSICAL" : "DIGITAL",
  );
  const [feedback, setFeedback] = useState<
    { error: boolean; message: string } | null
  >(null);
  return (
    <form
      className="my-6 space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        try {
          const quantity = format === "DIGITAL"
            ? 1
            : quantityValue(new FormData(event.currentTarget).get("quantity"));
          updateStoredBasket({
            kind: "ADD",
            line: {
              listingId: book.id,
              versionId: book.versionId,
              format,
              quantity,
            },
          });
          setFeedback({
            error: false,
            message:
              "Saved to your basket on this browser. Availability and prices will be checked again.",
          });
        } catch (error) {
          setFeedback({
            error: true,
            message: error instanceof Error
              ? error.message
              : "The basket could not be saved.",
          });
        }
      }}
    >
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-sm">
          Choose a format<select
            className="input mt-2 block"
            value={format}
            onChange={(event) => {
              setFormat(event.target.value as BasketLine["format"]);
              setFeedback(null);
            }}
          >
            {book.formats.physical && (
              <option value="PHYSICAL">Printed Titchybook</option>
            )}
            {book.formats.digital && (
              <option value="DIGITAL">Personal PDF license</option>
            )}
          </select>
        </label>
        {format === "PHYSICAL"
          ? (
            <label className="text-sm">
              Copies<input
                className="input mt-2 block w-24"
                type="number"
                name="quantity"
                min={1}
                max={MAX_PHYSICAL_COPIES}
                step={1}
                defaultValue={1}
                required
                onChange={() => setFeedback(null)}
              />
            </label>
          )
          : (
            <p className="text-sm text-text-muted">
              One personal license for this edition.
            </p>
          )}
      </div>
      <div className="flex flex-wrap gap-3">
        <button
          className="btn btn-secondary"
          disabled={read.state !== "READY" ||
            (!book.formats.physical && !book.formats.digital)}
        >
          Add to basket
        </button>
        <Link className="btn btn-outline" href="/basket">View basket</Link>
      </div>
      {read.state === "ERROR" && (
        <p role="alert" className="text-sm text-error">{read.error}</p>
      )}
      {feedback && (
        <p role={feedback.error ? "alert" : "status"} className="text-sm">
          {feedback.message}
        </p>
      )}
    </form>
  );
}

type Lookup = {
  snapshot: string | null | undefined;
  result?: CatalogBasket;
  error?: string;
};
export default function MarketplaceBasket() {
  const { snapshot, read } = useBasket();
  const [lookup, setLookup] = useState<Lookup | null>(null);
  const [retry, setRetry] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  useEffect(() => {
    if (read.state !== "READY" || !read.basket.lines.length) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/shop/basket", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(read.basket),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(
            response.status === 503
              ? "The marketplace is not open yet. Your selections are still saved."
              : "Book availability could not be checked. Your selections are still saved.",
          );
        }
        const result = await response.json() as CatalogBasket;
        if (!Array.isArray(result.lines)) {
          throw new Error("Book availability could not be checked.");
        }
        if (!controller.signal.aborted) setLookup({ snapshot, result });
      } catch (error) {
        if (!controller.signal.aborted) {
          setLookup({
            snapshot,
            error: error instanceof Error
              ? error.message
              : "Book availability could not be checked.",
          });
        }
      }
    })();
    return () => controller.abort();
  }, [read, snapshot, retry]);
  function change(update: BasketChange) {
    try {
      updateStoredBasket(update);
      setMessage(null);
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : "The basket could not be saved.",
      );
    }
  }
  if (read.state === "LOADING") {
    return (
      <p role="status" className="py-10 text-text-muted">
        Loading your saved selections…
      </p>
    );
  }
  if (read.state === "ERROR") {
    return (
      <section className="card space-y-5 p-6">
        <p role="alert">{read.error}</p>
        <button
          className="btn btn-outline"
          onClick={() => change({ kind: "CLEAR" })}
        >
          Clear saved basket
        </button>
        {message && <p role="alert">{message}</p>}
      </section>
    );
  }
  const lines = read.basket.lines;
  if (!lines.length) {
    return (
      <section className="rounded-xl border border-dashed border-border-strong px-6 py-16 text-center">
        <p className="section-label mb-4">Room for a little read</p>
        <h2 className="font-serif text-3xl">Your basket is empty.</h2>
        <p className="mx-auto my-5 max-w-md text-sm text-text-muted">
          Choose printed books and personal PDFs from the shop. You do not need
          to sign in to make a selection.
        </p>
        <Link className="btn btn-primary" href="/shop">
          Explore the bookshop
        </Link>
      </section>
    );
  }
  const current = lookup?.snapshot === snapshot ? lookup : null;
  const copies = lines.reduce(
    (sum, line) => sum + (line.format === "PHYSICAL" ? line.quantity : 0),
    0,
  );
  const licenses = lines.filter((line) => line.format === "DIGITAL").length;
  return (
    <div className="grid items-start gap-10 lg:grid-cols-[minmax(0,2fr)_minmax(16rem,1fr)]">
      <section className="min-w-0" aria-label="Basket items">
        {message && <p role="alert" className="mb-4 text-error">{message}</p>}
        {current?.error
          ? (
            <div className="mb-6 rounded-lg border border-border p-4">
              <p role="status" className="text-sm">{current.error}</p>
              <button
                className="btn btn-outline btn-sm mt-3"
                onClick={() => {
                  setLookup(null);
                  setRetry((value) => value + 1);
                }}
              >
                Check availability again
              </button>
            </div>
          )
          : !current && (
            <p role="status" className="mb-6 text-sm text-text-muted">
              Checking current book availability…
            </p>
          )}
        <ol className="divide-y divide-border border-y border-border">
          {lines.map((line, index) => {
            const key = basketLineKey(line);
            const resolved = current?.result?.lines.find((row) =>
              basketLineKey(row.selection) === key &&
              row.selection.listingId === line.listingId
            );
            const book = resolved?.product;
            return (
              <li key={`${key}:${line.quantity}`} className="py-6">
                <p className="section-label mb-2">
                  {line.format === "PHYSICAL" ? "Printed book" : "Personal PDF"}
                </p>
                <h2 className="font-serif text-2xl">
                  {book
                    ? (
                      <Link
                        className="hover:text-primary-hover"
                        href={`/shop/${encodeURIComponent(book.slug)}`}
                      >
                        {book.title}
                      </Link>
                    )
                    : `Saved selection ${index + 1}`}
                </h2>
                {book
                  ? (
                    <p className="mt-2 text-sm text-text-muted">
                      Edition {book.edition} ·{" "}
                      {book.author ?? "Independent author"}
                    </p>
                  )
                  : (
                    <p className="mt-2 break-all text-xs text-text-muted">
                      Edition reference: {line.versionId}
                    </p>
                  )}
                {resolved && !book && (
                  <p className="mt-3 text-sm text-error">
                    This edition or format is unavailable. No newer edition has
                    been substituted.
                  </p>
                )}
                {book?.prices && (
                  <p className="mt-3 text-sm">
                    {line.format === "PHYSICAL" && book.prices.physical
                      ? `Single-copy display price: ${
                        gbp(book.prices.physical.singleCopyPence)
                      }`
                      : line.format === "DIGITAL" && book.prices.digital
                      ? `License display price: ${
                        gbp(book.prices.digital.licensePence)
                      }`
                      : "Approved price unavailable."}
                  </p>
                )}
                {line.format === "PHYSICAL"
                  ? (
                    <form
                      className="mt-4 flex flex-wrap items-end gap-3"
                      onSubmit={(event) => {
                        event.preventDefault();
                        try {
                          change({
                            kind: "QUANTITY",
                            key,
                            quantity: quantityValue(
                              new FormData(event.currentTarget).get("quantity"),
                            ),
                          });
                        } catch (error) {
                          setMessage(
                            error instanceof Error
                              ? error.message
                              : "Check the quantity.",
                          );
                        }
                      }}
                    >
                      <label className="text-sm">
                        Copies for {book?.title ?? `selection ${index + 1}`}
                        <input
                          className="input mt-2 block w-28"
                          name="quantity"
                          type="number"
                          min={1}
                          max={MAX_PHYSICAL_COPIES}
                          step={1}
                          defaultValue={line.quantity}
                          required
                        />
                      </label>
                      <button className="btn btn-outline btn-sm">
                        Update quantity
                      </button>
                    </form>
                  )
                  : (
                    <p className="mt-4 text-sm">
                      One personal license. Includes the exact approved files
                      for this edition.
                    </p>
                  )}
                <button
                  className="mt-4 text-sm text-text-muted underline hover:text-error"
                  aria-label={`Remove ${
                    book?.title ?? `selection ${index + 1}`
                  } ${line.format === "PHYSICAL" ? "printed book" : "PDF"}`}
                  onClick={() => change({ kind: "REMOVE", key })}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href="/shop" className="btn btn-outline">
            Continue browsing
          </Link>
          <button
            className="btn btn-ghost"
            onClick={() => change({ kind: "CLEAR" })}
          >
            Clear saved basket
          </button>
        </div>
      </section>
      <aside
        className="min-w-0 rounded-xl border border-border bg-surface p-6"
        aria-label="Basket summary"
      >
        <p className="section-label mb-4">Your selection</p>
        <h2 className="font-serif text-2xl">Little books, together.</h2>
        <dl className="my-6 space-y-3 text-sm">
          <div className="flex justify-between gap-3">
            <dt>Printed copies</dt>
            <dd>{copies}</dd>
          </div>
          <div className="flex justify-between gap-3">
            <dt>Personal PDF licenses</dt>
            <dd>{licenses}</dd>
          </div>
        </dl>
        <p className="text-sm leading-relaxed text-text-muted">
          This basket stores identifiers and quantities only. Display prices are
          not an accepted quote. Discounts, tax, delivery, and availability must
          be checked by the server before purchase.
        </p>
        <p className="my-5 text-sm font-medium">
          Checkout is not open yet. Nothing has been ordered or charged.
        </p>
        <button className="btn btn-secondary w-full" disabled>
          Checkout unavailable
        </button>
        <Link
          href="/checkout"
          prefetch={false}
          className="mt-4 block text-sm underline"
        >
          Checkout information and original-request recovery
        </Link>
        <p className="mt-5 text-xs leading-relaxed text-text-muted">
          Checkout and purchased downloads will require an account. Digital-only
          purchases do not require a delivery address.
        </p>
      </aside>
    </div>
  );
}
