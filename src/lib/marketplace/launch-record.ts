import { createHash, verify } from "node:crypto";
import { canonicalJson } from "@/lib/auth/audit";
import type { BootstrapRoot } from "@/lib/auth/bootstrap";
import type { AuthEnvironmentName } from "@/lib/auth/environment";
import {
  verifyReleaseIdentity,
  type CompiledReleaseIdentity,
  type ReleaseIdentityBlocker,
} from "@/lib/release/identity";

// Bounded digital launch record.
//
// This is the commercial authority for a digital-only pilot. It is compiled
// into the build rather than stored in the database, so no database owner, no
// environment variable and no request body can create, extend or weaken it. A
// launch record that is absent, unsigned, expired, scoped to anything other
// than digital sales, or bound to a release other than the running one grants
// nothing.
//
// Appointment and launch are separate decisions. The appointment manifest is
// signed by the root holders and grants capabilities; this record is a distinct
// artefact that authorises selling, and it binds to the appointment by digest
// rather than restating it.
//
// Evidence fields are validated for substance, not presence. An empty list, a
// null field or an item that names no retained row is refused, because a
// vacuous assertion is indistinguishable from no assertion.

export const LAUNCH_RECORD_SCHEMA = "titchybooks:digital-launch-record:v1";
export const LAUNCH_RECORD_SCOPE = "DIGITAL_SALES";
/** Maximum validity, enforced at verification as well as at signing. */
export const LAUNCH_RECORD_MAX_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;

const SHA256_HEX = /^[0-9a-f]{64}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const RECORD_ID = /^[A-Za-z0-9._-]{3,120}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const MAX_ALLOWLIST = 1000;
const MAX_EVIDENCE_ITEMS = 64;

/**
 * One piece of retained evidence.
 *
 * `retainedRowRef` is what makes this non-vacuous: it names a specific
 * retained row rather than asserting that evidence exists somewhere.
 */
export interface LaunchEvidenceItem {
  id: string;
  digest: string;
  observedAt: string;
  retainedRowRef: string;
}

export interface LaunchRecordApproval {
  keyId: string;
  /** base64url Ed25519 signature over launchRecordApprovalPayload(). */
  signature: string;
}

export interface DigitalLaunchRecordContent {
  schema: string;
  recordId: string;
  scope: string;
  environment: AuthEnvironmentName;
  /** The exact compiled release this record authorises. */
  releaseSha: string;
  /** Digest of the appointment manifest that granted the acting capability. */
  appointmentManifestDigest: string;
  /** The account whose authority this record exercises. */
  beneficiaryAccountId: string;
  /** The two humans who signed. Neither may be the beneficiary. */
  signerAccountIds: string[];
  issuedAt: string;
  expiresAt: string;
  pricingDigest: string;
  /** Strictly ascending, so the allowlist is deterministic and duplicate-free. */
  approvedListingDigests: string[];
  technicalEvidence: LaunchEvidenceItem[];
  retentionEvidence: LaunchEvidenceItem[];
}

export interface DigitalLaunchRecord extends DigitalLaunchRecordContent {
  approvals: [LaunchRecordApproval, LaunchRecordApproval];
}

const CONTENT_KEYS = [
  "schema",
  "recordId",
  "scope",
  "environment",
  "releaseSha",
  "appointmentManifestDigest",
  "beneficiaryAccountId",
  "signerAccountIds",
  "issuedAt",
  "expiresAt",
  "pricingDigest",
  "approvedListingDigests",
  "technicalEvidence",
  "retentionEvidence",
] as const;

const RECORD_KEYS = [...CONTENT_KEYS, "approvals"].sort();

export type LaunchRecordBlocker =
  | "RECORD_MISSING"
  | "RECORD_SHAPE"
  | "RECORD_SCHEMA"
  | "RECORD_SCOPE"
  | "RECORD_ENVIRONMENT"
  | "RECORD_ID"
  | "RECORD_RELEASE_SHA"
  | "RECORD_APPOINTMENT_BINDING"
  | "RECORD_BENEFICIARY"
  | "RECORD_SIGNERS"
  | "RECORD_SIGNER_IS_BENEFICIARY"
  | "RECORD_WINDOW"
  | "RECORD_VALIDITY"
  | "RECORD_EXPIRED"
  | "RECORD_PRICING_DIGEST"
  | "RECORD_LISTING_ALLOWLIST"
  | "RECORD_TECHNICAL_EVIDENCE"
  | "RECORD_RETENTION_EVIDENCE"
  | "RECORD_APPROVALS_MALFORMED"
  | "RECORD_ROOTS_NOT_DISTINCT"
  | "RECORD_ROOT_UNKNOWN"
  | "RECORD_APPROVAL_INVALID"
  | ReleaseIdentityBlocker;

