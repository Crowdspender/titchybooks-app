import type { Prisma } from "@prisma/client";
import { configuredBootstrapRoots } from "@/lib/auth/bootstrap";
import { resolveAuthEnvironment } from "@/lib/auth/environment";
import { compiledReleaseIdentity } from "@/lib/release/identity";
import compiledRecord from "./launch-record.compiled.json";
import type { ReadinessAuthorityBlocker, ScopedReadinessGate } from "./readiness-authority";
import type { ReadinessScope } from "./readiness-policy";
import {
  verifyDigitalLaunchRecord,
  type DigitalLaunchRecord,
  type LaunchRecordBlocker,
} from "./launch-record";

// Runtime side of the digital launch record.
//
// The compiled record is the only source of commercial authority. This module
// loads it, verifies it against the compiled root set and the running build's
// identity, and proves that the evidence it cites actually exists as retained
// rows. Nothing here can be satisfied by a request, an environment flag or a
// database value: an absent, unsigned, expired or mismatched record yields no
// authority at all.

/**
 * Tables a launch record may cite as retained evidence.
 *
 * A fixed map, never dynamic SQL: the reference names one of these relations
 * and an id, and the id is bound as a parameter.
 */
const EVIDENCE_TABLES: Readonly<Record<string, string>> = Object.freeze({
  SecurityAuditEvent: '"SecurityAuditEvent"',
  AuthBootstrapManifest: '"AuthBootstrapManifest"',
  ReadinessPolicyVersion: '"ReadinessPolicyVersion"',
  AuthGrant: '"AuthGrant"',
  WebAuthnCredential: '"WebAuthnCredential"',
});

export interface LaunchAuthorityState {
  verified: boolean;
  blockers: LaunchRecordBlocker[];
  record: DigitalLaunchRecord | null;
  approvedListingDigests: string[];
}

const REFUSAL: LaunchAuthorityState = Object.freeze({
  verified: false,
  blockers: [],
  record: null,
  approvedListingDigests: [],
});

/**
 * Loads and verifies the compiled launch record.
 *
 * An undeclared environment, an unconfigured root set or an unpopulated record
 * all yield no authority. Two distinct roots are required before any signature
 * is even attempted.
 */
export function loadDigitalLaunchAuthority(
  now: Date = new Date(),
  env: Record<string, string | undefined> = process.env,
): LaunchAuthorityState {
  const environment = resolveAuthEnvironment(env);
  if (!environment) return REFUSAL;

  const roots = configuredBootstrapRoots(environment, env);
  if (roots.length < 2) return REFUSAL;

  const result = verifyDigitalLaunchRecord({
    record: compiledRecord,
    roots,
    identity: compiledReleaseIdentity(),
    environment,
    now,
    env,
  });

  return {
    verified: result.ok,
    blockers: result.blockers,
    record: result.record,
    approvedListingDigests: result.approvedListingDigests,
  };
}

export function parseRetainedRowRef(ref: string): { table: string; id: string } | null {
  const separator = ref.indexOf(":");
  if (separator <= 0 || separator === ref.length - 1) return null;
  const table = ref.slice(0, separator);
  const id = ref.slice(separator + 1);
  if (!(table in EVIDENCE_TABLES)) return null;
  if (id.length === 0 || id.length > 200) return null;
  return { table, id };
}

/**
 * Proves that every evidence item the record cites resolves to a retained row.
 *
 * This is what stops an evidence assertion from being satisfied by an empty
 * table: a reference that names no row fails, and so does one that names a
 * table outside the reviewed allowlist.
 */
export async function verifyRetainedEvidence(
  tx: Prisma.TransactionClient,
  record: DigitalLaunchRecord,
): Promise<{ ok: boolean; missing: string[] }> {
  const missing: string[] = [];
  const items = [...record.technicalEvidence, ...record.retentionEvidence];

  for (const item of items) {
    const parsed = parseRetainedRowRef(item.retainedRowRef);
    if (!parsed) {
      missing.push(item.retainedRowRef);
      continue;
    }
    // The relation name comes only from the frozen map above; the id is bound.
    const relation = EVIDENCE_TABLES[parsed.table] as string;
    const rows = await tx.$queryRawUnsafe<Array<{ id: string }>>(
      `SELECT "id" FROM public.${relation} WHERE "id" = $1 LIMIT 1`,
      parsed.id,
    );
    if (rows.length !== 1) missing.push(item.retainedRowRef);
  }

  return { ok: missing.length === 0, missing };
}

