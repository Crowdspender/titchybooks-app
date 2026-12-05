import { NextResponse } from "next/server";
import { Prisma } from '@prisma/client';
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { marketplaceOrderView, withFulfillmentReview } from '@/lib/marketplace/order-readers';
import { acceptedTermsEvidence } from '@/lib/marketplace/accepted-terms';
import { OrderOriginMismatch } from '@/lib/orders/origin';

export const dynamic = "force-dynamic";

/**
 * Retrieval of the exact terms a buyer accepted, for one sealed marketplace
 * order (M09).
 *
 * Read-only. It creates nothing, mutates nothing and touches no payment,
 * entitlement or fulfillment state. Authorization matches the order-detail
 * route: the buyer who owns the order, or an administrator.
 *
 * A legacy Studio print order has no marketplace acceptance evidence, so it
 * answers 404 rather than fabricating terms for it. The legacy path is
 * preserved unchanged.
 */
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;

  try {
    const reader = await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } });
    if (!reader) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    const order = await prisma.$transaction(tx => tx.order.findUnique({
      where: { id },
      include: { ...fulfillmentOrderInclude },
    }).then(async row => row ? (await withFulfillmentReview(tx, [row]))[0] : null),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    if (!order) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    if (order.userId !== session.user.id) {
      // Re-read the role after the order read, as the order-detail route does:
      // a session that was an administrator when it started must not still be
      // able to read another buyer's evidence once the read has completed.
      const current = reader.role === "ADMIN"
        ? await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } }) : null;
      if (current?.role !== "ADMIN") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    }
    // Acceptance evidence is identified by the quote that was accepted and sealed
    // by the item seal. A row missing either has no evidence to return, and
    // `marketplaceOrderView` does not itself assert their presence.
    if (!order.checkoutQuoteId || !order.itemsSealedAt) {
      return NextResponse.json(
        { error: "No marketplace acceptance evidence exists for this order." },
        { status: 404, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    const view = marketplaceOrderView(order);
    const evidence = acceptedTermsEvidence(view, {
      quoteId: order.checkoutQuoteId,
      sealedAt: order.itemsSealedAt,
    });
    return NextResponse.json({ terms: evidence }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof OrderOriginMismatch) {
      // A legacy order, or a marketplace row whose stored evidence no longer
      // reconciles. Both mean there is no acceptance evidence to return.
      return NextResponse.json(
        { error: "No marketplace acceptance evidence exists for this order." },
        { status: 404, headers: { "Cache-Control": "private, no-store" } },
      );
    }
    // The read itself is inside this handler rather than outside it: a driver
    // failure must answer a clean 500 instead of escaping as an unhandled
    // rejection. Never surface a driver message: it can embed identifiers and
    // internals.
    console.error(JSON.stringify({ event: "accepted-terms-read-failed", orderId: id }));
    return NextResponse.json({ error: "This operation could not be completed. Please retry." }, { status: 500 });
  }
}
