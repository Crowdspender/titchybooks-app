import { NextResponse } from "next/server";
import { Prisma } from '@prisma/client';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { customerOrderView, withFulfillmentReview } from "@/lib/marketplace/order-readers";

export const dynamic = "force-dynamic";


export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const reader = await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } });
  if (!reader) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const { id } = await params;

  const order = await prisma.$transaction(tx => tx.order.findUnique({
    where: { id },
    include: {
      submission: { select: { id: true, title: true, status: true } },
      ...fulfillmentOrderInclude,
      vaultEntries: {
        select: { id: true, title: true, authorName: true, status: true, storedAt: true },
      },
    },
  }).then(async row => row ? (await withFulfillmentReview(tx, [row]))[0] : null), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  if (order.userId !== session.user.id) {
    const current = reader.role === "ADMIN"
      ? await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } }) : null;
    if (current?.role !== "ADMIN") return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  return NextResponse.json({ order: customerOrderView(order) },
    { headers: { "Cache-Control": "private, no-store" } });
}
