import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import AdminProductionDesk from "@/components/marketplace/AdminProductionDesk";

export const dynamic = "force-dynamic";
export default async function ProductionPage(
  { searchParams }: {
    searchParams: Promise<Record<string, string | string[] | undefined>>;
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
  const identity = (value: string | string[] | undefined) =>
    typeof value === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(value)
      ? value
      : "";
  return (
    <AdminProductionDesk
      initialJobId={identity(query.jobId)}
      initialItemId={identity(query.itemId)}
    />
  );
}