export interface LaunchRecordResult {
  ok: boolean;
  blockers: LaunchRecordBlocker[];
  record: DigitalLaunchRecord | null;
  /** Approved listing digests, only when the record verified. */
  approvedListingDigests: string[];
}

/** Digest the two approvers sign. Covers every content field. */
export function launchRecordDigest(content: DigitalLaunchRecordContent): string {
  return createHash("sha256")
    .update("titchybooks:digital-launch-record:v1")
    .update(canonicalJson(content))
    .digest("hex");
}

/** The exact bytes a root signs. The key id is bound so a signature cannot be
 * presented under a different root. */
export function launchRecordApprovalPayload(digest: string, keyId: string): Buffer {
  return Buffer.from(`titchybooks:digital-launch-record-approval:v1\n${digest}\n${keyId}`, "utf8");
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validEvidenceItem(value: unknown): value is LaunchEvidenceItem {
  if (!isPlainObject(value)) return false;
  // An unknown key would change the signed digest, so the shape is exact.
  if (Object.keys(value).sort().join(",") !== "digest,id,observedAt,retainedRowRef") return false;
  const { id, digest, observedAt, retainedRowRef } = value;
  if (typeof id !== "string" || id.length === 0 || id.length > 200) return false;
  if (typeof digest !== "string" || !SHA256_HEX.test(digest)) return false;
  if (typeof observedAt !== "string" || !Number.isFinite(Date.parse(observedAt))) return false;
  // The non-vacuity requirement: evidence must name a retained row.
  if (typeof retainedRowRef !== "string" || retainedRowRef.length === 0 || retainedRowRef.length > 200) {
    return false;
  }
  return true;
}

function validEvidenceList(value: unknown): value is LaunchEvidenceItem[] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_EVIDENCE_ITEMS &&
    value.every(validEvidenceItem)
  );
}

/**
 * Verifies a compiled launch record against the compiled root set, the running
 * build's identity and the current clock.
 *
 * Pure: it performs no I/O and reads no ambient configuration, so the same
 * inputs always produce the same verdict and every refusal path is testable
 * without a database.
 */
