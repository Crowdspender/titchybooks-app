import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  activateBootstrapManifest,
  bootstrapApprovalDigest,
  bootstrapApprovalPayload,
  bootstrapManifestDigest,
  proposeBootstrapManifest,
  publicKeyDigest,
  type BootstrapApprovalSignature,
  type BootstrapManifestContent,
} from '@/lib/auth/bootstrap';
import {
  activeCapabilities,
  principalForUser,
  requireActionCapability,
  type AuthCapability,
} from '@/lib/auth/capabilities';
import { enrollmentActionDigest } from '@/lib/auth/action-digests';
import { recordSecurityAuditEvent } from '@/lib/auth/audit';
import { toBase64Url } from '@/lib/auth/base64url';
import { findFreshElevation, issueElevation, revokeAllElevations } from '@/lib/auth/elevation';
import { resolveWebAuthnConfig, type WebAuthnEnvironmentConfig } from '@/lib/auth/environment';
import {
  approvalActionDigest,
  approvalRequirements,
  closeRecoveryRequest,
  createRecoveryRequest,
  executeRecovery,
  RECOVERY_PROOF_LIFETIME_MS,
  RECOVERY_REQUEST_LIFETIME_MS,
  recordApproval,
  recordSubjectProof,
  RecoveryError,
  subjectProofActionDigest,
  type RecoveryOperation,
} from '@/lib/auth/recovery';
import {
  issueAuthSession,
  resolveAuthSession,
  revokeAllAuthSessions,
  type IssuedAuthSession,
} from '@/lib/auth/session-registry';
import {
  beginAssertion,
  beginRegistration,
  completeAssertion,
  completeRegistration,
  stableUserHandle,
} from '@/lib/auth/webauthn';
import { SYNTHETIC_APPROVAL_ROOT_IDS, signSyntheticApproval } from '../../scripts/synthetic-auth-roots.mts';
import { cleanupFixtures, createUser, db } from '../fixtures/database';
import { SoftwareAuthenticator } from '../fixtures/software-authenticator';

// Governed privileged recovery and separation-of-duties regressions.
//
// Every approval below is a real WebAuthn assertion verified by the server
// against the stored public key, and every governed identity is created through
// the real bootstrap proposal and activation path. Nothing here stubs a factor,
// forges an approval, or grants a capability the manifest did not declare.

const config = resolveWebAuthnConfig('LOCAL');
if (!config) throw new Error('the database lane must declare a LOCAL WebAuthn configuration');
const environment = config.environment;
const rpId = (config as WebAuthnEnvironmentConfig).rpId;
const origin = (config as WebAuthnEnvironmentConfig).origins[0];

type RegistrationResponse = Parameters<typeof completeRegistration>[1]['response'];
type AuthenticationResponse = Parameters<typeof completeAssertion>[1]['response'];

interface Operator {
  userId: string;
  session: IssuedAuthSession;
  authenticator: SoftwareAuthenticator;
  credentialRecordId: string;
  credentialId: string;
  publicKey: string;
}

interface RequestState {
  requestId: string;
  requestDigest: string;
  revision: number;
}

function newAuthenticator(userId: string): SoftwareAuthenticator {
  return new SoftwareAuthenticator({
    rpId, origin, userHandle: Buffer.from(stableUserHandle(userId), 'base64url'),
  });
}

async function issueSession(userId: string, privileged = false): Promise<IssuedAuthSession> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId }, select: { sessionEpoch: true, authRecoveryEpoch: true },
  });
  return db.$transaction((tx) => issueAuthSession(tx, {
    userId, privileged,
    passwordEpoch: user.sessionEpoch, sessionEpoch: user.sessionEpoch, recoveryEpoch: user.authRecoveryEpoch,
  }));
}

/** An account holding a PENDING, powerless credential. */
async function pendingOperator(role: 'USER' | 'ADMIN' = 'USER'): Promise<Operator> {
  const user = await createUser(role);
  const session = await issueSession(user.id);
  const authenticator = newAuthenticator(user.id);
  const actionDigest = enrollmentActionDigest(user.id, environment);
  const enrolled = await db.$transaction(async (tx) => {
    const options = await beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Governed operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    });
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
    return completeRegistration(tx, {
      userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
    });
  });
  const stored = await db.webAuthnCredential.findUniqueOrThrow({
    where: { id: enrolled.credentialRecordId }, select: { publicKey: true },
  });
  return {
    userId: user.id, session, authenticator,
    credentialRecordId: enrolled.credentialRecordId,
    credentialId: enrolled.credentialId,
    publicKey: stored.publicKey,
  };
}

interface PrincipalSpec {
  displayName: string;
  /** Accounts this one human holds. Every one of them shares the principal. */
  accounts: readonly Operator[];
  capabilities: readonly AuthCapability[];
}

/**
 * Proposes and activates a manifest through the real approval path.
 *
 * A principal may bind several accounts, which is exactly how one human holding
 * two accounts is represented — and why two accounts can never count as two
 * approvers.
 */
