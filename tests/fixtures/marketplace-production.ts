import type { AdminProductionOverview, ProductionManifest } from '@/lib/marketplace/production';
import type { prepareProductionReservation, readProductionClaim } from '@/lib/marketplace/production-leases';
import type { prepareReprintAuthorization, prepareReprintClaim, readReprint } from '@/lib/marketplace/production-reprints';

// Database-free operator projections. Synthetic evidence is not live approval.
export function syntheticProduction(mode = 'ready') {
  const held = mode === 'held', expired = mode === 'expired' || mode === 'expired-started';
  const started = held || mode === 'started' || mode === 'expired-started' || mode === 'delivered';
  const delivered = mode === 'delivered', exists = mode !== 'ready' && mode !== 'unknown';
  const history: Awaited<ReturnType<typeof readProductionClaim>> = {
    purpose: 'EXECUTION_EVIDENCE_ONLY', executionAuthorized: false, currentClaim: true, originalPrincipal: mode !== 'foreign', recoveryReviews: [],
    reservation: { version: 1, purpose: 'RESERVATION_ONLY', executionAuthorized: false, claimId: 'synthetic-claim', itemId: 'synthetic-item',
      claimSequence: 1, eventSequence: 0, quantity: 3, requirementsDigest: 'a'.repeat(64), expiresAt: new Date(Date.now() + (expired ? -60_000 : 600_000)).toISOString(),
      state: expired ? started ? 'EXPIRED_STARTED_REVIEW_REQUIRED' : 'EXPIRED_REVIEW_REQUIRED' : started ? 'STARTED' : 'RESERVED' },
    progress: { version: 1, purpose: 'EXECUTION_EVIDENCE_ONLY', executionAuthorized: false, claimId: 'synthetic-claim', itemId: 'synthetic-item',
      claimSequence: 1, executionSequence: started ? 2 : 0, reservedQuantity: 3, producedQuantity: started ? 3 : 0, shippedQuantity: delivered ? 3 : held ? 2 : 0,
      deliveredQuantity: delivered ? 3 : held ? 1 : 0, state: delivered ? 'DELIVERED' : started ? 'PRODUCED' : 'NOT_STARTED' },
  };
  const preparation: Awaited<ReturnType<typeof prepareProductionReservation>> = { purpose: 'RESERVATION_ONLY', executionAuthorized: false,
    jobId: 'synthetic-job', itemId: 'synthetic-item', quantity: 3, requirementsDigest: 'a'.repeat(64), history: exists ? history : null };
  const overview: AdminProductionOverview = { purpose: 'FULFILLMENT_EVIDENCE_ONLY', executionAuthorized: false, nextCursor: null,
    items: [{ jobId: 'synthetic-job', orderId: 'synthetic-order', createdAt: '2026-01-01T00:00:00Z', requirementsAvailable: !held,
      items: [{ itemId: 'synthetic-item', orderItemId: 'synthetic-line', versionId: 'synthetic-sold-edition', title: 'The Lantern and the Sea', edition: 2, claimId: exists ? history.reservation.claimId : null }],
      fulfillment: { purpose: 'FULFILLMENT_EVIDENCE_ONLY', executionAuthorized: false, state: held || expired ? 'REVIEW_REQUIRED' : delivered ? 'DELIVERED' : started ? 'PRODUCED' : exists ? 'RESERVED' : 'READY',
        requiredQuantity: 3, canceledQuantity: 0, remainingQuantity: 3, producedQuantity: history.progress.producedQuantity,
        shippedQuantity: history.progress.shippedQuantity, deliveredQuantity: history.progress.deliveredQuantity,
        items: [{ orderItemId: 'synthetic-line', fulfillmentItemId: 'synthetic-item', requiredQuantity: 3, canceledQuantity: 0, remainingQuantity: 3,
          producedQuantity: history.progress.producedQuantity, shippedQuantity: history.progress.shippedQuantity, deliveredQuantity: history.progress.deliveredQuantity,
          state: held || expired ? 'REVIEW_REQUIRED' : delivered ? 'DELIVERED' : started ? 'PRODUCED' : exists ? 'RESERVED' : 'READY' }] },
    }] };
  const manifest: ProductionManifest = { version: 1, purpose: 'REQUIREMENTS_ONLY', executionAuthorized: false, artifactDeliveryAvailable: true,
    jobId: 'synthetic-job', orderId: 'synthetic-order', createdAt: '2026-01-01T00:00:00Z', paymentRevision: 1,
    shippingAddress: { name: 'Émilie Synthetic', line1: '1 Fiction Lane', line2: '', city: 'London', region: '', postcode: 'SW1A 1AA', country: 'GB' },
    shippingService: 'Synthetic UK service', fulfillment: overview.items[0].fulfillment,
    items: [{ version: 1, orderId: 'synthetic-order', orderItemId: 'synthetic-line', versionId: 'synthetic-sold-edition', fulfillmentItemId: 'synthetic-item',
      quantity: 3, canceledQuantity: 0, remainingQuantity: 3, printProfile: 'synthetic-print-profile',
      artifact: { id: 'synthetic-artifact', kind: 'PRINT', sha256: 'b'.repeat(64), byteLength: 1024, pageCount: 1, widthPt: 842, heightPt: 595 } }] };
  return { history, preparation, overview, manifest };
}

