import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
// Imported first on purpose: this fixture calls testEnvironment() at module
// scope, which is what points DATABASE_URL at the invocation-owned qualification
// database before the seed module builds its own client.
import { cleanupFixtures, db, trackFixtureUser } from '../fixtures/database';
import { prisma as seedPrisma, seedAdmin } from '../../prisma/seed';
import { MissingCapabilityError, requireActionCapability } from '@/lib/auth/capabilities';
import { isEmailCurrentlyVerified } from '@/lib/auth/email-verification';

// The seed must never be able to establish governed privileges.
//
// The plan requires exactly this: "Update prisma/seed.ts so a seeded
// password/ADMIN role cannot establish governed privileges." It is not enough
// to observe that today's seed happens to write no governed row — the property
// has to survive a future change, so these cases call the real seedAdmin and
// then check the account it produced against the real database and the real
// capability resolver.
//
// The seed is an email writer, so it is audited as one, and it must refuse to
// run at all when it cannot record that evidence.

afterEach(async () => { vi.unstubAllEnvs(); await cleanupFixtures(); });
afterAll(async () => { await seedPrisma.$disconnect(); await db.$disconnect(); });

const PASSWORD = 'synthetic-seed-password';

/** A unique synthetic identity per case, in the shape cleanup will accept. */
function seedIdentity() {
  const email = `sprint-${randomUUID()}@example.invalid`;
  vi.stubEnv('ADMIN_EMAIL', email);
  vi.stubEnv('ADMIN_PASSWORD', PASSWORD);
  return email;
}

async function seededAccount(email: string) {
  return trackFixtureUser(await db.user.findUniqueOrThrow({
    where: { email },
    select: {
      id: true, email: true, role: true, passwordHash: true,
      emailRevision: true, emailVerifiedAt: true, emailVerifiedRevision: true,
    },
  }));
}

/** Every governed surface, with one representative action each. */
const PROTECTED: ReadonlyArray<readonly [Parameters<typeof requireActionCapability>[2], string | null]> = [
  ['marketplace/finance', 'ISSUE_REFUND'],
  ['marketplace/pricing', 'ACTIVATE'],
  ['orders/[id]', null],
  ['orders/[id]/payment', null],
  ['pricing-config', null],
];

describe('seed governance: a seeded password or ADMIN role establishes nothing', () => {
  it('creates an ordinary ADMIN account that holds no governed authority at all', async () => {
    const email = seedIdentity();
    await seedAdmin();

    const account = await seededAccount(email);
    expect(account.role).toBe('ADMIN');
    expect(account.passwordHash).not.toBe(PASSWORD);

    // The four things governed authority is made of, plus the session that
    // would be needed to spend it.
    expect(await db.authPrincipalAccount.count({ where: { accountId: account.id } })).toBe(0);
    expect(await db.authGrant.count({
      where: { principal: { accounts: { some: { accountId: account.id } } } },
    })).toBe(0);
    expect(await db.webAuthnCredential.count({ where: { userId: account.id } })).toBe(0);
    expect(await db.authElevation.count({ where: { userId: account.id } })).toBe(0);
    expect(await db.authSession.count({ where: { userId: account.id } })).toBe(0);

    // And the resolver the routes actually use refuses it on every surface,
    // rather than the refusal being an artefact of the missing rows above.
    for (const [surface, action] of PROTECTED) {
      await expect(
        db.$transaction(tx => requireActionCapability(tx, account.id, surface, action)),
      ).rejects.toBeInstanceOf(MissingCapabilityError);
    }
  });

  it('audits the address it writes and leaves the account unverified', async () => {
    const email = seedIdentity();
    await seedAdmin();
    const account = await seededAccount(email);

    expect(account).toMatchObject({
      emailRevision: 0, emailVerifiedAt: null, emailVerifiedRevision: null,
    });
    await expect(db.$transaction(tx => isEmailCurrentlyVerified(tx, account.id))).resolves.toBe(false);

    const rows = await db.securityAuditEvent.findMany({
      where: { subjectUserId: account.id },
      select: { category: true, outcome: true, action: true, scope: true, resultCode: true, evidence: true },
      orderBy: { occurredAt: 'asc' },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      category: 'EMAIL_VERIFICATION',
      outcome: 'ALLOWED',
      action: 'EMAIL_ADDRESS_SET',
      scope: 'prisma/seed',
      resultCode: 'SEEDED_UNVERIFIED',
    });
    expect(rows[0].evidence).toMatchObject({ revision: 0, verified: false, writer: 'seed' });
    expect(JSON.stringify(rows[0].evidence)).not.toContain(email);
    expect(JSON.stringify(rows[0].evidence)).not.toContain('example.invalid');
  });

  it('refuses to seed when the authentication environment is undeclared', async () => {
    const email = seedIdentity();
    vi.stubEnv('AUTH_ENVIRONMENT', '');

    await expect(seedAdmin()).rejects.toThrow(/AUTH_ENVIRONMENT/);
    // Nothing was written: the refusal happens before the account exists.
    expect(await db.user.count({ where: { email } })).toBe(0);
  });

  it('refuses to seed an admin account with no explicit password', async () => {
    const email = seedIdentity();
    vi.stubEnv('ADMIN_PASSWORD', '');

    await expect(seedAdmin()).rejects.toThrow(/ADMIN_PASSWORD/);
    expect(await db.user.count({ where: { email } })).toBe(0);
  });

  it('is idempotent and never grants on a second run', async () => {
    const email = seedIdentity();
    await seedAdmin();
    const first = await seededAccount(email);

    await seedAdmin();
    expect(await db.user.count({ where: { email } })).toBe(1);
    expect(await db.securityAuditEvent.count({ where: { subjectUserId: first.id } })).toBe(1);
    expect(await db.authPrincipalAccount.count({ where: { accountId: first.id } })).toBe(0);
    expect(await db.authGrant.count({
      where: { principal: { accounts: { some: { accountId: first.id } } } },
    })).toBe(0);
  });

  it('cannot be bypassed by writing the governed rows directly', async () => {
    // The seed does not write these rows, and neither can anything else that
    // merely holds the application database role. Both authority inputs refuse
    // an INSERT that names no bootstrap manifest, which is what makes the
    // invariant a database property rather than a property of one code path.
    const email = seedIdentity();
    await seedAdmin();
    const account = await seededAccount(email);

    const principal = await db.authPrincipal.create({ data: { displayName: 'Synthetic Custodian' } });
    await expect(db.authPrincipalAccount.create({
      data: { principalId: principal.id, accountId: account.id },
    })).rejects.toThrow(/bootstrap manifest provenance/);
    await expect(db.authGrant.create({
      data: { principalId: principal.id, capability: 'AUDIT_ACCESS' },
    })).rejects.toThrow(/bootstrap manifest provenance/);

    expect(await db.authPrincipalAccount.count({ where: { accountId: account.id } })).toBe(0);
    expect(await db.authGrant.count({ where: { principalId: principal.id } })).toBe(0);
    for (const [surface, action] of PROTECTED) {
      await expect(
        db.$transaction(tx => requireActionCapability(tx, account.id, surface, action)),
      ).rejects.toBeInstanceOf(MissingCapabilityError);
    }
  });
});
