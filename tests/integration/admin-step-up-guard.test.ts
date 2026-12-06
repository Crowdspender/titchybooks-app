import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { enrollmentActionDigest } from '@/lib/auth/action-digests';
import { toBase64Url } from '@/lib/auth/base64url';
import {
  capabilitiesForAction,
  type AuthCapability,
  type ProtectedSurface,
} from '@/lib/auth/capabilities';
import {
  ELEVATION_WINDOW_MS,
  issueElevation,
  revokeElevation,
} from '@/lib/auth/elevation';
import { resolveWebAuthnConfig, type WebAuthnEnvironmentConfig } from '@/lib/auth/environment';
import {
  issueAuthSession,
  resolveAuthSession,
  revokeAuthSession,
  type IssuedAuthSession,
} from '@/lib/auth/session-registry';
import {
  beginAssertion,
  beginRegistration,
  completeAssertion,
  completeRegistration,
  stableUserHandle,
} from '@/lib/auth/webauthn';
import {
  CapabilityDeniedError,
  StepUpRequiredError,
  consumePrivilegedMutationLimit,
  privilegedFloodKey,
  reassertElevatedAuthorization,
  requireElevatedCapability,
} from '@/lib/marketplace/step-up-guard';
import { activateGovernedPrivileges } from '../fixtures/auth-governance';
import { cleanupFixtures, createUser, db } from '../fixtures/database';
import { SoftwareAuthenticator } from '../fixtures/software-authenticator';

// Administrator step-up admission, exercised for real.
//
// The routes' own unit suites mock this guard, so until now nothing proved that
// a protected mutation is actually admitted or refused. Every branch below runs
// the real guard against the real database: the capability comes from a governed
// bootstrap activation, the elevation comes from a genuinely verified ES256
// assertion, and the session is re-resolved from the registry.
//
// The only substitution is the NextAuth cookie read. `auth()` cannot see a
// cookie outside a request, so presenting the session identity here is exactly
// what presenting the cookie does — the guard still re-resolves that identity
// from the database and refuses one that belongs to another account. No factor
// verification is stubbed and no production bypass exists.

const sessionState = vi.hoisted(() => ({ identity: null as string | null }));

vi.mock('@/auth', () => ({
  auth: async () =>
    sessionState.identity ? { user: { authSessionIdentity: sessionState.identity } } : null,
}));

const config = resolveWebAuthnConfig('LOCAL');
if (!config) throw new Error('the database lane must declare a LOCAL WebAuthn configuration');
const environment = config.environment;
const webauthn = config as WebAuthnEnvironmentConfig;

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

const FINANCE_ACTIONS = [
  'RESERVE_REFUND',
  'POLICY',
  'RELEASE_DIGITAL',
  'RELEASE_PHYSICAL',
  'RESERVE_PAYOUT',
  'CANCEL_ORDER',
  'REQUEST_CHECKOUT_CANCELLATION',
  'RECOVER_CHECKOUT_CANCELLATION',
  'ISSUE_REFUND',
  'RECONCILE_REFUND',
  'EXTERNAL_REFUND',
  'DISPUTE_LOSS',
  'MANUAL_REFUND_RESULT',
  'RECONCILE_ORDER',
  'PAYOUT_UNKNOWN',
  'PAYOUT_RESULT',
] as const;

const PRICING_ACTIONS = ['DRAFT', 'PUBLISH', 'SCENARIO', 'ACTIVATE', 'DEACTIVATE'] as const;

/** Surfaces whose protection is route-level rather than per action. */
const ROUTE_SURFACES: readonly ProtectedSurface[] = [
  'orders/[id]',
  'orders/[id]/payment',
  'pricing-config',
];

const EVERY_BRANCH: ReadonlyArray<readonly [ProtectedSurface, string | null]> = [
  ...FINANCE_ACTIONS.map((action) => ['marketplace/finance', action] as const),
  ...PRICING_ACTIONS.map((action) => ['marketplace/pricing', action] as const),
  ...ROUTE_SURFACES.map((surface) => [surface, null] as const),
];

