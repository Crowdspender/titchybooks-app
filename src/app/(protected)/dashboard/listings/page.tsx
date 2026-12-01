import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import Link from "next/link";
import { z } from "zod";
export const dynamic = "force-dynamic";
export default async function ListingsPage(
  { searchParams }: { searchParams: Promise<{ page?: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const parsed = z.coerce.number().int().min(1).max(10000).safeParse(
    (await searchParams).page ?? 1,
  );
  const page = parsed.success ? parsed.data : 1;
  const [listings, editions, count, editionCount] = await Promise.all([
    prisma.marketplaceListing.findMany({
      where: { authorId: session.user.id },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      take: 20,
      skip: (page - 1) * 20,
      select: {
        id: true,
        title: true,
        status: true,
        revision: true,
        version: { select: { edition: true } },
      },
    }),
    prisma.publicationVersion.findMany({
      where: {
        authorId: session.user.id,
        rootSubmission: { marketplaceListing: null },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 20,
      skip: (page - 1) * 20,
      select: { id: true, titleSnapshot: true, edition: true },
    }),
    prisma.marketplaceListing.count({ where: { authorId: session.user.id } }),
    prisma.publicationVersion.count({
      where: {
        authorId: session.user.id,
        rootSubmission: { marketplaceListing: null },
      },
    }),
  ]);
  return (
    <div className="page-container py-10">
      <Link href="/dashboard" className="text-sm text-primary-hover underline">
        ← Your library
      </Link>
      <p className="section-label mb-3 mt-8">Author publishing</p>
      <h1 className="font-serif text-4xl">My bookshop listings</h1>
      <p className="mb-8 mt-4 max-w-xl text-sm text-text-muted">
        You decide which approved books to offer. Every edition and public
        change needs your permission and a separate commercial review.
      </p>
      <div className="grid gap-8 lg:grid-cols-2">
        <section>
          <h2 className="mb-4 text-xl font-semibold">Listings</h2>
          {!listings.length && (
            <p className="card p-6 text-sm">No listings on this page.</p>
          )}
          <ul className="space-y-3">
            {listings.map((row) => (
              <li key={row.id}>
                <Link
                  href={`/dashboard/listings/${row.id}`}
                  className="card block p-5"
                >
                  <h3 className="font-serif text-xl">{row.title}</h3>
                  <p className="mt-2 text-xs text-text-muted">
                    Edition {row.version.edition} ·{" "}
                    {row.status.replaceAll("_", " ")} · Revision {row.revision}
                  </p>
                </Link>
              </li>
            ))}
          </ul>
        </section>
        <section>
          <h2 className="mb-4 text-xl font-semibold">Unlisted editions</h2>
          <p className="mb-4 text-sm text-text-muted">
            Older approved books can be registered on request by an
            administrator. Registration alone never makes a book public.
          </p>
          <ul className="space-y-3">
            {editions.map((row) => (
              <li key={row.id} className="card p-5">
                <h3 className="font-serif text-xl">
                  {row.titleSnapshot ?? "Untitled"}
                </h3>
                <p className="my-2 text-xs">Edition {row.edition}</p>
                <Link
                  className="text-sm text-primary-hover underline"
                  href={`/dashboard/listings/new?version=${row.id}`}
                >
                  Prepare a listing
                </Link>
              </li>
            ))}
          </ul>
          {!editions.length && (
            <p className="card p-6 text-sm">
              No unlisted editions on this page.
            </p>
          )}
        </section>
      </div>
      <nav
        className="mt-8 flex justify-center gap-5"
        aria-label="My listing pages"
      >
        {page > 1 && (
          <Link className="btn btn-outline" href={`?page=${page - 1}`}>
            Previous
          </Link>
        )}
        <p className="self-center text-sm">Page {page}</p>
        {Math.max(count, editionCount) > page * 20 && (
          <Link className="btn btn-outline" href={`?page=${page + 1}`}>
            Next
          </Link>
        )}
      </nav>
    </div>
  );
}
