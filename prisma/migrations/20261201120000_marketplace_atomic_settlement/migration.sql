BEGIN;

-- Additive initial settlement only. No backfill, release activation, or changes
-- to Order_marketplace_not_yet_enabled, legacy quotes, or provider-owned schemas.
CREATE TABLE "MarketplaceSettlement" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "source" TEXT NOT NULL,
  "operatorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "currency" TEXT NOT NULL DEFAULT 'GBP',
  "amountPence" INTEGER NOT NULL,
  "evidence" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceSettlement_terms" CHECK ("currency" = 'GBP' AND "amountPence" >= 1 AND "amountPence" <= 99999999
    AND jsonb_typeof("evidence") = 'object' AND (("source" = 'STRIPE' AND "operatorId" IS NULL) OR ("source" = 'MANUAL' AND "operatorId" IS NOT NULL)))
);
CREATE UNIQUE INDEX "MarketplaceSettlement_orderId_key" ON "MarketplaceSettlement"("orderId");
CREATE INDEX "MarketplaceSettlement_operatorId_idx" ON "MarketplaceSettlement"("operatorId");

CREATE TABLE "DownloadEntitlement" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "settlementId" TEXT NOT NULL REFERENCES "MarketplaceSettlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderItemId" TEXT NOT NULL REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "buyerId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "printArtifactId" TEXT NOT NULL REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "readingArtifactId" TEXT REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "licenseSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "DownloadEntitlement_orderItemId_key" ON "DownloadEntitlement"("orderItemId");
CREATE INDEX "DownloadEntitlement_settlementId_idx" ON "DownloadEntitlement"("settlementId");
CREATE INDEX "DownloadEntitlement_buyerId_createdAt_id_idx" ON "DownloadEntitlement"("buyerId", "createdAt", "id");
CREATE INDEX "DownloadEntitlement_versionId_idx" ON "DownloadEntitlement"("versionId");
CREATE INDEX "DownloadEntitlement_printArtifactId_idx" ON "DownloadEntitlement"("printArtifactId");
CREATE INDEX "DownloadEntitlement_readingArtifactId_idx" ON "DownloadEntitlement"("readingArtifactId");

CREATE TABLE "FulfillmentJob" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "settlementId" TEXT NOT NULL REFERENCES "MarketplaceSettlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "manifestVersion" INTEGER NOT NULL DEFAULT 1,
  "shippingSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FulfillmentJob_manifest_version" CHECK ("manifestVersion" = 1)
);
CREATE UNIQUE INDEX "FulfillmentJob_settlementId_key" ON "FulfillmentJob"("settlementId");
CREATE UNIQUE INDEX "FulfillmentJob_orderId_key" ON "FulfillmentJob"("orderId");

CREATE TABLE "FulfillmentItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "jobId" TEXT NOT NULL REFERENCES "FulfillmentJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderItemId" TEXT NOT NULL REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "printArtifactId" TEXT NOT NULL REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "quantity" INTEGER NOT NULL,
  "manifest" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "FulfillmentItem_quantity" CHECK ("quantity" >= 1 AND "quantity" <= 10000)
);
CREATE UNIQUE INDEX "FulfillmentItem_orderItemId_key" ON "FulfillmentItem"("orderItemId");
CREATE INDEX "FulfillmentItem_jobId_idx" ON "FulfillmentItem"("jobId");
CREATE INDEX "FulfillmentItem_versionId_idx" ON "FulfillmentItem"("versionId");
CREATE INDEX "FulfillmentItem_printArtifactId_idx" ON "FulfillmentItem"("printArtifactId");

CREATE TABLE "CommissionEntry" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "economicKey" TEXT NOT NULL,
  "settlementId" TEXT NOT NULL REFERENCES "MarketplaceSettlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "orderItemId" TEXT NOT NULL REFERENCES "OrderItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "kind" TEXT NOT NULL DEFAULT 'ACCRUAL',
  "eligibility" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "eligibleNetPence" INTEGER NOT NULL,
  "commissionRule" JSONB NOT NULL,
  "amountPence" BIGINT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'GBP',
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CommissionEntry_initial_terms" CHECK ("kind" = 'ACCRUAL' AND "currency" = 'GBP'
    AND "eligibility" IN ('ELIGIBLE', 'SELF_PURCHASE') AND "amountPence" >= 0 AND "amountPence" <= 99999999
    AND "eligibleNetPence" >= 0 AND "eligibleNetPence" <= 99999999 AND "quantity" >= 1 AND "quantity" <= 10000)
);
CREATE UNIQUE INDEX "CommissionEntry_economicKey_key" ON "CommissionEntry"("economicKey");
CREATE INDEX "CommissionEntry_settlementId_idx" ON "CommissionEntry"("settlementId");
CREATE INDEX "CommissionEntry_orderId_idx" ON "CommissionEntry"("orderId");
CREATE INDEX "CommissionEntry_orderItemId_idx" ON "CommissionEntry"("orderItemId");
CREATE INDEX "CommissionEntry_authorId_createdAt_id_idx" ON "CommissionEntry"("authorId", "createdAt", "id");
CREATE INDEX "CommissionEntry_versionId_idx" ON "CommissionEntry"("versionId");

