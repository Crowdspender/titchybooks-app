import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { isCronAuthorized } from "@/lib/queue-drain";
import { collectQueueHealth } from "@/lib/queue-health";
import { assessDependencies, configurationCheck, type DependencyCheck } from "@/lib/dependency-health";
import { productionCredentialConfigured, stripeMarketplaceConfigurationBlockers } from "@/lib/marketplace/readiness";
import { summarizeCommerceNotifications } from "@/lib/marketplace/notifications";
import { evaluateMarketplaceAlerts } from "@/lib/marketplace/alert-observations";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Dependency reachability for operators and external monitors.
 *
 * The public /api/health probe stays a minimal liveness signal: it discloses
 * nothing about configuration or queue state, so it must stay public. This
 * route is the opposite: it reports operational detail, so it is guarded by
 * CRON_SECRET exactly like /api/queue/health and fails closed when the secret
 * is absent rather than exposing operational data or claiming health.
 *
 * It is NOT a trust input and NOT launch evidence. It reads no readiness
 * evidence, verifies no signature and cannot grant authority. A green response
 * means "this instance can reach what it needs", never "the marketplace is
 * approved to sell".
 *
 * It is intentionally not wired into .github/workflows/drain.yml: adding a
 * failing condition to a production operational workflow is an operator
 * decision, not an engineering default. See the launch-readiness report.
 */
