import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { POST as register } from '@/app/api/register/route';
import {
  BuyerEmailUnverifiedError,
  EMAIL_VERIFICATION_LIFETIME_MS,
  EmailVerificationError,
  consumeEmailVerificationToken,
  hashVerificationToken,
  invalidateOutstandingTokens,
  isEmailCurrentlyVerified,
  issueEmailVerificationToken,
  requireVerifiedBuyer,
} from '@/lib/auth/email-verification';
import { cleanupFixtures, createUser, db, trackFixtureUser } from '../fixtures/database';

// Current-address email verification, exercised against the real database.
//
// The module had no coverage at all: the only existing references stub the
// verified-buyer SQL in unit suites. Everything here runs the real token
// lifecycle against real rows, and separately proves the database backstop that
// exists precisely because an application writer is not the only writer.
//
// The gate this protects is the one that decides whether a buyer may create an
// accepted order or reach a payable URL, so the refusals matter more than the
// happy path: an account that never confirmed must stay unverified forever, and
// an A -> B -> A address round trip must never restore an earlier verification.

afterEach(async () => { vi.unstubAllEnvs(); await cleanupFixtures(); });
afterAll(async () => { await db.$disconnect(); });

const verified = (userId: string) => db.$transaction(tx => isEmailCurrentlyVerified(tx, userId));
const issue = (userId: string, now?: Date) =>
  db.$transaction(tx => issueEmailVerificationToken(tx, { userId, now }));
const consume = (token: unknown, now?: Date) =>
  db.$transaction(tx => consumeEmailVerificationToken(tx, { token, now }));
const codeOf = (error: unknown) => (error as EmailVerificationError).code;

async function account() {
  const user = await createUser();
  const row = await db.user.findUniqueOrThrow({
    where: { id: user.id },
    select: { email: true, emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true },
  });
  return { id: user.id, ...row };
}

/** A verified account, reached only by consuming a token for its current revision. */
async function verifiedAccount() {
  const user = await account();
  const issued = await issue(user.id);
  await consume(issued.token);
  return { ...user, issued };
}

describe('email verification: nothing verifies an account except a consumed token', () => {
  it('starts every account unverified and refuses a sale for it', async () => {
    const user = await account();
    expect(user.emailRevision).toBe(0);
    expect(user.emailVerifiedAt).toBeNull();
    expect(user.emailVerifiedRevision).toBeNull();

    await expect(verified(user.id)).resolves.toBe(false);
    const refusal = await db.$transaction(tx => requireVerifiedBuyer(tx, user.id)).catch(error => error);
    expect(refusal).toBeInstanceOf(BuyerEmailUnverifiedError);
    expect(refusal).toMatchObject({ code: 'BUYER_EMAIL_UNVERIFIED', status: 403 });
  });

  it('admits a sale only after the current address has been confirmed', async () => {
    const user = await verifiedAccount();
    await expect(verified(user.id)).resolves.toBe(true);
    await expect(db.$transaction(tx => requireVerifiedBuyer(tx, user.id))).resolves.toBeUndefined();
  });

  it('stores only the token hash and binds the token to the current revision', async () => {
    const user = await account();
    const issued = await issue(user.id);

    expect(issued.emailRevision).toBe(0);
    expect(issued.expiresAt.getTime()).toBeGreaterThan(Date.now());
    const row = await db.emailVerificationToken.findUniqueOrThrow({
      where: { tokenHash: hashVerificationToken(issued.token) },
      select: { userId: true, emailRevision: true, consumedAt: true, invalidatedAt: true, createdAt: true, expiresAt: true },
    });
    expect(row.userId).toBe(user.id);
    expect(row.emailRevision).toBe(0);
    expect(row.consumedAt).toBeNull();
    expect(row.invalidatedAt).toBeNull();
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(EMAIL_VERIFICATION_LIFETIME_MS);
    // The raw token is never persisted, so a database read cannot confirm an address.
    expect(await db.emailVerificationToken.count({ where: { tokenHash: issued.token } })).toBe(0);
  });

  it('refuses a token window the database considers unbounded', async () => {
    const user = await account();
    const now = new Date();
    await expect(db.emailVerificationToken.create({
      data: {
        userId: user.id,
        tokenHash: hashVerificationToken('synthetic-unbounded'),
        emailRevision: 0,
        createdAt: now,
        expiresAt: new Date(now.getTime() + EMAIL_VERIFICATION_LIFETIME_MS + 60_000),
      },
    })).rejects.toThrow(/EmailVerificationToken_window_bounded/);
  });
});