CREATE TRIGGER "MarketplaceSettlement_append_only" BEFORE UPDATE OR DELETE ON "MarketplaceSettlement"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "DownloadEntitlement_append_only" BEFORE UPDATE OR DELETE ON "DownloadEntitlement"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "FulfillmentJob_append_only" BEFORE UPDATE OR DELETE ON "FulfillmentJob"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "FulfillmentItem_append_only" BEFORE UPDATE OR DELETE ON "FulfillmentItem"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CommissionEntry_append_only" BEFORE UPDATE OR DELETE ON "CommissionEntry"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "guard_marketplace_settlement"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; attempt "PaymentAttempt"; proof JSONB;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId" FOR UPDATE;
  IF NOT FOUND OR header."origin" <> 'MARKETPLACE' OR header."itemsSealedAt" IS NULL OR header."status" <> 'PAID'
    OR header."paidAt" IS NULL OR header."paymentHold" OR NEW."amountPence" IS DISTINCT FROM header."expectedMinorAmount" THEN
    RAISE EXCEPTION 'Settlement requires a sealed paid marketplace order without payment holds';
  END IF;
  IF NEW."source" = 'MANUAL' THEN
    PERFORM "id" FROM "User" WHERE "id" = NEW."operatorId" AND "role" = 'ADMIN' FOR SHARE;
    IF NOT FOUND OR header."paymentState" IS DISTINCT FROM 'MANUAL_PAID' OR header."stripeSessionId" IS NOT NULL
      OR EXISTS (SELECT 1 FROM "PaymentAttempt" WHERE "orderId" = header."id")
      OR NEW."evidence" IS DISTINCT FROM header."manualSettlement"
      OR NEW."evidence"->>'operatorId' IS DISTINCT FROM NEW."operatorId"
      OR NEW."evidence"->>'source' IS DISTINCT FROM 'manual'
      OR NEW."evidence"->'confirmed' IS DISTINCT FROM 'true'::jsonb
      OR NOT COALESCE(NEW."evidence"->>'method' IN ('BANK_TRANSFER', 'CASH', 'OTHER'), false)
      OR COALESCE(length(btrim(NEW."evidence"->>'reference')), 0) NOT BETWEEN 1 AND 500 THEN
      RAISE EXCEPTION 'Manual settlement requires current administrator evidence and no provider attempts';
    END IF;
  ELSIF NEW."source" = 'STRIPE' THEN
    proof := NEW."evidence"->'proof';
    SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = proof->>'attemptId' AND "orderId" = header."id";
    IF NOT FOUND OR header."paymentState" IS DISTINCT FROM 'PAID' OR header."manualSettlement" IS NOT NULL
      OR attempt."currency" <> 'GBP' OR attempt."expectedMinorAmount" IS DISTINCT FROM header."expectedMinorAmount"
      OR attempt."status" <> 'SUCCEEDED' OR attempt."providerRequest"#>>'{metadata,origin}' IS DISTINCT FROM 'MARKETPLACE'
      OR attempt."providerRequest"#>>'{metadata,orderId}' IS DISTINCT FROM header."id"
      OR attempt."providerRequest"#>>'{metadata,attemptId}' IS DISTINCT FROM attempt."id"
      OR attempt."sessionId" IS NULL OR attempt."paymentIntentId" IS NULL
      OR proof IS DISTINCT FROM attempt."providerSnapshot" OR proof->>'currency' IS DISTINCT FROM 'GBP'
      OR proof->>'sessionId' IS DISTINCT FROM attempt."sessionId" OR proof->>'paymentIntentId' IS DISTINCT FROM attempt."paymentIntentId"
      OR proof->>'accountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'livemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->'expectedLivemode' IS DISTINCT FROM to_jsonb(attempt."livemode")
      OR proof->>'expectedAccountId' IS DISTINCT FROM attempt."providerAccountId"
      OR proof->'expectedMinorAmount' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR proof->'amountMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR header."paymentSummary"->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
      OR header."paymentSummary"->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR header."paymentSummary"->'refundedMinor' IS DISTINCT FROM '0'::jsonb
      OR header."paymentSummary"->'pendingRefundMinor' IS DISTINCT FROM '0'::jsonb
      OR header."paymentSummary"->'failedRefundMinor' IS DISTINCT FROM '0'::jsonb
      OR header."paymentSummary"->'disputedMinor' IS DISTINCT FROM '0'::jsonb
      OR header."paymentSummary"->'lostDisputeMinor' IS DISTINCT FROM '0'::jsonb
      OR proof->>'status' IS DISTINCT FROM 'SUCCEEDED' OR proof->'reviewReasons' IS DISTINCT FROM '[]'::jsonb
      OR proof->'receivedMinor' IS DISTINCT FROM to_jsonb(header."expectedMinorAmount")
      OR NOT COALESCE(header."paymentSummary"->'proofs' @> jsonb_build_array(proof), false)
      OR NEW."evidence"->>'fingerprint' IS DISTINCT FROM header."paymentSummary"->>'fingerprint'
      OR COALESCE(NEW."evidence"->>'fingerprint', '') !~ '^[a-f0-9]{64}$' THEN
      RAISE EXCEPTION 'Settlement requires matching canonical marketplace payment evidence';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceSettlement_evidence" BEFORE INSERT ON "MarketplaceSettlement"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_settlement"();

