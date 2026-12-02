import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import Stripe from 'stripe';
import { z } from 'zod';
import { buildMarketplaceCheckoutRequest } from '../src/lib/stripe';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const SCOPE = 'STRIPE_TEST_CHECKOUT_CONTRACT_V1';
const AMOUNT = 1039;
const RECOVERY_WINDOW_MS = 23 * 60 * 60 * 1000;
const CHECKS = ['expected test account', 'no enabled v1 test webhook endpoints', 'no enabled v2 test event destinations',
  'fixed GBP contract', 'same-key same-body same-session replay', 'canonical unpaid retrieval', 'canonical expired unpaid session'] as const;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const externalGates = ['completed test payment and SCA', 'signed webhook delivery and application settlement',
  'refund/dispute acceptance', 'isolated staging end-to-end journey', 'storage/PITR and physical proof', 'launch approval'];

class HarnessError extends Error {
  constructor(readonly code: string) { super(code); }
}
function requireCheck(ok: unknown, code: string): asserts ok { if (!ok) throw new HarnessError(code); }

export function parseArguments(args: string[]) {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return { execute: false as const };
  requireCheck(args.length === 4 && args[0] === '--execute' && args[1] === '--confirm-isolated-test-writes' && args[2] === '--run-id', 'EXPLICIT_TEST_WRITE_CONSENT_REQUIRED');
  const runId = z.uuid().parse(args[3]);
  return { execute: true as const, runId };
}

export function parseRecoveryArguments(args: string[]) {
  requireCheck(args.length === 4 && args[0] === '--recover' && args[1] === '--confirm-read-only-recovery' &&
    args[2] === '--run-id', 'EXPLICIT_TEST_RECOVERY_REQUIRED');
  return { execute: true as const, runId: z.uuid().parse(args[3]), recovery: true as const };
}

export function acceptanceConfiguration(env: Record<string, string | undefined>) {
  const key = env.STRIPE_ACCEPTANCE_SECRET_KEY ?? '';
  requireCheck(/^sk_test_[A-Za-z0-9]{16,}$/.test(key), 'DEDICATED_TEST_KEY_REQUIRED');
  const accountId = env.STRIPE_ACCEPTANCE_ACCOUNT_ID ?? '';
  requireCheck(/^acct_[A-Za-z0-9]{8,}$/.test(accountId), 'EXPECTED_TEST_ACCOUNT_REQUIRED');
  const approval = env.STRIPE_ACCEPTANCE_APPROVAL_REFERENCE ?? '';
  requireCheck(approval.length >= 10 && approval.length <= 500 && approval === approval.trim(), 'ISOLATED_SANDBOX_APPROVAL_REQUIRED');
  return { key, accountId, approvalDigest: digest(approval) };
}

export function acceptanceRequest(runId: string) {
  z.uuid().parse(runId);
  const orderId = `stripe-acceptance-${runId}`;
  const idempotencyKey = `stripe-acceptance:v1:${runId}`;
  const request = buildMarketplaceCheckoutRequest({ orderId, attemptId: runId, amountMinor: AMOUNT, idempotencyKey });
  // Never inherit a developer/production redirect, email, order, or database.
  request.success_url = `http://127.0.0.1:3100/dashboard/orders/${orderId}?checkout=success`;
  request.cancel_url = `http://127.0.0.1:3100/dashboard/orders/${orderId}?checkout=canceled`;
  delete request.customer_email;
  return { request, body: JSON.stringify(request), idempotencyKey, orderId };
}

const journalSchema = z.object({
  scope: z.literal(SCOPE), runId: z.uuid(), accountId: z.string().regex(/^acct_[A-Za-z0-9]{8,}$/), approvalDigest: z.string().regex(/^[a-f0-9]{64}$/),
  startedAt: z.string().datetime(), requestBody: z.string(), requestSha256: z.string().regex(/^[a-f0-9]{64}$/),
  idempotencyKey: z.string(), provenance: z.enum(['SYNTHETIC', 'AUTHENTICATED_PROVIDER']),
  sessionId: z.string().regex(/^cs_test_[A-Za-z0-9]+$/).nullable(),
  status: z.enum(['PREPARED', 'UNCONFIRMED', 'PASSED']), checks: z.array(z.enum(CHECKS)), errorCode: z.string().nullable(),
}).strict();
export type Journal = z.infer<typeof journalSchema>;
export interface JournalStore { load(): Promise<unknown | null>; save(journal: Journal): Promise<void> }
export interface TestProvider {
  account(): Promise<{ id: string }>;
  webhooks(): Promise<{ has_more: boolean; data: { status: string; livemode: boolean }[] }>;
  eventDestinations(): Promise<{ next_page_url: string | null; data: { status: string; livemode: boolean }[] }>;
  create(request: Stripe.Checkout.SessionCreateParams, key: string): Promise<Stripe.Checkout.Session>;
  retrieve(id: string): Promise<Stripe.Checkout.Session>;
  expire(id: string, key: string): Promise<Stripe.Checkout.Session>;
}

