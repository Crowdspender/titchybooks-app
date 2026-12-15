import { createHash, createPublicKey, verify, type KeyObject } from "crypto";
import type { Prisma } from "@prisma/client";
import { canonicalJson, recordSecurityAuditEvent } from "./audit";
import { AUTH_CAPABILITIES, revokeExpiredGrants, type AuthCapability } from "./capabilities";
import {
  resolveWebAuthnConfig,
  type AuthEnvironmentName,
  type WebAuthnEnvironmentConfig,
} from "./environment";
import { MAX_ACTIVE_CREDENTIALS } from "./webauthn";

// Governed bootstrap.
//
// Initial privileged enrollment and every permission grant originate here and
// nowhere else. A password-authenticated registration ceremony can only create a
// PENDING, powerless credential; activation requires a manifest that binds human
// identities, aliases, actual public keys, RP/environment and explicit
// capabilities, and that carries two independent approvals verified under
// externally governed public roots.
//
// Neither an ADMIN nor a request payload can choose those roots or self-approve
// a registration: the roots are read from environment configuration only, and an
// unconfigured environment refuses every approval. Production roots are
// deliberately absent from this repository, so nothing here can create governed
// privilege locally.
//
// Dual control governs initial privilege grants only. It is not a blanket
// two-person rule for ordinary financial actions, and a bootstrap approval never
// satisfies a financial capability, readiness evidence, or an elevation window.

export class BootstrapError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 403) {
    super(message);
    this.name = "BootstrapError";
    this.code = code;
    this.status = status;
  }
}

/** One externally governed approval root. */
export interface BootstrapRoot {
  keyId: string;
  publicKey: KeyObject;
}

const KEY_ID_PATTERN = /^[A-Za-z0-9._-]{3,64}$/;

/**
 * The approval roots configured for one environment.
 *
 * The value is a comma-separated list of `keyId:base64url(SPKI DER)` entries.
 * Only Ed25519 roots are accepted, so a signature cannot be downgraded to a
 * weaker or ambiguous scheme. An unset, malformed or incomplete value returns an
 * empty list, which every caller must treat as "no approvals can be verified"
 * rather than as a default.
 */
export function configuredBootstrapRoots(
  environment: AuthEnvironmentName,
  env: Record<string, string | undefined> = process.env,
): BootstrapRoot[] {
  const raw = env[`AUTH_BOOTSTRAP_ROOTS_${environment}`];
  if (!raw) return [];

  const roots: BootstrapRoot[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(",")) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const separator = trimmed.indexOf(":");
    if (separator <= 0) return [];
    const keyId = trimmed.slice(0, separator);
    const encoded = trimmed.slice(separator + 1);
    if (!KEY_ID_PATTERN.test(keyId) || seen.has(keyId)) return [];
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return [];

    let publicKey: KeyObject;
    try {
      publicKey = createPublicKey({
        key: Buffer.from(encoded, "base64url"),
        format: "der",
        type: "spki",
      });
    } catch {
      return [];
    }
    if (publicKey.asymmetricKeyType !== "ed25519") return [];

    seen.add(keyId);
    roots.push({ keyId, publicKey });
  }
  return roots;
}

/** Digest of a stored credential public key, so a manifest binds the actual key. */
export function publicKeyDigest(publicKey: string): string {
  return createHash("sha256")
    .update("titchybooks:webauthn-public-key:v1")
    .update(publicKey)
    .digest("hex");
}

export interface BootstrapCredentialBinding {
  accountId: string;
  /** base64url credential id, exactly as stored. */
  credentialId: string;
  /** publicKeyDigest() of the stored COSE public key. */
  publicKeyDigest: string;
  rpId: string;
  environment: AuthEnvironmentName;
}

export interface BootstrapCapabilityBinding {
  capability: AuthCapability;
  /** ISO-8601 instant, or null for an open-ended grant. */
  expiresAt: string | null;
}

export interface BootstrapPrincipalBinding {
  /** Governed human identity. Aliases of one person must share one principal. */
  displayName: string;
  accounts: string[];
  credentials: BootstrapCredentialBinding[];
  capabilities: BootstrapCapabilityBinding[];
}

