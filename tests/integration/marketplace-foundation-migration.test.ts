import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';
import { cleanupFixtures, createUser, db } from '../fixtures/database';
import { createOrderForUser } from '../fixtures/orders';

const migration = readFileSync('prisma/migrations/20261122120000_marketplace_compatibility_foundation/migration.sql', 'utf8');
const executable = migration.replace(/^--.*$/gm, '');
const statements = executable.match(/CREATE FUNCTION[\s\S]*?\$\$;|(?:BEGIN|COMMIT);|(?:CREATE TYPE|ALTER TABLE|CREATE (?:UNIQUE )?INDEX|CREATE TRIGGER|CREATE TABLE)[^;]+;/g)!;
afterEach(cleanupFixtures);

async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_MARKETPLACE_FOUNDATION');
  try {
    await db.$transaction(async tx => {
      // Exact SQL in a transaction-local shadow schema: no provider-managed tables
      // or live constraint definitions are modified by this migration rehearsal.
      const schema = `marketplace_test_${randomUUID().replaceAll('-', '')}`;
      await tx.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
      await tx.$executeRawUnsafe(`SET LOCAL search_path TO "${schema}", public`);
      await tx.$executeRawUnsafe('CREATE TABLE "User" AS TABLE public."User"');
      await tx.$executeRawUnsafe('ALTER TABLE "User" ADD PRIMARY KEY ("id")');
      await tx.$executeRawUnsafe('CREATE TABLE "Order" AS TABLE public."Order"');
      await tx.$executeRawUnsafe('ALTER TABLE "Order" DROP COLUMN "origin"');
      await work(tx);
      throw rollback;
    }, { timeout: 30000 });
  } catch (error) { if (error !== rollback) throw error; }
}
async function apply(tx: Prisma.TransactionClient) {
  expect(statements.join('').replace(/\s/g, '')).toBe(executable.replace(/\s/g, ''));
  expect(statements[0]).toBe('BEGIN;');
  expect(statements.at(-1)).toBe('COMMIT;');
  for (const sql of statements.slice(1, -1)) await tx.$executeRawUnsafe(sql);
}
async function rejects(tx: Prisma.TransactionClient, sql: string, expected: string | { sqlstate: string }) {
  await tx.$executeRawUnsafe('SAVEPOINT rejected_write');
  const operation = tx.$executeRawUnsafe(sql);
  if (typeof expected === 'string') await expect(operation).rejects.toThrow(expected);
  else await expect(operation).rejects.toMatchObject({ code: 'P2010', meta: { code: expected.sqlstate } });
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT rejected_write');
}

describe('staged marketplace migration', () => {
  it('preserves every legacy value and does not infer FX or seed a release', async () => {
    const user = await createUser();
    for (const currency of ['HUF', 'EUR', 'GBP']) {
      await createOrderForUser(user.id, { currency, status: 'PAID', vaultAddOn: true, title: 'Émilie’s original edition' });
    }
    const beforePublic = await db.order.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } });
    await rehearsal(async tx => {
      const before = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT * FROM "Order" ORDER BY "id"');
      await apply(tx);
      const after = await tx.$queryRawUnsafe<Array<Record<string, unknown>>>('SELECT o.* FROM "Order" AS o ORDER BY o."id"');
      expect(after.map(({ origin, ...row }) => { expect(origin).toBe('LEGACY_PRINT'); return row; })).toEqual(before);
      expect(await tx.$queryRawUnsafe('SELECT * FROM "MarketplaceControl"')).toEqual([]);
      expect(await tx.$queryRawUnsafe('SELECT * FROM "MarketplaceControlEvent"')).toEqual([]);
      expect(after.filter(row => row.userId === user.id).map(row => row.fxRate)).toEqual([null, null, null]);
    });
    expect(await db.order.findMany({ where: { userId: user.id }, orderBy: { id: 'asc' } })).toEqual(beforePublic);
  });
  it('freezes origin even on unaccepted rows and blocks premature basket insertion', async () => {
    const user = await createUser();
    await createOrderForUser(user.id);
    await rehearsal(async tx => {
      await apply(tx);
      await rejects(tx, `UPDATE "Order" SET "origin" = 'MARKETPLACE'`, 'origin is immutable');
      await rejects(tx, `INSERT INTO "Order" ("origin") VALUES ('MARKETPLACE')`, 'Order_marketplace_not_yet_enabled');
      await tx.$executeRawUnsafe(`UPDATE "Order" SET "notes" = 'retained legacy workflow', "status" = 'PAID'`);
      expect(await tx.$queryRawUnsafe('SELECT DISTINCT "origin" FROM "Order"')).toEqual([{ origin: 'LEGACY_PRINT' }]);
    });
  });
  it('defaults all controls off and requires complete approval before checkout', async () => {
    await rehearsal(async tx => {
      await apply(tx);
      await tx.$executeRawUnsafe('INSERT INTO "MarketplaceControl" ("updatedAt") VALUES (NOW())');
      expect(await tx.$queryRawUnsafe('SELECT "catalogEnabled", "listingsEnabled", "checkoutEnabled", "productionEnabled", "revision" FROM "MarketplaceControl"'))
        .toEqual([{ catalogEnabled: false, listingsEnabled: false, checkoutEnabled: false, productionEnabled: false, revision: 1 }]);
      await rejects(tx, `INSERT INTO "MarketplaceControl" ("id", "updatedAt") VALUES ('second', NOW())`, 'MarketplaceControl_singleton');
      await rejects(tx, 'UPDATE "MarketplaceControl" SET "checkoutEnabled" = true', 'MarketplaceControl_checkout_release_required');
      await rejects(tx, 'UPDATE "MarketplaceControl" SET "releaseApprovedAt" = NOW()', 'MarketplaceControl_release_complete');
      await rejects(tx, 'UPDATE "MarketplaceControl" SET "revision" = 0', 'MarketplaceControl_revision_positive');
    });
  });
  it('retains append-only audit records and unique revisions', async () => {
    const admin = await createUser('ADMIN');
    await rehearsal(async tx => {
      await apply(tx);
      await tx.$executeRawUnsafe('INSERT INTO "MarketplaceControl" ("updatedAt") VALUES (NOW())');
      await tx.$executeRaw`INSERT INTO "MarketplaceControlEvent" ("id", "controlId", "revision", "actorId", "reason", "snapshot")
        VALUES ('event', 'marketplace', 1, ${admin.id}, 'Synthetic approval evidence', '{}'::jsonb)`;
      await rejects(tx, `UPDATE "MarketplaceControlEvent" SET "reason" = 'rewrite'`, 'append-only');
      await rejects(tx, `DELETE FROM "MarketplaceControlEvent"`, 'append-only');
      await rejects(tx, `INSERT INTO "MarketplaceControlEvent" SELECT 'duplicate', "controlId", "revision", "actorId", "reason", "snapshot", "createdAt" FROM "MarketplaceControlEvent"`, { sqlstate: '23505' });
      await rejects(tx, `DELETE FROM "MarketplaceControl"`, { sqlstate: '23503' });
      await rejects(tx, `INSERT INTO "MarketplaceControlEvent" SELECT 'bad', "controlId", 2, "actorId", ' ', "snapshot", "createdAt" FROM "MarketplaceControlEvent"`, 'MarketplaceControlEvent_reason_required');
    });
  });
});
