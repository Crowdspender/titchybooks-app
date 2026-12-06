import type { Prisma } from "@prisma/client";

// Explicit capabilities.
//
// ADMIN remains necessary for the existing administrative routes but is never
// sufficient for one of these, and no capability here implies another. In
// particular a recovery approval can never satisfy a financial capability, and
// an incident authority is recovery-only.
//
// The action map is server-owned and complete for every protected surface. An
// action that is not listed is denied rather than defaulted, so adding a branch
// to a route without adding it here fails closed.

export const AUTH_CAPABILITIES = [
  "ACCOUNT_RECOVERY_APPROVAL",
  "FACTOR_REPLACEMENT_APPROVAL",
  "INCIDENT_OWNER_APPROVAL",
  "INCIDENT_SECURITY_APPROVAL",
  "FINANCIAL_APPROVAL",
  "FINANCIAL_EXECUTION",
  "PRICING_MANAGE",
  "PRICING_APPROVE",
  "ORDER_ADMINISTRATION",
  "AUDIT_ACCESS",
] as const;

export type AuthCapability = (typeof AUTH_CAPABILITIES)[number];

export type ProtectedSurface =
  | "marketplace/finance"
  | "marketplace/pricing"
  | "orders/[id]"
  | "orders/[id]/payment"
  | "pricing-config";

const ACTION_CAPABILITIES: Readonly<
  Record<ProtectedSurface, Readonly<Record<string, readonly AuthCapability[]>>>
> = {
  "marketplace/finance": {
    // Reservations and policy decisions are approvals; anything that moves money
    // or records an external outcome is execution.
    RESERVE_REFUND: ["FINANCIAL_APPROVAL"],
    POLICY: ["FINANCIAL_APPROVAL"],
    RELEASE_DIGITAL: ["FINANCIAL_APPROVAL"],
    RELEASE_PHYSICAL: ["FINANCIAL_APPROVAL"],
    RESERVE_PAYOUT: ["FINANCIAL_APPROVAL"],
    CANCEL_ORDER: ["FINANCIAL_EXECUTION"],
    REQUEST_CHECKOUT_CANCELLATION: ["FINANCIAL_EXECUTION"],
    RECOVER_CHECKOUT_CANCELLATION: ["FINANCIAL_EXECUTION"],
    ISSUE_REFUND: ["FINANCIAL_EXECUTION"],
    RECONCILE_REFUND: ["FINANCIAL_EXECUTION"],
    EXTERNAL_REFUND: ["FINANCIAL_EXECUTION"],
    DISPUTE_LOSS: ["FINANCIAL_EXECUTION"],
    MANUAL_REFUND_RESULT: ["FINANCIAL_EXECUTION"],
    RECONCILE_ORDER: ["FINANCIAL_EXECUTION"],
    PAYOUT_UNKNOWN: ["FINANCIAL_EXECUTION"],
    PAYOUT_RESULT: ["FINANCIAL_EXECUTION"],
  },
  "marketplace/pricing": {
    DRAFT: ["PRICING_MANAGE"],
    PUBLISH: ["PRICING_MANAGE"],
    SCENARIO: ["PRICING_MANAGE"],
    // Activation and deactivation are the authority-bearing decisions.
    ACTIVATE: ["PRICING_APPROVE"],
    DEACTIVATE: ["PRICING_APPROVE"],
  },
  // Every PATCH on the legacy order route is covered, including manual
  // settlement and nonfinancial edits.
  "orders/[id]": {},
  "orders/[id]/payment": {},
  "pricing-config": {},
};

/**
 * Surface-level capability for routes whose protection is not action-discriminated.
 * An empty per-action map means the surface capability applies to every action.
 */
const SURFACE_CAPABILITIES: Readonly<Record<ProtectedSurface, readonly AuthCapability[]>> = {
  "marketplace/finance": [],
  "marketplace/pricing": [],
  "orders/[id]": ["ORDER_ADMINISTRATION"],
  "orders/[id]/payment": ["FINANCIAL_EXECUTION"],
  "pricing-config": ["PRICING_MANAGE"],
};