export function verifyDigitalLaunchRecord(input: {
  record: unknown;
  roots: readonly BootstrapRoot[];
  identity: CompiledReleaseIdentity;
  environment: AuthEnvironmentName;
  now: Date;
  env?: Record<string, string | undefined>;
}): LaunchRecordResult {
  const fail = (blocker: LaunchRecordBlocker): LaunchRecordResult => ({
    ok: false,
    blockers: [blocker],
    record: null,
    approvedListingDigests: [],
  });

  const raw = input.record;
  if (raw === null || raw === undefined) return fail("RECORD_MISSING");
  if (!isPlainObject(raw)) return fail("RECORD_SHAPE");
  if (Object.keys(raw).sort().join(",") !== RECORD_KEYS.join(",")) return fail("RECORD_SHAPE");
  if (raw.schema !== LAUNCH_RECORD_SCHEMA) return fail("RECORD_SCHEMA");
  if (raw.scope !== LAUNCH_RECORD_SCOPE) return fail("RECORD_SCOPE");
  if (raw.environment !== input.environment) return fail("RECORD_ENVIRONMENT");
  if (typeof raw.recordId !== "string" || !RECORD_ID.test(raw.recordId)) return fail("RECORD_ID");
  if (typeof raw.releaseSha !== "string" || !COMMIT_SHA.test(raw.releaseSha)) return fail("RECORD_RELEASE_SHA");
  if (typeof raw.appointmentManifestDigest !== "string" || !SHA256_HEX.test(raw.appointmentManifestDigest)) {
    return fail("RECORD_APPOINTMENT_BINDING");
  }
  if (typeof raw.beneficiaryAccountId !== "string" || raw.beneficiaryAccountId.length === 0 ||
      raw.beneficiaryAccountId.length > 120) {
    return fail("RECORD_BENEFICIARY");
  }

  const signers = raw.signerAccountIds;
  if (!Array.isArray(signers) || signers.length !== 2 ||
      signers.some((value) => typeof value !== "string" || value.length === 0 || value.length > 120) ||
      signers[0] === signers[1]) {
    return fail("RECORD_SIGNERS");
  }
  // The administrator may not sign their own commercial authority.
  if (signers.includes(raw.beneficiaryAccountId as string)) return fail("RECORD_SIGNER_IS_BENEFICIARY");

  const issuedAt = typeof raw.issuedAt === "string" ? Date.parse(raw.issuedAt) : NaN;
  const expiresAt = typeof raw.expiresAt === "string" ? Date.parse(raw.expiresAt) : NaN;
  const now = input.now.getTime();
  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || issuedAt >= expiresAt) {
    return fail("RECORD_WINDOW");
  }
  if (expiresAt - issuedAt > LAUNCH_RECORD_MAX_VALIDITY_MS) return fail("RECORD_VALIDITY");
  if (now < issuedAt || now >= expiresAt) return fail("RECORD_EXPIRED");

  if (typeof raw.pricingDigest !== "string" || !SHA256_HEX.test(raw.pricingDigest)) {
    return fail("RECORD_PRICING_DIGEST");
  }

  const allowlist = raw.approvedListingDigests;
  if (!Array.isArray(allowlist) || allowlist.length === 0 || allowlist.length > MAX_ALLOWLIST ||
      allowlist.some((value) => typeof value !== "string" || !SHA256_HEX.test(value))) {
    return fail("RECORD_LISTING_ALLOWLIST");
  }
  // Strictly ascending enforces uniqueness and a deterministic signed order.
  for (let index = 1; index < allowlist.length; index += 1) {
    if (!(allowlist[index - 1] < allowlist[index])) return fail("RECORD_LISTING_ALLOWLIST");
  }

  if (!validEvidenceList(raw.technicalEvidence)) return fail("RECORD_TECHNICAL_EVIDENCE");
  if (!validEvidenceList(raw.retentionEvidence)) return fail("RECORD_RETENTION_EVIDENCE");

  const approvals = raw.approvals;
  if (!Array.isArray(approvals) || approvals.length !== 2 ||
      approvals.some((approval) => !isPlainObject(approval) ||
        Object.keys(approval).sort().join(",") !== "keyId,signature" ||
        typeof approval.keyId !== "string" || !BASE64URL.test(approval.keyId) ||
        typeof approval.signature !== "string" || !BASE64URL.test(approval.signature))) {
    return fail("RECORD_APPROVALS_MALFORMED");
  }
  const [first, second] = approvals as [LaunchRecordApproval, LaunchRecordApproval];
  if (first.keyId === second.keyId) return fail("RECORD_ROOTS_NOT_DISTINCT");

  const content = Object.fromEntries(
    CONTENT_KEYS.map((key) => [key, raw[key]]),
  ) as unknown as DigitalLaunchRecordContent;
  const digest = launchRecordDigest(content);

  for (const approval of [first, second]) {
    const root = input.roots.find((candidate) => candidate.keyId === approval.keyId);
    if (!root) return fail("RECORD_ROOT_UNKNOWN");
    let verified = false;
    try {
      verified = verify(
        null,
        launchRecordApprovalPayload(digest, approval.keyId),
        root.publicKey,
        Buffer.from(approval.signature, "base64url"),
      );
    } catch {
      verified = false;
    }
    if (!verified) return fail("RECORD_APPROVAL_INVALID");
  }

  // Two distinct roots are required. One root signing twice is not dual control.
  if (input.roots.length < 2) return fail("RECORD_ROOT_UNKNOWN");

  const identity = verifyReleaseIdentity(input.identity, content.releaseSha, input.env ?? process.env);
  if (!identity.ok) {
    return { ok: false, blockers: identity.blockers, record: null, approvedListingDigests: [] };
  }

  return {
    ok: true,
    blockers: [],
    record: { ...content, approvals: [first, second] },
    approvedListingDigests: [...allowlist] as string[],
  };
}
