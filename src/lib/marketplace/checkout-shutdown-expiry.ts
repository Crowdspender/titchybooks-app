import { randomUUID } from 'node:crypto';
import type { OrderItemFormat, Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { shutdownAccountId } from './checkout-shutdown-fence';
import { requirePublicationAdmin } from './publications';
import { lockPricingConfiguration } from './pricing/profiles';
import { pricingIdentity } from './pricing/schema';
import { reviewedPricingFormatsSchema } from './pricing/simulation';

const identity = z.strictObject({ incidentId: pricingIdentity, attemptId: pricingIdentity });
const reservation = identity.extend({ requestKey: pricingIdentity, confirmedCount: z.literal(1),
  formats: reviewedPricingFormatsSchema, accountId: shutdownAccountId, livemode: z.boolean(),
  sessionId: z.string().regex(/^cs_[A-Za-z0-9_]{1,197}$/), basisDigest: z.string().regex(/^[a-f0-9]{64}$/) });
type Identity = z.infer<typeof identity>;
type Confirmation = z.infer<typeof reservation>;
type Selection = { sessionId: string; providerAccountId: string; livemode: boolean; formats: OrderItemFormat[]; basisDigest: string };
type Basis = Selection & { orderId: string; expectedMinorAmount: number };
type RetainedReservation = Selection & { id: string; operatorId: string; incidentId: string; attemptId: string; createdAt: Date };

const changed = () => new SubmissionError(409, 'This expiry selection is unavailable or changed. Review the current shutdown inventory.');

async function authorize(tx: Prisma.TransactionClient, operatorId: string) {
  await lockPricingConfiguration(tx);
  await requirePublicationAdmin(tx, operatorId);
}

async function reviewBasis(tx: Prisma.TransactionClient, choice: Identity) {
  const [basis] = await tx.$queryRaw<Basis[]>`SELECT "orderId", "sessionId", "providerAccountId", "livemode", "formats"::text[] AS "formats",
    "expectedMinorAmount", "basisDigest" FROM "marketplace_shutdown_expiry_basis"(${choice.incidentId}, ${choice.attemptId})`;
  if (!basis) throw changed();
  return basis;
}

function matches(choice: Confirmation, row: Selection) {
  return choice.sessionId === row.sessionId && choice.accountId === row.providerAccountId && choice.livemode === row.livemode &&
    choice.basisDigest === row.basisDigest && choice.formats.join(',') === row.formats.join(',');
}

/** Internal preview only. The digest binds local state, not a canonical Stripe observation. */
export async function previewShutdownExpiry(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const choice = identity.parse(raw);
  await authorize(tx, operatorId);
  const basis = await reviewBasis(tx, choice);
  return { ...choice, orderId: basis.orderId, sessionId: basis.sessionId, accountId: basis.providerAccountId, livemode: basis.livemode,
    formats: basis.formats, expectedMinorAmount: basis.expectedMinorAmount, currency: 'GBP' as const, basisDigest: basis.basisDigest,
    selectionCount: 1 as const, evidence: 'LOCAL_SELECTION_ONLY' as const, executionAuthorized: false as const };
}

/** Internal local reservation only; call in a short READ COMMITTED transaction.
 * The receipt is historical on exact replay. Neither the receipt nor the
 * retained snapshot grants provider permissions or records closure. */
export async function reserveShutdownExpiry(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const choice = reservation.parse(raw);
  await authorize(tx, operatorId);
  const [previous] = await tx.$queryRaw<RetainedReservation[]>`SELECT "id", "operatorId", "incidentId", "attemptId", "sessionId",
    "providerAccountId", "livemode", "formats"::text[] AS "formats", "basisDigest", "createdAt" FROM "CheckoutShutdownExpiryReservation"
    WHERE "incidentId" = ${choice.incidentId} AND "requestKey" = ${choice.requestKey}`;
  let retained = previous;
  if (retained) {
    if (retained.operatorId !== operatorId || retained.attemptId !== choice.attemptId || !matches(choice, retained)) {
      throw new SubmissionError(409, 'This checkout expiry key belongs to a different reservation.');
    }
  } else {
    if (!matches(choice, await reviewBasis(tx, choice))) throw changed();
    const [created] = await tx.$queryRaw<RetainedReservation[]>`INSERT INTO "CheckoutShutdownExpiryReservation"
      ("id", "incidentId", "attemptId", "operatorId", "requestKey", "sessionId", "providerAccountId", "livemode", "formats", "confirmedCount", "basisDigest")
      VALUES (${randomUUID()}, ${choice.incidentId}, ${choice.attemptId}, ${operatorId}, ${choice.requestKey}, ${choice.sessionId},
        ${choice.accountId}, ${choice.livemode}, ${choice.formats}::"OrderItemFormat"[], ${choice.confirmedCount}, ${choice.basisDigest})
      ON CONFLICT DO NOTHING RETURNING "id", "operatorId", "incidentId", "attemptId", "sessionId", "providerAccountId", "livemode",
        "formats"::text[] AS "formats", "basisDigest", "createdAt"`;
    if (!created) throw new SubmissionError(409, 'This checkout attempt or session already has a retained expiry reservation.');
    retained = created;
  }
  return { reservationId: retained.id, incidentId: retained.incidentId, attemptId: retained.attemptId, created: !previous,
    reservedAt: retained.createdAt.toISOString(), purpose: 'RESERVATION_ONLY' as const, executionAuthorized: false as const };
}
