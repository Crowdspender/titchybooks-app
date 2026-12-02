import './offline-credential-guard.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, realpath, rename, unlink } from 'node:fs/promises';
import { dirname, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type StripeTypes from 'stripe';
import { z } from 'zod';
import { applyTestEnvironment, offlineTestEnvironment } from './test-environment.mts';

const SCOPE = 'STRIPE_SANDBOX_UNPAID_REHEARSAL_V1';
const ORIGIN = 'SANDBOX_UNPAID_REHEARSAL';
const workspace = fileURLToPath(new URL('../', import.meta.url));
const resultsRoot = resolve(workspace, 'test-results');
export const unpaidLimits = Object.freeze({ budgetMs: 60_000, requestMs: 5_000, requests: 24,
  responseBytes: 2 * 1024 * 1024, totalBytes: 16 * 1024 * 1024, journalBytes: 256 * 1024 });
const accountSchema = z.string().regex(/^acct_[A-Za-z0-9]{8,120}$/);
const sessionSchema = z.string().regex(/^cs_test_[A-Za-z0-9_]{1,190}$/);
const shaSchema = z.string().regex(/^[a-f0-9]{64}$/);
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const noAuthority = Object.freeze({ databaseAccess: false, gatesChanged: false, discoveryVerified: false,
  absenceProven: false, closureProven: false, resumptionAuthorized: false,
  durableSettlementVerified: false, paymentAcceptanceVerified: false });
class UnpaidError extends Error { constructor(readonly code: string) { super(code); } }
function requireUnpaid(condition: unknown, code: string): asserts condition {
  if (!condition) throw new UnpaidError(code);
}
const errorCode = (cause: unknown) => cause instanceof UnpaidError ? cause.code : 'OPERATION_UNCONFIRMED';

export type UnpaidOptions = { mode: 'preflight' } | { mode: 'prepare' | 'execute' | 'recover'; accountId: string; runId: string };
export function parseUnpaidArguments(args: readonly string[]): UnpaidOptions {
  if (!args.length || args.length === 1 && args[0] === '--preflight') return { mode: 'preflight' };
  const execute = args[0] === '--execute';
  const offset = execute ? 2 : 1;
  requireUnpaid(args.length === offset + 4 && (execute ? args[1] === '--confirm-one-unpaid-test-checkout' :
    ['--prepare-intent', '--recover-read-only'].includes(args[0])) && args[offset] === '--account' &&
    args[offset + 2] === '--run-id', 'EXPLICIT_UNPAID_SCOPE_REQUIRED');
  requireUnpaid(accountSchema.safeParse(args[offset + 1]).success && z.uuid().safeParse(args[offset + 3]).success,
    'INVALID_UNPAID_IDENTITY');
  return { mode: execute ? 'execute' : args[0] === '--prepare-intent' ? 'prepare' : 'recover',
    accountId: args[offset + 1], runId: args[offset + 3] };
}
export function unpaidConfiguration(env: Record<string, string | undefined>, options: Exclude<UnpaidOptions, { mode: 'preflight' }>) {
  requireUnpaid(accountSchema.safeParse(options.accountId).success && z.uuid().safeParse(options.runId).success &&
    env.STRIPE_UNPAID_ACCOUNT_ID === options.accountId, 'CONFIRMED_ACCOUNT_REQUIRED');
  const approval = env.STRIPE_UNPAID_APPROVAL_REFERENCE ?? '';
  requireUnpaid(approval === approval.trim() && approval.length >= 10 && approval.length <= 500 &&
    env.STRIPE_UNPAID_ISOLATION_CONFIRMED === 'true', 'OWNER_CUSTODY_AND_ISOLATION_REQUIRED');
  let key = '';
  if (options.mode !== 'prepare') {
    key = env.STRIPE_UNPAID_RESTRICTED_TEST_KEY ?? '';
    requireUnpaid(/^rk_test_[A-Za-z0-9]{16,}$/.test(key), 'RESTRICTED_TEST_KEY_REQUIRED');
  }
  return { key, approvalDigest: hash(approval), accountId: options.accountId, runId: options.runId };
}

export async function unpaidRequest(runId: string, preparedAt: string) {
  requireUnpaid(z.uuid().safeParse(runId).success && z.iso.datetime().safeParse(preparedAt).success, 'INVALID_PREPARED_IDENTITY');
  const { buildMarketplaceCheckoutRequest } = await import('../src/lib/stripe');
  const orderId = `sandbox-unpaid-${runId}`;
  const idempotencyKey = `sandbox-unpaid:v1:${runId}`;
  const metadata = { orderId, attemptId: runId, origin: ORIGIN };
  const request = buildMarketplaceCheckoutRequest({ orderId, attemptId: runId, amountMinor: 1039, idempotencyKey });
  delete request.customer_email;
  Object.assign(request, { metadata, payment_intent_data: { metadata }, allowed_payment_method_types: ['card'],
    success_url: `http://127.0.0.1:3100/sandbox-unpaid/${runId}/success`,
    cancel_url: `http://127.0.0.1:3100/sandbox-unpaid/${runId}/canceled`,
    expires_at: Math.floor(Date.parse(preparedAt) / 1000) + 3600,
    after_expiration: { recovery: { enabled: false } },
    line_items: [{ quantity: 1, price_data: { currency: 'gbp', unit_amount: 1039,
      product_data: { name: 'Synthetic unpaid sandbox rehearsal', description: 'No commercial order or payment acceptance.' } } }] });
  const body = JSON.stringify(request);
  return { request, body, requestSha256: hash(body), idempotencyKey, expiryKey: `${idempotencyKey}:expire` };
}

export const unpaidJournalSchema = z.object({
  scope: z.literal(SCOPE), runId: z.uuid(), accountId: accountSchema, approvalDigest: shaSchema,
  preparedAt: z.iso.datetime(), requestBody: z.string().max(65536), requestSha256: shaSchema,
  idempotencyKey: z.string().max(160), expiryKey: z.string().max(170), wireBody: z.string().max(65536).nullable(),
  sessionId: sessionSchema.nullable(), createDispatches: z.number().int().min(0).max(2),
  expiryDispatches: z.number().int().min(0).max(1), creationAcknowledged: z.boolean(), replayAcknowledged: z.boolean(),
  expiryAcknowledged: z.boolean(), terminalObserved: z.boolean(), terminalDigest: shaSchema.nullable(),
  status: z.enum(['PREPARED', 'RUNNING', 'UNCONFIRMED', 'OBSERVED']), errorCode: z.string().regex(/^[A-Z_]{1,80}$/).nullable(),
}).strict();
export type UnpaidJournal = z.infer<typeof unpaidJournalSchema>;
export interface UnpaidStore { load(): Promise<unknown>; save(journal: UnpaidJournal): Promise<void> }
export async function prepareUnpaidIntent(options: Exclude<UnpaidOptions, { mode: 'preflight' }>,
  env: Record<string, string | undefined>, store: UnpaidStore, now = () => new Date()) {
  requireUnpaid(options.mode === 'prepare', 'PREPARATION_SCOPE_REQUIRED');
  const config = unpaidConfiguration(env, options);
  requireUnpaid(await store.load() === null, 'EXISTING_GRANT_MANUAL_REVIEW_REQUIRED');
  const preparedAt = now().toISOString(), frozen = await unpaidRequest(options.runId, preparedAt);
  const journal: UnpaidJournal = { scope: SCOPE, runId: config.runId, accountId: config.accountId,
    approvalDigest: config.approvalDigest, preparedAt, requestBody: frozen.body,
    requestSha256: frozen.requestSha256, idempotencyKey: frozen.idempotencyKey, expiryKey: frozen.expiryKey,
    wireBody: null, sessionId: null, createDispatches: 0, expiryDispatches: 0, creationAcknowledged: false,
    replayAcknowledged: false, expiryAcknowledged: false, terminalObserved: false, terminalDigest: null,
    status: 'PREPARED', errorCode: null };
  const parsed = unpaidJournalSchema.parse(journal);
  await store.save(parsed);
  return { scope: SCOPE, status: 'NOT_EXECUTED', evidence: 'LOCAL_PREPARED_INTENT', providerCalls: 0,
    credentialAccess: false, runId: options.runId, requestSha256: parsed.requestSha256, ...noAuthority };
}

function formEntries(value: unknown, prefix = '', entries: [string, string][] = []): [string, string][] {
  if (value === undefined) return entries;
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) formEntries(child, prefix ? `${prefix}[${key}]` : key, entries);
  } else { requireUnpaid(value !== null, 'UNEXPECTED_REQUEST_VALUE'); entries.push([prefix, String(value)]); }
  return entries;
}
export function validateUnpaidWire(body: string, requestBody: string) {
  requireUnpaid(Buffer.byteLength(body) <= 65536, 'WIRE_BODY_REFUSED');
  const actual = [...new URLSearchParams(body)].sort(([a], [b]) => a.localeCompare(b));
  const expected = formEntries(JSON.parse(requestBody)).sort(([a], [b]) => a.localeCompare(b));
  requireUnpaid(new Set(actual.map(([key]) => key)).size === actual.length &&
    JSON.stringify(actual) === JSON.stringify(expected), 'WIRE_BODY_REFUSED');
}
export function validateUnpaidSession(value: unknown, journal: UnpaidJournal): string {
  const session = z.record(z.string(), z.unknown()).safeParse(value);
  requireUnpaid(session.success, 'UNSAFE_OR_CHANGED_SESSION');
  const s = session.data, request = JSON.parse(journal.requestBody);
  const metadata = z.object({ orderId: z.literal(request.client_reference_id), attemptId: z.literal(journal.runId),
    origin: z.literal(ORIGIN) }).strict().safeParse(s.metadata);
  const details = z.object({ amount_discount: z.literal(0), amount_tax: z.literal(0),
    amount_shipping: z.union([z.literal(0), z.null()]) }).passthrough().safeParse(s.total_details);
  const recovery = s.after_expiration === null || z.object({ recovery: z.union([
    z.object({ enabled: z.literal(false) }).passthrough(), z.null(),
  ]) }).passthrough().safeParse(s.after_expiration).success;
  requireUnpaid(sessionSchema.safeParse(s.id).success && (!journal.sessionId || s.id === journal.sessionId) &&
    s.object === 'checkout.session' && s.livemode === false && s.mode === 'payment' && metadata.success &&
    s.client_reference_id === request.client_reference_id && s.currency === 'gbp' && s.amount_total === 1039 &&
    s.amount_subtotal === 1039 && s.expires_at === request.expires_at && s.payment_status === 'unpaid' &&
    ['open', 'expired'].includes(String(s.status)) && s.payment_intent === null && s.recovered_from === null && recovery &&
    z.object({ enabled: z.literal(false) }).passthrough().safeParse(s.automatic_tax).success &&
    z.object({ enabled: z.literal(false) }).passthrough().safeParse(s.adaptive_pricing).success &&
    s.billing_address_collection === 'required' && s.allow_promotion_codes === false &&
    JSON.stringify(s.payment_method_types) === '["card"]' && details.success &&
    s.success_url === request.success_url && s.cancel_url === request.cancel_url &&
    s.customer === null && s.customer_details === null && s.customer_email === null, 'UNSAFE_OR_CHANGED_SESSION');
  if (s.status === 'open') {
    let url: URL;
    try { url = new URL(String(s.url)); } catch { throw new UnpaidError('UNSAFE_OR_CHANGED_SESSION'); }
    requireUnpaid(url.protocol === 'https:' && url.hostname === 'checkout.stripe.com' && !url.username && !url.password && !url.port,
      'UNSAFE_OR_CHANGED_SESSION');
  } else { requireUnpaid(s.url === null, 'UNSAFE_OR_CHANGED_SESSION'); }
  return hash(JSON.stringify({ id: s.id, metadata: s.metadata, status: s.status, paymentStatus: s.payment_status,
    amount: s.amount_total, expiry: s.expires_at, recovery: s.after_expiration, details: s.total_details,
    urlDigest: hash(JSON.stringify(s.url)) }));
}

