BEGIN;

CREATE TABLE "CheckoutShutdownExpiryRun" (
  "id" TEXT PRIMARY KEY,
  "reservationId" TEXT NOT NULL REFERENCES "CheckoutShutdownExpiryReservation"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "requestKey" TEXT NOT NULL CHECK ("requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('EXECUTE', 'RECOVER')),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CheckoutShutdownExpiryRun_reservationId_requestKey_key"
  ON "CheckoutShutdownExpiryRun"("reservationId", "requestKey");
CREATE UNIQUE INDEX "CheckoutShutdownExpiryRun_one_execution"
  ON "CheckoutShutdownExpiryRun"("reservationId") WHERE "kind" = 'EXECUTE';
CREATE INDEX "CheckoutShutdownExpiryRun_operatorId_idx" ON "CheckoutShutdownExpiryRun"("operatorId");

CREATE TABLE "CheckoutShutdownExpiryRunEvent" (
  "runId" TEXT NOT NULL REFERENCES "CheckoutShutdownExpiryRun"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "phase" TEXT NOT NULL CHECK ("phase" IN ('DISPATCH', 'RESULT')),
  "observation" TEXT NOT NULL CHECK ("observation" IN ('OPEN_OBSERVED', 'UNPAID_SESSION_CLOSED',
    'PAYMENT_RECONCILIATION', 'REVIEW_REQUIRED', 'PROVIDER_UNAVAILABLE', 'LOCAL_CHANGED', 'UNKNOWN')),
  "proofDigest" TEXT CHECK ("proofDigest" ~ '^[a-f0-9]{64}$'),
  "intentId" TEXT CHECK ("intentId" ~ '^pi_[A-Za-z0-9_]{1,197}$'),
  "expiryResponse" TEXT NOT NULL CHECK ("expiryResponse" IN ('NOT_ATTEMPTED', 'ACKNOWLEDGED', 'UNKNOWN')),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("runId", "phase"),
  CHECK (CASE WHEN "observation" IN ('OPEN_OBSERVED', 'UNPAID_SESSION_CLOSED', 'PAYMENT_RECONCILIATION')
    THEN "proofDigest" IS NOT NULL ELSE "proofDigest" IS NULL END),
  CHECK ("phase" <> 'DISPATCH' OR ("observation" = 'OPEN_OBSERVED' AND "expiryResponse" = 'NOT_ATTEMPTED')),
  CHECK ("phase" = 'DISPATCH' OR "intentId" IS NULL)
);

-- Lock the retained generation, including on a read-only recovery. A local
-- selection can no longer qualify for a write while still needing recovery.
CREATE FUNCTION "marketplace_shutdown_expiry_run_fence"(target_incident TEXT) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE incident "CheckoutShutdownIncident"; fence "CheckoutShutdownFence"; covered INTEGER := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT i.* INTO incident FROM "CheckoutShutdownIncident" i WHERE i."id" = target_incident;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  FOR fence IN SELECT f.* FROM "CheckoutShutdownFence" f WHERE f."format" = ANY(incident."formats") ORDER BY f."format" FOR SHARE LOOP
    IF fence."incidentGeneration" IS DISTINCT FROM incident."generation" THEN RETURN FALSE; END IF;
    covered := covered + 1;
  END LOOP;
  RETURN covered = cardinality(incident."formats");
END;
$$;

CREATE FUNCTION "marketplace_shutdown_expiry_run_unchanged"(selected "CheckoutShutdownExpiryReservation") RETURNS BOOLEAN LANGUAGE plpgsql AS $$
DECLARE basis RECORD;
BEGIN
  SELECT b.* INTO basis FROM "marketplace_shutdown_expiry_basis"(selected."incidentId", selected."attemptId") b;
  IF NOT FOUND THEN RETURN FALSE; END IF;
  RETURN ROW(selected."sessionId", selected."providerAccountId", selected."livemode", selected."formats", selected."basisDigest")
    IS NOT DISTINCT FROM ROW(basis."sessionId", basis."providerAccountId", basis."livemode", basis."formats", basis."basisDigest");
END;
$$;

CREATE FUNCTION "guard_checkout_shutdown_expiry_run"() RETURNS trigger LANGUAGE plpgsql AS $$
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
  IF NEW."kind" = 'RECOVER' AND NOT EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" r
    WHERE r."reservationId" = NEW."reservationId" AND r."kind" = 'EXECUTE') THEN
    RAISE EXCEPTION 'Checkout shutdown expiry recovery requires a retained execution';
  END IF;
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE FUNCTION "guard_checkout_shutdown_expiry_run_event"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE run "CheckoutShutdownExpiryRun"; selected "CheckoutShutdownExpiryReservation"; dispatched BOOLEAN;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT r.* INTO STRICT run FROM "CheckoutShutdownExpiryRun" r WHERE r."id" = NEW."runId";
  IF NEW."phase" = 'DISPATCH' THEN
    PERFORM "marketplace_finance_admin"(run."operatorId");
    SELECT r.* INTO STRICT selected FROM "CheckoutShutdownExpiryReservation" r WHERE r."id" = run."reservationId";
    IF run."kind" <> 'EXECUTE' OR EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRun" r
      WHERE r."reservationId" = run."reservationId" AND r."kind" = 'RECOVER') OR EXISTS (
      SELECT 1 FROM "CheckoutShutdownExpiryRunEvent" e WHERE e."runId" = run."id" AND e."phase" = 'RESULT'
    ) OR NOT "marketplace_shutdown_expiry_run_unchanged"(selected) THEN
      RAISE EXCEPTION 'Checkout shutdown expiry dispatch is no longer permitted';
    END IF;
  ELSIF NEW."phase" = 'RESULT' THEN
    -- Publication never depends on continued actor authority, local payment
    -- state, or provider availability. It records only a session observation.
    dispatched := EXISTS (SELECT 1 FROM "CheckoutShutdownExpiryRunEvent" e WHERE e."runId" = run."id" AND e."phase" = 'DISPATCH');
    IF NOT dispatched AND NEW."expiryResponse" <> 'NOT_ATTEMPTED' THEN
      RAISE EXCEPTION 'Checkout shutdown expiry result has no dispatch marker';
    END IF;
  END IF;
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER "CheckoutShutdownExpiryRun_guard" BEFORE INSERT ON "CheckoutShutdownExpiryRun"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_expiry_run"();
CREATE TRIGGER "CheckoutShutdownExpiryRunEvent_guard" BEFORE INSERT ON "CheckoutShutdownExpiryRunEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_expiry_run_event"();
CREATE TRIGGER "CheckoutShutdownExpiryRun_append_only" BEFORE UPDATE OR DELETE ON "CheckoutShutdownExpiryRun"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownExpiryRunEvent_append_only" BEFORE UPDATE OR DELETE ON "CheckoutShutdownExpiryRunEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownExpiryRun_retained" BEFORE TRUNCATE ON "CheckoutShutdownExpiryRun"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownExpiryRunEvent_retained" BEFORE TRUNCATE ON "CheckoutShutdownExpiryRunEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;