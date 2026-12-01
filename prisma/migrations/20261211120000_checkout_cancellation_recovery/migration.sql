BEGIN;

-- No historical dispatch provenance, provider operations, or sales enablement.
CREATE TABLE "CheckoutCancellationRequest" (
  "id" TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestKey" TEXT NOT NULL CHECK (length("requestKey") BETWEEN 16 AND 128),
  "payloadDigest" TEXT NOT NULL CHECK ("payloadDigest" ~ '^[a-f0-9]{64}$'),
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 10 AND 1000),
  "orderRevision" INTEGER NOT NULL CHECK ("orderRevision" >= 0),
  "attemptSnapshot" JSONB NOT NULL CHECK (jsonb_typeof("attemptSnapshot") = 'array'),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CheckoutCancellationRequest_orderId_key" ON "CheckoutCancellationRequest"("orderId");
CREATE UNIQUE INDEX "CheckoutCancellationRequest_orderId_requestKey_key" ON "CheckoutCancellationRequest"("orderId","requestKey");
CREATE INDEX "CheckoutCancellationRequest_operatorId_idx" ON "CheckoutCancellationRequest"("operatorId");
CREATE INDEX "CheckoutCancellationRequest_createdAt_id_idx" ON "CheckoutCancellationRequest"("createdAt","id");
CREATE TABLE "CheckoutCancellationObservation" (
  "id" TEXT PRIMARY KEY,
  "requestId" TEXT NOT NULL REFERENCES "CheckoutCancellationRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL CHECK ("outcome" IN ('RECOVERY_STARTED','EXPIRY_STARTED','EXPIRY_UNCONFIRMED','CANONICAL_FAILED','PENDING_RECOVERY','PROVIDER_CHANGED')),
  "evidence" JSONB NOT NULL CHECK (jsonb_typeof("evidence") = 'object'),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CheckoutCancellationObservation_requestId_createdAt_id_idx" ON "CheckoutCancellationObservation"("requestId","createdAt","id");
CREATE INDEX "CheckoutCancellationObservation_operatorId_idx" ON "CheckoutCancellationObservation"("operatorId");
CREATE TABLE "CheckoutCancellationResolution" (
  "id" TEXT PRIMARY KEY,
  "requestId" TEXT NOT NULL REFERENCES "CheckoutCancellationRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL CHECK ("outcome" IN ('CLOSED_UNPAID','PAYMENT_WON')),
  "evidence" JSONB NOT NULL CHECK (jsonb_typeof("evidence") = 'object'),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CheckoutCancellationResolution_requestId_key" ON "CheckoutCancellationResolution"("requestId");
CREATE INDEX "CheckoutCancellationResolution_operatorId_idx" ON "CheckoutCancellationResolution"("operatorId");
CREATE TABLE "PaymentAttemptDispatch" (
  "id" TEXT PRIMARY KEY,
  "attemptId" TEXT NOT NULL REFERENCES "PaymentAttempt"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestDigest" TEXT NOT NULL CHECK ("requestDigest" ~ '^[a-f0-9]{64}$'),
  "providerAccountId" TEXT NOT NULL CHECK (length("providerAccountId") BETWEEN 1 AND 200),
  "livemode" BOOLEAN NOT NULL,
  "initialRequest" BOOLEAN NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PaymentAttemptDispatch_attemptId_createdAt_id_idx" ON "PaymentAttemptDispatch"("attemptId","createdAt","id");
CREATE TABLE "PaymentAttemptDispatchResult" (
  "id" TEXT PRIMARY KEY,
  "dispatchId" TEXT NOT NULL REFERENCES "PaymentAttemptDispatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL CHECK ("outcome" IN ('OBSERVED','UNKNOWN')),
  "sessionId" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PaymentAttemptDispatchResult_shape" CHECK (("outcome" = 'OBSERVED' AND length("sessionId") BETWEEN 1 AND 200) OR ("outcome" = 'UNKNOWN' AND "sessionId" IS NULL))
);
CREATE UNIQUE INDEX "PaymentAttemptDispatchResult_dispatchId_key" ON "PaymentAttemptDispatchResult"("dispatchId");

ALTER TABLE "MarketplaceCancellation" ADD COLUMN "checkoutCancellationId" TEXT REFERENCES "CheckoutCancellationRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "MarketplaceCancellation_checkoutCancellationId_key" ON "MarketplaceCancellation"("checkoutCancellationId");
ALTER TABLE "MarketplaceCancellation" DROP CONSTRAINT "MarketplaceCancellation_kind_check", DROP CONSTRAINT "MarketplaceCancellation_shape";
ALTER TABLE "MarketplaceCancellation" ADD CONSTRAINT "MarketplaceCancellation_shape" CHECK (
  ("kind" = 'UNPAID_CLOSED' AND "refundId" IS NULL AND "checkoutCancellationId" IS NULL AND "priorStatus" = 'PENDING_PAYMENT') OR
  ("kind" = 'PAID_REFUND_REQUESTED' AND "refundId" IS NOT NULL AND "checkoutCancellationId" IS NULL AND "priorStatus" IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED')) OR
  ("kind" = 'UNPAID_RECOVERED_CLOSED' AND "refundId" IS NULL AND "checkoutCancellationId" IS NOT NULL AND "priorStatus" = 'PENDING_PAYMENT'));

-- Canonical database JSON digests avoid application/JSONB key-order disagreement.
CREATE FUNCTION "marketplace_checkout_request_digest"(request JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to(request::text,'UTF8')),'hex')
$$;
CREATE FUNCTION "marketplace_checkout_attempt_snapshot"(order_id TEXT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id',a."id",'sequence',a."sequence",'idempotencyKey',a."idempotencyKey",
    'expectedMinorAmount',a."expectedMinorAmount",'currency',a."currency",'livemode',a."livemode",
    'requestDigest',"marketplace_checkout_request_digest"(a."providerRequest")) ORDER BY a."sequence"),'[]'::jsonb)
  FROM "PaymentAttempt" a WHERE a."orderId" = order_id
$$;
CREATE FUNCTION "marketplace_checkout_dispatch_snapshot"(order_id TEXT) RETURNS JSONB LANGUAGE sql STABLE AS $$
  SELECT COALESCE(jsonb_agg(jsonb_build_object('id',d."id",'attemptId',d."attemptId",'requestDigest',d."requestDigest",
    'providerAccountId',d."providerAccountId",'livemode',d."livemode",'initialRequest',d."initialRequest",
    'resultId',r."id",'outcome',r."outcome",'sessionId',r."sessionId") ORDER BY d."id"),'[]'::jsonb)
  FROM "PaymentAttemptDispatch" d JOIN "PaymentAttempt" a ON a."id" = d."attemptId"
  LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id" WHERE a."orderId" = order_id
$$;

CREATE FUNCTION "guard_checkout_cancellation_request"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order";
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR header."status" <> 'PENDING_PAYMENT' OR header."itemsSealedAt" IS NULL
    OR header."paidAt" IS NOT NULL OR header."manualSettlement" IS NOT NULL
    OR EXISTS (SELECT 1 FROM "MarketplaceSettlement" WHERE "orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = header."id" AND "kind" IN ('UNPAID_CLOSED','UNPAID_RECOVERED_CLOSED'))
    OR NEW."orderRevision" IS DISTINCT FROM header."paymentRevision"
    OR NEW."attemptSnapshot" IS DISTINCT FROM "marketplace_checkout_attempt_snapshot"(header."id") THEN
    RAISE EXCEPTION 'Checkout cancellation requires unchanged sealed pending marketplace history';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutCancellationRequest_identity" BEFORE INSERT ON "CheckoutCancellationRequest" FOR EACH ROW EXECUTE FUNCTION "guard_checkout_cancellation_request"();
CREATE FUNCTION "guard_checkout_cancellation_actor"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  SELECT "orderId" INTO order_id FROM "CheckoutCancellationRequest" WHERE "id" = NEW."requestId";
  PERFORM "marketplace_finance_lock"(ARRAY[order_id], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = order_id));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutCancellationObservation_identity" BEFORE INSERT ON "CheckoutCancellationObservation" FOR EACH ROW EXECUTE FUNCTION "guard_checkout_cancellation_actor"();
CREATE TRIGGER "CheckoutCancellationResolution_actor" BEFORE INSERT ON "CheckoutCancellationResolution" FOR EACH ROW EXECUTE FUNCTION "guard_checkout_cancellation_actor"();
CREATE TRIGGER "CheckoutCancellationRequest_append_only" BEFORE UPDATE OR DELETE ON "CheckoutCancellationRequest" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutCancellationObservation_append_only" BEFORE UPDATE OR DELETE ON "CheckoutCancellationObservation" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutCancellationResolution_append_only" BEFORE UPDATE OR DELETE ON "CheckoutCancellationResolution" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "PaymentAttemptDispatch_append_only" BEFORE UPDATE OR DELETE ON "PaymentAttemptDispatch" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "PaymentAttemptDispatchResult_append_only" BEFORE UPDATE OR DELETE ON "PaymentAttemptDispatchResult" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "guard_marketplace_checkout_dispatch"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt "PaymentAttempt"; header "Order";
BEGIN
  SELECT o.* INTO header FROM "Order" o JOIN "PaymentAttempt" a ON a."orderId" = o."id" WHERE a."id" = NEW."attemptId" FOR UPDATE OF o;
  SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = NEW."attemptId";
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR header."status" <> 'PENDING_PAYMENT' OR header."paymentHold"
    OR EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" WHERE "orderId" = header."id")
    OR attempt."sessionId" IS NOT NULL OR attempt."status" NOT IN ('PREPARED','AMBIGUOUS')
    OR NEW."initialRequest" IS DISTINCT FROM (attempt."requestStartedAt" IS NULL)
    OR NEW."requestDigest" IS DISTINCT FROM "marketplace_checkout_request_digest"(attempt."providerRequest")
    OR NEW."livemode" IS DISTINCT FROM attempt."livemode"
    OR (attempt."providerAccountId" IS NOT NULL AND NEW."providerAccountId" IS DISTINCT FROM attempt."providerAccountId") THEN
    RAISE EXCEPTION 'Marketplace checkout dispatch requires unfenced frozen issuance';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttemptDispatch_identity" BEFORE INSERT ON "PaymentAttemptDispatch" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_checkout_dispatch"();
CREATE FUNCTION "guard_marketplace_checkout_dispatch_result"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order";
BEGIN
  SELECT o.* INTO header FROM "Order" o JOIN "PaymentAttempt" a ON a."orderId" = o."id"
    JOIN "PaymentAttemptDispatch" d ON d."attemptId" = a."id" WHERE d."id" = NEW."dispatchId" FOR UPDATE OF o;
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' THEN RAISE EXCEPTION 'Dispatch completion requires a retained marketplace invocation'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttemptDispatchResult_identity" BEFORE INSERT ON "PaymentAttemptDispatchResult" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_checkout_dispatch_result"();
CREATE FUNCTION "fence_marketplace_checkout_attempt"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "id" FROM "Order" WHERE "id" = NEW."orderId" FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" WHERE "orderId" = NEW."orderId") THEN
    IF TG_OP = 'INSERT' THEN RAISE EXCEPTION 'Checkout cancellation permanently fences new issuance'; END IF;
    IF (OLD."requestStartedAt" IS NULL AND NEW."requestStartedAt" IS NOT NULL)
      OR (OLD."providerAccountId" IS NULL AND NEW."providerAccountId" IS NOT NULL) THEN
      RAISE EXCEPTION 'Checkout cancellation permanently fences provider request start';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttempt_checkout_fence" BEFORE INSERT OR UPDATE ON "PaymentAttempt" FOR EACH ROW EXECUTE FUNCTION "fence_marketplace_checkout_attempt"();

-- Closure evidence covers every retained started attempt, not merely the header pointer.
CREATE FUNCTION "marketplace_checkout_closure_safe"(request_id TEXT, evidence JSONB) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE request "CheckoutCancellationRequest"; header "Order"; attempt "PaymentAttempt"; closure JSONB; proof JSONB;
BEGIN
  SELECT * INTO request FROM "CheckoutCancellationRequest" WHERE "id" = request_id;
  SELECT * INTO header FROM "Order" WHERE "id" = request."orderId";
  IF request."id" IS NULL OR header."origin" IS DISTINCT FROM 'MARKETPLACE' OR header."status" <> 'PENDING_PAYMENT'
    OR header."itemsSealedAt" IS NULL OR header."paidAt" IS NOT NULL OR header."manualSettlement" IS NOT NULL OR header."paymentHold"
    OR EXISTS (SELECT 1 FROM "MarketplaceSettlement" WHERE "orderId" = header."id")
    OR EXISTS (SELECT 1 FROM "PaymentEvent" WHERE "orderId" = header."id" AND "source" = 'SIGNED_WEBHOOK' AND "status" <> 'PROCESSED')
    OR evidence->'version' IS DISTINCT FROM '1'::jsonb OR evidence->'revision' IS DISTINCT FROM to_jsonb(header."paymentRevision")
    OR request."attemptSnapshot" IS DISTINCT FROM "marketplace_checkout_attempt_snapshot"(header."id")
    OR evidence->'attemptSnapshot' IS DISTINCT FROM request."attemptSnapshot"
    OR evidence->'dispatchSnapshot' IS DISTINCT FROM "marketplace_checkout_dispatch_snapshot"(header."id")
    OR jsonb_typeof(evidence->'closures') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF jsonb_array_length(evidence->'closures') <> (SELECT count(*) FROM "PaymentAttempt" WHERE "orderId" = header."id" AND "requestStartedAt" IS NOT NULL)
    OR (SELECT count(DISTINCT v->>'attemptId') FROM jsonb_array_elements(evidence->'closures') v) <> jsonb_array_length(evidence->'closures') THEN RETURN false; END IF;
  FOR attempt IN SELECT * FROM "PaymentAttempt" WHERE "orderId" = header."id" LOOP
    IF attempt."requestStartedAt" IS NULL THEN
      IF attempt."status" <> 'PREPARED' OR attempt."providerAccountId" IS NOT NULL OR attempt."sessionId" IS NOT NULL OR attempt."paymentIntentId" IS NOT NULL
        OR EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" WHERE "attemptId" = attempt."id") THEN RETURN false; END IF;
      CONTINUE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" WHERE "attemptId" = attempt."id" AND "initialRequest")
      OR EXISTS (SELECT 1 FROM "PaymentAttemptDispatch" d LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id"
        WHERE d."attemptId" = attempt."id" AND (r."id" IS NULL OR d."requestDigest" IS DISTINCT FROM "marketplace_checkout_request_digest"(attempt."providerRequest")
          OR d."providerAccountId" IS DISTINCT FROM attempt."providerAccountId" OR d."livemode" IS DISTINCT FROM attempt."livemode"
          OR (r."outcome" = 'OBSERVED' AND r."sessionId" IS DISTINCT FROM attempt."sessionId"))) THEN RETURN false; END IF;
    SELECT v INTO closure FROM jsonb_array_elements(evidence->'closures') v WHERE v->>'attemptId' = attempt."id";
    proof := closure->'financialProof';
    IF closure IS NULL OR closure->>'sessionStatus' IS DISTINCT FROM 'expired' OR closure->>'sessionPaymentStatus' IS DISTINCT FROM 'unpaid'
      OR closure->'recoveryEnabled' IS DISTINCT FROM 'false'::jsonb
      OR closure->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR attempt."sessionId" IS NULL
      OR closure->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR (attempt."paymentIntentId" IS NULL AND closure->'intentStatus' IS DISTINCT FROM 'null'::jsonb)
      OR (attempt."paymentIntentId" IS NOT NULL AND closure->>'intentStatus' IS DISTINCT FROM 'canceled')
      OR attempt."status" IS DISTINCT FROM 'EXPIRED' OR proof IS DISTINCT FROM attempt."providerSnapshot"
      OR proof->>'attemptId' IS DISTINCT FROM attempt."id" OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId"
      OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR proof->>'status' IS DISTINCT FROM 'EXPIRED' OR proof->>'currency' IS DISTINCT FROM 'GBP'
      OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount") OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'receivedMinor' IS DISTINCT FROM '0'::jsonb OR proof->'refunds' IS DISTINCT FROM '[]'::jsonb
      OR proof->'disputes' IS DISTINCT FROM '[]'::jsonb OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
      OR COALESCE(proof->'unmatchedSessionIds','[]'::jsonb) <> '[]'::jsonb
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId" OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId" OR attempt."providerAccountId" IS NULL
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode") OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode") THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END;
$$;
CREATE FUNCTION "guard_checkout_cancellation_resolution"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "CheckoutCancellationRequest"; header "Order"; settlement "MarketplaceSettlement";
BEGIN
  SELECT * INTO request FROM "CheckoutCancellationRequest" WHERE "id" = NEW."requestId";
  SELECT * INTO header FROM "Order" WHERE "id" = request."orderId";
  IF NEW."outcome" = 'CLOSED_UNPAID' THEN
    IF NOT COALESCE("marketplace_checkout_closure_safe"(request."id",NEW."evidence"),false) THEN RAISE EXCEPTION 'Unpaid recovered closure requires complete fresh terminal proof'; END IF;
  ELSE
    SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = request."orderId";
    IF settlement."source" IS DISTINCT FROM 'STRIPE' OR header."status" NOT IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED')
      OR header."paidAt" IS NULL OR header."paymentHold" OR header."paymentState" <> 'PAID'
      OR NEW."evidence"->>'settlementId' IS DISTINCT FROM settlement."id"
      OR NEW."evidence"->'settlementEvidence' IS DISTINCT FROM settlement."evidence"
      OR NOT COALESCE("marketplace_finance_payment_clean"(header."id"),false) THEN RAISE EXCEPTION 'Payment-won recovery requires durable clean Stripe settlement'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutCancellationResolution_identity" BEFORE INSERT ON "CheckoutCancellationResolution" FOR EACH ROW EXECUTE FUNCTION "guard_checkout_cancellation_resolution"();