function validateSession(session: Stripe.Checkout.Session, runId: string, expectedId?: string) {
  const { request, orderId } = acceptanceRequest(runId);
  const details = session.total_details;
  requireCheck(/^cs_test_[A-Za-z0-9]+$/.test(session.id) && (!expectedId || session.id === expectedId) && session.livemode === false &&
    session.mode === 'payment' && session.client_reference_id === orderId && session.metadata?.orderId === orderId &&
    session.metadata?.attemptId === runId && session.metadata?.origin === 'MARKETPLACE' &&
    session.currency === 'gbp' && session.amount_total === AMOUNT && session.amount_subtotal === AMOUNT &&
    session.automatic_tax?.enabled === false && session.adaptive_pricing?.enabled === false &&
    session.billing_address_collection === 'required' && session.allow_promotion_codes === false &&
    session.payment_method_types?.length === 1 && session.payment_method_types[0] === 'card' &&
    session.payment_status === 'unpaid' && ['open', 'expired'].includes(session.status ?? '') &&
    session.success_url === request.success_url && session.cancel_url === request.cancel_url &&
    (!details || details.amount_discount === 0 && details.amount_tax === 0 && (details.amount_shipping ?? 0) === 0), 'UNSAFE_OR_CHANGED_SESSION');
  if (session.status === 'open') {
    let hosted: URL;
    try { hosted = new URL(session.url ?? ''); } catch { throw new HarnessError('HOSTED_TEST_URL_REQUIRED'); }
    requireCheck(hosted.protocol === 'https:' && hosted.hostname === 'checkout.stripe.com' && !hosted.username && !hosted.password && !hosted.port, 'HOSTED_TEST_URL_REQUIRED');
  }
}

export interface AcceptanceExecution {
  provenance: 'SYNTHETIC' | 'AUTHENTICATED_PROVIDER';
  mode: 'initialize' | 'recover';
}

