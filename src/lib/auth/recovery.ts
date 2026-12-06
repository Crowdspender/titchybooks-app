import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { canonicalJson } from "./audit";
import { activeCapabilities, principalForUser, type AuthCapability } from "./capabilities";
import { revokeAllElevations } from "./elevation";
import { revokeAllAuthSessions } from "./session-registry";

// Governed privileged recovery.
//
// Ordinary customer password resets are unchanged and live in the existing
// forgot/reset-password routes. This module governs privileged forgotten-password
// recovery and lost-factor replacement, including for recovery approvers
// themselves.
//
// Dual control here governs recovery and initial privilege grants only. It is
// deliberately NOT a blanket two-person rule for ordinary financial actions, and
// a recovery approval can never satisfy a financial capability, bypass readiness
// evidence, or extend the fifteen-minute elevation window.
//
// READY is not a durable authorization bypass: execution re-checks every
// approval under lock, consumes them once, and then requires a fresh password
// sign-in and a fresh WebAuthn assertion. Elevation is never minted here.

export const RECOVERY_REQUEST_LIFETIME_MS = 24 * 60 * 60_000;
export const RECOVERY_PROOF_LIFETIME_MS = 5 * 60_000;

export type RecoveryOperation =
  | "PRIVILEGED_PASSWORD_RESET"
  | "FACTOR_REPLACEMENT"
  | "INCIDENT_RECOVERY";

export type RecoveryTerminalStatus = "REJECTED" | "CANCELLED" | "EXPIRED";

export class RecoveryError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "RecoveryError";
    this.code = code;
    this.status = status;
  }
}

export interface RecoveryRequestContent {
  subjectUserId: string;
  subjectPrincipalId: string | null;
  operation: RecoveryOperation;
  requiresIncidentAuthority: boolean;
  candidateCredentialId: string | null;
  candidatePublicKey: string | null;
  candidateRpId: string | null;
  candidateEnvironment: string | null;
  subjectProofChallengeId: string | null;
}

/**
 * Immutable digest of the request content. Approvals bind to this digest and to
 * the revision, so any content change invalidates every outstanding proof.
 */
export function recoveryRequestDigest(content: RecoveryRequestContent): string {
  return createHash("sha256")
    .update("titchybooks:recovery-request:v1")
    .update(canonicalJson(content))
    .digest("hex");
}

/**
 * The digest an approval proof must be bound to. The revision is part of the
 * binding so a proof for an earlier revision can never be replayed.
 */
export function approvalActionDigest(requestDigest: string, revision: number): string {
  return createHash("sha256")
    .update("titchybooks:recovery-approval:v1")
    .update(`${requestDigest}:${revision}`)
    .digest("hex");
}

export function subjectProofActionDigest(requestDigest: string, revision: number): string {
  return createHash("sha256")
    .update("titchybooks:recovery-subject-proof:v1")
    .update(`${requestDigest}:${revision}`)
    .digest("hex");
}

export interface ApprovalRequirement {
  capability: AuthCapability;
  /** Distinct governed human identities required for this capability. */
  distinctApprovers: number;
}

/**
 * Routine recovery and factor replacement each require two distinct, currently
 * authorized humans. Incident recovery additionally requires the named Owner and
 * an independent nonfinancial Security Custodian.
 */
export function approvalRequirements(
  operation: RecoveryOperation,
): readonly ApprovalRequirement[] {
  switch (operation) {
    case "PRIVILEGED_PASSWORD_RESET":
      return [{ capability: "ACCOUNT_RECOVERY_APPROVAL", distinctApprovers: 2 }];
    case "FACTOR_REPLACEMENT":
      return [{ capability: "FACTOR_REPLACEMENT_APPROVAL", distinctApprovers: 2 }];
    case "INCIDENT_RECOVERY":
      return [
        { capability: "INCIDENT_OWNER_APPROVAL", distinctApprovers: 1 },
        { capability: "INCIDENT_SECURITY_APPROVAL", distinctApprovers: 1 },
      ];
  }
}

