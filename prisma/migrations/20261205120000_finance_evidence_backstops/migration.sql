BEGIN;

-- Composite trigger records have different columns on headers and children.
-- JSON extraction avoids planning an unavailable NEW.refundId/NEW.payoutId.
CREATE OR REPLACE FUNCTION "require_marketplace_finance_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund"; payout "AuthorPayout"; identity JSONB := to_jsonb(NEW);
BEGIN
  IF TG_TABLE_NAME IN ('Refund','RefundAllocation','RefundResolution') THEN
    SELECT * INTO request FROM "Refund" WHERE "id" = CASE WHEN TG_TABLE_NAME = 'Refund' THEN identity->>'id' ELSE identity->>'refundId' END;
    IF request."id" IS NULL OR request."amountPence" <> request."shippingPence" + (SELECT COALESCE(sum("grossPence"),0) FROM "RefundAllocation" WHERE "refundId" = request."id")
      OR request."allocationCount" <> (SELECT count(*) FROM "RefundAllocation" WHERE "refundId" = request."id")
      OR (EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = request."id" AND "status" = 'SUCCEEDED') AND
        (SELECT count(*) FROM "CommissionEntry" e JOIN "RefundAllocation" a ON a."id" = e."refundAllocationId" WHERE a."refundId" = request."id") <> request."allocationCount") THEN
      RAISE EXCEPTION 'Refund requires complete conserved allocations and atomic reversal postings';
    END IF;
  ELSE
    SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = CASE WHEN TG_TABLE_NAME = 'AuthorPayout' THEN identity->>'id' ELSE identity->>'payoutId' END;
    IF payout."id" IS NULL OR payout."amountPence" <> (SELECT COALESCE(sum("amountPence"),0) FROM "PayoutAllocation" WHERE "payoutId" = payout."id")
      OR payout."allocationCount" <> (SELECT count(*) FROM "PayoutAllocation" WHERE "payoutId" = payout."id") THEN
      RAISE EXCEPTION 'Payout requires complete conserved reservation allocations';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

