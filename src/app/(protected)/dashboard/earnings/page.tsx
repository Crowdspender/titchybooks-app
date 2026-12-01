import { Prisma } from "@prisma/client";
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import {
  authorEarnings,
  financePageSchema,
} from "@/lib/marketplace/finance-readers";
import AuthorEarningsLedger from "@/components/marketplace/AuthorEarningsLedger";

export const dynamic = "force-dynamic";
export default async function EarningsPage(
  { searchParams }: { searchParams: Promise<{ page?: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login?callbackUrl=%2Fdashboard%2Fearnings");
  }
  const parsed = financePageSchema.safeParse((await searchParams).page ?? 1),
    page = parsed.success ? parsed.data : 1;
  let data: Awaited<ReturnType<typeof authorEarnings>> | null = null;
  try {
    data = await prisma.$transaction(
      (tx) => authorEarnings(tx, session.user.id, page),
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    );
  } catch {
    console.error(JSON.stringify({ event: "author-earnings-unavailable" }));
  }
  return <AuthorEarningsLedger data={data} page={page} unavailable={!data} />;
}