export interface CreatedRecoveryRequest {
  requestId: string;
  requestDigest: string;
  revision: number;
  expiresAt: Date;
}

export async function createRecoveryRequest(
  tx: Prisma.TransactionClient,
  input: {
    subjectUserId: string;
    operation: RecoveryOperation;
    candidate?: {
      credentialId: string;
      publicKey: string;
      rpId: string;
      environment: "LOCAL" | "PREVIEW" | "PRODUCTION";
    } | null;
    now?: Date;
  },
): Promise<CreatedRecoveryRequest> {
  const now = input.now ?? new Date();
  const subjectPrincipalId = await principalForUser(tx, input.subjectUserId);

  const content: RecoveryRequestContent = {
    subjectUserId: input.subjectUserId,
    subjectPrincipalId,
    operation: input.operation,
    requiresIncidentAuthority: input.operation === "INCIDENT_RECOVERY",
    candidateCredentialId: input.candidate?.credentialId ?? null,
    candidatePublicKey: input.candidate?.publicKey ?? null,
    candidateRpId: input.candidate?.rpId ?? null,
    candidateEnvironment: input.candidate?.environment ?? null,
    subjectProofChallengeId: null,
  };

  const requestDigest = recoveryRequestDigest(content);
  const expiresAt = new Date(now.getTime() + RECOVERY_REQUEST_LIFETIME_MS);

  const created = await tx.authRecoveryRequest.create({
    data: {
      subjectUserId: input.subjectUserId,
      subjectPrincipalId,
      operation: input.operation,
      status: "REQUESTED",
      requestDigest,
      revision: 1,
      requiresIncidentAuthority: content.requiresIncidentAuthority,
      candidateCredentialId: content.candidateCredentialId,
      candidatePublicKey: content.candidatePublicKey,
      candidateRpId: content.candidateRpId,
      candidateEnvironment: content.candidateEnvironment as
        | "LOCAL"
        | "PREVIEW"
        | "PRODUCTION"
        | null,
      expiresAt,
      createdAt: now,
    },
    select: { id: true },
  });

  return { requestId: created.id, requestDigest, revision: 1, expiresAt };
}

interface LockedRequest {
  id: string;
  subjectUserId: string;
  subjectPrincipalId: string | null;
  operation: RecoveryOperation;
  status: string;
  requestDigest: string;
  revision: number;
  expiresAt: Date;
  subjectProofChallengeId: string | null;
  candidateCredentialId: string | null;
  candidatePublicKey: string | null;
  candidateRpId: string | null;
  candidateEnvironment: string | null;
}

async function lockRequest(
  tx: Prisma.TransactionClient,
  requestId: string,
): Promise<LockedRequest> {
  const rows = await tx.$queryRaw<LockedRequest[]>`
    SELECT "id", "subjectUserId", "subjectPrincipalId", "operation", "status",
           "requestDigest", "revision", "expiresAt", "subjectProofChallengeId",
           "candidateCredentialId", "candidatePublicKey", "candidateRpId",
           "candidateEnvironment"::text AS "candidateEnvironment"
      FROM "AuthRecoveryRequest"
     WHERE "id" = ${requestId}
     FOR UPDATE
  `;
  const row = rows[0];
  if (!row) throw new RecoveryError("REQUEST_NOT_FOUND", "Recovery request not found.", 404);
  return row;
}

function assertOpen(row: LockedRequest, now: Date): void {
  if (["REJECTED", "CANCELLED", "EXPIRED", "CLOSED"].includes(row.status)) {
    throw new RecoveryError("REQUEST_TERMINAL", "This recovery request is closed.", 409);
  }
  if (row.expiresAt.getTime() <= now.getTime()) {
    throw new RecoveryError("REQUEST_EXPIRED", "This recovery request has expired.", 409);
  }
}