export interface BootstrapManifestContent {
  environment: AuthEnvironmentName;
  revision: number;
  rpId: string;
  origins: string[];
  principals: BootstrapPrincipalBinding[];
}

export function bootstrapManifestDigest(content: BootstrapManifestContent): string {
  return createHash("sha256")
    .update("titchybooks:auth-bootstrap-manifest:v1")
    .update(canonicalJson(content))
    .digest("hex");
}

export interface BootstrapApprovalDigestInput {
  environment: AuthEnvironmentName;
  revision: number;
  manifestDigest: string;
}

/**
 * The digest both approvers sign. It binds the environment and revision as well
 * as the manifest content, so an approval cannot be replayed into another
 * environment or another revision.
 */
export function bootstrapApprovalDigest(input: BootstrapApprovalDigestInput): string {
  return createHash("sha256")
    .update("titchybooks:auth-bootstrap-approval:v1")
    .update(canonicalJson(input))
    .digest("hex");
}

/** The exact bytes a root signs. The key id is included so a signature cannot be
 * presented under a different root. */
export function bootstrapApprovalPayload(digest: string, keyId: string): Buffer {
  return Buffer.from(`titchybooks:auth-bootstrap-approval:v1\n${digest}\n${keyId}`, "utf8");
}

// Separation of duties. A recovery approver may not also hold financial
// authority, and incident authority is recovery-only and must never be combined
// with anything else or with itself.
const RECOVERY_APPROVAL_CAPABILITIES: readonly AuthCapability[] = [
  "ACCOUNT_RECOVERY_APPROVAL",
  "FACTOR_REPLACEMENT_APPROVAL",
];
const INCIDENT_CAPABILITIES: readonly AuthCapability[] = [
  "INCIDENT_OWNER_APPROVAL",
  "INCIDENT_SECURITY_APPROVAL",
];
const FINANCIAL_CAPABILITIES: readonly AuthCapability[] = [
  "FINANCIAL_APPROVAL",
  "FINANCIAL_EXECUTION",
  "PRICING_MANAGE",
  "PRICING_APPROVE",
  "ORDER_ADMINISTRATION",
];

function overlaps(
  held: readonly AuthCapability[],
  group: readonly AuthCapability[],
): boolean {
  return held.some((capability) => group.includes(capability));
}

/**
 * Validates manifest content against the environment configuration.
 *
 * Applicability is server-owned: labels or comments in a payload never decide
 * what a manifest may bind. Everything here is refused rather than coerced.
 */
