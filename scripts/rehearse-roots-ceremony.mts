/**
 * Synthetic-root rehearsal of the roots-only appointment ceremony.
 *
 * WHAT THIS IS
 * A database-free rehearsal of the protocol legs: appointment (proposal with two
 * distinct root signatures), the refusals that must hold, revocation, expiry and
 * re-appointment. It drives the REAL production functions in
 * src/lib/auth/bootstrap.ts, src/lib/auth/capabilities.ts and
 * src/lib/auth/grant-revocation.ts against an in-memory transaction double.
 * Digests, content validation, root configuration parsing, signature
 * verification and the separation-of-duties rules are all the production code,
 * not a re-implementation.
 *
 * WHAT THIS IS NOT
 * It is not a database rehearsal. It does not exercise activation, so it does
 * not prove that activation issues grants, and it does not exercise the
 * database-level guarantees: the AuthGrant_retain write-once trigger, the
 * AuthGrant_active_principal_capability unique partial index, the
 * AuthElevation_window_bounded constraint, the advisory locks, or the audit hash
 * chain. A rehearsal against a real database remains outstanding and is blocked
 * on an owner decision; see the report.
 *
 * It cannot run against a build that carries the LEGACY_BOOTSTRAP_DISABLED
 * guards for a non-LOCAL environment. This rehearsal deliberately declares
 * AUTH_ENVIRONMENT=LOCAL, which those guards permit. It never clears a pinned
 * configuration variable and never coerces a non-LOCAL environment to LOCAL.
 *
 * It refuses to start if any database connection variable is present, so it can
 * never be pointed at a real database.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import type { Prisma } from '@prisma/client';

import {
  bootstrapApprovalDigest,
  bootstrapApprovalPayload,
  bootstrapManifestDigest,
  configuredBootstrapRoots,
  proposeBootstrapManifest,
  publicKeyDigest,
  type BootstrapApprovalSignature,
  type BootstrapManifestContent,
} from '../src/lib/auth/bootstrap';
import { revokeExpiredGrants, type AuthCapability } from '../src/lib/auth/capabilities';
import { revokeAllPrincipalGrants, revokePrincipalCapabilities } from '../src/lib/auth/grant-revocation';

const FORBIDDEN_DATABASE_VARIABLES = ['DATABASE_URL', 'DIRECT_URL', 'AUTH_ROOTS_CEREMONY_DATABASE_URL'];

for (const name of FORBIDDEN_DATABASE_VARIABLES) {
  if (process.env[name]) {
    console.error(`Refused: ${name} is set. This rehearsal is database-free and must never be pointed at a database.`);
    process.exit(2);
  }
}
if (process.env.AUTH_BOOTSTRAP_PIN_JSON || process.env.AUTH_BOOTSTRAP_PIN_SHA256) {
  console.error('Refused: a pinned bootstrap configuration is present. This rehearsal will not clear it.');
  process.exit(2);
}

const RP_ID = 'rehearsal.local';
const ORIGIN = 'http://rehearsal.local:3000';
const NOW = new Date('2026-12-12T12:00:00.000Z');

// A synthetic, in-memory LOCAL configuration. The guards permit LOCAL.
process.env.AUTH_ENVIRONMENT = 'LOCAL';
process.env.WEBAUTHN_RP_ID_LOCAL = RP_ID;
process.env.WEBAUTHN_ORIGINS_LOCAL = ORIGIN;

let failures = 0;
function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    console.log(`  PASS  ${label}`);
    return;
  }
  failures += 1;
  console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
}

async function expectRefusal(label: string, code: string, run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
    check(label, false, 'expected a refusal but the call succeeded');
  } catch (error: unknown) {
    const actual = (error as { code?: unknown })?.code;
    check(label, actual === code, `expected ${code}, got ${String(actual)}`);
  }
}

// ---------------------------------------------------------------- roots ----

interface SyntheticRoot {
  keyId: string;
  publicKeyDer: string;
  privateKey: ReturnType<typeof generateKeyPairSync>['privateKey'];
}

function syntheticRoot(keyId: string): SyntheticRoot {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return { keyId, publicKeyDer: der.toString('base64url'), privateKey };
}

const rootA = syntheticRoot('rehearsal-root-a');
const rootB = syntheticRoot('rehearsal-root-b');

function configureRoots(...roots: SyntheticRoot[]): void {
  process.env.AUTH_BOOTSTRAP_ROOTS_LOCAL = roots.map((root) => `${root.keyId}:${root.publicKeyDer}`).join(',');
}

function signApproval(digest: string, root: SyntheticRoot): BootstrapApprovalSignature {
  return {
    keyId: root.keyId,
    signature: sign(null, bootstrapApprovalPayload(digest, root.keyId), root.privateKey).toString('base64url'),
  };
}

// ------------------------------------------------------- transaction double --

interface GrantRow {
  id: string;
  principalId: string;
  capability: AuthCapability;
  manifestId: string | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
  revokedReason: string | null;
}

function createDouble(grants: GrantRow[] = []) {
  const manifests: Array<Record<string, unknown>> = [];
  const events: Array<Record<string, unknown>> = [];
  const auditActions: string[] = [];
  let auditSeq = 0;

  const double = {
    $executeRaw: async () => 1,
    $queryRaw: async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join('');
      if (sql.includes('auth_audit_append')) {
        const payload = JSON.parse(String(values[0])) as { action?: string };
        if (payload.action) auditActions.push(payload.action);
        return [{ id: `audit-${(auditSeq += 1)}` }];
      }
      if (sql.includes('auth_audit_lock')) return [{ headDigest: null }];
      if (sql.includes('MAX("revision")')) {
        const revisions = manifests.map((row) => Number(row.revision));
        return [{ revision: revisions.length ? Math.max(...revisions) : 0 }];
      }
      return [];
    },
    authBootstrapManifest: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const id = `manifest-${manifests.length + 1}`;
        manifests.push({ ...data, id });
        return { id };
      },
    },
    authGrant: {
      findMany: async ({ where }: { where: { capability?: { in?: string[] }; revokedAt?: null } }) => {
        const named = where.capability?.in;
        return grants
          .filter((row) => row.revokedAt === null && (!named || named.includes(row.capability)))
          .sort((left, right) => (left.id < right.id ? -1 : 1))
          .map((row) => ({ id: row.id, capability: row.capability, manifestId: row.manifestId }));
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        let count = 0;
        for (const row of grants) {
          if (where.id !== undefined && where.id !== row.id) continue;
          if (where.revokedAt === null && row.revokedAt !== null) continue;
          const lte = (where.expiresAt as { lte?: Date } | undefined)?.lte;
          if (lte !== undefined && (row.expiresAt === null || row.expiresAt.getTime() > lte.getTime())) continue;
          row.revokedAt = data.revokedAt as Date;
          row.revokedReason = data.revokedReason as string;
          count += 1;
        }
        return { count };
      },
    },
    authGrantEvent: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        events.push(data);
        return data;
      },
    },
  };

  return { tx: double as unknown as Prisma.TransactionClient, manifests, events, auditActions, grants };
}

// ------------------------------------------------------------- content ------

type ProposalContent = Omit<BootstrapManifestContent, 'revision'> & { revision?: number };

function content(): ProposalContent {
  return {
    environment: 'LOCAL',
    rpId: RP_ID,
    origins: [ORIGIN],
    principals: [
      {
        displayName: 'Rehearsal Administrator',
        accounts: ['account-rehearsal-admin'],
        credentials: [
          {
            accountId: 'account-rehearsal-admin',
            credentialId: 'cmVoZWFyc2FsLWNyZWRlbnRpYWw',
            publicKeyDigest: publicKeyDigest('synthetic-cose-public-key'),
            rpId: RP_ID,
            environment: 'LOCAL' as const,
          },
        ],
        capabilities: [
          { capability: 'FINANCIAL_APPROVAL' as const, expiresAt: null },
          { capability: 'FINANCIAL_EXECUTION' as const, expiresAt: null },
          { capability: 'PRICING_MANAGE' as const, expiresAt: null },
          { capability: 'PRICING_APPROVE' as const, expiresAt: null },
          { capability: 'ORDER_ADMINISTRATION' as const, expiresAt: null },
        ],
      },
    ],
  };
}

/** Seeds the grants an activation would have issued. Activation is not rehearsed. */
function seededGrants(): GrantRow[] {
  const capabilities: AuthCapability[] = [
    'FINANCIAL_APPROVAL',
    'FINANCIAL_EXECUTION',
    'PRICING_MANAGE',
    'PRICING_APPROVE',
    'ORDER_ADMINISTRATION',
  ];
  return capabilities.map((capability, index) => ({
    id: `grant-${index + 1}`,
    principalId: 'principal-rehearsal-admin',
    capability,
    manifestId: 'manifest-1',
    expiresAt: null,
    revokedAt: null,
    revokedReason: null,
  }));
}

