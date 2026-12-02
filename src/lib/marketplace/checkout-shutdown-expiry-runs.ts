import { createHash, randomUUID } from 'node:crypto';
import { Prisma, type OrderItemFormat, type PaymentAttempt, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { checkoutClosureSchema } from '@/lib/orders/checkout-cancellation-provider';
import { canonicalJson } from '@/lib/pricing/offer';
import { shutdownAccountId } from './checkout-shutdown-fence';
import { assessShutdownClosure } from './checkout-shutdown';
import { validMarketplaceAttemptTerms } from './payment-terms';
import { lockPricingConfiguration } from './pricing/profiles';
import { pricingIdentity } from './pricing/schema';
import { reviewedPricingFormatsSchema } from './pricing/simulation';
import { requirePublicationAdmin } from './publications';

const command = z.strictObject({ reservationId: pricingIdentity, incidentId: pricingIdentity, attemptId: pricingIdentity,
  requestKey: pricingIdentity, confirmedCount: z.literal(1), formats: reviewedPricingFormatsSchema, accountId: shutdownAccountId,
  livemode: z.boolean(), sessionId: z.string().regex(/^cs_[A-Za-z0-9_]{1,197}$/), basisDigest: z.string().regex(/^[a-f0-9]{64}$/) });
type Command = z.infer<typeof command>;
type RunKind = 'EXECUTE' | 'RECOVER';
type Run = { id: string; operatorId: string; kind: RunKind };
type Reservation = { id: string; incidentId: string; attemptId: string; orderId: string; sessionId: string;
  providerAccountId: string; livemode: boolean; formats: OrderItemFormat[]; basisDigest: string };
type Observation = 'OPEN_OBSERVED' | 'UNPAID_SESSION_CLOSED' | 'PAYMENT_RECONCILIATION' | 'REVIEW_REQUIRED' |
  'PROVIDER_UNAVAILABLE' | 'LOCAL_CHANGED' | 'UNKNOWN';
type Evidence = { observation: Observation; proofDigest: string | null };
type ExpiryResponse = 'NOT_ATTEMPTED' | 'ACKNOWLEDGED' | 'UNKNOWN';
type Result = Evidence & { expiryResponse: ExpiryResponse; createdAt: Date };
type Database = Pick<PrismaClient, '$transaction' | '$queryRaw' | '$executeRaw' | 'paymentAttempt'>;
type ProviderScope = Readonly<{ runId: string; operatorId: string; incidentId: string; reservationId: string;
  attemptId: string; sessionId: string; accountId: string; livemode: boolean }>;
type ReadProvider = { accountId: string; livemode: boolean; readCanonicalClosure: (attempt: PaymentAttempt) => Promise<unknown> };
type ExpiryProvider = ReadProvider & { expire: (sessionId: string, idempotencyKey: string) => Promise<unknown> };
type ProviderAccess<Kind extends RunKind, Provider> = (scope: ProviderScope & { operation: Kind }) => Promise<Provider>;

const txOptions = { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted } as const;
// Bound the elapsed time from the start of the canonical preflight, including DB waits.
const PREFLIGHT_BUDGET_MS = 30_000;
const noEvidence = (observation: Observation): Evidence => ({ observation, proofDigest: null });
const unavailable = () => new SubmissionError(409, 'Checkout shutdown expiry is unavailable or changed. Review the incident.');

function matches(choice: Command, row: Reservation) {
  return choice.incidentId === row.incidentId && choice.attemptId === row.attemptId && choice.sessionId === row.sessionId &&
    choice.accountId === row.providerAccountId && choice.livemode === row.livemode && choice.basisDigest === row.basisDigest &&
    choice.formats.join(',') === row.formats.join(',');
}

async function beginRun(db: Database, operatorId: string, choice: Command, kind: RunKind) {
  return db.$transaction(async tx => {
    await lockPricingConfiguration(tx);
    await requirePublicationAdmin(tx, operatorId);
    const [reservation] = await tx.$queryRaw<Reservation[]>`SELECT r."id", r."incidentId", r."attemptId", r."sessionId",
      r."providerAccountId", r."livemode", r."formats"::text[] AS "formats", r."basisDigest", r."snapshot"->>'orderId' AS "orderId"
      FROM "CheckoutShutdownExpiryReservation" r WHERE r."id" = ${choice.reservationId}`;
    if (!reservation || !matches(choice, reservation)) throw unavailable();
    const [prior] = await tx.$queryRaw<Run[]>`SELECT "id", "operatorId", "kind" FROM "CheckoutShutdownExpiryRun"
      WHERE "reservationId" = ${reservation.id} AND "requestKey" = ${choice.requestKey}`;
    if (prior) {
      if (prior.operatorId !== operatorId || prior.kind !== kind) throw unavailable();
      return { reservation, run: prior, repeated: true };
    }
    if (kind === 'EXECUTE') {
      // A crashed preflight must not permanently consume the only execution.
      // Retire only an aging, undispatched, unfinished run; an active dispatch
      // remains protected by the reservation-wide DISPATCH fence.
      await tx.$executeRaw`INSERT INTO "CheckoutShutdownExpiryRunEvent"
        ("runId", "phase", "observation", "proofDigest", "expiryResponse")
        SELECT x."id", 'RESULT', 'PROVIDER_UNAVAILABLE', NULL, 'NOT_ATTEMPTED'
        FROM "CheckoutShutdownExpiryRun" x WHERE x."reservationId" = ${reservation.id} AND x."kind" = 'EXECUTE'
          AND x."createdAt" < clock_timestamp() - interval '30 seconds'
          AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRunEvent" e WHERE e."runId" = x."id")
        ON CONFLICT DO NOTHING`;
    }
    const [run] = await tx.$queryRaw<Run[]>`INSERT INTO "CheckoutShutdownExpiryRun"
      ("id", "reservationId", "operatorId", "requestKey", "kind")
      SELECT ${randomUUID()}, r."id", ${operatorId}, ${choice.requestKey}, ${kind}
      FROM "CheckoutShutdownExpiryReservation" r WHERE r."id" = ${reservation.id}
      AND "marketplace_shutdown_expiry_run_fence"(r."incidentId") AND CASE WHEN ${kind} = 'EXECUTE' THEN
        NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" x JOIN "CheckoutShutdownExpiryRunEvent" e
          ON e."runId" = x."id" AND e."phase" = 'DISPATCH' WHERE x."reservationId" = r."id")
          AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" prior WHERE prior."reservationId" = r."id"
            AND prior."kind" = 'EXECUTE' AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRunEvent" e
              WHERE e."runId" = prior."id" AND e."phase" = 'RESULT'))
          AND "marketplace_shutdown_expiry_run_unchanged"(r)
      ELSE EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" x WHERE x."reservationId" = r."id" AND x."kind" = 'EXECUTE') END
      ON CONFLICT DO NOTHING RETURNING "id", "operatorId", "kind"`;
    if (!run) throw unavailable();
    return { reservation, run, repeated: false };
  }, txOptions);
}

async function readResult(db: Database, runId: string) {
  const [result] = await db.$queryRaw<Result[]>`SELECT "observation", "proofDigest", "expiryResponse", "createdAt"
    FROM "CheckoutShutdownExpiryRunEvent" WHERE "runId" = ${runId} AND "phase" = 'RESULT'`;
  return result;
}

async function recordDispatch(db: Database, run: Run, proofDigest: string, intentId: string | null) {
  const marker = await db.$transaction(async tx => {
    await lockPricingConfiguration(tx);
    await requirePublicationAdmin(tx, run.operatorId);
    const [inserted] = await tx.$queryRaw<{ runId: string }[]>`INSERT INTO "CheckoutShutdownExpiryRunEvent"
      ("runId", "phase", "observation", "proofDigest", "intentId", "expiryResponse")
      SELECT x."id", 'DISPATCH', 'OPEN_OBSERVED', ${proofDigest}, ${intentId}::text, 'NOT_ATTEMPTED' FROM "CheckoutShutdownExpiryRun" x
      JOIN "CheckoutShutdownExpiryReservation" r ON r."id" = x."reservationId"
      WHERE x."id" = ${run.id} AND x."kind" = 'EXECUTE' AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" y
        WHERE y."reservationId" = r."id" AND y."kind" = 'RECOVER') AND "marketplace_shutdown_expiry_run_unchanged"(r)
      ON CONFLICT DO NOTHING RETURNING "runId"`;
    return inserted;
  }, txOptions);
  if (!marker) return false;
  const [committed] = await db.$queryRaw<{ runId: string }[]>`SELECT "runId" FROM "CheckoutShutdownExpiryRunEvent"
    WHERE "runId" = ${run.id} AND "phase" = 'DISPATCH' AND "proofDigest" = ${proofDigest}
      AND "intentId" IS NOT DISTINCT FROM ${intentId}::text`;
  if (!committed) throw unavailable();
  return true;
}

function receipt(reservation: Reservation, run: Run, result: Result | undefined, repeated: boolean) {
  return { incidentId: reservation.incidentId, reservationId: reservation.id, attemptId: reservation.attemptId,
    runId: run.id, kind: run.kind, repeated, observation: result?.observation ?? 'AWAITING_OBSERVATION' as const,
    observedAt: result?.createdAt.toISOString() ?? null, expiryResponse: result?.expiryResponse ?? null,
    authorizesResumption: false as const };
}

async function recordResult(db: Database, reservation: Reservation, run: Run, evidence: Evidence, expiryResponse: ExpiryResponse) {
  const [result] = await db.$queryRaw<Result[]>`INSERT INTO "CheckoutShutdownExpiryRunEvent"
    ("runId", "phase", "observation", "proofDigest", "expiryResponse")
    VALUES (${run.id}, 'RESULT', ${evidence.observation}, ${evidence.proofDigest}, ${expiryResponse})
    RETURNING "observation", "proofDigest", "expiryResponse", "createdAt"`;
  if (!result) throw unavailable();
  return receipt(reservation, run, result, false);
}

type Operation = { kind: 'EXECUTE'; open: ProviderAccess<'EXECUTE', ExpiryProvider> } |
  { kind: 'RECOVER'; open: ProviderAccess<'RECOVER', ReadProvider> };

async function runExpiry(db: Database, operatorId: string, raw: unknown, operation: Operation) {
  const choice = command.parse(raw);
  const { reservation, run, repeated } = await beginRun(db, operatorId, choice, operation.kind);
  if (repeated) return receipt(reservation, run, await readResult(db, run.id), true);
  const [committed] = await db.$queryRaw<Run[]>`SELECT "id", "operatorId", "kind" FROM "CheckoutShutdownExpiryRun"
    WHERE "id" = ${run.id} AND "reservationId" = ${reservation.id} AND "operatorId" = ${operatorId} AND "kind" = ${run.kind}`;
  if (!committed) throw unavailable();

  let response: ExpiryResponse = 'NOT_ATTEMPTED';
  const finish = (evidence: Evidence) => recordResult(db, reservation, run, evidence, response);
  const attempt = await db.paymentAttempt.findUnique({ where: { id: reservation.attemptId }, include: {
    order: { select: { id: true, origin: true, expectedMinorAmount: true, currency: true } },
  } });
  if (!attempt || attempt.order.id !== reservation.orderId || attempt.order.origin !== 'MARKETPLACE' || !attempt.requestStartedAt ||
      attempt.sessionId !== reservation.sessionId || attempt.providerAccountId !== reservation.providerAccountId ||
      attempt.livemode !== reservation.livemode || !validMarketplaceAttemptTerms(attempt.order, attempt)) {
    return finish(noEvidence('LOCAL_CHANGED'));
  }
  const [priorDispatch] = operation.kind === 'RECOVER' ? await db.$queryRaw<{ intentId: string | null }[]>`
    SELECT e."intentId" FROM "CheckoutShutdownExpiryRun" x JOIN "CheckoutShutdownExpiryRunEvent" e ON e."runId" = x."id"
    WHERE x."reservationId" = ${reservation.id} AND x."kind" = 'EXECUTE' AND e."phase" = 'DISPATCH'` : [];
  const scope: ProviderScope = { runId: run.id, operatorId, incidentId: reservation.incidentId, reservationId: reservation.id,
    attemptId: reservation.attemptId, sessionId: reservation.sessionId, accountId: reservation.providerAccountId, livemode: reservation.livemode };
  const binding = await (async () => {
    try {
      if (operation.kind === 'EXECUTE') {
        const provider = await operation.open({ ...scope, operation: 'EXECUTE' });
        return { provider, expire: (sessionId: string, key: string) => provider.expire(sessionId, key) };
      }
      return { provider: await operation.open({ ...scope, operation: 'RECOVER' }), expire: null };
    } catch {
      return null;
    }
  })();
  if (!binding || binding.provider.accountId !== scope.accountId || binding.provider.livemode !== scope.livemode) {
    return finish(noEvidence('PROVIDER_UNAVAILABLE'));
  }

  const observe = async (failure: 'PROVIDER_UNAVAILABLE' | 'UNKNOWN', priorIntent?: string): Promise<Evidence & { intentId?: string }> => {
    let rawProof: unknown, timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Checking the clock only after an await does not bound a provider that
      // never settles. Race the canonical read so the run can persist its result.
      const remaining = PREFLIGHT_BUDGET_MS - (performance.now() - started);
      if (remaining <= 0) return noEvidence('REVIEW_REQUIRED');
      const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('Canonical read timed out')), remaining); });
      rawProof = await Promise.race([binding.provider.readCanonicalClosure(attempt), timeout]);
    } catch { return noEvidence(failure); }
    finally { if (timer !== undefined) clearTimeout(timer); }
    const proof = checkoutClosureSchema.safeParse(rawProof);
    if (!proof.success) return noEvidence('REVIEW_REQUIRED');
    const action = assessShutdownClosure(attempt.order, attempt, proof.data);
    if (action === 'REVIEW_REQUIRED' || (action !== 'PAYMENT_RECONCILIATION' && priorIntent &&
        proof.data.paymentIntentId !== priorIntent) || (action === 'EXPIRY_CANDIDATE' && proof.data.paymentIntentId !== null &&
        !/^pi_[A-Za-z0-9_]{1,197}$/.test(proof.data.paymentIntentId))) return noEvidence('REVIEW_REQUIRED');
    return { observation: action === 'EXPIRY_CANDIDATE' ? 'OPEN_OBSERVED' : action,
      proofDigest: createHash('sha256').update(canonicalJson(proof.data)).digest('hex'), intentId: proof.data.paymentIntentId ?? undefined };
  };
  const started = performance.now();
  const before = await observe('PROVIDER_UNAVAILABLE', priorDispatch?.intentId ?? undefined);
  if (!binding.expire || before.observation !== 'OPEN_OBSERVED' || !before.proofDigest) return finish(before);
  const preflightExpired = () => performance.now() - started >= PREFLIGHT_BUDGET_MS;
  if (preflightExpired()) return finish(noEvidence('REVIEW_REQUIRED'));
  if (!await recordDispatch(db, run, before.proofDigest, before.intentId ?? null)) return finish(noEvidence('LOCAL_CHANGED'));
  if (preflightExpired()) return finish(noEvidence('REVIEW_REQUIRED'));

  // The provider call is never made under a DB lock and its return value is not proof.
  // A webhook/payment or a crash can still win; recovery will only observe, never resend.
  response = 'UNKNOWN';
  try {
    await binding.expire(reservation.sessionId, `marketplace-shutdown-expiry:${run.id}`);
    response = 'ACKNOWLEDGED';
  } catch { /* Always attempt a fresh canonical read after dispatch. */ }
  return finish(await observe('UNKNOWN', before.intentId));
}

/** Internal only. The caller must supply separately authorized, account-bound
 * canonical read and exact-session expiry capabilities. There is no default provider. */
export function executeShutdownExpiry(db: Database, operatorId: string, raw: unknown,
  authorizeProvider: ProviderAccess<'EXECUTE', ExpiryProvider>) {
  return runExpiry(db, operatorId, raw, { kind: 'EXECUTE', open: authorizeProvider });
}

/** Internal only. A new recovery key requires independent provider READ
 * authority. Replaying either command returns historical state without I/O. */
export function recoverShutdownExpiry(db: Database, operatorId: string, raw: unknown,
  authorizeProvider: ProviderAccess<'RECOVER', ReadProvider>) {
  return runExpiry(db, operatorId, raw, { kind: 'RECOVER', open: authorizeProvider });
}