export function assertBootstrapContent(
  content: BootstrapManifestContent,
  config: WebAuthnEnvironmentConfig,
  now: Date = new Date(),
): void {
  if (content.environment !== config.environment) {
    throw new BootstrapError(
      "MANIFEST_ENVIRONMENT",
      "The manifest does not belong to this environment.",
    );
  }
  if (content.rpId !== config.rpId) {
    throw new BootstrapError("MANIFEST_RP", "The manifest names an RP this environment does not use.");
  }
  const origins = [...content.origins].sort();
  const configured = [...config.origins].sort();
  if (origins.length !== configured.length || origins.some((value, index) => value !== configured[index])) {
    throw new BootstrapError(
      "MANIFEST_ORIGINS",
      "The manifest origins do not match this environment's configured origins.",
    );
  }
  if (!Number.isInteger(content.revision) || content.revision < 1) {
    throw new BootstrapError("MANIFEST_REVISION", "A manifest revision must be a positive integer.", 400);
  }
  if (content.principals.length === 0) {
    throw new BootstrapError("MANIFEST_EMPTY", "A manifest must bind at least one governed identity.", 400);
  }

  const accounts = new Set<string>();
  const credentials = new Set<string>();

  for (const principal of content.principals) {
    if (principal.displayName.trim().length === 0 || principal.displayName.length > 200) {
      throw new BootstrapError("PRINCIPAL_NAME", "A governed identity needs a display name.", 400);
    }
    if (principal.accounts.length === 0) {
      throw new BootstrapError("PRINCIPAL_ACCOUNTS", "A governed identity must bind at least one account.", 400);
    }

    for (const accountId of principal.accounts) {
      if (typeof accountId !== "string" || accountId.length === 0) {
        throw new BootstrapError("PRINCIPAL_ACCOUNTS", "An account binding is required.", 400);
      }
      // One account belongs to at most one governed human identity, so two
      // accounts held by one person can never count as two approvers.
      if (accounts.has(accountId)) {
        throw new BootstrapError(
          "ACCOUNT_REPEATED",
          "An account may be bound to only one governed identity in a manifest.",
        );
      }
      accounts.add(accountId);
    }

    for (const credential of principal.credentials) {
      if (!principal.accounts.includes(credential.accountId)) {
        throw new BootstrapError(
          "CREDENTIAL_ACCOUNT",
          "A credential must belong to an account this identity binds.",
        );
      }
      if (credential.rpId !== content.rpId || credential.environment !== content.environment) {
        throw new BootstrapError(
          "CREDENTIAL_ENVIRONMENT",
          "A credential must be bound to this environment's RP.",
        );
      }
      if (!/^[A-Za-z0-9_-]+$/.test(credential.credentialId)) {
        throw new BootstrapError("CREDENTIAL_ID", "A credential id must be base64url.", 400);
      }
      if (!/^[0-9a-f]{64}$/.test(credential.publicKeyDigest)) {
        throw new BootstrapError("CREDENTIAL_KEY", "A credential public key digest is required.", 400);
      }
      if (credentials.has(credential.credentialId)) {
        throw new BootstrapError("CREDENTIAL_REPEATED", "A credential may be bound only once.");
      }
      credentials.add(credential.credentialId);
    }

    const held: AuthCapability[] = [];
    for (const binding of principal.capabilities) {
      if (!(AUTH_CAPABILITIES as readonly string[]).includes(binding.capability)) {
        throw new BootstrapError("CAPABILITY_UNKNOWN", "That capability does not exist.", 400);
      }
      if (held.includes(binding.capability)) {
        throw new BootstrapError("CAPABILITY_REPEATED", "A capability may be granted once per identity.");
      }
      if (binding.expiresAt !== null) {
        const expiresAt = new Date(binding.expiresAt);
        if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= now.getTime()) {
          throw new BootstrapError(
            "CAPABILITY_EXPIRY",
            "A capability validity must be a future instant.",
            400,
          );
        }
      }
      held.push(binding.capability);
    }

    assertCapabilitySeparation(held);
  }
}

/** Strict incident/financial capability separation.
 *
 * Shared by the incremental manifest check and by `assertResultingAuthority`,
 * which folds already-active grants into the same rule. The incident test is
 * `held.length > 1` rather than `held.length > INCIDENT_CAPABILITIES.length`:
 * a single incident capability is recovery-only and may never be combined with
 * anything, including another incident capability, so an incident authority
 * cannot accumulate the rest of the incident set one manifest at a time. */
function assertCapabilitySeparation(held: readonly AuthCapability[]): void {
  if (overlaps(held, INCIDENT_CAPABILITIES) && held.length > 1) {
    throw new BootstrapError(
      "INCIDENT_SEPARATION",
      "Incident authority is recovery-only and may not be combined with another capability.",
    );
  }
  if (held.includes("INCIDENT_OWNER_APPROVAL") && held.includes("INCIDENT_SECURITY_APPROVAL")) {
    throw new BootstrapError(
      "INCIDENT_SEPARATION",
      "Incident owner and incident security authority must be held by different identities.",
    );
  }
  if (overlaps(held, RECOVERY_APPROVAL_CAPABILITIES) && overlaps(held, FINANCIAL_CAPABILITIES)) {
    throw new BootstrapError(
      "APPROVAL_SEPARATION",
      "A recovery approver may not also hold financial or pricing authority.",
    );
  }
}

/**
 * Validate the resulting authority, not just this manifest's incremental list.
 *
 * A manifest can be internally consistent and still produce an identity that
 * breaks separation, because the accounts it names may already hold grants from
 * an earlier revision. This folds every already-active grant into the same
 * separation rule, and it does so under row locks taken in a fixed order.
 *
 * The locks are the concurrency protection, and they are why this function
 * returns the clock it validated against: activation writes its grants after
 * this call, inside the same transaction, while still holding the principal
 * lock. Explicit revocation takes the same `AuthPrincipal` row `FOR UPDATE`
 * before it reads or writes any grant, so a revocation cannot read a grant set,
 * report success, and then have an activation insert a surviving active grant
 * underneath it — and an activation cannot read a stale grant set and write
 * grants a concurrent revocation has already withdrawn.
 *
 * Ordering is account, then principal, then grant, all ascending, so two
 * activations touching overlapping identities cannot deadlock.
 */
