import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import Link from "next/link";
import { z } from "zod";
import {
  MarketplaceAdminForm,
  PublicMediaUpload,
} from "@/components/marketplace/MarketplaceAdminActions";
import { marketplaceReadiness } from "@/lib/marketplace/readiness";
export const dynamic = "force-dynamic";
export default async function MarketplaceAdminPage(
  { searchParams }: { searchParams: Promise<{ page?: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { role: true },
  });
  if (user?.role !== "ADMIN") redirect("/dashboard");
  const parsed = z.coerce.number().int().min(1).max(10000).safeParse(
    (await searchParams).page ?? 1,
  );
  const page = parsed.success ? parsed.data : 1;
  const [listings, editions, count, editionCount, controls] = await Promise.all(
    [
      prisma.marketplaceListing.findMany({
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: 20,
        skip: (page - 1) * 20,
        include: {
          category: { select: { name: true } },
          version: {
            select: {
              edition: true,
              authorNameSnapshot: true,
              safetyState: true,
              artifacts: { select: { id: true, kind: true } },
            },
          },
          rightsAcceptances: {
            orderBy: { listingRevision: "desc" },
            take: 1,
            include: { policy: { select: { version: true, text: true } } },
          },
          reviews: {
            orderBy: { createdAt: "desc" },
            take: 5,
            select: {
              id: true,
              decision: true,
              listingRevision: true,
              reason: true,
            },
          },
        },
      }),
      prisma.publicationVersion.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 20,
        skip: (page - 1) * 20,
        select: {
          id: true,
          titleSnapshot: true,
          edition: true,
          approvalKind: true,
          qualification: { select: { createdAt: true } },
        },
      }),
      prisma.marketplaceListing.count(),
      prisma.publicationVersion.count(),
      prisma.marketplaceControl.findUnique({ where: { id: "marketplace" } }),
    ],
  );
  const enabled =
    marketplaceReadiness(controls, {
      commercialConfigurationApproved: false,
      storageRetentionVerified: false,
    }).listings.ready;
  return (
    <div className="page-container py-10">
      <nav className="mb-8 flex flex-wrap gap-4 text-sm">
        <Link className="underline" href="/admin">Administration</Link>
        <Link className="underline" href="/admin/pricing">
          Studio self-print pricing
        </Link>
        <Link className="underline" href="/admin/marketplace/pricing">
          GBP pricing and simulator
        </Link>
        <Link className="underline" href="/admin/marketplace/finance">
          GBP finance desk
        </Link>
        <Link className="underline" href="/shop">Bookshop</Link>
      </nav>
      <p className="section-label mb-3">Commercial publishing</p>
      <h1 className="font-serif text-4xl">Marketplace control room</h1>
      <p className="mb-8 mt-4 text-sm text-text-muted">
        Technical approval, commercial permission, and content safety are
        separate decisions. No action here enables marketplace checkout.
      </p>
      {!enabled && (
        <p className="mb-8 rounded-lg border border-border bg-surface p-4 text-sm">
          Listing approval is disabled by the release gates. Preparation,
          rejection, withdrawal, and safety controls remain available.
        </p>
      )}
      <section className="space-y-6">
        <h2 className="text-2xl font-semibold">Listing reviews</h2>
        {!listings.length && (
          <p className="card p-6">No listings on this page.</p>
        )}
        {listings.map((listing) => (
          <article
            key={`${listing.id}:${listing.revision}:${listing.status}:${listing.version.safetyState?.revision}`}
            className="card p-6"
          >
            <div className="grid gap-8 lg:grid-cols-[2fr_1fr]">
              <div>
                <p className="section-label mb-2">
                  {listing.status.replaceAll("_", " ")} · Revision{" "}
                  {listing.revision}
                </p>
                <h3 className="font-serif text-2xl">{listing.title}</h3>
                <p className="my-2 text-sm">
                  {listing.version.authorNameSnapshot ?? "Unnamed author"}{" "}
                  · Edition {listing.version.edition} ·{" "}
                  {listing.category?.name ?? "No category"}
                </p>
                <p className="my-4 whitespace-pre-wrap text-sm">
                  {listing.description}
                </p>
                <p className="mb-4 text-xs">
                  {listing.tags.join(", ")} · Print:{" "}
                  {listing.physicalEnabled ? "Yes" : "No"} · PDF:{" "}
                  {listing.digitalEnabled ? "Yes" : "No"}
                </p>
                <p className="break-all font-mono text-xs text-text-muted">
                  Edition ID: {listing.versionId}
                </p>
                <div className="my-4 flex flex-wrap gap-4 text-sm">
                  {[listing.coverMediaId, listing.previewMediaId].filter(
                    Boolean,
                  ).map((id, index) => (
                    <Link
                      key={id}
                      className="underline"
                      target="_blank"
                      rel="noopener noreferrer"
                      href={`/api/marketplace/media/${id}`}
                    >
                      {index === 0 ? "Inspect cover" : "Inspect preview"}
                    </Link>
                  ))}
                  {listing.version.artifacts.filter((file) =>
                    file.kind === "PRINT" || file.kind === "READING"
                  ).map((file) => (
                    <Link
                      key={file.id}
                      className="underline"
                      href={`/api/admin/marketplace/editions/${listing.versionId}/artifacts/${file.id}`}
                    >
                      Exact {file.kind.toLowerCase()} PDF
                    </Link>
                  ))}
                </div>
                {listing.rightsAcceptances[0] && (
                  <details className="my-4 text-sm">
                    <summary className="cursor-pointer">
                      Accepted rights policy{" "}
                      {listing.rightsAcceptances[0].policy.version} · revision
                      {" "}
                      {listing.rightsAcceptances[0].listingRevision}
                    </summary>
                    <p className="mt-3 whitespace-pre-wrap">
                      {listing.rightsAcceptances[0].policy.text}
                    </p>
                  </details>
                )}
                <details className="text-sm">
                  <summary className="cursor-pointer">
                    Recent review history
                  </summary>
                  <ul className="mt-3 space-y-2">
                    {listing.reviews.map((review) => (
                      <li key={review.id}>
                        Revision {review.listingRevision}: {review.decision} —
                        {" "}
                        {review.reason}
                      </li>
                    ))}
                  </ul>
                </details>
              </div>
              <div className="space-y-6">
                <MarketplaceAdminForm
                  title="Record review"
                  action="REVIEW"
                  target={{ listingId: listing.id }}
                  defaults={{ expectedRevision: listing.revision }}
                  fields={[
                    {
                      name: "decision",
                      label: "Decision",
                      options: [
                        ...(listing.status === "PENDING_REVIEW"
                          ? [
                            ...(enabled
                              ? [{
                                value: "APPROVE",
                                label: "Approve exact edition and metadata",
                              }]
                              : []),
                            {
                              value: "REJECT",
                              label: "Reject with explanation",
                            },
                          ]
                          : []),
                        ...(listing.status === "DISABLED"
                          ? [{
                            value: "RETURN_TO_DRAFT",
                            label: "Release to a new private draft",
                          }]
                          : [{ value: "DISABLE", label: "Disable new sales" }]),
                      ],
                    },
                    {
                      name: "reason",
                      label: "Review evidence and explanation",
                      multiline: true,
                    },
                  ]}
                />
                <MarketplaceAdminForm
                  title="Record content safety decision"
                  action="SUSPENSION"
                  target={{ versionId: listing.versionId }}
                  defaults={{
                    expectedRevision: listing.version.safetyState?.revision ??
                      0,
                  }}
                  fields={[
                    {
                      name: "suspended",
                      label: `Current content hold: ${
                        listing.version.safetyState?.suspended
                          ? "Suspended"
                          : "None"
                      }`,
                      options: [{
                        value: "true",
                        label: "Suspend this edition for legal/content review",
                      }, {
                        value: "false",
                        label: "Release this edition’s content hold",
                      }],
                    },
                    {
                      name: "reason",
                      label: "Evidence and support/refund review reference",
                      multiline: true,
                    },
                  ]}
                />
              </div>
            </div>
          </article>
        ))}
      </section>
      <section className="mt-12">
        <h2 className="mb-5 text-2xl font-semibold">Edition preparation</h2>
        <ul className="mb-8 space-y-2">
          {editions.map((edition) => (
            <li
              key={edition.id}
              className="rounded border border-border p-3 text-sm"
            >
              {edition.titleSnapshot ?? "Untitled"} · Edition {edition.edition}
              {" "}
              · {edition.approvalKind} ·{" "}
              {edition.qualification ? "Files qualified" : "Not qualified"}
              <code className="mt-1 block break-all text-xs">{edition.id}</code>
            </li>
          ))}
        </ul>
        <div className="grid gap-6 lg:grid-cols-3">
          <div className="card p-5">
            <MarketplaceAdminForm
              title="Import an approved book"
              action="IMPORT"
              fields={[{
                name: "submissionId",
                label: "Approved submission ID",
              }]}
            />
          </div>
          <div className="card p-5">
            <MarketplaceAdminForm
              title="Qualify exact retained files"
              action="QUALIFY"
              fields={[{ name: "versionId", label: "Edition ID" }, {
                name: "printProfile",
                label: "Verified print profile",
              }, {
                name: "evidenceReference",
                label: "Verification / print-proof reference",
              }]}
            />
          </div>
          <div className="card p-5">
            <PublicMediaUpload />
          </div>
        </div>
      </section>
      <section className="mt-12 grid gap-6 lg:grid-cols-2">
        <div className="card p-6">
          <MarketplaceAdminForm
            title="Publish approved rights policy"
            action="RIGHTS_POLICY"
            fields={[{ name: "version", label: "New policy version" }, {
              name: "text",
              label: "Approved policy text",
              multiline: true,
            }, {
              name: "evidenceReference",
              label: "Legal approval reference",
            }]}
          />
        </div>
        <div className="card p-6">
          <MarketplaceAdminForm
            title="Save category"
            action="CATEGORY"
            fields={[{ name: "slug", label: "Category slug" }, {
              name: "name",
              label: "Public category name",
            }, {
              name: "enabled",
              label: "Availability",
              options: [{ value: "true", label: "Available" }, {
                value: "false",
                label: "Hidden (also hides its listings)",
              }],
            }]}
          />
        </div>
      </section>
      <nav
        className="mt-8 flex justify-center gap-5"
        aria-label="Marketplace administration pages"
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