export function syntheticReprint(mode = 'unreserved') {
  const original = syntheticProduction('delivered'), run = syntheticProduction(mode === 'unreserved' ? 'ready' : mode === 'foreign' ? 'started' : mode);
    if (mode === 'foreign') run.history.originalPrincipal = false;
  run.history.reservation.claimId = 'synthetic-reprint-claim'; run.history.reservation.quantity = 2;
  run.history.reservation.requirementsDigest = 'c'.repeat(64);
  run.history.progress.claimId = 'synthetic-reprint-claim'; run.history.progress.reservedQuantity = 2;
  run.history.progress.producedQuantity = Math.min(2, run.history.progress.producedQuantity);
  run.history.progress.shippedQuantity = Math.min(2, run.history.progress.shippedQuantity);
  run.history.progress.deliveredQuantity = Math.min(2, run.history.progress.deliveredQuantity);
  const detail: Awaited<ReturnType<typeof readReprint>> = { purpose: 'DELIVERED_COPY_REPLACEMENT_ONLY', executionAuthorized: false,
    authorizationId: 'synthetic-reprint', itemId: 'synthetic-item', authorizationSequence: 1, versionId: 'synthetic-sold-edition',
    printArtifactId: 'synthetic-artifact', originalDeliveryEventId: 'synthetic-original-delivery', replacementQuantity: 2, incidentKind: 'DAMAGED',
    createdAt: '2026-01-02T00:00:00Z', completedAt: mode === 'delivered' ? '2026-01-03T00:00:00Z' : null, closedAt: null,
    state: mode === 'delivered' ? 'DELIVERED' : 'UNRESOLVED', createsSale: false, createsCommission: false, changesOriginalCounts: false,
    reviewedRequirementsDigest: 'a'.repeat(64), review: { reviewerId: 'synthetic-reviewer', incidentReference: 'synthetic-incident',
      reason: 'Verified damaged copies after complete original delivery', evidenceReference: 'synthetic-reviewed-copy-evidence' },
    claim: mode === 'unreserved' ? null : { ...run.history, purpose: 'REPLACEMENT_EXECUTION_EVIDENCE_ONLY', authorizationId: 'synthetic-reprint', recoveryReviews: [] } };
  const preparation: Awaited<ReturnType<typeof prepareReprintClaim>> = { authorizationId: detail.authorizationId, jobId: 'synthetic-job',
    itemId: 'synthetic-item', quantity: 2, requirementsDigest: 'c'.repeat(64), purpose: 'REPLACEMENT_RESERVATION_ONLY', executionAuthorized: false, history: detail.claim };
  const review: Awaited<ReturnType<typeof prepareReprintAuthorization>> = { ...original.preparation, purpose: 'DELIVERED_COPY_REPLACEMENT_REVIEW',
    originalDeliveryEventId: detail.originalDeliveryEventId, reviewedRequirementsDigest: 'a'.repeat(64), maximumReplacementQuantity: 3,
    expectedAuthorizationSequence: 0, latest: null };
  return { detail, preparation, review };
}