async function assertResultingAuthority(
  tx: Prisma.TransactionClient,
  content: BootstrapManifestContent,
  clock?: Date,
): Promise<Date> {
  const accounts = content.principals.flatMap((binding) => binding.accounts).sort();
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ANY(${accounts}::text[]) ORDER BY "id" FOR UPDATE`;
  const aliases = await tx.authPrincipalAccount.findMany({ where: { accountId: { in: accounts } } });
  const principalIds = [...new Set(aliases.map((alias) => alias.principalId))].sort();
  await tx.$queryRaw`SELECT "id" FROM "AuthPrincipal" WHERE "id" = ANY(${principalIds}::text[]) ORDER BY "id" FOR UPDATE`;
  await tx.$queryRaw`SELECT "id" FROM "AuthGrant" WHERE "principalId" = ANY(${principalIds}::text[]) ORDER BY "id" FOR UPDATE`;
  const now = clock ?? new Date();
  const grants = await tx.authGrant.findMany({
    where: {
      principalId: { in: principalIds },
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
  });
  const resulting = new Map<string, Set<AuthCapability>>();
  for (const [index, binding] of content.principals.entries()) {
    const ids = new Set(
      aliases
        .filter((alias) => binding.accounts.includes(alias.accountId))
        .map((alias) => alias.principalId),
    );
    if (ids.size > 1) {
      throw new BootstrapError(
        "PRINCIPAL_CONFLICT",
        "The named accounts already belong to different governed identities.",
        409,
      );
    }
    const id = [...ids][0] ?? `new:${index}`;
    const held =
      resulting.get(id) ??
      new Set(grants.filter((grant) => grant.principalId === id).map((grant) => grant.capability));
    for (const requested of binding.capabilities) {
      const existing = grants.find(
        (grant) => grant.principalId === id && grant.capability === requested.capability,
      );
      if (existing && (existing.expiresAt?.toISOString() ?? null) !== requested.expiresAt) {
        throw new BootstrapError(
          "GRANT_EXPIRY_CONFLICT",
          "Changing grant validity requires an explicit audited replacement.",
          409,
        );
      }
      held.add(requested.capability);
    }
    resulting.set(id, held);
  }
  for (const held of resulting.values()) assertCapabilitySeparation([...held]);
  return now;
}

export interface BootstrapApprovalSignature {
  keyId: string;
  /** base64url Ed25519 signature over bootstrapApprovalPayload(). */
  signature: string;
}

export interface ProposedBootstrapManifest {
  manifestId: string;
  revision: number;
  manifestDigest: string;
  approvalDigest: string;
}

function verifyApprovalSignature(
  digest: string,
  approval: BootstrapApprovalSignature,
  roots: readonly BootstrapRoot[],
): void {
  const root = roots.find((candidate) => candidate.keyId === approval.keyId);
  if (!root) {
    throw new BootstrapError(
      "BOOTSTRAP_ROOT_UNKNOWN",
      "That approval was not signed by a configured root for this environment.",
      403,
    );
  }
  if (!/^[A-Za-z0-9_-]+$/.test(approval.signature)) {
    throw new BootstrapError("BOOTSTRAP_APPROVAL_MALFORMED", "An approval signature is required.", 400);
  }
  let verified = false;
  try {
    verified = verify(
      null,
      bootstrapApprovalPayload(digest, approval.keyId),
      root.publicKey,
      Buffer.from(approval.signature, "base64url"),
    );
  } catch {
    verified = false;
  }
  if (!verified) {
    throw new BootstrapError(
      "BOOTSTRAP_APPROVAL_INVALID",
      "That approval signature could not be verified.",
      403,
    );
  }
}

/**
 * Records a fully approved manifest.
 *
 * The retention guard on AuthBootstrapManifest makes every approval column
 * immutable, so a manifest row only ever exists once both approvals have been
 * verified. There is no state in which one approval is stored and could later be
 * joined by a second from a different root, and no way to swap a verified
 * approval for another after the fact.
 */
export async function proposeBootstrapManifest(
  tx: Prisma.TransactionClient,
  input: {
    content: Omit<BootstrapManifestContent, "revision"> & { revision?: number };
    approvals: readonly [BootstrapApprovalSignature, BootstrapApprovalSignature];
    correlationId: string;
    now?: Date;
  },
): Promise<ProposedBootstrapManifest> {
  const now = input.now ?? new Date();
  const config = resolveWebAuthnConfig(input.content.environment);
  if (!config) {
    throw new BootstrapError(
      "BOOTSTRAP_ENVIRONMENT_UNCONFIGURED",
      "This environment does not declare a WebAuthn configuration.",
      503,
    );
  }

  const [first, second] = input.approvals;
  if (first.keyId === second.keyId) {
    throw new BootstrapError(
      "BOOTSTRAP_ROOTS_NOT_DISTINCT",
      "Two independent approval roots are required.",
      403,
    );
  }

  const roots = configuredBootstrapRoots(input.content.environment);
  if (roots.length < 2) {
    throw new BootstrapError(
      "BOOTSTRAP_ROOTS_UNCONFIGURED",
      "Two externally governed approval roots must be configured for this environment.",
      503,
    );
  }

  // Serialize revision allocation for one environment so two concurrent
  // proposals cannot claim the same revision.
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(741021, hashtext(${input.content.environment}))`;

  const revisionRows = await tx.$queryRaw<Array<{ revision: number }>>`
    SELECT COALESCE(MAX("revision"), 0)::int AS "revision"
      FROM "AuthBootstrapManifest"
     WHERE "environment" = ${input.content.environment}::"AuthEnvironment"
  `;
  const revision = (revisionRows[0]?.revision ?? 0) + 1;
  if (input.content.revision !== undefined && input.content.revision !== revision) {
    throw new BootstrapError(
      "MANIFEST_REVISION",
      `The next manifest revision for this environment is ${revision}.`,
      409,
    );
  }

  const content: BootstrapManifestContent = {
    environment: input.content.environment,
    revision,
    rpId: input.content.rpId,
    origins: [...input.content.origins],
    principals: input.content.principals,
  };
  assertBootstrapContent(content, config, now);

  const manifestDigest = bootstrapManifestDigest(content);
  const approvalDigest = bootstrapApprovalDigest({
    environment: content.environment,
    revision,
    manifestDigest,
  });

  verifyApprovalSignature(approvalDigest, first, roots);
  verifyApprovalSignature(approvalDigest, second, roots);

  const created = await tx.authBootstrapManifest.create({
    data: {
      environment: content.environment,
      revision,
      manifestDigest,
      content: content as unknown as Prisma.InputJsonValue,
      approvalOneDigest: approvalDigest,
      approvalOneRoot: first.keyId,
      approvalTwoDigest: approvalDigest,
      approvalTwoRoot: second.keyId,
      approvedAt: now,
      createdAt: now,
    },
    select: { id: true },
  });

  await recordSecurityAuditEvent(tx, {
    environment: content.environment,
    category: "APPROVAL",
    outcome: "ALLOWED",
    action: "BOOTSTRAP_MANIFEST_APPROVED",
    scope: `bootstrap:${content.environment}:${revision}`,
    correlationId: input.correlationId,
    resultCode: "APPROVED",
    evidence: {
      manifestId: created.id,
      revision,
      manifestDigest,
      approvalRoots: [first.keyId, second.keyId],
      principalCount: content.principals.length,
    },
  });

  return { manifestId: created.id, revision, manifestDigest, approvalDigest };
}

