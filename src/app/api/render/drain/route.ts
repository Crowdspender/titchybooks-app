import { after, NextResponse } from "next/server";
import { claimRenderJob, processRenderJob } from "@/lib/pdf/render-job";
import { drainBudgetMs, isCronAuthorized, runDrain } from "@/lib/queue-drain";
import { recordDrainRun } from "@/lib/queue-health";
import { continueQueue, drainDispatchDeadline } from "@/lib/queue-trigger";
import { PRIVATE_RESPONSE_HEADERS } from "@/lib/constants";

// Serverless drain for the render queue. Job enqueues and each drain wake the
// next invocation directly; .github/workflows/drain.yml remains a backup.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function drain(req: Request) {
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: PRIVATE_RESPONSE_HEADERS });
  }
  const startedAt = Date.now();
  const dispatchDeadline = drainDispatchDeadline(maxDuration * 1_000, startedAt);
  // Wrapper drops the drain deadline: the render processor has no budget-yield
  // path (renders are short), and its optional second parameter is a test hook.
  const summary = await runDrain(claimRenderJob, (job) => processRenderJob(job), drainBudgetMs(maxDuration * 1_000));
  // Persist the run as the scheduler heartbeat; never blocks the response.
  await recordDrainRun("render", summary);
  after(() => continueQueue("render", dispatchDeadline));
  return NextResponse.json({ queue: "render", ...summary }, { headers: PRIVATE_RESPONSE_HEADERS });
}

export async function POST(req: Request) {
  return drain(req);
}

export async function GET(req: Request) {
  return drain(req);
}
