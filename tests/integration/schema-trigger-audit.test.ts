import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Prisma } from '@prisma/client';
import { db } from '../fixtures/database';

// Plan line 208 requires a schema/trigger audit alongside the PG16/PG17
// migration and restore lanes. `scripts/test-db.ts schema-audit` proves the
// Prisma datamodel and the migration ledger agree; it says nothing about the
// triggers and functions the migrations install, which is where the candidate's
// enforcement actually lives. Two real defects in this candidate were trigger
// defects, so the audit is not decorative:
//
//   * 20270104100000 created a BEFORE INSERT OR UPDATE OR DELETE guard that read
//     OLD unconditionally, so every first continuity activation failed closed;
//   * 20270104100000 bound no guard at all to AuthPrincipalAccount, so the row
//     that decides whether an account holds any capability could be inserted
//     without manifest provenance, rebinding-updated or deleted.
//
// These assertions are derived from the ordered migration SQL rather than from a
// recorded snapshot, so they keep auditing as migrations are added.

const migrationsRoot = resolve('prisma/migrations');
const migrations = readdirSync(migrationsRoot)
  .filter(name => statSync(resolve(migrationsRoot, name)).isDirectory())
  .sort()
  .map(name => ({
    name,
    sql: readFileSync(resolve(migrationsRoot, name, 'migration.sql'), 'utf8'),
    checksum: createHash('sha256').update(readFileSync(resolve(migrationsRoot, name, 'migration.sql'))).digest('hex'),
  }));

// Comments describe trigger and function names; strip them before parsing so a
// documented name is never mistaken for a declaration.
const executable = (sql: string) => sql.replace(/\/\*[\s\S]*?\*\//g, '').replace(/--[^\n]*/g, '');
const NAME = `(?:"[^"]+"|[a-z_][a-z0-9_]*)`;
const unquote = (value: string | undefined) => (value ?? '').replaceAll('"', '');
// Numbered groups only: the workspace TypeScript target predates ES2018.
const TRIGGER_CREATE = new RegExp(
  `CREATE\\s+(?:CONSTRAINT\\s+)?TRIGGER\\s+(${NAME})[\\s\\S]*?ON\\s+(?:ONLY\\s+)?(?:${NAME}\\.)?(${NAME})` +
  `[\\s\\S]*?EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+(?:${NAME}\\.)?(${NAME})\\s*\\(`, 'gi');
const TRIGGER_DROP = new RegExp(
  `DROP\\s+TRIGGER\\s+(?:IF\\s+EXISTS\\s+)?(${NAME})\\s+ON\\s+(?:ONLY\\s+)?(?:${NAME}\\.)?(${NAME})`, 'gi');
const FUNCTION_CREATE = new RegExp(
  `CREATE\\s+(?:OR\\s+REPLACE\\s+)?FUNCTION\\s+(?:${NAME}\\.)?(${NAME})\\s*\\(`, 'gi');
const FUNCTION_DROP = new RegExp(`DROP\\s+FUNCTION\\s+(?:IF\\s+EXISTS\\s+)?(?:${NAME}\\.)?(${NAME})`, 'gi');
const FUNCTION_RENAME = new RegExp(
  `ALTER\\s+FUNCTION\\s+(?:${NAME}\\.)?(${NAME})\\s*\\([^)]*\\)\\s+RENAME\\s+TO\\s+(${NAME})`, 'gi');
// Several migrations install one trigger shape across a table list with
// `FOREACH ... EXECUTE format('CREATE TRIGGER %I ...', table_name || 'suffix', table_name)`,
// so the declared inventory has to expand those blocks too.
const FOREACH = /FOREACH\s+([a-z_][a-z0-9_]*)\s+IN\s+ARRAY\s+ARRAY\[([^\]]*)\]\s+LOOP([\s\S]*?)END\s+LOOP/gi;
const DYNAMIC_TRIGGER = /EXECUTE\s+format\(\s*'(CREATE\s+(?:CONSTRAINT\s+)?TRIGGER\s+%I[\s\S]*?)'\s*,\s*([^,]+?)\s*,\s*([^)]+?)\s*\)/gi;
const TEMPLATE_FUNCTION = new RegExp(`EXECUTE\\s+(?:FUNCTION|PROCEDURE)\\s+(?:${NAME}\\.)?(${NAME})`, 'i');
const NAME_EXPRESSION = /^([a-z_][a-z0-9_]*)\s*\|\|\s*'([^']*)'$/;

