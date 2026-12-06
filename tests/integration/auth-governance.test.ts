import { randomUUID } from 'node:crypto';
import { verifyAuthenticationResponse } from '@simplewebauthn/server';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { fromBase64Url, toBase64Url } from '@/lib/auth/base64url';
import type { AuthCapability } from '@/lib/auth/capabilities';
import { activeCapabilities, principalForUser, requireActionCapability, revokeExpiredGrants } from '@/lib/auth/capabilities';
import { enrollmentActionDigest, passwordChangeActionDigest } from '@/lib/auth/action-digests';
import { recordSecurityAuditEvent } from '@/lib/auth/audit';
import {
  ELEVATION_WINDOW_MS,
  findFreshElevation,
  issueElevation,
  revokeAllElevations,
  revokeElevation,
} from '@/lib/auth/elevation';
import { resolveWebAuthnConfig, type WebAuthnEnvironmentConfig } from '@/lib/auth/environment';
import {
  issueAuthSession,
  reassertAuthSession,
  resolveAuthSession,
  revokeAllAuthSessions,
  revokeAuthSession,
  type IssuedAuthSession,
} from '@/lib/auth/session-registry';
import {
  beginAssertion,
  beginRegistration,
  CHALLENGE_LIFETIME_MS,
  completeAssertion,
  completeRegistration,
  stableUserHandle,
  WebAuthnError,
  type ChallengePurpose,
} from '@/lib/auth/webauthn';
import { activateGovernedPrivileges } from '../fixtures/auth-governance';
import { cleanupFixtures, createUser, db } from '../fixtures/database';
import { foreignSigningKey, SoftwareAuthenticator } from '../fixtures/software-authenticator';

// Genuine WebAuthn, session and elevation regressions for the database lane.
//
// Every ceremony below is a real ES256 signature verified by the server against
// the stored public key. Nothing stubs a factor and nothing adds a production
// bypass: a rejection is produced by genuinely changing what was signed, what
// was asserted, or which environment the ceremony claims.

const config = resolveWebAuthnConfig('LOCAL');
if (!config) throw new Error('the database lane must declare a LOCAL WebAuthn configuration');
const environment = config.environment;

type RegistrationResponse = Parameters<typeof completeRegistration>[1]['response'];
type AuthenticationResponse = Parameters<typeof completeAssertion>[1]['response'];

interface Operator {
  userId: string;
  email: string;
  session: IssuedAuthSession;
  authenticator: SoftwareAuthenticator;
  credentialRecordId: string;
  credentialId: string;
}

function newAuthenticator(userId: string): SoftwareAuthenticator {
  return new SoftwareAuthenticator({
    rpId: (config as WebAuthnEnvironmentConfig).rpId,
    origin: (config as WebAuthnEnvironmentConfig).origins[0],
    userHandle: Buffer.from(stableUserHandle(userId), 'base64url'),
  });
}

async function issueSession(userId: string, privileged = false): Promise<IssuedAuthSession> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { sessionEpoch: true, authRecoveryEpoch: true },
  });
  return db.$transaction((tx) => issueAuthSession(tx, {
    userId,
    privileged,
    passwordEpoch: user.sessionEpoch,
    sessionEpoch: user.sessionEpoch,
    recoveryEpoch: user.authRecoveryEpoch,
  }));
}

async function enrol(userId: string, sessionId: string, authenticator: SoftwareAuthenticator) {
  const actionDigest = enrollmentActionDigest(userId, environment);
  return db.$transaction(async (tx) => {
    const options = await beginRegistration(tx, {
      userId,
      userName: `${userId}@example.invalid`,
      userDisplayName: 'Governed operator',
      sessionId,
      actionDigest,
      config: config as WebAuthnEnvironmentConfig,
    });
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
    return completeRegistration(tx, { userId, response, actionDigest, config: config as WebAuthnEnvironmentConfig });
  });
}

/** A plain account holding a PENDING, powerless credential. */
async function pendingOperator(): Promise<Operator> {
  const user = await createUser('USER');
  const session = await issueSession(user.id);
  const authenticator = newAuthenticator(user.id);
  const enrolled = await enrol(user.id, session.sessionId, authenticator);
  return {
    userId: user.id,
    email: user.email,
    session,
    authenticator,
    credentialRecordId: enrolled.credentialRecordId,
    credentialId: enrolled.credentialId,
  };
}

