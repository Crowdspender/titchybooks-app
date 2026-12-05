import { prisma } from '@/lib/prisma';
import { marketplaceActor, marketplaceError, marketplaceJson } from '@/lib/marketplace/http';
import { requirePublicationAdmin } from '@/lib/marketplace/publications';
import { evaluateMarketplaceAlerts } from '@/lib/marketplace/alert-observations';
import { emitAlert } from '@/lib/marketplace/alerts';
import { CORRELATION_HEADER, correlationIdFromRequest, runWithCorrelation } from '@/lib/marketplace/diagnostics';

export const dynamic = 'force-dynamic';

/**
 * Read-only alert evaluation for operators.
 *
 * It observes and reports; it never settles, refunds, releases a hold or
 * dismisses anything. A condition that cannot be observed is returned as
 * `unavailable` with its reason, so a missing signal is visible instead of
 * being indistinguishable from a healthy one.
 */
export async function GET(request: Request) {
  const correlationId = correlationIdFromRequest(request);
  return runWithCorrelation(correlationId, async () => {
    try {
      const actor = await marketplaceActor(true);
      await prisma.$transaction(async tx => { await requirePublicationAdmin(tx, actor.id); });
      const evaluations = await evaluateMarketplaceAlerts();
      // Only actionable states are emitted: a healthy or unapproved-threshold
      // condition is not an incident and must not fill the log stream.
      for (const evaluation of evaluations) {
        if (evaluation.status === 'firing' || evaluation.status === 'unavailable') emitAlert(evaluation, correlationId);
      }
      const response = marketplaceJson({
        evaluatedAt: new Date().toISOString(),
        firing: evaluations.filter(evaluation => evaluation.status === 'firing').length,
        unavailable: evaluations.filter(evaluation => evaluation.status === 'unavailable').length,
        unconfigured: evaluations.filter(evaluation => evaluation.status === 'unconfigured').length,
        evaluations,
      });
      response.headers.set(CORRELATION_HEADER, correlationId);
      return response;
    } catch (error) {
      return marketplaceError(error, { request, correlationId, operation: 'admin-marketplace-alerts' });
    }
  });
}
