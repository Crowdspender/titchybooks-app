import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import type { AuthEnvironmentName } from "./environment";

// Append-only security audit.
//
// Evidence is committed with the mutation it describes, so a successful
// privileged action cannot exist without its record. Application-role UPDATE and
// DELETE are forbidden by a database trigger; this module only ever inserts.
//
// A hash chain makes an undetected deletion or reordering detectable from the
// chain head. It does NOT prove independence: an infrastructure or database root
// can rewrite both the events and the head. That limitation is documented rather
// than papered over, and external custody remains a production gate.

export type SecurityAuditCategory =
  | "AUTHENTICATION"
  | "ENROLLMENT"
  | "GRANT"
  | "RECOVERY"
  | "APPROVAL"
  | "REVOCATION"
  | "PRIVILEGED_ADMISSION"
  | "PRIVILEGED_DENIAL"
  | "DISPATCH_OUTCOME"
  | "EMAIL_VERIFICATION";

export type SecurityAuditOutcome = "ALLOWED" | "DENIED" | "FAILED";

export interface SecurityAuditInput {
  environment: AuthEnvironmentName;
  category: SecurityAuditCategory;
  outcome: SecurityAuditOutcome;
  action: string;
  scope?: string | null;
  actorUserId?: string | null;
  actorPrincipalId?: string | null;
  subjectUserId?: string | null;
  correlationId: string;
  resultCode: string;
  evidence?: unknown;
}

// Keys whose values must never reach the audit table: credentials, bearer
// material, full assertions, raw contact data and provider payloads.
//
// `clientData`, `authenticatorData` and `privateKey` are WebAuthn assertion and
// enrolment material. They are not covered by `assertion` or `signature`, so
// without them an audit caller could retain the raw authenticator response —
// which carries the challenge, the origin and the user handle — or a private key
// under a key name the filter did not recognise.
const FORBIDDEN_EVIDENCE_KEY =
  /password|secret|token|assertion|signature|authorization|cookie|email|address|phone|card|iban|payload|challenge|clientData|authenticatorData|privateKey/i;
const MAX_EVIDENCE_STRING = 256;
const MAX_EVIDENCE_DEPTH = 3;
const MAX_EVIDENCE_KEYS = 24;

/**
 * Deterministic JSON with code-unit key ordering, so the same logical content
 * always produces the same digest regardless of insertion order.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return "null";
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

function minimizeValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    return value.length > MAX_EVIDENCE_STRING ? `${value.slice(0, MAX_EVIDENCE_STRING)}…` : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_EVIDENCE_DEPTH) return null;
  if (Array.isArray(value)) {
    return value.slice(0, MAX_EVIDENCE_KEYS).map((entry) => minimizeValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    const output: Record<string, unknown> = {};
    let kept = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (kept >= MAX_EVIDENCE_KEYS) break;
      // A forbidden key is dropped outright rather than truncated: a truncated
      // secret is still a secret fragment.
      if (FORBIDDEN_EVIDENCE_KEY.test(key)) continue;
      output[key] = minimizeValue(entry, depth + 1);
      kept += 1;
    }
    return output;
  }
  return null;
}

/**
 * Reduces caller-supplied evidence to a bounded, non-sensitive object.
 */
export function minimizeEvidence(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  const minimized = minimizeValue(value, 0);
  if (minimized === null || typeof minimized !== "object" || Array.isArray(minimized)) return null;
  return minimized as Record<string, unknown>;
}

export interface SecurityAuditDigestInput {
  environment: AuthEnvironmentName;
  category: SecurityAuditCategory;
  outcome: SecurityAuditOutcome;
  action: string;
  scope: string | null;
  actorUserId: string | null;
  actorPrincipalId: string | null;
  subjectUserId: string | null;
  correlationId: string;
  resultCode: string;
  evidence: Record<string, unknown> | null;
  occurredAt: Date;
  previousDigest: string | null;
}

/**
 * SHA-256 over the canonical event content and the predecessor digest.
 */
export function securityAuditDigest(input: SecurityAuditDigestInput): string {
  return createHash("sha256")
    .update("titchybooks:security-audit:v1")
    .update(
      canonicalJson({
        environment: input.environment,
        category: input.category,
        outcome: input.outcome,
        action: input.action,
        scope: input.scope,
        actorUserId: input.actorUserId,
        actorPrincipalId: input.actorPrincipalId,
        subjectUserId: input.subjectUserId,
        correlationId: input.correlationId,
        resultCode: input.resultCode,
        evidence: input.evidence,
        occurredAt: input.occurredAt.toISOString(),
        previousDigest: input.previousDigest,
      }),
    )
    .digest("hex");
}

/**
 * Appends one audit event and advances the chain head, all inside the caller's
 * transaction so the evidence commits with the mutation it describes.
 *
 * If this throws, the caller must refuse the privileged action: required
 * successful-action evidence may not be missing.
 */
export async function recordSecurityAuditEvent(
  tx: Prisma.TransactionClient,
  input: SecurityAuditInput,
): Promise<{ id: string; digest: string }> {
  if (!input.action || !input.correlationId || !input.resultCode) {
    throw new Error("Security audit events require an action, correlationId and resultCode");
  }

  const occurredAt = new Date();
  const evidence = minimizeEvidence(input.evidence);
  const environment = input.environment;

  await tx.$executeRaw`
    INSERT INTO "SecurityAuditChainHead" ("environment", "eventCount", "updatedAt")
    VALUES (${environment}::"AuthEnvironment", 0, CURRENT_TIMESTAMP)
    ON CONFLICT ("environment") DO NOTHING
  `;

  // FOR UPDATE serializes concurrent appends for one environment, so two
  // transactions cannot both chain off the same predecessor.
  const heads = await tx.$queryRaw<Array<{ headDigest: string | null }>>`
    SELECT "headDigest" FROM "SecurityAuditChainHead"
    WHERE "environment" = ${environment}::"AuthEnvironment"
    FOR UPDATE
  `;
  const head = heads[0];
  if (!head) throw new Error("Security audit chain head is unavailable");

  const previousDigest = head.headDigest ?? null;
  const digest = securityAuditDigest({
    environment,
    category: input.category,
    outcome: input.outcome,
    action: input.action,
    scope: input.scope ?? null,
    actorUserId: input.actorUserId ?? null,
    actorPrincipalId: input.actorPrincipalId ?? null,
    subjectUserId: input.subjectUserId ?? null,
    correlationId: input.correlationId,
    resultCode: input.resultCode,
    evidence,
    occurredAt,
    previousDigest,
  });

  const created = await tx.securityAuditEvent.create({
    data: {
      environment,
      category: input.category,
      outcome: input.outcome,
      action: input.action,
      scope: input.scope ?? null,
      actorUserId: input.actorUserId ?? null,
      actorPrincipalId: input.actorPrincipalId ?? null,
      subjectUserId: input.subjectUserId ?? null,
      correlationId: input.correlationId,
      resultCode: input.resultCode,
      evidence: (evidence ?? undefined) as Prisma.InputJsonValue | undefined,
      previousDigest,
      digest,
      occurredAt,
    },
    select: { id: true },
  });

  await tx.$executeRaw`
    UPDATE "SecurityAuditChainHead"
    SET "headEventId" = ${created.id},
        "headDigest" = ${digest},
        "eventCount" = "eventCount" + 1,
        "updatedAt" = CURRENT_TIMESTAMP
    WHERE "environment" = ${environment}::"AuthEnvironment"
  `;

  return { id: created.id, digest };
}