describe('email verification: token lifecycle', () => {
  it('consumes a token exactly once', async () => {
    const user = await account();
    const issued = await issue(user.id);

    await expect(consume(issued.token)).resolves.toEqual({ userId: user.id, emailRevision: 0 });
    await expect(verified(user.id)).resolves.toBe(true);
    const row = await db.emailVerificationToken.findUniqueOrThrow({
      where: { tokenHash: hashVerificationToken(issued.token) },
      select: { consumedAt: true },
    });
    expect(row.consumedAt).not.toBeNull();

    const replay = await consume(issued.token).catch(error => error);
    expect(codeOf(replay)).toBe('TOKEN_SPENT');
  });

  it('refuses a missing, unknown, expired and invalidated token with its own reason', async () => {
    const user = await account();

    expect(codeOf(await consume(undefined).catch(error => error))).toBe('TOKEN_MISSING');
    expect(codeOf(await consume('').catch(error => error))).toBe('TOKEN_MISSING');
    expect(codeOf(await consume(42).catch(error => error))).toBe('TOKEN_MISSING');
    expect(codeOf(await consume('not-a-real-token').catch(error => error))).toBe('TOKEN_INVALID');

    const issued = await issue(user.id);
    const late = new Date(issued.expiresAt.getTime() + 1);
    expect(codeOf(await consume(issued.token, late).catch(error => error))).toBe('TOKEN_EXPIRED');
    // An expired token must not have verified anything on its way out.
    await expect(verified(user.id)).resolves.toBe(false);

    const replacement = await issue(user.id);
    expect(codeOf(await consume(issued.token).catch(error => error))).toBe('TOKEN_INVALIDATED');
    await expect(consume(replacement.token)).resolves.toMatchObject({ userId: user.id });
  });

  it('invalidates the outstanding token when a new one is issued', async () => {
    const user = await account();
    const first = await issue(user.id);
    const second = await issue(user.id);

    const rows = await db.emailVerificationToken.findMany({
      where: { userId: user.id },
      select: { tokenHash: true, invalidatedAt: true, consumedAt: true },
    });
    expect(rows).toHaveLength(2);
    expect(rows.find(row => row.tokenHash === hashVerificationToken(first.token))?.invalidatedAt).not.toBeNull();
    expect(rows.find(row => row.tokenHash === hashVerificationToken(second.token))?.invalidatedAt).toBeNull();

    expect(codeOf(await consume(first.token).catch(error => error))).toBe('TOKEN_INVALIDATED');
    await expect(verified(user.id)).resolves.toBe(false);
  });

  it('invalidates every outstanding token on request and leaves spent ones alone', async () => {
    const user = await account();
    const issued = await issue(user.id);

    await expect(db.$transaction(tx => invalidateOutstandingTokens(tx, user.id))).resolves.toBe(1);
    expect(codeOf(await consume(issued.token).catch(error => error))).toBe('TOKEN_INVALIDATED');
    await expect(db.$transaction(tx => invalidateOutstandingTokens(tx, user.id))).resolves.toBe(0);

    const confirmed = await verifiedAccount();
    await expect(db.$transaction(tx => invalidateOutstandingTokens(tx, confirmed.id))).resolves.toBe(0);
    await expect(verified(confirmed.id)).resolves.toBe(true);
  });
});

