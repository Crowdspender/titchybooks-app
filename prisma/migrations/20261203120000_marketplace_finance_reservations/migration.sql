BEGIN;

-- Additive accounting foundation only. No backfill or commerce activation.
CREATE TABLE "Refund" (
  "id" TEXT PRIMARY KEY, "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL, "reason" TEXT NOT NULL, "source" TEXT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'GBP', "amountPence" INTEGER NOT NULL, "allocationCount" INTEGER NOT NULL,
  "shippingPence" INTEGER NOT NULL, "shippingTaxPence" INTEGER NOT NULL, "providerRequest" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ("currency" = 'GBP' AND "source" IN ('STRIPE','MANUAL') AND "amountPence" BETWEEN 1 AND 99999999
    AND "allocationCount" BETWEEN 0 AND 1000 AND "shippingPence" BETWEEN 0 AND 99999999
    AND "shippingTaxPence" BETWEEN 0 AND "shippingPence" AND length(btrim("reason")) BETWEEN 10 AND 1000
    AND "requestKey" ~ '^[A-Za-z0-9_-]{16,128}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX "Refund_orderId_requestKey_key" ON "Refund"("orderId","requestKey");
CREATE INDEX "Refund_operatorId_idx" ON "Refund"("operatorId");
CREATE INDEX "Refund_createdAt_id_idx" ON "Refund"("createdAt","id");
CREATE TABLE "RefundAllocation" (
  "id" TEXT PRIMARY KEY, "refundId" TEXT NOT NULL REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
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
CREATE UNIQUE INDEX "RefundAllocation_refundId_orderItemId_key" ON "RefundAllocation"("refundId","orderItemId");
CREATE INDEX "RefundAllocation_orderItemId_idx" ON "RefundAllocation"("orderItemId");
CREATE TABLE "RefundResolution" (
  "id" TEXT PRIMARY KEY, "refundId" TEXT NOT NULL REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "status" TEXT NOT NULL CHECK ("status" IN ('SUCCEEDED','FAILED')), "providerRefundId" TEXT,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "evidence" JSONB NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "RefundResolution_refundId_key" ON "RefundResolution"("refundId");
CREATE UNIQUE INDEX "RefundResolution_providerRefundId_key" ON "RefundResolution"("providerRefundId");
CREATE INDEX "RefundResolution_operatorId_idx" ON "RefundResolution"("operatorId");
CREATE UNIQUE INDEX "RefundResolution_manual_reference" ON "RefundResolution"(("evidence"->>'reference')) WHERE "providerRefundId" IS NULL;

CREATE TABLE "CommissionPolicy" (
  "id" TEXT PRIMARY KEY, "physicalHoldDays" INTEGER NOT NULL CHECK ("physicalHoldDays" BETWEEN 0 AND 3650),
  "digitalHoldDays" INTEGER NOT NULL CHECK ("digitalHoldDays" BETWEEN 0 AND 3650),
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "evidenceReference" TEXT NOT NULL CHECK (length(btrim("evidenceReference")) BETWEEN 1 AND 500),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CommissionPolicy_operatorId_idx" ON "CommissionPolicy"("operatorId");
CREATE TABLE "CommissionRelease" (
  "id" TEXT PRIMARY KEY, "orderItemId" TEXT NOT NULL REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "policyId" TEXT NOT NULL REFERENCES "CommissionPolicy"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "amountPence" BIGINT NOT NULL CHECK ("amountPence" BETWEEN 1 AND 99999999),
  "reversedPence" BIGINT NOT NULL CHECK ("reversedPence" BETWEEN 0 AND 99999999),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "CommissionRelease_orderItemId_key" ON "CommissionRelease"("orderItemId");
CREATE INDEX "CommissionRelease_policyId_idx" ON "CommissionRelease"("policyId");
CREATE INDEX "CommissionRelease_operatorId_idx" ON "CommissionRelease"("operatorId");
CREATE TABLE "AuthorPayout" (
  "id" TEXT PRIMARY KEY, "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestKey" TEXT NOT NULL CHECK ("requestKey" ~ '^[A-Za-z0-9_-]{16,128}$'),
  "payloadDigest" TEXT NOT NULL CHECK ("payloadDigest" ~ '^[a-f0-9]{64}$'),
  "currency" TEXT NOT NULL DEFAULT 'GBP' CHECK ("currency" = 'GBP'),
  "amountPence" BIGINT NOT NULL CHECK ("amountPence" BETWEEN 1 AND 99999999),
  "allocationCount" INTEGER NOT NULL CHECK ("allocationCount" BETWEEN 1 AND 1000),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "AuthorPayout_authorId_requestKey_key" ON "AuthorPayout"("authorId","requestKey");
CREATE INDEX "AuthorPayout_operatorId_idx" ON "AuthorPayout"("operatorId");
CREATE INDEX "AuthorPayout_createdAt_id_idx" ON "AuthorPayout"("createdAt","id");
CREATE TABLE "PayoutAllocation" (
  "id" TEXT PRIMARY KEY, "payoutId" TEXT NOT NULL REFERENCES "AuthorPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "releaseId" TEXT NOT NULL REFERENCES "CommissionRelease"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "amountPence" BIGINT NOT NULL CHECK ("amountPence" BETWEEN 1 AND 99999999)
);
CREATE UNIQUE INDEX "PayoutAllocation_payoutId_releaseId_key" ON "PayoutAllocation"("payoutId","releaseId");
CREATE INDEX "PayoutAllocation_releaseId_idx" ON "PayoutAllocation"("releaseId");
CREATE TABLE "PayoutObservation" (
  "id" TEXT PRIMARY KEY, "payoutId" TEXT NOT NULL REFERENCES "AuthorPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "explanation" TEXT NOT NULL CHECK (length(btrim("explanation")) BETWEEN 10 AND 1000),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "PayoutObservation_payoutId_createdAt_idx" ON "PayoutObservation"("payoutId","createdAt");
CREATE INDEX "PayoutObservation_operatorId_idx" ON "PayoutObservation"("operatorId");
CREATE TABLE "PayoutResolution" (
  "id" TEXT PRIMARY KEY, "payoutId" TEXT NOT NULL REFERENCES "AuthorPayout"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "status" TEXT NOT NULL CHECK ("status" IN ('PAID','NOT_PAID')),
  "externalReference" TEXT NOT NULL CHECK (length(btrim("externalReference")) BETWEEN 1 AND 500),
  "explanation" TEXT NOT NULL CHECK (length(btrim("explanation")) BETWEEN 10 AND 1000),
  "paidAt" TIMESTAMPTZ(3), "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (("status" = 'PAID') = ("paidAt" IS NOT NULL) AND ("paidAt" IS NULL OR "paidAt" <= clock_timestamp()))
);
CREATE UNIQUE INDEX "PayoutResolution_payoutId_key" ON "PayoutResolution"("payoutId");
CREATE UNIQUE INDEX "PayoutResolution_externalReference_key" ON "PayoutResolution"("externalReference");
CREATE INDEX "PayoutResolution_operatorId_idx" ON "PayoutResolution"("operatorId");
ALTER TABLE "CommissionEntry" ADD COLUMN "refundAllocationId" TEXT REFERENCES "RefundAllocation"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE UNIQUE INDEX "CommissionEntry_refundAllocationId_key" ON "CommissionEntry"("refundAllocationId");
ALTER TABLE "CommissionEntry" DROP CONSTRAINT "CommissionEntry_initial_terms";
ALTER TABLE "CommissionEntry" ADD CONSTRAINT "CommissionEntry_finance_terms" CHECK ("currency" = 'GBP'
  AND "eligibility" IN ('ELIGIBLE','SELF_PURCHASE') AND "eligibleNetPence" BETWEEN 0 AND 99999999
  AND "quantity" BETWEEN 1 AND 10000 AND (("kind" = 'ACCRUAL' AND "refundAllocationId" IS NULL AND "amountPence" BETWEEN 0 AND 99999999)
  OR ("kind" = 'REVERSAL' AND "refundAllocationId" IS NOT NULL AND "amountPence" BETWEEN -99999999 AND 0)));

CREATE FUNCTION "marketplace_finance_lock"(order_ids TEXT[], author_ids TEXT[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE author_id TEXT;
BEGIN
  PERFORM "id" FROM "Order" WHERE "id" = ANY(order_ids) ORDER BY "id" COLLATE "C" FOR UPDATE;
  PERFORM "id" FROM "PublicationVersion" WHERE "id" IN (SELECT "versionId" FROM "OrderItem" WHERE "orderId" = ANY(order_ids))
    ORDER BY "id" COLLATE "C" FOR SHARE;
  FOR author_id IN SELECT id FROM (SELECT DISTINCT unnest(author_ids) AS id) authors ORDER BY id COLLATE "C" LOOP
    PERFORM pg_advisory_xact_lock(741005, hashtext(author_id));
  END LOOP;
END;
$$;
CREATE FUNCTION "marketplace_refund_ratio"(original BIGINT, numerator BIGINT, denominator BIGINT) RETURNS BIGINT LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN denominator = 0 THEN 0 ELSE (2 * original * numerator + denominator) / (2 * denominator) END;
$$;
CREATE FUNCTION "marketplace_finance_admin"(operator_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "id" FROM "User" WHERE "id" = operator_id AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Finance action requires a current administrator'; END IF;
END;
$$;

CREATE FUNCTION "guard_marketplace_refund"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; previous_gross BIGINT; previous_tax BIGINT;
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = NEW."orderId";
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR settlement."id" IS NULL OR header."paymentHold"
    OR header."paymentState" NOT IN ('PAID','MANUAL_PAID') OR NEW."source" IS DISTINCT FROM settlement."source"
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
CREATE TRIGGER "Refund_reservation" BEFORE INSERT ON "Refund" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund"();

CREATE FUNCTION "guard_marketplace_refund_allocation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; request "Refund"; previous RECORD; gross BIGINT; units BIGINT; tax BIGINT; eligible BIGINT;
  commission BIGINT; canceled_commission BIGINT; canceled_eligible BIGINT; remaining_eligible BIGINT;
BEGIN
  SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
  PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  IF item."orderId" IS DISTINCT FROM request."orderId"
    OR (SELECT count(*) FROM "RefundAllocation" WHERE "refundId" = request."id") >= request."allocationCount"
    OR EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = request."id") THEN
    RAISE EXCEPTION 'Refund allocation identity is sealed';
  END IF;
  SELECT COALESCE(sum(a."grossPence"),0) AS gross, COALESCE(sum(a."taxPence"),0) AS tax,
    COALESCE(sum(a."canceledQuantity"),0) AS units, COALESCE(sum(a."commissionPence"),0) AS commission,
    COALESCE(sum(a."tierDiscountPence"),0) AS tier, COALESCE(sum(a."basketDiscountPence"),0) AS basket,
    COALESCE(sum(a."digitalPromotionPence"),0) AS digital
    INTO previous FROM "RefundAllocation" a JOIN "RefundResolution" x ON x."refundId" = a."refundId" AND x."status" = 'SUCCEEDED'
    WHERE a."orderItemId" = item."id";
  gross := previous.gross + NEW."grossPence"; units := previous.units + NEW."canceledQuantity";
  tax := "marketplace_refund_ratio"(item."taxPence", gross, item."grossPence");
  eligible := CASE WHEN item."eligibleNetPence" > 0 THEN gross - tax ELSE 0 END;
  IF gross > item."grossPence" OR units > item."quantity"
    OR gross < "marketplace_refund_ratio"(item."grossPence", units, item."quantity") THEN
    RAISE EXCEPTION 'Refund exceeds original sold balance or canceled quantity charge';
  END IF;
  commission := 0;
  IF item."commissionPence" > 0 THEN
    IF item."pricingSnapshot"#>>'{commissionRule,kind}' = 'PERCENTAGE' THEN
      commission := "marketplace_refund_ratio"(eligible, (item."pricingSnapshot"#>>'{commissionRule,rateBps}')::bigint, 10000);
    ELSE
      canceled_commission := (item."pricingSnapshot"#>>'{commissionRule,pencePerUnit}')::bigint * units;
      canceled_eligible := "marketplace_refund_ratio"(item."eligibleNetPence", units, item."quantity");
      remaining_eligible := item."eligibleNetPence" - canceled_eligible;
      commission := canceled_commission + CASE WHEN remaining_eligible > 0 THEN "marketplace_refund_ratio"(
        GREATEST(0, item."commissionPence" - canceled_commission), GREATEST(0, eligible - canceled_eligible), remaining_eligible) ELSE 0 END;
    END IF;
  END IF;
  commission := LEAST(item."commissionPence", GREATEST(previous.commission, commission));
  IF NEW."taxPence" <> tax - previous.tax OR NEW."eligibleNetPence" <> eligible - (previous.gross - previous.tax) * (CASE WHEN item."eligibleNetPence" > 0 THEN 1 ELSE 0 END)
    OR NEW."commissionPence" <> commission - previous.commission
    OR NEW."tierDiscountPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'tierDiscountPence')::bigint, gross, item."grossPence") - previous.tier
    OR NEW."basketDiscountPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'basketDiscountPence')::bigint, gross, item."grossPence") - previous.basket
    OR NEW."digitalPromotionPence" <> "marketplace_refund_ratio"((item."pricingSnapshot"->>'digitalPromotionPence')::bigint, gross, item."grossPence") - previous.digital THEN
    RAISE EXCEPTION 'Refund allocations must equal cumulative original tax discount and commission targets';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "RefundAllocation_original_targets" BEFORE INSERT ON "RefundAllocation" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund_allocation"();

CREATE FUNCTION "guard_marketplace_refund_resolution"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund"; header "Order"; proof JSONB; fact JSONB;
BEGIN
  SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
  PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = request."orderId";
  IF request."source" = 'STRIPE' THEN
    SELECT p, f INTO proof, fact FROM jsonb_array_elements(header."paymentSummary"->'proofs') p,
      jsonb_array_elements(p->'refunds') f WHERE f->>'id' = NEW."providerRefundId"
      AND p->>'paymentIntentId' = request."providerRequest"->>'payment_intent';
    IF fact IS NULL OR fact->>'currency' IS DISTINCT FROM 'GBP' OR fact->'amountMinor' IS DISTINCT FROM to_jsonb(request."amountPence")
      OR proof->>'accountId' IS DISTINCT FROM proof->>'expectedAccountId' OR proof->'livemode' IS DISTINCT FROM proof->'expectedLivemode'
      OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
      OR NOT EXISTS (SELECT 1 FROM "PaymentAttempt" a WHERE a."id" = proof->>'attemptId' AND a."orderId" = request."orderId" AND a."providerSnapshot" = proof)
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
CREATE TRIGGER "RefundResolution_evidence" BEFORE INSERT ON "RefundResolution" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund_resolution"();

CREATE OR REPLACE FUNCTION "guard_marketplace_commission"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; settlement "MarketplaceSettlement"; allocation "RefundAllocation";
BEGIN
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId" FOR UPDATE;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "id" = NEW."settlementId";
  IF header."id" IS NULL OR header."origin" <> 'MARKETPLACE' OR NEW."orderId" IS DISTINCT FROM header."id"
    OR settlement."orderId" IS DISTINCT FROM header."id" OR NEW."authorId" IS DISTINCT FROM item."authorId"
    OR NEW."versionId" IS DISTINCT FROM item."versionId" OR NEW."quantity" IS DISTINCT FROM item."quantity"
    OR NEW."commissionRule" IS DISTINCT FROM item."pricingSnapshot"->'commissionRule'
    OR NEW."eligibility" IS DISTINCT FROM (CASE WHEN item."authorId" = header."userId" THEN 'SELF_PURCHASE' ELSE 'ELIGIBLE' END) THEN
    RAISE EXCEPTION 'Commission must match original author and sold identity';
  END IF;
  IF NEW."kind" = 'ACCRUAL' THEN
    IF NEW."economicKey" IS DISTINCT FROM 'accrual:' || item."id" OR NEW."eligibleNetPence" IS DISTINCT FROM item."eligibleNetPence"
      OR NEW."amountPence" IS DISTINCT FROM item."commissionPence"::bigint THEN RAISE EXCEPTION 'Commission accrual must match sold terms'; END IF;
  ELSE
    PERFORM "marketplace_finance_lock"(ARRAY[header."id"], ARRAY[item."authorId"]);
    SELECT * INTO allocation FROM "RefundAllocation" WHERE "id" = NEW."refundAllocationId";
    IF allocation."orderItemId" IS DISTINCT FROM item."id" OR NEW."economicKey" IS DISTINCT FROM 'reversal:' || allocation."id"
      OR NEW."amountPence" IS DISTINCT FROM -allocation."commissionPence"::bigint
      OR NEW."eligibleNetPence" IS DISTINCT FROM allocation."eligibleNetPence"
      OR NOT EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = allocation."refundId" AND "status" = 'SUCCEEDED') THEN
      RAISE EXCEPTION 'Commission reversal requires a verified exact refund allocation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION "guard_marketplace_commission_release"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; policy "CommissionPolicy"; reversed BIGINT;
BEGIN
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  PERFORM "marketplace_finance_lock"(ARRAY[item."orderId"], ARRAY[item."authorId"]);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId";
  SELECT * INTO policy FROM "CommissionPolicy" WHERE "id" = NEW."policyId";
  SELECT -COALESCE(sum("amountPence"),0) INTO reversed FROM "CommissionEntry" WHERE "orderItemId" = item."id" AND "kind" = 'REVERSAL';
  -- Physical quantity proof is deliberately unavailable until the production slice.
  IF item."format" <> 'DIGITAL' OR header."paymentHold" OR header."paymentState" NOT IN ('PAID','MANUAL_PAID') OR header."paidAt" IS NULL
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
CREATE TRIGGER "CommissionRelease_eligibility" BEFORE INSERT ON "CommissionRelease" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_commission_release"();

CREATE FUNCTION "marketplace_payable"(author_id TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  WITH balances AS (
    SELECT i."id", i."orderId", i."versionId", r."amountPence" + r."reversedPence" +
      COALESCE((SELECT sum(e."amountPence") FROM "CommissionEntry" e WHERE e."orderItemId" = i."id" AND e."kind" = 'REVERSAL'),0) -
      COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a JOIN "AuthorPayout" p ON p."id" = a."payoutId"
        LEFT JOIN "PayoutResolution" x ON x."payoutId" = p."id" WHERE a."releaseId" = r."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) AS balance
    FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE i."authorId" = author_id
  ) SELECT COALESCE(sum(CASE WHEN b.balance < 0 THEN b.balance
    WHEN o."paymentHold" OR o."paymentState" NOT IN ('PAID','MANUAL_PAID')
      OR EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = b."versionId" AND s."suspended")
      OR EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = o."id" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id")) THEN 0
    ELSE b.balance END),0)::bigint FROM balances b JOIN "Order" o ON o."id" = b."orderId";
$$;
CREATE FUNCTION "guard_marketplace_payout"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY(SELECT DISTINCT "orderId" FROM "OrderItem" WHERE "authorId" = NEW."authorId"), ARRAY[NEW."authorId"]);
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  IF NEW."amountPence" > "marketplace_payable"(NEW."authorId") THEN RAISE EXCEPTION 'Payout exceeds clean net available commission balance'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "AuthorPayout_reservation" BEFORE INSERT ON "AuthorPayout" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_payout"();
CREATE FUNCTION "guard_marketplace_payout_allocation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payout "AuthorPayout"; release "CommissionRelease"; item "OrderItem"; available BIGINT;
BEGIN
  SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = NEW."payoutId";
  PERFORM "marketplace_finance_lock"(ARRAY(SELECT DISTINCT "orderId" FROM "OrderItem" WHERE "authorId" = payout."authorId"), ARRAY[payout."authorId"]);
  SELECT * INTO release FROM "CommissionRelease" WHERE "id" = NEW."releaseId";
  SELECT * INTO item FROM "OrderItem" WHERE "id" = release."orderItemId";
  SELECT release."amountPence" + release."reversedPence" + COALESCE((SELECT sum("amountPence") FROM "CommissionEntry" WHERE "orderItemId" = item."id" AND "kind" = 'REVERSAL'),0)
    - COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a LEFT JOIN "PayoutResolution" x ON x."payoutId" = a."payoutId"
      WHERE a."releaseId" = release."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) INTO available;
  IF item."authorId" IS DISTINCT FROM payout."authorId" OR NEW."amountPence" > available
    OR (SELECT count(*) FROM "PayoutAllocation" WHERE "payoutId" = payout."id") >= payout."allocationCount"
    OR EXISTS (SELECT 1 FROM "PayoutResolution" WHERE "payoutId" = payout."id")
    OR EXISTS (SELECT 1 FROM "Order" WHERE "id" = item."orderId" AND ("paymentHold" OR "paymentState" NOT IN ('PAID','MANUAL_PAID')))
    OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = item."versionId" AND "suspended")
    OR EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = item."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id")) THEN
    RAISE EXCEPTION 'Payout allocation must reserve an unheld original-author available release';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PayoutAllocation_balance" BEFORE INSERT ON "PayoutAllocation" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_payout_allocation"();
CREATE FUNCTION "guard_marketplace_finance_operator"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payout "AuthorPayout";
BEGIN
  IF TG_TABLE_NAME <> 'CommissionPolicy' THEN
    SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = NEW."payoutId";
    PERFORM "marketplace_finance_lock"(ARRAY(SELECT DISTINCT "orderId" FROM "OrderItem" WHERE "authorId" = payout."authorId"), ARRAY[payout."authorId"]);
  END IF;
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CommissionPolicy_operator" BEFORE INSERT ON "CommissionPolicy" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_operator"();
CREATE TRIGGER "PayoutObservation_operator" BEFORE INSERT ON "PayoutObservation" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_operator"();
CREATE TRIGGER "PayoutResolution_operator" BEFORE INSERT ON "PayoutResolution" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_finance_operator"();

CREATE FUNCTION "require_marketplace_finance_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund"; payout "AuthorPayout";
BEGIN
  IF TG_TABLE_NAME IN ('Refund','RefundAllocation','RefundResolution') THEN
    SELECT * INTO request FROM "Refund" WHERE "id" = CASE WHEN TG_TABLE_NAME = 'Refund' THEN NEW."id" ELSE NEW."refundId" END;
    IF request."amountPence" <> request."shippingPence" + (SELECT COALESCE(sum("grossPence"),0) FROM "RefundAllocation" WHERE "refundId" = request."id")
      OR request."allocationCount" <> (SELECT count(*) FROM "RefundAllocation" WHERE "refundId" = request."id")
      OR (EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = request."id" AND "status" = 'SUCCEEDED') AND
        (SELECT count(*) FROM "CommissionEntry" e JOIN "RefundAllocation" a ON a."id" = e."refundAllocationId" WHERE a."refundId" = request."id") <> request."allocationCount") THEN
      RAISE EXCEPTION 'Refund requires complete conserved allocations and atomic reversal postings';
    END IF;
  ELSE
    SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = CASE WHEN TG_TABLE_NAME = 'AuthorPayout' THEN NEW."id" ELSE NEW."payoutId" END;
    IF payout."amountPence" <> (SELECT COALESCE(sum("amountPence"),0) FROM "PayoutAllocation" WHERE "payoutId" = payout."id")
      OR payout."allocationCount" <> (SELECT count(*) FROM "PayoutAllocation" WHERE "payoutId" = payout."id") THEN
      RAISE EXCEPTION 'Payout requires complete conserved reservation allocations';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
DO $$ DECLARE table_name TEXT; BEGIN
  FOREACH table_name IN ARRAY ARRAY['Refund','RefundAllocation','RefundResolution','CommissionPolicy','CommissionRelease','AuthorPayout','PayoutAllocation','PayoutObservation','PayoutResolution'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"()', table_name || '_append_only', table_name);
  END LOOP;
  FOREACH table_name IN ARRAY ARRAY['Refund','RefundAllocation','RefundResolution','AuthorPayout','PayoutAllocation'] LOOP
    EXECUTE format('CREATE CONSTRAINT TRIGGER %I AFTER INSERT ON %I DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_finance_complete"()', table_name || '_finance_complete', table_name);
  END LOOP;
END $$;

COMMIT;
