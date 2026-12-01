import assert from 'node:assert/strict';
import { PrismaClient, type Prisma, type OrderItemFormat } from '@prisma/client';
import { syntheticMarketplaceOrder } from './marketplace-orders';
import { syntheticMarketplacePricing } from './marketplace-pricing';
import { suspendMarketplaceCheckout } from '../../src/lib/marketplace/checkout-shutdown-fence';
import { previewShutdownExpiry, reserveShutdownExpiry } from '../../src/lib/marketplace/checkout-shutdown-expiry';
import { requestCheckoutShutdownResumption, reviewCheckoutShutdownIncident } from '../../src/lib/marketplace/checkout-shutdown-incident-review';

const admin = 'shutdown-admin', buyer = 'shutdown-buyer', accountId = 'acct_synthetic_shutdown';
const hash = 'a'.repeat(64);
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
const txOptions = { timeout: 30_000, isolationLevel: 'ReadCommitted' as const };
async function assertTarget(db: PrismaClient) {
  const [row] = await db.$queryRaw<Array<{ name: string; role: string }>>`SELECT current_database() AS name, current_setting('session_replication_role') AS role`;
  assert.ok(['shutdown_source_test', 'shutdown_restored_test'].includes(row.name));
  assert.equal(row.role, 'origin');
}

/** Historical-shaped rows only. The runner has already verified sole ownership
 * of a fresh isolated container. The legacy commerce CHECK is restored NOT VALID
 * (new rows still fail); replica mode is transaction-local to fixture loading.
 * This does not test commercial acceptance, readiness, or canonical payment. */
