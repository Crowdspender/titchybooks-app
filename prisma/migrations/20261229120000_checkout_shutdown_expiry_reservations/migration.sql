BEGIN;

-- Describes a reviewed local selection only. No provider operation, evidence of
-- unpaid closure, or change to the original payment/order state follows an insert.
CREATE TABLE "CheckoutShutdownExpiryReservation" (
  "id" TEXT PRIMARY KEY,
  "incidentId" TEXT NOT NULL REFERENCES "CheckoutShutdownIncident"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "attemptId" TEXT NOT NULL UNIQUE REFERENCES "PaymentAttempt"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "requestKey" TEXT NOT NULL CHECK ("requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'),
  "sessionId" TEXT NOT NULL CHECK ("sessionId" ~ '^cs_[A-Za-z0-9_]{1,197}$'),
  "providerAccountId" TEXT NOT NULL,
  "livemode" BOOLEAN NOT NULL,
  "formats" "OrderItemFormat"[] NOT NULL,
  "confirmedCount" INTEGER NOT NULL CHECK ("confirmedCount" = 1),
  "basisDigest" TEXT NOT NULL CHECK ("basisDigest" ~ '^[a-f0-9]{64}$'),
  "snapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CheckoutShutdownExpiryReservation_incidentId_requestKey_key"
  ON "CheckoutShutdownExpiryReservation"("incidentId", "requestKey");
CREATE UNIQUE INDEX "CheckoutShutdownExpiryReservation_account_session_key"
  ON "CheckoutShutdownExpiryReservation"("providerAccountId", "livemode", "sessionId");
CREATE INDEX "CheckoutShutdownExpiryReservation_operatorId_idx" ON "CheckoutShutdownExpiryReservation"("operatorId");

-- Used by the local preview and by the insert backstop. A missing result is a
-- refusal; even a returned result requires a fresh canonical provider decision
-- before any future execution. Known sessions only: never replay a create.
CREATE FUNCTION "marketplace_shutdown_expiry_basis"(target_incident_id TEXT, target_attempt_id TEXT)
RETURNS TABLE("orderId" TEXT, "sessionId" TEXT, "providerAccountId" TEXT, "livemode" BOOLEAN,
  "formats" "OrderItemFormat"[], "expectedMinorAmount" INTEGER, "basisDigest" TEXT, "snapshot" JSONB)
LANGUAGE plpgsql AS $$
DECLARE
  incident "CheckoutShutdownIncident"; header "Order"; attempt "PaymentAttempt"; fence "CheckoutShutdownFence";
  covered INTEGER := 0; basket_formats "OrderItemFormat"[]; basket JSONB; request_digest TEXT; evidence JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT i.* INTO incident FROM "CheckoutShutdownIncident" i WHERE i."id" = target_incident_id;
  IF NOT FOUND THEN RETURN; END IF;
  FOR fence IN SELECT f.* FROM "CheckoutShutdownFence" f WHERE f."format" = ANY(incident."formats") ORDER BY f."format" FOR SHARE LOOP
    IF fence."incidentGeneration" IS DISTINCT FROM incident."generation" THEN RETURN; END IF;
    covered := covered + 1;
  END LOOP;
  IF covered <> cardinality(incident."formats") THEN RETURN; END IF;

  SELECT o.* INTO header FROM "Order" o JOIN "PaymentAttempt" a ON a."orderId" = o."id"
    WHERE a."id" = target_attempt_id FOR UPDATE OF o;
  IF NOT FOUND OR header."origin" <> 'MARKETPLACE' OR header."status" <> 'PENDING_PAYMENT' OR header."itemsSealedAt" IS NULL
    OR header."currency" IS DISTINCT FROM 'GBP' OR header."expectedMinorAmount" IS NULL
    OR header."paymentState" IS NULL OR header."paymentState" NOT IN ('UNPAID', 'FAILED') OR header."paymentHold"
    OR header."paidAt" IS NOT NULL OR header."manualSettlement" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" c WHERE c."orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "MarketplaceCancellation" c WHERE c."orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "MarketplaceSettlement" s WHERE s."orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "PaymentEvent" e WHERE e."source" = 'SIGNED_WEBHOOK' AND e."status" <> 'PROCESSED'
      AND (e."orderId" = header."id" OR e."attemptId" = target_attempt_id))
    THEN RETURN; END IF;

  SELECT a.* INTO attempt FROM "PaymentAttempt" a WHERE a."id" = target_attempt_id;
  IF NOT FOUND OR attempt."status" <> 'OPEN' OR attempt."requestStartedAt" IS NULL
    OR attempt."sessionId" IS NULL OR attempt."sessionId" !~ '^cs_[A-Za-z0-9_]{1,197}$'
    OR attempt."providerAccountId" IS DISTINCT FROM incident."providerAccountId" OR attempt."livemode" IS DISTINCT FROM incident."livemode"
    OR attempt."currency" IS DISTINCT FROM header."currency" OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount"
    OR attempt."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE'
    OR attempt."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM header."id"
    OR attempt."providerRequest"#>>'{metadata,attemptId}' IS DISTINCT FROM attempt."id"
    OR EXISTS (SELECT 1 FROM "PaymentAttempt" a WHERE a."orderId" = header."id" AND a."status" IN ('PROCESSING', 'SUCCEEDED', 'REVIEW'))
    THEN RETURN; END IF;

  request_digest := "marketplace_checkout_request_digest"(attempt."providerRequest");
  IF (SELECT count(*) FROM "PaymentAttemptDispatch" d WHERE d."attemptId" = attempt."id" AND d."initialRequest") <> 1
    OR EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" d LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id"
      WHERE d."attemptId" = attempt."id" AND (d."providerAccountId" IS DISTINCT FROM attempt."providerAccountId"
      OR d."livemode" IS DISTINCT FROM attempt."livemode" OR d."requestDigest" IS DISTINCT FROM request_digest
      OR r."outcome" IS DISTINCT FROM 'OBSERVED' OR r."sessionId" IS DISTINCT FROM attempt."sessionId"))
    THEN RETURN; END IF;

  SELECT array_agg(DISTINCT i."format"::text COLLATE "C" ORDER BY i."format"::text COLLATE "C")::"OrderItemFormat"[],
    jsonb_agg(jsonb_build_object('id', i."id", 'format', i."format", 'versionId', i."versionId", 'quantity', i."quantity") ORDER BY i."id")
    INTO basket_formats, basket FROM "OrderItem" i WHERE i."orderId" = header."id";
  IF basket_formats IS NULL OR NOT (basket_formats && incident."formats") THEN RETURN; END IF;

  evidence := jsonb_build_object('version', 1, 'incidentId', incident."id", 'generation', incident."generation"::text,
    'accountId', incident."providerAccountId", 'livemode', incident."livemode", 'orderId', header."id", 'attemptId', attempt."id",
    'paymentRevision', header."paymentRevision", 'paymentState', header."paymentState", 'currency', header."currency",
    'orderSessionId', header."stripeSessionId",
    'expectedMinorAmount', header."expectedMinorAmount", 'checkoutQuoteId', header."checkoutQuoteId",
    'quoteDigest', "marketplace_checkout_request_digest"(header."quoteSnapshot"), 'basket', basket,
    'attempts', (SELECT jsonb_agg(jsonb_build_object('id', a."id", 'sequence', a."sequence", 'status', a."status",
      'sessionId', a."sessionId", 'intentId', a."paymentIntentId", 'accountId', a."providerAccountId", 'livemode', a."livemode",
      'requestStartedAt', a."requestStartedAt", 'requestDigest', "marketplace_checkout_request_digest"(a."providerRequest"),
      'providerStateDigest', "marketplace_checkout_request_digest"(a."providerSnapshot")) ORDER BY a."sequence")
      FROM "PaymentAttempt" a WHERE a."orderId" = header."id"),
    'dispatches', "marketplace_checkout_dispatch_snapshot"(header."id"));
  RETURN QUERY SELECT header."id", attempt."sessionId", attempt."providerAccountId", attempt."livemode", basket_formats,
    header."expectedMinorAmount", "marketplace_checkout_request_digest"(evidence), evidence;
END;
$$;

CREATE FUNCTION "guard_checkout_shutdown_expiry_reservation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE basis RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT b.* INTO basis FROM "marketplace_shutdown_expiry_basis"(NEW."incidentId", NEW."attemptId") b;
  IF NOT FOUND OR ROW(NEW."sessionId", NEW."providerAccountId", NEW."livemode", NEW."formats", NEW."basisDigest")
    IS DISTINCT FROM ROW(basis."sessionId", basis."providerAccountId", basis."livemode", basis."formats", basis."basisDigest") THEN
    RAISE EXCEPTION 'Checkout shutdown expiry requires unchanged local selection and an active incident';
  END IF;
  NEW."snapshot" := basis."snapshot";
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutShutdownExpiryReservation_identity" BEFORE INSERT ON "CheckoutShutdownExpiryReservation"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_expiry_reservation"();
CREATE TRIGGER "CheckoutShutdownExpiryReservation_append_only" BEFORE UPDATE OR DELETE ON "CheckoutShutdownExpiryReservation"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownExpiryReservation_retained" BEFORE TRUNCATE ON "CheckoutShutdownExpiryReservation"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;