export type UnpaidClock = { wall: () => Date; monotonic: () => number };
const systemClock: UnpaidClock = { wall: () => new Date(), monotonic: () => performance.now() };
function createBudget(clock: UnpaidClock, started = clock.monotonic()) {
  const controller = new AbortController(), deadline = started + unpaidLimits.budgetMs;
  const timer = setTimeout(() => controller.abort(), Math.max(0, deadline - clock.monotonic()));
  const check = () => requireUnpaid(!controller.signal.aborted && clock.monotonic() < deadline, 'EXECUTION_BUDGET_EXCEEDED');
  return { controller, check, close: () => clearTimeout(timer) };
}
async function interruptible<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  requireUnpaid(!signal.aborted, 'REQUEST_INTERRUPTED');
  let onAbort!: () => void;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new UnpaidError('REQUEST_INTERRUPTED'));
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try { return await Promise.race([promise, aborted]); }
  finally { signal.removeEventListener('abort', onAbort); }
}
export type UnpaidOperation = { method: 'GET' | 'POST'; path: string; kind: 'read' | 'create' | 'replay' | 'expire'; key?: string };
type HttpArguments = Parameters<InstanceType<typeof StripeTypes.HttpClient>['makeRequest']>;
export function assertUnpaidTransport(args: HttpArguments, operation: UnpaidOperation | null, key: string) {
  const [host, port, path, method, headers, body, protocol] = args;
  const runtimePort = port as string | number;
  requireUnpaid(operation && host === 'api.stripe.com' && (runtimePort === 443 || runtimePort === '443') && protocol === 'https' &&
    method === operation.method && path === operation.path && !path.includes('%') && !path.includes('#'), 'TRANSPORT_SCOPE_REFUSED');
  const reads = ['/v1/account', '/v1/webhook_endpoints?limit=100', '/v2/core/event_destinations?limit=100'];
  requireUnpaid(operation.kind === 'read' ? method === 'GET' && body === '' && (reads.includes(path) ||
    /^\/v1\/checkout\/sessions\/cs_test_[A-Za-z0-9_]{1,190}$/.test(path)) : method === 'POST' &&
    (operation.kind === 'expire' ? /^\/v1\/checkout\/sessions\/cs_test_[A-Za-z0-9_]{1,190}\/expire$/.test(path) && body === '' :
      path === '/v1/checkout/sessions'), 'TRANSPORT_SCOPE_REFUSED');
  const normalized = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  requireUnpaid(/^rk_test_[A-Za-z0-9]{16,}$/.test(key) && normalized.authorization === `Bearer ${key}` &&
    !['stripe-account', 'stripe-context', 'cookie', 'stripe-client-telemetry'].some(name => name in normalized) &&
    (method === 'POST' ? normalized['idempotency-key'] === operation.key : !('idempotency-key' in normalized)), 'TRANSPORT_HEADERS_REFUSED');
}