export async function GET(req: Request) {
  if (!process.env.CRON_SECRET) {
    return NextResponse.json(
      { error: "Dependency health checks are not configured" },
      { status: 503 },
    );
  }
  if (!isCronAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const startedAt = Date.now();
  const unavailable: Array<{ name: string; reason: string }> = [];

  // Each dependency is probed independently so one failure cannot mask or
  // fabricate another. Nothing here throws: a probe that crashes is worse than
  // a probe that reports a fault.
  let database: DependencyCheck;
  try {
    await prisma.$queryRaw`SELECT 1`;
    database = { name: "database", status: "up", detail: "Primary database is reachable." };
  } catch {
    // Never log the error itself: connection strings and driver internals must
    // not reach logs or the response body.
    console.error(JSON.stringify({ event: "dependency-health-failed", check: "database" }));
    database = { name: "database", status: "down", detail: "Primary database is unreachable." };
  }

  let queues: DependencyCheck;
  try {
    const report = await collectQueueHealth();
    const unhealthy = report.queues.filter((queue) => !queue.healthy);
    if (report.healthy) {
      queues = { name: "queues", status: "up", detail: "Every queue drain is fresh with no overdue backlog." };
    } else {
      const reasons = [...new Set(unhealthy.flatMap((queue) => queue.reasons))].sort();
      queues = {
        name: "queues",
        status: "degraded",
        detail: `Unhealthy queues: ${unhealthy.map((queue) => queue.queue).join(", ")}. Reasons: ${reasons.join(", ")}.`,
      };
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    queues = { name: "queues", status: "unavailable", detail: "Queue health could not be read." };
    unavailable.push({ name: "queues", reason: `Observation failed (${name}).` });
  }

  const conditions: DependencyCheck[] = [];
  try {
    const alerts = await evaluateMarketplaceAlerts();
    const firing = alerts.filter((alert) => alert.status === "firing");
    const unconfigured = alerts.filter((alert) => alert.status === "unconfigured");
    const unobservable = alerts.filter((alert) => alert.status === "unavailable");
    conditions.push({
      name: "commerce-alerts",
      status: firing.length ? "degraded" : "up",
      detail: firing.length
        ? `Firing: ${firing.map((alert) => alert.id).join(", ")}.`
        : "No approved alert condition is firing.",
    });
    if (unconfigured.length) {
      conditions.push({
        name: "commerce-alert-thresholds",
        status: "unconfigured",
        detail: `No approved threshold for: ${unconfigured.map((alert) => alert.id).join(", ")}.`,
      });
    }
    for (const alert of unobservable) {
      unavailable.push({ name: `alert:${alert.id}`, reason: alert.unavailableReason ?? "Not observable." });
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    conditions.push({ name: "commerce-alerts", status: "unavailable", detail: "Alert evaluation failed." });
    unavailable.push({ name: "commerce-alerts", reason: `Evaluation failed (${name}).` });
  }

  try {
    const outbox = await summarizeCommerceNotifications();
    conditions.push({
      name: "commerce-notification-outbox",
      status: outbox.counts.DEAD_LETTER > 0 ? "degraded" : "up",
      detail:
        `QUEUED ${outbox.counts.QUEUED}, SENT ${outbox.counts.SENT}, ` +
        `AWAITING_APPROVAL ${outbox.counts.AWAITING_APPROVAL}, DEAD_LETTER ${outbox.counts.DEAD_LETTER}.`,
    });
    if (outbox.counts.AWAITING_APPROVAL > 0) {
      conditions.push({
        name: "commerce-notification-copy",
        status: "unconfigured",
        detail: "Intents are parked because no approved customer-facing copy exists for their kind.",
      });
    }
  } catch (error) {
    const name = error instanceof Error ? error.name : "UnknownError";
    conditions.push({ name: "commerce-notification-outbox", status: "unavailable", detail: "Outbox could not be read." });
    unavailable.push({ name: "commerce-notification-outbox", reason: `Observation failed (${name}).` });
  }

  // Shape-only configuration. These checks prove a variable is present and
  // well-formed; they are explicitly not provider verification and never
  // disclose a value. `stripeMarketplaceConfigurationBlockers` returns blocker
  // names only.
  // Mirrors queueOrigin() in src/lib/queue-trigger.ts, which is not imported
  // here so this probe keeps no dependency on the wake path. An origin that is
  // not https, or http on localhost/127.0.0.1, makes the application-triggered
  // wake refuse to fire and leaves .github/workflows/drain.yml as the only drain
  // path. That is fail-safe but silent, so it is reported. Keep in step with
  // that helper.
  const wakeOrigin = (() => {
    const raw = process.env.NEXTAUTH_URL?.trim();
    if (!raw) {
      return {
        status: "unconfigured" as const,
        detail: "NEXTAUTH_URL is unset, so the application-triggered wake is disabled and only the scheduled workflow drains.",
      };
    }
    try {
      const url = new URL(raw);
      const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
      return url.protocol === "https:" || (local && url.protocol === "http:")
        ? { status: "up" as const, detail: "The application-triggered queue wake has a usable origin." }
        : {
            status: "degraded" as const,
            detail: "NEXTAUTH_URL is not an https origin (or http on localhost), so the application-triggered wake is refused and only the scheduled workflow drains.",
          };
    } catch {
      return {
        status: "degraded" as const,
        detail: "NEXTAUTH_URL is not a parseable URL, so the application-triggered wake is refused.",
      };
    }
  })();

  const stripeBlockers = stripeMarketplaceConfigurationBlockers(process.env);
  const configuration: DependencyCheck[] = [
    { name: "queue-wake-configuration", status: wakeOrigin.status, detail: wakeOrigin.detail },
    configurationCheck(
      "storage-configuration",
      process.env,
      ["AWS_REGION", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "S3_BUCKET_NAME"],
      "Object storage is not configured on this instance.",
    ),
    configurationCheck(
      "mail-configuration",
      process.env,
      ["RESEND_API_KEY", "EMAIL_FROM"],
      "Outbound mail is not configured on this instance.",
    ),
    {
      name: "marketplace-payment-configuration",
      status: stripeBlockers.length ? "unconfigured" : "up",
      detail: stripeBlockers.length
        ? `Not usable for marketplace issuance: ${stripeBlockers.join(", ")}.`
        : "Account, mode, key and webhook secret are present and mutually consistent.",
    },
    {
      name: "marketplace-production-credential",
      status: productionCredentialConfigured(process.env) ? "up" : "unconfigured",
      detail: "Shape check only; it does not authorize physical production.",
    },
  ];

  const report = assessDependencies({
    checkedAt: new Date(startedAt).toISOString(),
    database,
    queues,
    configuration,
    conditions,
    unavailable,
  });

  return NextResponse.json(
    { ...report, durationMs: Date.now() - startedAt },
    { status: report.ready ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}