/** An account whose credential has been activated through governed bootstrap. */
async function governedOperator(capabilities: readonly AuthCapability[] = ['ACCOUNT_RECOVERY_APPROVAL']): Promise<Operator> {
  const operator = await pendingOperator();
  const stored = await db.webAuthnCredential.findUniqueOrThrow({
    where: { id: operator.credentialRecordId },
    select: { id: true, credentialId: true, publicKey: true, status: true },
  });
  await activateGovernedPrivileges({
    accountId: operator.userId,
    credential: {
      credentialRecordId: stored.id,
      credentialId: stored.credentialId,
      publicKey: stored.publicKey,
      status: stored.status,
    },
    capabilities,
  });
  return operator;
}

async function assertCeremony(
  operator: Operator,
  input: {
    purpose?: ChallengePurpose;
    actionDigest?: string | null;
    overrides?: Parameters<SoftwareAuthenticator['assertion']>[1];
    now?: Date;
    allowPendingCredentialRecordId?: string | null;
    additionalCredentialRecordIds?: readonly string[];
  } = {},
) {
  const purpose = input.purpose ?? 'ELEVATION';
  const actionDigest = input.actionDigest ?? null;
  return db.$transaction(async (tx) => {
    const options = await beginAssertion(tx, {
      userId: operator.userId,
      sessionId: operator.session.sessionId,
      purpose,
      actionDigest,
      config: config as WebAuthnEnvironmentConfig,
      additionalCredentialRecordIds: input.additionalCredentialRecordIds,
      now: input.now,
    });
    const response = operator.authenticator.assertion(
      options.challenge,
      input.overrides,
    ) as unknown as AuthenticationResponse;
    return completeAssertion(tx, {
      userId: operator.userId,
      response,
      purpose,
      actionDigest,
      config: config as WebAuthnEnvironmentConfig,
      allowPendingCredentialRecordId: input.allowPendingCredentialRecordId,
      now: input.now,
    });
  });
}

async function elevate(operator: Operator, now?: Date) {
  const completed = await assertCeremony(operator, { now });
  const session = await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity, now));
  if (!session) throw new Error('the registered session must resolve');
  const elevation = await db.$transaction((tx) => issueElevation(tx, {
    session,
    credentialRecordId: completed.credentialRecordId,
    now,
  }));
  return { session, elevation, completed };
}

/**
 * Re-encodes a DER ECDSA signature with two redundant zero bytes in front of r.
 *
 * r and s are unchanged, so the signature stays cryptographically identical,
 * but the pinned library's conversion now produces a raw signature of the wrong
 * length — exactly the state a genuinely short component puts it in.
 */
function widenFirstDerComponent(der: Uint8Array): Uint8Array {
  const rLength = der[3];
  const rStart = 4;
  const rEnd = rStart + rLength;
  const sLength = der[rEnd + 1];
  const sStart = rEnd + 2;
  const sEnd = sStart + sLength;

  const r = Buffer.concat([Buffer.from([0x00, 0x00]), Buffer.from(der.subarray(rStart, rEnd))]);
  const s = Buffer.from(der.subarray(sStart, sEnd));
  const content = Buffer.concat([
    Buffer.from([0x02, r.length]), r,
    Buffer.from([0x02, s.length]), s,
  ]);
  return new Uint8Array(Buffer.concat([Buffer.from([0x30, content.length]), content]));
}

afterEach(async () => { await cleanupFixtures(); });
afterAll(async () => { await db.$disconnect(); });