export interface DigitalLaunchEvidence {
  /** A verified, unexpired, correctly scoped record bound to this build. */
  authorityVerified: boolean;
  /** Every cited evidence row resolves to a retained row. */
  retentionVerified: boolean;
  /** The record's pricing digest matches the configuration being admitted. */
  commercialConfigurationApproved: boolean;
  approvedListingDigests: string[];
  blockers: LaunchRecordBlocker[];
}

/**
 * The evidence the admission gate consumes.
 *
 * Every field defaults to false. There is no path here that produces `true`
 * without a verified record, retained evidence rows and a matching pricing
 * digest.
 */
export async function digitalLaunchEvidence(
  tx: Prisma.TransactionClient,
  input: { now?: Date; currentPricingDigest?: string | null } = {},
): Promise<DigitalLaunchEvidence> {
  const authority = loadDigitalLaunchAuthority(input.now ?? new Date());

  if (!authority.verified || !authority.record) {
    return {
      authorityVerified: false,
      retentionVerified: false,
      commercialConfigurationApproved: false,
      approvedListingDigests: [],
      blockers: authority.blockers,
    };
  }

  const retained = await verifyRetainedEvidence(tx, authority.record);
  const pricingDigest = input.currentPricingDigest ?? null;

  return {
    authorityVerified: true,
    retentionVerified: retained.ok,
    // An absent configuration cannot be approved: there is nothing to compare.
    commercialConfigurationApproved:
      pricingDigest !== null && pricingDigest === authority.record.pricingDigest,
    approvedListingDigests: authority.approvedListingDigests,
    blockers: authority.blockers,
  };
}

/**
 * The scopes this build lets the launch record authorise.
 *
 * This is the replacement for the multi-party custody authority, not a second
 * authority alongside it. For the scopes named here the compiled record IS the
 * scoped readiness authority; every other scope keeps the custody path, which
 * this build does not configure, so those scopes stay refused. Physical sales
 * and production fulfilment are therefore refused structurally rather than
 * incidentally, and no launch record can open them.
 */
export const LAUNCH_AUTHORIZED_SCOPES: readonly ReadinessScope[] = Object.freeze(["DIGITAL_SALES"]);

/**
 * The digital scope gate.
 *
 * This is what `readiness-admission` uses in place of `evaluateScopedReadiness`
 * for an authorised scope. It admits only when the record itself verified
 * against the compiled roots, the running build's release identity and the
 * clock; every cited evidence row resolved to a retained row; the record's
 * pricing digest equals the digest of the configuration being admitted; and,
 * when the caller names listings, every named listing is on the record's
 * approved allowlist.
 *
 * `listingDigests` is optional only because a scope hint names no listing. A
 * sale path must always supply it; supplying an empty list is refused.
 */
export function digitalScopeGate(
  launch: DigitalLaunchEvidence,
  listingDigests?: readonly string[],
): ScopedReadinessGate {
  const blockers: ReadinessAuthorityBlocker[] = [];
  if (!launch.authorityVerified) blockers.push("TRUST_UNAVAILABLE");
  else {
    if (!launch.retentionVerified) blockers.push("TECHNICAL_EVIDENCE_REJECTED");
    if (!launch.commercialConfigurationApproved) blockers.push("POLICY_CHANGED");
  }
  if (listingDigests !== undefined) {
    const approved = new Set(launch.approvedListingDigests);
    if (listingDigests.length === 0 || !listingDigests.every((digest) => approved.has(digest))) {
      blockers.push("APPROVAL_MISSING");
    }
  }
  return { ready: blockers.length === 0, blockers };
}
