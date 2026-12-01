import Link from "next/link";
import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { marketplaceCheckoutFormatAvailability } from "@/lib/marketplace/checkout-status";
import MarketplaceCheckout from "@/components/marketplace/MarketplaceCheckout";

export const dynamic = "force-dynamic";
export default async function CheckoutPage() {
  const session = await auth();
  if (!session?.user?.id) redirect("/login?callbackUrl=%2Fcheckout");
  const availability = await marketplaceCheckoutFormatAvailability();
  const enabled = availability.DIGITAL || availability.PHYSICAL;
  return (
    <div className="page-container py-10 sm:py-16">
      <header className="mb-10 border-b border-border pb-8">
        <Link href="/basket" className="text-sm underline">
          ← Back to your basket
        </Link>
        <p className="section-label mb-4 mt-8">
          UK marketplace · exact editions · GBP
        </p>
        <h1 className="font-serif text-4xl sm:text-5xl">
          Make room for a little read.
        </h1>
        <p className="mt-5 max-w-xl text-sm leading-relaxed text-text-muted">
          Review the editions, included files, delivery, and tax-inclusive total
          before creating your order. Payment comes afterward.
        </p>
      </header>
      <MarketplaceCheckout
        key={session.user.id}
        buyerId={session.user.id}
        enabled={enabled}
        availability={availability}
      />
    </div>
  );
}
