/**
 * Operator CLI for the roots-only administrator appointment ceremony.
 *
 * This is the only operator entry point for roots-only appointment authority.
 * It uses the production-supported bootstrap protocol in src/lib/auth/bootstrap.ts
 * and never re-implements its validation, digest or signature rules.
 *
 * Discipline, mirroring scripts/auth-bootstrap.mts:
 *   - It never loads a workspace `.env`.
 *   - It never accepts a connection string or password as an argument. The
 *     connection comes only from the operator-only variable
 *     AUTH_ROOTS_CEREMONY_DATABASE_URL, which never falls back to the
 *     application DATABASE_URL or DIRECT_URL.
 *   - It has no force, skip, assume-correct or bypass flag. Every refusal is
 *     explicit and terminal.
 *   - It never generates, imports or prints private signing material.
 *   - It never prints the connection string. Before any write it prints the
 *     resolved database identity and refuses unless --confirm-database matches.
 *
 * It does not modify, weaken or work around the LEGACY_BOOTSTRAP_DISABLED
 * guards. Those guards live in src/lib/auth/bootstrap.ts and are evaluated by
 * the protocol itself, so a build that carries them refuses here exactly as it
 * would anywhere else. In particular this script never coerces the environment
 * to LOCAL and never clears a pinned configuration variable to get past them.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';

import {
  resolveAuthEnvironment,
  resolveWebAuthnConfig,
  type AuthEnvironmentName,
} from '../src/lib/auth/environment';
import {
  activateBootstrapManifest,
  assertBootstrapContent,
  bootstrapApprovalDigest,
  bootstrapApprovalPayload,
  bootstrapManifestDigest,
  configuredBootstrapRoots,
  proposeBootstrapManifest,
  type BootstrapApprovalSignature,
  type BootstrapManifestContent,
} from '../src/lib/auth/bootstrap';
import {
  revokeAllPrincipalGrants,
  revokePrincipalCapabilities,
  type GrantRevocationReason,
} from '../src/lib/auth/grant-revocation';
import { AUTH_CAPABILITIES, type AuthCapability } from '../src/lib/auth/capabilities';

const DATABASE_URL_VARIABLE = 'AUTH_ROOTS_CEREMONY_DATABASE_URL';

class Refusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Refusal';
  }
}

function fail(message: string): never {
  throw new Refusal(message);
}

/** Operator arguments as `--name value` or `--flag`. No positional arguments. */
function parseArgs(argv: readonly string[]): Map<string, string> {
  const parsed = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) fail(`Unexpected argument "${token}". Use --name value or --flag.`);
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      parsed.set(name, '');
      continue;
    }
    parsed.set(name, next);
    index += 1;
  }
  return parsed;
}

function required(args: Map<string, string>, name: string): string {
  const value = args.get(name);
  if (value === undefined || value.trim().length === 0) fail(`--${name} is required.`);
  return value.trim();
}