/** Mock ports qualify this code offline, never provider acceptance. Production callers do not import this harness. */
export async function executeAcceptance(runId: string, env: Record<string, string | undefined>, store: JournalStore,
  providerFactory: (key: string) => TestProvider, now = () => new Date(),
  execution: AcceptanceExecution = { provenance: 'SYNTHETIC', mode: 'initialize' }) {
  const config = acceptanceConfiguration(env), frozen = acceptanceRequest(runId);
  const stored = await store.load();
  requireCheck(execution.mode === 'initialize' ? stored === null : stored !== null,
    execution.mode === 'initialize' ? 'INITIALIZATION_REQUIRES_ABSENT_JOURNAL' : 'RETAINED_JOURNAL_REQUIRED_FOR_RECOVERY');
  const provenance = execution.provenance;
  let journal: Journal = stored === null ? {
    scope: SCOPE, runId, accountId: config.accountId, approvalDigest: config.approvalDigest, startedAt: now().toISOString(),
    requestBody: frozen.body, requestSha256: digest(frozen.body), idempotencyKey: frozen.idempotencyKey,
    provenance, sessionId: null, status: 'PREPARED', checks: [], errorCode: null,
  } : journalSchema.parse(stored);
  requireCheck(journal.runId === runId && journal.accountId === config.accountId && journal.approvalDigest === config.approvalDigest &&
    journal.requestBody === frozen.body && journal.requestSha256 === digest(frozen.body) && journal.idempotencyKey === frozen.idempotencyKey, 'RETAINED_RUN_IDENTITY_MISMATCH');
  requireCheck(journal.provenance === provenance, 'JOURNAL_PROVENANCE_MISMATCH');
  if (journal.status === 'PASSED') {
    requireCheck(journal.sessionId && journal.errorCode === null && new Date(journal.startedAt).getTime() <= now().getTime() &&
      JSON.stringify(journal.checks) === JSON.stringify(CHECKS), 'INCOMPLETE_RETAINED_RESULT');
    const prefix = provenance === 'SYNTHETIC' ? 'SYNTHETIC_PROVIDER_CONTRACT' : 'PROVIDER_CONTRACT';
    return { ...journal, evidence: `RETAINED_${prefix}_RESULT`, externalGates };
  }
  const withinRecoveryWindow = () => {
    const age = now().getTime() - new Date(journal.startedAt).getTime();
    requireCheck(age >= 0 && age < RECOVERY_WINDOW_MS, 'RECOVERY_WINDOW_CLOSED_MANUAL_REVIEW_REQUIRED');
  };
  withinRecoveryWindow();
  // Persist the exact request before constructing the provider on initialization.
  if (execution.mode === 'initialize') await store.save(journal);
  try {
    const provider = providerFactory(config.key);
    requireCheck((await provider.account()).id === config.accountId, 'PROVIDER_ACCOUNT_MISMATCH');
    const endpoints = await provider.webhooks();
    requireCheck(endpoints.has_more === false && Array.isArray(endpoints.data) && endpoints.data.every(endpoint => endpoint?.livemode === false && endpoint.status === 'disabled'), 'DEDICATED_SANDBOX_WITHOUT_ENABLED_WEBHOOKS_REQUIRED');
    const destinations = await provider.eventDestinations();
    requireCheck(destinations.next_page_url === null && Array.isArray(destinations.data) && destinations.data.every(destination => destination?.livemode === false && destination.status === 'disabled'), 'DEDICATED_SANDBOX_WITHOUT_ENABLED_EVENT_DESTINATIONS_REQUIRED');
    if (execution.mode === 'recover') {
      requireCheck(journal.sessionId, 'RETAINED_SESSION_REQUIRED_FOR_RECOVERY');
      const retained = await provider.retrieve(journal.sessionId);
      validateSession(retained, runId, journal.sessionId!);
      requireCheck(retained.status === 'expired', 'RECOVERY_REQUIRES_TERMINAL_UNPAID_SESSION');
      journal = { ...journal, status: 'PASSED', checks: [...CHECKS], errorCode: null };
      await store.save(journal);
      return { ...journal, evidence: `RETAINED_${provenance === 'SYNTHETIC' ? 'SYNTHETIC_PROVIDER_CONTRACT' : 'PROVIDER_CONTRACT'}_RESULT`, externalGates };
    }
    journal = { ...journal, checks: [...CHECKS.slice(0, 3)], errorCode: null };
    await store.save(journal);
    withinRecoveryWindow();
    const first = await provider.create(JSON.parse(journal.requestBody), journal.idempotencyKey);
    validateSession(first, runId, journal.sessionId ?? undefined);
    journal = { ...journal, sessionId: first.id }; await store.save(journal);
    withinRecoveryWindow();
    const replay = await provider.create(JSON.parse(journal.requestBody), journal.idempotencyKey);
    validateSession(replay, runId, first.id);
    const current = await provider.retrieve(first.id); validateSession(current, runId, first.id);
    journal = { ...journal, checks: [...journal.checks, ...CHECKS.slice(3, 6)] };
    await store.save(journal);
    if (current.status === 'open') {
      const expired = await provider.expire(first.id, `${journal.idempotencyKey}:expire`);
      validateSession(expired, runId, first.id); requireCheck(expired.status === 'expired', 'EXPIRATION_UNCONFIRMED');
    }
    const terminal = await provider.retrieve(first.id); validateSession(terminal, runId, first.id);
    requireCheck(terminal.status === 'expired', 'EXPIRATION_UNCONFIRMED');
    journal = { ...journal, status: 'PASSED', checks: [...CHECKS], errorCode: null };
    await store.save(journal);
    return { ...journal, evidence: provenance === 'SYNTHETIC' ? 'SYNTHETIC_PROVIDER_CONTRACT_ONLY' : 'PROVIDER_CONTRACT_ONLY', externalGates };
  } catch (cause) {
    // SDK error text/objects can contain credentials, customer data, or hosted URLs.
    journal = { ...journal, status: 'UNCONFIRMED', errorCode: cause instanceof HarnessError ? cause.code : 'PROVIDER_OR_JOURNAL_OPERATION_UNCONFIRMED' };
    try { await store.save(journal); } catch { /* Original durable intent remains authoritative. */ }
    throw new HarnessError(journal.errorCode!);
  }
}

function provider(key: string): TestProvider {
  const client = new Stripe(key, { typescript: true, maxNetworkRetries: 0, timeout: 10000,
    host: 'api.stripe.com', protocol: 'https', port: 443, telemetry: false });
  return { account: () => client.accounts.retrieve(null), webhooks: () => client.webhookEndpoints.list({ limit: 100 }),
    eventDestinations: () => client.v2.core.eventDestinations.list({ limit: 100 }),
    create: (request, idempotencyKey) => client.checkout.sessions.create(request, { idempotencyKey }),
    retrieve: id => client.checkout.sessions.retrieve(id),
    expire: (id, idempotencyKey) => client.checkout.sessions.expire(id, {}, { idempotencyKey }) };
}