-- projectPayment sorts these arrays and defaults the optional unmatched list.
-- Normalize only those fields; retain every other byte-semantic JSON value.
CREATE FUNCTION "marketplace_normalize_finance_proof"(proof JSONB) RETURNS JSONB LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT proof || jsonb_build_object(
    'refunds', COALESCE((SELECT jsonb_agg(v ORDER BY v->>'id' COLLATE "C") FROM jsonb_array_elements(proof->'refunds') v),'[]'::jsonb),
    'disputes', COALESCE((SELECT jsonb_agg(v ORDER BY v->>'id' COLLATE "C") FROM jsonb_array_elements(proof->'disputes') v),'[]'::jsonb),
    'reviewReasons', COALESCE((SELECT jsonb_agg(v ORDER BY v) FROM (SELECT DISTINCT v FROM jsonb_array_elements(proof->'reviewReasons') v) values_),'[]'::jsonb),
    'unmatchedSessionIds', COALESCE((SELECT jsonb_agg(v ORDER BY v) FROM (SELECT DISTINCT v FROM jsonb_array_elements(COALESCE(proof->'unmatchedSessionIds','[]'::jsonb)) v) values_),'[]'::jsonb));
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_refund_resolution"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund"; header "Order"; settlement "MarketplaceSettlement"; attempt "PaymentAttempt"; proof JSONB; fact JSONB;
BEGIN
  SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
  PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = request."orderId";
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = request."orderId";
  IF request."source" = 'STRIPE' THEN
    SELECT p, f INTO proof, fact FROM jsonb_array_elements(header."paymentSummary"->'proofs') p,
      jsonb_array_elements(p->'refunds') f WHERE f->>'id' = NEW."providerRefundId"
      AND p->>'paymentIntentId' = request."providerRequest"->>'payment_intent';
    SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = proof->>'attemptId' AND "orderId" = request."orderId";
    IF fact IS NULL OR attempt."id" IS NULL OR attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL
      OR attempt."currency" IS DISTINCT FROM 'GBP' OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount"
      OR attempt."providerAccountId" IS NULL OR attempt."status" IS DISTINCT FROM 'SUCCEEDED'
      OR proof->>'status' IS DISTINCT FROM 'SUCCEEDED' OR proof->>'currency' IS DISTINCT FROM 'GBP'
      OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId" OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode") OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR proof->>'paymentIntentId' IS DISTINCT FROM settlement."evidence"#>>'{proof,paymentIntentId}'
      OR proof->>'accountId' IS DISTINCT FROM settlement."evidence"#>>'{proof,accountId}'
      OR proof->'livemode' IS DISTINCT FROM settlement."evidence"#>'{proof,livemode}'
      OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb OR COALESCE(proof->'unmatchedSessionIds','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
      OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
      OR "marketplace_normalize_finance_proof"(attempt."providerSnapshot") IS DISTINCT FROM proof
      OR fact->>'currency' IS DISTINCT FROM 'GBP' OR fact->'amountMinor' IS DISTINCT FROM to_jsonb(request."amountPence")
      OR NEW."evidence" IS DISTINCT FROM jsonb_build_object('proof',proof,'refund',fact)
      OR (NEW."status" = 'SUCCEEDED' AND fact->>'status' IS DISTINCT FROM 'succeeded')
      OR (NEW."status" = 'FAILED' AND NOT COALESCE(fact->>'status' IN ('failed','canceled'),false)) THEN
      RAISE EXCEPTION 'Refund resolution requires matching persisted canonical provider facts';
    END IF;
  ELSIF NEW."providerRefundId" IS NOT NULL OR NEW."evidence"->'confirmed' IS DISTINCT FROM 'true'::jsonb
    OR NEW."evidence"->>'status' IS DISTINCT FROM NEW."status"
    OR COALESCE(length(btrim(NEW."evidence"->>'reference')),0) NOT BETWEEN 1 AND 500 THEN
    RAISE EXCEPTION 'Manual refund resolution requires explicit transfer or non-transfer evidence';
  END IF;
  RETURN NEW;
END;
$$;

-- New money authorization never trusts a PAID label or a released header hold.
-- This initial backstop is deliberately conservative about provider adjustments.
CREATE FUNCTION "marketplace_finance_payment_clean"(order_id TEXT) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; proof JSONB; attempt "PaymentAttempt"; captures INTEGER := 0;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = order_id;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = order_id;
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR settlement."id" IS NULL OR header."paymentHold" IS DISTINCT FROM false
    OR header."paidAt" IS NULL OR header."status" NOT IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED')
    OR settlement."currency" IS DISTINCT FROM 'GBP' OR header."currency" IS DISTINCT FROM 'GBP'
    OR settlement."amountPence" IS DISTINCT FROM header."expectedMinorAmount" THEN RETURN false; END IF;
  IF settlement."source" = 'MANUAL' THEN
    RETURN header."paymentState" IS NOT DISTINCT FROM 'MANUAL_PAID' AND header."stripeSessionId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "PaymentAttempt" WHERE "orderId" = order_id)
      AND header."manualSettlement" IS NOT DISTINCT FROM settlement."evidence"
      AND (header."paymentSummary" IS NULL OR (header."paymentSummary"->'proofs' = '[]'::jsonb AND header."paymentSummary"->'reviewReasons' = '[]'::jsonb));
  END IF;
  IF settlement."source" IS DISTINCT FROM 'STRIPE' OR header."manualSettlement" IS NOT NULL OR header."paymentState" IS DISTINCT FROM 'PAID'
    OR jsonb_typeof(header."paymentSummary"->'proofs') IS DISTINCT FROM 'array'
    OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
    OR header."paymentSummary"->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
    OR header."paymentSummary"->'refundedMinor' IS DISTINCT FROM '0'::jsonb
    OR header."paymentSummary"->'pendingRefundMinor' IS DISTINCT FROM '0'::jsonb
    OR header."paymentSummary"->'failedRefundMinor' IS DISTINCT FROM '0'::jsonb
    OR header."paymentSummary"->'disputedMinor' IS DISTINCT FROM '0'::jsonb
    OR header."paymentSummary"->'lostDisputeMinor' IS DISTINCT FROM '0'::jsonb
    OR jsonb_array_length(header."paymentSummary"->'proofs') <> (SELECT count(*) FROM "PaymentAttempt" WHERE "orderId" = order_id)
    OR (SELECT count(DISTINCT p->>'attemptId') FROM jsonb_array_elements(header."paymentSummary"->'proofs') p) <> jsonb_array_length(header."paymentSummary"->'proofs') THEN RETURN false; END IF;
  FOR proof IN SELECT v FROM jsonb_array_elements(header."paymentSummary"->'proofs') v LOOP
    SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = proof->>'attemptId' AND "orderId" = order_id;
    IF attempt."id" IS NULL OR attempt."currency" IS DISTINCT FROM 'GBP' OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount"
      OR attempt."providerAccountId" IS NULL OR proof->>'status' IS DISTINCT FROM attempt."status"::text
      OR proof->>'currency' IS DISTINCT FROM 'GBP' OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId" OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode") OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR "marketplace_normalize_finance_proof"(attempt."providerSnapshot") IS DISTINCT FROM proof
      OR attempt."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE'
      OR attempt."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM order_id
      OR attempt."providerRequest"#>>'{metadata,attemptId}' IS DISTINCT FROM attempt."id"
      OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb OR COALESCE(proof->'unmatchedSessionIds','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
      OR proof->'refunds' IS DISTINCT FROM '[]'::jsonb
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(proof->'disputes') d WHERE NOT COALESCE(d->>'status' IN ('won','warning_closed'),false)) THEN RETURN false; END IF;
    IF proof->>'status' = 'SUCCEEDED' THEN
      IF attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
        OR proof->>'attemptId' IS DISTINCT FROM settlement."evidence"#>>'{proof,attemptId}' THEN RETURN false; END IF;
      captures := captures + 1;
    ELSIF NOT COALESCE(proof->>'status' IN ('FAILED','EXPIRED'),false) OR proof->'receivedMinor' IS DISTINCT FROM '0'::jsonb THEN RETURN false;
    END IF;
  END LOOP;
  RETURN captures = 1;
