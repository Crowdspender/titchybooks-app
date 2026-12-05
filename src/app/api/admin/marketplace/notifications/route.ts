import { z } from 'zod';
import { prisma } from '@/lib/prisma';
import { marketplaceActor, marketplaceBody, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { requirePublicationAdmin } from '@/lib/marketplace/publications';
import {
  COMMERCE_NOTIFICATION_KINDS,
  requeueAwaitingApproval,
  retryDeadLetter,
  summarizeCommerceNotifications,
} from '@/lib/marketplace/notifications';
import { CORRELATION_HEADER, correlationIdFromRequest, runWithCorrelation } from '@/lib/marketplace/diagnostics';

export const dynamic = 'force-dynamic';

const actionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('requeue-awaiting-approval'), kind: z.enum(COMMERCE_NOTIFICATION_KINDS) }).strict(),
  z.object({ action: z.literal('retry-dead-letter'), id: z.string().min(1).max(64) }).strict(),
]);

/**
 * Operator visibility and recovery for the commerce notification outbox.
 *
 * GET is read-only and returns no recipient address, no rendered body and no
 * provider payload. POST performs only the two recoveries an operator needs:
 * requeue a kind whose copy has since been approved, or retry one dead-lettered
 * intent. It can never send anything itself and never touches paid state.
 */
export async function GET(request: Request) {
  const correlationId = correlationIdFromRequest(request);
  return runWithCorrelation(correlationId, async () => {
    try {
      const actor = await marketplaceActor(true);
      await prisma.$transaction(async tx => { await requirePublicationAdmin(tx, actor.id); });
      const summary = await summarizeCommerceNotifications();
      const response = marketplaceJson({ evaluatedAt: new Date().toISOString(), ...summary });
      response.headers.set(CORRELATION_HEADER, correlationId);
      return response;
    } catch (error) {
      return marketplaceError(error, { request, correlationId, operation: 'admin-commerce-notifications' });
    }
  });
}

export async function POST(request: Request) {
  const correlationId = correlationIdFromRequest(request);
  return runWithCorrelation(correlationId, async () => {
    try {
      const actor = await marketplaceActor(true);
      await prisma.$transaction(async tx => { await requirePublicationAdmin(tx, actor.id); });
      const input = actionSchema.parse(await marketplaceBody(request));
      const outcome = input.action === 'requeue-awaiting-approval'
        ? { action: input.action, kind: input.kind, requeued: await requeueAwaitingApproval(input.kind) }
        : { action: input.action, id: input.id, retried: await retryDeadLetter(input.id) };
      const response = marketplaceJson(outcome);
      response.headers.set(CORRELATION_HEADER, correlationId);
      return response;
    } catch (error) {
      return marketplaceError(error, { request, correlationId, operation: 'admin-commerce-notifications-recover' });
    }
  });
}