describe('WebAuthn enrollment', () => {
  it('verifies a genuine registration signature and stores a powerless PENDING credential', async () => {
    const operator = await pendingOperator();
    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId },
      select: { status: true, counter: true, rpId: true, environment: true, publicKey: true, userHandle: true },
    });
    expect(stored.status).toBe('PENDING');
    expect(stored.counter).toBe(0);
    expect(stored.rpId).toBe(config?.rpId);
    expect(stored.environment).toBe('LOCAL');
    // The stored key is canonical base64url COSE material, never raw text.
    expect(stored.publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(stored.userHandle).toBe(stableUserHandle(operator.userId));

    // Enrollment alone grants nothing at all.
    await db.$transaction(async (tx) => {
      expect(await principalForUser(tx, operator.userId)).toBeNull();
      expect([...(await activeCapabilities(tx, 'principal-that-does-not-exist'))]).toEqual([]);
    });
  });

  it('rejects a registration for another relying party', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    await expect(db.$transaction(async (tx) => {
      const options = await beginRegistration(tx, {
        userId: user.id, userName: user.email, userDisplayName: 'Operator',
        sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = authenticator.attestation(options.challenge, { rpId: 'evil.example' }) as unknown as RegistrationResponse;
      return completeRegistration(tx, { userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig });
    })).rejects.toThrow();
  });

  it('rejects a registration reporting another origin', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    await expect(db.$transaction(async (tx) => {
      const options = await beginRegistration(tx, {
        userId: user.id, userName: user.email, userDisplayName: 'Operator',
        sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = authenticator.attestation(options.challenge, {
        origin: 'https://evil.example',
      }) as unknown as RegistrationResponse;
      return completeRegistration(tx, { userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig });
    })).rejects.toThrow();
  });

  it('rejects a registration without user verification', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    await expect(db.$transaction(async (tx) => {
      const options = await beginRegistration(tx, {
        userId: user.id, userName: user.email, userDisplayName: 'Operator',
        sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = authenticator.attestation(options.challenge, { userVerified: false }) as unknown as RegistrationResponse;
      return completeRegistration(tx, { userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig });
    })).rejects.toThrow();
  });

  it('refuses to spend one challenge twice', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const options = await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;

    await db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));
    await expect(db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_SPENT' });
  });

  it('refuses an expired challenge', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    const options = await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig, now: issuedAt,
    }));
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
    const expired = new Date(issuedAt.getTime() + CHALLENGE_LIFETIME_MS + 1);

    await expect(db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig, now: expired,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
  });

  it('refuses a challenge issued for another action', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const options = await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;

    // A proof minted for enrollment can never satisfy a password change.
    await expect(db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response, actionDigest: passwordChangeActionDigest(user.id, environment),
      config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_ACTION' });
  });

  it('refuses a challenge issued for another purpose', async () => {
    const operator = await governedOperator();
    const options = await db.$transaction((tx) => beginAssertion(tx, {
      userId: operator.userId, sessionId: operator.session.sessionId, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = operator.authenticator.assertion(options.challenge) as unknown as AuthenticationResponse;

    // The elevation challenge must not be spendable as a password-change proof.
    await expect(db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId, response, purpose: 'PASSWORD_CHANGE',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
  });

  it('refuses a challenge belonging to another environment', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const options = await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = authenticator.attestation(options.challenge) as unknown as RegistrationResponse;
    const otherEnvironment: WebAuthnEnvironmentConfig = {
      environment: 'PREVIEW', rpId: config?.rpId ?? 'localhost', origins: [...(config?.origins ?? [])],
    };

    await expect(db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response, actionDigest, config: otherEnvironment,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_ENVIRONMENT' });
  });

  it('records the backup state and device type the authenticator reported', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const authenticator = newAuthenticator(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const enrolled = await db.$transaction(async (tx) => {
      const options = await beginRegistration(tx, {
        userId: user.id, userName: user.email, userDisplayName: 'Operator',
        sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
      const response = authenticator.attestation(options.challenge, {
        backupEligible: true, backupState: true,
      }) as unknown as RegistrationResponse;
      return completeRegistration(tx, {
        userId: user.id, response, actionDigest, config: config as WebAuthnEnvironmentConfig,
      });
    });

    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: enrolled.credentialRecordId },
      select: { backedUp: true, deviceType: true, counter: true },
    });
    // A synced passkey is recorded as such rather than being normalised away.
    expect(stored.backedUp).toBe(true);
    expect(stored.deviceType).toBe('multiDevice');
    expect(stored.counter).toBe(0);
  });

  it('supersedes an outstanding challenge rather than leaving two usable ones', async () => {
    const user = await createUser('USER');
    const session = await issueSession(user.id);
    const actionDigest = enrollmentActionDigest(user.id, environment);
    const first = await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));
    await db.$transaction((tx) => beginRegistration(tx, {
      userId: user.id, userName: user.email, userDisplayName: 'Operator',
      sessionId: session.sessionId, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }));

    const stale = newAuthenticator(user.id).attestation(first.challenge) as unknown as RegistrationResponse;
    await expect(db.$transaction((tx) => completeRegistration(tx, {
      userId: user.id, response: stale, actionDigest, config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_SPENT' });
  });
});

describe('WebAuthn assertion', () => {
  it('verifies a genuine assertion and advances the stored counter', async () => {
    const operator = await governedOperator();
    const before = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId }, select: { counter: true, lastUsedAt: true },
    });
    const completed = await assertCeremony(operator);
    expect(completed.userVerified).toBe(true);
    expect(completed.credentialRecordId).toBe(operator.credentialRecordId);

    const after = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId }, select: { counter: true, lastUsedAt: true },
    });
    expect(after.counter).toBe(before.counter + 1);
    expect(after.lastUsedAt).not.toBeNull();
  });

  it('refuses a PENDING credential for ordinary elevation', async () => {
    const operator = await pendingOperator();
    await expect(assertCeremony(operator)).rejects.toMatchObject({ code: 'NO_ACTIVE_CREDENTIAL' });
  });

  it('accepts a PENDING credential only when the ceremony names that record', async () => {
    const operator = await pendingOperator();
    const completed = await assertCeremony(operator, {
      purpose: 'RECOVERY_SUBJECT_PROOF',
      additionalCredentialRecordIds: [operator.credentialRecordId],
      allowPendingCredentialRecordId: operator.credentialRecordId,
    });
    expect(completed.credentialRecordId).toBe(operator.credentialRecordId);
  });

  it('refuses a PENDING credential that the ceremony does not name', async () => {
    const operator = await pendingOperator();
    // Offering the pending credential to the ceremony is not enough on its own:
    // the verification step must also name the exact record.
    await expect(assertCeremony(operator, {
      purpose: 'RECOVERY_SUBJECT_PROOF',
      additionalCredentialRecordIds: [operator.credentialRecordId],
    })).rejects.toMatchObject({ code: 'ASSERTION_CREDENTIAL' });
  });

  it('refuses an assertion signed by a different key', async () => {
    const operator = await governedOperator();
    await expect(assertCeremony(operator, { overrides: { foreignKey: foreignSigningKey() } }))
      .rejects.toMatchObject({ name: 'WebAuthnError' });
  });

  it('refuses an assertion for another relying party or origin', async () => {
    const operator = await governedOperator();
    await expect(assertCeremony(operator, { overrides: { rpId: 'evil.example' } })).rejects.toThrow();
    await expect(assertCeremony(operator, { overrides: { origin: 'https://evil.example' } })).rejects.toThrow();
  });

  it('refuses an assertion without user verification', async () => {
    const operator = await governedOperator();
    await expect(assertCeremony(operator, { overrides: { userVerified: false } })).rejects.toThrow();
  });

  it('accepts a synced credential that reports a zero counter', async () => {
    const operator = await governedOperator();
    // A synced passkey legitimately reports no counter at all. Refusing it would
    // lock out every multi-device credential, so zero against zero is admitted
    // while a genuine regression from a non-zero counter still is not.
    const completed = await assertCeremony(operator, {
      overrides: { counter: 0, backupEligible: true, backupState: true },
    });
    expect(completed.userVerified).toBe(true);

    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId }, select: { counter: true },
    });
    expect(stored.counter).toBe(0);
  });

  it('accepts a genuine signature whose DER component is narrower than the curve width', async () => {
    const operator = await governedOperator();
    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId },
      select: { publicKey: true, transports: true },
    });
    const options = await db.$transaction((tx) => beginAssertion(tx, {
      userId: operator.userId, sessionId: operator.session.sessionId, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = operator.authenticator.assertion(options.challenge) as unknown as AuthenticationResponse;

    // @simplewebauthn/server v9.0.3 converts a DER signature by stripping one
    // leading zero byte and padding nothing, so a component narrower than the
    // P-256 width yields a raw signature of the wrong length and a genuine
    // signature is reported unverified. Two redundant zero bytes reproduce that
    // wrong-length conversion exactly without altering r or s, so this proves
    // the corrected verification is wired into the real ceremony rather than
    // only into a helper.
    const widened = widenFirstDerComponent(fromBase64Url(response.response.signature));
    const widenedResponse = {
      ...response,
      response: { ...response.response, signature: toBase64Url(widened) },
    } as unknown as AuthenticationResponse;

    const direct = await verifyAuthenticationResponse({
      response: widenedResponse,
      expectedChallenge: options.challenge,
      expectedOrigin: (config as WebAuthnEnvironmentConfig).origins,
      expectedRPID: (config as WebAuthnEnvironmentConfig).rpId,
      requireUserVerification: true,
      authenticator: {
        credentialID: fromBase64Url(operator.credentialId),
        credentialPublicKey: fromBase64Url(stored.publicKey),
        counter: 0,
        transports: stored.transports as never,
      },
    });
    // If the pinned conversion ever stopped mishandling this, the assertion
    // below would prove nothing, so the refusal is pinned first.
    expect(direct.verified).toBe(false);

    const completed = await db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId, response: widenedResponse, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    expect(completed.credentialRecordId).toBe(operator.credentialRecordId);
  });

  it('still refuses a widened signature made by a different key', async () => {
    const operator = await governedOperator();
    const options = await db.$transaction((tx) => beginAssertion(tx, {
      userId: operator.userId, sessionId: operator.session.sessionId, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = operator.authenticator.assertion(options.challenge, {
      foreignKey: foreignSigningKey(),
    }) as unknown as AuthenticationResponse;
    const widened = widenFirstDerComponent(fromBase64Url(response.response.signature));

    await expect(db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId,
      response: {
        ...response,
        response: { ...response.response, signature: toBase64Url(widened) },
      } as unknown as AuthenticationResponse,
      purpose: 'ELEVATION', actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'ASSERTION_REJECTED' });
  });

  it('refuses a signature counter that goes backwards', async () => {
    const operator = await governedOperator();
    await assertCeremony(operator);
    const stored = await db.webAuthnCredential.findUniqueOrThrow({
      where: { id: operator.credentialRecordId }, select: { counter: true },
    });
    expect(stored.counter).toBeGreaterThan(0);
    await expect(assertCeremony(operator, { overrides: { counter: stored.counter - 1 } })).rejects.toThrow();
  });

  it('refuses a replayed assertion', async () => {
    const operator = await governedOperator();
    const options = await db.$transaction((tx) => beginAssertion(tx, {
      userId: operator.userId, sessionId: operator.session.sessionId, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = operator.authenticator.assertion(options.challenge) as unknown as AuthenticationResponse;
    await db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId, response, purpose: 'ELEVATION', actionDigest: null,
      config: config as WebAuthnEnvironmentConfig,
    }));
    // The challenge is spent by the first completion, so replaying the very
    // same signed response cannot be admitted a second time.
    await expect(db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId, response, purpose: 'ELEVATION', actionDigest: null,
      config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_SPENT' });
  });

  it('refuses a password-only payload, because a password is not a second factor', async () => {
    const operator = await governedOperator();
    await expect(db.$transaction((tx) => completeAssertion(tx, {
      userId: operator.userId,
      response: { password: 'Isolated-password-42!', currentPassword: 'x' } as unknown as AuthenticationResponse,
      purpose: 'ELEVATION', actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_MISSING' });
  });

  it('refuses a challenge minted for one account when presented by another', async () => {
    const first = await governedOperator();
    const second = await governedOperator();
    const options = await db.$transaction((tx) => beginAssertion(tx, {
      userId: first.userId, sessionId: first.session.sessionId, purpose: 'ELEVATION',
      actionDigest: null, config: config as WebAuthnEnvironmentConfig,
    }));
    const response = first.authenticator.assertion(options.challenge) as unknown as AuthenticationResponse;
    await expect(db.$transaction((tx) => completeAssertion(tx, {
      userId: second.userId, response, purpose: 'ELEVATION', actionDigest: null,
      config: config as WebAuthnEnvironmentConfig,
    }))).rejects.toMatchObject({ code: 'CHALLENGE_INVALID' });
  });

  it('refuses an assertion for a revoked credential', async () => {
    const operator = await governedOperator();
    await db.webAuthnCredential.update({
      where: { id: operator.credentialRecordId },
      data: { revokedAt: new Date(), revokedReason: 'USER_REVOKED' },
    });
    await expect(assertCeremony(operator)).rejects.toMatchObject({ code: 'NO_ACTIVE_CREDENTIAL' });
  });
});

describe('session registry and elevation', () => {
  it('opens an exact fifteen-minute window and never extends it', async () => {
    const operator = await governedOperator();
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    const { elevation } = await elevate(operator, issuedAt);
    expect(elevation.expiresAt.getTime() - elevation.issuedAt.getTime()).toBe(ELEVATION_WINDOW_MS);
    expect(ELEVATION_WINDOW_MS).toBe(15 * 60_000);

    // Activity does not slide the window: a second assertion creates a new row.
    const second = await elevate(operator, new Date(issuedAt.getTime() + 60_000));
    expect(second.elevation.elevationId).not.toBe(elevation.elevationId);
    const first = await db.authElevation.findUniqueOrThrow({ where: { id: elevation.elevationId } });
    expect(first.expiresAt.getTime()).toBe(elevation.expiresAt.getTime());
  });

  it('reports a window as fresh only inside its bounds', async () => {
    const operator = await governedOperator();
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    const { session, elevation } = await elevate(operator, issuedAt);

    const inside = await db.$transaction((tx) => findFreshElevation(tx, {
      session, now: new Date(elevation.expiresAt.getTime() - 1),
    }));
    expect(inside?.elevationId).toBe(elevation.elevationId);

    const outside = await db.$transaction((tx) => findFreshElevation(tx, {
      session, now: new Date(elevation.expiresAt.getTime() + 1),
    }));
    expect(outside).toBeNull();
  });

  it('clips an elevation to the session that produced it', async () => {
    const operator = await governedOperator();
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    const session = await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity, issuedAt));
    if (!session) throw new Error('session must resolve');

    // An elevation may never outlive the password session that produced it.
    const nearExpiry = { ...session, expiresAt: new Date(issuedAt.getTime() + 60_000) };
    const elevation = await db.$transaction((tx) => issueElevation(tx, {
      session: nearExpiry, credentialRecordId: operator.credentialRecordId, now: issuedAt,
    }));
    expect(elevation.expiresAt.getTime()).toBe(nearExpiry.expiresAt.getTime());
  });

  it('refuses to elevate a session that can no longer be elevated', async () => {
    const operator = await governedOperator();
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    const session = await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity, issuedAt));
    if (!session) throw new Error('session must resolve');
    await expect(db.$transaction((tx) => issueElevation(tx, {
      session: { ...session, expiresAt: issuedAt },
      credentialRecordId: operator.credentialRecordId,
      now: issuedAt,
    }))).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  it('ends a window at once when the credential it came from is revoked', async () => {
    const operator = await governedOperator();
    const { session } = await elevate(operator);
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session }))).not.toBeNull();

    await db.webAuthnCredential.update({
      where: { id: operator.credentialRecordId },
      data: { revokedAt: new Date(), revokedReason: 'USER_REVOKED' },
    });
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session }))).toBeNull();
  });

  it('ends a window when it is revoked individually or account-wide', async () => {
    const operator = await governedOperator();
    const first = await elevate(operator);
    const second = await elevate(operator);

    await db.$transaction((tx) => revokeElevation(tx, first.elevation.elevationId, 'OPERATOR_ENDED'));
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session: first.session })))
      .not.toBe(first.elevation.elevationId);

    const revoked = await db.$transaction((tx) => revokeAllElevations(tx, operator.userId, 'ACCOUNT_RECOVERY'));
    expect(revoked).toBeGreaterThan(0);
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session: second.session }))).toBeNull();
  });

  it('invalidates a session and every elevation when the account epoch advances', async () => {
    const operator = await governedOperator();
    const { session } = await elevate(operator);
    expect(await db.$transaction((tx) => findFreshElevation(tx, { session }))).not.toBeNull();

    await db.user.update({ where: { id: operator.userId }, data: { sessionEpoch: { increment: 1 } } });

    // The registry refuses to resolve the session at all, and the admission
    // boundary re-check agrees. A caller holding the stale object therefore has
    // no way to reach the elevation it was minted with.
    expect(await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity))).toBeNull();
    expect(await db.$transaction((tx) => reassertAuthSession(tx, session))).toBe(false);
  });

  it('revokes one session without touching another, and can revoke all', async () => {
    const operator = await governedOperator();
    const other = await issueSession(operator.userId);

    await db.$transaction((tx) => revokeAuthSession(tx, operator.session.sessionId, 'USER_REVOKED'));
    expect(await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity))).toBeNull();
    expect(await db.$transaction((tx) => resolveAuthSession(tx, other.identity))).not.toBeNull();

    const revoked = await db.$transaction((tx) => revokeAllAuthSessions(tx, operator.userId, 'SIGN_OUT_EVERYWHERE'));
    expect(revoked).toBeGreaterThan(0);
    expect(await db.$transaction((tx) => resolveAuthSession(tx, other.identity))).toBeNull();
  });

  it('refuses an expired session and an unknown identity', async () => {
    const operator = await governedOperator();
    const issuedAt = new Date('2026-01-01T00:00:00.000Z');
    expect(await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity, issuedAt))).not.toBeNull();
    expect(await db.$transaction((tx) => resolveAuthSession(
      tx, operator.session.identity, new Date(operator.session.expiresAt.getTime() + 1),
    ))).toBeNull();
    expect(await db.$transaction((tx) => resolveAuthSession(tx, 'not-a-real-identity'))).toBeNull();
    expect(await db.$transaction((tx) => resolveAuthSession(tx, ''))).toBeNull();
    expect(await db.$transaction((tx) => resolveAuthSession(tx, null))).toBeNull();
  });
});

