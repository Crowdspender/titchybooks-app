import PricingConfigForm from "@/components/admin/PricingConfigForm";
import { auth } from "@/auth";
import { redirect } from "next/navigation";
import Link from "next/link";
import { prisma } from "@/lib/prisma";

export default async function AdminPricingPage() {
    const session = await auth();
    if (!session?.user?.id) redirect("/dashboard");
    const currentUser = await prisma.user.findUnique({
        where: { id: session.user.id },
        select: { role: true },
    });
    if (currentUser?.role !== "ADMIN") redirect("/dashboard");

    return (
        <>
            <div
                className="page-container pt-6 flex flex-wrap gap-1 text-sm"
                style={{ borderBottom: "1px solid var(--color-border)" }}
            >
                <Link
                    href="/admin"
                    className="px-4 py-2.5 font-medium no-underline hover:text-stone-900 transition-colors"
                    style={{ color: "var(--color-text-muted)" }}
                >
                    Submissions
                </Link>
                <Link
                    href="/admin/orders"
                    className="px-4 py-2.5 font-medium no-underline hover:text-stone-900 transition-colors"
                    style={{ color: "var(--color-text-muted)" }}
                >
                    Orders
                </Link>
                <span
                    className="px-4 py-2.5 font-medium"
                    style={{
                        color: "var(--color-primary)",
                        borderBottom: "2px solid var(--color-primary)",
                    }}
                >
                    Pricing
                </span>
                <Link
                    href="/admin/queue"
                    className="px-4 py-2.5 font-medium no-underline hover:text-stone-900 transition-colors"
                    style={{ color: "var(--color-text-muted)" }}
                >
                    Queue
                </Link>
            </div>
            <aside className="page-container pt-6 text-sm">
                <p>
                    Studio self-print pricing — separate from marketplace sales
                    and author commissions.
                </p>
                <Link
                    className="mt-2 inline-block underline"
                    href="/admin/marketplace/pricing"
                >
                    Open GBP marketplace pricing and simulator
                </Link>
            </aside>
            <PricingConfigForm />
        </>
    );
}