CREATE FUNCTION "guard_marketplace_delivery_record"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; settlement "MarketplaceSettlement"; job "FulfillmentJob"; expected JSONB;
BEGIN
  IF TG_TABLE_NAME = 'FulfillmentJob' THEN
    SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "id" = NEW."settlementId";
    SELECT * INTO header FROM "Order" WHERE "id" = settlement."orderId" FOR UPDATE;
    IF header."id" IS DISTINCT FROM NEW."orderId" OR NEW."shippingSnapshot" IS DISTINCT FROM header."shippingSnapshot"
      OR NOT EXISTS (SELECT 1 FROM "OrderItem" WHERE "orderId" = header."id" AND "format" = 'PHYSICAL') THEN
      RAISE EXCEPTION 'Fulfillment job must match physical settlement and accepted shipping';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId" FOR UPDATE;
  IF header."id" IS NULL OR header."origin" <> 'MARKETPLACE' THEN RAISE EXCEPTION 'Delivery requires a sold marketplace item'; END IF;
  IF TG_TABLE_NAME = 'DownloadEntitlement' THEN
    SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "id" = NEW."settlementId";
    IF item."format" <> 'DIGITAL' OR settlement."orderId" IS DISTINCT FROM header."id"
      OR NEW."buyerId" IS DISTINCT FROM header."userId" OR NEW."versionId" IS DISTINCT FROM item."versionId"
      OR NEW."printArtifactId" IS DISTINCT FROM item."printArtifactId" OR NEW."readingArtifactId" IS DISTINCT FROM item."readingArtifactId"
      OR NEW."licenseSnapshot" IS DISTINCT FROM header."licenseSnapshot" THEN
      RAISE EXCEPTION 'Entitlement must match exact sold digital item, purchaser, files, and license';
    END IF;
  ELSE
    SELECT * INTO job FROM "FulfillmentJob" WHERE "id" = NEW."jobId";
    expected := jsonb_build_object('version', 1, 'orderId', header."id", 'orderItemId', item."id", 'versionId', item."versionId",
      'quantity', item."quantity", 'printProfile', item."productSnapshot"->'printProfile', 'artifact',
      (SELECT a FROM jsonb_array_elements(item."productSnapshot"->'artifacts') a WHERE a->>'kind' = 'PRINT'));
    IF item."format" <> 'PHYSICAL' OR job."orderId" IS DISTINCT FROM header."id" OR NEW."versionId" IS DISTINCT FROM item."versionId"
      OR NEW."printArtifactId" IS DISTINCT FROM item."printArtifactId" OR NEW."quantity" IS DISTINCT FROM item."quantity"
      OR NEW."manifest" IS DISTINCT FROM expected THEN
      RAISE EXCEPTION 'Fulfillment item must match exact sold physical quantity and print manifest';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "DownloadEntitlement_sold_identity" BEFORE INSERT ON "DownloadEntitlement"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_delivery_record"();
