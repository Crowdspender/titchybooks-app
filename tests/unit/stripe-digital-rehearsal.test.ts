import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import Stripe from 'stripe';
import { HttpRequest } from '@smithy/protocol-http';
import { S3Client, PutObjectCommand, HeadObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { compare } from 'bcryptjs';
import { active, armSyntheticGrant, assertGrantTransition, grantSchema, limits, newSyntheticGrant, openPrivateJournal, protectOwnerOnlyAcl, SerialGrant, sha256, sameFile, type Grant } from '../../scripts/stripe-digital-rehearsal/journal.mts';
import { approvedRequest, assertWire, bindSyntheticRequest, captureSdkWire, createRehearsalStripeClient, syntheticBroker, validateSession, type WireRequest } from '../../scripts/stripe-digital-rehearsal/transport.mts';
import { FixtureStorage, createRehearsalStorageHandler } from '../../scripts/stripe-digital-rehearsal/storage.mts';
import { digitalPolicyContents, sandboxPricing, signedSyntheticTrust, syntheticIdentities, syntheticPdf } from '../../scripts/stripe-digital-rehearsal/fixtures.mts';
import { buildEnvironment, patchAreas, patchSource, permittedCopy, runtimeSource, redactDiagnostic } from '../../scripts/stripe-digital-rehearsal/composition.mts';
import { minimizedGrantEvidence, phaseAReportSchema } from '../../scripts/stripe-digital-rehearsal/evidence.mts';
import { inspectIngress, SignedDeliveryBoundary, type IngressRequest, type IngressScope } from '../../scripts/stripe-digital-rehearsal/gateway.mts';
import { verifyReadinessDeploymentInput, loadReadinessDeploymentAuthority } from '../../src/lib/marketplace/readiness-deployment';
import { evaluateScopedReadiness } from '../../src/lib/marketplace/readiness-authority';
import { pricingDependencyVector } from '../../src/lib/marketplace/pricing/profiles';
import { offlineTestEnvironment } from '../../scripts/test-environment.mts';

// All provider exchanges, identities, signatures, and grant stores in this file
// are OFFLINE UNIT / SYNTHETIC_ONLY. No application settlement/login is claimed.
const runId = '7d23d251-a70c-4ddc-a6ce-44db50f5b260';
const now = Date.parse('2026-01-01T00:00:00.000Z'), hash = sha256('fixture');
const fresh = () => newSyntheticGrant({ runId, accountId: 'acct_synthetic', buildHash: hash, schemaHash: hash,
  storageHash: hash, policyHash: hash, buyerId: 'buyer', authorId: 'author', versionId: 'edition' });
async function bound() { return bindSyntheticRequest(armSyntheticGrant(fresh(), now), 'order', 'attempt', 'buyer@example.invalid', () => now); }
function memory(g: Grant) {
  let value = grantSchema.parse(g); const saves: Grant[] = [];
  const ledger = new SerialGrant({ load: async () => grantSchema.parse(value), save: async next => { value = grantSchema.parse(next); saves.push(value); } });
  return { ledger, saves, value: () => value };
}
const response = (g: Grant) => ({ id: 'cs_test_synthetic', livemode: false, mode: 'payment', client_reference_id: g.orderId,
  metadata: { origin: 'MARKETPLACE', orderId: g.orderId, attemptId: g.attemptId }, currency: 'gbp', amount_total: 100, amount_subtotal: 100,
  billing_address_collection: 'required', allow_promotion_codes: false, payment_method_types: ['card'],
  automatic_tax: { enabled: false }, adaptive_pricing: { enabled: false }, total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: 0 },
  status: 'open', payment_status: 'unpaid', payment_intent: null, url: 'https://checkout.stripe.com/c/pay/cs_test_synthetic#synthetic' });
const wire = (g: Grant): WireRequest => ({ host: 'api.stripe.com', port: 443, protocol: 'https', method: 'POST',
  path: '/v1/checkout/sessions', headers: { 'Idempotency-Key': g.idempotencyKey! }, body: g.wire! });