/**
 * Records the subject's proof of control of the completion context and any
 * proposed authenticator.
 *
 * Subject proof is NOT authorization: it only advances the request to
 * AWAITING_APPROVALS. Because it changes the request content, it advances the
 * revision, which invalidates any proof bound to the previous revision.
 */
export async function recordSubjectProof(
  tx: Prisma.TransactionClient,
  input: {
    requestId: string;
    proofChallengeId: string;
    now?: Date;
  },
): Promise<{ revision: number; requestDigest: string }> {
  const now = input.now ?? new Date();
  const row = await lockRequest(tx, input.requestId);
  assertOpen(row, now);

  if (row.status !== "REQUESTED") {
    throw new RecoveryError("REQUEST_STATE", "This request has already been proved.", 409);
  }

  const challenge = await tx.webAuthnChallenge.findUnique({
    where: { id: input.proofChallengeId },
    select: { id: true, userId: true, purpose: true, consumedAt: true, actionDigest: true },
  });
  if (
    !challenge ||
    challenge.userId !== row.subjectUserId ||
    challenge.purpose !== "RECOVERY_SUBJECT_PROOF" ||
    challenge.consumedAt === null
  ) {
    throw new RecoveryError("SUBJECT_PROOF_INVALID", "The subject proof is not valid.", 400);
  }
  if (challenge.actionDigest !== subjectProofActionDigest(row.requestDigest, row.revision)) {
    throw new RecoveryError(
      "SUBJECT_PROOF_STALE",
      "The subject proof was issued for a different revision.",
      409,
    );
  }

  const revision = row.revision + 1;
  const requestDigest = recoveryRequestDigest({
    subjectUserId: row.subjectUserId,
    subjectPrincipalId: row.subjectPrincipalId,
    operation: row.operation,
    requiresIncidentAuthority: row.operation === "INCIDENT_RECOVERY",
    candidateCredentialId: row.candidateCredentialId,
    candidatePublicKey: row.candidatePublicKey,
    candidateRpId: row.candidateRpId,
    candidateEnvironment: row.candidateEnvironment,
    subjectProofChallengeId: input.proofChallengeId,
  });

  await tx.authRecoveryRequest.update({
    where: { id: row.id },
    data: {
      subjectProofChallengeId: input.proofChallengeId,
      subjectProvedAt: now,
      requestDigest,
      revision,
      status: "AWAITING_APPROVALS",
    },
  });

  return { revision, requestDigest };
}

export interface RecordedApproval {
  approvalId: string;
  ready: boolean;
}

/**
 * Records one approver's authenticated approval.
 *
 * The approver must be a governed human identity distinct from the subject's,
 * must currently hold the capability, and must have completed a fresh assertion
 * bound to this request's digest and revision. Two accounts held by the same
 * person share a principal and therefore cannot count as two approvers.
 */