const declaredTriggers = new Map<string, string>();
const declaredFunctions = new Set<string>();

for (const { sql } of migrations) {
  const source = executable(sql);
  const events: Array<{ index: number; apply: () => void }> = [];
  for (const match of source.matchAll(TRIGGER_CREATE)) {
    const [, trigger, table, fn] = match;
    events.push({ index: match.index ?? 0, apply: () => declaredTriggers.set(`${unquote(table)}.${unquote(trigger)}`, unquote(fn)) });
  }
  for (const match of source.matchAll(TRIGGER_DROP)) {
    const [, trigger, table] = match;
    events.push({ index: match.index ?? 0, apply: () => declaredTriggers.delete(`${unquote(table)}.${unquote(trigger)}`) });
  }
  for (const match of source.matchAll(FOREACH)) {
    const [, variable, tables, body] = match;
    const tableList = [...tables.matchAll(/'([^']+)'/g)].map(entry => entry[1]);
    const bodyOffset = match.index! + match[0].indexOf(body);
    for (const dynamic of body.matchAll(DYNAMIC_TRIGGER)) {
      const [, template, nameExpression, tableExpression] = dynamic;
      const parsed = NAME_EXPRESSION.exec(nameExpression.trim());
      const fn = unquote(TEMPLATE_FUNCTION.exec(template)?.[1]);
      if (!parsed || !fn || unquote(tableExpression.trim()) !== variable) continue;
      events.push({ index: bodyOffset + (dynamic.index ?? 0), apply: () => {
        for (const table of tableList) declaredTriggers.set(`${table}.${table}${parsed[2]}`, fn);
      } });
    }
  }
  for (const match of source.matchAll(FUNCTION_CREATE)) {
    const [, fn] = match;
    events.push({ index: match.index ?? 0, apply: () => declaredFunctions.add(unquote(fn)) });
  }
  for (const match of source.matchAll(FUNCTION_DROP)) {
    const [, fn] = match;
    events.push({ index: match.index ?? 0, apply: () => declaredFunctions.delete(unquote(fn)) });
  }
  for (const match of source.matchAll(FUNCTION_RENAME)) {
    const [, from, to] = match;
    events.push({ index: match.index ?? 0, apply: () => {
      declaredFunctions.delete(unquote(from));
      declaredFunctions.add(unquote(to));
    } });
  }
  // A migration may drop and recreate the same object, so replay in source order.
  for (const event of events.sort((left, right) => left.index - right.index)) event.apply();
}

interface LiveTrigger {
  table_name: string;
  trigger_name: string;
  function_name: string;
  function_schema: string;
  security_definer: boolean;
  inserts: boolean;
  updates: boolean;
  deletes: boolean;
  truncates: boolean;
}

async function liveTriggers(): Promise<LiveTrigger[]> {
  return db.$queryRaw<LiveTrigger[]>`
    SELECT c.relname AS "table_name", t.tgname AS "trigger_name", p.proname AS "function_name",
           n2.nspname AS "function_schema", p.prosecdef AS "security_definer",
           (t.tgtype & 4) <> 0 AS "inserts", (t.tgtype & 16) <> 0 AS "updates",
           (t.tgtype & 8) <> 0 AS "deletes", (t.tgtype & 32) <> 0 AS "truncates"
      FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid
      JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      JOIN pg_namespace n2 ON n2.oid = p.pronamespace
     WHERE n.nspname = 'public' AND NOT t.tgisinternal
     ORDER BY c.relname, t.tgname`;
}