describe('email verification: address continuity', () => {
  it('refuses a token issued before the address changed', async () => {
    const user = await account();
    const issued = await issue(user.id);
    await db.user.update({ where: { id: user.id }, data: { email: `sprint-${randomUUID()}@example.invalid` } });

    const refusal = await consume(issued.token).catch(error => error);
    expect(refusal).toBeInstanceOf(EmailVerificationError);
    expect(refusal).toMatchObject({ code: 'TOKEN_STALE', status: 409 });
    await expect(verified(user.id)).resolves.toBe(false);
  });

  it('never restores an earlier verification through an A -> B -> A round trip', async () => {
    const user = await verifiedAccount();
    await expect(verified(user.id)).resolves.toBe(true);
    const stale = await issue(user.id);

    const away = `sprint-${randomUUID()}@example.invalid`;
    await db.user.update({ where: { id: user.id }, data: { email: away } });
    const cleared = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true },
    });
    expect(cleared).toMatchObject({ emailRevision: 1, emailVerifiedAt: null, emailVerifiedRevision: null });
    await expect(verified(user.id)).resolves.toBe(false);

    // Returning to the original address advances the revision again, so the
    // verification recorded for revision 0 cannot describe the address held now.
    await db.user.update({ where: { id: user.id }, data: { email: user.email } });
    const returned = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { email: true, emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true },
    });
    expect(returned.email).toBe(user.email);
    expect(returned).toMatchObject({ emailRevision: 2, emailVerifiedAt: null, emailVerifiedRevision: null });
    await expect(verified(user.id)).resolves.toBe(false);

    // The token issued for the original address is stale, not merely unspent.
    expect(codeOf(await consume(stale.token).catch(error => error))).toBe('TOKEN_STALE');

    // Only a token issued for the revision the account holds now can verify it.
    const fresh = await issue(user.id);
    expect(fresh.emailRevision).toBe(2);
    await expect(consume(fresh.token)).resolves.toEqual({ userId: user.id, emailRevision: 2 });
    await expect(verified(user.id)).resolves.toBe(true);
  });

  it('clears verification when the address changes, even without any application writer', async () => {
    const user = await verifiedAccount();
    await db.$executeRaw`UPDATE "User" SET "email" = ${`sprint-${randomUUID()}@example.invalid`} WHERE "id" = ${user.id}`;
    const row = await db.user.findUniqueOrThrow({
      where: { id: user.id },
      select: { emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true },
    });
    expect(row).toMatchObject({ emailRevision: 1, emailVerifiedAt: null, emailVerifiedRevision: null });
    await expect(verified(user.id)).resolves.toBe(false);
  });
});