-- Keep the old bounded identity guard for both original cancellation kinds.
DROP TRIGGER "MarketplaceCancellation_identity" ON "MarketplaceCancellation";
CREATE TRIGGER "MarketplaceCancellation_identity" BEFORE INSERT ON "MarketplaceCancellation" FOR EACH ROW WHEN (NEW."kind" <> 'UNPAID_RECOVERED_CLOSED') EXECUTE FUNCTION "guard_marketplace_cancellation"();
CREATE FUNCTION "guard_recovered_marketplace_cancellation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "CheckoutCancellationRequest"; resolution "CheckoutCancellationResolution"; header "Order";
BEGIN
  SELECT * INTO request FROM "CheckoutCancellationRequest" WHERE "id" = NEW."checkoutCancellationId";
  PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO resolution FROM "CheckoutCancellationResolution" WHERE "requestId" = request."id";
  SELECT * INTO header FROM "Order" WHERE "id" = request."orderId";
  IF resolution."outcome" IS DISTINCT FROM 'CLOSED_UNPAID' OR header."status" <> 'PENDING_PAYMENT'
    OR NEW."orderId" IS DISTINCT FROM request."orderId" OR NEW."requestKey" IS DISTINCT FROM request."requestKey"
    OR NEW."reason" IS DISTINCT FROM request."reason" OR NEW."payloadDigest" IS DISTINCT FROM request."payloadDigest"
    OR NEW."operatorId" IS DISTINCT FROM resolution."operatorId" THEN RAISE EXCEPTION 'Recovered cancellation requires its exact retained closure resolution'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceCancellation_recovered_identity" BEFORE INSERT ON "MarketplaceCancellation" FOR EACH ROW WHEN (NEW."kind" = 'UNPAID_RECOVERED_CLOSED') EXECUTE FUNCTION "guard_recovered_marketplace_cancellation"();