// Every table whose rows are authentication provenance, privileged authority or
// pricing continuity. None of them may lose a row, and none may be emptied.
const governedTables = [
  'AuthBootstrapManifest', 'AuthElevation', 'AuthGrant', 'AuthGrantEvent', 'AuthPrincipal',
  'AuthPrincipalAccount', 'AuthRecoveryApproval', 'AuthRecoveryRequest', 'AuthSession',
  'CheckoutQuoteDependency', 'EmailVerificationToken', 'PricingDependencyEvent',
  'PricingDependencyState', 'SchemaProtocol', 'SecurityAuditEvent',
  'WebAuthnChallenge', 'WebAuthnCredential',
];
// Guarded tables that must also refuse an ungoverned INSERT.
const insertGuardedTables = [
  'AuthGrant', 'AuthPrincipalAccount', 'CheckoutQuoteDependency', 'PricingDependencyEvent',
  'PricingDependencyState',
];
const designatedBindings: Record<string, string> = {
  'AuthBootstrapManifest.AuthBootstrapManifest_retain': 'auth_retain_and_guard',
  'AuthElevation.AuthElevation_retain': 'auth_retain_and_guard',
  'AuthGrant.AuthGrant_insert': 'auth_grant_provenance_guard',
  'AuthGrant.AuthGrant_retain': 'auth_retain_and_guard',
  'AuthGrantEvent.AuthGrantEvent_append_only': 'auth_append_only',
  'AuthPrincipal.AuthPrincipal_retain': 'auth_retain_and_guard',
  'AuthPrincipalAccount.AuthPrincipalAccount_insert': 'auth_principal_account_guard',
  'AuthPrincipalAccount.AuthPrincipalAccount_append_only': 'auth_append_only',
  'AuthPrincipalAccount.AuthPrincipalAccount_retained': 'auth_append_only',
  'AuthRecoveryApproval.AuthRecoveryApproval_retain': 'auth_retain_and_guard',
  'AuthRecoveryRequest.AuthRecoveryRequest_guard': 'auth_recovery_request_guard',
  'AuthSession.AuthSession_retain': 'auth_retain_and_guard',
  'CheckoutQuoteDependency.CheckoutQuoteDependency_guard': 'guard_quote_dependency_evidence',
  'EmailVerificationToken.EmailVerificationToken_retain': 'auth_retain_and_guard',
  'PricingDependencyEvent.PricingDependencyEvent_guard': 'pricing_dependency_event_guard',
  'PricingDependencyState.PricingDependencyState_guard': 'pricing_dependency_state_guard',
  'SchemaProtocol.SchemaProtocol_retain': 'auth_retain_and_guard',
  'SecurityAuditEvent.SecurityAuditEvent_append_only': 'auth_append_only',
  'User.User_email_revision': 'guard_user_email_revision',
  'WebAuthnChallenge.WebAuthnChallenge_retain': 'auth_retain_and_guard',
  'WebAuthnCredential.WebAuthnCredential_active_limit': 'webauthn_credential_active_limit',
  'WebAuthnCredential.WebAuthnCredential_retain': 'webauthn_credential_guard',
};

async function rehearsal(work: (tx: Prisma.TransactionClient) => Promise<void>) {
  const rollback = new Error('ROLLBACK_SCHEMA_TRIGGER_AUDIT');
  try {
    await db.$transaction(async tx => { await work(tx); throw rollback; }, { timeout: 30000 });
  } catch (error) { if (error !== rollback) throw error; }
}
async function rejected(tx: Prisma.TransactionClient, work: () => PromiseLike<unknown>, text: string | RegExp) {
  await tx.$executeRawUnsafe('SAVEPOINT invalid_guarded_write');
  await expect(work()).rejects.toThrow(text);
  await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT invalid_guarded_write');
}