export async function recordApproval(
  tx: Prisma.TransactionClient,
  input: {
    requestId: string;
    approverUserId: string;
    capability: AuthCapability;
    proofChallengeId: string;
    evidenceReference: string;
    now?: Date;
  },
): Promise<RecordedApproval> {
  const now = input.now ?? new Date();
  if (!input.evidenceReference || input.evidenceReference.trim().length === 0) {
    throw new RecoveryError(
      "EVIDENCE_REQUIRED",
      "An approver must record the evidence reference they verified.",
      400,
    );
  }

  const row = await lockRequest(tx, input.requestId);
  assertOpen(row, now);

  if (row.status !== "AWAITING_APPROVALS") {
    throw new RecoveryError("REQUEST_STATE", "This request is not awaiting approvals.", 409);
  }

  const requirements = approvalRequirements(row.operation);
  const requirement = requirements.find((entry) => entry.capability === input.capability);
  if (!requirement) {
    throw new RecoveryError(
      "CAPABILITY_NOT_APPLICABLE",
      "That capability does not apply to this recovery operation.",
      403,
    );
  }

  const approverPrincipalId = await principalForUser(tx, input.approverUserId);
  if (!approverPrincipalId) {
    throw new RecoveryError("APPROVER_UNBOUND", "The approver has no governed identity.", 403);
  }
  // The subject may never approve their own recovery, including through another
  // account: aliases share a principal.
  if (row.subjectPrincipalId && approverPrincipalId === row.subjectPrincipalId) {
    throw new RecoveryError(
      "SUBJECT_CANNOT_APPROVE",
      "The subject of a recovery request cannot approve it.",
      403,
    );
  }
  if (input.approverUserId === row.subjectUserId) {
    throw new RecoveryError(
      "SUBJECT_CANNOT_APPROVE",
      "The subject of a recovery request cannot approve it.",
      403,
    );
  }

  const held = await activeCapabilities(tx, approverPrincipalId, now);
  if (!held.has(input.capability)) {
    throw new RecoveryError("APPROVER_UNAUTHORIZED", "The approver does not hold that capability.", 403);
  }

  // One governed human may approve a request once per capability. The unique
  // index on (requestId, approverPrincipalId, capability) is the backstop; this
  // check turns the same condition into a coded refusal instead of surfacing a
  // database error, and it is what stops two accounts of one person from being
  // counted as two approvers.
  const duplicate = await tx.authRecoveryApproval.findFirst({
    where: {
      requestId: row.id,
      approverPrincipalId,
      capability: input.capability,
    },
    select: { id: true },
  });
  if (duplicate) {
    throw new RecoveryError(
      "APPROVAL_DUPLICATE",
      "This approver has already approved this request.",
      409,
    );
  }

  const challenge = await tx.webAuthnChallenge.findUnique({
    where: { id: input.proofChallengeId },
    select: { id: true, userId: true, purpose: true, consumedAt: true, actionDigest: true },
  });
  if (
    !challenge ||
    challenge.userId !== input.approverUserId ||
    challenge.purpose !== "RECOVERY_APPROVAL" ||
    challenge.consumedAt === null
  ) {
    throw new RecoveryError("APPROVAL_PROOF_INVALID", "The approval proof is not valid.", 400);
  }
  if (challenge.actionDigest !== approvalActionDigest(row.requestDigest, row.revision)) {
    throw new RecoveryError(
      "APPROVAL_PROOF_STALE",
      "The approval proof was issued for a different request revision.",
      409,
    );
  }

  const created = await tx.authRecoveryApproval.create({
    data: {
      requestId: row.id,
      requestRevision: row.revision,
      requestDigest: row.requestDigest,
      approverPrincipalId,
      approverUserId: input.approverUserId,
      capability: input.capability,
      proofChallengeId: input.proofChallengeId,
      proofExpiresAt: new Date(now.getTime() + RECOVERY_PROOF_LIFETIME_MS),
      evidenceReference: input.evidenceReference.trim(),
      createdAt: now,
    },
    select: { id: true },
  });

  const ready = await approvalsSatisfied(tx, row, requirements, now);
  if (ready) {
    await tx.authRecoveryRequest.update({
      where: { id: row.id },
      data: { status: "READY" },
    });
  }

  return { approvalId: created.id, ready };
}

async function approvalsSatisfied(
  tx: Prisma.TransactionClient,
  row: LockedRequest,
  requirements: readonly ApprovalRequirement[],
  now: Date,
): Promise<boolean> {
  for (const requirement of requirements) {
    const approvals = await tx.authRecoveryApproval.findMany({
      where: {
        requestId: row.id,
        capability: requirement.capability,
        consumedAt: null,
        requestRevision: row.revision,
        requestDigest: row.requestDigest,
        proofExpiresAt: { gt: now },
      },
      select: { approverPrincipalId: true },
    });
    const distinct = new Set(approvals.map((approval) => approval.approverPrincipalId));
    if (distinct.size < requirement.distinctApprovers) return false;
  }
  return true;
}

