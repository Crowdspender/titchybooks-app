import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The outbox table is written inside the transaction that moves the money
 * (settlement and refund resolution), so it is not an optional table: if the
 * migration that creates it is missing, renamed or quarantined, a real payment
 * can be captured at the provider while the order never settles.
 *
 * These are filesystem guards, not Git guards. They prove the creating migration
 * is on disk under the directory `prisma migrate deploy` scans, and that the
 * name the refusal prints still matches it. They deliberately do not assert that
 * the directory is tracked by Git: that is a commit decision, and a unit test
 * that shells out to Git would make the lane depend on repository state rather
 * than on the tree under test.
 *
 * The module under guard is read as source rather than imported, so this file
 * stays free of any database client construction.
 */

const MIGRATIONS_ROOT = join(process.cwd(), 'prisma', 'migrations');
const ACTIVATION_ROOT = join(process.cwd(), 'prisma', 'activation');
const MODULE_PATH = join(process.cwd(), 'src', 'lib', 'marketplace', 'notifications.ts');
const moduleSource = readFileSync(MODULE_PATH, 'utf8');

/** The directory name the module names in CommerceNotificationUnavailable. */
const namedMigration = moduleSource.match(
  /COMMERCE_NOTIFICATION_MIGRATION\s*=\s*'([^']+)'/,
)?.[1];

describe('commerce notification outbox migration', () => {
  it('is named by the module, so the refusal cannot point at a migration that does not exist', () => {
    expect(namedMigration, 'notifications.ts no longer exports COMMERCE_NOTIFICATION_MIGRATION').toBeTruthy();
    expect(namedMigration).toMatch(/^\d{14}_[a-z0-9_]+$/);
    expect(existsSync(join(MIGRATIONS_ROOT, namedMigration!)), `${namedMigration} is not on disk`).toBe(true);
  });

  it('sits in the directory prisma migrate deploy scans', () => {
    // prisma/schema.prisma declares no custom migrations path, so
    // `prisma migrate deploy` reaches prisma/migrations/ and nothing else. A
    // migration parked under prisma/activation/ would never be applied, which is
    // correct for the marketplace activation barrier and wrong for this table.
    expect(existsSync(join(MIGRATIONS_ROOT, namedMigration!, 'migration.sql'))).toBe(true);
    expect(existsSync(join(ACTIVATION_ROOT, namedMigration!))).toBe(false);
  });

  it('creates the table, its status enum and the unique dedupe key', () => {
    const sql = readFileSync(join(MIGRATIONS_ROOT, namedMigration!, 'migration.sql'), 'utf8');
    expect(sql).toContain('CREATE TABLE "CommerceNotification"');
    expect(sql).toContain(
      `CREATE TYPE "CommerceNotificationStatus" AS ENUM ('QUEUED', 'SENT', 'AWAITING_APPROVAL', 'DEAD_LETTER')`,
    );
    // recordCommerceNotification relies on skipDuplicates, which is only a no-op
    // when a unique index actually backs the dedupe key.
    expect(sql).toContain('CREATE UNIQUE INDEX "CommerceNotification_dedupeKey_key"');
    // The recipient address is resolved from the user row at send time, so the
    // table must not carry a contact column. Matched case-insensitively against
    // any quoted identifier, so recipient_email, contactEmail or toAddress
    // cannot slip past.
    expect(sql).not.toMatch(/"[^"]*(?:email|address|contact)[^"]*"/i);
  });

  it('matches the model declared in prisma/schema.prisma', () => {
    const schema = readFileSync(join(process.cwd(), 'prisma', 'schema.prisma'), 'utf8');
    const start = schema.indexOf('model CommerceNotification {');
    expect(start, 'schema.prisma no longer declares CommerceNotification').toBeGreaterThan(-1);
    const model = schema.slice(start, start + 2000);
    // Every column the writer and the dispatcher read must exist in the model,
    // or the generated client and the migration disagree.
    for (const field of ['dedupeKey', 'kind', 'orderId', 'recipientUserId', 'payload', 'status', 'attempts', 'nextAttemptAt', 'claimedUntil', 'lastFailure']) {
      expect(model, `schema.prisma is missing ${field}`).toContain(field);
    }
  });

  it('keeps the outbox write on the transaction client and classifies a missing table', () => {
    // This asserts the SHAPE of the module, not its behaviour. It does not read
    // settlement.ts or refunds.ts, and it would not fail if a future change
    // moved the write outside the money transaction.
    //
    // The behavioural proof that P2021 is classified and that every other
    // failure is rethrown by identity lives in
    // tests/unit/commerce-notifications.test.ts, which constructs a real
    // Prisma.PrismaClientKnownRequestError and asserts the thrown type and the
    // identity of the rethrown error. A change that swallowed P2021 would fail
    // there, not here.
    expect(moduleSource).toContain('tx: Prisma.TransactionClient');
    expect(moduleSource).toContain("failure.code === 'P2021'");
    expect(moduleSource).toContain('CommerceNotificationUnavailable');
    // The classification must rethrow everything it does not recognise.
    expect(moduleSource).toContain('throw failure;');
  });
});
