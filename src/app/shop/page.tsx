import Image from "next/image";
import Link from "next/link";
import { prisma } from "@/lib/prisma";
import { catalogQuerySchema, catalogSearch } from "@/lib/marketplace/catalog";
import { MarketplaceUnavailable } from "@/lib/marketplace/readiness";
export const dynamic = "force-dynamic";
const gbp = (pence: number) =>
  new Intl.NumberFormat("en-GB", { style: "currency", currency: "GBP" }).format(
    pence / 100,
  );
export default async function ShopPage(
  { searchParams }: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
  },
) {
  const parsed = catalogQuerySchema.safeParse(await searchParams);
  if (!parsed.success) {
    return (
      <div className="page-container py-16">
        <h1 className="text-3xl font-semibold">Check your search</h1>
        <p className="my-4">Choose a valid page and search filters.</p>
        <Link className="btn btn-outline" href="/shop">Reset search</Link>
      </div>
    );
  }
  let result;
  try {
    result = await prisma.$transaction((tx) => catalogSearch(tx, parsed.data));
  } catch (error) {
    return (
      <div className="page-container py-20">
        <p className="section-label mb-4">The Titchybook shop</p>
        <h1 className="font-serif text-4xl sm:text-5xl">A little patience.</h1>
        <p className="my-6 max-w-lg text-text-muted">
          {error instanceof MarketplaceUnavailable
            ? "Our marketplace is not open yet. Your Studio books and existing orders are still available."
            : "The bookshop could not be loaded. Please try again shortly."}
        </p>
        <div className="flex flex-wrap gap-3">
          <Link className="btn btn-primary" href="/dashboard">
            Your library
          </Link>
          <Link className="btn btn-outline" href="/shop">Try again</Link>
        </div>
      </div>
    );
  }
  const pageHref = (page: number) =>
    `/shop?${new URLSearchParams({ ...parsed.data, page: String(page) })}`;
  return (
    <div className="page-container py-10 sm:py-16">
      <header className="mb-10 grid gap-6 border-b border-border pb-10 sm:grid-cols-[2fr_1fr] sm:items-end">
        <div>
          <p className="section-label mb-4">Small books. Independent voices.</p>
          <h1 className="font-serif text-5xl leading-tight sm:text-6xl">
            Find your next<br />
            <span className="text-primary-hover">little read.</span>
          </h1>
        </div>
        <p className="max-w-xs text-sm leading-relaxed text-text-muted">
          Explore author-approved editions. A tiny book to hold, or a personal
          PDF to read and print.
        </p>
      </header>
      <form
        action="/shop"
        className="mb-8 grid items-end gap-4 sm:grid-cols-2 lg:grid-cols-[2fr_1fr_1fr_1fr_auto]"
      >
        <label className="text-sm">
          Search books<input
            className="input mt-2 w-full"
            type="search"
            name="q"
            maxLength={120}
            defaultValue={parsed.data.q}
            placeholder="Title, author, or description"
          />
        </label>
        <label className="text-sm">
          Category<select
            className="input mt-2 w-full"
            name="category"
            defaultValue={parsed.data.category}
          >
            <option value="">All categories</option>
            {result.categories.map((category) => (
              <option key={category.slug} value={category.slug}>
                {category.name}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          Format<select
            className="input mt-2 w-full"
            name="format"
            defaultValue={parsed.data.format}
          >
            <option value="all">All formats</option>
            <option value="physical">Printed books</option>
            <option value="digital">Personal PDF</option>
          </select>
        </label>
        <label className="text-sm">
          Tag<input
            className="input mt-2 w-full"
            name="tag"
            maxLength={40}
            defaultValue={parsed.data.tag}
          />
        </label>
        <button className="btn btn-secondary" type="submit">Find books</button>
      </form>
      <div className="mb-6 flex items-center justify-between text-sm text-text-muted">
        <p>{result.total} {result.total === 1 ? "book" : "books"}</p>
        <Link className="underline" href="/shop">Clear filters</Link>
      </div>
      {!result.products.length
        ? (
          <section className="card p-10 text-center">
            <h2 className="font-serif text-2xl">No books on this shelf yet.</h2>
            <p className="mt-3 text-text-muted">
              Try a different search or browse all categories.
            </p>
          </section>
        )
        : (
          <div className="grid grid-cols-1 gap-x-7 gap-y-10 sm:grid-cols-2 lg:grid-cols-4">
            {result.products.map((book) => (
              <article key={book.id}>
                <Link href={`/shop/${book.slug}`} className="group block">
                  <div className="mb-4 flex aspect-[4/5] items-center justify-center rounded-lg border border-border bg-surface p-6">
                    {book.cover && (
                      <Image
                        unoptimized
                        src={book.cover.url}
                        width={book.cover.width}
                        height={book.cover.height}
                        alt={`Cover of ${book.title}`}
                        className="max-h-full w-auto object-contain shadow-lg motion-safe:transition-transform motion-safe:group-hover:-translate-y-1"
                      />
                    )}
                  </div>
                  <p className="section-label mb-2">
                    {book.category?.name} · Edition {book.edition}
                  </p>
                  <h2 className="font-serif text-2xl group-hover:text-primary-hover">
                    {book.title}
                  </h2>
                  <p className="mt-1 text-sm text-text-muted">
                    {book.author ?? "Independent author"}
                  </p>
                  <p className="mt-3 text-xs">
                    {[
                      book.formats.physical &&
                      `Printed book${
                        book.prices?.physical
                          ? ` ${gbp(book.prices.physical.singleCopyPence)}`
                          : ""
                      }`,
                      book.formats.digital &&
                      `Personal PDF${
                        book.prices?.digital
                          ? ` ${gbp(book.prices.digital.licensePence)}`
                          : ""
                      }`,
                    ].filter(Boolean).join(" / ")}
                  </p>
                </Link>
              </article>
            ))}
          </div>
        )}
      <nav
        aria-label="Bookshop pages"
        className="mt-12 flex items-center justify-center gap-5"
      >
        {result.page > 1 && (
          <Link className="btn btn-outline" href={pageHref(result.page - 1)}>
            Previous
          </Link>
        )}
        <p className="text-sm">
          Page {result.page} of{" "}
          {Math.max(1, Math.ceil(result.total / result.pageSize))}
        </p>
        {result.page * result.pageSize < result.total && (
          <Link className="btn btn-outline" href={pageHref(result.page + 1)}>
            Next
          </Link>
        )}
      </nav>
    </div>
  );
}
