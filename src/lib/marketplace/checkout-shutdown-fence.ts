import { randomUUID } from 'node:crypto';
import type { OrderItemFormat, Prisma } from '@prisma/client';
import { z } from 'zod';
import { SubmissionError } from '@/lib/editor/submission-store';
import { requirePublicationAdmin } from './publications';
import { lockPricingConfiguration } from './pricing/profiles';
import { pricingIdentity } from './pricing/schema';
import { reviewedPricingFormatsSchema } from './pricing/simulation';

export const shutdownAccountId = z.string().regex(/^acct_[A-Za-z0-9_]{1,120}$/);
const suspensionRequest = z.strictObject({ requestKey: pricingIdentity, reason: z.string().trim().min(1).max(500),
  accountId: shutdownAccountId, livemode: z.boolean(), formats: reviewedPricingFormatsSchema });

type Fence = { format: OrderItemFormat; incidentGeneration: bigint | null };
type Incident = { id: string; operatorId: string; reason: string; providerAccountId: string; livemode: boolean;
  formats: OrderItemFormat[]; generation: bigint; createdAt: Date };

/** Call with the configuration lock held. A missing row or stale snapshot is not
 * evidence that issuance is open. This read supplies no positive sales authority. */
export async function readCheckoutShutdownFences(tx: Prisma.TransactionClient, formats: OrderItemFormat[]) {
  return tx.$queryRaw<Fence[]>`SELECT "format", "incidentGeneration" FROM "CheckoutShutdownFence"
    WHERE "format" = ANY(${formats}::"OrderItemFormat"[]) ORDER BY "format" FOR SHARE`;
}

/** Local suspension only. No provider inspection, expiry, or resumption can be
 * inferred from this receipt. The caller must commit before returning a receipt. */
export async function suspendMarketplaceCheckout(tx: Prisma.TransactionClient, operatorId: string, raw: unknown) {
  const { requestKey, reason, accountId, livemode, formats } = suspensionRequest.parse(raw);
  await lockPricingConfiguration(tx);
  await requirePublicationAdmin(tx, operatorId);
  const [previous] = await tx.$queryRaw<Incident[]>`SELECT "id", "operatorId", "reason", "providerAccountId", "livemode", "formats", "generation", "createdAt"
    FROM "CheckoutShutdownIncident" WHERE "requestKey" = ${requestKey}`;
  let incident = previous;
  if (incident) {
    if (incident.operatorId !== operatorId || incident.reason !== reason || incident.providerAccountId !== accountId ||
        incident.livemode !== livemode || incident.formats.join(',') !== formats.join(',')) {
      throw new SubmissionError(409, 'This checkout suspension key belongs to a different request.');
    }
  } else {
    const fences = await readCheckoutShutdownFences(tx, formats);
    for (const format of formats) {
      const fence = fences.find(row => row.format === format);
      if (!fence) throw new SubmissionError(503, 'The checkout suspension fence is unavailable.');
      if (fence.incidentGeneration !== null) throw new SubmissionError(409, 'A selected format already has a checkout suspension incident.');
    }
    const [created] = await tx.$queryRaw<Incident[]>`INSERT INTO "CheckoutShutdownIncident"
      ("id", "operatorId", "requestKey", "reason", "providerAccountId", "livemode", "formats")
      VALUES (${randomUUID()}, ${operatorId}, ${requestKey}, ${reason}, ${accountId}, ${livemode}, ${formats}::"OrderItemFormat"[])
      RETURNING "id", "operatorId", "reason", "providerAccountId", "livemode", "formats", "generation", "createdAt"`;
    incident = created;
  }
  return { incidentId: incident.id, created: !previous, generation: incident.generation.toString(), cutoverAt: incident.createdAt.toISOString(),
    suspendedFormats: incident.formats, inventoryTarget: { accountId: incident.providerAccountId, livemode: incident.livemode, formats: incident.formats },
    previouslyIssuedSessionsMayRemainPayable: true };
}