CREATE OR REPLACE FUNCTION "protect_marketplace_cancelled_order"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."origin" = 'MARKETPLACE' THEN
    IF EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = OLD."id" AND "kind" = 'UNPAID_CLOSED') THEN
      IF NEW."status" <> 'CANCELLED' OR NEW."paidAt" IS NOT NULL OR NEW."manualSettlement" IS NOT NULL OR NEW."stripeSessionId" IS NOT NULL THEN RAISE EXCEPTION 'Closed unpaid marketplace issuance cannot be revived or settled'; END IF;
    ELSIF EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = OLD."id" AND "kind" = 'UNPAID_RECOVERED_CLOSED') THEN
      IF NEW."status" <> 'CANCELLED' OR NEW."paidAt" IS NOT NULL OR NEW."manualSettlement" IS NOT NULL OR NEW."stripeSessionId" IS DISTINCT FROM OLD."stripeSessionId" THEN RAISE EXCEPTION 'Recovered unpaid marketplace closure cannot be revived or settled'; END IF;
    ELSIF NEW."status" = 'CANCELLED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'Marketplace cancellation requires a separate retained intent, not a paid or shipping status edit';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION "protect_marketplace_cancelled_attempt"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT; header "Order";
BEGIN
  IF TG_OP = 'DELETE' THEN order_id := OLD."orderId"; ELSE order_id := NEW."orderId"; END IF;
  SELECT * INTO header FROM "Order" WHERE "id" = order_id FOR UPDATE;
  IF header."origin" = 'MARKETPLACE' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Marketplace payment attempts must be retained'; END IF;
    IF EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = order_id AND "kind" = 'UNPAID_RECOVERED_CLOSED') THEN
      IF TG_OP = 'INSERT' THEN RAISE EXCEPTION 'Recovered unpaid marketplace closure cannot create payment attempts'; END IF;
    ELSIF header."status" = 'CANCELLED' OR EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = order_id AND "kind" = 'UNPAID_CLOSED') THEN
      RAISE EXCEPTION 'Closed unpaid marketplace issuance cannot create or change a payment attempt';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION "require_checkout_cancellation_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "CheckoutCancellationRequest";