describe('email verification: concurrency', () => {
  it('lets exactly one of two simultaneous confirmations consume the token', async () => {
    const user = await account();
    const issued = await issue(user.id);

    const results = await Promise.allSettled([
      consume(issued.token),
      consume(issued.token),
      consume(issued.token),
    ]);
    const admitted = results.filter(result => result.status === 'fulfilled');
    const refused = results.filter(result => result.status === 'rejected');
    expect(admitted).toHaveLength(1);
    expect(refused).toHaveLength(2);
    for (const refusal of refused) {
      expect(codeOf((refusal as PromiseRejectedResult).reason)).toBe('TOKEN_SPENT');
    }
    expect(await db.emailVerificationToken.count({
      where: { userId: user.id, consumedAt: { not: null } },
    })).toBe(1);
    await expect(verified(user.id)).resolves.toBe(true);
  });

  it('refuses a confirmation that races a committed address change', async () => {
    const user = await account();
    const issued = await issue(user.id);

    let releaseWriter!: () => void;
    let signalLocked!: () => void;
    const writerMayCommit = new Promise<void>(resolve => { releaseWriter = resolve; });
    const writerHasLocked = new Promise<void>(resolve => { signalLocked = resolve; });

    // The address change holds the account row for the whole confirmation, which
    // is the lock order consumeEmailVerificationToken relies on: it locks the
    // account before it decides, so it can never verify an address the account
    // stopped holding while it was deciding.
    const writer = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${user.id} FOR UPDATE`;
      await tx.user.update({ where: { id: user.id }, data: { email: `sprint-${randomUUID()}@example.invalid` } });
      signalLocked();
      await writerMayCommit;
      return true;
    });

    await writerHasLocked;
    const confirmation = consume(issued.token).then(
      () => 'VERIFIED' as const,
      error => codeOf(error),
    );
    // Long enough for the confirmation to reach the account row and block on it.
    await new Promise(resolve => setTimeout(resolve, 300));
    releaseWriter();
    await writer;

    expect(await confirmation).toBe('TOKEN_STALE');
    await expect(verified(user.id)).resolves.toBe(false);
  });
});

describe('email verification: the buyer is the immutable order user', () => {
  it('never accepts an administrator\'s own verified address for another buyer', async () => {
    const buyer = await account();
    const administrator = await verifiedAccount();

    await expect(verified(administrator.id)).resolves.toBe(true);
    await expect(db.$transaction(tx => requireVerifiedBuyer(tx, administrator.id))).resolves.toBeUndefined();
    // requireVerifiedBuyer only ever receives the order's user id, so the acting
    // administrator cannot substitute their own verification for the buyer's.
    await expect(db.$transaction(tx => requireVerifiedBuyer(tx, buyer.id)))
      .rejects.toBeInstanceOf(BuyerEmailUnverifiedError);
  });

  it('refuses an unknown account rather than defaulting to verified', async () => {
    await expect(db.$transaction(tx => requireVerifiedBuyer(tx, randomUUID())))
      .rejects.toBeInstanceOf(BuyerEmailUnverifiedError);
    expect(codeOf(await issue(randomUUID()).catch(error => error))).toBe('USER_NOT_FOUND');
  });
});

describe('email verification: database backstop', () => {
  it('refuses a verification recorded for a revision the account does not hold', async () => {
    const user = await account();
    await expect(db.$executeRaw`
      UPDATE "User" SET "emailVerifiedAt" = CURRENT_TIMESTAMP, "emailVerifiedRevision" = "emailRevision" + 1
       WHERE "id" = ${user.id}
    `).rejects.toThrow(/Email verification must match the current address revision/);
    await expect(verified(user.id)).resolves.toBe(false);
  });

  it('refuses a half-written verification through the trigger and the matching constraint', async () => {
    const user = await account();
    // A timestamp without its revision is caught by the trigger, which runs before
    // any constraint and is therefore the first thing every writer meets.
    await expect(db.$executeRaw`
      UPDATE "User" SET "emailVerifiedAt" = CURRENT_TIMESTAMP WHERE "id" = ${user.id}
    `).rejects.toThrow(/Email verification must match the current address revision/);
    // A revision without its timestamp passes the trigger and is caught by the
    // constraint, so neither half of the pair can be written on its own.
    await expect(db.$executeRaw`
      UPDATE "User" SET "emailVerifiedRevision" = "emailRevision" WHERE "id" = ${user.id}
    `).rejects.toThrow(/User_emailVerifiedRevision_matches/);
    await expect(verified(user.id)).resolves.toBe(false);
  });

  it('refuses a verification on insert that does not match the inserted revision', async () => {
    await expect(db.$executeRaw`
      INSERT INTO "User" ("id", "email", "passwordHash", "name", "role", "emailRevision",
                          "emailVerifiedAt", "emailVerifiedRevision", "createdAt", "updatedAt")
      VALUES (${randomUUID()}, ${`sprint-${randomUUID()}@example.invalid`}, 'synthetic', 'Synthetic', 'USER'::"UserRole",
              3, CURRENT_TIMESTAMP, 2, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
    `).rejects.toThrow(/Email verification must match the current address revision/);
  });

  it('refuses a revision that moves backwards', async () => {
    const user = await verifiedAccount();
    await expect(db.$executeRaw`
      UPDATE "User" SET "emailRevision" = "emailRevision" - 1 WHERE "id" = ${user.id}
    `).rejects.toThrow(/Email revision is monotonic/);
  });

  it('retains verification tokens and refuses to rewrite their history', async () => {
    const user = await account();
    const issued = await issue(user.id);
    const row = await db.emailVerificationToken.findUniqueOrThrow({
      where: { tokenHash: hashVerificationToken(issued.token) },
      select: { id: true },
    });

    await expect(db.emailVerificationToken.delete({ where: { id: row.id } }))
      .rejects.toThrow(/Rows of EmailVerificationToken are retained/);
    await expect(db.$executeRaw`
      UPDATE "EmailVerificationToken" SET "emailRevision" = "emailRevision" + 1 WHERE "id" = ${row.id}
    `).rejects.toThrow(/An undeclared column changed on EmailVerificationToken/);
    // The two write-once columns are the only ones a consumer may move.
    await expect(db.emailVerificationToken.update({
      where: { id: row.id },
      data: { consumedAt: new Date() },
    })).resolves.toMatchObject({ id: row.id });
    expect(codeOf(await consume(issued.token).catch(error => error))).toBe('TOKEN_SPENT');
  });
});

// Every writer of an email address is audited, not only the address-change route.
// Registration and seeding are writers too, and the plan names them explicitly.
// These cases run the real registration route so the evidence is produced by the
// production code path rather than by a fixture that mimics it.
describe('email verification: every address writer is audited', () => {
  /**
   * A unique forwarding address per call. `clientIp` reads `x-forwarded-for`
   * directly for this anonymous endpoint, so a fixed value would spend the
   * five-per-ten-minutes signup cap and turn a later case into a 429 instead of
   * the behaviour under test.
   */
  const signup = (email: string) => register(new Request('https://synthetic.invalid/api/register', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-forwarded-for': `203.0.113.${Math.floor(Math.random() * 250) + 1}`,
    },
    body: JSON.stringify({ name: 'Synthetic Writer', email, password: 'synthetic-local-password' }),
  }));

  const auditRowsFor = (userId: string) => db.securityAuditEvent.findMany({
    where: { subjectUserId: userId },
    select: { category: true, outcome: true, action: true, scope: true, resultCode: true, evidence: true },
    orderBy: { occurredAt: 'asc' },
  });

  it('records the address a registration writes, without recording the address itself', async () => {
    const email = `sprint-${randomUUID()}@example.invalid`;
    const response = await signup(email);
    expect(response.status).toBe(201);

    const created = trackFixtureUser(await db.user.findUniqueOrThrow({
      where: { email },
      select: {
        id: true, email: true, role: true,
        emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true,
      },
    }));
    // No registration path verifies an address.
    expect(created).toMatchObject({
      role: 'USER', emailRevision: 0, emailVerifiedAt: null, emailVerifiedRevision: null,
    });
    await expect(verified(created.id)).resolves.toBe(false);

    const rows = await auditRowsFor(created.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'EMAIL_VERIFICATION',
      outcome: 'ALLOWED',
      action: 'EMAIL_ADDRESS_SET',
      scope: 'register',
      resultCode: 'REGISTERED_UNVERIFIED',
    });
    expect(rows[0].evidence).toMatchObject({ revision: 0, verified: false, writer: 'registration' });
    // The address must not survive into the evidence, whatever the minimiser does.
    expect(JSON.stringify(rows[0].evidence)).not.toContain(email);
    expect(JSON.stringify(rows[0].evidence)).not.toContain('example.invalid');
  });

  it('still completes a registration when the environment is undeclared', async () => {
    // The audit is best effort for this customer-facing writer: refusing here
    // would strand every new account behind a gate no operator can open. The
    // durable record is the User row and its trigger-advanced revision.
    vi.stubEnv('AUTH_ENVIRONMENT', '');

    const email = `sprint-${randomUUID()}@example.invalid`;
    const response = await signup(email);
    expect(response.status).toBe(201);

    const created = trackFixtureUser(await db.user.findUniqueOrThrow({
      where: { email },
      select: { id: true, email: true, emailRevision: true, emailVerifiedAt: true },
    }));
    expect(created).toMatchObject({ emailRevision: 0, emailVerifiedAt: null });
    await expect(verified(created.id)).resolves.toBe(false);
    expect(await auditRowsFor(created.id)).toEqual([]);
  });

  it('never lets a registration establish governed authority', async () => {
    const email = `sprint-${randomUUID()}@example.invalid`;
    expect((await signup(email)).status).toBe(201);
    const created = trackFixtureUser(await db.user.findUniqueOrThrow({
      where: { email },
      select: { id: true, email: true, role: true },
    }));

    expect(created.role).toBe('USER');
    expect(await db.authPrincipalAccount.count({ where: { accountId: created.id } })).toBe(0);
    expect(await db.authGrant.count({ where: { principal: { accounts: { some: { accountId: created.id } } } } })).toBe(0);
    expect(await db.webAuthnCredential.count({ where: { userId: created.id } })).toBe(0);
    expect(await db.authElevation.count({ where: { userId: created.id } })).toBe(0);
    expect(await db.authSession.count({ where: { userId: created.id } })).toBe(0);
  });
});