/**
 * Capabilities required for one action. Returns null for an unlisted action on a
 * surface that discriminates by action, which the caller must treat as a denial.
 */
export function capabilitiesForAction(
  surface: ProtectedSurface,
  action: string | null | undefined,
): readonly AuthCapability[] | null {
  const perAction = ACTION_CAPABILITIES[surface];
  const surfaceCapabilities = SURFACE_CAPABILITIES[surface];

  if (Object.keys(perAction).length === 0) {
    // Route-level protection: every action on this surface needs the same grant.
    return surfaceCapabilities;
  }

  if (typeof action !== "string" || action.length === 0) return null;
  const required = perAction[action];
  return required ?? null;
}

export class MissingCapabilityError extends Error {
  readonly code = "MISSING_CAPABILITY";
  readonly status = 403;

  constructor(
    readonly surface: ProtectedSurface,
    readonly action: string | null,
    readonly missing: readonly AuthCapability[],
  ) {
    super(`This action requires ${missing.join(", ")}.`);
    this.name = "MissingCapabilityError";
  }
}

export class UnmappedActionError extends Error {
  readonly code = "UNMAPPED_ACTION";
  readonly status = 403;

  constructor(
    readonly surface: ProtectedSurface,
    readonly action: string | null,
  ) {
    super("This action is not authorized by any granted capability.");
    this.name = "UnmappedActionError";
  }
}

/**
 * The governed human identity an account belongs to, or null when the account is
 * not bound. An unbound account holds no capability at all.
 */
export async function principalForUser(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<string | null> {
  const binding = await tx.authPrincipalAccount.findUnique({
    where: { accountId: userId },
    select: { principalId: true },
  });
  return binding?.principalId ?? null;
}

/**
 * Capabilities currently held by a principal.
 *
 * A grant whose expiry has passed but which has not been revoked still occupies
 * the single active slot for its (principal, capability) pair, so callers that
 * re-grant must revoke first. `revokeExpiredGrants` exists for that sweep.
 */
export async function activeCapabilities(
  tx: Prisma.TransactionClient,
  principalId: string,
  now: Date = new Date(),
): Promise<Set<AuthCapability>> {
  const rows = await tx.$queryRaw<Array<{ capability: AuthCapability }>>`
    SELECT "capability" FROM "AuthGrant"
     WHERE "principalId" = ${principalId}
       AND "revokedAt" IS NULL
       AND ("expiresAt" IS NULL OR "expiresAt" > ${now})
  `;
  return new Set(rows.map((row) => row.capability));
}

/**
 * Revokes grants whose validity has elapsed, freeing their active slot.
 */
export async function revokeExpiredGrants(
  tx: Prisma.TransactionClient,
  now: Date = new Date(),
): Promise<number> {
  const result = await tx.authGrant.updateMany({
    where: { revokedAt: null, expiresAt: { lte: now } },
    data: { revokedAt: now, revokedReason: "EXPIRED" },
  });
  return result.count;
}

export interface ActionAuthorization {
  principalId: string;
  capabilities: readonly AuthCapability[];
}

/**
 * Resolves and enforces the capabilities an action requires.
 *
 * Throws UnmappedActionError for an action no capability covers, and
 * MissingCapabilityError when the caller's principal does not hold every
 * required capability. Neither is downgraded to ordinary ADMIN authorization.
 */
export async function requireActionCapability(
  tx: Prisma.TransactionClient,
  userId: string,
  surface: ProtectedSurface,
  action: string | null | undefined,
  now: Date = new Date(),
): Promise<ActionAuthorization> {
  const required = capabilitiesForAction(surface, action);
  if (required === null) throw new UnmappedActionError(surface, action ?? null);

  const principalId = await principalForUser(tx, userId);
  if (!principalId) throw new MissingCapabilityError(surface, action ?? null, required);

  const held = await activeCapabilities(tx, principalId, now);
  const missing = required.filter((capability) => !held.has(capability));
  if (missing.length > 0) throw new MissingCapabilityError(surface, action ?? null, missing);

  return { principalId, capabilities: required };
}
