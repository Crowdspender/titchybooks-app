import { NextRequest, NextResponse } from "next/server";
import { Prisma } from '@prisma/client';
import { fulfillmentOrderInclude } from '@/lib/marketplace/fulfillment-status';
import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { adminListOrdersQuerySchema } from "@/lib/pricing/schema";
import { adminOrderView, withFulfillmentReview } from "@/lib/marketplace/order-readers";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.id || (await prisma.user.findUnique({
    where: { id: session.user.id }, select: { role: true },
  }))?.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const params = Object.fromEntries(new URL(request.url).searchParams);
  const parsed = adminListOrdersQuerySchema.safeParse(params);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0].message },
      { status: 400 }
    );
  }

  const { status, limit, offset } = parsed.data;
  const where = status ? { status } : {};

  const [orders, total] = await prisma.$transaction(tx => Promise.all([
    tx.order.findMany({
      where,
      orderBy: { createdAt: "desc" },
      take: limit,
      skip: offset,
      include: {
        submission: { select: { id: true, title: true, status: true } },
        user: { select: { id: true, email: true, name: true } },
        ...fulfillmentOrderInclude,
      },
    }).then(rows => withFulfillmentReview(tx, rows)),
    tx.order.count({ where }),
  ]), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

  if ((await prisma.user.findUnique({ where: { id: session.user.id }, select: { role: true } }))?.role !== "ADMIN") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return NextResponse.json({ orders: orders.map(adminOrderView), total, limit, offset },
    { headers: { "Cache-Control": "private, no-store" } });
}
