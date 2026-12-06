import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { z } from "zod";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { MarketplacePricingWorkbench } from "@/components/marketplace/MarketplacePricingWorkbench";
import AdminStepUpPanel from "@/components/marketplace/AdminStepUpPanel";
import {
  readScopedPricingAdminEvents,
  readScopedPricingAdminStates,
} from "@/lib/marketplace/pricing/scopes";
export const dynamic = "force-dynamic";
const pageNumber = z.coerce.number().int().min(1).max(10000).catch(1);
export default async function MarketplacePricingPage(
  { searchParams }: {
    searchParams: Promise<
      { profile?: string; page?: string; history?: string }
    >;
  },
) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const user = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { role: true },
  });
  if (user?.role !== "ADMIN") redirect("/dashboard");
  const query = await searchParams;
  const page = pageNumber.parse(query.page ?? 1);
  const history = pageNumber.parse(query.history ?? 1);
  if (query.profile && !/^[A-Za-z0-9_-]{1,160}$/.test(query.profile)) {
    notFound();
  }
  const [profiles, count, profile, scoped] = await Promise.all([
    prisma.pricingProfile.findMany({
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: (page - 1) * 20,
      take: 20,
      select: { id: true, name: true, revision: true },
    }),
    prisma.pricingProfile.count(),
    query.profile
      ? prisma.pricingProfile.findUnique({
        where: { id: query.profile },
        include: {
          versions: {
            orderBy: { number: "desc" },
            skip: (history - 1) * 10,
            take: 10,
          },
          events: {
            orderBy: { revision: "desc" },
            skip: (history - 1) * 10,
            take: 10,
          },
          scenarios: {
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            skip: (history - 1) * 10,
            take: 10,
          },
          _count: { select: { versions: true, events: true, scenarios: true } },
        },
      })
      : null,
    readScopedPricingAdminStates(),
  ]);
  if (query.profile && !profile) notFound();
  // Scoped state is the only pricing authority for the catalog and quotes, so
  // the list reports it rather than the legacy whole-profile activation.
  const activeVersionIds = [
    ...new Set(
      scoped.states
        .filter((state) => state.action === "ACTIVATE")
        .map((state) => state.versionId),
    ),
  ];
  const scopedVersions = activeVersionIds.length
    ? await prisma.pricingProfileVersion.findMany({
      where: { id: { in: activeVersionIds } },
      select: { id: true, number: true, kind: true },
    })
    : [];
  const scopedFor = (profileId: string) =>
    scoped.states.filter(
      (state) => state.profileId === profileId && state.action === "ACTIVATE",
    );
  const scopedSummary = (profileId: string) => {
    if (!scoped.available) return "Scoped state unavailable";
    const active = scopedFor(profileId);
    if (!active.length) return "No scoped pricing active";
    return active
      .map((state) => {
        const version = scopedVersions.find((row) =>
          row.id === state.versionId
        );
        return `${state.format} v${version?.number ?? "?"}${
          version ? ` / ${version.kind}` : ""
        }`;
      })
      .join(" · ");
  };
  const selectedScoped = profile
    ? scoped.states
      .filter((state) => state.profileId === profile.id)
      .map((state) => ({
        format: state.format,
        generation: state.generation,
        action: state.action,
        versionId: state.versionId,
      }))
    : [];
  const scopedEvents = profile
    ? await readScopedPricingAdminEvents(profile.id, 10)
    : [];
  return (
    <div className="page-container py-10">
      <nav
        aria-label="Pricing navigation"
        className="mb-8 flex flex-wrap gap-4 text-sm"
      >
        <Link className="underline" href="/admin/marketplace">
          Marketplace control room
        </Link>
        <Link className="underline" href="/admin/pricing">
          Studio self-print pricing
        </Link>
        <Link className="underline" href="/admin/marketplace/pricing">
          New profile
        </Link>
      </nav>
      <p className="section-label mb-3">GBP / Commercial administration</p>
      <h1 className="font-serif text-4xl">Marketplace pricing studio</h1>
      <p className="mt-4 max-w-3xl text-sm text-text-muted">
        Private costs, author commissions, and reproducible basket economics.
        Profile activation is not marketplace release approval; all sales gates
        remain separate.
      </p>
      <section className="my-8" aria-label="Financial action confirmation">
        <AdminStepUpPanel />
      </section>
      <section className="my-8" aria-label="Pricing profiles">
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {profiles.map((p) => (
            <Link
              key={p.id}
              className="card min-w-0 p-4 no-underline"
              href={`?profile=${p.id}&page=${page}`}
              aria-current={profile?.id === p.id ? "page" : undefined}
            >
              <p className="break-words font-semibold">{p.name}</p>
              <p className="mt-2 text-xs text-text-muted">
                Revision {p.revision} · {scopedSummary(p.id)}
              </p>
            </Link>
          ))}
        </div>
        {!count && (
          <p className="rounded-lg border border-border p-4 text-sm">
            No marketplace pricing has been configured. No commercial defaults
            are active.
          </p>
        )}
        <nav aria-label="Profile pages" className="mt-3 flex gap-4 text-sm">
          {page > 1 && (
            <Link className="underline" href={`?page=${page - 1}`}>
              Previous profiles
            </Link>
          )}
          {count > page * 20 && (
            <Link className="underline" href={`?page=${page + 1}`}>
              More profiles
            </Link>
          )}
        </nav>
      </section>
      <MarketplacePricingWorkbench
        key={`${profile?.id ?? "new"}:${profile?.revision ?? 0}:${history}:${
          selectedScoped.map((state) =>
            `${state.format}${state.generation}${state.action}`
          ).join("")
        }`}
        evaluatedAt={new Date().toISOString()}
        profile={profile
          ? {
            id: profile.id,
            revision: profile.revision,
            name: profile.name,
            draft: profile.draft,
          }
          : null}
        scopedStates={selectedScoped}
        scopedAvailable={scoped.available}
        versions={profile?.versions.map((v) => ({
          id: v.id,
          number: v.number,
          name: v.name,
          kind: v.kind,
          configuration: v.configuration,
          code: v.code,
          startsAt: v.startsAt?.toISOString() ?? null,
          endsAt: v.endsAt?.toISOString() ?? null,
        })) ?? []}
        scenarios={profile?.scenarios.map((s) => ({
          id: s.id,
          name: s.name,
          input: s.input,
          configuration: s.configuration,
        })) ?? []}
      />
      {profile && (
        <section className="mt-12 border-t border-border pt-8">
          <h2 className="mb-4 font-serif text-2xl">
            Scoped pricing decisions
          </h2>
          <p className="mb-4 max-w-3xl text-sm text-text-muted">
            The ten most recent per-format activation and withdrawal records for
            this profile. These generations, not the whole-profile activation,
            price the catalog and buyer quotes.
          </p>
          {scopedEvents.length
            ? (
              <ul className="space-y-3">
                {scopedEvents.map((event) => (
                  <li
                    key={event.id}
                    className="rounded border border-border p-4 text-sm"
                  >
                    <p>
                      {event.format} · generation {event.generation} ·{" "}
                      {event.action} · {event.createdAt}
                    </p>
                    <p className="mt-2 whitespace-pre-wrap break-words">
                      {event.reason}
                    </p>
                    <p className="mt-1 break-all text-xs text-text-muted">
                      Administrator {event.actorId} · Version {event.versionId}
                    </p>
                    {event.hardLimitOverrideReason && (
                      <p className="mt-3 whitespace-pre-wrap break-words">
                        Recorded activation exception:{" "}
                        {event.hardLimitOverrideReason}
                      </p>
                    )}
                    {event.activationEvidence && (
                      <details className="mt-3">
                        <summary className="cursor-pointer">
                          Exact scoped activation evidence
                        </summary>
                        <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(event.activationEvidence, null, 2)}</pre>
                      </details>
                    )}
                  </li>
                ))}
              </ul>
            )
            : (
              <p className="rounded-lg border border-border p-4 text-sm">
                No scoped activation or withdrawal has been recorded for this
                profile.
              </p>
            )}
        </section>
      )}
      {profile && (
        <section className="mt-12 border-t border-border pt-8">
          <h2 className="mb-4 font-serif text-2xl">
            Retained draft and publication history
          </h2>
          <ul className="space-y-3">
            {profile.events.map((event) => (
              <li
                key={event.id}
                className="rounded border border-border p-4 text-sm"
              >
                <p>
                  Revision {event.revision} · {event.action} ·{" "}
                  {event.createdAt.toISOString()}
                </p>
                <p className="mt-2 whitespace-pre-wrap break-words">
                  {event.reason}
                </p>
                <p className="mt-1 break-all text-xs text-text-muted">
                  Administrator {event.actorId}
                  {event.versionId ? ` · Version ${event.versionId}` : ""}
                </p>
                {event.hardLimitOverrideReason && (
                  <p className="mt-3 whitespace-pre-wrap break-words">
                    Recorded activation exception:{" "}
                    {event.hardLimitOverrideReason}
                  </p>
                )}
                {event.activationEvidence && (
                  <details className="mt-3">
                    <summary className="cursor-pointer">
                      Exact activation scenario evidence
                    </summary>
                    <pre className="mt-3 max-h-96 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(event.activationEvidence, null, 2)}</pre>
                  </details>
                )}
              </li>
            ))}
          </ul>
          <nav
            className="mt-4 flex gap-4 text-sm"
            aria-label="Version, scenario, and audit history"
          >
            {history > 1 && (
              <Link
                className="underline"
                href={`?profile=${profile.id}&history=${
                  history - 1
                }&page=${page}`}
              >
                Newer history
              </Link>
            )}
            {Math.max(
                  profile._count.versions,
                  profile._count.events,
                  profile._count.scenarios,
                ) > history * 10 && (
              <Link
                className="underline"
                href={`?profile=${profile.id}&history=${
                  history + 1
                }&page=${page}`}
              >
                Older history
              </Link>
            )}
          </nav>
        </section>
      )}
    </div>
  );
}
