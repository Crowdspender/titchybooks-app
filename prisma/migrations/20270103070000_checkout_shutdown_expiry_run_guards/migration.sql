BEGIN;

-- The partial unique index on ("reservationId") WHERE "kind" = 'EXECUTE'
-- forbade any second execution row, including a retry after a run that recorded
-- a RESULT without ever dispatching. Replace it with trigger guards that express
-- the real one-write rule: no new execution while a prior one is unfinished, and
-- none at all once any prior run has dispatched.
DROP INDEX IF EXISTS "CheckoutShutdownExpiryRun_one_execution";
CREATE OR REPLACE FUNCTION "guard_checkout_shutdown_expiry_run"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE selected "CheckoutShutdownExpiryReservation";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT r.* INTO selected FROM "CheckoutShutdownExpiryReservation" r WHERE r."id" = NEW."reservationId";
  IF NOT FOUND OR NOT "marketplace_shutdown_expiry_run_fence"(selected."incidentId") THEN
    RAISE EXCEPTION 'Checkout shutdown expiry requires an active incident';
  END IF;
  IF NEW."kind" = 'EXECUTE' AND NOT "marketplace_shutdown_expiry_run_unchanged"(selected) THEN
    RAISE EXCEPTION 'Checkout shutdown expiry execution requires an unchanged selection';
  END IF;
  IF NEW."kind" = 'EXECUTE' AND EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" prior
    WHERE prior."reservationId" = NEW."reservationId" AND prior."kind" = 'EXECUTE'
      AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRunEvent" e WHERE e."runId" = prior."id" AND e."phase" = 'RESULT')) THEN
    RAISE EXCEPTION 'Checkout shutdown expiry has an unfinished execution';
  END IF;
  IF NEW."kind" = 'EXECUTE' AND EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" prior
    JOIN "CheckoutShutdownExpiryRunEvent" e ON e."runId" = prior."id" AND e."phase" = 'DISPATCH'
    WHERE prior."reservationId" = NEW."reservationId") THEN
    RAISE EXCEPTION 'Checkout shutdown expiry already dispatched';
  END IF;
  IF NEW."kind" = 'RECOVER' AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" r
    WHERE r."reservationId" = NEW."reservationId" AND r."kind" = 'EXECUTE') THEN
    RAISE EXCEPTION 'Checkout shutdown expiry recovery requires a retained execution';
  END IF;
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;

COMMIT;
