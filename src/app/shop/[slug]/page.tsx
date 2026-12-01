import Image from "next/image";
import Link from "next/link";
import { notFound } from "next/navigation";
import { prisma } from "@/lib/prisma";
import { catalogProduct } from "@/lib/marketplace/catalog";
import { SubmissionError } from "@/lib/editor/submission-store";
import { AddToBasket } from "@/components/marketplace/MarketplaceBasket";
export const dynamic = "force-dynamic";
const gbp = (pence: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(
    pence / 100,
  );
export default async function ProductPage(
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;
  let book;
  try {
    book = await prisma.$transaction((tx) => catalogProduct(tx, slug));
  } catch (error) {
    if (error instanceof SubmissionError && error.status === 404) notFound();
    return (
      <div className="page-container py-16">
        <h1 className="font-serif text-3xl">
          This book is not available right now.
        </h1>
        <Link href="/shop" className="btn btn-outline mt-6">
          Back to the shop
        </Link>
      </div>
    );
  }
  return (
    <div className="page-container py-10 sm:py-16">
      <Link href="/shop" className="text-sm text-primary-hover underline">
        ← All books
      </Link>
      <div className="mt-8 grid gap-10 md:grid-cols-2 md:gap-16">
        <div className="flex min-h-80 items-center justify-center rounded-lg border border-border bg-surface p-10">
          {book.cover && (
            <Image
              unoptimized
              src={book.cover.url}
              width={book.cover.width}
              height={book.cover.height}
              alt={`Cover of ${book.title}`}
              className="max-h-[32rem] w-auto object-contain shadow-lg"
            />
          )}
        </div>
        <section className="py-3">
          <p className="section-label mb-4">
            {book.category?.name} · Edition {book.edition}
          </p>
          <h1 className="font-serif text-4xl leading-tight sm:text-5xl">
            {book.title}
          </h1>
          <p className="mt-4 text-text-muted">
            By {book.author ?? "an independent author"}
          </p>
          <p className="my-8 whitespace-pre-line leading-relaxed">
            {book.description}
          </p>
          <div className="flex flex-wrap gap-2">
            {book.tags.map((tag) => (
              <Link
                key={tag}
                href={`/shop?tag=${encodeURIComponent(tag)}`}
                className="rounded-full border border-border px-3 py-1 text-xs"
              >
                {tag}
              </Link>
            ))}
          </div>
          <div className="my-8 border-y border-border py-6">
            <h2 className="text-sm font-semibold">Available formats</h2>
            {book.formats.physical && (
              <p className="mt-3 text-sm">
                Printed Titchybook{book.prices?.physical
                  ? ` · ${
                    gbp(book.prices.physical.singleCopyPence)
                  } for one copy`
                  : ""}
              </p>
            )}
            {book.formats.digital && (
              <>
                <p className="mt-3 text-sm">
                  Personal PDF license{book.prices?.digital
                    ? ` · ${gbp(book.prices.digital.licensePence)}`
                    : ""}
                </p>
                <ul className="mt-2 list-inside list-disc text-sm text-text-muted">
                  {book.digitalFiles.map((file) => (
                    <li key={file}>
                      {file === "print-fold-pdf"
                        ? "Print-and-fold PDF"
                        : "Reading-order PDF"}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {book.prices?.physical && book.prices.physical.tiers.length > 0 && (
              <details className="mt-4 text-sm">
                <summary className="cursor-pointer">
                  Per-title quantity prices
                </summary>
                <ul className="mt-2 space-y-1">
                  {book.prices.physical.tiers.map((tier) => (
                    <li key={tier.min}>
                      {tier.min}
                      {tier.max === null ? "+" : `–${tier.max}`} copies:{" "}
                      {gbp(tier.unitPence)} each
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <p className="mt-4 text-sm text-text-muted">
              {book.prices
                ? "Displayed prices include the configured tax treatment, before physical basket discounts and delivery. A fresh server quote is required before purchase. Checkout is not open yet."
                : "Approved prices are not available yet. Checkout remains closed."}
            </p>
          </div>
          <AddToBasket
            book={{
              id: book.id,
              versionId: book.versionId,
              formats: book.formats,
            }}
          />
          {book.formats.digital && (
            <p className="text-xs leading-relaxed text-text-muted">
              Personal reading and printing only. No commercial resale,
              redistribution, or republication. A purchase does not provide
              source files or editor access.
            </p>
          )}
        </section>
      </div>
      {book.preview && (
        <section className="mt-16 border-t border-border pt-8">
          <h2 className="mb-6 font-serif text-3xl">A little look inside</h2>
          <Image
            unoptimized
            src={book.preview.url}
            width={book.preview.width}
            height={book.preview.height}
            alt={`Limited preview of ${book.title}`}
            className="max-h-[36rem] w-auto max-w-full object-contain"
          />
        </section>
      )}
    </div>
  );
}
