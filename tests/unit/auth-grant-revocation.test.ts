import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { AUTH_CAPABILITIES, type AuthCapability } from "@/lib/auth/capabilities";

// Audited grant revocation.
//
// The audit writer is mocked so this exercises the revocation contract itself
// rather than the database-backed chain, but the mock records the transaction
// client it was handed, so the "evidence commits with the mutation" property is
// still asserted below: a revocation that mutated rows on one client and wrote
// audit on another would fail here.

const audit = vi.hoisted(() => ({
  calls: [] as Array<{ tx: unknown; input: Record<string, unknown> }>,
}));

vi.mock("@/lib/auth/audit", () => ({
  recordSecurityAuditEvent: vi.fn(
    async (tx: unknown, input: Record<string, unknown>) => {
      audit.calls.push({ tx, input });
      return { id: "synthetic-audit-event", digest: "synthetic-digest" };
    },
  ),
}));

import {
  GrantRevocationError,
  revokeAllPrincipalGrants,
  revokePrincipalCapabilities,
  type RevokeGrantsInput,
} from "@/lib/auth/grant-revocation";

const PRINCIPAL = "principal-synthetic-1";

interface GrantRow {
  id: string;
  capability: AuthCapability;
  manifestId: string | null;
  revokedAt: Date | null;
  revokedReason: string | null;
}

function grant(
  id: string,
  capability: AuthCapability,
  overrides: Partial<GrantRow> = {},
): GrantRow {
  return {
    id,
    capability,
    manifestId: `manifest-${id}`,
    revokedAt: null,
    revokedReason: null,
    ...overrides,
  };
}

/**
 * A transaction client that models the two guards the real schema enforces:
 * `revokedAt` is write-once (AuthGrant_retain) and an update is a no-op once a
 * concurrent writer has already revoked the row.
 */
function txFixture(rows: GrantRow[]) {
  const statements: string[] = [];
  const events: Array<Record<string, unknown>> = [];
  const updates: Array<{ where: Record<string, unknown>; data: Record<string, unknown> }> = [];

  const mock = {
    $executeRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      statements.push(`EXEC ${parts.join("?")} <- ${values.map(String).join(",")}`);
      return 1;
    }),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray) => {
      statements.push(`QUERY ${parts.join("?")}`);
      return [];
    }),
    authGrant: {
      findMany: vi.fn(
        async ({ where }: { where: { capability?: { in?: string[] }; revokedAt?: null } }) => {
          const named = where.capability?.in;
          return rows
            .filter((row) => row.revokedAt === null && (!named || named.includes(row.capability)))
            .sort((left, right) => (left.id < right.id ? -1 : 1))
            .map((row) => ({ id: row.id, capability: row.capability, manifestId: row.manifestId }));
        },
      ),
      updateMany: vi.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
          updates.push({ where, data });
          const row = rows.find((candidate) => candidate.id === where.id);
          // The real update carries `revokedAt: null` in its filter, so a row a
          // concurrent writer already revoked matches nothing.
          if (!row || row.revokedAt !== null || where.revokedAt !== null) return { count: 0 };
          row.revokedAt = data.revokedAt as Date;
          row.revokedReason = data.revokedReason as string;
          return { count: 1 };
        },
      ),
    },
    authGrantEvent: {
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        events.push(data);
        return data;
      }),
    },
  };

  return {
    tx: mock as unknown as Prisma.TransactionClient,
    mock,
    rows,
    statements,
    events,
    updates,
  };
}

function input(overrides: Partial<RevokeGrantsInput> = {}): RevokeGrantsInput {
  return {
    environment: "LOCAL",
    principalId: PRINCIPAL,
    capabilities: ["FINANCIAL_APPROVAL"],
    reason: "APPOINTMENT_WITHDRAWN",
    detail: "Synthetic rehearsal withdrawal",
    correlationId: "correlation-synthetic-1",
    actorUserId: "operator-synthetic",
    now: new Date("2026-12-12T12:00:00.000Z"),
    ...overrides,
  };
}

beforeEach(() => {
  audit.calls.length = 0;
});