async function activateGoverned(principals: readonly PrincipalSpec[]) {
  const content: Omit<BootstrapManifestContent, 'revision'> = {
    environment,
    rpId,
    origins: [...(config as WebAuthnEnvironmentConfig).origins],
    principals: principals.map((principal) => ({
      displayName: principal.displayName,
      accounts: principal.accounts.map((account) => account.userId),
      credentials: principal.accounts.map((account) => ({
        accountId: account.userId,
        credentialId: account.credentialId,
        publicKeyDigest: publicKeyDigest(account.publicKey),
        rpId,
        environment,
      })),
      capabilities: principal.capabilities.map((capability) => ({ capability, expiresAt: null })),
    })),
  };

  return db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<Array<{ revision: number }>>`
      SELECT COALESCE(MAX("revision"), 0)::int AS "revision"
        FROM "AuthBootstrapManifest"
       WHERE "environment" = ${environment}::"AuthEnvironment"
    `;
    const revision = (rows[0]?.revision ?? 0) + 1;
    const revisioned: BootstrapManifestContent = { ...content, revision };
    const manifestDigest = bootstrapManifestDigest(revisioned);
    const approvalDigest = bootstrapApprovalDigest({ environment, revision, manifestDigest });
    const approvals = SYNTHETIC_APPROVAL_ROOT_IDS.map((keyId) => ({
      keyId,
      signature: signSyntheticApproval(bootstrapApprovalPayload(approvalDigest, keyId), keyId),
    })) as unknown as readonly [BootstrapApprovalSignature, BootstrapApprovalSignature];

    const proposed = await proposeBootstrapManifest(tx, {
      content: revisioned, approvals, correlationId: `recovery-propose-${randomUUID()}`,
    });
    return activateBootstrapManifest(tx, {
      manifestId: proposed.manifestId, correlationId: `recovery-activate-${randomUUID()}`,
    });
  });
}

async function openRequest(
  subjectUserId: string,
  operation: RecoveryOperation,
  candidate: { credentialId: string; publicKey: string } | null = null,
  now?: Date,
): Promise<RequestState> {
  return db.$transaction((tx) => createRecoveryRequest(tx, {
    subjectUserId,
    operation,
    candidate: candidate ? { ...candidate, rpId, environment } : null,
    now,
  }));
}

/** Consumes a real assertion bound to this request revision, then records the proof. */
async function proveSubject(
  subject: Operator,
  request: RequestState,
  options: { now?: Date; usePendingCredential?: boolean } = {},
) {
  const actionDigest = subjectProofActionDigest(request.requestDigest, request.revision);
  const completed = await db.$transaction(async (tx) => {
    const issued = await beginAssertion(tx, {
      userId: subject.userId, sessionId: subject.session.sessionId,
      purpose: 'RECOVERY_SUBJECT_PROOF', actionDigest, config: config as WebAuthnEnvironmentConfig,
      additionalCredentialRecordIds: options.usePendingCredential ? [subject.credentialRecordId] : undefined,
      now: options.now,
    });
    const response = subject.authenticator.assertion(issued.challenge) as unknown as AuthenticationResponse;
    return completeAssertion(tx, {
      userId: subject.userId, response, purpose: 'RECOVERY_SUBJECT_PROOF', actionDigest,
      config: config as WebAuthnEnvironmentConfig,
      allowPendingCredentialRecordId: options.usePendingCredential ? subject.credentialRecordId : null,
      now: options.now,
    });
  });
  return db.$transaction((tx) => recordSubjectProof(tx, {
    requestId: request.requestId, proofChallengeId: completed.challengeId, now: options.now,
  }));
}

async function approve(
  approver: Operator,
  request: RequestState,
  capability: AuthCapability,
  options: { now?: Date; evidenceReference?: string; actionDigestOverride?: string } = {},
) {
  const actionDigest = options.actionDigestOverride
    ?? approvalActionDigest(request.requestDigest, request.revision);
  const completed = await db.$transaction(async (tx) => {
    const issued = await beginAssertion(tx, {
      userId: approver.userId, sessionId: approver.session.sessionId,
      purpose: 'RECOVERY_APPROVAL', actionDigest, config: config as WebAuthnEnvironmentConfig,
      now: options.now,
    });
    const response = approver.authenticator.assertion(issued.challenge) as unknown as AuthenticationResponse;
    return completeAssertion(tx, {
      userId: approver.userId, response, purpose: 'RECOVERY_APPROVAL', actionDigest,
      config: config as WebAuthnEnvironmentConfig, now: options.now,
    });
  });
  return db.$transaction((tx) => recordApproval(tx, {
    requestId: request.requestId,
    approverUserId: approver.userId,
    capability,
    proofChallengeId: completed.challengeId,
    evidenceReference: options.evidenceReference ?? 'verified-out-of-band',
    now: options.now,
  }));
}

