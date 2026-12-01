import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { notFound, redirect } from "next/navigation";
import Link from "next/link";
import ListingEditor, {
  type ListingFields,
} from "@/components/marketplace/ListingEditor";
import { marketplaceReadiness } from "@/lib/marketplace/readiness";
export const dynamic = "force-dynamic";
export default async function ListingPage(
  { params, searchParams }: {
    params: Promise<{ id: string }>;
    searchParams: Promise<{ version?: string }>;
  },
) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const { id } = await params;
  const { version: requestedVersion } = await searchParams;
  const listing = id === "new"
    ? null
    : await prisma.marketplaceListing.findFirst({
      where: { id, authorId: session.user.id },
    });
  if (id !== "new" && !listing) notFound();
  const version = await prisma.publicationVersion.findFirst({
    where: {
      id: listing?.versionId ?? requestedVersion ?? "",
      authorId: session.user.id,
    },
    select: { id: true, rootSubmissionId: true, titleSnapshot: true },
  });
  if (!version) notFound();
  const [editions, categories, policy, controls] = await Promise.all([
    prisma.publicationVersion.findMany({
      where: {
        rootSubmissionId: version.rootSubmissionId,
        authorId: session.user.id,
      },
      orderBy: { edition: "desc" },
      select: {
        id: true,
        edition: true,
        sourceSubmissionId: true,
        titleSnapshot: true,
        publicMedia: {
          select: { id: true, kind: true },
          orderBy: { createdAt: "asc" },
        },
      },
    }),
    prisma.category.findMany({
      where: { enabled: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    }),
    prisma.rightsPolicy.findFirst({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, version: true, text: true, textDigest: true },
    }),
    prisma.marketplaceControl.findUnique({ where: { id: "marketplace" } }),
  ]);
  const initial: ListingFields = listing
    ? {
      versionId: listing.versionId,
      title: listing.title,
      description: listing.description,
      categoryId: listing.categoryId,
      tags: listing.tags,
      physicalEnabled: listing.physicalEnabled,
      digitalEnabled: listing.digitalEnabled,
      coverMediaId: listing.coverMediaId,
      previewMediaId: listing.previewMediaId,
    }
    : {
      versionId: version.id,
      title: version.titleSnapshot ?? "",
      description: "",
      categoryId: null,
      tags: [],
      physicalEnabled: false,
      digitalEnabled: false,
      coverMediaId: null,
      previewMediaId: null,
    };
  const enabled =
    marketplaceReadiness(controls, {
      commercialConfigurationApproved: false,
      storageRetentionVerified: false,
    }).listings.ready;
  return (
    <div className="page-container py-10">
      <Link
        href="/dashboard/listings"
        className="text-sm text-primary-hover underline"
      >
        ← My listings
      </Link>
      <p className="section-label mb-2 mt-8">Author publishing</p>
      <h1 className="mb-8 font-serif text-4xl">
        {listing ? "Your book in the shop" : "Create a private listing"}
      </h1>
      <ListingEditor
        key={`${listing?.id}:${listing?.revision}:${listing?.status}:${policy?.id}`}
        initial={initial}
        listing={listing
          ? {
            id: listing.id,
            slug: listing.slug,
            revision: listing.revision,
            status: listing.status,
          }
          : null}
        editions={editions}
        categories={categories}
        policy={policy}
        enabled={enabled}
      />
    </div>
  );
}
