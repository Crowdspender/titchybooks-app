import { after } from "next/server";
import { AiBookJobStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { DRAIN_COMPLETION_RESERVE_MS } from "@/lib/queue-drain";
import { marketplaceDiagnostic } from "@/lib/marketplace/diagnostics";

export type WakeableQueue = "ai" | "render";

const CONTINUATION_DELAY_MS = 15_000;
const DISPATCH_ACK_MS = 5_000;
const INVOCATION_SAFETY_MS = 2_000;

/**
 * A missed wake is not proof the queue cannot drain: the scheduled workflow is
 * the backup path. The recovery text says so, so a responder does not treat a
 * stale heartbeat as an outage of the queue itself.
 */
const WAKE_RECOVERY =
  "Read /api/queue/health reasons. The application-triggered wake is primary and .github/workflows/drain.yml is the backup; a failed wake is not proof the queue cannot drain.";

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

/** Absolute deadline shared by heartbeat, continuation, and dispatch within a drain invocation. */
export function drainDispatchDeadline(maxDurationMs: number, startedAt = Date.now()): number {
  return startedAt + maxDurationMs - INVOCATION_SAFETY_MS;
}

/**
 * Start a drain without delaying the accepted response. The origin comes only
 * from trusted configuration: never forward CRON_SECRET to a caller-supplied Host.
 * The callback awaits only a bounded acknowledgement, never the child drain.
 */
export function wakeQueue(
  queue: WakeableQueue,
  delayMs = 0,
  deadlineMs?: number,
): void {
  after(async () => {
    const now = Date.now();
    const dispatchDeadline = deadlineMs ?? now + delayMs + DISPATCH_ACK_MS;
    const latestStart = dispatchDeadline - DISPATCH_ACK_MS;
    if (now + delayMs > latestStart) {
      marketplaceDiagnostic({
        event: "queue-wake-skipped",
        severity: "error",
        responder: "platform-oncall",
        recovery: WAKE_RECOVERY,
        context: { queue, reason: "insufficient-dispatch-budget" },
      });
      return;
    }
    if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    await requestQueueDrain(queue, dispatchDeadline);
  });
}

async function requestQueueDrain(queue: WakeableQueue, deadlineMs: number): Promise<void> {
  const origin = queueOrigin();
  const secret = process.env.CRON_SECRET;
  if (!origin || !secret) {
    marketplaceDiagnostic({
      event: "queue-wake-skipped",
      severity: "error",
      responder: "platform-oncall",
      recovery: `Set ${!origin ? "NEXTAUTH_URL to an https origin" : "CRON_SECRET"} in the deployment environment. Without it the application cannot wake a drain and only the scheduled workflow remains.`,
      context: { queue, reason: !origin ? "invalid-app-url" : "missing-cron-secret" },
    });
    return;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1, deadlineMs - Date.now()));
  try {
    const response = await fetch(`${origin}/api/${queue}/drain`, {
      method: "POST",
      headers: { authorization: `Bearer ${secret}` },
      cache: "no-store",
      // Response headers acknowledge dispatch; the child owns the drain budget.
      signal: controller.signal,
    });
    if (!response.ok) {
      marketplaceDiagnostic({
        event: "queue-wake-failed",
        severity: "error",
        responder: "platform-oncall",
        recovery: WAKE_RECOVERY,
        context: { queue, status: response.status },
      });
    }
    await response.body?.cancel();
  } catch (error) {
    // The free-text message is deliberately not emitted: it can embed the
    // request URL and an unbounded provider string.
    marketplaceDiagnostic({
      event: "queue-wake-failed",
      severity: "error",
      responder: "platform-oncall",
      recovery: WAKE_RECOVERY,
      context: { queue, failure: error },
    });
  } finally {
    clearTimeout(timeout);
  }
}

/** Continue while runnable or delayed work remains; active leases already own their drain. */
export async function continueQueue(
  queue: WakeableQueue,
  deadlineMs = Date.now() + DRAIN_COMPLETION_RESERVE_MS,
): Promise<void> {
  const pendingWhere = {
    OR: [
      { status: AiBookJobStatus.QUEUED },
      { status: AiBookJobStatus.PROCESSING, leaseExpiresAt: { lte: new Date() } },
    ],
  };
  const pending = queue === "ai"
    ? await prisma.aiBookJob.count({ where: pendingWhere })
    : await prisma.renderJob.count({ where: pendingWhere });
  if (pending > 0) wakeQueue(queue, CONTINUATION_DELAY_MS, deadlineMs);
}
