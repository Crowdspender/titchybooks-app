BEGIN;

-- Eligibility only: no financial history rewrite, provider call, or sales activation.
-- Reservations without provider facts are permitted here so their frozen dispatch
-- can start. Downloads/releases/payouts separately reject unresolved reservations.
CREATE OR REPLACE FUNCTION "marketplace_finance_payment_clean"(order_id TEXT) RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; proof JSONB; attempt "PaymentAttempt";
  fact JSONB; request "Refund"; result "RefundResolution"; dispute JSONB; captures INTEGER := 0;
  refunded BIGINT := 0; failed BIGINT := 0; seen TEXT[] := ARRAY[]::text[]; reviewed TEXT; expected_state TEXT;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = order_id;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = order_id;
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR settlement."id" IS NULL OR header."paymentHold" IS DISTINCT FROM false
    OR header."paidAt" IS NULL OR NOT COALESCE(header."status" IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED'),false)
    OR settlement."currency" IS DISTINCT FROM 'GBP' OR header."currency" IS DISTINCT FROM 'GBP'
    OR settlement."amountPence" IS DISTINCT FROM header."expectedMinorAmount" THEN RETURN false; END IF;
  IF settlement."source" = 'MANUAL' THEN
    RETURN header."paymentState" IS NOT DISTINCT FROM 'MANUAL_PAID' AND header."stripeSessionId" IS NULL
      AND NOT EXISTS (SELECT 1 FROM "PaymentAttempt" WHERE "orderId" = order_id)
      AND header."manualSettlement" IS NOT DISTINCT FROM settlement."evidence"
      AND (header."paymentSummary" IS NULL OR (header."paymentSummary"->'proofs' = '[]'::jsonb AND header."paymentSummary"->'reviewReasons' = '[]'::jsonb));
  END IF;
  IF settlement."source" IS DISTINCT FROM 'STRIPE' OR header."manualSettlement" IS NOT NULL
    OR jsonb_typeof(header."paymentSummary"->'proofs') IS DISTINCT FROM 'array'
    OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
    OR header."paymentSummary"->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
    OR header."paymentSummary"->'pendingRefundMinor' IS DISTINCT FROM '0'::jsonb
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
      OR jsonb_typeof(proof->'refunds') IS DISTINCT FROM 'array' OR jsonb_typeof(proof->'disputes') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF proof->>'status' = 'SUCCEEDED' THEN
      IF attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
        OR ("marketplace_normalize_finance_proof"(proof) - 'refunds' - 'disputes') IS DISTINCT FROM
          ("marketplace_normalize_finance_proof"(settlement."evidence"->'proof') - 'refunds' - 'disputes') THEN RETURN false; END IF;
      captures := captures + 1;
    ELSIF NOT COALESCE(proof->>'status' IN ('FAILED','EXPIRED'),false) OR proof->'receivedMinor' IS DISTINCT FROM '0'::jsonb
      OR proof->'refunds' IS DISTINCT FROM '[]'::jsonb THEN RETURN false;
    END IF;
    FOR dispute IN SELECT v FROM jsonb_array_elements(proof->'disputes') v LOOP
      -- Review cannot waive open, lost, unknown, or malformed dispute evidence.
      IF NOT COALESCE(dispute->>'status' IN ('won','warning_closed'),false) OR dispute->>'currency' IS DISTINCT FROM 'GBP'
        OR COALESCE(length(dispute->>'id'),0) = 0 OR COALESCE(length(dispute->>'chargeId'),0) = 0
        OR jsonb_typeof(dispute->'amountMinor') IS DISTINCT FROM 'number'
        OR NOT COALESCE((dispute->>'amountMinor')::bigint BETWEEN 0 AND 99999999,false) THEN RETURN false; END IF;
    END LOOP;
    FOR fact IN SELECT v FROM jsonb_array_elements(proof->'refunds') v LOOP
      IF fact->>'id' = ANY(seen) OR NOT COALESCE(fact->>'status' IN ('succeeded','failed','canceled'),false) THEN RETURN false; END IF;
      SELECT * INTO result FROM "RefundResolution" WHERE "providerRefundId" = fact->>'id';
      SELECT * INTO request FROM "Refund" WHERE "id" = result."refundId" AND "orderId" = order_id;
      IF request."id" IS NULL OR request."source" IS DISTINCT FROM 'STRIPE' OR result."status" IS DISTINCT FROM
          (CASE WHEN fact->>'status' = 'succeeded' THEN 'SUCCEEDED' ELSE 'FAILED' END)
        OR fact->>'currency' IS DISTINCT FROM 'GBP' OR fact->'amountMinor' IS DISTINCT FROM to_jsonb(request."amountPence")
        OR result."evidence"->'refund' IS DISTINCT FROM fact
        OR request."providerRequest"->>'payment_intent' IS DISTINCT FROM proof->>'paymentIntentId'
        OR ("marketplace_normalize_finance_proof"(result."evidence"->'proof') - 'refunds' - 'disputes') IS DISTINCT FROM
          ("marketplace_normalize_finance_proof"(proof) - 'refunds' - 'disputes') THEN RETURN false; END IF;
      seen := array_append(seen, fact->>'id');
      IF fact->>'status' = 'succeeded' THEN refunded := refunded + request."amountPence";
      ELSIF fact->>'status' = 'failed' THEN failed := failed + request."amountPence"; END IF;
    END LOOP;
  END LOOP;
  -- Require both directions of the match: missing terminal provider facts hold too.
  IF EXISTS (SELECT 1 FROM "Refund" q JOIN "RefundResolution" x ON x."refundId" = q."id" WHERE q."orderId" = order_id
    AND (q."source" <> 'STRIPE' OR x."providerRefundId" IS NULL OR NOT (x."providerRefundId" = ANY(seen)))) THEN RETURN false; END IF;
  IF refunded > header."expectedMinorAmount" OR header."paymentSummary"->'refundedMinor' IS DISTINCT FROM to_jsonb(refunded)
    OR header."paymentSummary"->'failedRefundMinor' IS DISTINCT FROM to_jsonb(failed)
    OR header."paymentSummary"->'netReceivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount" - refunded) THEN RETURN false; END IF;
  expected_state := CASE WHEN refunded = header."expectedMinorAmount" THEN 'REFUNDED' WHEN refunded > 0 THEN 'PARTIALLY_REFUNDED'
    WHEN failed > 0 THEN 'REVIEW' ELSE 'PAID' END;
  IF header."paymentState"::text IS DISTINCT FROM expected_state THEN RETURN false; END IF;
  IF refunded > 0 OR failed > 0 THEN
    SELECT "data"->>'fingerprint' INTO reviewed FROM "PaymentEvent" WHERE "orderId" = order_id AND "source" = 'ADMIN_REVIEW' AND "status" = 'PROCESSED'
      ORDER BY "createdAt" DESC, "id" DESC LIMIT 1;
    IF reviewed IS NULL OR reviewed IS DISTINCT FROM header."paymentSummary"->>'fingerprint'
      OR NOT COALESCE(reviewed ~ '^[a-f0-9]{64}$',false) THEN RETURN false; END IF;
  END IF;
  RETURN captures = 1;
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range THEN
  RETURN false;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_refund"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; previous_gross BIGINT; previous_tax BIGINT;
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = NEW."orderId";
  IF NOT COALESCE("marketplace_finance_payment_clean"(NEW."orderId"),false) OR NEW."source" IS DISTINCT FROM settlement."source"
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = NEW."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = r."id")) THEN
    RAISE EXCEPTION 'Refund requires clean settlement and no unresolved reservation';
  END IF;
  SELECT COALESCE(sum(r."shippingPence"),0), COALESCE(sum(r."shippingTaxPence"),0) INTO previous_gross, previous_tax
    FROM "Refund" r JOIN "RefundResolution" x ON x."refundId" = r."id" AND x."status" = 'SUCCEEDED' WHERE r."orderId" = NEW."orderId";
  IF previous_gross + NEW."shippingPence" > (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint
    OR NEW."shippingTaxPence" <> "marketplace_refund_ratio"((header."quoteSnapshot"#>>'{calculation,shipping,taxPence}')::bigint,
      previous_gross + NEW."shippingPence", (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint) - previous_tax
    OR NEW."providerRequest"->'amount' IS DISTINCT FROM to_jsonb(NEW."amountPence")
    OR NEW."providerRequest"->>'currency' IS DISTINCT FROM 'gbp'
    OR (NEW."source" = 'STRIPE' AND (NEW."providerRequest"->>'payment_intent' IS DISTINCT FROM settlement."evidence"#>>'{proof,paymentIntentId}'
      OR NEW."providerRequest"#>>'{metadata,refundId}' IS DISTINCT FROM NEW."id")) THEN
    RAISE EXCEPTION 'Refund must preserve original shipping and payment identity';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_commission_release"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; policy "CommissionPolicy"; reversed BIGINT;
BEGIN
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  PERFORM "marketplace_finance_lock"(ARRAY[item."orderId"], ARRAY[item."authorId"]);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId";
  SELECT * INTO policy FROM "CommissionPolicy" WHERE "id" = NEW."policyId";
  SELECT -COALESCE(sum("amountPence"),0) INTO reversed FROM "CommissionEntry" WHERE "orderItemId" = item."id" AND "kind" = 'REVERSAL';
  -- Physical quantity proof still belongs to the future production slice.
  IF item."format" <> 'DIGITAL' OR NOT COALESCE("marketplace_finance_payment_clean"(item."orderId"),false)
    OR header."paidAt" + policy."digitalHoldDays" * INTERVAL '1 day' > clock_timestamp()
    OR NEW."createdAt" < clock_timestamp() - INTERVAL '1 minute' OR NEW."createdAt" > clock_timestamp() + INTERVAL '5 seconds'
    OR NEW."reversedPence" <> reversed OR NEW."amountPence" <> item."commissionPence" - reversed
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = header."id" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = r."id"))
    OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = item."versionId" AND "suspended")
    OR NOT EXISTS (SELECT 1 FROM "DownloadEntitlement" WHERE "orderItemId" = item."id")
    OR EXISTS (SELECT 1 FROM "RefundAllocation" a JOIN "RefundResolution" x ON x."refundId" = a."refundId" AND x."status" = 'SUCCEEDED'
      WHERE a."orderItemId" = item."id" AND a."canceledQuantity" > 0) THEN
    RAISE EXCEPTION 'Commission release requires active delivered entitlement clean payment and explicit elapsed policy';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_payout_allocation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payout "AuthorPayout"; release "CommissionRelease"; item "OrderItem"; available BIGINT;
BEGIN
  SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = NEW."payoutId";
  PERFORM "marketplace_author_finance_lock"(payout."authorId");
  SELECT * INTO release FROM "CommissionRelease" WHERE "id" = NEW."releaseId";
  SELECT * INTO item FROM "OrderItem" WHERE "id" = release."orderItemId";
  SELECT release."amountPence" + release."reversedPence" + COALESCE((SELECT sum("amountPence") FROM "CommissionEntry" WHERE "orderItemId" = item."id" AND "kind" = 'REVERSAL'),0)
    - COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a LEFT JOIN "PayoutResolution" x ON x."payoutId" = a."payoutId"
      WHERE a."releaseId" = release."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) INTO available;
  IF item."authorId" IS DISTINCT FROM payout."authorId" OR NEW."amountPence" > available
    OR (SELECT count(*) FROM "PayoutAllocation" WHERE "payoutId" = payout."id") >= payout."allocationCount"
    OR EXISTS (SELECT 1 FROM "PayoutResolution" WHERE "payoutId" = payout."id")
    OR NOT COALESCE("marketplace_finance_payment_clean"(item."orderId"),false)
    OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = item."versionId" AND "suspended")
    OR EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = item."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id")) THEN
    RAISE EXCEPTION 'Payout allocation must reserve an unheld original-author available release';
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
