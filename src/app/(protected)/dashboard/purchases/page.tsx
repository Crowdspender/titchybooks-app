import { auth } from "@/auth";
import { redirect } from "next/navigation";
import { listPurchasedEditions } from "@/lib/marketplace/purchases";
import PurchasesShelf from "@/components/marketplace/PurchasesShelf";

export const dynamic = "force-dynamic";
export default async function PurchasesPage(
  { searchParams }: { searchParams: Promise<{ page?: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/login?callbackUrl=%2Fdashboard%2Fpurchases");
  }
  const raw = (await searchParams).page;
  const parsed = raw && /^\d{1,5}$/.test(raw) ? Number(raw) : 1;
  const page = parsed >= 1 && parsed <= 10000 ? parsed : 1;
  let purchases: Awaited<ReturnType<typeof listPurchasedEditions>> | null =
    null;
  try {
    purchases = await listPurchasedEditions(session.user.id, page);
  } catch {
    console.error(JSON.stringify({ event: "purchases-list-unavailable" }));
  }
  return purchases
    ? <PurchasesShelf {...purchases} />
    : <PurchasesShelf items={[]} page={page} hasNext={false} unavailable />;
}