function readJson(path: string): Record<string, unknown> {
  let raw: string;
  try {
    raw = readFileSync(resolve(path), 'utf8');
  } catch {
    return fail(`Cannot read ${path}.`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return fail(`${path} is not valid JSON.`);
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return fail(`${path} must contain a JSON object.`);
  }
  return value as Record<string, unknown>;
}

/**
 * The two guard variables the protocol itself refuses on. This script refuses
 * first so the operator gets an explicit reason, and never clears them.
 */
function assertNoPinnedConfiguration(): void {
  if (process.env.AUTH_BOOTSTRAP_PIN_JSON || process.env.AUTH_BOOTSTRAP_PIN_SHA256) {
    fail(
      'A pinned bootstrap configuration is present. The roots-only ceremony must not run against a ' +
        'pinned deployment. This script will not clear those variables.',
    );
  }
}

function declaredEnvironment(): NonNullable<ReturnType<typeof resolveAuthEnvironment>> {
  const environment = resolveAuthEnvironment();
  if (!environment) fail('AUTH_ENVIRONMENT is unset or unknown. Every privileged ceremony requires an explicit environment.');
  return environment;
}

interface RootHolder {
  keyId: string;
  humanId: string;
  accounts: string[];
}

interface Proposal {
  content: Omit<BootstrapManifestContent, 'revision'> & { revision?: number };
  rootHolders: RootHolder[];
}

function readProposal(path: string): Proposal {
  const file = readJson(path);
  const content = file.content;
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    fail(`${path} must contain a "content" object.`);
  }
  const holders = file.rootHolders;
  if (!Array.isArray(holders) || holders.length < 2) {
    fail(`${path} must declare at least two "rootHolders".`);
  }
  const rootHolders: RootHolder[] = holders.map((entry, index) => {
    const holder = entry as Record<string, unknown>;
    const keyId = holder.keyId;
    const humanId = holder.humanId;
    const accounts = holder.accounts;
    if (typeof keyId !== 'string' || keyId.length === 0) fail(`rootHolders[${index}].keyId is required.`);
    if (typeof humanId !== 'string' || humanId.trim().length === 0) {
      fail(`rootHolders[${index}].humanId is required, so root-holder identity can be checked against the appointee.`);
    }
    if (accounts !== undefined && (!Array.isArray(accounts) || accounts.some((value) => typeof value !== 'string'))) {
      fail(`rootHolders[${index}].accounts must be an array of account ids.`);
    }
    return { keyId, humanId: humanId.trim(), accounts: (accounts as string[] | undefined) ?? [] };
  });
  return { content: content as Proposal['content'], rootHolders };
}

/**
 * The owner requirement: the appointed administrator must not be one of the two
 * root holders.
 *
 * This is a checked precondition, not a substitute for out-of-band identity
 * verification. It can only compare what the operator declared, so it refuses a
 * proposal whose declared root-holder identities and account lists overlap the
 * appointed principal. Independent verification of the humans themselves is a
 * runbook step and remains a human control.
 */
function assertAppointeeIsNotARootHolder(proposal: Proposal, environment: AuthEnvironmentName): void {
  const configured = new Set(configuredBootstrapRoots(environment).map((root) => root.keyId));
  if (configured.size < 2) {
    fail(`At least two roots must be configured for ${environment} via AUTH_BOOTSTRAP_ROOTS_${environment}.`);
  }

  const keyIds = new Set<string>();
  for (const holder of proposal.rootHolders) {
    if (!configured.has(holder.keyId)) fail(`Declared root holder "${holder.keyId}" is not a configured root for ${environment}.`);
    if (keyIds.has(holder.keyId)) fail(`Declared root holder "${holder.keyId}" appears twice.`);
    keyIds.add(holder.keyId);
  }

  const holderAccounts = new Set(proposal.rootHolders.flatMap((holder) => holder.accounts));
  const holderHumans = new Set(proposal.rootHolders.map((holder) => holder.humanId.toLowerCase()));

  for (const principal of proposal.content.principals ?? []) {
    for (const account of principal.accounts ?? []) {
      if (holderAccounts.has(account)) {
        fail(`Account ${account} is declared both as a root holder and as an appointed principal.`);
      }
    }
    if (holderHumans.has(String(principal.displayName ?? '').trim().toLowerCase())) {
      fail(`Principal "${principal.displayName}" is declared as a root holder. The administrator must not be a root holder.`);
    }
  }
}

function readApprovals(path: string): [BootstrapApprovalSignature, BootstrapApprovalSignature] {
  const file = readJson(path);
  const approvals = file.approvals;
  if (!Array.isArray(approvals) || approvals.length !== 2) {
    fail(`${path} must contain exactly two approvals.`);
  }
  const parsed = approvals.map((entry, index) => {
    const approval = entry as Record<string, unknown>;
    if (typeof approval.keyId !== 'string' || approval.keyId.length === 0) fail(`approvals[${index}].keyId is required.`);
    if (typeof approval.signature !== 'string' || approval.signature.length === 0) {
      fail(`approvals[${index}].signature is required.`);
    }
    return { keyId: approval.keyId, signature: approval.signature };
  });
  if (parsed[0].keyId === parsed[1].keyId) fail('Two distinct approval roots are required.');
  return [parsed[0], parsed[1]];
}