export async function executeUnpaidRehearsal(options: Exclude<UnpaidOptions, { mode: 'preflight' }>,
  env: Record<string, string | undefined>, store: UnpaidStore, fetchSend?: typeof fetch, clock = systemClock, started?: number) {
  requireUnpaid(options.mode === 'execute' || options.mode === 'recover', 'EXECUTION_SCOPE_REQUIRED');
  const config = unpaidConfiguration(env, options), budget = createBudget(clock, started);
  let journal: UnpaidJournal;
  const stats = { requests: 0, bytes: 0 };
  let transportFailure: string | null = null;
  const synthetic = fetchSend !== undefined;
  try {
    const parsed = unpaidJournalSchema.safeParse(await store.load());
    requireUnpaid(parsed.success, 'PREPARED_JOURNAL_REQUIRED');
    journal = parsed.data;
    const frozen = await unpaidRequest(options.runId, journal.preparedAt);
    requireUnpaid(journal.accountId === config.accountId && journal.runId === options.runId &&
      journal.approvalDigest === config.approvalDigest && journal.requestBody === frozen.body &&
      journal.requestSha256 === frozen.requestSha256 && journal.idempotencyKey === frozen.idempotencyKey &&
      journal.expiryKey === frozen.expiryKey, 'RETAINED_IDENTITY_MISMATCH');
    if (journal.wireBody !== null) validateUnpaidWire(journal.wireBody, journal.requestBody);
    requireUnpaid((journal.createDispatches === 0 ? journal.wireBody === null && journal.sessionId === null : journal.wireBody !== null) &&
      (!journal.creationAcknowledged || journal.createDispatches >= 1 && journal.sessionId !== null) &&
      (!journal.replayAcknowledged || journal.creationAcknowledged && journal.createDispatches === 2) &&
      (journal.expiryDispatches === 0 || journal.replayAcknowledged) &&
      (!journal.expiryAcknowledged || journal.expiryDispatches === 1) &&
      (journal.terminalObserved === (journal.terminalDigest !== null)), 'INCONSISTENT_RETAINED_GRANT');
    const freshCreation = () => {
      budget.check();
      const age = clock.wall().getTime() - Date.parse(journal.preparedAt);
      const horizon = JSON.parse(journal.requestBody).expires_at - Math.floor(clock.wall().getTime() / 1000);
      requireUnpaid(age >= 0 && age < 5 * 60_000 && horizon >= 1800 && horizon <= 86400, 'CREATION_WINDOW_CLOSED');
    };
    if (options.mode === 'execute') {
      requireUnpaid(journal.status === 'PREPARED' && journal.createDispatches === 0 && journal.expiryDispatches === 0 &&
        !journal.errorCode && !journal.terminalObserved, 'READ_ONLY_RECOVERY_REQUIRED');
      freshCreation();
    } else { requireUnpaid(journal.sessionId !== null, 'UNKNOWN_SESSION_MANUAL_REVIEW_REQUIRED'); }
    budget.check();
    const { default: Stripe } = await import('stripe');
    let pending: UnpaidOperation | null = null;
    const headersFor = (operation: UnpaidOperation) => ({ Authorization: `Bearer ${config.key}`, 'Stripe-Version': Stripe.API_VERSION,
      Accept: 'application/json', ...(operation.method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded',
        'Idempotency-Key': operation.key! } : {}) });
    const httpClient = { getClientName: () => 'bounded-unpaid-sandbox', makeRequest: async (...args: HttpArguments) => {
      try {
        budget.check();
        const [, , path, method, , body] = args, operation = pending;
        assertUnpaidTransport(args, operation, config.key);
        requireUnpaid(operation, 'TRANSPORT_SCOPE_REFUSED');
        pending = null;
        requireUnpaid(stats.requests < unpaidLimits.requests, 'REQUEST_LIMIT_EXCEEDED');
        if (operation.kind === 'read') requireUnpaid(body === '', 'TRANSPORT_BODY_REFUSED');
        else {
          requireUnpaid(options.mode === 'execute', 'RECOVERY_WRITES_REFUSED');
          if (operation.kind === 'expire') {
            requireUnpaid(body === '' && journal.createDispatches === 2 && journal.replayAcknowledged &&
              journal.expiryDispatches === 0 && operation.path === `/v1/checkout/sessions/${journal.sessionId}/expire` &&
              operation.key === journal.expiryKey, 'EXPIRY_DISPATCH_REFUSED');
            journal = { ...journal, expiryDispatches: 1 };
          } else {
            freshCreation(); validateUnpaidWire(body, journal.requestBody);
            requireUnpaid(operation.key === journal.idempotencyKey &&
              (operation.kind === 'create' ? journal.createDispatches === 0 : journal.createDispatches === 1 &&
                journal.creationAcknowledged && journal.sessionId !== null && journal.wireBody === body), 'CREATE_DISPATCH_REFUSED');
            journal = { ...journal, wireBody: body, createDispatches: journal.createDispatches + 1 };
          }
          await store.save(journal);
          budget.check();
          if (operation.kind !== 'expire') freshCreation();
        }
        const requestAbort = new AbortController(), timer = setTimeout(() => requestAbort.abort(), unpaidLimits.requestMs);
        const signal = AbortSignal.any([budget.controller.signal, requestAbort.signal]);
        const safeHeaders = headersFor(operation);
        const delegate = Stripe.createFetchHttpClient(async (_input, init) => {
          let response: Response | undefined;
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          try {
            budget.check();
            stats.requests++;
            response = await interruptible((fetchSend ?? globalThis.fetch)(`https://api.stripe.com${path}`, {
              ...init, method, headers: safeHeaders, body: method === 'POST' ? body : undefined, redirect: 'error', signal,
            }).then(value => { if (signal.aborted) { void value.body?.cancel().catch(() => undefined); throw new UnpaidError('REQUEST_INTERRUPTED'); } return value; }), signal);
            budget.check(); requireUnpaid(response, 'INVALID_PROVIDER_RESPONSE');
            requireUnpaid(response.status === 200 && /^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? ''),
              'PROVIDER_RESPONSE_UNCONFIRMED');
            const declared = response.headers.get('content-length');
            requireUnpaid(declared === null || /^[0-9]+$/.test(declared) && Number(declared) <= unpaidLimits.responseBytes, 'RESPONSE_BOUND_EXCEEDED');
            reader = response.body?.getReader(); requireUnpaid(reader, 'INVALID_PROVIDER_RESPONSE');
            const chunks: Uint8Array[] = []; let bytes = 0;
            for (;;) {
              const part = await interruptible(reader.read(), signal); budget.check();
              if (part.done) break;
              bytes += part.value.byteLength; stats.bytes += part.value.byteLength;
              requireUnpaid(bytes <= unpaidLimits.responseBytes && stats.bytes <= unpaidLimits.totalBytes, 'RESPONSE_BOUND_EXCEEDED');
              chunks.push(part.value);
            }
            return new Response(Buffer.concat(chunks), { status: 200, headers: { 'content-type': 'application/json' } });
          } finally {
            if (reader) { void reader.cancel().catch(() => undefined); reader.releaseLock(); }
            else { void response?.body?.cancel().catch(() => undefined); }
          }
        });
        try { return await interruptible(delegate.makeRequest(...args), signal); }
        finally { clearTimeout(timer); }
      } catch (cause) { transportFailure = errorCode(cause); throw cause; }
    } };
    const client = new Stripe(config.key, { httpClient, host: 'api.stripe.com', protocol: 'https', port: 443,
      timeout: unpaidLimits.requestMs, maxNetworkRetries: 0, telemetry: false, typescript: true });
    const call = async <T,>(operation: UnpaidOperation, action: () => Promise<T>): Promise<T> => {
      budget.check(); requireUnpaid(pending === null, 'OVERLAPPING_REQUEST_REFUSED'); pending = operation;
      try { const result = await action(); budget.check(); requireUnpaid(pending === null, 'REQUEST_DISPATCH_UNCONFIRMED'); return result; }
      finally { pending = null; }
    };
    const account = async () => {
      const result = await call({ method: 'GET', path: '/v1/account', kind: 'read' }, () => client.accounts.retrieve(null));
      requireUnpaid(result.id === config.accountId, 'PROVIDER_ACCOUNT_MISMATCH');
    };
    const isolation = async () => {
      await account();
      const endpoints = await call({ method: 'GET', path: '/v1/webhook_endpoints?limit=100', kind: 'read' }, () => client.webhookEndpoints.list({ limit: 100 }));
      requireUnpaid(endpoints.has_more === false && Array.isArray(endpoints.data) && endpoints.data.length <= 100 &&
        endpoints.data.every(e => e && e.livemode === false && e.status === 'disabled'), 'UNSAFE_WEBHOOK_ROUTING');
      const destinations = await call({ method: 'GET', path: '/v2/core/event_destinations?limit=100', kind: 'read' }, () => client.v2.core.eventDestinations.list({ limit: 100 }));
      requireUnpaid(destinations.next_page_url === null && Array.isArray(destinations.data) && destinations.data.length <= 100 &&
        destinations.data.every(e => e && e.livemode === false && e.status === 'disabled'), 'UNSAFE_EVENT_ROUTING');
    };
    const stable = async () => {
      const retrieve = () => call({ method: 'GET', path: `/v1/checkout/sessions/${journal.sessionId}`, kind: 'read' },
        () => client.checkout.sessions.retrieve(journal.sessionId!));
      const first = await retrieve(), fingerprint = validateUnpaidSession(first, journal);
      const second = await retrieve(); requireUnpaid(validateUnpaidSession(second, journal) === fingerprint, 'CHANGING_CANONICAL_SESSION');
      return { session: second, fingerprint };
    };
    const save = async (patch: Partial<UnpaidJournal>) => { journal = { ...journal, ...patch }; await store.save(journal); budget.check(); };
    try {
      await save({ status: 'RUNNING', terminalObserved: false, terminalDigest: null });
      await isolation();
      if (options.mode === 'execute') {
        const first = await call({ method: 'POST', path: '/v1/checkout/sessions', kind: 'create', key: journal.idempotencyKey },
          () => client.checkout.sessions.create(JSON.parse(journal.requestBody), { idempotencyKey: journal.idempotencyKey }));
        requireUnpaid(sessionSchema.safeParse(first.id).success, 'INVALID_RETURNED_SESSION_ID');
        await save({ sessionId: first.id }); validateUnpaidSession(first, journal); await save({ creationAcknowledged: true });
        await stable();
        const replay = await call({ method: 'POST', path: '/v1/checkout/sessions', kind: 'replay', key: journal.idempotencyKey },
          () => client.checkout.sessions.create(JSON.parse(journal.requestBody), { idempotencyKey: journal.idempotencyKey }));
        validateUnpaidSession(replay, journal); await save({ replayAcknowledged: true });
        await isolation();
        const before = await stable();
        if (before.session.status === 'open') {
          const expired = await call({ method: 'POST', path: `/v1/checkout/sessions/${journal.sessionId}/expire`, kind: 'expire', key: journal.expiryKey },
            () => client.checkout.sessions.expire(journal.sessionId!, {}, { idempotencyKey: journal.expiryKey }));
          validateUnpaidSession(expired, journal); requireUnpaid(expired.status === 'expired', 'EXPIRY_ACKNOWLEDGMENT_UNCONFIRMED');
          await save({ expiryAcknowledged: true });
        }
      }
      const terminal = await stable(); requireUnpaid(terminal.session.status === 'expired', 'TERMINAL_STATE_UNCONFIRMED');
      await account();
      const complete = journal.creationAcknowledged && journal.replayAcknowledged &&
        (journal.expiryDispatches === 0 || journal.expiryAcknowledged);
      await save({ terminalObserved: true, terminalDigest: terminal.fingerprint,
        status: complete ? 'OBSERVED' : 'UNCONFIRMED', errorCode: complete ? null : 'PRIOR_OPERATION_UNCONFIRMED' });
    } catch (cause) {
      journal = { ...journal, status: 'UNCONFIRMED', errorCode: transportFailure ?? errorCode(cause) };
      try { await store.save(journal); } catch { journal.errorCode = 'JOURNAL_OPERATION_UNCONFIRMED'; }
    }
    return { scope: SCOPE, status: journal.status === 'OBSERVED' ? 'UNPAID_SESSION_CONTRACT_OBSERVED' : 'UNCONFIRMED',
      evidence: synthetic ? 'SYNTHETIC_ONLY' : 'PROVIDER_SESSION_OBSERVATIONS_ONLY',
      providerCalls: synthetic ? 0 : stats.requests, syntheticRequests: synthetic ? stats.requests : 0, responseBytes: stats.bytes,
      runId: journal.runId, accountId: journal.accountId, sessionId: journal.sessionId, requestSha256: journal.requestSha256,
      observations: { creationAcknowledged: journal.creationAcknowledged, replayAcknowledged: journal.replayAcknowledged,
        expiryAcknowledged: journal.expiryAcknowledged, terminalObserved: journal.terminalObserved },
      dispatches: { create: journal.createDispatches, expire: journal.expiryDispatches }, errorCode: journal.errorCode, ...noAuthority };
  } finally { budget.controller.abort(); budget.close(); }
}