const exchange = (raw: unknown, status = 200) => async () => ({ status, chunks: (async function* () { yield Buffer.from(JSON.stringify(raw)); })() });
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe('OFFLINE UNIT: immutable authority and synthetic transport', () => {
  it('rejects unarmed, expired, rollback-clock, self-purchase, live and extra authority', () => {
    expect(() => active(fresh(), now)).toThrow('GRANT_NOT_ACTIVE');
    const g = armSyntheticGrant(fresh(), now);
    expect(() => active(g, now - 1)).toThrow(); expect(() => active(g, now + limits.lifetimeMs)).toThrow();
    expect(() => armSyntheticGrant(g, now + 1)).toThrow('GRANT_CANNOT_REARM');
    expect(() => grantSchema.parse({ ...g, buyerId: g.authorId })).toThrow();
    expect(() => grantSchema.parse({ ...g, livemode: true })).toThrow();
    expect(() => grantSchema.parse({ ...g, production: true })).toThrow();
  });
  it('freezes bindings/counters and prohibits state regression', async () => {
    const g = await bound();
    expect(() => assertGrantTransition(g, { ...g, accountId: 'acct_other' })).toThrow();
    expect(() => assertGrantTransition(g, { ...g, expiresAt: g.expiresAt! + 1 })).toThrow();
    expect(() => assertGrantTransition(g, { ...g, orderId: 'successor' })).toThrow();
    const consumed = { ...g, calls: 1, creates: 1 as const, pending: true };
    expect(() => assertGrantTransition(consumed, g)).toThrow('GRANT_BUDGET_REGRESSION');
    const stopped = { ...consumed, stage: 'STOPPED' as const };
    expect(() => assertGrantTransition(stopped, { ...stopped, stage: 'ARMED' })).toThrow();
  });
  it('captures the real installed SDK wire without a socket', async () => {
    const g = await bound(), fields = new URLSearchParams(g.wire!);
    expect(fields.get('allowed_payment_method_types[0]')).toBe('card');
    expect(fields.has('payment_method_types[0]')).toBe(false);
    expect(fields.get('line_items[0][price_data][unit_amount]')).toBe('100');
    expect(fields.get('metadata[origin]')).toBe('MARKETPLACE');
    expect(g.wireHash).toBe(sha256(g.wire!)); expect(() => assertWire(wire(g), g)).not.toThrow();
    expect(await captureSdkWire(approvedRequest('order', 'attempt', 'buyer@example.invalid'), g.idempotencyKey!)).toMatchObject({ host: 'api.stripe.com', method: 'POST' });
  });
  it('uses fresh time for request binding, including after SDK serialization', async () => {
    await expect(bindSyntheticRequest(armSyntheticGrant(fresh(), now), 'order', 'attempt', 'buyer@example.invalid', () => now + limits.lifetimeMs)).rejects.toThrow();
    let calls = 0;
    await expect(bindSyntheticRequest(armSyntheticGrant(fresh(), now), 'order', 'attempt', 'buyer@example.invalid', () => calls++ ? now + limits.lifetimeMs : now)).rejects.toThrow();
  });
  const mutations: Partial<WireRequest>[] = [
    { host: 'other.invalid' }, { port: 80 }, { protocol: 'http' }, { path: '/v1/checkout/sessions?x=1' },
    { path: '/v1/checkout/%73essions' }, { method: 'DELETE' }, { body: 'mutated' },
    { headers: { 'Stripe-Account': 'acct_other' } }, { headers: { 'Idempotency-Key': 'changed' } },
  ];
  it.each(mutations)('rejects wire mutation %j', async mutation => { const g = await bound(); expect(() => assertWire({ ...wire(g), ...mutation }, g)).toThrow(); });
  it('blocks unknown-session discovery and binds list reads to retained financial IDs', async () => {
    const g = { ...await bound(), creates: 1, calls: 1, sessionId: 'cs_test_synthetic', intentId: 'pi_synthetic', chargeIds: ['ch_synthetic'], stage: 'BOUND' as const };
    const get = (path: string) => ({ ...wire(g), method: 'GET', body: '', headers: {}, path });
    for (const path of ['/v1/account', '/v1/checkout/sessions/cs_test_synthetic', '/v1/payment_intents/pi_synthetic', '/v1/charges?payment_intent=pi_synthetic&limit=100', '/v1/refunds?charge=ch_synthetic&limit=100&starting_after=re_previous']) expect(() => assertWire(get(path), g)).not.toThrow();
    for (const path of ['/v1/checkout/sessions', '/v1/charges?limit=100', '/v1/refunds?charge=ch_other&limit=100', '/v1/refunds?charge=ch_synthetic&limit=100&starting_after=ch_wrong', '/v1/charges?payment_intent=pi_synthetic&limit=100&limit=100']) expect(() => assertWire(get(path), g)).toThrow();
  });
  it('uses the canonical authorized route for response validation', async () => {
    const g = await bound(), m = memory(g);
    const request = { ...wire(g), method: 'GET', path: '/v1/unused/../account', headers: {}, body: '' };
    await expect(syntheticBroker(m.ledger, exchange({ id: 'acct_other' }), () => now)(request))
      .rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    expect(m.value()).toMatchObject({ stage: 'STOPPED', pending: true });
  });
  it('dispatches the authorized request snapshot after reservation persistence', async () => {
    const g = await bound(), request = wire(g); let value: Grant = g;
    const ledger = new SerialGrant({
      load: async () => value,
      save: async next => {
        value = next;
        if (next.calls === 1) {
          request.body = 'mutated-after-authorization';
          request.headers['Idempotency-Key'] = 'mutated-after-authorization';
        }
      },
    });
    const send = vi.fn(async (authorized: WireRequest) => {
      expect(authorized.body).toBe(g.wire);
      expect(authorized.headers['Idempotency-Key']).toBe(g.idempotencyKey);
      return exchange(response(g))();
    });
    await syntheticBroker(ledger, send, () => now)(request);
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('does not dispatch when the grant expires while the reservation is being saved', async () => {
    const g = await bound(); let value: Grant = g, current = now, saves = 0;
    const ledger = new SerialGrant({
      load: async () => value,
      save: async next => {
        value = next;
        if (++saves === 1) current = now + limits.lifetimeMs;
      },
    });
    const send = vi.fn(exchange(response(g)));
    await expect(syntheticBroker(ledger, send, () => current)(wire(g)))
      .rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    expect(send).not.toHaveBeenCalled();
    expect(value).toMatchObject({ stage: 'STOPPED', pending: true });
  });
  it('rejects null financial reads and retains charge IDs from scoped charge lists', async () => {
    const g = { ...await bound(), creates: 1, calls: 1, sessionId: 'cs_test_synthetic', intentId: 'pi_synthetic',
      chargeIds: ['ch_synthetic'], stage: 'BOUND' as const };
    const chargeRequest = { ...wire(g), method: 'GET', path: '/v1/charges/ch_synthetic', headers: {}, body: '' };
    const failed = memory(g);
    await expect(syntheticBroker(failed.ledger, exchange(null), () => now)(chargeRequest))
      .rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    expect(failed.value()).toMatchObject({ stage: 'STOPPED', pending: true });

    const listGrant = { ...g, chargeIds: [] as string[] }, m = memory(listGrant);
    const listRequest = { ...wire(g), method: 'GET', path: '/v1/charges?payment_intent=pi_synthetic&limit=100', headers: {}, body: '' };
    await syntheticBroker(m.ledger, exchange({ object: 'list', data: [{ object: 'charge', id: 'ch_new', livemode: false, payment_intent: 'pi_synthetic' }], has_more: false }), () => now)(listRequest);
    expect(m.value().chargeIds).toEqual(['ch_new']);
    await expect(syntheticBroker(memory(listGrant).ledger, exchange({ object: 'list', data: [{ object: 'charge', id: 'ch_other', livemode: false, payment_intent: 'pi_other' }], has_more: false }), () => now)(listRequest))
      .rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
  });
  it('cannot reuse a create after completion persistence commits but reports failure', async () => {
    const g = await bound(); let value: Grant = g, saves = 0;
    const ledger = new SerialGrant({
      load: async () => value,
      save: async next => {
        value = next;
        if (++saves === 2) throw new Error('disk');
      },
    });
    const send = vi.fn(exchange(response(g)));
    await expect(syntheticBroker(ledger, send, () => now)(wire(g))).rejects.toThrow('JOURNAL_UNCONFIRMED');
    expect(send).toHaveBeenCalledTimes(1);
    const retry = syntheticBroker(new SerialGrant({ load: async () => value, save: async next => { value = next; } }), send, () => now);
    await expect(retry(wire(g))).rejects.toThrow('CREATE_NOT_AUTHORIZED');
    expect(send).toHaveBeenCalledTimes(1);
  });
  it('durably reserves before dispatch and releases only a bound response', async () => {
    const g = await bound(), m = memory(g);
    const broker = syntheticBroker(m.ledger, async () => { expect(m.value()).toMatchObject({ creates: 1, pending: true }); return exchange(response(g))(); }, () => now);
    await broker(wire(g)); expect(m.value()).toMatchObject({ sessionId: 'cs_test_synthetic', pending: false, stage: 'BOUND' });
    expect(m.saves).toHaveLength(2);
    await expect(broker(wire(g))).rejects.toThrow('CREATE_NOT_AUTHORIZED');
  });
  it('serializes concurrent sole-create reservations', async () => {
    const g = await bound(), m = memory(g), send = vi.fn(exchange(response(g)));
    const broker = syntheticBroker(m.ledger, send, () => now);
    const results = await Promise.allSettled([broker(wire(g)), broker(wire(g))]);
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected']); expect(send).toHaveBeenCalledTimes(1);
  });
  it.each([400, 403, 500])('HTTP %i consumes the grant without replay/restart authority', async status => {
    const g = await bound(), m = memory(g);
    await expect(syntheticBroker(m.ledger, exchange({}, status), () => now)(wire(g))).rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    expect(m.value()).toMatchObject({ creates: 1, pending: true, stage: 'STOPPED' });
    await expect(syntheticBroker(memory(m.value()).ledger, exchange(response(g)), () => now)(wire(g))).rejects.toThrow();
  });
  it('a timeout cannot publish late success from an abort-ignoring response', async () => {
    const g = await bound(), m = memory(g); vi.useFakeTimers();
    let complete!: (r: Awaited<ReturnType<ReturnType<typeof exchange>>>) => void;
    const broker = syntheticBroker(m.ledger, () => new Promise(resolve => { complete = resolve; }), () => now);
    const attempt = broker(wire(g)); const rejected = expect(attempt).rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    await vi.advanceTimersByTimeAsync(limits.requestMs + 1); await rejected;
    complete(await exchange(response(g))()); await vi.advanceTimersByTimeAsync(1);
    expect(m.saves).toHaveLength(2); expect(m.value()).toMatchObject({ stage: 'STOPPED', sessionId: null, creates: 1 });
  });
  it('fails closed on reservation durability failure without dispatch', async () => {
    const g = await bound(), send = vi.fn(exchange(response(g)));
    const ledger = new SerialGrant({ load: async () => g, save: async () => { throw new Error('disk'); } });
    await expect(syntheticBroker(ledger, send, () => now)(wire(g))).rejects.toThrow('JOURNAL_UNCONFIRMED');
    await expect(syntheticBroker(ledger, send, () => now)(wire(g))).rejects.toThrow('JOURNAL_UNCONFIRMED'); expect(send).not.toHaveBeenCalled();
  });
  it('enforces read-call and full response budgets', async () => {
    const g = await bound(), request = { ...wire(g), method: 'GET', path: '/v1/account', headers: {}, body: '' };
    await expect(syntheticBroker(memory({ ...g, calls: limits.calls }).ledger, exchange({ id: g.accountId }), () => now)(request)).rejects.toThrow('PROVIDER_BUDGET_EXHAUSTED');
    const send = async () => ({ status: 200, chunks: (async function* () { yield Buffer.alloc(limits.responseBytes + 1); })() });
    const m = memory(g); await expect(syntheticBroker(m.ledger, send, () => now)(request)).rejects.toThrow('PROVIDER_REQUEST_UNCONFIRMED');
    expect(m.value().stage).toBe('STOPPED');
  });
  it.each([{ livemode: true }, { amount_total: 101 }, { currency: 'usd' }, { payment_method_types: ['card', 'link'] },
    { billing_address_collection: 'auto' }, { total_details: null }, { url: 'https://checkout.stripe.com/c/pay/cs_test_syntheticevil' },
    { url: 'https://checkout.stripe.com.evil.invalid/c/pay/cs_test_synthetic' }])('refuses session contract mismatch %j', async mutation => {
    const g = await bound(); expect(() => validateSession({ ...response(g), ...mutation }, g, true)).toThrow();
  });
  it('cannot activate the Phase A SDK with any credential', async () => {
    for (const key of ['rk_test_synthetic', 'sk_test_synthetic', 'rk_live_synthetic', 'sk_live_synthetic']) {
      const sdk = new Stripe(key, { httpClient: createRehearsalStripeClient(), maxNetworkRetries: 0, telemetry: false });
      await expect(sdk.checkout.sessions.create({ mode: 'payment' })).rejects.toMatchObject({ type: 'StripeConnectionError' });
    }
  });
  it('rejects zero-inode, replaced, or multiply-linked files', () => {
    expect(sameFile({ ino: 1, dev: 1, nlink: 1 }, { ino: 1, dev: 1, nlink: 1 })).toBe(true);
    for (const b of [{ ino: 0, dev: 1, nlink: 1 }, { ino: 2, dev: 1, nlink: 1 }, { ino: 1, dev: 1, nlink: 2 }]) expect(sameFile({ ino: 1, dev: 1, nlink: 1 }, b)).toBe(false);
  });
  // Every ACL verification and repair on this path spawns a real powershell.exe,
  // and the journey performs fourteen of them: two in this body, three while
  // opening the journal, seven inside save() and two inside load(). Idle, that is
  // about 0.4s per spawn (6.1s measured for this whole test), but under the full
  // unit lane's own parallel load a single spawn was observed exceeding journal.mts's
  // previous 5000ms cap and refusing a custody file that was in fact correctly
  // protected, with the failing call moving between spawns from run to run.
  // journal.mts now caps each spawn at POWERSHELL_TIMEOUT_MS, so this outer budget
  // is set above the worst-case sum of those inner caps (14 x 20000ms = 280s): a
  // genuinely hung PowerShell still refuses through the inner cap rather than
  // exhausting this one. No assertion is relaxed.
  it.runIf(process.platform === 'win32')('creates protected journal files before writing and replaces them with a durable Windows rename', async () => {
    const directory = await mkdtemp(resolve(tmpdir(), 'titchybook-journal-')), path = resolve(directory, 'grant.json');
    try {
      protectOwnerOnlyAcl(directory);
      await writeFile(path, JSON.stringify(fresh()), { mode: 0o600 });
      protectOwnerOnlyAcl(path);
      const journal = await openPrivateJournal(path);
      try {
        const armed = armSyntheticGrant(fresh(), now);
        await journal.store.save(armed);
        expect(await journal.store.load()).toEqual(armed);
      } finally { await journal.close(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  }, 300_000);
});

describe('OFFLINE UNIT: TEST-TRUST / fixture storage', () => {
  it('verifies genuine synthetic custody and receipt signatures for digital only', () => {
    const fixture = signedSyntheticTrust(runId, now, hash), authority = verifyReadinessDeploymentInput(fixture.input, now)!;
    expect(authority).not.toBeNull(); expect(authority.expected.PHYSICAL_SALES).toBeUndefined();
    expect(evaluateScopedReadiness(fixture.bundle, fixture.input.expected[0], authority.trust, now).ready).toBe(true);
    expect(Object.isFrozen(fixture.input.registry.body.keys)).toBe(true);
    expect(JSON.stringify(fixture)).not.toMatch(/privateKey|BEGIN PRIVATE/);
    expect(loadReadinessDeploymentAuthority(now)).toBeNull();
  });
  it('rejects signatures, expiry, release/policy mutation and revocation', () => {
    const f = signedSyntheticTrust(runId, now, hash), a = verifyReadinessDeploymentInput(f.input, now)!;
    const altered = JSON.parse(JSON.stringify(f.input)); altered.registry.body.revision++;
    expect(verifyReadinessDeploymentInput(altered, now)).toBeNull();
    expect(verifyReadinessDeploymentInput(f.input, now + limits.lifetimeMs)).toBeNull();
    expect(evaluateScopedReadiness({ ...f.bundle, revokedLaunchApprovalIds: [f.bundle.launch.id] }, f.input.expected[0], a.trust, now).ready).toBe(false);
    expect(evaluateScopedReadiness(f.bundle, { ...f.input.expected[0], releaseDigest: sha256('other') }, a.trust, now).ready).toBe(false);
    const b = JSON.parse(JSON.stringify(f.bundle)); b.receipt.signature = 'A'.repeat(86);
    expect(evaluateScopedReadiness(b, f.input.expected[0], a.trust, now).ready).toBe(false);
  });
  it('synthetic economic components match real pricing fingerprints', () => {
    const policies = digitalPolicyContents(), vector = pricingDependencyVector(sandboxPricing(), ['DIGITAL']);
    for (const ref of vector.references) expect(policies[ref.kind]).toEqual({ componentDigests: [ref.componentDigest] });
  });
  // Real bcrypt identities plus two synthetic PDFs: CPU-bound, so the budget
  // bounds a hang rather than a loaded run. Under full-suite parallel load a
  // starved worker exceeds the 5000ms default; no assertion is relaxed.
  it('generates genuine bounded geometry and distinct bcrypt identities in memory', { timeout: 60000 }, async () => {
    for (const kind of ['print', 'reading'] as const) { const pdf = await syntheticPdf(kind); expect(pdf.sha256).toBe(sha256(pdf.bytes)); expect(pdf.inspection.pageCount).toBeGreaterThan(0); }
    const identities = await syntheticIdentities(); expect(new Set(identities.map(i => i.password)).size).toBe(4);
    for (const identity of identities) expect(await compare(identity.password, identity.passwordHash)).toBe(true);
    expect(identities.filter(i => i.role === 'ADMIN')).toHaveLength(1);
  });
  it('exercises real S3 SDK PUT/HEAD/GET serialization through sealed in-process bytes', async () => {
    const handler = new FixtureStorage(), sdk = new S3Client({ region: 'us-east-1', endpoint: 'https://fixture-storage.invalid', forcePathStyle: true,
      credentials: { accessKeyId: 'test-only', secretAccessKey: 'test-only' }, requestHandler: handler, maxAttempts: 1 });
    const bytes = (await syntheticPdf('reading')).bytes, key = `publications/root/reading/${sha256(bytes)}`;
    const put = () => sdk.send(new PutObjectCommand({ Bucket: 'test-only', Key: key, Body: bytes, ContentType: 'application/pdf', IfNoneMatch: '*', ChecksumSHA256: Buffer.from(sha256(bytes), 'hex').toString('base64') }));
    const created = await put(); await expect(put()).rejects.toThrow();
    const manifest = handler.seal(); expect(Object.isFrozen(manifest[0])).toBe(true);
    const head = await sdk.send(new HeadObjectCommand({ Bucket: 'test-only', Key: key, VersionId: created.VersionId }));
    expect(head.ContentLength).toBe(bytes.length); expect(head.ETag).toBe(manifest[0].etag);
    const get = await sdk.send(new GetObjectCommand({ Bucket: 'test-only', Key: key, VersionId: created.VersionId, IfMatch: head.ETag }));
    expect(sha256(await get.Body!.transformToByteArray())).toBe(sha256(bytes));
    await expect(sdk.send(new GetObjectCommand({ Bucket: 'test-only', Key: key, VersionId: 'wrong' }))).rejects.toThrow();
    await expect(sdk.send(new GetObjectCommand({ Bucket: 'test-only', Key: key }))).rejects.toThrow('SEALED_STORAGE_IDENTITY_REQUIRED');
    await expect(put()).rejects.toThrow('STORAGE_WRITE_NOT_AUTHORIZED'); sdk.destroy();
  });
  it.each(['/test-only/../secret', '/test-only/publications/root/reading/%61', '/another/key'])('refuses fixture path escape %s', async path => {
    await expect(new FixtureStorage().handle(new HttpRequest({ hostname: 'fixture-storage.invalid', protocol: 'https:', method: 'GET', path }))).rejects.toThrow();
  });
  it('default runtime storage has no fixture publication or write authority', async () => {
    expect(createRehearsalStorageHandler().seal()).toEqual([]);
    await expect(createRehearsalStorageHandler().handle(new HttpRequest({ hostname: 'fixture-storage.invalid', protocol: 'https:', method: 'PUT', path: `/test-only/publications/root/reading/${hash}` }))).rejects.toThrow();
  });
});

const scope: IngressScope = { buyerId: 'buyer', actorIds: ['buyer', 'author', 'outsider', 'admin'], slug: 'synthetic-book', listingId: 'listing', versionId: 'edition', quoteId: 'quote', orderId: 'order', purchaseId: 'purchase', staticPaths: [] };
function ingress(target: string, method = 'GET', raw = '', extraHeaders: string[] = []): IngressRequest {
  return { target, method, body: Buffer.from(raw), rawHeaders: ['Host', '127.0.0.1:3107', ...(method === 'POST' ? ['Origin', 'http://127.0.0.1:3107'] : []), ...extraHeaders] };
}
describe('OFFLINE UNIT: ingress, signed delivery and evidence boundaries', () => {
  it.each(['/api/admin/marketplace', '/api/orders/other/pay', '/api/orders/order/cancel', '/api/production/run', '/register', '//evil.invalid/shop', '/shop%2fadmin', '/shop?unknown=1'])('denies unapproved ingress %s', path => { expect(() => inspectIngress(ingress(path), scope, 'buyer')).toThrow(); });
  it.each([['Host', 'evil.invalid'], ['Origin', 'https://evil.invalid'], ['X-Forwarded-Host', 'evil.invalid'], ['Authorization', 'Bearer synthetic'], ['Transfer-Encoding', 'chunked']])('denies spoofed header %s', (name, value) => { expect(() => inspectIngress(ingress('/shop', 'GET', '', [name, value]), scope, 'buyer')).toThrow(); });
  it('preserves real NextAuth paths and delegates purchased-role denial to the app', () => {
    expect(inspectIngress(ingress('/api/auth/csrf'), scope, null).category).toBe('REAL_NEXTAUTH');
    expect(inspectIngress(ingress('/api/auth/callback/credentials', 'POST', 'synthetic', ['Content-Type', 'application/x-www-form-urlencoded']), scope, null).category).toBe('REAL_NEXTAUTH');
    for (const actor of [...scope.actorIds, null]) expect(inspectIngress(ingress('/api/purchases/purchase/downloads?kind=reading'), scope, actor).category).toBe('REAL_PURCHASE_AUTHORIZATION');
    expect(() => inspectIngress(ingress('/api/orders/order/pay', 'POST'), scope, 'author')).toThrow();
    expect(inspectIngress(ingress('/api/orders/order/pay', 'POST'), scope, 'buyer').category).toBe('REAL_PAYMENT_ISSUANCE');
  });
  it('prevents another accepted order, physical basket and forged length', () => {
    const raw = JSON.stringify({ quoteId: 'quote', requestKey: 'synthetic_request_key', acceptTerms: true, licenseVersion: 'personal-use-v1' });
    expect(() => inspectIngress(ingress('/api/marketplace/checkout', 'POST', raw, ['Content-Type', 'application/json']), scope, 'buyer')).toThrow('INGRESS_ACCEPTANCE_FORBIDDEN');
    const basket = JSON.stringify({ version: 1, lines: [{ listingId: 'listing', versionId: 'edition', format: 'PHYSICAL', quantity: 1 }] });
    expect(() => inspectIngress(ingress('/api/shop/basket', 'POST', basket, ['Content-Type', 'application/json']), scope, 'buyer')).toThrow();
    expect(() => inspectIngress(ingress('/shop', 'GET', '', ['Content-Length', '1']), scope, null)).toThrow();
  });
  it('validates synthetic Stripe signatures and permits only one local replay', async () => {
    const g = { ...await bound(), creates: 1, calls: 1, sessionId: 'cs_test_synthetic', stage: 'BOUND' as const }, m = memory(g);
    const event = { id: 'evt_synthetic', type: 'checkout.session.completed', livemode: false, data: { object: response(g) } };
    const bytes = Buffer.from(JSON.stringify(event)), secret = 'whsec_syntheticunitonly';
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: bytes.toString(), secret, timestamp: Math.floor(now / 1000) });
    const boundary = new SignedDeliveryBoundary(m.ledger, () => now);
    expect((await boundary.accept(bytes, signature, secret)).bytes.equals(bytes)).toBe(true);
    expect((await boundary.replay(secret)).evidence).toBe('LOCAL AUTHENTIC-DELIVERY REPLAY');
    expect(m.value().deliveries).toBe(2); expect(() => boundary.replay(secret)).toThrow();
    await expect(boundary.accept(Buffer.from('{}'), signature, secret)).rejects.toThrow(); boundary.stop();
  });
  it('rejects a correctly signed delivery outside the timestamp tolerance', async () => {
    const g = { ...await bound(), creates: 1, calls: 1, sessionId: 'cs_test_synthetic', stage: 'BOUND' as const }, m = memory(g);
    const event = { id: 'evt_stale', type: 'checkout.session.completed', livemode: false, data: { object: response(g) } };
    const bytes = Buffer.from(JSON.stringify(event)), secret = 'whsec_syntheticunitonly';
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: bytes.toString(), secret, timestamp: Math.floor(now / 1000) - 301 });
    await expect(new SignedDeliveryBoundary(m.ledger, () => now).accept(bytes, signature, secret))
      .rejects.toThrow('Timestamp outside the tolerance zone');
    expect(m.value().deliveries).toBe(0);
  });
  it('retains and returns only the verified bytes when caller buffers mutate during save', async () => {
    const g = { ...await bound(), creates: 1, calls: 1, sessionId: 'cs_test_synthetic', stage: 'BOUND' as const };
    const event = { id: 'evt_immutable', type: 'checkout.session.completed', livemode: false, data: { object: response(g) } };
    const bytes = Buffer.from(JSON.stringify(event)), supplied = Buffer.from(bytes), secret = 'whsec_syntheticunitonly';
    const signature = Stripe.webhooks.generateTestHeaderString({ payload: bytes.toString(), secret, timestamp: Math.floor(now / 1000) });
    let value: Grant = g;
    const ledger = new SerialGrant({
      load: async () => value,
      save: async next => { value = next; supplied.fill(0); },
    });
    const boundary = new SignedDeliveryBoundary(ledger, () => now);
    const accepted = await boundary.accept(supplied, signature, secret);
    expect(accepted.bytes.equals(bytes)).toBe(true);
    accepted.bytes.fill(0);
    const replayed = await boundary.replay(secret);
    expect(replayed.bytes.equals(bytes)).toBe(true);
    expect(value.deliveries).toBe(2);
    boundary.stop();
  });
  it('redacts private fields and refuses qualification without evidence', async () => {
    const g = await bound(), evidence = JSON.stringify(minimizedGrantEvidence(g));
    expect(evidence).not.toContain('customer_email'); expect(evidence).not.toContain('buyer@example'); expect(evidence).not.toContain('checkout.stripe.com');
    expect(redactDiagnostic('rk_test_synthetic whsec_synthetic cs_test_synthetic https://checkout.stripe.com/private buyer@example.invalid')).toBe('[REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED]');
    expect(phaseAReportSchema.safeParse({ buildQualified: true }).success).toBe(false);
  });
});

describe('OFFLINE UNIT: copy, exact patches, environment and native guard', () => {
  it.each(['.env', '.env.local', '.git/config', '../src/auth.ts', 'src/../auth.ts', 'test-results/stripe-unpaid/grant.json', 'prisma/schema.prisma', 'tests/fixtures/marketplace-pricing.ts', 'README.md'])('excludes %s', path => { expect(permittedCopy(path)).toBe(false); });
  it('applies exactly five substitution areas and refuses patch drift', async () => {
    const files = ['src/lib/marketplace/readiness.ts', 'src/lib/marketplace/readiness-deployment.ts', 'src/lib/stripe.ts', 'src/lib/s3.ts'];
    const areas: string[] = [];
    for (const file of files) { const source = await readFile(resolve(file), 'utf8'); const patch = patchSource(file, source); areas.push(...patch.areas); expect(() => patchSource(file, patch.source)).toThrow(); }
    expect(areas.sort()).toEqual([...patchAreas].sort()); expect(runtimeSource).toContain('return null');
  });
  it('drops inherited secrets/loaders/proxies and pins an unreachable database', () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'rk_live_synthetic'); vi.stubEnv('NODE_OPTIONS', '--require attacker'); vi.stubEnv('HTTPS_PROXY', 'http://evil.invalid');
    const env = buildEnvironment(process.cwd()); expect(env.STRIPE_SECRET_KEY).toBe(''); expect(env.HTTPS_PROXY).toBe('');
    expect(env.DATABASE_URL).toBe('postgresql://127.0.0.1:1/isolated_unit_test'); expect(env.NODE_OPTIONS).not.toContain('attacker'); expect(env.NODE_OPTIONS).toContain('offline-network-guard.mjs');
  });
  it('blocks TCP/fetch/DNS/native engines in a guarded child before dispatch', () => {
    const env = buildEnvironment(process.cwd());
    const script = "import net from 'node:net';import dns from 'node:dns';let n=0;for(const f of [()=>net.connect(1,'127.0.0.1'),()=>dns.lookup('localhost'),()=>process.dlopen({},'query_engine.node')]){try{f()}catch(e){if(e.code?.startsWith('OFFLINE_'))n++}}try{await fetch('https://api.stripe.com')}catch(e){if(e.code==='OFFLINE_SOCKET_FORBIDDEN')n++}console.log(n);";
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 60000 });
    expect(result.status).toBe(0); expect(result.stdout.trim()).toBe('4');
  });
  it('the base runner cannot select a developer DB through environment fallback', () => { expect(offlineTestEnvironment().TEST_DATABASE_URL).toBe(''); });
});