describe("revokePrincipalCapabilities", () => {
  it("revokes only the named capabilities, in grant id order", async () => {
    const f = txFixture([
      grant("g-2", "FINANCIAL_EXECUTION"),
      grant("g-1", "FINANCIAL_APPROVAL"),
      grant("g-3", "PRICING_APPROVE"),
    ]);
    const revoked = await revokePrincipalCapabilities(f.tx, input({
      capabilities: ["FINANCIAL_APPROVAL", "FINANCIAL_EXECUTION"],
    }));

    expect(revoked).toEqual([
      { grantId: "g-1", capability: "FINANCIAL_APPROVAL" },
      { grantId: "g-2", capability: "FINANCIAL_EXECUTION" },
    ]);
    // The un-named capability keeps its authority.
    expect(f.rows.find((row) => row.id === "g-3")?.revokedAt).toBeNull();
  });

  it("writes one REVOKED history row per grant with the operator rationale", async () => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL"), grant("g-2", "FINANCIAL_EXECUTION")]);
    await revokePrincipalCapabilities(f.tx, input({
      capabilities: ["FINANCIAL_APPROVAL", "FINANCIAL_EXECUTION"],
    }));

    expect(f.events).toHaveLength(2);
    expect(f.events.map((event) => event.action)).toEqual(["REVOKED", "REVOKED"]);
    expect(f.events.map((event) => event.grantId)).toEqual(["g-1", "g-2"]);
    for (const event of f.events) {
      expect(event.reason).toBe("APPOINTMENT_WITHDRAWN: Synthetic rehearsal withdrawal");
      expect(event.actorId).toBe("operator-synthetic");
      expect(event.manifestId).toBe(event.grantId === "g-1" ? "manifest-g-1" : "manifest-g-2");
      expect(event.createdAt).toEqual(new Date("2026-12-12T12:00:00.000Z"));
    }
  });

  it("records one audit event on the same transaction client as the mutation", async () => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    await revokePrincipalCapabilities(f.tx, input());

    expect(audit.calls).toHaveLength(1);
    // Evidence must commit with the mutation, so the writer must be handed the
    // very transaction the grants were updated on.
    expect(audit.calls[0].tx).toBe(f.tx);
    expect(audit.calls[0].input).toMatchObject({
      environment: "LOCAL",
      category: "REVOCATION",
      outcome: "ALLOWED",
      action: "CAPABILITY_REVOKED",
      scope: `principal:${PRINCIPAL}`,
      actorUserId: "operator-synthetic",
      actorPrincipalId: PRINCIPAL,
      correlationId: "correlation-synthetic-1",
      resultCode: "APPOINTMENT_WITHDRAWN",
    });
    expect(audit.calls[0].input.evidence).toMatchObject({
      principalId: PRINCIPAL,
      reason: "APPOINTMENT_WITHDRAWN",
      revokedCount: 1,
      grantIds: ["g-1"],
      capabilities: ["FINANCIAL_APPROVAL"],
      revokedAt: "2026-12-12T12:00:00.000Z",
    });
  });

  it("never re-writes revokedAt, so the write-once guard is not circumvented", async () => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    await revokePrincipalCapabilities(f.tx, input());

    expect(f.updates).toHaveLength(1);
    // `revokedAt: null` in the filter is what makes the retention guard legal
    // and makes a concurrent revocation a no-op rather than an overwrite.
    expect(f.updates[0].where).toEqual({ id: "g-1", revokedAt: null });
    expect(f.updates[0].data).toEqual({
      revokedAt: new Date("2026-12-12T12:00:00.000Z"),
      revokedReason: "APPOINTMENT_WITHDRAWN",
    });
  });

  it("takes the production-supported proposal lock before any row lock", async () => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    await revokePrincipalCapabilities(f.tx, input());

    // 741021/hashtext(environment) is the key proposeBootstrapManifest takes in
    // the production-supported tree. 741022/1 belongs to the untracked pinned
    // ceremony and would not serialize with it.
    expect(f.statements[0]).toBe("EXEC SELECT pg_advisory_xact_lock(741021, hashtext(?)) <- LOCAL");
    expect(f.statements[1]).toContain('FROM "AuthPrincipal"');
    expect(f.statements[1]).toContain("FOR UPDATE");
    expect(f.statements[2]).toContain('FROM "AuthGrant"');
    expect(f.statements[2]).toContain("FOR UPDATE");
    expect(f.statements.join("\n")).not.toContain("741022");
  });

  it("fails closed when the principal holds no active grant for the named capabilities", async () => {
    const f = txFixture([grant("g-1", "AUDIT_ACCESS")]);
    await expect(revokePrincipalCapabilities(f.tx, input({ capabilities: ["FINANCIAL_APPROVAL"] })))
      .rejects.toMatchObject({ code: "GRANT_NOT_ACTIVE", status: 409 });
    // A revocation that would silently do nothing must not be recorded as success.
    expect(f.events).toHaveLength(0);
    expect(audit.calls).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
  });

  it("does not claim a revocation a concurrent writer already performed", async () => {
    // The row is revoked between the read and the update, so the guarded update
    // matches nothing. Nothing may be written, and the caller is told.
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    f.mock.authGrant.updateMany.mockImplementation(async ({ where }: { where: Record<string, unknown> }) => {
      f.rows[0].revokedAt = new Date("2026-12-12T11:00:00.000Z");
      f.rows[0].revokedReason = "EMERGENCY_REVOCATION";
      f.updates.push({ where, data: {} });
      return { count: 0 };
    });

    await expect(revokePrincipalCapabilities(f.tx, input()))
      .rejects.toMatchObject({ code: "GRANT_NOT_ACTIVE", status: 409 });
    expect(f.events).toHaveLength(0);
    expect(audit.calls).toHaveLength(0);
    // The earlier revocation is preserved, not overwritten.
    expect(f.rows[0].revokedReason).toBe("EMERGENCY_REVOCATION");
  });

  it("revokes every named grant when only some are still active", async () => {
    const f = txFixture([
      grant("g-1", "FINANCIAL_APPROVAL"),
      grant("g-2", "FINANCIAL_EXECUTION", { revokedAt: new Date("2026-01-01T00:00:00.000Z"), revokedReason: "OPERATOR_REVOKED" }),
    ]);
    const revoked = await revokePrincipalCapabilities(f.tx, input({
      capabilities: ["FINANCIAL_APPROVAL", "FINANCIAL_EXECUTION"],
    }));
    expect(revoked).toEqual([{ grantId: "g-1", capability: "FINANCIAL_APPROVAL" }]);
    expect(f.events).toHaveLength(1);
  });
});