END;
$$;

CREATE FUNCTION "guard_marketplace_finance_payment"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  IF TG_TABLE_NAME = 'Refund' THEN order_id := NEW."orderId";
  ELSIF TG_TABLE_NAME = 'CommissionRelease' THEN SELECT "orderId" INTO order_id FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  ELSE SELECT i."orderId" INTO order_id FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE r."id" = NEW."releaseId";
  END IF;
  IF NOT COALESCE("marketplace_finance_payment_clean"(order_id),false) THEN RAISE EXCEPTION 'Finance authorization requires clean persisted payment evidence'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Refund_verified_payment" BEFORE INSERT ON "Refund" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_payment"();
CREATE TRIGGER "CommissionRelease_verified_payment" BEFORE INSERT ON "CommissionRelease" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_payment"();
CREATE TRIGGER "PayoutAllocation_verified_payment" BEFORE INSERT ON "PayoutAllocation" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_payment"();

CREATE OR REPLACE FUNCTION "marketplace_payable"(author_id TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  WITH balances AS (
    SELECT i."id", i."orderId", i."versionId", r."amountPence" + r."reversedPence" +
      COALESCE((SELECT sum(e."amountPence") FROM "CommissionEntry" e WHERE e."orderItemId" = i."id" AND e."kind" = 'REVERSAL'),0) -
      COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a LEFT JOIN "PayoutResolution" x ON x."payoutId" = a."payoutId"
        WHERE a."releaseId" = r."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) AS balance
    FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE i."authorId" = author_id
  ) SELECT COALESCE(sum(CASE WHEN b.balance < 0 THEN b.balance
    WHEN NOT COALESCE("marketplace_finance_payment_clean"(b."orderId"),false)
      OR EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = b."versionId" AND s."suspended")
      OR EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = b."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id")) THEN 0
    ELSE b.balance END),0)::bigint FROM balances b;
$$;

COMMIT;
