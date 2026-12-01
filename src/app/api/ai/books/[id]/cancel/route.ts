import { NextResponse } from "next/server";
import { auth } from "@/auth";
import { cancelAiBookJob } from "@/lib/ai/ai-book-job";

export const dynamic = "force-dynamic";

/**
 * POST /api/ai/books/:id/cancel - stop an active AI book job.
 *
 * Owner-scoped like the status route (administrators may cancel any job). The
 * job becomes terminal, which releases the per-user active-job cap; a worker
 * holding the lease aborts at its next fence instead of finishing the book.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const outcome = await cancelAiBookJob(id, {
    userId: session.user.id,
    isAdmin: session.user.role === "ADMIN",
  });

  switch (outcome) {
    case "not-found":
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    case "forbidden":
      return NextResponse.json({ error: "Forbidden" }, { status: 403 });
    case "not-active":
      return NextResponse.json(
        { error: "This job is no longer active." },
        { status: 409 },
      );
    default:
      return NextResponse.json({ id, cancelled: true, status: "FAILED" });
  }
}