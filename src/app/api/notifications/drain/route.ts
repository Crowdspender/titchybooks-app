import { NextResponse } from "next/server";
import { isCronAuthorized } from "@/lib/queue-drain";
import { sendCommerceNotification } from "@/lib/email";
import { newCorrelationId, runWithCorrelation } from "@/lib/marketplace/diagnostics";
import { dispatchCommerceNotifications } from "@/lib/marketplace/notifications";
import { PRIVATE_RESPONSE_HEADERS } from "@/lib/constants";

// Delivery drain for the durable commerce notification outbox. Intents are
// committed with the money, so this route only moves them: it never settles,
// refunds, releases a hold or touches paid state.
//
// There is no application-triggered wake here, and that is deliberate. The
// ai/render queues need a wake because a user is waiting on a job; a commerce
// notice is durable and retryable, so the scheduled workflow in
// .github/workflows/drain.yml is the delivery path and a missed tick costs
// latency, never an intent.
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function drain(req: Request) {
  // Unauthenticated work trigger that spends provider quota, so it refuses to
  // run open: CRON_SECRET must be configured and presented as a Bearer token.
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401, headers: PRIVATE_RESPONSE_HEADERS });
  }
  const correlationId = newCorrelationId();
  return runWithCorrelation(correlationId, async () => {
    // A transport failure is classified and retained per intent, so it never
    // rejects here. A database failure does reject, which surfaces as a non-200
    // and fails the workflow step rather than reporting a silent empty drain.
    const summary = await dispatchCommerceNotifications({ transport: { send: sendCommerceNotification } });
    return NextResponse.json({ queue: "commerce-notifications", ...summary }, { headers: PRIVATE_RESPONSE_HEADERS });
  });
}

export async function POST(req: Request) {
  return drain(req);
}

export async function GET(req: Request) {
  return drain(req);
}
