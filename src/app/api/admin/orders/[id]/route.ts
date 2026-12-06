import { NextResponse } from "next/server";
import { Prisma } from '@prisma/client';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { ORDER_STATUS_TRANSITIONS } from "@/lib/pricing/constants";
import { applyOrderLifecycle } from "@/lib/orders/lifecycle";
import { PaymentReviewRequired } from "@/lib/orders/payment-attempts";
import { closeCheckoutSessionForManualSettlement } from "@/lib/orders/payment-reconciliation";
import { recordPaymentAlert } from "@/lib/orders/payment-alerts";
import { adminUpdateOrderSchema } from "@/lib/pricing/schema";
import { legacyPrintOrder, OrderOriginMismatch } from "@/lib/orders/origin";
import { adminOrderView, withFulfillmentReview } from "@/lib/marketplace/order-readers";
import { correlationIdFromRequest } from "@/lib/marketplace/diagnostics";
import {
  consumePrivilegedMutationLimit,
  elevatedRefusalResponse,
  requireElevatedCapability,
  reassertElevatedAuthorization,
} from "@/lib/marketplace/step-up-guard";

export const dynamic = "force-dynamic";

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id || (await prisma.user.findUnique({
    where: { id: session.user.id }, select: { role: true },
  }))?.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;
  const order = await prisma.$transaction(tx => tx.order.findUnique({
    where: { id },
    include: {
      submission: { select: { id: true, title: true, status: true } },
      user: { select: { id: true, email: true, name: true } },
      ...fulfillmentOrderInclude,
    },
  }).then(async row => row ? (await withFulfillmentReview(tx, [row]))[0] : null), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if ((await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } }))?.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return NextResponse.json({ order: adminOrderView(order) },
    { headers: { "Cache-Control": "private, no-store" } });
}

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id || (await prisma.user.findUnique({
    where: { id: session.user.id }, select: { role: true },
  }))?.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { id } = await params;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const parsed = adminUpdateOrderSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0].message },
      { status: 400 }
    );
  }

  try {
    // Every PATCH on this route is gated, including manual settlement and
    // nonfinancial edits. An edit that is not financial today becomes financial
    // the moment it can change an order's settled state, so a per-branch gate
    // would leave that path open. GET above stays readable without elevation.
    await consumePrivilegedMutationLimit(request, session.user.id);
    const authorization = await requireElevatedCapability({
      actorId: session.user.id,
      surface: "orders/[id]",
      action: null,
      correlationId: correlationIdFromRequest(request),
    });

    const target = await prisma.order.findUnique({ where: { id }, select: { origin: true } });
    if (!target) return NextResponse.json({ error: "Not found" }, { status: 404 });
    if (target.origin === "MARKETPLACE") {
      const error = new OrderOriginMismatch();
      return NextResponse.json({ error: error.message, code: error.code }, { status: 409 });
    }

    // A manual settlement must not leave a still-payable Checkout session behind:
    // close an open unpaid one first, or require reconciliation if payment started.
    // This provider-side closure happens outside a database transaction and its
    // outcome is retained, so an elevation that lapses afterwards withholds the
    // local settlement without erasing the closure or blindly repeating it.
    if (parsed.data.status === "PAID") {
      await closeCheckoutSessionForManualSettlement(id);
    }
    const result = await prisma.$transaction(async tx => {
      await reassertElevatedAuthorization(tx, authorization, "orders/[id]", null);
      return applyOrderLifecycle(tx, id, {
        source: "admin", operatorId: session.user.id, update: parsed.data,
      });
    });
    if (!result.ok) {
      if (result.reason === "not-found") return NextResponse.json({ error: "Not found" }, { status: 404 });
      if (result.reason === "conflict") {
        return NextResponse.json({ error: "Order changed. Reload it before saving your edits." }, { status: 409 });
      }
      if (result.reason === "payment-review") {
        return NextResponse.json({ error: "Payment is on hold. Reconcile and explicitly review its current history before fulfillment.", code: "PAYMENT_REVIEW_REQUIRED" }, { status: 409 });
      }
      return NextResponse.json({
        error: `Cannot transition from ${result.status} to ${parsed.data.status}`,
        allowed: result.status ? ORDER_STATUS_TRANSITIONS[result.status] : [],
      }, { status: 400 });
    }
    return NextResponse.json({ order: legacyPrintOrder(result.order) },
      { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    // An authorization refusal is not an unconfirmed mutation and must not be
    // reported as one.
    const refusal = elevatedRefusalResponse(error);
    if (refusal) return refusal;
    if (error instanceof PaymentReviewRequired) {
      return NextResponse.json({ error: error.message, code: "PAYMENT_REVIEW_REQUIRED" }, { status: 409 });
    }
    console.error("Order update transaction failed", error);
    // Vault failures roll back. A connection loss during commit can be
    // ambiguous: require a fresh read instead of claiming settlement succeeded.
    if (parsed.data.status === "PAID") {
      await recordPaymentAlert({
        kind: "vault-entry-failed", orderId: id,
        message: "Manual settlement could not be confirmed. Reload the order and review before retrying.",
        context: { operatorId: session.user.id, outcome: "unconfirmed" },
      });
    }
    return NextResponse.json({ error: "Update could not be confirmed. Reload the order and review before retrying." }, { status: 503 });
  }
}
