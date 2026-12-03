import { after } from "next/server";
import { AiBookJobStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";

export type WakeableQueue = "ai" | "render";

const CONTINUATION_DELAY_MS = 15_000;

function queueOrigin(): string | null {
  const raw = process.env.NEXTAUTH_URL;
  if (!raw) return null;
  try {
    const url = new URL(raw);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.protocol === "https:" || (local && url.protocol === "http:") ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * Start a drain without delaying the accepted response. The origin comes only
 * from trusted configuration: never forward CRON_SECRET to a caller-supplied Host.
 */
export function wakeQueue(queue: WakeableQueue, delayMs = 0): void {
  after(async () => {
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    // Dispatch only: the child invocation owns its full drain budget. Awaiting
    // it here would count the child's runtime against this function's maxDuration.
    void requestQueueDrain(queue);
  });
}

async function requestQueueDrain(queue: WakeableQueue): Promise<void> {
  const origin = queueOrigin();
  const secret = process.env.CRON_SECRET;
  if (!origin || !secret) {
    console.error(JSON.stringify({ event: "queue-wake-skipped", queue, reason: !origin ? "invalid-app-url" : "missing-cron-secret" }));
    return;
  }
  try {
    const response = await fetch(`${origin}/api/${queue}/drain`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      cache: "no-store",
      signal: AbortSignal.timeout(75_000),
    });
    if (!response.ok) {
      console.error(JSON.stringify({ event: "queue-wake-failed", queue, status: response.status }));
    }
    await response.body?.cancel();
  } catch (error) {
    console.error(JSON.stringify({
      event: "queue-wake-failed",
      queue,
      message: error instanceof Error ? error.message : String(error),
    }));
  }
}

/** Continue while runnable or delayed work remains; active leases already own their drain. */
export async function continueQueue(queue: WakeableQueue): Promise<void> {
  const pendingWhere = {
    OR: [
      { status: AiBookJobStatus.QUEUED },
      { status: AiBookJobStatus.PROCESSING, leaseExpiresAt: { lte: new Date() } },
    ],
  };
  const pending = queue === "ai"
    ? await prisma.aiBookJob.count({ where: pendingWhere })
    : await prisma.renderJob.count({ where: pendingWhere });
  if (pending > 0) wakeQueue(queue, CONTINUATION_DELAY_MS);
}