export async function withJournal<T>(runId: string, action: (store: JournalStore) => Promise<T>) {
  z.uuid().parse(runId);
  const directory = fileURLToPath(new URL('../test-results/stripe-acceptance/', import.meta.url));
  await mkdir(directory, { recursive: true });
  const path = resolve(directory, `${runId}.json`), lockPath = `${path}.lock`;
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); } catch { throw new HarnessError('RUN_LOCKED_MANUAL_REVIEW_REQUIRED'); }
  try {
    return await action({
      async load() {
        // Only an absent file is new intent; even valid JSON null is corruption.
        try { return journalSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
        catch (cause) { if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null; throw cause; }
      },
      async save(journal) {
        const temporary = `${path}.${randomUUID()}.tmp`;
        const handle = await open(temporary, 'wx', 0o600);
        try { await handle.writeFile(`${JSON.stringify(journal, null, 2)}\n`); await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, path);
      },
    });
  } finally { await lock.close(); await unlink(lockPath); }
}

export async function runAcceptanceCli(args: string[], env: Record<string, string | undefined>) {
  const recovery = args[0] === '--recover';
  const options = recovery ? parseRecoveryArguments(args) : parseArguments(args);
  if (!options.execute) {
    const frozen = acceptanceRequest('00000000-0000-4000-8000-000000000001');
    return { scope: SCOPE, status: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0, databaseAccess: false,
      commerceActivated: false, amountPence: AMOUNT, currency: 'GBP', requestSha256: digest(frozen.body),
      requiredEnvironment: ['STRIPE_ACCEPTANCE_SECRET_KEY', 'STRIPE_ACCEPTANCE_ACCOUNT_ID', 'STRIPE_ACCEPTANCE_APPROVAL_REFERENCE'],
      futureExecution: '--execute --confirm-isolated-test-writes --run-id <UUID>',
      futureRecovery: '--recover --confirm-read-only-recovery --run-id <UUID>',
      journalDirectory: 'test-results/stripe-acceptance/<UUID>.json', recoveryWindowHours: 23,
      recovery: 'Retain the same UUID and journal after unknown outcomes. Missing/corrupt journals, stale locks, or a closed recovery window require manual review.',
      isolation: 'Approval must cover a dedicated sandbox, absent organization-level production event routing, and unchanged destination configuration during the run. Endpoint inspection cannot prove those organizational controls.',
      limitations: 'Creates test Checkout/inline product and price resources and expires the unpaid session only; resources remain. Local journals are unsigned and are not a power-loss or tamper-proof audit store. No payment, webhook, refund, app, or launch acceptance.', externalGates };
  }
  // Capture only separately configured acceptance credentials; never load .env or application credentials.
  const config = acceptanceConfiguration(env);
  const isolated = { STRIPE_ACCEPTANCE_SECRET_KEY: config.key, STRIPE_ACCEPTANCE_ACCOUNT_ID: config.accountId,
    STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: env.STRIPE_ACCEPTANCE_APPROVAL_REFERENCE };
  return withJournal(options.runId, async store => {
    const result = await executeAcceptance(options.runId, isolated, store, provider, undefined,
      { provenance: 'AUTHENTICATED_PROVIDER', mode: recovery ? 'recover' : 'initialize' });
    return { scope: result.scope, runId: result.runId, status: result.status, evidence: result.evidence,
      accountId: result.accountId, sessionId: result.sessionId, requestSha256: result.requestSha256,
      checks: result.checks, commerceActivated: false, externalGates };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const isolated = { STRIPE_ACCEPTANCE_SECRET_KEY: process.env.STRIPE_ACCEPTANCE_SECRET_KEY,
    STRIPE_ACCEPTANCE_ACCOUNT_ID: process.env.STRIPE_ACCEPTANCE_ACCOUNT_ID,
    STRIPE_ACCEPTANCE_APPROVAL_REFERENCE: process.env.STRIPE_ACCEPTANCE_APPROVAL_REFERENCE };
  applyTestEnvironment(offlineTestEnvironment());
  try {
    if (!args.includes('--execute') && !args.includes('--recover')) await import('./test-network-guard.mjs');
    console.log(JSON.stringify(await runAcceptanceCli(args, isolated), null, 2));
  } catch (cause) {
    console.error(JSON.stringify({ scope: SCOPE, status: 'NOT_ACCEPTED',
      errorCode: cause instanceof HarnessError ? cause.code : 'INVALID_CONFIGURATION_OR_UNCONFIRMED_OPERATION',
      instruction: 'Keep the same run ID and retained journal. Do not start another run after an unknown response; never infer cleanup or payment success.' }));
    process.exitCode = 1;
  }
}