/** A subject with two distinct governed approvers, proved and ready to approve. */
async function readyScenario(operation: RecoveryOperation = 'PRIVILEGED_PASSWORD_RESET') {
  const subject = await pendingOperator();
  const first = await pendingOperator();
  const second = await pendingOperator();
  const capability = approvalRequirements(operation)[0].capability;

  await activateGoverned([
    { displayName: 'Recovery subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
    { displayName: 'Approver one', accounts: [first], capabilities: [capability] },
    { displayName: 'Approver two', accounts: [second], capabilities: [capability] },
  ]);

  const request = await openRequest(subject.userId, operation);
  const proved = await proveSubject(subject, request);
  return {
    subject, first, second, capability,
    request: { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision },
    initialRequest: request,
  };
}

afterEach(async () => { await cleanupFixtures(); });
afterAll(async () => { await db.$disconnect(); });

describe('governed recovery: dual control', () => {
  it('becomes ready only after two distinct governed approvers, then executes once', async () => {
    const scenario = await readyScenario();
    const firstApproval = await approve(scenario.first, scenario.request, scenario.capability);
    expect(firstApproval.ready).toBe(false);

    // One approver is never enough, whatever the request says.
    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }))).rejects.toMatchObject({ code: 'REQUEST_NOT_READY' });

    const secondApproval = await approve(scenario.second, scenario.request, scenario.capability);
    expect(secondApproval.ready).toBe(true);

    const executed = await db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }));
    expect(executed.status).toBe('REAUTH_REQUIRED');

    // Executing a second time must fail: the approvals were consumed once.
    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'another-hash',
    }))).rejects.toMatchObject({ code: 'REQUEST_NOT_READY' });
  });

  it('refuses the subject approving their own recovery', async () => {
    const subject = await pendingOperator();
    const other = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
      { displayName: 'Other approver', accounts: [other], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    await expect(approve(subject, state, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'SUBJECT_CANNOT_APPROVE' });
  });

  it('refuses the subject approving through a second account the same human holds', async () => {
    const primary = await pendingOperator();
    const alias = await pendingOperator();
    const other = await pendingOperator();
    // One governed identity binds both accounts, so the alias is the same person.
    await activateGoverned([
      { displayName: 'Subject', accounts: [primary, alias], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
      { displayName: 'Other approver', accounts: [other], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
    ]);
    const request = await openRequest(primary.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(primary, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    await expect(approve(alias, state, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'SUBJECT_CANNOT_APPROVE' });
  });

  it('refuses two accounts of one approver counting as two approvers', async () => {
    const subject = await pendingOperator();
    const approverPrimary = await pendingOperator();
    const approverAlias = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      {
        displayName: 'One human, two accounts',
        accounts: [approverPrimary, approverAlias],
        capabilities: ['ACCOUNT_RECOVERY_APPROVAL'],
      },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    const first = await approve(approverPrimary, state, 'ACCOUNT_RECOVERY_APPROVAL');
    expect(first.ready).toBe(false);
    // The second account is the same governed human, so it cannot add a second
    // approver — and the refusal is coded rather than a database error.
    await expect(approve(approverAlias, state, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'APPROVAL_DUPLICATE' });

    const stored = await db.authRecoveryApproval.count({ where: { requestId: request.requestId } });
    expect(stored).toBe(1);
    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: request.requestId, newPasswordHash: 'recovered-hash',
    }))).rejects.toMatchObject({ code: 'REQUEST_NOT_READY' });
  });

  it('refuses an approver with no governed identity, including a bare ADMIN role', async () => {
    const subject = await pendingOperator();
    const governed = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Approver', accounts: [governed], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    // An account can hold a working passkey and the ADMIN role while carrying no
    // governed identity at all. The credential row is written directly because
    // the only production path to ACTIVE also binds a principal, so this is the
    // state the guard defends against rather than one the app can create.
    const adminUser = await createUser('ADMIN');
    const adminSession = await issueSession(adminUser.id);
    const adminAuthenticator = newAuthenticator(adminUser.id);
    const adminCredentialId = toBase64Url(adminAuthenticator.credentialId);
    const adminPublicKey = toBase64Url(adminAuthenticator.publicKeyCose);
    const adminCredential = await db.webAuthnCredential.create({
      data: {
        userId: adminUser.id,
        credentialId: adminCredentialId,
        publicKey: adminPublicKey,
        counter: 0,
        deviceType: 'singleDevice',
        transports: ['internal'],
        rpId,
        environment,
        userHandle: stableUserHandle(adminUser.id),
        status: 'ACTIVE',
        activatedAt: new Date(),
      },
      select: { id: true },
    });
    const adminOnly: Operator = {
      userId: adminUser.id,
      session: adminSession,
      authenticator: adminAuthenticator,
      credentialRecordId: adminCredential.id,
      credentialId: adminCredentialId,
      publicKey: adminPublicKey,
    };
    expect(await db.$transaction((tx) => principalForUser(tx, adminUser.id))).toBeNull();

    // ADMIN alone is never sufficient: authority comes from the governed grant.
    await expect(approve(adminOnly, state, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'APPROVER_UNBOUND' });
  });

  it('accepts a non-ADMIN custodian who holds the governed capability', async () => {
    const scenario = await readyScenario();
    const role = await db.user.findUniqueOrThrow({
      where: { id: scenario.first.userId }, select: { role: true },
    });
    expect(role.role).toBe('USER');
    const recorded = await approve(scenario.first, scenario.request, scenario.capability);
    expect(recorded.approvalId).toBeTruthy();
  });

  it('refuses an approver who does not hold the required capability', async () => {
    const subject = await pendingOperator();
    const wrongCapability = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Wrong capability', accounts: [wrongCapability], capabilities: ['AUDIT_ACCESS'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    await expect(approve(wrongCapability, state, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'APPROVER_UNAUTHORIZED' });
  });

  it('refuses a capability that does not apply to the operation', async () => {
    const scenario = await readyScenario('PRIVILEGED_PASSWORD_RESET');
    await expect(approve(scenario.first, scenario.request, 'FACTOR_REPLACEMENT_APPROVAL'))
      .rejects.toMatchObject({ code: 'CAPABILITY_NOT_APPLICABLE' });
  });

  it('requires an approver to record the evidence they verified', async () => {
    const scenario = await readyScenario();
    await expect(approve(scenario.first, scenario.request, scenario.capability, { evidenceReference: '   ' }))
      .rejects.toMatchObject({ code: 'EVIDENCE_REQUIRED' });
  });

  it('refuses an approval proof issued for an earlier request revision', async () => {
    const scenario = await readyScenario();
    // The proof is bound to the digest and revision the request had before the
    // subject proved, so it can never cover the proved request.
    const staleDigest = approvalActionDigest(
      scenario.initialRequest.requestDigest, scenario.initialRequest.revision,
    );
    await expect(approve(scenario.first, scenario.request, scenario.capability, {
      actionDigestOverride: staleDigest,
    })).rejects.toMatchObject({ code: 'APPROVAL_PROOF_STALE' });
  });

  it('refuses an approval proof that was never consumed', async () => {
    const scenario = await readyScenario();
    const unconsumed = await db.$transaction((tx) => beginAssertion(tx, {
      userId: scenario.first.userId, sessionId: scenario.first.session.sessionId,
      purpose: 'RECOVERY_APPROVAL',
      actionDigest: approvalActionDigest(scenario.request.requestDigest, scenario.request.revision),
      config: config as WebAuthnEnvironmentConfig,
    }));
    const challenge = await db.webAuthnChallenge.findFirstOrThrow({
      where: { userId: scenario.first.userId, purpose: 'RECOVERY_APPROVAL' },
      orderBy: { createdAt: 'desc' }, select: { id: true },
    });
    expect(unconsumed.challenge).toBeTruthy();

    await expect(db.$transaction((tx) => recordApproval(tx, {
      requestId: scenario.request.requestId,
      approverUserId: scenario.first.userId,
      capability: scenario.capability,
      proofChallengeId: challenge.id,
      evidenceReference: 'verified-out-of-band',
    }))).rejects.toMatchObject({ code: 'APPROVAL_PROOF_INVALID' });
  });

  it('refuses to approve a request that has not been proved by the subject', async () => {
    const subject = await pendingOperator();
    const approver = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Approver', accounts: [approver], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    await expect(approve(approver, request, 'ACCOUNT_RECOVERY_APPROVAL'))
      .rejects.toMatchObject({ code: 'REQUEST_STATE' });
  });

  it('refuses a subject proof that is not bound to this request revision', async () => {
    const subject = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');

    // A proof minted for a different digest must not advance the request.
    const actionDigest = subjectProofActionDigest('a-different-request-digest', request.revision);
    const completed = await db.$transaction(async (tx) => {
      const issued = await beginAssertion(tx, {
        userId: subject.userId, sessionId: subject.session.sessionId,
        purpose: 'RECOVERY_SUBJECT_PROOF', actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = subject.authenticator.assertion(issued.challenge) as unknown as AuthenticationResponse;
      return completeAssertion(tx, {
        userId: subject.userId, response, purpose: 'RECOVERY_SUBJECT_PROOF', actionDigest,
        config: config as WebAuthnEnvironmentConfig,
      });
    });
    await expect(db.$transaction((tx) => recordSubjectProof(tx, {
      requestId: request.requestId, proofChallengeId: completed.challengeId,
    }))).rejects.toMatchObject({ code: 'SUBJECT_PROOF_STALE' });
  });

  it('refuses to prove a request twice', async () => {
    const subject = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    await expect(proveSubject(subject, state)).rejects.toMatchObject({ code: 'REQUEST_STATE' });
  });

  it('refuses an expired request and a closed request', async () => {
    const scenario = await readyScenario();
    const afterExpiry = new Date(
      scenario.request.requestId ? Date.now() + RECOVERY_REQUEST_LIFETIME_MS + 1000 : 0,
    );
    await expect(approve(scenario.first, scenario.request, scenario.capability, { now: afterExpiry }))
      .rejects.toMatchObject({ code: 'REQUEST_EXPIRED' });

    await db.$transaction((tx) => closeRecoveryRequest(tx, {
      requestId: scenario.request.requestId, status: 'CANCELLED',
    }));
    await expect(approve(scenario.first, scenario.request, scenario.capability))
      .rejects.toMatchObject({ code: 'REQUEST_TERMINAL' });
    await expect(db.$transaction((tx) => closeRecoveryRequest(tx, {
      requestId: scenario.request.requestId, status: 'REJECTED',
    }))).rejects.toMatchObject({ code: 'REQUEST_TERMINAL' });
  });

  it('refuses execution when an approver lost the capability after approving', async () => {
    const scenario = await readyScenario();
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);

    const principalId = await db.$transaction((tx) => principalForUser(tx, scenario.second.userId));
    if (!principalId) throw new Error('activation must bind a principal');
    await db.authGrant.updateMany({
      where: { principalId, capability: scenario.capability, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'AUTHORITY_WITHDRAWN' },
    });

    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }))).rejects.toMatchObject({ code: 'APPROVER_REVOKED' });
  });

  it('refuses execution once the approval proofs have elapsed', async () => {
    const scenario = await readyScenario();
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);

    const afterProofs = new Date(Date.now() + RECOVERY_PROOF_LIFETIME_MS + 1000);
    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash', now: afterProofs,
    }))).rejects.toMatchObject({ code: 'APPROVALS_INSUFFICIENT' });
  });

  it('admits exactly one of two concurrent executions', async () => {
    const scenario = await readyScenario();
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);

    const outcomes = await Promise.all([1, 2].map(async () => {
      try {
        await db.$transaction((tx) => executeRecovery(tx, {
          requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
        }));
        return 'EXECUTED';
      } catch (thrown) {
        return (thrown as RecoveryError).code;
      }
    }));
    expect(outcomes.filter((outcome) => outcome === 'EXECUTED')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome !== 'EXECUTED')).toHaveLength(1);
  });

  it('refuses a recovery operation with no eligible alternate', async () => {
    const subject = await pendingOperator();
    const onlyApprover = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Only approver', accounts: [onlyApprover], capabilities: ['ACCOUNT_RECOVERY_APPROVAL'] },
    ]);
    const request = await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    const recorded = await approve(onlyApprover, state, 'ACCOUNT_RECOVERY_APPROVAL');
    expect(recorded.ready).toBe(false);
    const row = await db.authRecoveryRequest.findUniqueOrThrow({
      where: { id: request.requestId }, select: { status: true },
    });
    expect(row.status).toBe('AWAITING_APPROVALS');
  });

  it('requires incident owner and independent security authority for incident recovery', async () => {
    const subject = await pendingOperator();
    const owner = await pendingOperator();
    const security = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Incident owner', accounts: [owner], capabilities: ['INCIDENT_OWNER_APPROVAL'] },
      { displayName: 'Security custodian', accounts: [security], capabilities: ['INCIDENT_SECURITY_APPROVAL'] },
    ]);
    const request = await openRequest(subject.userId, 'INCIDENT_RECOVERY');
    const proved = await proveSubject(subject, request);
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };

    expect(approvalRequirements('INCIDENT_RECOVERY')).toHaveLength(2);
    const ownerApproval = await approve(owner, state, 'INCIDENT_OWNER_APPROVAL');
    expect(ownerApproval.ready).toBe(false);
    const securityApproval = await approve(security, state, 'INCIDENT_SECURITY_APPROVAL');
    expect(securityApproval.ready).toBe(true);
  });

  it('refuses a manifest that gives one human both incident authorities', async () => {
    const subject = await pendingOperator();
    await expect(activateGoverned([
      {
        displayName: 'Both incident authorities',
        accounts: [subject],
        capabilities: ['INCIDENT_OWNER_APPROVAL', 'INCIDENT_SECURITY_APPROVAL'],
      },
    ])).rejects.toMatchObject({ code: 'INCIDENT_SEPARATION' });
  });

  it('refuses a manifest that combines recovery approval with financial authority', async () => {
    const subject = await pendingOperator();
    await expect(activateGoverned([
      {
        displayName: 'Recovery and finance',
        accounts: [subject],
        capabilities: ['ACCOUNT_RECOVERY_APPROVAL', 'FINANCIAL_EXECUTION'],
      },
    ])).rejects.toMatchObject({ code: 'APPROVAL_SEPARATION' });
  });

  it('refuses a manifest that binds one account to two governed identities', async () => {
    const subject = await pendingOperator();
    await expect(activateGoverned([
      { displayName: 'First identity', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Second identity', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
    ])).rejects.toMatchObject({ code: 'ACCOUNT_REPEATED' });
  });

  it('refuses to activate the same manifest twice', async () => {
    const subject = await pendingOperator();
    const content: Omit<BootstrapManifestContent, 'revision'> = {
      environment,
      rpId,
      origins: [...(config as WebAuthnEnvironmentConfig).origins],
      principals: [{
        displayName: 'Governed operator',
        accounts: [subject.userId],
        credentials: [{
          accountId: subject.userId, credentialId: subject.credentialId,
          publicKeyDigest: publicKeyDigest(subject.publicKey), rpId, environment,
        }],
        capabilities: [{ capability: 'AUDIT_ACCESS', expiresAt: null }],
      }],
    };
    const proposed = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ revision: number }>>`
        SELECT COALESCE(MAX("revision"), 0)::int AS "revision"
          FROM "AuthBootstrapManifest"
         WHERE "environment" = ${environment}::"AuthEnvironment"
      `;
      const revision = (rows[0]?.revision ?? 0) + 1;
      const revisioned: BootstrapManifestContent = { ...content, revision };
      const manifestDigest = bootstrapManifestDigest(revisioned);
      const approvalDigest = bootstrapApprovalDigest({ environment, revision, manifestDigest });
      const approvals = SYNTHETIC_APPROVAL_ROOT_IDS.map((keyId) => ({
        keyId,
        signature: signSyntheticApproval(bootstrapApprovalPayload(approvalDigest, keyId), keyId),
      })) as unknown as readonly [BootstrapApprovalSignature, BootstrapApprovalSignature];
      return proposeBootstrapManifest(tx, {
        content: revisioned, approvals, correlationId: `twice-propose-${randomUUID()}`,
      });
    });

    await db.$transaction((tx) => activateBootstrapManifest(tx, {
      manifestId: proposed.manifestId, correlationId: `twice-activate-a-${randomUUID()}`,
    }));
    await expect(db.$transaction((tx) => activateBootstrapManifest(tx, {
      manifestId: proposed.manifestId, correlationId: `twice-activate-b-${randomUUID()}`,
    }))).rejects.toMatchObject({ code: 'MANIFEST_ALREADY_ACTIVE' });
  });

  it('admits exactly one of two concurrent privilege grants for one manifest', async () => {
    const subject = await pendingOperator();
    const content: Omit<BootstrapManifestContent, 'revision'> = {
      environment,
      rpId,
      origins: [...(config as WebAuthnEnvironmentConfig).origins],
      principals: [{
        displayName: 'Governed operator',
        accounts: [subject.userId],
        credentials: [{
          accountId: subject.userId, credentialId: subject.credentialId,
          publicKeyDigest: publicKeyDigest(subject.publicKey), rpId, environment,
        }],
        capabilities: [{ capability: 'AUDIT_ACCESS', expiresAt: null }],
      }],
    };
    const proposed = await db.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<Array<{ revision: number }>>`
        SELECT COALESCE(MAX("revision"), 0)::int AS "revision"
          FROM "AuthBootstrapManifest"
         WHERE "environment" = ${environment}::"AuthEnvironment"
      `;
      const revision = (rows[0]?.revision ?? 0) + 1;
      const revisioned: BootstrapManifestContent = { ...content, revision };
      const manifestDigest = bootstrapManifestDigest(revisioned);
      const approvalDigest = bootstrapApprovalDigest({ environment, revision, manifestDigest });
      const approvals = SYNTHETIC_APPROVAL_ROOT_IDS.map((keyId) => ({
        keyId,
        signature: signSyntheticApproval(bootstrapApprovalPayload(approvalDigest, keyId), keyId),
      })) as unknown as readonly [BootstrapApprovalSignature, BootstrapApprovalSignature];
      return proposeBootstrapManifest(tx, {
        content: revisioned, approvals, correlationId: `race-propose-${randomUUID()}`,
      });
    });

    const outcomes = await Promise.all([1, 2].map(async (index) => {
      try {
        await db.$transaction((tx) => activateBootstrapManifest(tx, {
          manifestId: proposed.manifestId, correlationId: `race-activate-${index}-${randomUUID()}`,
        }));
        return 'ACTIVATED';
      } catch (thrown) {
        return (thrown as { code?: string }).code ?? 'REFUSED';
      }
    }));
    expect(outcomes.filter((outcome) => outcome === 'ACTIVATED')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome !== 'ACTIVATED')).toHaveLength(1);

    // One grant, not two: the concurrent loser created no authority.
    const principalId = await db.$transaction((tx) => principalForUser(tx, subject.userId));
    if (!principalId) throw new Error('activation must bind a principal');
    const grants = await db.authGrant.count({
      where: { principalId, capability: 'AUDIT_ACCESS', revokedAt: null },
    });
    expect(grants).toBe(1);
  });
});