export async function seedShutdownHistory(db: PrismaClient) {
  await assertTarget(db);
  assert.equal(await db.user.count(), 0);
  const fences = await db.$queryRaw<Array<{ incidentGeneration: bigint | null }>>`SELECT "incidentGeneration" FROM "CheckoutShutdownFence"`;
  assert.equal(fences.length, 2);
  assert.ok(fences.every(row => row.incidentGeneration === null));
  await db.$transaction(async tx => {
    await tx.$executeRawUnsafe('ALTER TABLE "Order" DROP CONSTRAINT "Order_marketplace_not_yet_enabled"');
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
    await tx.user.createMany({ data: [
      { id: admin, email: 'shutdown-admin@example.invalid', passwordHash: 'not-a-login-password', role: 'ADMIN' },
      { id: buyer, email: 'shutdown-buyer@example.invalid', passwordHash: 'not-a-login-password', name: 'Émilie' },
    ] });
    const source = await tx.submission.create({ data: { id: 'shutdown-source', userId: admin, mode: 'EDITOR', status: 'APPROVED', title: 'Synthetic historical edition' } });
    const version = await tx.publicationVersion.create({ data: { id: 'moon-edition', rootSubmissionId: source.id, sourceSubmissionId: source.id,
      sourceRevision: 1, edition: 1, authorId: admin, approvalKind: 'IMPORTED_UNKNOWN', sourceSnapshot: {},
      printSourceKey: 'synthetic/master.pdf', sourceDigest: hash } });
    await tx.publicationArtifact.create({ data: { id: 'private-print-artifact', versionId: version.id, kind: 'PRINT',
      storageKey: `publications/${version.id}/print/${hash}`, storageVersionId: 'synthetic-v1', sha256: hash, byteLength: 100,
      contentType: 'application/pdf', pageCount: 1, widthPt: 841.89, heightPt: 595.28 } });
    await tx.marketplaceListing.create({ data: { id: 'moon-listing', rootSubmissionId: source.id, authorId: admin, versionId: version.id,
      slug: 'shutdown-synthetic', title: 'Synthetic historical listing', description: '', tags: [], physicalEnabled: true, digitalEnabled: true } });
    const configuration = syntheticMarketplacePricing();
    await tx.pricingProfile.create({ data: { id: 'shutdown-profile', name: 'Synthetic only', draft: { configuration } } });
    await tx.pricingProfileVersion.create({ data: { id: 'shutdown-pricing', profileId: 'shutdown-profile', number: 1,
      sourceRevision: 1, name: 'Synthetic only', configuration: json(configuration), configurationDigest: hash,
      kind: 'STANDARD', approvedById: admin, evidenceReference: 'Synthetic historical shape; not pricing authority' } });
    for (const key of ['open', 'physical', 'foreign', 'prepared', 'late', 'recover', 'held', 'permanent', 'unknown', 'fresh']) {
      const sample = syntheticMarketplaceOrder(false, false);
      const { items, user, submission, vaultEntries, ...order } = sample;
      void user; void submission; void vaultEntries;
      const formats: OrderItemFormat[] = key === 'physical' ? ['PHYSICAL'] : key === 'prepared' ? ['DIGITAL'] : ['DIGITAL', 'PHYSICAL'];
      const orderId = `shutdown-${key}`;
      const input = { basket: { version: 1, lines: formats.map(format => ({ listingId: 'moon-listing', versionId: 'moon-edition', format, quantity: 1 })) } };
      await tx.checkoutQuote.create({ data: { id: `quote-${key}`, buyerId: buyer, profileVersionId: 'shutdown-pricing', controlRevision: 0,
        input, inputDigest: hash, snapshot: json(order.quoteSnapshot), snapshotDigest: hash, chargePence: order.expectedMinorAmount!,
        evaluatedAt: order.createdAt, expiresAt: new Date(order.createdAt.getTime() + 600_000) } });
      await tx.order.create({ data: { ...order, id: orderId, userId: buyer, checkoutQuoteId: `quote-${key}`,
        requestKey: `synthetic-request-${key}`, requestDigest: hash, stripeSessionId: ['prepared', 'late', 'unknown', 'fresh'].includes(key) ? null : `cs_${key}`,
        itemsSealedAt: key === 'unknown' ? null : order.itemsSealedAt, paymentHold: key === 'held', manualSettlement: undefined,
        quoteSnapshot: json(order.quoteSnapshot), paymentSummary: json(order.paymentSummary),
        shippingSnapshot: json(order.shippingSnapshot), licenseSnapshot: json(order.licenseSnapshot) } });
      if (key !== 'unknown') for (const item of items.filter(item => formats.includes(item.format))) {
        await tx.orderItem.create({ data: { ...item, id: `item-${key}-${item.format}`, orderId, authorId: admin,
          pricingSnapshot: json(item.pricingSnapshot), productSnapshot: json(item.productSnapshot) } });
      }
      if (['unknown', 'fresh'].includes(key)) continue;
      const attemptId = `attempt-${key}`;
      const providerRequest = { mode: 'payment', client_reference_id: orderId, metadata: { origin: 'MARKETPLACE', orderId, attemptId },
        line_items: [{ price_data: { currency: 'gbp', unit_amount: order.expectedMinorAmount }, quantity: 1 }] };
      await tx.paymentAttempt.create({ data: { id: attemptId, orderId, sequence: 1, idempotencyKey: `synthetic-${key}`,
        expectedMinorAmount: order.expectedMinorAmount!, currency: 'GBP', livemode: false,
        providerAccountId: key === 'prepared' ? null : key === 'foreign' ? 'acct_foreign' : accountId,
        requestStartedAt: key === 'prepared' ? null : new Date('2026-01-01T00:00:00Z'),
        sessionId: ['prepared', 'late'].includes(key) ? null : `cs_${key}`,
        status: key === 'prepared' ? 'PREPARED' : key === 'late' ? 'AMBIGUOUS' : 'OPEN', providerRequest } });
      if (key !== 'prepared') {
        const [digest] = await tx.$queryRaw<Array<{ value: string }>>`SELECT "marketplace_checkout_request_digest"(${JSON.stringify(providerRequest)}::jsonb) AS value`;
        await tx.paymentAttemptDispatch.create({ data: { id: `dispatch-${key}`, attemptId, requestDigest: digest.value,
          providerAccountId: key === 'foreign' ? 'acct_foreign' : accountId, livemode: false, initialRequest: true } });
        if (key !== 'late') await tx.paymentAttemptDispatchResult.create({ data: { id: `dispatch-result-${key}`,
          dispatchId: `dispatch-${key}`, outcome: 'OBSERVED', sessionId: `cs_${key}` } });
      }
    }
    await tx.checkoutCancellationRequest.create({ data: { id: 'permanent-request', orderId: 'shutdown-permanent', operatorId: admin,
      requestKey: 'synthetic-permanent-key', payloadDigest: hash, reason: 'Synthetic permanent recovery fence', orderRevision: 0, attemptSnapshot: [] } });
    await tx.$executeRawUnsafe("SET LOCAL session_replication_role = origin");
    await tx.$executeRawUnsafe('ALTER TABLE "Order" ADD CONSTRAINT "Order_marketplace_not_yet_enabled" CHECK ("origin" = \'LEGACY_PRINT\') NOT VALID');
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
  }, txOptions);
  await assertTarget(db);
}

