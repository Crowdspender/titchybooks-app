import { after, NextResponse } from "next/server";
import { claimAiBookJob } from "@/lib/ai/ai-book-job";
import { processAiBookJob } from "@/lib/ai/pipeline";
import { drainBudgetMs, isCronAuthorized, runDrain } from "@/lib/queue-drain";
import { recordDrainRun } from "@/lib/queue-health";
import { continueQueue, wakeQueue } from "@/lib/queue-trigger";

// Serverless drain for the AI book queue. Job submission and each drain wake
// the next invocation directly; .github/workflows/drain.yml remains a backup.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function drain(req: Request) {
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // The pipeline receives the drain deadline so it can yield from the render
  // wait before the function is frozen, instead of stranding the job until
  // its lease expires.
  const summary = await runDrain(
    claimAiBookJob,
    (job, deadlineMs) => processAiBookJob(job, { deadlineMs }),
    drainBudgetMs(),
  );
  // Persist the run as the scheduler heartbeat; never blocks the response.
  await recordDrainRun("ai", summary);
  // Keep advancing retries, yielded stages, and expired leases without relying
  // on GitHub's throttled cron. An empty queue stops the continuation chain.
  after(() => continueQueue("ai"));
  if (summary.claimed > 0) wakeQueue("render");
  return NextResponse.json({ queue: "ai", ...summary });
}

export async function POST(req: Request) {
  return drain(req);
}

export async function GET(req: Request) {
  return drain(req);
}
