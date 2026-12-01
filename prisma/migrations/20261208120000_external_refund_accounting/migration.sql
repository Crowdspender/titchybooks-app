BEGIN;

-- Historical accounting only: canonical external refunds cannot dispatch money,
-- waive holds, activate sales, or change the immutable sold terms.
CREATE UNIQUE INDEX "Refund_external_provider_identity" ON "Refund" (("providerRequest"->>'externalRefundId'))
  WHERE "providerRequest" ? 'externalRefundId';

CREATE FUNCTION "marketplace_external_refund_matches"(order_id TEXT, refund_id TEXT, amount_pence INTEGER)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; proof JSONB; attempt "PaymentAttempt"; fact JSONB;
  captures INTEGER := 0; matches INTEGER := 0; seen TEXT[] := ARRAY[]::text[];
  refunded BIGINT := 0; pending BIGINT := 0; failed BIGINT := 0;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = order_id;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = order_id;
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR settlement."source" IS DISTINCT FROM 'STRIPE'
    OR header."manualSettlement" IS NOT NULL OR header."paidAt" IS NULL
    OR NOT COALESCE(header."status" IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED'),false)
    OR header."currency" IS DISTINCT FROM 'GBP' OR settlement."currency" IS DISTINCT FROM 'GBP'
    OR settlement."amountPence" IS DISTINCT FROM header."expectedMinorAmount"
    OR NOT COALESCE(refund_id ~ '^re_[A-Za-z0-9_-]{1,197}$',false) OR amount_pence NOT BETWEEN 1 AND 99999999
    OR jsonb_typeof(header."paymentSummary"->'proofs') IS DISTINCT FROM 'array'
    OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
    OR jsonb_array_length(header."paymentSummary"->'proofs') <> (SELECT count(*) FROM "PaymentAttempt" WHERE "orderId" = order_id)
    OR (SELECT count(DISTINCT p->>'attemptId') FROM jsonb_array_elements(header."paymentSummary"->'proofs') p) <> jsonb_array_length(header."paymentSummary"->'proofs')
    OR EXISTS (SELECT 1 FROM "RefundResolution" WHERE "providerRefundId" = refund_id)
    OR EXISTS (SELECT 1 FROM "RefundReceipt" WHERE "providerRefundId" = refund_id) THEN RETURN false; END IF;
  FOR proof IN SELECT p FROM jsonb_array_elements(header."paymentSummary"->'proofs') p LOOP
    SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = proof->>'attemptId' AND "orderId" = order_id;
    IF attempt."id" IS NULL OR attempt."currency" IS DISTINCT FROM 'GBP'
      OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount" OR attempt."providerAccountId" IS NULL
      OR proof->>'status' IS DISTINCT FROM attempt."status"::text OR proof->>'currency' IS DISTINCT FROM 'GBP'
      OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId" OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode") OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR "marketplace_normalize_finance_proof"(attempt."providerSnapshot") IS DISTINCT FROM proof
      OR attempt."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE'
      OR attempt."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM order_id
      OR attempt."providerRequest"#>>'{metadata,attemptId}' IS DISTINCT FROM attempt."id"
      OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb OR COALESCE(proof->'unmatchedSessionIds','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
      OR jsonb_typeof(proof->'refunds') IS DISTINCT FROM 'array' OR jsonb_typeof(proof->'disputes') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF proof->>'status' = 'SUCCEEDED' THEN
      IF attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL
        OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
        OR ("marketplace_normalize_finance_proof"(proof) - 'refunds' - 'disputes') IS DISTINCT FROM
          ("marketplace_normalize_finance_proof"(settlement."evidence"->'proof') - 'refunds' - 'disputes') THEN RETURN false; END IF;
      captures := captures + 1;
    ELSIF NOT COALESCE(proof->>'status' IN ('FAILED','EXPIRED'),false) OR proof->'receivedMinor' IS DISTINCT FROM '0'::jsonb
      OR proof->'refunds' IS DISTINCT FROM '[]'::jsonb THEN RETURN false;
    END IF;
    FOR fact IN SELECT f FROM jsonb_array_elements(proof->'refunds') f LOOP
      IF COALESCE(length(fact->>'id'),0) = 0 OR COALESCE(length(fact->>'chargeId'),0) = 0 OR fact->>'id' = ANY(seen)
        OR fact->>'currency' IS DISTINCT FROM 'GBP' OR NOT COALESCE(fact->>'status' IN ('succeeded','pending','requires_action','failed','canceled'),false)
        OR jsonb_typeof(fact->'amountMinor') IS DISTINCT FROM 'number'
        OR NOT COALESCE((fact->>'amountMinor')::bigint BETWEEN 1 AND 99999999,false) THEN RETURN false; END IF;
      seen := array_append(seen, fact->>'id');
      IF fact->>'id' = refund_id THEN
        IF fact->>'status' IS DISTINCT FROM 'succeeded' OR fact->'amountMinor' IS DISTINCT FROM to_jsonb(amount_pence) THEN RETURN false; END IF;
        matches := matches + 1;
      END IF;
      IF fact->>'status' = 'succeeded' THEN refunded := refunded + (fact->>'amountMinor')::bigint;
      ELSIF fact->>'status' = 'failed' THEN failed := failed + (fact->>'amountMinor')::bigint;
      ELSIF fact->>'status' IN ('pending','requires_action') THEN pending := pending + (fact->>'amountMinor')::bigint; END IF;
    END LOOP;
  END LOOP;
  RETURN captures = 1 AND matches = 1 AND refunded <= header."expectedMinorAmount"
    AND header."paymentSummary"->'receivedMinor' IS NOT DISTINCT FROM to_jsonb(header."expectedMinorAmount")
    AND header."paymentSummary"->'refundedMinor' IS NOT DISTINCT FROM to_jsonb(refunded)
    AND header."paymentSummary"->'pendingRefundMinor' IS NOT DISTINCT FROM to_jsonb(pending)
    AND header."paymentSummary"->'failedRefundMinor' IS NOT DISTINCT FROM to_jsonb(failed)
    AND header."paymentSummary"->'netReceivedMinor' IS NOT DISTINCT FROM to_jsonb(header."expectedMinorAmount" - refunded);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_refund"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; previous_gross BIGINT; previous_tax BIGINT; external BOOLEAN;
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = NEW."orderId";
  external := NEW."providerRequest" ? 'externalRefundId';
  IF NEW."source" IS DISTINCT FROM settlement."source"
    OR (NOT external AND NOT COALESCE("marketplace_finance_payment_clean"(NEW."orderId"),false))
    OR (external AND (NEW."source" IS DISTINCT FROM 'STRIPE' OR NOT COALESCE("marketplace_external_refund_matches"(
      NEW."orderId", NEW."providerRequest"->>'externalRefundId', NEW."amountPence"),false)))
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = NEW."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = r."id")) THEN
    RAISE EXCEPTION 'Refund requires clean settlement or verified external evidence and no unresolved reservation';
  END IF;
  SELECT COALESCE(sum(r."shippingPence"),0), COALESCE(sum(r."shippingTaxPence"),0) INTO previous_gross, previous_tax
    FROM "Refund" r JOIN "RefundResolution" x ON x."refundId" = r."id" AND x."status" = 'SUCCEEDED' WHERE r."orderId" = NEW."orderId";
  IF previous_gross + NEW."shippingPence" > (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint
    OR NEW."shippingTaxPence" <> "marketplace_refund_ratio"((header."quoteSnapshot"#>>'{calculation,shipping,taxPence}')::bigint,
      previous_gross + NEW."shippingPence", (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint) - previous_tax
    OR NEW."providerRequest"->'amount' IS DISTINCT FROM to_jsonb(NEW."amountPence")
    OR NEW."providerRequest"->>'currency' IS DISTINCT FROM 'gbp'
    OR NEW."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE'
    OR NEW."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM NEW."orderId"
    OR (NEW."source" = 'STRIPE' AND (NEW."providerRequest"->>'payment_intent' IS DISTINCT FROM settlement."evidence"#>>'{proof,paymentIntentId}'
      OR NEW."providerRequest"#>>'{metadata,refundId}' IS DISTINCT FROM NEW."id")) THEN
    RAISE EXCEPTION 'Refund must preserve original shipping and payment identity';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_finance_payment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  IF TG_TABLE_NAME = 'Refund' THEN
    order_id := NEW."orderId";
    IF NEW."providerRequest" ? 'externalRefundId' THEN
      IF NEW."source" IS DISTINCT FROM 'STRIPE' OR NOT COALESCE("marketplace_external_refund_matches"(
        order_id, NEW."providerRequest"->>'externalRefundId', NEW."amountPence"),false) THEN
        RAISE EXCEPTION 'External refund requires original persisted canonical payment evidence';
      END IF;
      RETURN NEW;
    END IF;
  ELSIF TG_TABLE_NAME = 'CommissionRelease' THEN SELECT "orderId" INTO order_id FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  ELSE SELECT i."orderId" INTO order_id FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE r."id" = NEW."releaseId";
  END IF;
  IF NOT COALESCE("marketplace_finance_payment_clean"(order_id),false) THEN RAISE EXCEPTION 'Finance authorization requires clean persisted payment evidence'; END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION "guard_marketplace_external_refund"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund";
BEGIN
  SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
  IF request."providerRequest" ? 'externalRefundId' THEN
    PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
    IF TG_TABLE_NAME = 'RefundDispatch' THEN RAISE EXCEPTION 'External refunds are accounting records and must never dispatch money'; END IF;
    IF NEW."status" IS DISTINCT FROM 'SUCCEEDED' OR NEW."providerRefundId" IS DISTINCT FROM request."providerRequest"->>'externalRefundId'
      OR NOT COALESCE("marketplace_external_refund_matches"(request."orderId", NEW."providerRefundId", request."amountPence"),false) THEN
      RAISE EXCEPTION 'External refund resolution must match its verified original canonical identity';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "RefundDispatch_external_accounting" BEFORE INSERT ON "RefundDispatch" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_external_refund"();
CREATE TRIGGER "RefundResolution_external_identity" BEFORE INSERT ON "RefundResolution" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_external_refund"();

CREATE FUNCTION "require_marketplace_external_refund_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."providerRequest" ? 'externalRefundId' AND (
    NOT EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = NEW."id" AND "status" = 'SUCCEEDED'
      AND "providerRefundId" = NEW."providerRequest"->>'externalRefundId')
    OR EXISTS (SELECT 1 FROM "RefundDispatch" WHERE "refundId" = NEW."id")) THEN
    RAISE EXCEPTION 'External refund requires atomic canonical resolution and cannot dispatch money';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "Refund_external_complete" AFTER INSERT ON "Refund" DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION "require_marketplace_external_refund_complete"();

COMMIT;