BEGIN
  IF TG_TABLE_NAME = 'CheckoutCancellationRequest' THEN
    IF NOT EXISTS (SELECT 1 FROM "Order" WHERE "id" = NEW."orderId" AND "paymentRevision" > NEW."orderRevision") THEN RAISE EXCEPTION 'Checkout cancellation fence and revision must commit atomically'; END IF;
  ELSE
    SELECT * INTO request FROM "CheckoutCancellationRequest" WHERE "id" = NEW."requestId";
    IF NEW."outcome" = 'CLOSED_UNPAID' AND NOT EXISTS (SELECT 1 FROM "MarketplaceCancellation" c JOIN "Order" o ON o."id" = c."orderId"
      WHERE c."checkoutCancellationId" = request."id" AND c."kind" = 'UNPAID_RECOVERED_CLOSED' AND o."status" = 'CANCELLED') THEN
      RAISE EXCEPTION 'Recovered closure resolution, cancellation and closed order must commit atomically';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "CheckoutCancellationRequest_complete" AFTER INSERT ON "CheckoutCancellationRequest" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_checkout_cancellation_complete"();
CREATE CONSTRAINT TRIGGER "CheckoutCancellationResolution_complete" AFTER INSERT ON "CheckoutCancellationResolution" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_checkout_cancellation_complete"();

COMMIT;
