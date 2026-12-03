import { mkdtempSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';
import { requiredPolicies, readinessPolicyKindSchema, readinessScopeSchema } from '@/lib/marketplace/readiness-policy';
import { MAX_BASKET_LINES } from '@/lib/marketplace/pricing/schema';

const migration = readFileSync('prisma/migrations/20261221120000_readiness_evidence_foundation/migration.sql', 'utf8');
const fenceMigration = readFileSync('prisma/migrations/20261222120000_readiness_admission_fences/migration.sql', 'utf8');
const pricingFormatsMigration = readFileSync('prisma/migrations/20261223120000_scoped_pricing_activation/migration.sql', 'utf8');
const pricingComponentsMigration = readFileSync('prisma/migrations/20261224120000_pricing_component_evidence/migration.sql', 'utf8');
const pricingScopesMigration = readFileSync('prisma/migrations/20261225120000_scoped_pricing_state/migration.sql', 'utf8');
const pricingDeclarationsMigration = readFileSync('prisma/migrations/20261226120000_scoped_pricing_declarations/migration.sql', 'utf8');
const pricingIssuanceMigration = readFileSync('prisma/migrations/20261227120000_scoped_pricing_issuance/migration.sql', 'utf8');
const readinessClockMigration = readFileSync('prisma/migrations/20270103040000_readiness_ingestion_clock_timestamp/migration.sql', 'utf8');
const scopedDualTimepointMigration = readFileSync('prisma/migrations/20270103050000_scoped_declaration_dual_timepoint/migration.sql', 'utf8');
const schema = readFileSync('prisma/schema.prisma', 'utf8');
const models = ['ReadinessPolicyVersion', 'ReadinessPolicyManifest', 'ReadinessPolicyDependency',
  'ReadinessVerificationChallenge', 'ReadinessTechnicalReceipt', 'ReadinessCommercialApproval', 'ReadinessLaunchApproval', 'ReadinessRevocation'];
function isolatedNode(args: string[]) {
  return spawnSync(process.execPath, ['--import', pathToFileURL(resolve('scripts/offline-credential-guard.mjs')).href, ...args], {
    env: offlineTestEnvironment(), encoding: 'utf8', timeout: 30000, windowsHide: true,
  });
}
describe('offline readiness schema qualification', () => {
  it('prevents dotenv/credential reads at the filesystem boundary', () => {
    const script = `const fs=require('node:fs'); const paths=['.env','.env.local','C:/synthetic/.aws/credentials','.npmrc'];
      for(const p of paths){if(fs.existsSync(p))throw Error('credential exists');
        for(const name of ['readFileSync','statSync','openSync','createReadStream']){try{fs[name](p);throw Error('read allowed')}catch(e){if(e.code!=='ENOENT')throw e}}}
      fs.promises.readFile('.env').then(()=>{throw Error('read allowed')},e=>{if(e.code!=='ENOENT')throw e});`;
    const result = isolatedNode(['-e', script]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });
  it('resolves relative credential paths and blocks copy/rename/link escapes', () => {
    const script = `const fs=require('node:fs'); const os=require('node:os'); const path=require('node:path');
      (async()=>{
        const dir=fs.mkdtempSync(path.join(os.tmpdir(),'titchybook-credential-guard-'));
        const original=process.cwd();
        try {
          process.chdir(dir); fs.mkdirSync('.aws'); fs.writeFileSync('.aws/config','synthetic'); fs.writeFileSync('.env','synthetic');
          const absent=error=>error.code==='ENOENT';
          for(const name of ['readFileSync','statSync','openSync']) {
            try { fs[name]('config'); throw Error('relative credential read allowed'); } catch(error) { if(!absent(error)) throw error; }
          }
          for(const name of ['copyFileSync','cpSync','linkSync','symlinkSync','renameSync']) {
            try { fs[name]('.env','escaped.txt'); throw Error(name+' credential escape allowed'); } catch(error) { if(!absent(error)) throw error; }
          }
          for(const name of ['copyFile','cp','link','symlink','rename']) {
            await assert.rejects(new Promise((resolve,reject)=>fs[name]('.env','escaped.txt',error=>error?reject(error):resolve())),absent);
            await assert.rejects(fs.promises[name]('.env','escaped.txt'),absent);
          }
        } finally { process.chdir(original); fs.unlinkSync(path.join(dir,'.aws','config')); fs.unlinkSync(path.join(dir,'.env')); fs.rmSync(dir,{recursive:true,force:true}); }
      })().catch(error=>{console.error(error);process.exitCode=1;});`;
    const result = isolatedNode(['-e', `const assert=require('node:assert/strict');${script}`]);
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });
  it('blocks a pre-existing symlink that points at a credential file from an innocent name', () => {
    const dir = mkdtempSync(resolve(tmpdir(), 'titchybook-credential-symlink-'));
    const target = resolve(dir, '.env');
    const link = resolve(dir, 'notes.txt');
    const unguarded = (code: string) => spawnSync(process.execPath, ['-e', code],
      { env: { ...process.env, NODE_OPTIONS: '' }, encoding: 'utf8', timeout: 15000, windowsHide: true });
    // The alias must exist before any guarded process starts, and temp-tree
    // removal must not run here: this runner's wrapped lstat reports the
    // protected-name file as absent, which wedges recursive rmSync.
    const setup = unguarded(`const fs=require('node:fs');
      fs.writeFileSync(${JSON.stringify(target)},'SYNTHETIC=never-exposed');
      try{fs.symlinkSync(${JSON.stringify(target)},${JSON.stringify(link)})}catch(e){if(e.code!=='EPERM')throw e;console.error('EPERM')}`);
    expect(setup.status, setup.stderr).toBe(0);
    try {
      // EPERM means this Windows host cannot create file symlinks; the
      // resolution path is identical on POSIX CI runners.
      if (!setup.stderr.includes('EPERM')) {
        const script = `const fs=require('node:fs'); const p=${JSON.stringify(link)};
          if(fs.existsSync(p))throw Error('symlinked credential exists');
          for(const name of ['readFileSync','statSync','openSync','createReadStream']){try{fs[name](p);throw Error('symlinked read allowed')}catch(e){if(e.code!=='ENOENT')throw e}}`;
        const result = isolatedNode(['-e', script]);
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
      }
    } finally {
      const cleanup = unguarded(`require('node:fs').rmSync(${JSON.stringify(dir)},{recursive:true,force:true,maxRetries:5,retryDelay:50})`);
      expect(cleanup.status, cleanup.stderr).toBe(0);
    }
  });
  it('validates the complete Prisma schema without dotenv, database access, generation or downloads', () => {
    const result = isolatedNode([resolve('node_modules/prisma/build/index.js'), 'validate', '--schema', resolve('prisma/schema.prisma')]);
    expect(result.error).toBeUndefined();
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
    expect(result.stdout).toContain('is valid');
    expect(result.stdout).not.toContain('Environment variables loaded');
  }, 40000);
  it('is additive and contains no activation, key registration, seeds or historical rewrites', () => {
    expect(migration.trim().startsWith('BEGIN;')).toBe(true);
    expect(migration.trim().endsWith('COMMIT;')).toBe(true);
    expect(migration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"(?:MarketplaceControl|Order|OrderItem|PublicationVersion)"/);
    expect(migration).not.toContain('PRIVATE KEY');
    expect(migration).not.toContain('SECURITY DEFINER');
    for (const name of models) {
      expect(schema).toContain(`model ${name} {`);
      expect(migration).toContain(`CREATE TABLE "${name}"`);
      expect(migration).toContain(`BEFORE UPDATE OR DELETE ON "${name}"`);
    }
  });
  it('adds only derived per-environment/scope concurrency rows without installing authority', () => {
    expect(fenceMigration.trim().startsWith('BEGIN;')).toBe(true);
    expect(fenceMigration.trim().endsWith('COMMIT;')).toBe(true);
    expect(schema).toContain('model ReadinessAdmissionFence {');
    expect(fenceMigration).toContain('PRIMARY KEY ("environmentId", "scope")');
    expect(fenceMigration).toContain('SELECT DISTINCT "environmentId", "scope" FROM "ReadinessPolicyManifest"');
    expect(fenceMigration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"(?:MarketplaceControl|Order|OrderItem|PublicationVersion|ReadinessLaunchApproval|ReadinessRevocation)"/);
    expect(fenceMigration).not.toContain('PRIVATE KEY');
    expect(fenceMigration).not.toContain('SECURITY DEFINER');
    expect(fenceMigration).not.toContain('ON DELETE CASCADE');
  });
  it('derives fence changes under the configuration lock before revocation actor locks', () => {
    const manifest = fenceMigration.match(/CREATE FUNCTION "readiness_manifest_admission_fence"[\s\S]*?\$\$;/)![0];
    const revocation = fenceMigration.match(/CREATE FUNCTION "readiness_revocation_admission_fence"[\s\S]*?\$\$;/)![0];
    for (const body of [manifest, revocation]) {
      expect(body).toContain('pg_advisory_xact_lock(741010, 1)');
      expect(body.indexOf('pg_advisory_xact_lock')).toBeLessThan(body.indexOf('INTO'));
    }
    expect(manifest).toContain('ON CONFLICT DO NOTHING');
    expect(revocation).toContain('JOIN "ReadinessPolicyManifest"');
    expect(revocation).toContain('WHERE l."id" = NEW."launchApprovalId"');
    expect(revocation).toContain('SET "revision" = "revision" + 1');
    expect(revocation).toContain('WHERE "environmentId" = environment_id AND "scope" = affected_scope');
    expect(revocation).toContain("IF NOT FOUND THEN RAISE EXCEPTION 'Readiness admission fence is missing'");
    expect(fenceMigration).toContain('"ReadinessRevocation_00_admission_fence" BEFORE INSERT');
  });
  it('rejects direct fence writes, resets, reassignment and deletion while bounding SQL identifiers', () => {
    const guard = fenceMigration.match(/CREATE FUNCTION "readiness_admission_fence_guard"[\s\S]*?\$\$;/)![0];
    expect(guard).toContain("pg_trigger_depth() < 2 OR TG_OP = 'DELETE'");
    expect(guard).toContain('NEW."revision" <> 0');
    expect(guard).toContain('NEW."environmentId" IS DISTINCT FROM OLD."environmentId"');
    expect(guard).toContain('NEW."scope" IS DISTINCT FROM OLD."scope"');
    expect(guard).toContain('NEW."revision" IS DISTINCT FROM OLD."revision" + 1');
    expect(fenceMigration).toContain('BEFORE INSERT OR UPDATE OR DELETE ON "ReadinessAdmissionFence"');
    for (const match of fenceMigration.matchAll(/CREATE (?:FUNCTION|TRIGGER|TABLE) "([^"]+)"/g)) {
      expect(Buffer.byteLength(match[1]), match[1]).toBeLessThanOrEqual(63);
    }
  });
  it('adds explicit pricing-format qualification without replacing quote/order seal backstops', () => {
    expect(pricingFormatsMigration.trim().startsWith('BEGIN;')).toBe(true);
    expect(pricingFormatsMigration.trim().endsWith('COMMIT;')).toBe(true);
    expect(pricingFormatsMigration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"/);
    expect(pricingFormatsMigration).not.toContain('CREATE OR REPLACE');
    expect(pricingFormatsMigration).not.toContain('SECURITY DEFINER');
    expect(pricingFormatsMigration).toContain('"PricingProfileEvent_00_format_evidence" BEFORE INSERT');
    expect(pricingFormatsMigration).toContain('"CheckoutQuote_00_pricing_formats" BEFORE INSERT');
    expect(pricingFormatsMigration).toContain('"Order_00_pricing_formats" BEFORE INSERT');
    expect(pricingFormatsMigration).toContain('"marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE)');
    expect(pricingFormatsMigration).toContain('"marketplace_reviewed_pricing_formats"(activation."activationEvidence", TRUE)');
    expect(pricingFormatsMigration).toContain('cardinality(formats) NOT BETWEEN 1 AND 2');
    expect(pricingFormatsMigration).toContain('count(DISTINCT f)');
    expect(pricingFormatsMigration).toContain("f NOT IN ('DIGITAL', 'PHYSICAL')");
    expect(pricingFormatsMigration).toContain("evidence->'formats' IS DISTINCT FROM to_jsonb(formats)");
    expect(pricingFormatsMigration).toContain('Every reviewed format requires scenario evidence');
    expect(pricingFormatsMigration).toContain('Selected format lacks reviewed pricing activation');
    expect(pricingFormatsMigration).toContain("IF NEW.\"origin\" <> 'MARKETPLACE' THEN RETURN NEW");
    expect(pricingFormatsMigration).toContain('ORDER BY e."revision" DESC LIMIT 1');
    expect(pricingFormatsMigration).toContain('p."activeVersionId" = v."id"');
    for (const match of pricingFormatsMigration.matchAll(/CREATE (?:FUNCTION|TRIGGER) "([^"]+)"/g)) {
      expect(Buffer.byteLength(match[1]), match[1]).toBeLessThanOrEqual(63);
    }
  });
  it('adds component evidence verification without rewriting legacy pricing or relaxing seals', () => {
    expect(pricingComponentsMigration.trim().startsWith('BEGIN;')).toBe(true);
    expect(pricingComponentsMigration.trim().endsWith('COMMIT;')).toBe(true);
    expect(pricingComponentsMigration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"/);
    expect(pricingComponentsMigration).not.toContain('CREATE OR REPLACE');
    expect(pricingComponentsMigration).not.toContain('SECURITY DEFINER');
    expect(pricingComponentsMigration).not.toContain('CREATE TABLE');
    expect(pricingComponentsMigration).toContain('"PricingProfileEvent_00_component_evidence" BEFORE INSERT');
    const guard = pricingComponentsMigration.match(/CREATE FUNCTION "guard_marketplace_pricing_component_evidence"[\s\S]*?\$\$;/)![0];
    expect(guard).toContain('IF NEW."action" <> \'ACTIVATE\' THEN RETURN NEW');
    expect(guard.indexOf('pg_advisory_xact_lock(741010, 1)')).toBeLessThan(guard.indexOf('FOR KEY SHARE'));
    expect(guard).toContain('"marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE)');
    expect(guard).toContain('version."configurationDigest" IS DISTINCT FROM "marketplace_pricing_json_digest"(version."configuration")');
    expect(guard).toContain('"marketplace_pricing_dependency_vector"(version."configuration", formats)');
    expect(guard).toContain('NEW."activationEvidence"->\'pricingDependencies\' IS DISTINCT FROM expected');
    for (const match of pricingComponentsMigration.matchAll(/CREATE (?:FUNCTION|TRIGGER) "([^"]+)"/g)) {
      expect(Buffer.byteLength(match[1]), match[1]).toBeLessThanOrEqual(63);
    }
  });
  it('retains deterministic bounded pricing serialization and server-owned format applicability', () => {
    expect(pricingComponentsMigration).toContain('ORDER BY k COLLATE "C"');
    expect(pricingComponentsMigration).toContain('ORDER BY ordinal');
    expect(pricingComponentsMigration).toContain('depth > 16');
    expect(pricingComponentsMigration).toContain('jsonb_array_length(value) > 1000');
    expect(pricingComponentsMigration).toContain('abs(value::text::numeric) > 9007199254740991');
    expect(pricingComponentsMigration).toContain('octet_length(result) > 262144');
    expect(pricingComponentsMigration).toContain('sha256(convert_to("marketplace_pricing_canonical_json"(value), \'UTF8\'))');
    expect(pricingComponentsMigration).toContain(`'maximumBasketLines', ${MAX_BASKET_LINES}`);
    expect(pricingComponentsMigration).toContain('ORDER BY entry->>\'rootId\' COLLATE "C"');
    expect(pricingComponentsMigration).toContain('FILTER (WHERE entry ? \'digital\')');
    expect(pricingComponentsMigration).toContain('FILTER (WHERE entry ? \'physical\')');
    expect(pricingComponentsMigration).toContain('formats IS DISTINCT FROM normalized');
    expect(pricingComponentsMigration).toContain('array_agg(DISTINCT f COLLATE "C" ORDER BY f COLLATE "C")');
    const vector = pricingComponentsMigration.match(/CREATE FUNCTION "marketplace_pricing_dependency_vector"[\s\S]*?\$\$;/)![0];
    const componentKinds = ['DIGITAL_ECONOMICS', 'PHYSICAL_ECONOMICS', 'SHARED_ECONOMICS', 'SHIPPING'];
    for (const [format, scope] of [['DIGITAL', 'DIGITAL_SALES'], ['PHYSICAL', 'PHYSICAL_SALES']] as const) {
      const list = vector.match(new RegExp(`WHEN ARRAY\\['${format}'\\] THEN ARRAY\\[([^\\]]+)\\]`))![1];
      const names = [...list.matchAll(/'([A-Z_]+)'/g)].map(match => match[1]);
      expect(names).toEqual(requiredPolicies(scope).filter(kind => componentKinds.includes(kind)).sort());
    }
  });
  it('adds empty scoped pricing state without installing authority or replacing quote/order seals', () => {
    expect(pricingScopesMigration.trim().startsWith('BEGIN;')).toBe(true);
    expect(pricingScopesMigration.trim().endsWith('COMMIT;')).toBe(true);
    expect(pricingScopesMigration).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"(?:MarketplaceControl|Order|OrderItem|CheckoutQuote|PricingProfile|PricingProfileEvent|ReadinessLaunchApproval)"/);
    expect(pricingScopesMigration).not.toContain('CREATE OR REPLACE');
    expect(pricingScopesMigration).not.toContain('SECURITY DEFINER');
    expect(pricingScopesMigration).not.toContain('ON DELETE CASCADE');
    expect(pricingScopesMigration).not.toContain('PRIVATE KEY');
    for (const name of ['PricingScopeEvent', 'PricingScopeState', 'PricingScopeFence']) {
      expect(schema).toContain(`model ${name} {`);
      expect(pricingScopesMigration).toContain(`CREATE TABLE "${name}"`);
    }
    expect(pricingScopesMigration).toContain('UNIQUE ("profileId", "format", "generation")');
    expect(pricingScopesMigration).toContain('FOREIGN KEY ("eventId", "profileId", "format") REFERENCES "PricingScopeEvent"("id", "profileId", "format")');
    expect(pricingScopesMigration).toContain('UNIQUE ("eventId", "profileId", "format")');
    expect(schema).toContain('@@unique([eventId, profileId, format])');
    for (const match of pricingScopesMigration.matchAll(/CREATE (?:CONSTRAINT )?(?:FUNCTION|TRIGGER|TABLE|INDEX) "([^"]+)"/g)) {
      expect(Buffer.byteLength(match[1]), match[1]).toBeLessThanOrEqual(63);
    }
  });
  it('checks scope event predecessor, actor and recomputed evidence under the configuration fence', () => {
    const guard = pricingScopesMigration.match(/CREATE FUNCTION "pricing_scope_event_guard"[\s\S]*?\$\$;/)![0];
    expect(guard.indexOf('pg_advisory_xact_lock(741010, 1)')).toBeLessThan(guard.indexOf('FROM "User"'));
    expect(guard).toContain('Current scoped pricing administrator required');
    expect(guard).toContain('version."profileId" IS DISTINCT FROM NEW."profileId"');
    expect(guard).toContain('NEW."generation" IS DISTINCT FROM coalesce(prior."generation", 0) + 1');
    expect(guard).toContain('NEW."previousEventId" IS DISTINCT FROM prior."id"');
    expect(guard).toContain('NEW."createdAt" := date_trunc(\'milliseconds\', clock_timestamp())');
    expect(guard).toContain('prior."versionId" IS DISTINCT FROM NEW."versionId"');
    expect(guard).toContain('"marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE)');
    expect(guard).toContain('"marketplace_pricing_json_digest"(version."configuration")');
    expect(guard).toContain('"marketplace_pricing_dependency_vector"(version."configuration", formats)');
    expect(guard).toContain('version."endsAt" <= clock_timestamp()');
    expect(guard).toContain('Hard limits require a recorded scoped administrator override');
    expect(pricingScopesMigration).toContain('BEFORE UPDATE OR DELETE ON "PricingScopeEvent"');
    expect(pricingScopesMigration).toContain('EXECUTE FUNCTION "marketplace_append_only"()');
  });
  it('derives scope state with update-first and fences without resets or direct writes', () => {
    const derive = pricingScopesMigration.match(/CREATE FUNCTION "pricing_scope_event_derive"[\s\S]*?\$\$;/)![0];
    expect(derive.indexOf('UPDATE "PricingScopeState"')).toBeLessThan(derive.indexOf('IF NOT FOUND THEN'));
    expect(derive.indexOf('IF NOT FOUND THEN')).toBeLessThan(derive.indexOf('INSERT INTO "PricingScopeState"'));
    expect(derive).toContain('ON CONFLICT ("format") DO UPDATE SET "revision" = "PricingScopeFence"."revision" + 1');
    const guard = pricingScopesMigration.match(/CREATE FUNCTION "pricing_scope_derived_guard"[\s\S]*?\$\$;/)![0];
    expect(guard).toContain("pg_trigger_depth() < 2 OR TG_OP = 'DELETE'");
    expect(guard).toContain('NEW."revision" <> 1');
    expect(guard).toContain('NEW."revision" IS DISTINCT FROM OLD."revision" + 1');
    expect(guard).toContain('event."generation" <> 1');
    expect(guard).toContain('event."previousEventId" IS DISTINCT FROM OLD."eventId"');
    for (const name of ['PricingScopeState', 'PricingScopeFence']) {
      expect(pricingScopesMigration).toContain(`BEFORE INSERT OR UPDATE OR DELETE ON "${name}"`);
    }
  });
  it('constrains fallback, profile counts, codes and schedules independently by format', () => {
    const guard = pricingScopesMigration.match(/CREATE FUNCTION "pricing_scope_selection_guard"[\s\S]*?\$\$;/)![0];
    expect(guard).toContain('active_count > 1000 OR (active_count > 0 AND standard_count <> 1)');
    expect(guard).toContain('s."format" = NEW."format"');
    expect(guard).toContain('other."format" = s."format"');
    expect(guard).toContain('GROUP BY v."code" HAVING count(*) > 1');
    expect(guard).toContain('v."startsAt" < ov."endsAt" AND ov."startsAt" < v."endsAt"');
    expect(pricingScopesMigration).toContain('CREATE CONSTRAINT TRIGGER "PricingScopeEvent_selection" AFTER INSERT');
    expect(pricingScopesMigration).toContain('DEFERRABLE INITIALLY DEFERRED FOR EACH ROW');
  });
  it('switches only fresh quote and marketplace order inserts to the mandatory scoped basis', () => {
    const sql = pricingIssuanceMigration;
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql).not.toMatch(/"activeVersionId"|SECURITY DEFINER|Order_marketplace_not_yet_enabled|\b(?:INSERT INTO|UPDATE|DELETE FROM|TRUNCATE|ALTER TABLE)\s+"/);
    expect([...sql.matchAll(/DROP TRIGGER "([^"]+)"/g)].map(match => match[1])).toEqual([
      'CheckoutQuote_00_pricing_formats', 'Order_00_pricing_formats', 'CheckoutQuote_00_scoped_declaration', 'Order_00_scoped_declaration',
    ]);
    const basis = sql.match(/CREATE FUNCTION "marketplace_require_scoped_quote_basis"[\s\S]*?\$\$;/)![0];
    expect(basis).toContain("snapshot->'version' IS DISTINCT FROM '2'::jsonb");
    expect(basis).toContain("jsonb_typeof(snapshot->'license') IS DISTINCT FROM 'object'");
    expect(basis).toContain(`PERFORM "marketplace_require_current_scoped_declaration"(version_id, input, snapshot->'pricingDeclaration', evaluated_at);`);
    const quote = sql.match(/CREATE OR REPLACE FUNCTION "check_marketplace_checkout_quote"[\s\S]*?\$\$;/)![0];
    const order = sql.match(/CREATE OR REPLACE FUNCTION "guard_marketplace_order_header"[\s\S]*?\$\$;/)![0];
    for (const body of [quote, order]) {
      expect(body.indexOf('pg_advisory_xact_lock(741010, 1)')).toBeLessThan(body.indexOf('pg_advisory_xact_lock(741001, 1)'));
      expect(body.indexOf('pg_advisory_xact_lock(741001, 1)')).toBeLessThan(body.indexOf('PERFORM "marketplace_require_scoped_quote_basis"'));
    }
    expect(order.indexOf('RETURN OLD;')).toBeLessThan(order.indexOf('PERFORM "marketplace_require_scoped_quote_basis"'));
    expect(order.indexOf('IF NEW."origin" <> \'MARKETPLACE\' THEN RETURN NEW;')).toBeLessThan(order.indexOf('PERFORM "marketplace_require_scoped_quote_basis"'));
    expect(order).toContain('quote."snapshot" IS DISTINCT FROM NEW."quoteSnapshot"');
  });
  it('preserves the existing product, artifact, buyer, control, address and arithmetic seals', () => {
    const oldQuote = readFileSync('prisma/migrations/20261129120000_marketplace_checkout_quotes/migration.sql', 'utf8');
    const oldOrder = readFileSync('prisma/migrations/20261130120000_marketplace_sealed_order_items/migration.sql', 'utf8');
    const tail = (sql: string, anchor: string) => {
      expect(sql).toContain(anchor);
      return sql.slice(sql.indexOf(anchor)).split('$$;')[0].replaceAll('\r\n', '\n');
    };
    const quoteChecks = tail(oldQuote, '  IF NEW."controlRevision"').replace(
      `  IF NEW."snapshot"->>'version' IS DISTINCT FROM '1' OR NEW."input"`, `  IF NEW."input"`);
    expect(tail(pricingIssuanceMigration, '  IF NEW."controlRevision"')).toBe(quoteChecks);
    const orderChecks = tail(oldOrder, 'quote."buyerId" <>').replace(
      '    OR NOT EXISTS (SELECT 1 FROM "PricingProfile" WHERE "activeVersionId" = quote."profileVersionId")\n', '');
    expect(tail(pricingIssuanceMigration, 'quote."buyerId" <>')).toBe(orderChecks);
    expect(pricingIssuanceMigration).not.toMatch(/Order_marketplace_seal|OrderItem_quote_match|CheckoutQuote_append_only/);
  });
  it('adds insert-only declaration backstops without weakening existing seals or installing authority', () => {
    const sql = pricingDeclarationsMigration;
    expect(sql.trim().startsWith('BEGIN;')).toBe(true);
    expect(sql.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|ALTER|DROP|TRUNCATE)\s+(?:TABLE\s+)?(?:INTO\s+)?"|CREATE OR REPLACE|SECURITY DEFINER|CREATE TABLE/);
    const triggers = [...sql.matchAll(/CREATE TRIGGER "([^"]+)" BEFORE INSERT ON "([^"]+)"/g)];
    expect(triggers.map(match => match.slice(1))).toEqual([
      ['CheckoutQuote_00_scoped_declaration', 'CheckoutQuote'], ['Order_00_scoped_declaration', 'Order'],
    ]);
    expect(sql.match(/"snapshot" \? 'pricingDeclaration'/g)).toHaveLength(2);
    expect(sql).toContain('WHERE "id" = NEW."checkoutQuoteId"');
    expect(sql).toContain('quote."snapshot"->\'pricingDeclaration\'');
    expect(sql).toContain('IF NEW."origin" <> \'MARKETPLACE\' THEN RETURN NEW');
    for (const [, name] of sql.matchAll(/CREATE (?:FUNCTION|TRIGGER) "([^"]+)"/g)) {
      expect(Buffer.byteLength(name), name).toBeLessThanOrEqual(63);
    }
  });
  it('binds declared formats, complete dependencies and exact retained event provenance in SQL', () => {
    const history = pricingDeclarationsMigration.match(/CREATE FUNCTION "marketplace_validate_scoped_pricing_declaration"[\s\S]*?\$\$;/)![0];
    expect(history).toContain('titchybooks:scoped-pricing-declaration:v1');
    expect(history).toContain(`jsonb_array_length(input#>'{basket,lines}') NOT BETWEEN 1 AND ${MAX_BASKET_LINES}`);
    expect(history).toContain('array_agg(DISTINCT (line->>\'format\') COLLATE "C" ORDER BY (line->>\'format\') COLLATE "C")');
    expect(history).toContain('declaration->\'formats\' IS DISTINCT FROM to_jsonb(formats)');
    expect(history).toContain('descriptor->\'format\' IS DISTINCT FROM to_jsonb(formats[ordinal])');
    expect(history).toContain('descriptor->\'generation\' IS DISTINCT FROM to_jsonb(event."generation")');
    expect(history).toContain('NOT isfinite(event."createdAt") OR event."createdAt" > quoted_at');
    expect(history).toContain('version."configurationDigest" IS DISTINCT FROM "marketplace_pricing_json_digest"');
    expect(history).toContain('"marketplace_pricing_dependency_vector"(version."configuration", formats)');
    expect(history).toContain('"marketplace_pricing_dependency_vector"(version."configuration", reviewed)');
    expect(history).toContain('cardinality(formats) = 2 AND reviewed IS DISTINCT FROM formats');
    expect(history).not.toMatch(/FROM "(?:PricingScopeState|PricingScopeFence|User)"|FOR SHARE/);
  });
  it('rechecks declared selection under per-format fences and samples time after lock waits', () => {
    const current = pricingDeclarationsMigration.match(/CREATE FUNCTION "marketplace_require_current_scoped_declaration"[\s\S]*?\$\$;/)![0];
    const fence = current.indexOf('FROM "PricingScopeFence"'), state = current.indexOf('FROM "PricingScopeState"');
    expect(current.indexOf('pg_advisory_xact_lock(741010, 1)')).toBeLessThan(fence);
    expect(current.indexOf('FOR SHARE;', fence)).toBeLessThan(state);
    expect(current).toContain('fence_count <> cardinality(formats)');
    expect(current.indexOf('FOR SHARE OF s', state)).toBeLessThan(current.indexOf('checked_at := clock_timestamp()'));
    expect(current).toContain('s."eventId" = descriptor->>\'eventId\'');
    expect(current).toContain('to_jsonb(e."generation") = descriptor->\'generation\'');
    expect(current).toContain('selected_id IS DISTINCT FROM version_id');
    expect(current).not.toMatch(/EXCEPTION\s+WHEN/);
    // The dual-timepoint recheck lands in a forward migration: the declaration
    // migration is already applied, so editing it in place would diverge prod.
    const dual = scopedDualTimepointMigration.match(/CREATE OR REPLACE FUNCTION "marketplace_require_current_scoped_declaration"[\s\S]*?\$\$;/)![0];
    expect(dual).toContain('FOR selection_at IN SELECT unnest(ARRAY[quoted_at, checked_at]) LOOP');
    expect(dual).toContain('selection_at < v."endsAt"');
    expect(dual).toContain('selected_id IS DISTINCT FROM version_id');
    expect(dual).not.toMatch(/EXCEPTION\s+WHEN/);
  });
  it('keeps SQL and application-owned scoped dependencies and enum kinds identical', () => {
    const block = migration.match(/CREATE FUNCTION "readiness_required_policy_kinds"[\s\S]*?\$\$;/)![0];
    for (const scope of readinessScopeSchema.options) {
      const line = block.match(new RegExp(`WHEN '${scope}' THEN ARRAY\\[([\\s\\S]*?)\\]`))![1];
      const names = [...line.matchAll(/'([A-Z_]+)'/g)].map(match => match[1]);
      expect(names.sort()).toEqual([...requiredPolicies(scope)].sort());
    }
    const kindBlock = schema.match(/enum ReadinessPolicyKind \{([\s\S]*?)\}/)![1];
    expect(kindBlock.trim().split(/\s+/).sort()).toEqual([...readinessPolicyKindSchema.options].sort());
    const sqlKinds = migration.match(/CREATE TYPE "ReadinessPolicyKind" AS ENUM \(([\s\S]*?)\);/)![1];
    expect([...sqlKinds.matchAll(/'([A-Z_]+)'/g)].map(match => match[1]).sort()).toEqual([...readinessPolicyKindSchema.options].sort());
  });
  it('uses a non-keyword actor variable and actual ingestion time in readiness guards', () => {
    // Both fixes land in a forward migration: the foundation migration is
    // already applied, so editing it in place would diverge production.
    const guard = readinessClockMigration.match(/CREATE OR REPLACE FUNCTION "readiness_human_record_guard"[\s\S]*?\$\$;/)![0];
    expect(guard).toContain('actor_role "UserRole"');
    expect(guard).toContain('INTO actor_role');
    expect(guard).toContain("IF actor_role IS DISTINCT FROM 'ADMIN'::\"UserRole\"");
    expect(guard).not.toContain('current_role');
    expect(readinessClockMigration).toContain('ALTER COLUMN "ingestedAt" SET DEFAULT clock_timestamp()');
    expect(migration).toContain('"ingestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP');
    expect(schema).toMatch(/ingestedAt\s+DateTime\s+@default\(dbgenerated\("clock_timestamp\(\)"\)\)/);
  });
  it('contains indexed typed FKs, challenge single-use uniqueness and deferred manifest completeness', () => {
    expect(migration).toContain('FOREIGN KEY ("policyId", "kind", "contentDigest")');
    expect(migration).toContain('FOREIGN KEY ("commercialApprovalId", "manifestId")');
    expect(migration).toContain('FOREIGN KEY ("receiptId", "manifestId", "generation")');
    expect(migration).toContain('CREATE UNIQUE INDEX "ReadinessTechnicalReceipt_challengeId_key"');
    expect(migration).toContain('CREATE UNIQUE INDEX "ReadinessRevocation_launchApprovalId_key"');
    expect(migration).toContain('DEFERRABLE INITIALLY DEFERRED');
    expect(migration).toContain('Readiness receipt binding mismatch');
    expect(migration).not.toContain('ON DELETE CASCADE');
    for (const name of [...migration.matchAll(/CREATE (?:UNIQUE )?INDEX "([^"]+)"/g)].map(match => match[1])) {
      expect(Buffer.byteLength(name), name).toBeLessThanOrEqual(63);
    }
  });
});
