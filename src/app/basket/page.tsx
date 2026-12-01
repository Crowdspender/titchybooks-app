import Link from "next/link";
import MarketplaceBasket from "@/components/marketplace/MarketplaceBasket";

export default function BasketPage() {
  return (
    <div className="page-container py-10 sm:py-16">
      <header className="mb-10 border-b border-border pb-8">
        <Link href="/shop" className="text-sm text-primary-hover underline">
          ← Back to the bookshop
        </Link>
        <p className="section-label mb-4 mt-8">Printed books & personal PDFs</p>
        <h1 className="font-serif text-4xl sm:text-5xl">
          Your little collection.
        </h1>
        <p className="mt-5 max-w-xl text-sm leading-relaxed text-text-muted">
          Keep a few independent voices together. Your basket stays on this
          browser; it is not an order or a reservation.
        </p>
      </header>
      <MarketplaceBasket />
    </div>
  );
}
