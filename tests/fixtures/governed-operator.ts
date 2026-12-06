import { enrollmentActionDigest } from '@/lib/auth/action-digests';
import type { AuthCapability } from '@/lib/auth/capabilities';
import { issueElevation } from '@/lib/auth/elevation';
import { resolveWebAuthnConfig, type WebAuthnEnvironmentConfig } from '@/lib/auth/environment';
import {
  issueAuthSession,
  resolveAuthSession,
  type IssuedAuthSession,
} from '@/lib/auth/session-registry';
import {
  beginAssertion,
  beginRegistration,
  completeAssertion,
  completeRegistration,
  stableUserHandle,
} from '@/lib/auth/webauthn';
import { activateGovernedPrivileges } from './auth-governance';
import { createUser, db } from './database';
import { SoftwareAuthenticator } from './software-authenticator';

// A fully governed, elevated operator for the database lanes.
//
// The routes this candidate step-up gates no longer accept "an ADMIN session":
// they require a live registered session, a currently granted capability, and a
// fresh fifteen-minute WebAuthn elevation. Suites that exercise those routes for
// their own subject matter — settlement atomicity, reconciliation alerts, the
// end-to-end journey — therefore need a real operator rather than a mocked
// guard, or they would only prove the mock.
//
// Nothing here stubs a factor or adds a production bypass. The credential is
// enrolled through the real registration ceremony and verified against the
// stored public key; authority comes only from a governed bootstrap manifest
// carrying two independent synthetic approvals; and the elevation is issued from
// a genuinely signed ES256 assertion. Production approval roots are absent from
// this repository, so nothing here can create governed privilege outside an
// isolated qualification environment.

export interface GovernedOperator {
  userId: string;
  email: string;
  role: 'USER' | 'ADMIN';
  session: IssuedAuthSession;
  /** The registry identity a request must present as `user.authSessionIdentity`. */
  identity: string;
  credentialRecordId: string;
  credentialId: string;
  authenticator: SoftwareAuthenticator;
  webauthn: WebAuthnEnvironmentConfig;
}

export interface GovernedOperatorInput {
  role?: 'USER' | 'ADMIN';
  capabilities: readonly AuthCapability[];
  displayName?: string;
  /** Leave false to obtain a governed operator who has not yet stepped up. */
  elevate?: boolean;
}

type RegistrationResponse = Parameters<typeof completeRegistration>[1]['response'];
type AuthenticationResponse = Parameters<typeof completeAssertion>[1]['response'];

function localWebAuthn(): WebAuthnEnvironmentConfig {
  const config = resolveWebAuthnConfig('LOCAL');
  if (!config) {
    throw new Error('the database lane must declare a LOCAL WebAuthn configuration');
  }
  return config as WebAuthnEnvironmentConfig;
}

/**
 * Creates an account, registers a real credential, activates the requested
 * capabilities through the governed bootstrap path, and — unless suppressed —
 * completes a real elevation ceremony.
 */
export async function createGovernedOperator(
  input: GovernedOperatorInput,
): Promise<GovernedOperator> {
  const webauthn = localWebAuthn();
  const role = input.role ?? 'ADMIN';
  const user = await createUser(role);

  const epochs = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { sessionEpoch: true, authRecoveryEpoch: true },
  });
  const session = await db.$transaction((tx) =>
    issueAuthSession(tx, {
      userId: user.id,
      privileged: false,
      passwordEpoch: epochs.sessionEpoch,
      sessionEpoch: epochs.sessionEpoch,
      recoveryEpoch: epochs.authRecoveryEpoch,
    }),
  );

  const authenticator = new SoftwareAuthenticator({
    rpId: webauthn.rpId,
    origin: webauthn.origins[0],
    userHandle: Buffer.from(stableUserHandle(user.id), 'base64url'),
  });

  const actionDigest = enrollmentActionDigest(user.id, webauthn.environment);
  const enrolled = await db.$transaction(async (tx) => {
    const options = await beginRegistration(tx, {
      userId: user.id,
      userName: user.email,
      userDisplayName: input.displayName ?? 'Synthetic governed operator',
      sessionId: session.sessionId,
      actionDigest,
      config: webauthn,
    });
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
    return completeRegistration(tx, { userId: user.id, response, actionDigest, config: webauthn });
  });

  const stored = await db.webAuthnCredential.findUniqueOrThrow({
    where: { id: enrolled.credentialRecordId },
    select: { publicKey: true },
  });

  // Enrollment alone grants nothing. This is the only path that turns the
  // pending credential into an active one and the only path that creates a
  // capability grant.
  await activateGovernedPrivileges({
    accountId: user.id,
    credential: {
      credentialRecordId: enrolled.credentialRecordId,
      credentialId: enrolled.credentialId,
      publicKey: stored.publicKey,
      status: 'PENDING',
    },
    capabilities: input.capabilities,
    displayName: input.displayName,
  });

  const operator: GovernedOperator = {
    userId: user.id,
    email: user.email,
    role,
    session,
    identity: session.identity,
    credentialRecordId: enrolled.credentialRecordId,
    credentialId: enrolled.credentialId,
    authenticator,
    webauthn,
  };

  if (input.elevate !== false) await elevateOperator(operator);
  return operator;
}

/**
 * Performs a real assertion ceremony and mints the immutable fifteen-minute
 * elevation. Activity never extends an existing elevation, so a suite that
 * needs a fresh window must call this again.
 */
export async function elevateOperator(operator: GovernedOperator, now?: Date) {
  const completed = await db.$transaction(async (tx) => {
    const options = await beginAssertion(tx, {
      userId: operator.userId,
      sessionId: operator.session.sessionId,
      purpose: 'ELEVATION',
      actionDigest: null,
      config: operator.webauthn,
      now,
    });
    const response = operator.authenticator.assertion(
      options.challenge,
    ) as unknown as AuthenticationResponse;
    return completeAssertion(tx, {
      userId: operator.userId,
      response,
      purpose: 'ELEVATION',
      actionDigest: null,
      config: operator.webauthn,
      now,
    });
  });

  const session = await db.$transaction((tx) => resolveAuthSession(tx, operator.identity, now));
  if (!session) throw new Error('the registered session must resolve');
  return db.$transaction((tx) =>
    issueElevation(tx, { session, credentialRecordId: completed.credentialRecordId, now }),
  );
}

/**
 * The session user a mocked `auth()` must return for this operator.
 *
 * The legacy fields stay because the ordinary administrative routes still read
 * them; `authSessionIdentity` is what the step-up guard re-resolves against the
 * registry before it will consider any capability or elevation.
 */
export function governedSessionUser(operator: GovernedOperator) {
  return {
    id: operator.userId,
    role: operator.role,
    email: operator.email,
    authSessionIdentity: operator.identity,
  };
}