CREATE TRIGGER "FulfillmentJob_sold_identity" BEFORE INSERT ON "FulfillmentJob"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_delivery_record"();
CREATE TRIGGER "FulfillmentItem_sold_identity" BEFORE INSERT ON "FulfillmentItem"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_delivery_record"();

CREATE FUNCTION "guard_marketplace_commission"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; settlement "MarketplaceSettlement";
BEGIN
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId" FOR UPDATE;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "id" = NEW."settlementId";
  IF header."id" IS NULL OR header."origin" <> 'MARKETPLACE' OR NEW."orderId" IS DISTINCT FROM header."id"
    OR settlement."orderId" IS DISTINCT FROM header."id" OR NEW."authorId" IS DISTINCT FROM item."authorId"
    OR NEW."versionId" IS DISTINCT FROM item."versionId" OR NEW."quantity" IS DISTINCT FROM item."quantity"
    OR NEW."economicKey" IS DISTINCT FROM 'accrual:' || item."id"
    OR NEW."eligibleNetPence" IS DISTINCT FROM item."eligibleNetPence" OR NEW."amountPence" IS DISTINCT FROM item."commissionPence"::bigint
    OR NEW."commissionRule" IS DISTINCT FROM item."pricingSnapshot"->'commissionRule'
    OR NEW."eligibility" IS DISTINCT FROM (CASE WHEN item."authorId" = header."userId" THEN 'SELF_PURCHASE' ELSE 'ELIGIBLE' END)
    OR (item."authorId" = header."userId" AND (NEW."amountPence" <> 0 OR NEW."eligibleNetPence" <> 0)) THEN
    RAISE EXCEPTION 'Commission accrual must match original author, sold terms, and self-purchase exclusion';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CommissionEntry_sold_terms" BEFORE INSERT ON "CommissionEntry"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_commission"();

CREATE FUNCTION "require_marketplace_settlement_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; settlement "MarketplaceSettlement"; physical BIGINT; digital BIGINT; total BIGINT;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."id";
  IF NOT FOUND OR header."origin" <> 'MARKETPLACE' THEN RETURN NULL; END IF;
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = header."id";
  IF settlement."id" IS NULL AND header."status" NOT IN ('PAID', 'IN_PRODUCTION', 'SHIPPED', 'DELIVERED') THEN RETURN NULL; END IF;
  SELECT count(*), count(*) FILTER (WHERE "format" = 'PHYSICAL'), count(*) FILTER (WHERE "format" = 'DIGITAL')
    INTO total, physical, digital FROM "OrderItem" WHERE "orderId" = header."id";
  IF settlement."id" IS NULL OR header."paidAt" IS NULL OR header."status" = 'PENDING_PAYMENT'
    OR (SELECT count(*) FROM "DownloadEntitlement" WHERE "settlementId" = settlement."id") <> digital
    OR (SELECT count(*) FROM "FulfillmentJob" WHERE "settlementId" = settlement."id") <> (CASE WHEN physical > 0 THEN 1 ELSE 0 END)
    OR (SELECT count(*) FROM "FulfillmentItem" f JOIN "FulfillmentJob" j ON j."id" = f."jobId" WHERE j."settlementId" = settlement."id") <> physical
    OR (SELECT count(*) FROM "CommissionEntry" WHERE "settlementId" = settlement."id" AND "kind" = 'ACCRUAL') <> total THEN
    RAISE EXCEPTION 'Marketplace payment requires complete atomic settlement records';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "Order_marketplace_settlement_complete" AFTER INSERT OR UPDATE ON "Order"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_settlement_complete"();

CREATE FUNCTION "protect_marketplace_paid_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."origin" = 'MARKETPLACE' AND EXISTS (SELECT 1 FROM "MarketplaceSettlement" WHERE "orderId" = OLD."id")
    AND ROW(NEW."paidAt", NEW."manualSettlement") IS DISTINCT FROM ROW(OLD."paidAt", OLD."manualSettlement") THEN
    RAISE EXCEPTION 'Marketplace paid timestamp and settlement evidence are immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_marketplace_paid_evidence" BEFORE UPDATE ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "protect_marketplace_paid_evidence"();

COMMIT;