export interface ActivatedBootstrapManifest {
  manifestId: string;
  revision: number;
  principalIds: string[];
  activatedCredentials: string[];
  grantedCapabilities: Array<{ principalId: string; capability: AuthCapability }>;
}

interface LockedManifest {
  id: string;
  environment: AuthEnvironmentName;
  revision: number;
  manifestDigest: string;
  content: unknown;
  approvalOneDigest: string;
  approvalOneRoot: string | null;
  approvalTwoDigest: string;
  approvalTwoRoot: string | null;
  approvedAt: Date | null;
  activatedAt: Date | null;
  supersededAt: Date | null;
}

/**
 * Activates an approved manifest: binds governed identities to accounts,
 * activates the exact public credentials it names, and creates the explicit
 * grants it declares, all in one transaction with its provenance and its audit
 * evidence.
 *
 * Nothing here grants authority that the manifest does not declare, and nothing
 * here revokes authority: revocation is explicit, individual and audited. A
 * later revision adds to the governed set rather than silently removing from it.
 */
export async function activateBootstrapManifest(
  tx: Prisma.TransactionClient,
  input: { manifestId: string; correlationId: string; now?: Date },
): Promise<ActivatedBootstrapManifest> {
  // Reassigned by assertResultingAuthority: activation validates against one
  // clock, taken after the locks, never against the instant the caller entered.
  let now = input.now ?? new Date();

  const rows = await tx.$queryRaw<LockedManifest[]>`
    SELECT "id", "environment"::text AS "environment", "revision", "manifestDigest", "content",
           "approvalOneDigest", "approvalOneRoot", "approvalTwoDigest", "approvalTwoRoot",
           "approvedAt", "activatedAt", "supersededAt"
      FROM "AuthBootstrapManifest"
     WHERE "id" = ${input.manifestId}
     FOR UPDATE
  `;
  const manifest = rows[0];
  if (!manifest) throw new BootstrapError("MANIFEST_NOT_FOUND", "Bootstrap manifest not found.", 404);
  if (manifest.activatedAt !== null) {
    throw new BootstrapError("MANIFEST_ALREADY_ACTIVE", "This manifest is already activated.", 409);
  }
  if (manifest.supersededAt !== null) {
    throw new BootstrapError("MANIFEST_SUPERSEDED", "This manifest has been superseded.", 409);
  }
  if (manifest.approvedAt === null) {
    throw new BootstrapError("MANIFEST_UNAPPROVED", "This manifest carries no approvals.", 409);
  }

  const content = manifest.content as unknown as BootstrapManifestContent;
  const config = resolveWebAuthnConfig(manifest.environment);
  if (!config) {
    throw new BootstrapError(
      "BOOTSTRAP_ENVIRONMENT_UNCONFIGURED",
      "This environment no longer declares a WebAuthn configuration.",
      503,
    );
  }
  // Re-validated at activation, not only at proposal: configuration or content
  // may have changed between the two, and activation is the authority-bearing
  // step.
  assertBootstrapContent(content, config, now);

  if (bootstrapManifestDigest(content) !== manifest.manifestDigest) {
    throw new BootstrapError("MANIFEST_TAMPERED", "The manifest content does not match its digest.");
  }
  const approvalDigest = bootstrapApprovalDigest({
    environment: manifest.environment,
    revision: manifest.revision,
    manifestDigest: manifest.manifestDigest,
  });
  if (
    manifest.approvalOneDigest !== approvalDigest ||
    manifest.approvalTwoDigest !== approvalDigest
  ) {
    throw new BootstrapError("MANIFEST_APPROVAL_STALE", "The recorded approvals do not cover this manifest.");
  }
  if (!manifest.approvalOneRoot || !manifest.approvalTwoRoot) {
    throw new BootstrapError("MANIFEST_APPROVAL_STALE", "The recorded approvals name no root.");
  }
  if (manifest.approvalOneRoot === manifest.approvalTwoRoot) {
    throw new BootstrapError("BOOTSTRAP_ROOTS_NOT_DISTINCT", "Two independent approval roots are required.");
  }

  // A root withdrawn from configuration between approval and activation blocks
  // activation rather than being ignored.
  const roots = configuredBootstrapRoots(manifest.environment);
  for (const keyId of [manifest.approvalOneRoot, manifest.approvalTwoRoot]) {
    if (!roots.some((root) => root.keyId === keyId)) {
      throw new BootstrapError(
        "BOOTSTRAP_ROOT_WITHDRAWN",
        "An approval root is no longer configured for this environment.",
        409,
      );
    }
  }

  // Revalidate the resulting authority, not only this manifest's own list: the
  // accounts named here may already hold grants from an earlier revision, and
  // activation is the authority-bearing step. This runs under the principal and
  // grant row locks that serialize activation against explicit revocation, and
  // it returns the clock it validated against, so the content re-check and every
  // grant write below use one consistent instant.
  now = await assertResultingAuthority(tx, content, input.now);
  assertBootstrapContent(content, config, now);

  // Free the single active slot for any grant whose validity has elapsed.
  await revokeExpiredGrants(tx, now);
  const principalIds: string[] = [];
  const activatedCredentials: string[] = [];
  const grantedCapabilities: Array<{ principalId: string; capability: AuthCapability }> = [];

  for (const binding of content.principals) {
    const existingBindings = await tx.authPrincipalAccount.findMany({
      where: { accountId: { in: binding.accounts } },
      select: { accountId: true, principalId: true },
    });

    let principalId: string;
    if (existingBindings.length === 0) {
      const created = await tx.authPrincipal.create({
        data: { displayName: binding.displayName, createdAt: now },
        select: { id: true },
      });
      principalId = created.id;
    } else {
      const distinct = new Set(existingBindings.map((entry) => entry.principalId));
      if (distinct.size > 1) {
        throw new BootstrapError(
          "PRINCIPAL_CONFLICT",
          "The named accounts already belong to different governed identities.",
          409,
        );
      }
      principalId = [...distinct][0] as string;
      // An account may never be moved between governed identities by activation.
      for (const entry of existingBindings) {
        if (!binding.accounts.includes(entry.accountId)) {
          throw new BootstrapError(
            "PRINCIPAL_CONFLICT",
            "An account is already bound outside this identity.",
            409,
          );
        }
      }
    }

    const bound = new Set(existingBindings.map((entry) => entry.accountId));
    for (const accountId of binding.accounts) {
      if (bound.has(accountId)) continue;
      await tx.authPrincipalAccount.create({
        data: { principalId, accountId, manifestId: manifest.id, boundAt: now },
      });
    }

    await recordSecurityAuditEvent(tx, {
      environment: manifest.environment,
      category: "GRANT",
      outcome: "ALLOWED",
      action: "PRINCIPAL_BOUND",
      scope: `bootstrap:${manifest.environment}:${manifest.revision}`,
      actorPrincipalId: principalId,
      correlationId: input.correlationId,
      resultCode: "BOUND",
      evidence: {
        manifestId: manifest.id,
        principalId,
        accountCount: binding.accounts.length,
      },
    });

    for (const credentialBinding of binding.credentials) {
      const credential = await tx.webAuthnCredential.findUnique({
        where: { credentialId: credentialBinding.credentialId },
        select: {
          id: true,
          userId: true,
          publicKey: true,
          rpId: true,
          environment: true,
          status: true,
          revokedAt: true,
          manifestId: true,
        },
      });
      if (!credential) {
        throw new BootstrapError("CREDENTIAL_NOT_FOUND", "A bound credential does not exist.", 404);
      }
      if (credential.userId !== credentialBinding.accountId) {
        throw new BootstrapError("CREDENTIAL_ACCOUNT", "A bound credential belongs to another account.");
      }
      if (
        credential.environment !== manifest.environment ||
        credential.rpId !== content.rpId
      ) {
        throw new BootstrapError(
          "CREDENTIAL_ENVIRONMENT",
          "A bound credential belongs to another environment or RP.",
        );
      }
      // The manifest binds the actual public key, not merely a credential id.
      if (publicKeyDigest(credential.publicKey) !== credentialBinding.publicKeyDigest) {
        throw new BootstrapError("CREDENTIAL_KEY", "A bound credential's public key does not match.");
      }
      if (credential.revokedAt !== null) {
        throw new BootstrapError("CREDENTIAL_REVOKED", "A revoked credential cannot be activated.", 409);
      }

      if (credential.status === "ACTIVE") {
        if (credential.manifestId === null) {
          await tx.webAuthnCredential.update({
            where: { id: credential.id },
            data: { manifestId: manifest.id },
          });
        }
      } else {
        const activeCount = await tx.webAuthnCredential.count({
          where: { userId: credential.userId, status: "ACTIVE", revokedAt: null },
        });
        if (activeCount >= MAX_ACTIVE_CREDENTIALS) {
          throw new BootstrapError(
            "CREDENTIAL_LIMIT",
            `At most ${MAX_ACTIVE_CREDENTIALS} active credentials per account.`,
            409,
          );
        }
        await tx.webAuthnCredential.update({
          where: { id: credential.id },
          data: { status: "ACTIVE", activatedAt: now, manifestId: manifest.id },
        });
        activatedCredentials.push(credential.id);

        await recordSecurityAuditEvent(tx, {
          environment: manifest.environment,
          category: "ENROLLMENT",
          outcome: "ALLOWED",
          action: "CREDENTIAL_ACTIVATED",
          scope: `bootstrap:${manifest.environment}:${manifest.revision}`,
          actorPrincipalId: principalId,
          subjectUserId: credential.userId,
          correlationId: input.correlationId,
          resultCode: "ACTIVATED",
          evidence: {
            manifestId: manifest.id,
            credentialRecordId: credential.id,
            publicKeyDigest: credentialBinding.publicKeyDigest,
          },
        });
      }
    }

    for (const capabilityBinding of binding.capabilities) {
      const existingGrant = await tx.authGrant.findFirst({
        where: {
          principalId,
          capability: capabilityBinding.capability,
          revokedAt: null,
        },
        select: { id: true, expiresAt: true },
      });
      if (existingGrant) {
        // Activation adds to the governed set; it never silently rewrites an
        // existing grant's validity. Changing it requires an explicit audited
        // replacement, which this path deliberately does not perform.
        if ((existingGrant.expiresAt?.toISOString() ?? null) !== capabilityBinding.expiresAt) {
          throw new BootstrapError(
            "GRANT_EXPIRY_CONFLICT",
            "Changing grant validity requires an explicit audited replacement.",
            409,
          );
        }
        continue;
      }

      const expiresAt =
        capabilityBinding.expiresAt === null ? null : new Date(capabilityBinding.expiresAt);
      const grant = await tx.authGrant.create({
        data: {
          principalId,
          capability: capabilityBinding.capability,
          manifestId: manifest.id,
          grantedAt: now,
          expiresAt,
        },
        select: { id: true },
      });
      await tx.authGrantEvent.create({
        data: {
          grantId: grant.id,
          action: "GRANTED",
          manifestId: manifest.id,
          reason: `BOOTSTRAP_REVISION_${manifest.revision}`,
          createdAt: now,
        },
      });
      grantedCapabilities.push({ principalId, capability: capabilityBinding.capability });

      await recordSecurityAuditEvent(tx, {
        environment: manifest.environment,
        category: "GRANT",
        outcome: "ALLOWED",
        action: "CAPABILITY_GRANTED",
        scope: `bootstrap:${manifest.environment}:${manifest.revision}`,
        actorPrincipalId: principalId,
        correlationId: input.correlationId,
        resultCode: "GRANTED",
        evidence: {
          manifestId: manifest.id,
          grantId: grant.id,
          capability: capabilityBinding.capability,
          expiresAt: capabilityBinding.expiresAt,
        },
      });
    }

    principalIds.push(principalId);
  }

  // The previously active revision is provenance only; its rows are retained and
  // its authority is not silently withdrawn.
  await tx.authBootstrapManifest.updateMany({
    where: {
      environment: manifest.environment,
      activatedAt: { not: null },
      supersededAt: null,
      id: { not: manifest.id },
    },
    data: { supersededAt: now },
  });

  await tx.authBootstrapManifest.update({
    where: { id: manifest.id },
    data: { activatedAt: now },
  });

  await recordSecurityAuditEvent(tx, {
    environment: manifest.environment,
    category: "GRANT",
    outcome: "ALLOWED",
    action: "BOOTSTRAP_MANIFEST_ACTIVATED",
    scope: `bootstrap:${manifest.environment}:${manifest.revision}`,
    correlationId: input.correlationId,
    resultCode: "ACTIVATED",
    evidence: {
      manifestId: manifest.id,
      revision: manifest.revision,
      manifestDigest: manifest.manifestDigest,
      principalCount: principalIds.length,
      activatedCredentialCount: activatedCredentials.length,
      grantedCapabilityCount: grantedCapabilities.length,
    },
  });

  return {
    manifestId: manifest.id,
    revision: manifest.revision,
    principalIds,
    activatedCredentials,
    grantedCapabilities,
  };
}
