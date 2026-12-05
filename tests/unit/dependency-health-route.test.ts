import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  isCronAuthorized: vi.fn(),
  collectQueueHealth: vi.fn(),
  evaluateMarketplaceAlerts: vi.fn(),
  summarizeCommerceNotifications: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: mocks.queryRaw } }));
vi.mock("@/lib/queue-drain", () => ({ isCronAuthorized: mocks.isCronAuthorized }));
vi.mock("@/lib/queue-health", () => ({ collectQueueHealth: mocks.collectQueueHealth }));
vi.mock("@/lib/marketplace/alert-observations", () => ({ evaluateMarketplaceAlerts: mocks.evaluateMarketplaceAlerts }));
vi.mock("@/lib/marketplace/notifications", () => ({ summarizeCommerceNotifications: mocks.summarizeCommerceNotifications }));

import { GET } from "@/app/api/health/dependencies/route";

const request = () => new Request("https://example.invalid/api/health/dependencies", {
  headers: { authorization: "Bearer presented" },
});

const healthyQueues = () => ({ healthy: true, checkedAt: "2026-12-04T00:00:00.000Z", staleAfterMs: 1, backlogAfterMs: 1, queues: [] });
const quietOutbox = () => ({ counts: { QUEUED: 0, SENT: 3, AWAITING_APPROVAL: 0, DEAD_LETTER: 0 }, oldestQueuedAgeMs: null, deadLetters: [] });
const quietAlerts = () => [{ id: "stale-payment-attempt", status: "ok" }];

describe("GET /api/health/dependencies", () => {
  const original = { ...process.env };

  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    mocks.isCronAuthorized.mockReturnValue(true);
    mocks.collectQueueHealth.mockResolvedValue(healthyQueues());
    mocks.evaluateMarketplaceAlerts.mockResolvedValue(quietAlerts());
    mocks.summarizeCommerceNotifications.mockResolvedValue(quietOutbox());
    process.env.CRON_SECRET = "test-cron-secret";
    process.env.AWS_SECRET_ACCESS_KEY = "super-secret-storage-key";
  });

  afterEach(() => {
    process.env = { ...original };
  });

  it("fails closed when no cron secret is configured, exposing no operational data", async () => {
    delete process.env.CRON_SECRET;

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({ error: "Dependency health checks are not configured" });
    // A probe that cannot be authorized must not have touched any dependency.
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.collectQueueHealth).not.toHaveBeenCalled();
  });

  it("rejects an unauthorized caller without reading any dependency", async () => {
    mocks.isCronAuthorized.mockReturnValue(false);

    const response = await GET(request());

    expect(response.status).toBe(401);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.collectQueueHealth).not.toHaveBeenCalled();
  });

  it("reports readiness and never discloses a configured secret value", async () => {
    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({ ready: true, status: "ok" });
    expect(body.checks.map((check: { name: string }) => check.name)).toEqual(
      expect.arrayContaining(["database", "queues", "storage-configuration"]),
    );
    expect(JSON.stringify(body)).not.toContain("super-secret-storage-key");
    expect(JSON.stringify(body)).not.toContain("test-cron-secret");
  });

  it("reports 503 and leaks no connection details when the database is unreachable", async () => {
    mocks.queryRaw.mockRejectedValueOnce(new Error("connect failed: postgresql://user:secret@host/db"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});

    const response = await GET(request());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body.ready).toBe(false);
    expect(JSON.stringify(body)).not.toContain("secret@host");
    expect(JSON.stringify(log.mock.calls[0])).not.toContain("secret@host");
    log.mockRestore();
  });

  it("surfaces an unobservable alert condition as unavailable rather than healthy", async () => {
    mocks.evaluateMarketplaceAlerts.mockResolvedValue([
      { id: "stale-backup", status: "unavailable", unavailableReason: "No authorized bucket access." },
    ]);

    const body = await (await GET(request())).json();

    expect(body.unavailable).toEqual([
      { name: "alert:stale-backup", reason: "No authorized bucket access." },
    ]);
  });

  it("keeps a parked notification intent visible without failing reachability", async () => {
    mocks.summarizeCommerceNotifications.mockResolvedValue({
      counts: { QUEUED: 0, SENT: 0, AWAITING_APPROVAL: 4, DEAD_LETTER: 0 },
      oldestQueuedAgeMs: null,
      deadLetters: [],
    });

    const response = await GET(request());
    const body = await response.json();

    // Unapproved copy is an operator decision, not an instance fault.
    expect(response.status).toBe(200);
    expect(body.checks).toEqual(expect.arrayContaining([
      { name: "commerce-notification-copy", status: "unconfigured", detail: expect.any(String) },
    ]));
  });

  it("reports an unusable wake origin without failing reachability", async () => {
    process.env.NEXTAUTH_URL = "http://example.invalid";

    const response = await GET(request());
    const body = await response.json();

    // A refused wake is a silent availability degradation, not an instance that
    // cannot serve: the scheduled workflow still drains, so readiness holds.
    expect(response.status).toBe(200);
    expect(body.ready).toBe(true);
    expect(body.checks).toEqual(expect.arrayContaining([
      { name: "queue-wake-configuration", status: "degraded", detail: expect.stringContaining("only the scheduled workflow drains") },
    ]));
  });

  it("accepts an https wake origin and reports an unset one as a configuration gap", async () => {
    process.env.NEXTAUTH_URL = "https://titchybooks.example";
    let body = await (await GET(request())).json();
    expect(body.checks).toEqual(expect.arrayContaining([
      { name: "queue-wake-configuration", status: "up", detail: expect.any(String) },
    ]));

    delete process.env.NEXTAUTH_URL;
    body = await (await GET(request())).json();
    expect(body.checks).toEqual(expect.arrayContaining([
      { name: "queue-wake-configuration", status: "unconfigured", detail: expect.any(String) },
    ]));
    expect(body.ready).toBe(true);
  });

  it("exposes only reachability fields, so a ready instance cannot be read as authority", async () => {
    const body = await (await GET(request())).json();

    // The response shape is the guarantee: there is no readiness, authority,
    // evidence or signature field for a caller to mistake for launch approval.
    expect(Object.keys(body).sort()).toEqual(
      ["checkedAt", "checks", "durationMs", "ready", "status", "unavailable"],
    );
    expect(body.ready).toBe(true);
  });
});
