BEGIN;

-- Local-only review. Read all affected formats (including mixed/unknown baskets)
-- without treating a different or unbound account as outside the sales fence.
-- Bounds protect the operational transaction; an overflow produces no usable digest.
CREATE FUNCTION "marketplace_shutdown_incident_review"(target_incident TEXT)
RETURNS TABLE("basisDigest" TEXT, "counts" JSONB) LANGUAGE plpgsql AS $$
DECLARE incident "CheckoutShutdownIncident";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT i.* INTO incident FROM "CheckoutShutdownIncident" i WHERE i."id" = target_incident;
  IF NOT FOUND OR NOT "marketplace_shutdown_expiry_run_fence"(target_incident) THEN RETURN; END IF;

  RETURN QUERY WITH
  orders AS MATERIALIZED (
    SELECT o."id", o."paymentRevision", o."status", o."paymentState", o."paymentHold", o."expectedMinorAmount", o."currency",
      o."stripeSessionId", o."itemsSealedAt" IS NOT NULL AS sealed,
      "marketplace_checkout_request_digest"(o."quoteSnapshot") AS quote_digest, b.formats,
      EXISTS (SELECT 1 FROM "MarketplaceSettlement" s WHERE s."orderId" = o."id") AS settlement,
      EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" c WHERE c."orderId" = o."id") AS cancellation_fence,
      EXISTS (SELECT 1 FROM "MarketplaceCancellation" c WHERE c."orderId" = o."id" AND c."kind" IN ('UNPAID_CLOSED', 'UNPAID_RECOVERED_CLOSED')) AS unpaid_cancellation,
      (o."paidAt" IS NOT NULL OR o."manualSettlement" IS NOT NULL) AS payment_recorded
    FROM "Order" o CROSS JOIN LATERAL (
      SELECT ARRAY(SELECT DISTINCT i."format"::text COLLATE "C" FROM "OrderItem" i WHERE i."orderId" = o."id" ORDER BY 1) AS formats
    ) b
    WHERE o."origin" = 'MARKETPLACE' AND (o."itemsSealedAt" IS NULL OR cardinality(b.formats) = 0 OR b.formats && incident."formats"::text[])
    ORDER BY o."id" COLLATE "C" LIMIT 1001
  ), attempts AS MATERIALIZED (
    SELECT a."id", a."orderId", a."sequence", a."status", a."sessionId", a."paymentIntentId", a."providerAccountId",
      a."livemode", a."expectedMinorAmount", a."currency", a."requestStartedAt" IS NOT NULL AS started,
      "marketplace_checkout_request_digest"(a."providerRequest") AS request_digest,
      "marketplace_checkout_request_digest"(a."providerSnapshot") AS provider_state_digest
    FROM "PaymentAttempt" a JOIN orders o ON o."id" = a."orderId" ORDER BY a."id" COLLATE "C" LIMIT 4001
  ), dispatches AS MATERIALIZED (
    SELECT d."id", d."attemptId", d."requestDigest", d."providerAccountId", d."livemode", d."initialRequest",
      r."id" AS result_id, r."outcome", r."sessionId"
    FROM "PaymentAttemptDispatch" d JOIN attempts a ON a."id" = d."attemptId"
    LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id" ORDER BY d."id" COLLATE "C" LIMIT 8001
  ), dispatch_by_attempt AS (
    SELECT d."attemptId", count(*) AS total, count(*) FILTER (WHERE d."initialRequest") AS initial,
      bool_or(d."outcome" IS DISTINCT FROM 'OBSERVED') AS unresolved,
      bool_or(d."providerAccountId" IS DISTINCT FROM a."providerAccountId" OR d."livemode" IS DISTINCT FROM a."livemode"
        OR d."requestDigest" IS DISTINCT FROM a.request_digest OR (d."outcome" = 'OBSERVED' AND
          (d."sessionId" IS NULL OR d."sessionId" IS DISTINCT FROM a."sessionId"))) AS conflict
    FROM dispatches d JOIN attempts a ON a."id" = d."attemptId" GROUP BY d."attemptId"
  ), attempt_review AS (
    SELECT a."id", (a."status" = 'PREPARED' AND NOT a.started AND d.total IS NULL AND a."providerAccountId" IS NULL
        AND a."sessionId" IS NULL AND a."paymentIntentId" IS NULL AND a.provider_state_digest IS NULL) AS never_dispatched,
      (a."providerAccountId" IS DISTINCT FROM incident."providerAccountId" OR a."livemode" IS DISTINCT FROM incident."livemode"
        OR a."sessionId" IS NULL OR a."sessionId" !~ '^cs_[A-Za-z0-9_]{1,197}$' OR COALESCE(d.conflict, false)) AS identity_review,
      (NOT a.started OR COALESCE(d.initial, 0) <> 1 OR COALESCE(d.unresolved, false)) AS dispatch_review
    FROM attempts a LEFT JOIN dispatch_by_attempt d ON d."attemptId" = a."id"
  ), pending_events AS MATERIALIZED (
    SELECT e."id", e."orderId", e."attemptId", e."status", e."providerAccountId", e."livemode", e."dataDigest"
    FROM "PaymentEvent" e WHERE e."source" = 'SIGNED_WEBHOOK' AND e."status" <> 'PROCESSED'
      AND (e."orderId" IN (SELECT o."id" FROM orders o) OR e."attemptId" IN (SELECT a."id" FROM attempts a)
        OR (e."orderId" IS NULL AND e."attemptId" IS NULL AND (e."providerAccountId" IS NULL OR e."providerAccountId" = incident."providerAccountId")
          AND (e."livemode" IS NULL OR e."livemode" = incident."livemode")))
    ORDER BY e."id" COLLATE "C" LIMIT 4001
  ), expiry_runs AS MATERIALIZED (
    SELECT x."id", r."attemptId", x."kind", d."proofDigest" AS dispatch_proof, d."intentId" AS dispatch_intent,
      e."observation", e."expiryResponse", e."proofDigest" AS result_proof
    FROM "CheckoutShutdownExpiryReservation" r JOIN "CheckoutShutdownExpiryRun" x ON x."reservationId" = r."id"
    LEFT JOIN "CheckoutShutdownExpiryRunEvent" d ON d."runId" = x."id" AND d."phase" = 'DISPATCH'
    LEFT JOIN "CheckoutShutdownExpiryRunEvent" e ON e."runId" = x."id" AND e."phase" = 'RESULT'
    WHERE r."incidentId" = target_incident ORDER BY x."id" COLLATE "C" LIMIT 4001
  ), stats AS (
    SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM attempts) AS attempts,
      (SELECT count(*) FROM dispatches) AS dispatches, (SELECT count(*) FROM pending_events) AS events,
      (SELECT count(*) FROM expiry_runs) AS runs
  )
  SELECT CASE WHEN stats.orders <= 1000 AND stats.attempts <= 4000 AND stats.dispatches <= 8000 AND stats.events <= 4000 AND stats.runs <= 4000
    THEN "marketplace_checkout_request_digest"(jsonb_build_object('version', 1, 'incident', incident."id", 'generation', incident."generation"::text,
      'account', incident."providerAccountId", 'mode', incident."livemode", 'formats', incident."formats",
      'orders', (SELECT jsonb_agg(to_jsonb(o) ORDER BY o."id" COLLATE "C") FROM orders o),
      'attempts', (SELECT jsonb_agg(to_jsonb(a) ORDER BY a."id" COLLATE "C") FROM attempts a),
      'dispatches', (SELECT jsonb_agg(to_jsonb(d) ORDER BY d."id" COLLATE "C") FROM dispatches d),
      'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e."id" COLLATE "C") FROM pending_events e),
      'expiryRuns', (SELECT jsonb_agg(to_jsonb(x) ORDER BY x."id" COLLATE "C") FROM expiry_runs x))) END,
    jsonb_build_object('orders', stats.orders, 'attempts', stats.attempts, 'dispatches', stats.dispatches, 'unresolvedSignedWebhooks', stats.events,
      'unclassifiedOrders', (SELECT count(*) FROM orders o WHERE NOT o.sealed OR cardinality(o.formats) = 0),
      'unboundOrderSessions', (SELECT count(*) FROM orders o WHERE o."stripeSessionId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM attempts a
        WHERE a."orderId" = o."id" AND a."sessionId" = o."stripeSessionId")),
      'paymentHoldOrders', (SELECT count(*) FROM orders o WHERE o."paymentHold"),
      'permanentCancellationOrders', (SELECT count(*) FROM orders o WHERE o.cancellation_fence OR o.unpaid_cancellation),
      'paymentReviewAttempts', (SELECT count(*) FROM attempts a JOIN orders o ON o."id" = a."orderId"
        WHERE a."status" IN ('PROCESSING', 'REVIEW') OR (a."status" = 'SUCCEEDED' AND NOT o.settlement)),
      'neverDispatchedAttempts', (SELECT count(*) FROM attempt_review a WHERE a.never_dispatched),
      'attemptsRequiringCanonicalReview', (SELECT count(*) FROM attempt_review a WHERE NOT a.never_dispatched),
      'identityReviewAttempts', (SELECT count(*) FROM attempt_review a WHERE NOT a.never_dispatched AND a.identity_review),
      'dispatchReviewAttempts', (SELECT count(*) FROM attempt_review a WHERE NOT a.never_dispatched AND a.dispatch_review),
      'expiryRunsAwaitingObservation', (SELECT count(*) FROM expiry_runs x WHERE x."observation" IS NULL),
      'historicalUnpaidClosureObservations', (SELECT count(*) FROM expiry_runs x WHERE x."observation" = 'UNPAID_SESSION_CLOSED'))
  FROM stats;