describe('schema and trigger audit', () => {
  it('binds exactly the triggers the ordered migrations declare', async () => {
    const live = await liveTriggers();
    const bound = live.map(row => [`${row.table_name}.${row.trigger_name}`, row.function_name] as const);
    const declared = [...declaredTriggers.entries()];
    // Reported as a symmetric difference so a drift names both sides.
    expect(bound.filter(entry => !declaredTriggers.has(entry[0]))).toEqual([]);
    expect(declared.filter(entry => !bound.some(row => row[0] === entry[0]))).toEqual([]);
    expect(bound).toHaveLength(declared.length);
    // Every binding resolves inside public; a temp or foreign function would be
    // invisible to the migration ledger.
    expect(live.filter(row => row.function_schema !== 'public')).toEqual([]);
  });

  it('defines exactly the functions the ordered migrations declare', async () => {
    const live = await db.$queryRaw<Array<{ proname: string; prokind: string }>>`
      SELECT p.proname, p.prokind FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prokind IN ('f', 'p') ORDER BY p.proname`;
    expect(live.filter(row => row.prokind !== 'f')).toEqual([]);
    expect(live.map(row => row.proname)).toEqual([...declaredFunctions].sort());
  });

  it('keeps every public function invoker-rights and every identifier inside the name limit', async () => {
    const privileged = await db.$queryRaw<Array<{ proname: string }>>`
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef ORDER BY p.proname`;
    expect(privileged).toEqual([]);
    const oversized = await db.$queryRaw<Array<{ kind: string; name: string; bytes: number }>>`
      SELECT 'relation' AS kind, c.relname AS name, octet_length(c.relname) AS bytes FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public'
        AND octet_length(c.relname) > 63
      UNION ALL
      SELECT 'function', p.proname, octet_length(p.proname) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public'
        AND octet_length(p.proname) > 63
      UNION ALL
      SELECT 'trigger', t.tgname, octet_length(t.tgname) FROM pg_trigger t
        JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND NOT t.tgisinternal AND octet_length(t.tgname) > 63
      UNION ALL
      SELECT 'constraint', con.conname, octet_length(con.conname) FROM pg_constraint con
        JOIN pg_namespace n ON n.oid = con.connamespace WHERE n.nspname = 'public'
        AND octet_length(con.conname) > 63`;
    expect(oversized).toEqual([]);
  });

  it('records one finished migration per directory with a matching checksum', async () => {
    const ledger = await db.$queryRaw<Array<{
      migration_name: string; checksum: string; finished_at: Date | null; rolled_back_at: Date | null;
    }>>`
      SELECT "migration_name", "checksum", "finished_at", "rolled_back_at"
        FROM "_prisma_migrations" ORDER BY "migration_name"`;
    expect(ledger.map(row => row.migration_name)).toEqual(migrations.map(migration => migration.name));
    expect(ledger.filter(row => row.finished_at === null || row.rolled_back_at !== null)).toEqual([]);
    // A migration edited after it was applied would otherwise pass `migrate
    // status` and silently diverge the qualified database from the source.
    const drifted = ledger.filter(row =>
      row.checksum !== migrations.find(migration => migration.name === row.migration_name)?.checksum);
    expect(drifted).toEqual([]);
  });

  it('declares the commerce protocol that protected writes require', async () => {
    const protocol = await db.$queryRaw<Array<{ id: string; version: number }>>`
      SELECT "id", "version" FROM "SchemaProtocol" ORDER BY "id"`;
    expect(protocol).toEqual([{ id: 'commerce', version: 2 }]);
  });

  it('keeps every governed table under update, delete and truncate refusal', async () => {
    const live = await liveTriggers();
    const coverage = new Map<string, { updates: boolean; deletes: boolean; truncates: boolean; inserts: boolean }>();
    for (const row of live) {
      const entry = coverage.get(row.table_name) ?? { updates: false, deletes: false, truncates: false, inserts: false };
      entry.updates ||= row.updates;
      entry.deletes ||= row.deletes;
      entry.truncates ||= row.truncates;
      entry.inserts ||= row.inserts;
      coverage.set(row.table_name, entry);
    }
    const unguarded = governedTables.filter(table => {
      const entry = coverage.get(table);
      return !entry || !entry.updates || !entry.deletes || !entry.truncates;
    });
    expect(unguarded).toEqual([]);
    // A retained history that still accepts ungoverned inserts is only half a
    // guard, so the tables that carry authority are named explicitly.
    expect(insertGuardedTables.filter(table => !coverage.get(table)?.inserts)).toEqual([]);
    const bindings = new Map(live.map(row => [`${row.table_name}.${row.trigger_name}`, row.function_name]));
    for (const [key, fn] of Object.entries(designatedBindings)) expect(bindings.get(key), key).toBe(fn);
  });

  it('refuses an ungoverned principal binding and never rebinds, deletes or truncates one', async () => {
    await rehearsal(async tx => {
      const userId = randomUUID();
      const principalId = randomUUID();
      const manifestId = randomUUID();
      const otherPrincipalId = randomUUID();
      const otherManifestId = randomUUID();
      await tx.$executeRaw`INSERT INTO "User" ("id", "email", "passwordHash", "updatedAt")
        VALUES (${userId}, ${`audit-${userId}@example.invalid`}, 'not-a-login-password', CURRENT_TIMESTAMP)`;
      await tx.$executeRaw`INSERT INTO "AuthPrincipal" ("id", "displayName", "updatedAt") VALUES
        (${principalId}, 'Audit principal', CURRENT_TIMESTAMP),
        (${otherPrincipalId}, 'Audit other principal', CURRENT_TIMESTAMP)`;
      // (environment, revision) is unique among live manifests, so the rehearsal
      // takes the next two revisions rather than colliding with a landed row.
      const [{ next }] = await tx.$queryRaw<Array<{ next: number }>>`
        SELECT coalesce(max("revision"), 0)::int + 1 AS next FROM "AuthBootstrapManifest" WHERE "environment" = 'LOCAL'`;
      await tx.$executeRaw`INSERT INTO "AuthBootstrapManifest"
        ("id", "environment", "revision", "manifestDigest", "content", "approvalOneDigest", "approvalTwoDigest") VALUES
        (${manifestId}, 'LOCAL', ${next}, 'audit-digest', '{}'::jsonb, 'audit-one', 'audit-two'),
        (${otherManifestId}, 'LOCAL', ${next + 1}, 'audit-other-digest', '{}'::jsonb, 'audit-one', 'audit-two')`;

      // No manifest provenance: the binding that would grant every capability.
      await rejected(tx, () => tx.$executeRaw`INSERT INTO "AuthPrincipalAccount" ("principalId", "accountId")
        VALUES (${principalId}, ${userId})`, 'A governed principal binding requires bootstrap manifest provenance');
      expect(await tx.$queryRaw`SELECT count(*)::int AS count FROM "AuthPrincipalAccount" WHERE "accountId" = ${userId}`)
        .toEqual([{ count: 0 }]);

      await tx.$executeRaw`INSERT INTO "AuthPrincipalAccount" ("principalId", "accountId", "manifestId")
        VALUES (${principalId}, ${userId}, ${manifestId})`;
      expect(await tx.$queryRaw`SELECT "manifestId" FROM "AuthPrincipalAccount" WHERE "accountId" = ${userId}`)
        .toEqual([{ manifestId }]);

      // Moving an account to another governed identity, rewriting the manifest
      // that authorised it, or erasing the record are all refused.
      await rejected(tx, () => tx.$executeRaw`UPDATE "AuthPrincipalAccount"
        SET "principalId" = ${otherPrincipalId} WHERE "accountId" = ${userId}`, 'Table AuthPrincipalAccount is append-only');
      await rejected(tx, () => tx.$executeRaw`UPDATE "AuthPrincipalAccount"
        SET "manifestId" = ${otherManifestId} WHERE "accountId" = ${userId}`, 'Table AuthPrincipalAccount is append-only');
      await rejected(tx, () => tx.$executeRaw`UPDATE "AuthPrincipalAccount"
        SET "boundAt" = CURRENT_TIMESTAMP WHERE "accountId" = ${userId}`, 'Table AuthPrincipalAccount is append-only');
      await rejected(tx, () => tx.$executeRaw`DELETE FROM "AuthPrincipalAccount" WHERE "accountId" = ${userId}`,
        'Table AuthPrincipalAccount is append-only');
      await rejected(tx, () => tx.$executeRawUnsafe('TRUNCATE TABLE "AuthPrincipalAccount"'),
        'Table AuthPrincipalAccount is append-only');

      expect(await tx.$queryRaw`SELECT "principalId", "manifestId" FROM "AuthPrincipalAccount" WHERE "accountId" = ${userId}`)
        .toEqual([{ principalId, manifestId }]);
    });
  });

  it('refuses an ungoverned capability grant and never rewrites, deletes or truncates one', async () => {
    // The grant is the other authority input. Retention and TRUNCATE were already
    // refused; INSERT was not, so an application-role writer could mint a
    // capability for any principal with no bootstrap manifest behind it and
    // activeCapabilities() would honour it.
    await rehearsal(async tx => {
      const principalId = randomUUID();
      const manifestId = randomUUID();
      const otherManifestId = randomUUID();
      await tx.$executeRaw`INSERT INTO "AuthPrincipal" ("id", "displayName", "updatedAt")
        VALUES (${principalId}, 'Audit grant principal', CURRENT_TIMESTAMP)`;
      const [{ next }] = await tx.$queryRaw<Array<{ next: number }>>`
        SELECT coalesce(max("revision"), 0)::int + 1 AS next FROM "AuthBootstrapManifest" WHERE "environment" = 'LOCAL'`;
      await tx.$executeRaw`INSERT INTO "AuthBootstrapManifest"
        ("id", "environment", "revision", "manifestDigest", "content", "approvalOneDigest", "approvalTwoDigest") VALUES
        (${manifestId}, 'LOCAL', ${next}, 'audit-grant-digest', '{}'::jsonb, 'audit-one', 'audit-two'),
        (${otherManifestId}, 'LOCAL', ${next + 1}, 'audit-grant-other-digest', '{}'::jsonb, 'audit-one', 'audit-two')`;

      // No manifest provenance: the row that would authorise every privileged
      // action on every surface.
      await rejected(tx, () => tx.$executeRaw`INSERT INTO "AuthGrant" ("id", "principalId", "capability", "grantedAt")
        VALUES (${randomUUID()}, ${principalId}, ${'FINANCIAL_EXECUTION'}::"AuthCapability", CURRENT_TIMESTAMP)`,
        'A governed capability grant requires bootstrap manifest provenance');
      expect(await tx.$queryRaw`SELECT count(*)::int AS count FROM "AuthGrant" WHERE "principalId" = ${principalId}`)
        .toEqual([{ count: 0 }]);

      // The governed shape is still accepted, so the guard narrows authority
      // without breaking the ceremony that legitimately creates it.
      const grantId = randomUUID();
      await tx.$executeRaw`INSERT INTO "AuthGrant" ("id", "principalId", "capability", "manifestId", "grantedAt")
        VALUES (${grantId}, ${principalId}, ${'FINANCIAL_EXECUTION'}::"AuthCapability", ${manifestId}, CURRENT_TIMESTAMP)`;
      expect(await tx.$queryRaw`SELECT "manifestId" FROM "AuthGrant" WHERE "id" = ${grantId}`)
        .toEqual([{ manifestId }]);

      await rejected(tx, () => tx.$executeRaw`UPDATE "AuthGrant"
        SET "manifestId" = ${otherManifestId} WHERE "id" = ${grantId}`, /AuthGrant/);
      await rejected(tx, () => tx.$executeRaw`UPDATE "AuthGrant"
        SET "capability" = ${'AUDIT_ACCESS'}::"AuthCapability" WHERE "id" = ${grantId}`, /AuthGrant/);
      await rejected(tx, () => tx.$executeRaw`DELETE FROM "AuthGrant" WHERE "id" = ${grantId}`, /AuthGrant/);
      await rejected(tx, () => tx.$executeRawUnsafe('TRUNCATE TABLE "AuthGrant"'), /AuthGrant/);

      expect(await tx.$queryRaw`SELECT "principalId", "capability", "manifestId" FROM "AuthGrant" WHERE "id" = ${grantId}`)
        .toEqual([{ principalId, capability: 'FINANCIAL_EXECUTION', manifestId }]);
    });
  });
});