async function rejected(db: PrismaClient, work: (tx: Prisma.TransactionClient) => Promise<unknown>, match: RegExp) {
  await assert.rejects(db.$transaction(work, txOptions), match);
}
async function absent(db: PrismaClient, table: string, id: string) {
  assert.ok(['CheckoutShutdownIncident', 'CheckoutShutdownExpiryReservation', 'CheckoutShutdownExpiryRun', 'CheckoutShutdownResumptionRequest',
    'CheckoutQuote', 'Order', 'PaymentAttempt', 'PaymentAttemptDispatch'].includes(table));
  const [row] = await db.$queryRawUnsafe<Array<{ count: bigint }>>(`SELECT count(*) FROM "${table}" WHERE "id" = $1`, id);
  assert.equal(row.count, BigInt(0), 'Rejected row must be absent in an independent committed read');
}
const suspension = (formats: OrderItemFormat[]) => ({ requestKey: `shutdown-${formats.join('-')}`, reason: 'Synthetic shutdown qualification', accountId, livemode: false, formats });
const review = (db: PrismaClient, incidentId: string) => db.$transaction(tx => reviewCheckoutShutdownIncident(tx, admin, { incidentId }), txOptions);

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
async function waitForLock(db: PrismaClient, pid: number) {
  const deadline = performance.now() + 10_000;
  while (performance.now() < deadline) {
    const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = ${pid}`;
    if (row?.waiting) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail('Expected a PostgreSQL lock wait on a distinct backend');
}

export async function qualifyShutdown(db: PrismaClient, url: string) {
  await assertTarget(db);
  const other = new PrismaClient({ datasources: { db: { url } } });
  let digital: Awaited<ReturnType<typeof suspendMarketplaceCheckout>>;
  const connectionPids: number[] = [];
  try {
    await rejected(db, tx => suspendMarketplaceCheckout(tx, buyer, suspension(['DIGITAL'])), /administrator/);
    await rejected(db, tx => tx.$executeRaw`INSERT INTO "CheckoutShutdownIncident" ("id", "operatorId", "requestKey", "reason", "providerAccountId", "livemode", "formats")
      VALUES ('invalid-formats', ${admin}, 'invalid-formats', 'Synthetic', ${accountId}, false, ARRAY[]::"OrderItemFormat"[])`, /verified basket formats/);
    await absent(db, 'CheckoutShutdownIncident', 'invalid-formats');
    const locked = deferred<void>(), release = deferred<void>(), contenderPid = deferred<number>();
    const holder = db.$transaction(async tx => {
      const [pid] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      connectionPids.push(pid.pid);
      await tx.$queryRaw`SELECT "format" FROM "CheckoutShutdownFence" WHERE "format" = 'DIGITAL' FOR SHARE`;
      locked.resolve(); await release.promise;
    }, txOptions);
    await locked.promise;
    const contender = other.$transaction(async tx => {
      const [pid] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      contenderPid.resolve(pid.pid);
      return suspendMarketplaceCheckout(tx, admin, suspension(['DIGITAL']));
    }, txOptions);
    try { const pid = await contenderPid.promise; connectionPids.push(pid); await waitForLock(db, pid); }
    finally { release.resolve(); }
    await holder; digital = await contender;
    assert.notEqual(connectionPids[0], connectionPids[1]);
    const rrReady = deferred<void>(), rrRelease = deferred<void>();
    const stale = db.$transaction(async tx => {
      await tx.$queryRaw`SELECT "format" FROM "CheckoutShutdownFence"`;
      rrReady.resolve(); await rrRelease.promise;
      await tx.$queryRaw`SELECT "require_checkout_shutdown_open"(ARRAY['PHYSICAL'])`;
    }, { ...txOptions, isolationLevel: 'RepeatableRead' });
    const staleFailure = assert.rejects(stale, /serialize|serialization|40001/i);
    await rrReady.promise;
    try { await other.$transaction(tx => suspendMarketplaceCheckout(tx, admin, suspension(['PHYSICAL'])), txOptions); }
    finally { rrRelease.resolve(); }
    await staleFailure;
  } finally { await other.$disconnect(); }
  const replay = await db.$transaction(tx => suspendMarketplaceCheckout(tx, admin, suspension(['DIGITAL'])), txOptions);
  assert.equal(replay.incidentId, digital.incidentId); assert.equal(replay.created, false);
  await rejected(db, tx => suspendMarketplaceCheckout(tx, admin, { ...suspension(['DIGITAL']), reason: 'Conflicting request' }), /different request/);
  const first = await review(db, digital.incidentId);
  assert.equal(first.localCounts.orders, 9); // Physical-only basket excluded; mixed and unknown retained.
  assert.equal(first.localCounts.attempts, 7);
  assert.equal(first.localCounts.identityReviewAttempts, 2);
  assert.equal(first.localCounts.permanentCancellationOrders, 1);
  assert.equal(first.localCounts.unclassifiedOrders, 1);
  assert.equal(first.resumptionAuthorized, false);
  assert.ok(first.basisDigest);
  await verifyAdmissionBlocked(db);

  const reserve = async (key: string) => {
    const preview = await db.$transaction(tx => previewShutdownExpiry(tx, admin, { incidentId: digital.incidentId, attemptId: `attempt-${key}` }), txOptions);
    assert.equal(preview.executionAuthorized, false);
    const choice = { incidentId: digital.incidentId, attemptId: preview.attemptId, requestKey: `reserve-${key}`, confirmedCount: 1 as const,
      accountId, livemode: false, formats: preview.formats, sessionId: preview.sessionId, basisDigest: preview.basisDigest };
    const receipt = await db.$transaction(tx => reserveShutdownExpiry(tx, admin, choice), txOptions);
    assert.equal(receipt.executionAuthorized, false);
    assert.equal((await db.$transaction(tx => reserveShutdownExpiry(tx, admin, choice), txOptions)).created, false);
    return { choice, receipt };
  };
  for (const key of ['foreign', 'held', 'permanent', 'late']) {
    await rejected(db, tx => previewShutdownExpiry(tx, admin, { incidentId: digital.incidentId, attemptId: `attempt-${key}` }), /unavailable or changed/);
  }
  const open = await reserve('open'), recover = await reserve('recover');
  await rejected(db, tx => tx.$executeRaw`INSERT INTO "CheckoutShutdownExpiryReservation"
    ("id", "incidentId", "attemptId", "operatorId", "requestKey", "sessionId", "providerAccountId", "livemode", "formats", "confirmedCount", "basisDigest")
    VALUES ('bad-reservation', ${digital.incidentId}, 'attempt-open', ${admin}, 'bad-reservation', 'cs_open', ${accountId}, false,
      ARRAY['DIGITAL','PHYSICAL']::"OrderItemFormat"[], 1, ${'b'.repeat(64)})`, /unchanged local selection/);
  await absent(db, 'CheckoutShutdownExpiryReservation', 'bad-reservation');
  const makeRun = (id: string, reservationId: string, kind: string) => db.$transaction(tx => tx.$executeRaw`INSERT INTO "CheckoutShutdownExpiryRun"
    ("id", "reservationId", "operatorId", "requestKey", "kind") VALUES (${id}, ${reservationId}, ${admin}, ${id}, ${kind})`, txOptions);
  await assert.rejects(makeRun('early-recovery', recover.receipt.reservationId, 'RECOVER'), /retained execution/);
  await absent(db, 'CheckoutShutdownExpiryRun', 'early-recovery');
  const competing = await Promise.allSettled([makeRun('execute-open', open.receipt.reservationId, 'EXECUTE'), makeRun('execute-other', open.receipt.reservationId, 'EXECUTE')]);
  assert.equal(competing.filter(row => row.status === 'fulfilled').length, 1);
  const [execution] = await db.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "CheckoutShutdownExpiryRun" WHERE "reservationId" = ${open.receipt.reservationId}`;
  await absent(db, 'CheckoutShutdownExpiryRun', execution.id === 'execute-open' ? 'execute-other' : 'execute-open');
  const event = (runId: string, phase: string, observation: string, proof: string | null, response: string) => db.$transaction(tx => tx.$executeRaw`
    INSERT INTO "CheckoutShutdownExpiryRunEvent" ("runId", "phase", "observation", "proofDigest", "expiryResponse")
    VALUES (${runId}, ${phase}, ${observation}, ${proof}, ${response})`, txOptions);
  await assert.rejects(event(execution.id, 'RESULT', 'UNKNOWN', null, 'ACKNOWLEDGED'), /no dispatch marker/);
  await event(execution.id, 'DISPATCH', 'OPEN_OBSERVED', hash, 'NOT_ATTEMPTED');
  await db.user.update({ where: { id: admin }, data: { role: 'USER' } });
  await event(execution.id, 'RESULT', 'UNPAID_SESSION_CLOSED', hash, 'ACKNOWLEDGED');
  await rejected(db, tx => reviewCheckoutShutdownIncident(tx, admin, { incidentId: digital.incidentId }), /administrator/);
  await db.user.update({ where: { id: admin }, data: { role: 'ADMIN' } });
  await makeRun('execute-recover', recover.receipt.reservationId, 'EXECUTE');
  await makeRun('recover-first', recover.receipt.reservationId, 'RECOVER');
  await assert.rejects(event('execute-recover', 'DISPATCH', 'OPEN_OBSERVED', hash, 'NOT_ATTEMPTED'), /no longer permitted/);
  await event('recover-first', 'RESULT', 'REVIEW_REQUIRED', null, 'NOT_ATTEMPTED');
  const beforeLate = await review(db, digital.incidentId);
  await db.paymentAttemptDispatchResult.create({ data: { id: 'late-result', dispatchId: 'dispatch-late', outcome: 'OBSERVED', sessionId: 'cs_late' } });
  const afterLate = await review(db, digital.incidentId);
  assert.equal(beforeLate.localCounts.dispatches, afterLate.localCounts.dispatches);
  assert.notEqual(beforeLate.basisDigest, afterLate.basisDigest);
  const request = { ...afterLate, requestKey: 'request-resumption', reason: 'Synthetic request only', basisDigest: afterLate.basisDigest! };
  const input = { incidentId: request.incidentId, generation: request.generation, accountId, livemode: false, formats: request.formats,
    requestKey: request.requestKey, reason: request.reason, basisDigest: request.basisDigest };
  await rejected(db, tx => requestCheckoutShutdownResumption(tx, admin, { ...input, basisDigest: beforeLate.basisDigest }), /review changed/);
  const receipt = await db.$transaction(tx => requestCheckoutShutdownResumption(tx, admin, input), txOptions);
  assert.equal(receipt.status, 'RECORDED_BLOCKED'); assert.equal(receipt.resumptionAuthorized, false);
  assert.equal((await db.$transaction(tx => requestCheckoutShutdownResumption(tx, admin, input), txOptions)).created, false);
  await rejected(db, tx => tx.$executeRaw`INSERT INTO "CheckoutShutdownResumptionRequest"
    ("id", "incidentId", "operatorId", "requestKey", "reason", "basisDigest", "localCounts")
    VALUES ('stale-resumption', ${digital.incidentId}, ${admin}, 'stale-resumption', 'Synthetic', ${beforeLate.basisDigest}, '{}'::jsonb)`, /unchanged bounded local review/);
  await absent(db, 'CheckoutShutdownResumptionRequest', 'stale-resumption');
  await verifyOverflow(db, digital.incidentId);
  const evidence = { incidentId: digital.incidentId, reservationId: open.receipt.reservationId, recoveryReservationId: recover.receipt.reservationId,
    executionId: execution.id, resumptionRequestId: receipt.resumptionRequestId, resumptionInput: input, connectionPids,
    checks: ['share-lock cutover wait on distinct backends', 'stale RepeatableRead serialization refusal',
      'mixed/foreign/unknown census inclusion', 'quote/order/attempt/start/dispatch admission blocked',
      'selection replay and stale/held/permanent refusal', 'once-only execution and retained recovery',
      'late result publication after role revocation', 'recovery-before-dispatch refusal',
      'unchanged-count late result changes census digest', 'blocked resumption replay and stale SQL insert refusal',
      'bounded signed-event overflow refuses digest', 'independent committed-row absence checks'],
    historicalFixtureAdmissionBypass: 'Transaction-local replica fixture loading; legacy barrier restored NOT VALID; no shutdown guard changes',
    providerCalls: 0, resumptionAuthorized: false };
  await verifyRestoredShutdown(db, evidence);
  return evidence;
}

async function verifyAdmissionBlocked(db: PrismaClient) {
  for (const formats of [['DIGITAL'], ['PHYSICAL'], ['DIGITAL', 'PHYSICAL']]) {
    await rejected(db, tx => tx.$queryRaw`SELECT "require_checkout_shutdown_open"(${formats}::text[])`, /checkout is suspended/);
  }
  const quote = await db.checkoutQuote.findUniqueOrThrow({ where: { id: 'quote-open' } });
  await rejected(db, tx => tx.checkoutQuote.create({ data: { ...quote, id: 'blocked-quote', input: json(quote.input), snapshot: json(quote.snapshot) } }), /checkout is suspended/);
  await absent(db, 'CheckoutQuote', 'blocked-quote');
  const order = await db.order.findUniqueOrThrow({ where: { id: 'shutdown-open' } });
  await rejected(db, tx => tx.order.create({ data: { ...order, id: 'blocked-order', stripeSessionId: null,
    requestKey: 'blocked-order-request', quoteSnapshot: json(order.quoteSnapshot), paymentSummary: json(order.paymentSummary),
    shippingSnapshot: json(order.shippingSnapshot), licenseSnapshot: json(order.licenseSnapshot), manualSettlement: undefined } }), /checkout is suspended/);
  await absent(db, 'Order', 'blocked-order');
  await rejected(db, tx => tx.paymentAttempt.create({ data: { id: 'blocked-attempt', orderId: 'shutdown-fresh', sequence: 1,
    idempotencyKey: 'blocked-attempt', expectedMinorAmount: order.expectedMinorAmount!, currency: 'GBP', livemode: false, providerRequest: {} } }), /checkout is suspended/);
  await absent(db, 'PaymentAttempt', 'blocked-attempt');
  await rejected(db, tx => tx.paymentAttempt.update({ where: { id: 'attempt-prepared' }, data: { requestStartedAt: new Date(), providerAccountId: accountId } }), /checkout is suspended/);
  const prepared = await db.paymentAttempt.findUniqueOrThrow({ where: { id: 'attempt-prepared' } });
  assert.equal(prepared.requestStartedAt, null); assert.equal(prepared.providerAccountId, null);
  await rejected(db, tx => tx.paymentAttemptDispatch.create({ data: { id: 'blocked-dispatch', attemptId: 'attempt-prepared',
    requestDigest: hash, providerAccountId: accountId, livemode: false, initialRequest: true } }), /checkout is suspended/);
  await absent(db, 'PaymentAttemptDispatch', 'blocked-dispatch');
}

async function verifyOverflow(db: PrismaClient, incidentId: string) {
  const rollback = new Error('ROLLBACK_OVERFLOW_PROBE');
  await assert.rejects(db.$transaction(async tx => {
    await tx.$executeRaw`INSERT INTO "PaymentEvent" ("id", "providerEventId", "source", "type", "providerAccountId", "livemode", "data", "dataDigest", "updatedAt")
      SELECT 'overflow-' || n, 'evt_synthetic_' || n, 'SIGNED_WEBHOOK', 'synthetic.qualification', ${accountId}, false, '{}'::jsonb, ${hash}, clock_timestamp()
      FROM generate_series(1, 4001) n`;
    const bounded = await reviewCheckoutShutdownIncident(tx, admin, { incidentId });
    assert.equal(bounded.basisDigest, null); assert.equal(bounded.localCounts.unresolvedSignedWebhooks, 4001);
    assert.ok(bounded.blockers.includes('LOCAL_REVIEW_LIMIT_EXCEEDED'));
    await tx.$executeRawUnsafe('SET CONSTRAINTS ALL IMMEDIATE');
    throw rollback;
  }, txOptions), error => error === rollback);
  assert.equal(await db.paymentEvent.count({ where: { id: { startsWith: 'overflow-' } } }), 0);
}

export async function verifyRestoredShutdown(db: PrismaClient, evidence: Awaited<ReturnType<typeof qualifyShutdown>>) {
  await assertTarget(db);
  await verifyAdmissionBlocked(db);
  const bounded = await review(db, evidence.incidentId);
  assert.equal(bounded.localCounts.historicalUnpaidClosureObservations, 1);
  assert.equal(bounded.historicalClosureIsCurrent, false); assert.equal(bounded.discoveryVerified, false); assert.equal(bounded.resumptionAuthorized, false);
  const replay = await db.$transaction(tx => requestCheckoutShutdownResumption(tx, admin, evidence.resumptionInput), txOptions);
  assert.equal(replay.created, false); assert.equal(replay.resumptionRequestId, evidence.resumptionRequestId); assert.equal(replay.resumptionAuthorized, false);
  for (const table of ['CheckoutShutdownIncident', 'CheckoutShutdownExpiryReservation', 'CheckoutShutdownExpiryRun', 'CheckoutShutdownResumptionRequest']) {
    await rejected(db, tx => tx.$executeRawUnsafe(`UPDATE "${table}" SET "requestKey" = 'tampered'`), /append-only/);
    await rejected(db, tx => tx.$executeRawUnsafe(`DELETE FROM "${table}"`), /append-only/);
    await rejected(db, tx => tx.$executeRawUnsafe(`TRUNCATE "${table}" CASCADE`), /append-only/);
  }
  await rejected(db, tx => tx.$executeRawUnsafe('UPDATE "CheckoutShutdownExpiryRunEvent" SET "observation" = \'UNKNOWN\''), /append-only/);
  await rejected(db, tx => tx.$executeRawUnsafe('DELETE FROM "CheckoutShutdownExpiryRunEvent"'), /append-only/);
  await rejected(db, tx => tx.$executeRawUnsafe('TRUNCATE "CheckoutShutdownExpiryRunEvent"'), /append-only/);
  await rejected(db, tx => tx.$executeRawUnsafe('UPDATE "CheckoutShutdownFence" SET "incidentGeneration" = NULL'), /derived from a new suspension incident/);
  await rejected(db, tx => tx.$executeRawUnsafe('DELETE FROM "CheckoutShutdownFence"'), /rows are retained/);
  await rejected(db, tx => tx.$executeRawUnsafe('TRUNCATE "CheckoutShutdownFence"'), /append-only/);
  await rejected(db, tx => tx.paymentAttempt.update({ where: { id: 'attempt-permanent' }, data: { providerAccountId: 'acct_changed' } }), /immutable|fences/);
  assert.equal(await db.checkoutCancellationRequest.count({ where: { id: 'permanent-request' } }), 1);
  const [events] = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM "CheckoutShutdownExpiryRunEvent" WHERE "runId" = 'execute-recover' AND "phase" = 'DISPATCH'`;
  assert.equal(events.count, BigInt(0));
  const [disabled] = await db.$queryRaw<Array<{ count: bigint }>>`SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal AND tgenabled <> 'O'`;
  assert.equal(disabled.count, BigInt(0));
}
