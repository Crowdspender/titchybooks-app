BEGIN;

-- Additive accounting, never a provider transfer, history rewrite, or activation.
CREATE TABLE "DisputeLoss" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "providerDisputeId" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL, "fingerprint" TEXT NOT NULL, "reason" TEXT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'GBP', "amountPence" INTEGER NOT NULL, "allocationCount" INTEGER NOT NULL,
  "shippingPence" INTEGER NOT NULL, "shippingTaxPence" INTEGER NOT NULL, "evidence" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("currency" = 'GBP' AND "amountPence" BETWEEN 1 AND 99999999 AND "allocationCount" BETWEEN 0 AND 1000
    AND "shippingPence" BETWEEN 0 AND 99999999 AND "shippingTaxPence" BETWEEN 0 AND "shippingPence"
    AND length(btrim("reason")) BETWEEN 10 AND 1000 AND "providerDisputeId" ~ '^dp_[A-Za-z0-9_-]{1,197}$'
    AND "payloadDigest" ~ '^[a-f0-9]{64}$' AND "fingerprint" ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX "DisputeLoss_providerDisputeId_key" ON "DisputeLoss"("providerDisputeId");
CREATE INDEX "DisputeLoss_orderId_createdAt_id_idx" ON "DisputeLoss"("orderId","createdAt","id");
CREATE INDEX "DisputeLoss_operatorId_idx" ON "DisputeLoss"("operatorId");
CREATE TABLE "DisputeLossAllocation" (
  "id" TEXT PRIMARY KEY, "lossId" TEXT NOT NULL REFERENCES "DisputeLoss"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderItemId" TEXT NOT NULL REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "canceledQuantity" INTEGER NOT NULL, "grossPence" INTEGER NOT NULL, "taxPence" INTEGER NOT NULL,
  "netPence" INTEGER NOT NULL, "eligibleNetPence" INTEGER NOT NULL, "tierDiscountPence" INTEGER NOT NULL,
  "basketDiscountPence" INTEGER NOT NULL, "digitalPromotionPence" INTEGER NOT NULL, "commissionPence" INTEGER NOT NULL,
  CHECK ("canceledQuantity" BETWEEN 0 AND 10000 AND "grossPence" BETWEEN 0 AND 99999999
    AND "taxPence" BETWEEN 0 AND "grossPence" AND "netPence" = "grossPence" - "taxPence"
    AND "eligibleNetPence" BETWEEN 0 AND "netPence" AND "tierDiscountPence" BETWEEN 0 AND 99999999
    AND "basketDiscountPence" BETWEEN 0 AND 99999999 AND "digitalPromotionPence" BETWEEN 0 AND 99999999
    AND "commissionPence" BETWEEN 0 AND 99999999)
);
CREATE UNIQUE INDEX "DisputeLossAllocation_lossId_orderItemId_key" ON "DisputeLossAllocation"("lossId","orderItemId");
CREATE INDEX "DisputeLossAllocation_orderItemId_idx" ON "DisputeLossAllocation"("orderItemId");
ALTER TABLE "CommissionEntry" ADD COLUMN "disputeLossAllocationId" TEXT REFERENCES "DisputeLossAllocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "CommissionEntry_disputeLossAllocationId_key" ON "CommissionEntry"("disputeLossAllocationId");
ALTER TABLE "CommissionEntry" DROP CONSTRAINT "CommissionEntry_finance_terms";
ALTER TABLE "CommissionEntry" ADD CONSTRAINT "CommissionEntry_finance_terms" CHECK ("currency" = 'GBP'
  AND "eligibility" IN ('ELIGIBLE','SELF_PURCHASE') AND "eligibleNetPence" BETWEEN 0 AND 99999999 AND "quantity" BETWEEN 1 AND 10000
  AND (("kind" = 'ACCRUAL' AND "refundAllocationId" IS NULL AND "disputeLossAllocationId" IS NULL AND "amountPence" BETWEEN 0 AND 99999999)
    OR ("kind" = 'REVERSAL' AND (("refundAllocationId" IS NOT NULL)::integer + ("disputeLossAllocationId" IS NOT NULL)::integer) = 1
      AND "amountPence" BETWEEN -99999999 AND 0)));

-- All successful adjustments consume the same original charge and commission.
CREATE FUNCTION "marketplace_completed_item_adjustments"(item_id TEXT, exclude_loss TEXT DEFAULT NULL)
RETURNS TABLE ("canceledQuantity" INTEGER, "grossPence" INTEGER, "taxPence" INTEGER, "netPence" INTEGER,
  "eligibleNetPence" INTEGER, "tierDiscountPence" INTEGER, "basketDiscountPence" INTEGER, "digitalPromotionPence" INTEGER, "commissionPence" INTEGER)
LANGUAGE sql STABLE AS $$
  SELECT a."canceledQuantity", a."grossPence", a."taxPence", a."netPence", a."eligibleNetPence", a."tierDiscountPence",
    a."basketDiscountPence", a."digitalPromotionPence", a."commissionPence" FROM "RefundAllocation" a
    JOIN "RefundResolution" x ON x."refundId" = a."refundId" AND x."status" = 'SUCCEEDED' WHERE a."orderItemId" = item_id
  UNION ALL
  SELECT a."canceledQuantity", a."grossPence", a."taxPence", a."netPence", a."eligibleNetPence", a."tierDiscountPence",
    a."basketDiscountPence", a."digitalPromotionPence", a."commissionPence" FROM "DisputeLossAllocation" a
    WHERE a."orderItemId" = item_id AND a."lossId" IS DISTINCT FROM exclude_loss;
$$;
CREATE FUNCTION "marketplace_completed_shipping_adjustments"(order_id TEXT)
RETURNS TABLE ("shippingPence" INTEGER, "shippingTaxPence" INTEGER) LANGUAGE sql STABLE AS $$
  SELECT r."shippingPence", r."shippingTaxPence" FROM "Refund" r JOIN "RefundResolution" x ON x."refundId" = r."id"
    AND x."status" = 'SUCCEEDED' WHERE r."orderId" = order_id
  UNION ALL SELECT "shippingPence", "shippingTaxPence" FROM "DisputeLoss" WHERE "orderId" = order_id;
$$;

CREATE FUNCTION "marketplace_dispute_loss_matches"(order_id TEXT, dispute_id TEXT, amount_pence INTEGER, fingerprint TEXT)
RETURNS BOOLEAN LANGUAGE plpgsql STABLE AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; proof JSONB; attempt "PaymentAttempt"; fact JSONB;
  captures INTEGER := 0; matches INTEGER := 0; seen TEXT[] := ARRAY[]::text[]; seen_refunds TEXT[] := ARRAY[]::text[];
  refunded BIGINT := 0; failed BIGINT := 0; lost BIGINT := 0; disputed BIGINT := 0; reviewed TEXT;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = order_id;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = order_id;
  SELECT "data"->>'fingerprint' INTO reviewed FROM "PaymentEvent" WHERE "orderId" = order_id AND "source" = 'ADMIN_REVIEW' AND "status" = 'PROCESSED'
    ORDER BY "createdAt" DESC, "id" DESC LIMIT 1;
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR settlement."source" IS DISTINCT FROM 'STRIPE'
    OR header."manualSettlement" IS NOT NULL OR header."paidAt" IS NULL
    OR NOT COALESCE(header."status" IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED'),false)
    OR header."currency" IS DISTINCT FROM 'GBP' OR settlement."currency" IS DISTINCT FROM 'GBP'
    OR settlement."amountPence" IS DISTINCT FROM header."expectedMinorAmount" OR amount_pence NOT BETWEEN 1 AND 99999999
    OR NOT COALESCE(dispute_id ~ '^dp_[A-Za-z0-9_-]{1,197}$',false) OR NOT COALESCE(fingerprint ~ '^[a-f0-9]{64}$',false)
    OR reviewed IS DISTINCT FROM fingerprint OR header."paymentSummary"->>'fingerprint' IS DISTINCT FROM fingerprint
    OR jsonb_typeof(header."paymentSummary"->'proofs') IS DISTINCT FROM 'array'
    OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
    OR jsonb_array_length(header."paymentSummary"->'proofs') <> (SELECT count(*) FROM "PaymentAttempt" WHERE "orderId" = order_id)
    OR (SELECT count(DISTINCT p->>'attemptId') FROM jsonb_array_elements(header."paymentSummary"->'proofs') p) <> jsonb_array_length(header."paymentSummary"->'proofs')
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = order_id AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = r."id")) THEN RETURN false; END IF;
  FOR proof IN SELECT p FROM jsonb_array_elements(header."paymentSummary"->'proofs') p LOOP
    SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = proof->>'attemptId' AND "orderId" = order_id;
    IF attempt."id" IS NULL OR attempt."currency" IS DISTINCT FROM 'GBP' OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount"
      OR attempt."providerAccountId" IS NULL OR proof->>'status' IS DISTINCT FROM attempt."status"::text OR proof->>'currency' IS DISTINCT FROM 'GBP'
      OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount") OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId" OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode") OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR "marketplace_normalize_finance_proof"(attempt."providerSnapshot") IS DISTINCT FROM proof
      OR attempt."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE' OR attempt."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM order_id
      OR attempt."providerRequest"#>>'{metadata,attemptId}' IS DISTINCT FROM attempt."id"
      OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb OR COALESCE(proof->'unmatchedSessionIds','[]'::jsonb) IS DISTINCT FROM '[]'::jsonb
      OR jsonb_typeof(proof->'refunds') IS DISTINCT FROM 'array' OR jsonb_typeof(proof->'disputes') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
    IF proof->>'status' = 'SUCCEEDED' THEN
      IF attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
        OR ("marketplace_normalize_finance_proof"(proof) - 'refunds' - 'disputes') IS DISTINCT FROM
          ("marketplace_normalize_finance_proof"(settlement."evidence"->'proof') - 'refunds' - 'disputes') THEN RETURN false; END IF;
      captures := captures + 1;
    ELSIF NOT COALESCE(proof->>'status' IN ('FAILED','EXPIRED'),false) OR proof->'receivedMinor' IS DISTINCT FROM '0'::jsonb
      OR proof->'refunds' IS DISTINCT FROM '[]'::jsonb OR proof->'disputes' IS DISTINCT FROM '[]'::jsonb THEN RETURN false;
    END IF;
    FOR fact IN SELECT f FROM jsonb_array_elements(proof->'refunds') f LOOP
      IF fact->>'id' = ANY(seen_refunds) OR NOT COALESCE(fact->>'status' IN ('succeeded','failed','canceled'),false)
        OR fact->>'currency' IS DISTINCT FROM 'GBP' OR NOT EXISTS (
          SELECT 1 FROM "Refund" r JOIN "RefundResolution" x ON x."refundId" = r."id" WHERE r."orderId" = order_id
            AND x."providerRefundId" = fact->>'id' AND r."amountPence"::text = fact->>'amountMinor' AND r."source" = 'STRIPE'
            AND x."status" = CASE WHEN fact->>'status' = 'succeeded' THEN 'SUCCEEDED' ELSE 'FAILED' END AND x."evidence"->'refund' = fact
            AND ("marketplace_normalize_finance_proof"(x."evidence"->'proof') - 'refunds' - 'disputes') =
              ("marketplace_normalize_finance_proof"(proof) - 'refunds' - 'disputes')) THEN RETURN false; END IF;
      seen_refunds := array_append(seen_refunds, fact->>'id');
      IF fact->>'status' = 'succeeded' THEN refunded := refunded + (fact->>'amountMinor')::bigint;
      ELSIF fact->>'status' = 'failed' THEN failed := failed + (fact->>'amountMinor')::bigint; END IF;
    END LOOP;
    FOR fact IN SELECT f FROM jsonb_array_elements(proof->'disputes') f LOOP
      IF NOT COALESCE(fact->>'id' ~ '^dp_[A-Za-z0-9_-]{1,197}$',false) OR COALESCE(length(fact->>'chargeId'),0) = 0
        OR fact->>'id' = ANY(seen) OR fact->>'currency' IS DISTINCT FROM 'GBP'
        OR NOT COALESCE(fact->>'status' IN ('lost','won','warning_closed','needs_response','under_review','warning_needs_response','warning_under_review'),false)
        OR jsonb_typeof(fact->'amountMinor') IS DISTINCT FROM 'number' OR NOT COALESCE((fact->>'amountMinor')::bigint BETWEEN 1 AND 99999999,false) THEN RETURN false; END IF;
      seen := array_append(seen, fact->>'id');
      IF fact->>'id' = dispute_id THEN
        IF fact->>'status' IS DISTINCT FROM 'lost' OR fact->'amountMinor' IS DISTINCT FROM to_jsonb(amount_pence) THEN RETURN false; END IF;
        matches := matches + 1;
      END IF;
      IF fact->>'status' = 'lost' THEN lost := lost + (fact->>'amountMinor')::bigint;
      ELSIF fact->>'status' NOT IN ('won','warning_closed') THEN disputed := disputed + (fact->>'amountMinor')::bigint; END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM "Refund" r JOIN "RefundResolution" x ON x."refundId" = r."id" WHERE r."orderId" = order_id
      AND (x."providerRefundId" IS NULL OR NOT (x."providerRefundId" = ANY(seen_refunds))))
    OR EXISTS (SELECT 1 FROM "DisputeLoss" l WHERE l."orderId" = order_id AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(header."paymentSummary"->'proofs') p, jsonb_array_elements(p->'disputes') d
      WHERE d = l."evidence"->'dispute' AND d->>'id' = l."providerDisputeId"
        AND ("marketplace_normalize_finance_proof"(p) - 'refunds' - 'disputes') =
          ("marketplace_normalize_finance_proof"(l."evidence"->'proof') - 'refunds' - 'disputes'))) THEN RETURN false; END IF;
  RETURN captures = 1 AND matches = 1 AND refunded + lost <= header."expectedMinorAmount"
    AND header."paymentSummary"->'receivedMinor' IS NOT DISTINCT FROM to_jsonb(header."expectedMinorAmount")
    AND header."paymentSummary"->'refundedMinor' IS NOT DISTINCT FROM to_jsonb(refunded)
    AND header."paymentSummary"->'pendingRefundMinor' IS NOT DISTINCT FROM '0'::jsonb
    AND header."paymentSummary"->'failedRefundMinor' IS NOT DISTINCT FROM to_jsonb(failed)
    AND header."paymentSummary"->'disputedMinor' IS NOT DISTINCT FROM to_jsonb(disputed)
    AND header."paymentSummary"->'lostDisputeMinor' IS NOT DISTINCT FROM to_jsonb(lost)
    AND header."paymentSummary"->'netReceivedMinor' IS NOT DISTINCT FROM to_jsonb(header."expectedMinorAmount" - refunded);