describe('governed recovery: effects and limits', () => {
  it('never grants financial, pricing or readiness authority and never mints an elevation', async () => {
    const scenario = await readyScenario();
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);
    await db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }));

    const principalId = await db.$transaction((tx) => principalForUser(tx, scenario.subject.userId));
    if (!principalId) throw new Error('the subject keeps their governed identity');
    await db.$transaction(async (tx) => {
      // Exactly what the manifest approved, before and after: recovery grants nothing.
      expect([...(await activeCapabilities(tx, principalId))]).toEqual(['AUDIT_ACCESS']);
      await expect(requireActionCapability(tx, scenario.subject.userId, 'marketplace/finance', 'ISSUE_REFUND'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
      await expect(requireActionCapability(tx, scenario.subject.userId, 'marketplace/pricing', 'ACTIVATE'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
    });

    // No elevation is minted by recovery, so no privileged window exists.
    const elevations = await db.authElevation.count({
      where: { userId: scenario.subject.userId, revokedAt: null },
    });
    expect(elevations).toBe(0);
  });

  it('ends every session and elevation, supersedes outstanding challenges and advances both epochs', async () => {
    const scenario = await readyScenario();
    // Give the subject a live session and a live elevation before recovery.
    const session = await db.$transaction((tx) => resolveAuthSession(tx, scenario.subject.session.identity));
    if (!session) throw new Error('the subject session must resolve');
    await db.$transaction((tx) => issueElevation(tx, {
      session, credentialRecordId: scenario.subject.credentialRecordId,
    }));
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session }))).not.toBeNull();

    const before = await db.user.findUniqueOrThrow({
      where: { id: scenario.subject.userId },
      select: { sessionEpoch: true, authRecoveryEpoch: true },
    });

    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);
    await db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }));

    const after = await db.user.findUniqueOrThrow({
      where: { id: scenario.subject.userId },
      select: { sessionEpoch: true, authRecoveryEpoch: true, passwordHash: true },
    });
    expect(after.sessionEpoch).toBe(before.sessionEpoch + 1);
    expect(after.authRecoveryEpoch).toBe(before.authRecoveryEpoch + 1);
    expect(after.passwordHash).toBe('recovered-hash');

    expect(await db.$transaction((tx) => resolveAuthSession(tx, scenario.subject.session.identity))).toBeNull();
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session }))).toBeNull();
    const outstanding = await db.webAuthnChallenge.count({
      where: { userId: scenario.subject.userId, consumedAt: null, supersededAt: null },
    });
    expect(outstanding).toBe(0);
  });

  it('refuses to execute without a new password for a password reset', async () => {
    const scenario = await readyScenario();
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);
    await expect(db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId,
    }))).rejects.toMatchObject({ code: 'PASSWORD_REQUIRED' });
  });

  it('invalidates an outstanding customer reset token issued before the recovery', async () => {
    const scenario = await readyScenario();
    await db.user.update({
      where: { id: scenario.subject.userId },
      data: {
        passwordResetToken: 'a-token-issued-before-the-recovery',
        passwordResetExpires: new Date(Date.now() + 60 * 60_000),
      },
    });
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);
    await db.$transaction((tx) => executeRecovery(tx, {
      requestId: scenario.request.requestId, newPasswordHash: 'recovered-hash',
    }));

    const after = await db.user.findUniqueOrThrow({
      where: { id: scenario.subject.userId },
      select: { passwordResetToken: true, passwordResetExpires: true },
    });
    expect(after.passwordResetToken).toBeNull();
    expect(after.passwordResetExpires).toBeNull();
  });

  it('activates only the approved candidate factor and revokes every other', async () => {
    const subject = await pendingOperator();
    const candidate = await pendingOperator();
    const first = await pendingOperator();
    const second = await pendingOperator();

    // The candidate belongs to the subject: it is a replacement factor for the
    // same account, enrolled but never activated.
    const candidateForSubject = await (async () => {
      const session = await issueSession(subject.userId);
      const authenticator = newAuthenticator(subject.userId);
      const actionDigest = enrollmentActionDigest(subject.userId, environment);
      const enrolled = await db.$transaction(async (tx) => {
        const options = await beginRegistration(tx, {
          userId: subject.userId, userName: 'replacement@example.invalid',
          userDisplayName: 'Replacement factor', sessionId: session.sessionId,
          actionDigest, config: config as WebAuthnEnvironmentConfig,
        });
        const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
        return completeRegistration(tx, {
          userId: subject.userId, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
        });
      });
      const stored = await db.webAuthnCredential.findUniqueOrThrow({
        where: { id: enrolled.credentialRecordId }, select: { publicKey: true },
      });
      return {
        userId: subject.userId, session, authenticator,
        credentialRecordId: enrolled.credentialRecordId,
        credentialId: enrolled.credentialId, publicKey: stored.publicKey,
      } satisfies Operator;
    })();
    expect(candidateForSubject.credentialRecordId).not.toBe(subject.credentialRecordId);
    void candidate;

    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Approver one', accounts: [first], capabilities: ['FACTOR_REPLACEMENT_APPROVAL'] },
      { displayName: 'Approver two', accounts: [second], capabilities: ['FACTOR_REPLACEMENT_APPROVAL'] },
    ]);

    const request = await openRequest(subject.userId, 'FACTOR_REPLACEMENT', {
      credentialId: candidateForSubject.credentialId, publicKey: candidateForSubject.publicKey,
    });
    const proved = await proveSubject(subject, request, { usePendingCredential: true });
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };
    await approve(first, state, 'FACTOR_REPLACEMENT_APPROVAL');
    await approve(second, state, 'FACTOR_REPLACEMENT_APPROVAL');
    await db.$transaction((tx) => executeRecovery(tx, { requestId: request.requestId }));

    const credentials = await db.webAuthnCredential.findMany({
      where: { userId: subject.userId },
      select: { id: true, status: true, revokedAt: true, revokedReason: true },
    });
    const activated = credentials.find((row) => row.id === candidateForSubject.credentialRecordId);
    const replaced = credentials.find((row) => row.id === subject.credentialRecordId);
    expect(activated?.status).toBe('ACTIVE');
    expect(activated?.revokedAt).toBeNull();
    expect(replaced?.revokedAt).not.toBeNull();
    expect(replaced?.revokedReason).toBe('RECOVERY_FACTOR_REPLACEMENT');
  });

  it('leaves an ordinary customer reset working while a governed request is open', async () => {
    const subject = await pendingOperator();
    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
    ]);
    await openRequest(subject.userId, 'PRIVILEGED_PASSWORD_RESET');

    // The customer reset path is a separate route and must be unaffected.
    const before = await db.user.findUniqueOrThrow({
      where: { id: subject.userId }, select: { sessionEpoch: true },
    });
    const { POST: reset } = await import('@/app/api/auth/reset-password/route');
    const token = 'customer-reset-token-still-works';
    const { createHash } = await import('node:crypto');
    await db.user.update({
      where: { id: subject.userId },
      data: {
        passwordResetToken: createHash('sha256').update(token).digest('hex'),
        passwordResetExpires: new Date(Date.now() + 60_000),
      },
    });
    const response = await reset(new Request('http://localhost/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': `recovery-compat-${randomUUID()}` },
      body: JSON.stringify({ token, password: 'Customer-reset-password-42!' }),
    }));
    expect(response.status).toBe(200);
    const after = await db.user.findUniqueOrThrow({
      where: { id: subject.userId }, select: { sessionEpoch: true, passwordResetToken: true },
    });
    expect(after.sessionEpoch).toBe(before.sessionEpoch + 1);
    expect(after.passwordResetToken).toBeNull();
  });
});