describe('capability grants and separation of duties', () => {
  it('grants nothing until governed activation, then grants exactly what was approved', async () => {
    const pending = await pendingOperator();
    await db.$transaction(async (tx) => {
      expect(await principalForUser(tx, pending.userId)).toBeNull();
      await expect(requireActionCapability(tx, pending.userId, 'orders/[id]', null))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
    });

    const governed = await governedOperator(['ACCOUNT_RECOVERY_APPROVAL']);
    await db.$transaction(async (tx) => {
      const principalId = await principalForUser(tx, governed.userId);
      expect(principalId).not.toBeNull();
      const held = await activeCapabilities(tx, principalId as string);
      expect([...held]).toEqual(['ACCOUNT_RECOVERY_APPROVAL']);

      // A recovery approval is not a financial, pricing or order capability.
      await expect(requireActionCapability(tx, governed.userId, 'marketplace/finance', 'ISSUE_REFUND'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
      await expect(requireActionCapability(tx, governed.userId, 'marketplace/pricing', 'ACTIVATE'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
      await expect(requireActionCapability(tx, governed.userId, 'orders/[id]', null))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
    });
  });

  it('lets an approved financial capability authorize its own action and no other', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    await db.$transaction(async (tx) => {
      await expect(requireActionCapability(tx, operator.userId, 'marketplace/finance', 'ISSUE_REFUND'))
        .resolves.toMatchObject({ capabilities: ['FINANCIAL_EXECUTION'] });
      await expect(requireActionCapability(tx, operator.userId, 'marketplace/finance', 'RESERVE_REFUND'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });
      await expect(requireActionCapability(tx, operator.userId, 'marketplace/finance', 'NOT_AN_ACTION'))
        .rejects.toMatchObject({ code: 'UNMAPPED_ACTION' });
    });
  });

  it('stops honouring a grant once its validity has elapsed', async () => {
    const operator = await governedOperator(['ACCOUNT_RECOVERY_APPROVAL']);
    const principalId = await db.$transaction((tx) => principalForUser(tx, operator.userId));
    if (!principalId) throw new Error('activation must bind a principal');

    // A grant's validity is immutable: the retention trigger permits only
    // revokedAt and revokedReason to move, so an elapsed grant cannot be
    // manufactured by rewriting one. It has to be written already elapsed,
    // which is exactly the state a lapsed grant is in.
    //
    // The manifest is the one that already governs this principal: a grant with
    // no manifest provenance is refused by the database, which is the point.
    const binding = await db.authPrincipalAccount.findUniqueOrThrow({
      where: { accountId: operator.userId },
      select: { manifestId: true },
    });
    if (!binding.manifestId) throw new Error('activation must record manifest provenance');
    const elapsed = await db.authGrant.create({
      data: {
        principalId, capability: 'PRICING_MANAGE', manifestId: binding.manifestId,
        expiresAt: new Date(Date.now() - 1000),
      },
      select: { id: true },
    });
    await expect(db.authGrant.update({
      where: { id: elapsed.id }, data: { expiresAt: new Date(Date.now() + 60_000) },
    })).rejects.toThrow();

    await db.$transaction(async (tx) => {
      // The read path filters on validity, so an elapsed grant is never held.
      expect([...(await activeCapabilities(tx, principalId))]).toEqual(['ACCOUNT_RECOVERY_APPROVAL']);
      await expect(requireActionCapability(tx, operator.userId, 'marketplace/pricing', 'DRAFT'))
        .rejects.toMatchObject({ code: 'MISSING_CAPABILITY' });

      // The sweep frees the active slot without deleting retained history.
      const swept = await revokeExpiredGrants(tx);
      expect(swept).toBeGreaterThan(0);
      expect([...(await activeCapabilities(tx, principalId))]).toEqual(['ACCOUNT_RECOVERY_APPROVAL']);
    });

    const after = await db.authGrant.findUniqueOrThrow({
      where: { id: elapsed.id }, select: { revokedAt: true, revokedReason: true },
    });
    expect(after.revokedAt).not.toBeNull();
    expect(after.revokedReason).toBe('EXPIRED');
  });
});

describe('append-only security audit', () => {
  it('chains each event to its predecessor and advances the head', async () => {
    const operator = await governedOperator();
    const correlationId = `audit-${randomUUID()}`;
    // The chain is per environment and every row is retained, so the chain
    // already has a head from earlier events in this disposable database. What
    // must hold is that each new event links to the head that preceded it.
    const headBefore = await db.$queryRaw<Array<{ headDigest: string | null; eventCount: number }>>`
      SELECT "headDigest", "eventCount" FROM "SecurityAuditChainHead"
       WHERE "environment" = ${environment}::"AuthEnvironment"
    `;
    expect(headBefore).toHaveLength(1);

    const written = await db.$transaction(async (tx) => {
      const first = await recordSecurityAuditEvent(tx, {
        environment, category: 'PRIVILEGED_ADMISSION', outcome: 'ALLOWED',
        action: 'ISSUE_REFUND', scope: 'marketplace/finance',
        actorUserId: operator.userId, correlationId, resultCode: 'ADMITTED',
        evidence: { refundId: 'refund-1', amountPence: 500 },
      });
      const second = await recordSecurityAuditEvent(tx, {
        environment, category: 'PRIVILEGED_DENIAL', outcome: 'DENIED',
        action: 'RESERVE_REFUND', scope: 'marketplace/finance',
        actorUserId: operator.userId, correlationId, resultCode: 'MISSING_CAPABILITY',
      });
      return { first, second };
    });

    const rows = await db.securityAuditEvent.findMany({
      where: { correlationId }, orderBy: { occurredAt: 'asc' },
      select: { id: true, digest: true, previousDigest: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows[0].id).toBe(written.first.id);
    expect(rows[0].previousDigest).toBe(headBefore[0].headDigest);
    expect(rows[1].previousDigest).toBe(rows[0].digest);
    expect(rows[1].digest).toBe(written.second.digest);
    expect(rows[0].digest).not.toBe(rows[1].digest);

    const heads = await db.$queryRaw<Array<{ headDigest: string; eventCount: number }>>`
      SELECT "headDigest", "eventCount" FROM "SecurityAuditChainHead"
       WHERE "environment" = ${environment}::"AuthEnvironment"
    `;
    expect(heads[0].headDigest).toBe(written.second.digest);
    expect(Number(heads[0].eventCount)).toBe(Number(headBefore[0].eventCount) + 2);
  });

  it('refuses to store a forbidden evidence key at all', async () => {
    const operator = await governedOperator();
    const correlationId = `audit-${randomUUID()}`;
    await db.$transaction((tx) => recordSecurityAuditEvent(tx, {
      environment, category: 'AUTHENTICATION', outcome: 'ALLOWED', action: 'PASSWORD_CHANGE',
      actorUserId: operator.userId, correlationId, resultCode: 'CHANGED',
      evidence: {
        password: 'never-stored',
        token: 'never-stored',
        assertion: 'never-stored',
        email: 'person@example.invalid',
        challenge: 'never-stored',
        credentialRecordId: 'cred-1',
      },
    }));

    const row = await db.securityAuditEvent.findFirstOrThrow({
      where: { correlationId }, select: { evidence: true },
    });
    const evidence = row.evidence as Record<string, unknown>;
    expect(evidence).toEqual({ credentialRecordId: 'cred-1' });
    expect(JSON.stringify(row.evidence)).not.toContain('never-stored');
  });

  it('refuses to update or delete an audit event', async () => {
    const operator = await governedOperator();
    const correlationId = `audit-${randomUUID()}`;
    const written = await db.$transaction((tx) => recordSecurityAuditEvent(tx, {
      environment, category: 'REVOCATION', outcome: 'ALLOWED', action: 'CREDENTIAL_REVOKED',
      actorUserId: operator.userId, correlationId, resultCode: 'REVOKED',
    }));

    await expect(db.$executeRaw`
      UPDATE "SecurityAuditEvent" SET "resultCode" = 'TAMPERED' WHERE "id" = ${written.id}
    `).rejects.toThrow();
    await expect(db.$executeRaw`
      DELETE FROM "SecurityAuditEvent" WHERE "id" = ${written.id}
    `).rejects.toThrow();

    const survivor = await db.securityAuditEvent.findUniqueOrThrow({
      where: { id: written.id }, select: { resultCode: true },
    });
    expect(survivor.resultCode).toBe('REVOKED');
  });

  it('refuses an event with no action, correlation id or result code', async () => {
    await expect(db.$transaction((tx) => recordSecurityAuditEvent(tx, {
      environment, category: 'GRANT', outcome: 'ALLOWED', action: '',
      correlationId: '', resultCode: '',
    }))).rejects.toThrow(/action, correlationId and resultCode/);
  });
});

describe('error surface', () => {
  it('reports a WebAuthn failure as a typed, coded refusal rather than a 500', async () => {
    const operator = await governedOperator();
    const failure = await assertCeremony(operator, { overrides: { foreignKey: foreignSigningKey() } })
      .then(() => null, (thrown: unknown) => thrown);
    expect(failure).toBeInstanceOf(WebAuthnError);
    if (!(failure instanceof WebAuthnError)) throw new Error('a foreign signature must be refused, not admitted');
    expect(typeof failure.code).toBe('string');
    expect(failure.status).toBeGreaterThanOrEqual(400);
  });
});