END;
$$;

-- An explicit request records actor intent but has no fence-write capability.
-- There is intentionally no approved/released state while provider discovery
-- and resumption qualification are unavailable in this build.
CREATE TABLE "CheckoutShutdownResumptionRequest" (
  "id" TEXT PRIMARY KEY,
  "incidentId" TEXT NOT NULL REFERENCES "CheckoutShutdownIncident"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "requestKey" TEXT NOT NULL CHECK ("requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'),
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 500),
  "basisDigest" TEXT NOT NULL CHECK ("basisDigest" ~ '^[a-f0-9]{64}$'),
  "localCounts" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CheckoutShutdownResumptionRequest_incidentId_requestKey_key"
  ON "CheckoutShutdownResumptionRequest"("incidentId", "requestKey");
CREATE INDEX "CheckoutShutdownResumptionRequest_operatorId_idx" ON "CheckoutShutdownResumptionRequest"("operatorId");

CREATE FUNCTION "guard_checkout_shutdown_resumption_request"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE basis RECORD;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT b.* INTO basis FROM "marketplace_shutdown_incident_review"(NEW."incidentId") b;
  IF NOT FOUND OR basis."basisDigest" IS NULL OR basis."basisDigest" IS DISTINCT FROM NEW."basisDigest" THEN
    RAISE EXCEPTION 'Checkout shutdown resumption request requires an unchanged bounded local review';
  END IF;
  NEW."localCounts" := basis."counts";
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutShutdownResumptionRequest_identity" BEFORE INSERT ON "CheckoutShutdownResumptionRequest"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_resumption_request"();
CREATE TRIGGER "CheckoutShutdownResumptionRequest_append_only" BEFORE UPDATE OR DELETE ON "CheckoutShutdownResumptionRequest"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownResumptionRequest_retained" BEFORE TRUNCATE ON "CheckoutShutdownResumptionRequest"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;