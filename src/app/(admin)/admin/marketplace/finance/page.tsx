import { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import Link from "next/link";
import { redirect } from "next/navigation";
import AdminFinanceDesk from "@/components/marketplace/AdminFinanceDesk";
import {
  adminAuthorFinance,
  adminFinanceOverview,
  adminOrderFinance,
  financePageSchema,
} from "@/lib/marketplace/finance-readers";

export const dynamic = "force-dynamic";
export default async function FinancePage(
  { searchParams }: {
    searchParams: Promise<
      { page?: string; orderId?: string; authorId?: string }
    >;
  },
) {
  const session = await auth();
  if (!session?.user?.id) redirect("/login");
  const role = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { role: true },
  });
  if (role?.role !== "ADMIN") redirect("/dashboard");
  const query = await searchParams,
    parsed = financePageSchema.safeParse(query.page ?? 1),
    page = parsed.success ? parsed.data : 1;
  let overview: Awaited<ReturnType<typeof adminFinanceOverview>> | null = null;
  let order: Awaited<ReturnType<typeof adminOrderFinance>> | null = null;
  let author: Awaited<ReturnType<typeof adminAuthorFinance>> | null = null;
  let loadError: string | null = null;
  try {
    const snapshot = await prisma.$transaction(async (tx) => ({
      overview: await adminFinanceOverview(tx, session.user.id, page),
      order: query.orderId && !query.authorId
        ? await adminOrderFinance(tx, session.user.id, query.orderId, page)
        : null,
      author: query.authorId && !query.orderId
        ? await adminAuthorFinance(tx, session.user.id, query.authorId, page)
        : null,
    }), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    overview = snapshot.overview;
    order = snapshot.order;
    author = snapshot.author;
    if (query.orderId && query.authorId) {
      loadError = "Select one order or one author at a time.";
    }
  } catch {
    console.error(JSON.stringify({ event: "admin-finance-unavailable" }));
    loadError =
      "The selected finance records could not be loaded. Check the ID and retry.";
  }
  const current = await prisma.user.findUnique({
    where: { id: session.user.id },
    select: { role: true },
  });
  if (current?.role !== "ADMIN") redirect("/dashboard");
  return overview
    ? (
      <AdminFinanceDesk
        overview={overview}
        order={order}
        author={author}
        loadError={loadError}
      />
    )
    : (
      <div className="page-container py-10" role="alert">
        <h1 className="font-serif text-3xl">Finance desk unavailable</h1>
        <p className="my-5 text-sm">
          No register or balance is confirmed. No finance action is available
          from this view.
        </p>
        <Link className="btn btn-outline" href="/admin/marketplace/finance">
          Retry finance desk
        </Link>
      </div>
    );
}