export function sameUnpaidFileIdentity(left: { ino: bigint; dev: bigint }, right: { ino: bigint; dev: bigint }) {
  // Windows lstat can report device zero while the open handle reports the volume.
  return left.ino === right.ino && (left.dev === right.dev || process.platform === 'win32' &&
    (left.dev === BigInt(0) || right.dev === BigInt(0)));
}
async function safeDirectory(directory: string, create: boolean) {
  const part = relative(resultsRoot, directory);
  requireUnpaid(part !== '' && !part.startsWith('..') && !part.includes(`..${sep}`) && !resolve(directory).includes('\0'), 'JOURNAL_PATH_REFUSED');
  const paths = [workspace, resultsRoot];
  for (const name of part.split(sep)) paths.push(resolve(paths.at(-1)!, name));
  for (const path of paths) {
    let stat;
    try { stat = await lstat(path); }
    catch (cause) {
      requireUnpaid(create && (cause as NodeJS.ErrnoException).code === 'ENOENT' && path !== workspace, 'JOURNAL_DIRECTORY_REQUIRED');
      await mkdir(path, { mode: 0o700 }); stat = await lstat(path);
    }
    requireUnpaid(stat.isDirectory() && !stat.isSymbolicLink() && relative(path, await realpath(path)) === '', 'JOURNAL_PATH_REFUSED');
  }
}
async function safeFile(path: string, absentAllowed: boolean) {
  try {
    const stat = await lstat(path, { bigint: true });
    requireUnpaid(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === BigInt(1) && relative(path, await realpath(path)) === '', 'JOURNAL_FILE_REFUSED');
    return stat;
  } catch (cause) {
    if (absentAllowed && (cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw cause;
  }
}
export async function withUnpaidJournal<T>(prepare: boolean, action: (store: UnpaidStore) => Promise<T>,
  directory = resolve(resultsRoot, 'stripe-unpaid')) {
  await safeDirectory(directory, prepare);
  const path = resolve(directory, 'grant.json'), lockPath = resolve(directory, 'grant.lock');
  let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch { throw new UnpaidError('GRANT_LOCKED_MANUAL_REVIEW_REQUIRED'); }
  let consumedPreparation = false;
  try {
    await safeDirectory(directory, false);
    return await action({
      async load() {
        await safeDirectory(directory, false);
        const before = await safeFile(path, prepare && !consumedPreparation);
        if (before === null) return null;
        requireUnpaid(before.size > BigInt(0) && before.size <= BigInt(unpaidLimits.journalBytes), 'JOURNAL_BOUND_EXCEEDED');
        const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const stat = await handle.stat({ bigint: true });
          requireUnpaid(sameUnpaidFileIdentity(stat, before) && stat.nlink === BigInt(1), 'JOURNAL_FILE_CHANGED');
          const buffer = Buffer.alloc(unpaidLimits.journalBytes + 1); let size = 0;
          for (;;) {
            const part = await handle.read(buffer, size, buffer.length - size, size); size += part.bytesRead;
            requireUnpaid(size <= unpaidLimits.journalBytes, 'JOURNAL_BOUND_EXCEEDED');
            if (!part.bytesRead) break;
          }
          return unpaidJournalSchema.parse(JSON.parse(buffer.subarray(0, size).toString('utf8')));
        } finally { await handle.close(); }
      },
      async save(journal) {
        const text = `${JSON.stringify(unpaidJournalSchema.parse(journal))}\n`;
        requireUnpaid(Buffer.byteLength(text) <= unpaidLimits.journalBytes, 'JOURNAL_BOUND_EXCEEDED');
        await safeDirectory(directory, false);
        if (prepare && !consumedPreparation) {
          const handle = await open(path, 'wx', 0o600);
          consumedPreparation = true;
          try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
        } else {
          await safeFile(path, false);
          const temporary = resolve(dirname(path), `grant-${randomUUID()}.tmp`);
          const handle = await open(temporary, 'wx', 0o600);
          try { await handle.writeFile(text); await handle.sync(); } finally { await handle.close(); }
          await safeDirectory(directory, false); await safeFile(path, false); await rename(temporary, path);
        }
      },
    });
  } finally {
    const owned = await lock.stat({ bigint: true }); await lock.close();
    const current = await lstat(lockPath, { bigint: true });
    requireUnpaid(sameUnpaidFileIdentity(current, owned) && !current.isSymbolicLink(), 'LOCK_CUSTODY_CHANGED');
    await unlink(lockPath);
  }
}

export function startUnpaidDeadline(onExpire: () => void, ms = unpaidLimits.budgetMs + 5000) {
  // Terminate the process rather than returning while a filesystem write may
  // still be running. The invocation-owned grant.lock is deliberately retained.
  const timer = setTimeout(onExpire, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

export async function runUnpaidCli(args: readonly string[], environment: Record<string, string | undefined>) {
  const options = parseUnpaidArguments(args);
  if (options.mode === 'preflight') {
    await import('./test-network-guard.mjs');
    return { scope: SCOPE, status: 'NOT_EXECUTED', evidence: 'OFFLINE_PREFLIGHT_ONLY', providerCalls: 0,
      credentialAccess: false, amountPence: 1039, currency: 'GBP', limits: unpaidLimits,
      maximumDispatches: { create: 2, expire: 1 },
      prerequisites: ['Separate owner execution authorization', 'Dedicated sandbox and organization routing custody',
        'New restricted key with verified minimal permissions', 'Owner-only Windows journal ACLs',
        'No replacement grant after uncertain or missing custody'], ...noAuthority };
  }
  if (options.mode === 'prepare') await import('./test-network-guard.mjs');
  unpaidConfiguration(environment, options);
  const started = performance.now();
  let outcome: Awaited<ReturnType<typeof prepareUnpaidIntent>> | Awaited<ReturnType<typeof executeUnpaidRehearsal>> | undefined;
  try {
    return await withUnpaidJournal(options.mode === 'prepare', async store => {
      outcome = options.mode === 'prepare' ? await prepareUnpaidIntent(options, environment, store) :
        await executeUnpaidRehearsal(options, environment, store, undefined, systemClock, started);
      return outcome;
    });
  } catch (cause) {
    if (outcome) return { ...outcome, status: 'UNCONFIRMED', errorCode: 'JOURNAL_OPERATION_UNCONFIRMED' };
    throw cause;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  let isolated: Record<string, string | undefined> = {};
  try {
    const options = parseUnpaidArguments(args);
    if (options.mode !== 'preflight') {
      isolated = { STRIPE_UNPAID_ACCOUNT_ID: process.env.STRIPE_UNPAID_ACCOUNT_ID,
        STRIPE_UNPAID_APPROVAL_REFERENCE: process.env.STRIPE_UNPAID_APPROVAL_REFERENCE,
        STRIPE_UNPAID_ISOLATION_CONFIRMED: process.env.STRIPE_UNPAID_ISOLATION_CONFIRMED };
      if (options.mode !== 'prepare') isolated.STRIPE_UNPAID_RESTRICTED_TEST_KEY = process.env.STRIPE_UNPAID_RESTRICTED_TEST_KEY;
    }
    applyTestEnvironment(offlineTestEnvironment());
    const cancelDeadline = options.mode === 'preflight' ? () => undefined : startUnpaidDeadline(() => {
      console.error(JSON.stringify({ scope: SCOPE, status: 'UNCONFIRMED', errorCode: 'PROCESS_DEADLINE_EXCEEDED',
        instruction: 'Retain grant.lock and the journal for manual review; do not start a replacement grant.', ...noAuthority }));
      process.exit(1);
    });
    try {
      const result = await runUnpaidCli(args, isolated);
      console.log(JSON.stringify(result));
      if (result.status === 'UNCONFIRMED') process.exitCode = 1;
    } finally { cancelDeadline(); }
  } catch (cause) {
    applyTestEnvironment(offlineTestEnvironment());
    await import('./test-network-guard.mjs');
    console.error(JSON.stringify({ scope: SCOPE, status: 'NOT_EXECUTED', errorCode: errorCode(cause), ...noAuthority }));
    process.exitCode = 1;
  } finally { isolated.STRIPE_UNPAID_RESTRICTED_TEST_KEY = undefined; delete process.env.STRIPE_UNPAID_RESTRICTED_TEST_KEY; }
}