// ------------------------------------------------------ revision probing -----

/**
 * The revision the protocol will allocate next, read exactly as
 * proposeBootstrapManifest reads it.
 */
async function nextRevision(tx: Prisma.TransactionClient): Promise<number> {
  const rows = await tx.$queryRaw<Array<{ revision: number }>>`
    SELECT COALESCE(MAX("revision"), 0)::int AS "revision" FROM "AuthBootstrapManifest"
  `;
  return (rows[0]?.revision ?? 0) + 1;
}

/** The approval digest the protocol will require for that revision. */
async function approvalDigestFor(tx: Prisma.TransactionClient): Promise<string> {
  const revision = await nextRevision(tx);
  const full = { ...content(), revision } as BootstrapManifestContent;
  return bootstrapApprovalDigest({
    environment: full.environment,
    revision,
    manifestDigest: bootstrapManifestDigest(full),
  });
}

// ------------------------------------------------------------------ run -----

async function main(): Promise<void> {
  console.log('Synthetic-root rehearsal of the roots-only appointment ceremony');
  console.log('DATABASE-FREE PROTOCOL REHEARSAL — no database is contacted.');
  console.log('Not exercised: activation, database triggers, unique indexes, advisory locks, audit chain.');
  console.log('');

  configureRoots(rootA, rootB);
  check('two synthetic roots are configured', configuredBootstrapRoots('LOCAL').length === 2);

  // Leg 1 — appointment.
  console.log('\nLeg 1 — appointment (two distinct root signatures)');
  const appointment = createDouble();
  const digest = await approvalDigestFor(appointment.tx);
  const appointed = await proposeBootstrapManifest(appointment.tx, {
    content: content(),
    approvals: [signApproval(digest, rootA), signApproval(digest, rootB)],
    correlationId: 'rehearsal-correlation-1',
    now: NOW,
  });
  check('the manifest is recorded at revision 1', appointed.revision === 1, `revision=${appointed.revision}`);
  check(
    'both approval roots are recorded and distinct',
    appointment.manifests[0]?.approvalOneRoot === rootA.keyId && appointment.manifests[0]?.approvalTwoRoot === rootB.keyId,
  );
  check('the returned digest matches the probed digest', appointed.approvalDigest === digest);
  check('the approval is audited', appointment.auditActions.includes('BOOTSTRAP_MANIFEST_APPROVED'));

  // Leg 1b — refusals.
  console.log('\nLeg 1b — refusals');

  await expectRefusal('a signature over the wrong digest is refused', 'BOOTSTRAP_APPROVAL_INVALID', async () => {
    const d = createDouble();
    return proposeBootstrapManifest(d.tx, {
      content: content(),
      approvals: [signApproval('not-the-real-digest', rootA), signApproval('not-the-real-digest', rootB)],
      correlationId: 'rehearsal-refusal-wrong-digest',
      now: NOW,
    });
  });

  await expectRefusal('two signatures from the same root are refused', 'BOOTSTRAP_ROOTS_NOT_DISTINCT', async () => {
    const d = createDouble();
    const value = await approvalDigestFor(d.tx);
    return proposeBootstrapManifest(d.tx, {
      content: content(),
      approvals: [signApproval(value, rootA), signApproval(value, rootA)],
      correlationId: 'rehearsal-refusal-same-root',
      now: NOW,
    });
  });

  await expectRefusal('a signature from an unconfigured root is refused', 'BOOTSTRAP_ROOT_UNKNOWN', async () => {
    const d = createDouble();
    const value = await approvalDigestFor(d.tx);
    const stranger = syntheticRoot('rehearsal-root-stranger');
    return proposeBootstrapManifest(d.tx, {
      content: content(),
      approvals: [signApproval(value, rootA), signApproval(value, stranger)],
      correlationId: 'rehearsal-refusal-unknown-root',
      now: NOW,
    });
  });

  await expectRefusal('a tampered signature is refused', 'BOOTSTRAP_APPROVAL_INVALID', async () => {
    const d = createDouble();
    const value = await approvalDigestFor(d.tx);
    const forged = { keyId: rootB.keyId, signature: signApproval('some-other-digest', rootB).signature };
    return proposeBootstrapManifest(d.tx, {
      content: content(),
      approvals: [signApproval(value, rootA), forged],
      correlationId: 'rehearsal-refusal-tampered',
      now: NOW,
    });
  });

  await expectRefusal('an incident capability combined with another is refused', 'INCIDENT_SEPARATION', async () => {
    const d = createDouble();
    const value = await approvalDigestFor(d.tx);
    const bad = content();
    bad.principals[0].capabilities.push({ capability: 'INCIDENT_OWNER_APPROVAL', expiresAt: null });
    return proposeBootstrapManifest(d.tx, {
      content: bad,
      approvals: [signApproval(value, rootA), signApproval(value, rootB)],
      correlationId: 'rehearsal-refusal-separation',
      now: NOW,
    });
  });

  await expectRefusal('a past capability expiry is refused', 'CAPABILITY_EXPIRY', async () => {
    const d = createDouble();
    const value = await approvalDigestFor(d.tx);
    const bad = content();
    bad.principals[0].capabilities[0].expiresAt = new Date(NOW.getTime() - 1000).toISOString();
    return proposeBootstrapManifest(d.tx, {
      content: bad,
      approvals: [signApproval(value, rootA), signApproval(value, rootB)],
      correlationId: 'rehearsal-refusal-expiry',
      now: NOW,
    });
  });

  const refused = createDouble();
  await expectRefusal('a refused proposal is recorded as refused', 'BOOTSTRAP_APPROVAL_INVALID', async () => {
    const value = await approvalDigestFor(refused.tx);
    return proposeBootstrapManifest(refused.tx, {
      content: content(),
      approvals: [signApproval(value, rootA), signApproval('wrong', rootB)],
      correlationId: 'rehearsal-refusal-no-revision',
      now: NOW,
    });
  });
  check('a refused proposal does not consume a revision', (await nextRevision(refused.tx)) === 1);
  check('a refused proposal writes no manifest', refused.manifests.length === 0);

  // Leg 2 — revocation.
  console.log('\nLeg 2 — revocation (seeded grants; activation is not rehearsed)');
  const revocation = createDouble(seededGrants());
  const revoked = await revokePrincipalCapabilities(revocation.tx, {
    environment: 'LOCAL',
    principalId: 'principal-rehearsal-admin',
    capabilities: ['FINANCIAL_EXECUTION'],
    reason: 'APPOINTMENT_WITHDRAWN',
    detail: 'Rehearsal withdrawal of execution authority',
    correlationId: 'rehearsal-correlation-2',
    now: NOW,
  });
  check('exactly the named capability is revoked', revoked.length === 1 && revoked[0].capability === 'FINANCIAL_EXECUTION');
  check('a REVOKED history row is written', revocation.events.length === 1 && revocation.events[0].action === 'REVOKED');
  check('the revocation is audited', revocation.auditActions.includes('CAPABILITY_REVOKED'));

  await expectRefusal('revoking an already-revoked capability fails closed', 'GRANT_NOT_ACTIVE', async () =>
    revokePrincipalCapabilities(revocation.tx, {
      environment: 'LOCAL',
      principalId: 'principal-rehearsal-admin',
      capabilities: ['FINANCIAL_EXECUTION'],
      reason: 'APPOINTMENT_WITHDRAWN',
      detail: 'Rehearsal repeat withdrawal',
      correlationId: 'rehearsal-correlation-3',
      now: NOW,
    }),
  );

  const remainder = await revokeAllPrincipalGrants(revocation.tx, {
    environment: 'LOCAL',
    principalId: 'principal-rehearsal-admin',
    reason: 'EMERGENCY_REVOCATION',
    detail: 'Rehearsal emergency withdrawal of all remaining authority',
    correlationId: 'rehearsal-correlation-4',
    now: NOW,
  });
  check('emergency withdrawal removes every remaining grant', remainder.length === 4, `count=${remainder.length}`);
  check('no grant remains active', revocation.grants.every((row) => row.revokedAt !== null));

  // Leg 3 — expiry.
  console.log('\nLeg 3 — expiry');
  const expiry = createDouble([
    {
      id: 'grant-expired',
      principalId: 'principal-rehearsal-admin',
      capability: 'AUDIT_ACCESS',
      manifestId: 'manifest-1',
      expiresAt: new Date(NOW.getTime() - 1000),
      revokedAt: null,
      revokedReason: null,
    },
    {
      id: 'grant-live',
      principalId: 'principal-rehearsal-admin',
      capability: 'ORDER_ADMINISTRATION',
      manifestId: 'manifest-1',
      expiresAt: new Date(NOW.getTime() + 60_000),
      revokedAt: null,
      revokedReason: null,
    },
  ]);
  const expiredCount = await revokeExpiredGrants(expiry.tx, NOW);
  check('only the elapsed grant is expired', expiredCount === 1, `count=${expiredCount}`);
  check('the elapsed grant is marked EXPIRED', expiry.grants[0].revokedReason === 'EXPIRED');
  check('the unexpired grant is untouched', expiry.grants[1].revokedAt === null);

  // Leg 4 — re-appointment.
  console.log('\nLeg 4 — re-appointment after revocation');
  const reappointment = createDouble();
  const firstDigest = await approvalDigestFor(reappointment.tx);
  await proposeBootstrapManifest(reappointment.tx, {
    content: content(),
    approvals: [signApproval(firstDigest, rootA), signApproval(firstDigest, rootB)],
    correlationId: 'rehearsal-correlation-5',
    now: NOW,
  });
  const secondDigest = await approvalDigestFor(reappointment.tx);
  const second = await proposeBootstrapManifest(reappointment.tx, {
    content: content(),
    approvals: [signApproval(secondDigest, rootA), signApproval(secondDigest, rootB)],
    correlationId: 'rehearsal-correlation-6',
    now: NOW,
  });
  check('re-appointment allocates revision 2', second.revision === 2, `revision=${second.revision}`);
  check('the earlier revision is retained, not overwritten', reappointment.manifests.length === 2);
  check('the re-appointment digest differs from the first', second.approvalDigest !== firstDigest);

  console.log('');
  if (failures > 0) {
    console.error(`Rehearsal FAILED: ${failures} check(s) did not pass.`);
    process.exit(1);
  }
  console.log('Rehearsal passed. This is a protocol rehearsal only; the database rehearsal remains outstanding.');
}

main().catch((error: unknown) => {
  console.error(`Rehearsal aborted: ${(error as Error)?.message ?? String(error)}`);
  process.exit(1);
});