/**
 * Confirms the local database identity before any write.
 *
 * The connection string is never printed. The operator must pass
 * --confirm-database with the database this invocation is allowed to write to;
 * a mismatch is refused rather than warned about.
 */
async function confirmDatabaseIdentity(client: PrismaClient, expected: string): Promise<void> {
  const rows = await client.$queryRawUnsafe<Array<{ database: string; username: string; host: string | null; port: number | null }>>(
    'SELECT current_database() AS "database", current_user AS "username", inet_server_addr()::text AS "host", inet_server_port() AS "port"',
  );
  const identity = rows[0];
  if (!identity) fail('The database identity could not be read.');
  console.log(
    `Database identity: database=${identity.database} user=${identity.username} host=${identity.host ?? 'local-socket'} port=${identity.port ?? 'n/a'}`,
  );
  if (identity.database !== expected) {
    fail(`Connected database is "${identity.database}" but --confirm-database specified "${expected}". Refusing to write.`);
  }
}

async function withDatabase<T>(args: Map<string, string>, run: (client: PrismaClient) => Promise<T>): Promise<T> {
  const url = process.env[DATABASE_URL_VARIABLE];
  if (!url) {
    fail(`${DATABASE_URL_VARIABLE} is required. It never falls back to DATABASE_URL or DIRECT_URL.`);
  }
  const expected = required(args, 'confirm-database');
  const client = new PrismaClient({ datasources: { db: { url } } });
  try {
    await confirmDatabaseIdentity(client, expected);
    return await run(client);
  } finally {
    await client.$disconnect();
  }
}

async function plan(args: Map<string, string>): Promise<void> {
  assertNoPinnedConfiguration();
  const environment = declaredEnvironment();
  const proposal = readProposal(required(args, 'proposal'));
  if (proposal.content.environment !== environment) {
    fail(`Proposal environment "${proposal.content.environment}" does not match AUTH_ENVIRONMENT "${environment}".`);
  }
  const revisionRaw = required(args, 'revision');
  if (!/^\d+$/.test(revisionRaw)) fail('--revision must be a non-negative integer.');
  const revision = Number(revisionRaw);

  assertAppointeeIsNotARootHolder(proposal, environment);

  const config = resolveWebAuthnConfig(environment);
  if (!config) fail(`No WebAuthn configuration is declared for ${environment}.`);
  const content: BootstrapManifestContent = {
    environment: proposal.content.environment,
    revision,
    rpId: proposal.content.rpId,
    origins: [...proposal.content.origins],
    principals: proposal.content.principals,
  };
  // Server-owned validation. A proposal that would be refused at propose time
  // is refused here, before anyone signs anything.
  assertBootstrapContent(content, config);

  const manifestDigest = bootstrapManifestDigest(content);
  const approvalDigest = bootstrapApprovalDigest({ environment: content.environment, revision, manifestDigest });

  console.log('Roots-only appointment plan (read-only, no database connection)');
  console.log(`environment=${content.environment} revision=${revision}`);
  console.log(`manifestDigest=${manifestDigest}`);
  console.log(`approvalDigest=${approvalDigest}`);
  console.log('');
  console.log('Each root holder signs these exact bytes (UTF-8), offline:');
  for (const holder of proposal.rootHolders) {
    const payload = bootstrapApprovalPayload(approvalDigest, holder.keyId);
    console.log(`  keyId=${holder.keyId}`);
    console.log(`    payload=${JSON.stringify(payload.toString('utf8'))}`);
    console.log(`    payloadBytes=${payload.length}`);
  }
  console.log('');
  console.log('Record the signature as base64url in the approvals file.');
}