EXCEPTION WHEN invalid_text_representation OR numeric_value_out_of_range OR invalid_parameter_value THEN RETURN false;
END;
$$;

CREATE FUNCTION "guard_marketplace_dispute_loss"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; proof JSONB; fact JSONB; previous_gross BIGINT; previous_tax BIGINT;
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  IF NOT COALESCE("marketplace_dispute_loss_matches"(NEW."orderId", NEW."providerDisputeId", NEW."amountPence", NEW."fingerprint"),false) THEN
    RAISE EXCEPTION 'Dispute loss requires reviewed original persisted canonical payment evidence'; END IF;
  SELECT p, d INTO proof, fact FROM "Order" o, jsonb_array_elements(o."paymentSummary"->'proofs') p, jsonb_array_elements(p->'disputes') d
    WHERE o."id" = NEW."orderId" AND d->>'id' = NEW."providerDisputeId";
  IF NEW."evidence" IS DISTINCT FROM jsonb_build_object('proof',proof,'dispute',fact) THEN RAISE EXCEPTION 'Dispute loss evidence must match the exact canonical fact'; END IF;
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  SELECT COALESCE(sum("shippingPence"),0), COALESCE(sum("shippingTaxPence"),0) INTO previous_gross, previous_tax
    FROM "marketplace_completed_shipping_adjustments"(NEW."orderId");
  IF previous_gross + NEW."shippingPence" > (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint
    OR NEW."shippingTaxPence" <> "marketplace_refund_ratio"((header."quoteSnapshot"#>>'{calculation,shipping,taxPence}')::bigint,
      previous_gross + NEW."shippingPence", (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint) - previous_tax THEN
    RAISE EXCEPTION 'Dispute shipping must preserve cumulative original targets'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DisputeLoss_evidence" BEFORE INSERT ON "DisputeLoss" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_dispute_loss"();

-- Shared trigger checks the same cumulative targets for both adjustment kinds.
CREATE OR REPLACE FUNCTION "guard_marketplace_refund_allocation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; identity JSONB := to_jsonb(NEW); order_id TEXT; request_id TEXT; expected_count INTEGER; exclude_loss TEXT;
  previous RECORD; gross BIGINT; units BIGINT; tax BIGINT; eligible BIGINT; commission BIGINT;
  canceled_commission BIGINT; canceled_eligible BIGINT; remaining_eligible BIGINT;
BEGIN
  IF TG_TABLE_NAME = 'RefundAllocation' THEN
    request_id := identity->>'refundId';
    SELECT "orderId", "allocationCount" INTO order_id, expected_count FROM "Refund" WHERE "id" = request_id;
    IF EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = request_id)
      OR (SELECT count(*) FROM "RefundAllocation" WHERE "refundId" = request_id) >= expected_count THEN RAISE EXCEPTION 'Refund allocation identity is sealed'; END IF;
  ELSE
    request_id := identity->>'lossId'; exclude_loss := request_id;
    SELECT "orderId", "allocationCount" INTO order_id, expected_count FROM "DisputeLoss" WHERE "id" = request_id;
    IF (SELECT count(*) FROM "DisputeLossAllocation" WHERE "lossId" = request_id) >= expected_count THEN RAISE EXCEPTION 'Dispute loss allocation identity is sealed'; END IF;
  END IF;
  PERFORM "marketplace_finance_lock"(ARRAY[order_id], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = order_id));
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  IF item."orderId" IS DISTINCT FROM order_id THEN RAISE EXCEPTION 'Adjustment allocation identity is sealed'; END IF;
  SELECT COALESCE(sum(a."grossPence"),0) AS gross, COALESCE(sum(a."taxPence"),0) AS tax,
    COALESCE(sum(a."canceledQuantity"),0) AS units, COALESCE(sum(a."commissionPence"),0) AS commission,
    COALESCE(sum(a."tierDiscountPence"),0) AS tier, COALESCE(sum(a."basketDiscountPence"),0) AS basket,
    COALESCE(sum(a."digitalPromotionPence"),0) AS digital INTO previous FROM "marketplace_completed_item_adjustments"(item."id",exclude_loss) a;
  gross := previous.gross + NEW."grossPence"; units := previous.units + NEW."canceledQuantity";
  tax := "marketplace_refund_ratio"(item."taxPence", gross, item."grossPence");
  eligible := CASE WHEN item."eligibleNetPence" > 0 THEN gross - tax ELSE 0 END;
  IF gross > item."grossPence" OR units > item."quantity" OR gross < "marketplace_refund_ratio"(item."grossPence", units, item."quantity") THEN
    RAISE EXCEPTION 'Refund or loss exceeds original sold balance or canceled quantity charge'; END IF;
  commission := 0;
  IF item."commissionPence" > 0 THEN
    IF item."pricingSnapshot"#>>'{commissionRule,kind}' = 'PERCENTAGE' THEN
      commission := "marketplace_refund_ratio"(eligible, (item."pricingSnapshot"#>>'{commissionRule,rateBps}')::bigint, 10000);
    ELSE
      canceled_commission := (item."pricingSnapshot"#>>'{commissionRule,pencePerUnit}')::bigint * units;
      canceled_eligible := "marketplace_refund_ratio"(item."eligibleNetPence", units, item."quantity");
      remaining_eligible := item."eligibleNetPence" - canceled_eligible;
      commission := canceled_commission + CASE WHEN remaining_eligible > 0 THEN "marketplace_refund_ratio"(
        GREATEST(0,item."commissionPence" - canceled_commission), GREATEST(0,eligible - canceled_eligible), remaining_eligible) ELSE 0 END;
    END IF;
  END IF;
  commission := LEAST(item."commissionPence", GREATEST(previous.commission,commission));
  IF NEW."taxPence" <> tax - previous.tax OR NEW."eligibleNetPence" <> eligible - (previous.gross - previous.tax) * (CASE WHEN item."eligibleNetPence" > 0 THEN 1 ELSE 0 END)
    OR NEW."commissionPence" <> commission - previous.commission
    OR NEW."tierDiscountPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'tierDiscountPence')::bigint,gross,item."grossPence") - previous.tier
    OR NEW."basketDiscountPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'basketDiscountPence')::bigint,gross,item."grossPence") - previous.basket
    OR NEW."digitalPromotionPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'digitalPromotionPence')::bigint,gross,item."grossPence") - previous.digital THEN
    RAISE EXCEPTION 'Refund and loss allocations must equal cumulative original tax discount and commission targets'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DisputeLossAllocation_original_targets" BEFORE INSERT ON "DisputeLossAllocation" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund_allocation"();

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
    RAISE EXCEPTION 'Refund requires clean settlement or verified external evidence and no unresolved reservation'; END IF;
  SELECT COALESCE(sum("shippingPence"),0), COALESCE(sum("shippingTaxPence"),0) INTO previous_gross, previous_tax
    FROM "marketplace_completed_shipping_adjustments"(NEW."orderId");
  IF previous_gross + NEW."shippingPence" > (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint
    OR NEW."shippingTaxPence" <> "marketplace_refund_ratio"((header."quoteSnapshot"#>>'{calculation,shipping,taxPence}')::bigint,
      previous_gross + NEW."shippingPence", (header."quoteSnapshot"#>>'{calculation,shipping,grossPence}')::bigint) - previous_tax
    OR NEW."providerRequest"->'amount' IS DISTINCT FROM to_jsonb(NEW."amountPence") OR NEW."providerRequest"->>'currency' IS DISTINCT FROM 'gbp'
    OR NEW."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE' OR NEW."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM NEW."orderId"
    OR (NEW."source" = 'STRIPE' AND (NEW."providerRequest"->>'payment_intent' IS DISTINCT FROM settlement."evidence"#>>'{proof,paymentIntentId}'
      OR NEW."providerRequest"#>>'{metadata,refundId}' IS DISTINCT FROM NEW."id")) THEN RAISE EXCEPTION 'Refund must preserve original shipping and payment identity'; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_commission"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; settlement "MarketplaceSettlement"; allocation "RefundAllocation"; loss_allocation "DisputeLossAllocation";
BEGIN
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId" FOR UPDATE;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "id" = NEW."settlementId";
  IF header."id" IS NULL OR header."origin" <> 'MARKETPLACE' OR NEW."orderId" IS DISTINCT FROM header."id"
    OR settlement."orderId" IS DISTINCT FROM header."id" OR NEW."authorId" IS DISTINCT FROM item."authorId"
    OR NEW."versionId" IS DISTINCT FROM item."versionId" OR NEW."quantity" IS DISTINCT FROM item."quantity"
    OR NEW."commissionRule" IS DISTINCT FROM item."pricingSnapshot"->'commissionRule'
    OR NEW."eligibility" IS DISTINCT FROM (CASE WHEN item."authorId" = header."userId" THEN 'SELF_PURCHASE' ELSE 'ELIGIBLE' END) THEN
    RAISE EXCEPTION 'Commission must match original author and sold identity'; END IF;
  IF NEW."kind" = 'ACCRUAL' THEN
    IF NEW."economicKey" IS DISTINCT FROM 'accrual:' || item."id" OR NEW."eligibleNetPence" IS DISTINCT FROM item."eligibleNetPence"
      OR NEW."amountPence" IS DISTINCT FROM item."commissionPence"::bigint THEN RAISE EXCEPTION 'Commission accrual must match sold terms'; END IF;
  ELSE
    PERFORM "marketplace_finance_lock"(ARRAY[header."id"], ARRAY[item."authorId"]);
    IF NEW."disputeLossAllocationId" IS NOT NULL THEN
      SELECT * INTO loss_allocation FROM "DisputeLossAllocation" WHERE "id" = NEW."disputeLossAllocationId";
      IF loss_allocation."orderItemId" IS DISTINCT FROM item."id" OR NEW."economicKey" IS DISTINCT FROM 'dispute-loss:' || loss_allocation."id"
        OR NEW."amountPence" IS DISTINCT FROM -loss_allocation."commissionPence"::bigint OR NEW."eligibleNetPence" IS DISTINCT FROM loss_allocation."eligibleNetPence" THEN
        RAISE EXCEPTION 'Commission reversal requires a verified exact dispute loss allocation'; END IF;
    ELSE
      SELECT * INTO allocation FROM "RefundAllocation" WHERE "id" = NEW."refundAllocationId";
      IF allocation."orderItemId" IS DISTINCT FROM item."id" OR NEW."economicKey" IS DISTINCT FROM 'reversal:' || allocation."id"
        OR NEW."amountPence" IS DISTINCT FROM -allocation."commissionPence"::bigint OR NEW."eligibleNetPence" IS DISTINCT FROM allocation."eligibleNetPence"
        OR NOT EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = allocation."refundId" AND "status" = 'SUCCEEDED') THEN
        RAISE EXCEPTION 'Commission reversal requires a verified exact refund allocation'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION "require_marketplace_dispute_loss_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE loss "DisputeLoss"; identity JSONB := to_jsonb(NEW);
BEGIN
  SELECT * INTO loss FROM "DisputeLoss" WHERE "id" = CASE WHEN TG_TABLE_NAME = 'DisputeLoss' THEN identity->>'id' ELSE identity->>'lossId' END;
  IF loss."id" IS NULL OR loss."amountPence" <> loss."shippingPence" + (SELECT COALESCE(sum("grossPence"),0) FROM "DisputeLossAllocation" WHERE "lossId" = loss."id")
    OR loss."allocationCount" <> (SELECT count(*) FROM "DisputeLossAllocation" WHERE "lossId" = loss."id")
    OR loss."allocationCount" <> (SELECT count(*) FROM "DisputeLossAllocation" a JOIN "CommissionEntry" e ON e."disputeLossAllocationId" = a."id" WHERE a."lossId" = loss."id") THEN
    RAISE EXCEPTION 'Dispute loss requires complete conserved allocations and atomic reversal postings'; END IF;
  RETURN NULL;
END;
$$;
DO $$ DECLARE table_name TEXT; BEGIN
  FOREACH table_name IN ARRAY ARRAY['DisputeLoss','DisputeLossAllocation'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"()',table_name || '_append_only',table_name);
    EXECUTE format('CREATE CONSTRAINT TRIGGER %I AFTER INSERT ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_dispute_loss_complete"()',table_name || '_finance_complete',table_name);
  END LOOP;
END $$;

-- Durable loss evidence cannot vanish into a newly clean header. Explicit future
-- loss recovery needs a separate audited domain, not an automatic access restore.
ALTER FUNCTION "marketplace_finance_payment_clean"(TEXT) RENAME TO "marketplace_finance_payment_clean_before_losses";
CREATE FUNCTION "marketplace_finance_payment_clean"(order_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT NOT EXISTS (SELECT 1 FROM "DisputeLoss" WHERE "orderId" = order_id)
    AND "marketplace_finance_payment_clean_before_losses"(order_id);
$$;

COMMIT;