export interface ExecutedRecovery {
  requestId: string;
  status: "REAUTH_REQUIRED";
}

/**
 * Executes a READY request exactly once.
 *
 * Every approval is re-checked under the request lock: still unconsumed, still
 * inside its five-minute window, still bound to this revision, and the approver
 * must still hold the capability. An approver who lost authority between
 * approval and execution blocks the execution rather than being ignored.
 *
 * Execution never grants a financial permission, never bypasses readiness
 * evidence, never extends an elevation window, and never mints an elevation.
 */
export async function executeRecovery(
  tx: Prisma.TransactionClient,
  input: {
    requestId: string;
    /** Required for PRIVILEGED_PASSWORD_RESET and INCIDENT_RECOVERY. */
    newPasswordHash?: string;
    now?: Date;
  },
): Promise<ExecutedRecovery> {
  const now = input.now ?? new Date();
  const row = await lockRequest(tx, input.requestId);
  assertOpen(row, now);

  if (row.status !== "READY") {
    throw new RecoveryError("REQUEST_NOT_READY", "This request is not ready to execute.", 409);
  }

  // The approvals were given for one specific proposed authenticator, and that
  // authenticator is part of the digest they signed. Self-service revocation is
  // available to the subject at any time, so the candidate can be gone by the
  // time a READY request executes. Without this re-check the ceremony would
  // revoke every live factor, activate nothing, and still report a completed
  // replacement — leaving the subject with no factor at all and consuming the
  // approvals that authorised the factor they no longer have.
  //
  // Refusing here writes nothing, so the request stays READY with its approvals
  // unconsumed and every credential, session and elevation untouched. The
  // request content is immutable, so it can never be re-pointed at a new
  // candidate; it expires and a fresh request must be opened.
  if (row.operation !== "PRIVILEGED_PASSWORD_RESET" && row.candidateCredentialId) {
    const candidate = await tx.webAuthnCredential.findUnique({
      where: { credentialId: row.candidateCredentialId },
      select: {
        userId: true,
        status: true,
        revokedAt: true,
        publicKey: true,
        rpId: true,
        environment: true,
      },
    });
    if (
      !candidate ||
      candidate.userId !== row.subjectUserId ||
      candidate.status !== "PENDING" ||
      candidate.revokedAt !== null ||
      candidate.publicKey !== row.candidatePublicKey ||
      candidate.rpId !== row.candidateRpId ||
      candidate.environment !== row.candidateEnvironment
    ) {
      throw new RecoveryError(
        "CANDIDATE_UNAVAILABLE",
        "The proposed replacement passkey is no longer available.",
        409,
      );
    }
  }

  const requirements = approvalRequirements(row.operation);
  if (!(await approvalsSatisfied(tx, row, requirements, now))) {
    throw new RecoveryError(
      "APPROVALS_INSUFFICIENT",
      "The required approvals are no longer valid.",
      409,
    );
  }

  // Re-check each approver's current authority and consume the approvals once.
  const approvals = await tx.authRecoveryApproval.findMany({
    where: { requestId: row.id, consumedAt: null },
    select: { id: true, approverPrincipalId: true, approverUserId: true, capability: true },
  });
  for (const approval of approvals) {
    if (row.subjectPrincipalId && approval.approverPrincipalId === row.subjectPrincipalId) {
      throw new RecoveryError("SUBJECT_CANNOT_APPROVE", "The subject cannot approve their recovery.", 403);
    }
    const held = await activeCapabilities(tx, approval.approverPrincipalId, now);
    if (!held.has(approval.capability)) {
      throw new RecoveryError(
        "APPROVER_REVOKED",
        "An approver no longer holds the required capability.",
        409,
      );
    }
  }

  const consumed = await tx.authRecoveryApproval.updateMany({
    where: { requestId: row.id, consumedAt: null },
    data: { consumedAt: now },
  });
  if (consumed.count !== approvals.length) {
    throw new RecoveryError("APPROVAL_RACE", "An approval was consumed concurrently.", 409);
  }

  const needsPassword = row.operation !== "FACTOR_REPLACEMENT";
  if (needsPassword) {
    if (!input.newPasswordHash) {
      throw new RecoveryError(
        "PASSWORD_REQUIRED",
        "A new password hash is required for this operation.",
        400,
      );
    }
    await tx.user.update({
      where: { id: row.subjectUserId },
      data: {
        passwordHash: input.newPasswordHash,
        // A reset token issued before the recovery must not survive it. Without
        // this, whoever held an outstanding token could set the password again
        // after the governed recovery had already closed the account, which
        // would make the recovery a way in rather than a way back.
        passwordResetToken: null,
        passwordResetExpires: null,
        // Advancing both epochs ends every session and every elevation issued
        // before the recovery, without granting anything new.
        sessionEpoch: { increment: 1 },
        authRecoveryEpoch: { increment: 1 },
      },
    });
  } else {
    await tx.user.update({
      where: { id: row.subjectUserId },
      data: {
        authRecoveryEpoch: { increment: 1 },
        passwordResetToken: null,
        passwordResetExpires: null,
      },
    });
  }

  if (row.operation !== "PRIVILEGED_PASSWORD_RESET" && row.candidateCredentialId) {
    // Activate only the approved candidate; every other factor loses authority.
    await tx.webAuthnCredential.updateMany({
      where: { userId: row.subjectUserId, status: "ACTIVE", revokedAt: null },
      data: { revokedAt: now, revokedReason: "RECOVERY_FACTOR_REPLACEMENT" },
    });
    const activated = await tx.webAuthnCredential.updateMany({
      where: {
        userId: row.subjectUserId,
        credentialId: row.candidateCredentialId,
        status: "PENDING",
        revokedAt: null,
      },
      data: { status: "ACTIVE", activatedAt: now },
    });
    // The revocations above have already happened inside this transaction. If
    // the approved candidate did not activate, the subject would be left with no
    // factor at all, so the ceremony fails and rolls those revocations back
    // rather than reporting a completed replacement.
    if (activated.count !== 1) {
      throw new RecoveryError(
        "CANDIDATE_UNAVAILABLE",
        "The proposed replacement passkey is no longer available.",
        409,
      );
    }
  }

  await revokeAllElevations(tx, row.subjectUserId, "RECOVERY_EXECUTED");
  await revokeAllAuthSessions(tx, row.subjectUserId, "RECOVERY_EXECUTED");
  await tx.webAuthnChallenge.updateMany({
    where: { userId: row.subjectUserId, consumedAt: null, supersededAt: null },
    data: { supersededAt: now },
  });

  // Forward-only: READY -> EXECUTED -> REAUTH_REQUIRED. The database trigger
  // refuses an EXECUTED transition from anything but READY.
  await tx.authRecoveryRequest.update({
    where: { id: row.id },
    data: { status: "EXECUTED", executedAt: now },
  });
  await tx.authRecoveryRequest.update({
    where: { id: row.id },
    data: { status: "REAUTH_REQUIRED" },
  });

  return { requestId: row.id, status: "REAUTH_REQUIRED" };
}

/**
 * Moves a request to a terminal state. Terminal states are irreversible.
 */
export async function closeRecoveryRequest(
  tx: Prisma.TransactionClient,
  input: { requestId: string; status: RecoveryTerminalStatus; now?: Date },
): Promise<void> {
  const now = input.now ?? new Date();
  const row = await lockRequest(tx, input.requestId);
  if (["REJECTED", "CANCELLED", "EXPIRED", "CLOSED"].includes(row.status)) {
    throw new RecoveryError("REQUEST_TERMINAL", "This recovery request is already closed.", 409);
  }
  await tx.authRecoveryRequest.update({
    where: { id: row.id },
    data: { status: input.status, closedAt: now },
  });
}