async function pendingOperator(role: 'USER' | 'ADMIN' = 'USER'): Promise<Operator> {
  const user = await createUser(role);
  const row = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { sessionEpoch: true, authRecoveryEpoch: true },
  });
  const session = await db.$transaction((tx) =>
    issueAuthSession(tx, {
      userId: user.id,
      privileged: false,
      passwordEpoch: row.sessionEpoch,
      sessionEpoch: row.sessionEpoch,
      recoveryEpoch: row.authRecoveryEpoch,
    }),
  );
  const authenticator = new SoftwareAuthenticator({
    rpId: webauthn.rpId,
    origin: webauthn.origins[0],
    userHandle: Buffer.from(stableUserHandle(user.id), 'base64url'),
  });
  const actionDigest = enrollmentActionDigest(user.id, environment);
  const enrolled = await db.$transaction(async (tx) => {
    const options = await beginRegistration(tx, {
      userId: user.id,
      userName: user.email,
      userDisplayName: 'Administrator',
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
  return {
    userId: user.id,
    session,
    authenticator,
    credentialRecordId: enrolled.credentialRecordId,
    credentialId: enrolled.credentialId,
    publicKey: stored.publicKey,
  };
}

async function govern(operator: Operator, capabilities: readonly AuthCapability[]) {
  await activateGovernedPrivileges({
    accountId: operator.userId,
    credential: {
      credentialRecordId: operator.credentialRecordId,
      credentialId: operator.credentialId,
      publicKey: operator.publicKey,
      status: 'PENDING',
    },
    capabilities,
  });
  return operator;
}

async function governedOperator(
  capabilities: readonly AuthCapability[],
  role: 'USER' | 'ADMIN' = 'USER',
): Promise<Operator> {
  return govern(await pendingOperator(role), capabilities);
}

function signIn(operator: Operator) {
  sessionState.identity = operator.session.identity;
}

/** A real assertion ceremony, then the immutable fifteen-minute elevation. */
async function elevate(operator: Operator, now?: Date) {
  const completed = await db.$transaction(async (tx) => {
    const options = await beginAssertion(tx, {
      userId: operator.userId,
      sessionId: operator.session.sessionId,
      purpose: 'ELEVATION',
      actionDigest: null,
      config: webauthn,
      now,
    });
    const response = operator.authenticator.assertion(options.challenge) as unknown as AuthenticationResponse;
    return completeAssertion(tx, {
      userId: operator.userId,
      response,
      purpose: 'ELEVATION',
      actionDigest: null,
      config: webauthn,
      now,
    });
  });
  const session = await db.$transaction((tx) => resolveAuthSession(tx, operator.session.identity, now));
  if (!session) throw new Error('the registered session must resolve');
  return db.$transaction((tx) =>
    issueElevation(tx, { session, credentialRecordId: completed.credentialRecordId, now }),
  );
}

function admission(actorId: string, surface: ProtectedSurface, action: string | null) {
  const correlationId = `guard-${randomUUID()}`;
  return {
    correlationId,
    run: () => requireElevatedCapability({ actorId, surface, action, correlationId }),
  };
}

async function auditRows(correlationId: string) {
  return db.securityAuditEvent.findMany({
    where: { correlationId },
    orderBy: { occurredAt: 'asc' },
  });
}

afterEach(async () => {
  sessionState.identity = null;
  await cleanupFixtures();
});
afterAll(async () => { await db.$disconnect(); });

describe('administrator step-up admission: allowed branches', () => {
  it('admits every marketplace finance action branch and records its evidence', async () => {
    const operator = await governedOperator(['FINANCIAL_APPROVAL', 'FINANCIAL_EXECUTION']);
    signIn(operator);
    await elevate(operator);

    for (const action of FINANCE_ACTIONS) {
      const required = capabilitiesForAction('marketplace/finance', action);
      expect(required, action).not.toBeNull();

      const { correlationId, run } = admission(operator.userId, 'marketplace/finance', action);
      const authorization = await run();

      expect(authorization.capabilities, action).toEqual(required);
      expect(authorization.session.userId).toBe(operator.userId);
      expect(authorization.elevation.credentialRecordId).toBe(operator.credentialRecordId);
      expect(authorization.environment).toBe(environment);

      const rows = await auditRows(correlationId);
      expect(rows, action).toHaveLength(1);
      expect(rows[0].category).toBe('PRIVILEGED_ADMISSION');
      expect(rows[0].outcome).toBe('ALLOWED');
      expect(rows[0].action).toBe(action);
      expect(rows[0].scope).toBe('marketplace/finance');
      expect(rows[0].resultCode).toBe('ADMITTED');
      expect(rows[0].actorUserId).toBe(operator.userId);
      expect(rows[0].actorPrincipalId).toBe(authorization.principalId);
      const evidence = rows[0].evidence as Record<string, unknown>;
      expect(evidence.sessionId).toBe(authorization.session.sessionId);
      expect(evidence.elevationId).toBe(authorization.elevation.elevationId);
      expect(evidence.credentialRecordId).toBe(operator.credentialRecordId);
    }
  });

  it('admits every marketplace pricing action branch and records its evidence', async () => {
    const operator = await governedOperator(['PRICING_MANAGE', 'PRICING_APPROVE']);
    signIn(operator);
    await elevate(operator);

    for (const action of PRICING_ACTIONS) {
      const required = capabilitiesForAction('marketplace/pricing', action);
      expect(required, action).not.toBeNull();

      const { correlationId, run } = admission(operator.userId, 'marketplace/pricing', action);
      const authorization = await run();
      expect(authorization.capabilities, action).toEqual(required);

      const rows = await auditRows(correlationId);
      expect(rows, action).toHaveLength(1);
      expect(rows[0].category).toBe('PRIVILEGED_ADMISSION');
      expect(rows[0].action).toBe(action);
    }
  });

  it('admits the route-level surfaces for every action value, because their protection is not per action', async () => {
    const operator = await governedOperator([
      'ORDER_ADMINISTRATION',
      'FINANCIAL_EXECUTION',
      'PRICING_MANAGE',
    ]);
    signIn(operator);
    await elevate(operator);

    for (const surface of ROUTE_SURFACES) {
      for (const action of [null, 'ANY_ACTION', 'PATCH', 'PUT'] as const) {
        const { run } = admission(operator.userId, surface, action);
        const authorization = await run();
        expect(authorization.capabilities, `${surface}/${action}`).toEqual(
          capabilitiesForAction(surface, action),
        );
      }
    }
  });
});

describe('administrator step-up admission: denied branches', () => {
  it('refuses every action branch when the principal holds only an unrelated capability', async () => {
    const operator = await governedOperator(['AUDIT_ACCESS']);
    signIn(operator);
    await elevate(operator);

    for (const [surface, action] of EVERY_BRANCH) {
      const { correlationId, run } = admission(operator.userId, surface, action);
      await expect(run(), `${surface}/${action}`).rejects.toBeInstanceOf(CapabilityDeniedError);

      const rows = await auditRows(correlationId);
      expect(rows, `${surface}/${action}`).toHaveLength(1);
      expect(rows[0].category).toBe('PRIVILEGED_DENIAL');
      expect(rows[0].outcome).toBe('DENIED');
      expect(rows[0].resultCode).toBe('MISSING_CAPABILITY');
    }
  });

  it('refuses every action branch without a fresh elevation', async () => {
    const operator = await governedOperator([
      'FINANCIAL_APPROVAL',
      'FINANCIAL_EXECUTION',
      'PRICING_MANAGE',
      'PRICING_APPROVE',
      'ORDER_ADMINISTRATION',
    ]);
    signIn(operator);

    for (const [surface, action] of EVERY_BRANCH) {
      const { correlationId, run } = admission(operator.userId, surface, action);
      await expect(run(), `${surface}/${action}`).rejects.toBeInstanceOf(StepUpRequiredError);

      const rows = await auditRows(correlationId);
      expect(rows, `${surface}/${action}`).toHaveLength(1);
      expect(rows[0].resultCode).toBe('NO_FRESH_ELEVATION');
    }
  });

  it('refuses an action no capability maps rather than defaulting it', async () => {
    const operator = await governedOperator(['FINANCIAL_APPROVAL', 'FINANCIAL_EXECUTION']);
    signIn(operator);
    await elevate(operator);

    const { correlationId, run } = admission(operator.userId, 'marketplace/finance', 'NOT_A_REAL_ACTION');
    await expect(run()).rejects.toBeInstanceOf(CapabilityDeniedError);

    const rows = await auditRows(correlationId);
    expect(rows[0].resultCode).toBe('UNMAPPED_ACTION');
  });

  it('refuses an ADMIN account holding a working passkey and a fresh elevation but no governed identity', async () => {
    // The credential row is written directly because the only production path to
    // ACTIVE also binds a principal. This is the state the guard defends against:
    // a role and a factor, with no grant behind them.
    const user = await createUser('ADMIN');
    const row = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { sessionEpoch: true, authRecoveryEpoch: true },
    });
    const session = await db.$transaction((tx) =>
      issueAuthSession(tx, {
        userId: user.id,
        privileged: false,
        passwordEpoch: row.sessionEpoch,
        sessionEpoch: row.sessionEpoch,
        recoveryEpoch: row.authRecoveryEpoch,
      }),
    );
    const authenticator = new SoftwareAuthenticator({
      rpId: webauthn.rpId,
      origin: webauthn.origins[0],
      userHandle: Buffer.from(stableUserHandle(user.id), 'base64url'),
    });
    const credentialId = toBase64Url(authenticator.credentialId);
    const publicKey = toBase64Url(authenticator.publicKeyCose);
    const credential = await db.webAuthnCredential.create({
      data: {
        userId: user.id,
        credentialId,
        publicKey,
        counter: 0,
        deviceType: 'singleDevice',
        transports: ['internal'],
        rpId: webauthn.rpId,
        environment,
        userHandle: stableUserHandle(user.id),
        status: 'ACTIVE',
        activatedAt: new Date(),
      },
      select: { id: true },
    });
    const adminOnly: Operator = {
      userId: user.id,
      session,
      authenticator,
      credentialRecordId: credential.id,
      credentialId,
      publicKey,
    };

    signIn(adminOnly);
    await elevate(adminOnly);

    const { correlationId, run } = admission(user.id, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(run()).rejects.toBeInstanceOf(CapabilityDeniedError);
    expect((await auditRows(correlationId))[0].resultCode).toBe('MISSING_CAPABILITY');
  });

  it('refuses a request with no registered session, and one whose session belongs to another account', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    await elevate(operator);

    sessionState.identity = null;
    const anonymous = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(anonymous.run()).rejects.toBeInstanceOf(StepUpRequiredError);
    expect((await auditRows(anonymous.correlationId))[0].resultCode).toBe('NO_REGISTERED_SESSION');

    const stranger = await pendingOperator();
    sessionState.identity = stranger.session.identity;
    const borrowed = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(borrowed.run()).rejects.toBeInstanceOf(StepUpRequiredError);
    expect((await auditRows(borrowed.correlationId))[0].resultCode).toBe('NO_REGISTERED_SESSION');
  });

  it('refuses once the fifteen-minute window has elapsed, with no sliding extension', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    signIn(operator);
    const elapsed = new Date(Date.now() - (ELEVATION_WINDOW_MS + 60_000));
    const issued = await elevate(operator, elapsed);
    expect(issued.expiresAt.getTime()).toBeLessThanOrEqual(elapsed.getTime() + ELEVATION_WINDOW_MS);

    const { correlationId, run } = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(run()).rejects.toBeInstanceOf(StepUpRequiredError);
    expect((await auditRows(correlationId))[0].resultCode).toBe('NO_FRESH_ELEVATION');
  });

  it('refuses after the elevation is revoked individually', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    signIn(operator);
    const issued = await elevate(operator);
    await db.$transaction((tx) => revokeElevation(tx, issued.elevationId, 'TEST_REVOCATION'));

    const { run } = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(run()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('refuses after the credential that minted the elevation is revoked', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    signIn(operator);
    await elevate(operator);
    await db.webAuthnCredential.update({
      where: { id: operator.credentialRecordId },
      data: { revokedAt: new Date(), revokedReason: 'TEST_REVOCATION' },
    });

    const { run } = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(run()).rejects.toBeInstanceOf(StepUpRequiredError);
  });

  it('refuses at the final reassertion when the grant is revoked after route entry', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    signIn(operator);
    await elevate(operator);

    const admitted = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    const authorization = await admitted.run();

    await db.authGrant.updateMany({
      where: { principalId: authorization.principalId, capability: 'FINANCIAL_EXECUTION', revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: 'TEST_REVOCATION' },
    });

    // The route already holds an admitted authorization, so only the reassertion
    // inside its own transaction can stop the mutation being spent anyway.
    await expect(
      db.$transaction((tx) =>
        reassertElevatedAuthorization(tx, authorization, 'marketplace/finance', 'ISSUE_REFUND'),
      ),
    ).rejects.toBeInstanceOf(CapabilityDeniedError);

    const fresh = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    await expect(fresh.run()).rejects.toBeInstanceOf(CapabilityDeniedError);
  });

  it('refuses at the final reassertion when the session is revoked after route entry', async () => {
    const operator = await governedOperator(['FINANCIAL_EXECUTION']);
    signIn(operator);
    await elevate(operator);

    const admitted = admission(operator.userId, 'marketplace/finance', 'ISSUE_REFUND');
    const authorization = await admitted.run();

    await db.$transaction((tx) =>
      revokeAuthSession(tx, authorization.session.sessionId, 'TEST_REVOCATION'),
    );

    await expect(
      db.$transaction((tx) =>
        reassertElevatedAuthorization(tx, authorization, 'marketplace/finance', 'ISSUE_REFUND'),
      ),
    ).rejects.toBeInstanceOf(StepUpRequiredError);
  });
});

describe('administrator step-up admission: rate limits', () => {
  it('caps privileged mutations per account and applies the stricter per-surface limit', async () => {
    const operator = await governedOperator(['PRICING_MANAGE']);
    const request = new Request('http://localhost:3100/api/admin/pricing-config', { method: 'PUT' });
    const extra = { key: `privileged:pricing-config:${randomUUID()}`, limit: 2, windowMs: 60_000 };

    await consumePrivilegedMutationLimit(request, operator.userId, extra);
    await consumePrivilegedMutationLimit(request, operator.userId, extra);
    await expect(consumePrivilegedMutationLimit(request, operator.userId, extra)).rejects.toMatchObject({
      status: 429,
    });
  });

  it('does not let a client-supplied forwarding header spend another address budget', () => {
    const spoofed = new Request('http://localhost:3100/', {
      headers: { 'x-forwarded-for': '203.0.113.9' },
    });
    const trusted = new Request('http://localhost:3100/', {
      headers: { 'x-vercel-forwarded-for': '203.0.113.9' },
    });

    expect(privilegedFloodKey(spoofed)).toBe('ip:untrusted');
    expect(privilegedFloodKey(trusted)).toBe('ip:203.0.113.9');
  });
});
