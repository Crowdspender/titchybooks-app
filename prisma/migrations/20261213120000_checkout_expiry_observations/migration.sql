BEGIN;

-- An expiry response never certifies closure. Retain the subsequent canonical
-- observation separately, including nonterminal outcomes that require recovery.
ALTER TABLE "CheckoutCancellationObservation" DROP CONSTRAINT "CheckoutCancellationObservation_outcome_check";
ALTER TABLE "CheckoutCancellationObservation" ADD CONSTRAINT "CheckoutCancellationObservation_outcome_check"
  CHECK ("outcome" IN ('RECOVERY_STARTED','EXPIRY_STARTED','EXPIRY_UNCONFIRMED','EXPIRY_OBSERVED',
    'CANONICAL_FAILED','PENDING_RECOVERY','PROVIDER_CHANGED'));

COMMIT;