describe("revokeAllPrincipalGrants", () => {
  it("withdraws every active capability regardless of what the caller named", async () => {
    const f = txFixture([
      grant("g-1", "FINANCIAL_APPROVAL"),
      grant("g-2", "PRICING_MANAGE"),
      grant("g-3", "AUDIT_ACCESS"),
    ]);
    const revoked = await revokeAllPrincipalGrants(f.tx, {
      environment: "LOCAL",
      principalId: PRINCIPAL,
      reason: "EMERGENCY_REVOCATION",
      detail: "Synthetic emergency withdrawal",
      correlationId: "correlation-synthetic-2",
    });

    expect(revoked.map((entry) => entry.capability).sort()).toEqual(
      ["AUDIT_ACCESS", "FINANCIAL_APPROVAL", "PRICING_MANAGE"].sort(),
    );
    expect(f.rows.every((row) => row.revokedAt !== null)).toBe(true);
    expect(f.events).toHaveLength(3);
    expect(audit.calls).toHaveLength(1);
    expect(audit.calls[0].input).toMatchObject({
      category: "REVOCATION",
      resultCode: "EMERGENCY_REVOCATION",
    });
  });

  it("still requires a reason, rationale and correlation id", async () => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    const base = {
      environment: "LOCAL" as const,
      principalId: PRINCIPAL,
      reason: "EMERGENCY_REVOCATION" as const,
      detail: "Synthetic emergency withdrawal",
      correlationId: "correlation-synthetic-2",
    };
    await expect(revokeAllPrincipalGrants(f.tx, { ...base, detail: "   " }))
      .rejects.toMatchObject({ code: "DETAIL_REQUIRED" });
    await expect(revokeAllPrincipalGrants(f.tx, { ...base, correlationId: "" }))
      .rejects.toMatchObject({ code: "CORRELATION_REQUIRED" });
    expect(f.updates).toHaveLength(0);
    expect(audit.calls).toHaveLength(0);
  });
});

describe("input validation", () => {
  const cases: Array<[string, Partial<RevokeGrantsInput>, string]> = [
    ["an empty principal id", { principalId: "" }, "PRINCIPAL_REQUIRED"],
    ["an empty capability list", { capabilities: [] }, "CAPABILITIES_REQUIRED"],
    ["an unknown capability", { capabilities: ["NOT_A_CAPABILITY" as AuthCapability] }, "CAPABILITY_UNKNOWN"],
    ["a repeated capability", { capabilities: ["AUDIT_ACCESS", "AUDIT_ACCESS"] }, "CAPABILITY_REPEATED"],
    ["an unknown reason", { reason: "BECAUSE" as RevokeGrantsInput["reason"] }, "REASON_UNKNOWN"],
    ["a blank rationale", { detail: "   " }, "DETAIL_REQUIRED"],
    ["an over-long rationale", { detail: "x".repeat(501) }, "DETAIL_REQUIRED"],
    ["a blank correlation id", { correlationId: "  " }, "CORRELATION_REQUIRED"],
  ];

  it.each(cases)("refuses %s before touching the database", async (_label, overrides, code) => {
    const f = txFixture([grant("g-1", "FINANCIAL_APPROVAL")]);
    await expect(revokePrincipalCapabilities(f.tx, input(overrides)))
      .rejects.toBeInstanceOf(GrantRevocationError);
    await expect(revokePrincipalCapabilities(f.tx, input(overrides)))
      .rejects.toMatchObject({ code, status: 400 });
    // Validation must precede every lock, read and write.
    expect(f.statements).toHaveLength(0);
    expect(f.updates).toHaveLength(0);
    expect(f.events).toHaveLength(0);
    expect(audit.calls).toHaveLength(0);
  });

  it("accepts every capability the schema defines", async () => {
    const f = txFixture(AUTH_CAPABILITIES.map((capability, index) => grant(`g-${index}`, capability)));
    const revoked = await revokePrincipalCapabilities(f.tx, input({ capabilities: [...AUTH_CAPABILITIES] }));
    expect(revoked).toHaveLength(AUTH_CAPABILITIES.length);
  });
});