async function propose(args: Map<string, string>): Promise<void> {
  assertNoPinnedConfiguration();
  const environment = declaredEnvironment();
  const proposal = readProposal(required(args, 'proposal'));
  if (proposal.content.environment !== environment) {
    fail(`Proposal environment "${proposal.content.environment}" does not match AUTH_ENVIRONMENT "${environment}".`);
  }
  const approvals = readApprovals(required(args, 'approvals'));
  const correlationId = required(args, 'correlation-id');
  assertAppointeeIsNotARootHolder(proposal, environment);

  await withDatabase(args, async client => {
    const created = await client.$transaction(tx =>
      proposeBootstrapManifest(tx, { content: proposal.content, approvals, correlationId }),
    );
    console.log(`Proposed manifest ${created.manifestId} revision=${created.revision}`);
    console.log(`manifestDigest=${created.manifestDigest}`);
    console.log(`approvalDigest=${created.approvalDigest}`);
    console.log('The manifest is recorded but not activated. Authority is granted only by `activate`.');
  });
}

async function activate(args: Map<string, string>): Promise<void> {
  assertNoPinnedConfiguration();
  declaredEnvironment();
  const manifestId = required(args, 'manifest-id');
  const correlationId = required(args, 'correlation-id');

  await withDatabase(args, async client => {
    const result = await client.$transaction(tx => activateBootstrapManifest(tx, { manifestId, correlationId }));
    console.log(`Activated manifest ${result.manifestId}.`);
  });
}

async function revoke(args: Map<string, string>): Promise<void> {
  assertNoPinnedConfiguration();
  const environment = declaredEnvironment();
  const principalId = required(args, 'principal');
  const reason = required(args, 'reason') as GrantRevocationReason;
  const detail = required(args, 'detail');
  const correlationId = required(args, 'correlation-id');
  const all = args.has('all');
  const capabilitiesRaw = args.get('capabilities');

  if (all === (capabilitiesRaw !== undefined)) {
    fail('Specify exactly one of --capabilities a,b or --all.');
  }

  let capabilities: AuthCapability[] = [];
  if (!all) {
    capabilities = (capabilitiesRaw ?? '')
      .split(',')
      .map((value) => value.trim())
      .filter((value) => value.length > 0) as AuthCapability[];
    if (capabilities.length === 0) fail('--capabilities must name at least one capability.');
    for (const capability of capabilities) {
      if (!(AUTH_CAPABILITIES as readonly string[]).includes(capability)) fail(`Unknown capability "${capability}".`);
    }
  }

  await withDatabase(args, async client => {
    const revoked = await client.$transaction(tx =>
      all
        ? revokeAllPrincipalGrants(tx, { environment, principalId, reason, detail, correlationId })
        : revokePrincipalCapabilities(tx, { environment, principalId, capabilities, reason, detail, correlationId }),
    );
    console.log(`Revoked ${revoked.length} grant(s) for principal ${principalId}:`);
    for (const entry of revoked) console.log(`  ${entry.capability} (${entry.grantId})`);
  });
}

const USAGE = `Usage: tsx scripts/auth-roots-ceremony.mts <command> [options]

  plan     --proposal <file> --revision <n>
  propose  --proposal <file> --approvals <file> --correlation-id <id> --confirm-database <name>
  activate --manifest-id <id> --correlation-id <id> --confirm-database <name>
  revoke   --principal <id> (--capabilities a,b | --all) --reason <r> --detail <d> --correlation-id <id> --confirm-database <name>

Write commands connect only through ${DATABASE_URL_VARIABLE}.`;

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) fail(USAGE);
  const args = parseArgs(rest);
  switch (command) {
    case 'plan':
      return plan(args);
    case 'propose':
      return propose(args);
    case 'activate':
      return activate(args);
    case 'revoke':
      return revoke(args);
    case 'help':
      console.log(USAGE);
      return;
    default:
      return fail(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

main().catch((error: unknown) => {
  if (error instanceof Refusal) {
    console.error(`Refused: ${error.message}`);
    process.exit(2);
  }
  // Protocol errors (BootstrapError, GrantRevocationError) carry their own code
  // and status; surface them verbatim so an operator sees the real refusal.
  const code = (error as { code?: unknown })?.code;
  const status = (error as { status?: unknown })?.status;
  console.error(`Failed: ${(error as Error)?.message ?? String(error)}`);
  if (code !== undefined || status !== undefined) console.error(`code=${String(code)} status=${String(status)}`);
  process.exit(1);
});