// Plan line 208 requires recovery/revocation rollback behaviour. A governed
// ceremony is only safe if a failure anywhere inside it leaves no residue, and a
// refusal must leave the account exactly as it was. Both properties are asserted
// against real database failures rather than stubs: an audit row whose subject
// does not exist violates a foreign key, which is the same class of failure a
// real audit write can hit.
describe('governed recovery and revocation: refusal and rollback', () => {
  /** A second, still-pending credential enrolled on an existing account. */
  async function pendingCandidateFor(subject: Operator): Promise<Operator> {
    const session = await issueSession(subject.userId);
    const authenticator = newAuthenticator(subject.userId);
    const actionDigest = enrollmentActionDigest(subject.userId, environment);
    const enrolled = await db.$transaction(async (tx) => {
      const options = await beginRegistration(tx, {
        userId: subject.userId, userName: 'replacement@example.invalid',
        userDisplayName: 'Replacement factor', sessionId: session.sessionId,
        actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
      return completeRegistration(tx, {
        userId: subject.userId, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
    });
    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: enrolled.credentialRecordId }, select: { publicKey: true },
    });
    return {
      userId: subject.userId, session, authenticator,
      credentialRecordId: enrolled.credentialRecordId,
      credentialId: enrolled.credentialId, publicKey: stored.publicKey,
    };
  }

  it('refuses a factor replacement whose approved candidate passkey was revoked', async () => {
    const subject = await pendingOperator();
    const first = await pendingOperator();
    const second = await pendingOperator();
    const candidate = await pendingCandidateFor(subject);

    await activateGoverned([
      { displayName: 'Subject', accounts: [subject], capabilities: ['AUDIT_ACCESS'] },
      { displayName: 'Approver one', accounts: [first], capabilities: ['FACTOR_REPLACEMENT_APPROVAL'] },
      { displayName: 'Approver two', accounts: [second], capabilities: ['FACTOR_REPLACEMENT_APPROVAL'] },
    ]);

    const request = await openRequest(subject.userId, 'FACTOR_REPLACEMENT', {
      credentialId: candidate.credentialId, publicKey: candidate.publicKey,
    });
    const proved = await proveSubject(subject, request, { usePendingCredential: true });
    const state = { requestId: request.requestId, requestDigest: proved.requestDigest, revision: proved.revision };
    await approve(first, state, 'FACTOR_REPLACEMENT_APPROVAL');
    await approve(second, state, 'FACTOR_REPLACEMENT_APPROVAL');

    // Self-service revocation stays available to the subject, so the candidate
    // the two approvers authorised can be gone by the time a READY request runs.
    await db.webAuthnCredential.update({
      where: { id: candidate.credentialRecordId },
      data: { revokedAt: new Date(), revokedReason: 'USER_REVOKED' },
    });

    await expect(db.$transaction((tx) => executeRecovery(tx, { requestId: request.requestId })))
      .rejects.toMatchObject({ code: 'CANDIDATE_UNAVAILABLE' });

    // The refusal wrote nothing: no approval was consumed, no live factor was
    // revoked and the request is still READY rather than EXECUTED.
    const requestRow = await db.authRecoveryRequest.findUniqueOrThrow({ where: { id: request.requestId } });
    expect(requestRow.status).toBe('READY');
    expect(requestRow.executedAt).toBeNull();

    const approvals = await db.authRecoveryApproval.findMany({ where: { requestId: request.requestId } });
    expect(approvals).toHaveLength(2);
    expect(approvals.every((row) => row.consumedAt === null)).toBe(true);

    const credentials = await db.webAuthnCredential.findMany({
      where: { userId: subject.userId },
      select: { id: true, status: true, revokedAt: true, revokedReason: true },
    });
    // The subject keeps the factor they still hold; only the credential they
    // revoked themselves is revoked, and the recovery activated nothing.
    expect(credentials.find((row) => row.id === subject.credentialRecordId)?.revokedAt).toBeNull();
    expect(credentials.find((row) => row.id === subject.credentialRecordId)?.status).toBe('ACTIVE');
    expect(credentials.find((row) => row.id === candidate.credentialRecordId)?.revokedReason).toBe('USER_REVOKED');
    expect(credentials.find((row) => row.id === candidate.credentialRecordId)?.status).toBe('PENDING');
    expect(credentials.filter((row) => row.revokedReason === 'RECOVERY_FACTOR_REPLACEMENT')).toEqual([]);

    const sessions = await db.authSession.findMany({ where: { userId: subject.userId } });
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((row) => row.revokedAt === null)).toBe(true);
  });

  it('rolls a whole recovery ceremony back when its audit evidence cannot be written', async () => {
    const scenario = await readyScenario('PRIVILEGED_PASSWORD_RESET');
    await approve(scenario.first, scenario.request, scenario.capability);
    await approve(scenario.second, scenario.request, scenario.capability);

    const before = await db.user.findUniqueOrThrow({
      where: { id: scenario.subject.userId },
      select: { passwordHash: true, sessionEpoch: true, authRecoveryEpoch: true },
    });
    const supersededBefore = await db.webAuthnChallenge.count({
      where: { userId: scenario.subject.userId, supersededAt: { not: null } },
    });

    // The route writes the audit event in the same transaction as the ceremony,
    // so an audit failure must undo the password change, both epoch advances,
    // the approval consumption, the session and elevation revocations and the
    // challenge supersession together.
    await expect(db.$transaction(async (tx) => {
      await executeRecovery(tx, {
        requestId: scenario.request.requestId, newPasswordHash: 'rolled-back-hash',
      });
      await recordSecurityAuditEvent(tx, {
        environment,
        category: 'RECOVERY',
        outcome: 'ALLOWED',
        action: 'RECOVERY_EXECUTED',
        scope: 'recovery:PRIVILEGED_PASSWORD_RESET',
        actorUserId: scenario.subject.userId,
        // No such account: the audit foreign key refuses the row, which is a
        // genuine database failure inside the ceremony.
        subjectUserId: randomUUID(),
        correlationId: `recovery-rollback-${randomUUID()}`,
        resultCode: 'REAUTH_REQUIRED',
      });
    })).rejects.toThrow();

    const after = await db.user.findUniqueOrThrow({
      where: { id: scenario.subject.userId },
      select: { passwordHash: true, sessionEpoch: true, authRecoveryEpoch: true },
    });
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.sessionEpoch).toBe(before.sessionEpoch);
    expect(after.authRecoveryEpoch).toBe(before.authRecoveryEpoch);

    const requestRow = await db.authRecoveryRequest.findUniqueOrThrow({
      where: { id: scenario.request.requestId },
    });
    expect(requestRow.status).toBe('READY');
    expect(requestRow.executedAt).toBeNull();

    const approvals = await db.authRecoveryApproval.findMany({
      where: { requestId: scenario.request.requestId },
    });
    expect(approvals).toHaveLength(2);
    expect(approvals.every((row) => row.consumedAt === null)).toBe(true);

    const sessions = await db.authSession.findMany({ where: { userId: scenario.subject.userId } });
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((row) => row.revokedAt === null)).toBe(true);

    const elevations = await db.authElevation.findMany({ where: { userId: scenario.subject.userId } });
    expect(elevations.every((row) => row.revokedAt === null)).toBe(true);

    expect(await db.webAuthnChallenge.count({
      where: { userId: scenario.subject.userId, supersededAt: { not: null } },
    })).toBe(supersededBefore);
  });

  it('rolls a credential revocation back when its audit evidence cannot be written', async () => {
    const subject = await pendingOperator();

    // Mirrors the shape of POST /api/account/security/factors REVOKE: the
    // credential revocation, the dependent elevation revocations and the audit
    // event commit together or not at all.
    await expect(db.$transaction(async (tx) => {
      await tx.webAuthnCredential.update({
        where: { id: subject.credentialRecordId },
        data: { revokedAt: new Date(), revokedReason: 'USER_REVOKED' },
      });
      await tx.authElevation.updateMany({
        where: { credentialId: subject.credentialRecordId, revokedAt: null },
        data: { revokedAt: new Date(), revokedReason: 'CREDENTIAL_REVOKED' },
      });
      await recordSecurityAuditEvent(tx, {
        environment,
        category: 'REVOCATION',
        outcome: 'ALLOWED',
        action: 'CREDENTIAL_REVOKED',
        scope: 'account/security/factors',
        actorUserId: subject.userId,
        subjectUserId: randomUUID(),
        correlationId: `revocation-rollback-${randomUUID()}`,
        resultCode: 'REVOKED',
      });
    })).rejects.toThrow();

    const credential = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: subject.credentialRecordId },
      select: { status: true, revokedAt: true, revokedReason: true },
    });
    expect(credential.revokedAt).toBeNull();
    expect(credential.revokedReason).toBeNull();
    expect(credential.status).toBe('PENDING');
  });

  it('rolls a revoke-all-sessions ceremony back when its audit evidence cannot be written', async () => {
    const subject = await pendingOperator();

    await expect(db.$transaction(async (tx) => {
      await revokeAllAuthSessions(tx, subject.userId, 'USER_REVOKED_ALL');
      await revokeAllElevations(tx, subject.userId, 'USER_REVOKED_ALL');
      await recordSecurityAuditEvent(tx, {
        environment,
        category: 'REVOCATION',
        outcome: 'ALLOWED',
        action: 'SESSIONS_REVOKED',
        scope: 'account/security/sessions',
        actorUserId: subject.userId,
        subjectUserId: randomUUID(),
        correlationId: `sessions-rollback-${randomUUID()}`,
        resultCode: 'REVOKED_ALL',
      });
    })).rejects.toThrow();

    const sessions = await db.authSession.findMany({ where: { userId: subject.userId } });
    expect(sessions.length).toBeGreaterThan(0);
    expect(sessions.every((row) => row.revokedAt === null)).toBe(true);
  });
});
