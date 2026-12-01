import AdminDashboard from "@/components/admin/AdminDashboard";
import { auth } from "@/auth";
import { redirect } from "next/navigation";
import Link from "next/link";

export default async function AdminPage() {
  const session = await auth();
  if (!session?.user || session.user.role !== "ADMIN") {
    redirect("/dashboard");
  }

  return (
    <>
      <nav
        className="page-container flex flex-wrap gap-3 pt-6"
        aria-label="Marketplace administration"
      >
        <Link className="btn btn-outline btn-sm" href="/admin/marketplace">
          Marketplace control room
        </Link>
        <Link
          className="btn btn-outline btn-sm"
          href="/admin/marketplace/finance"
        >
          GBP finance desk
        </Link>
        <Link
          className="btn btn-outline btn-sm"
          href="/admin/marketplace/production"
        >
          Fulfillment desk
        </Link>
      </nav>
      <AdminDashboard />
    </>
  );
}
