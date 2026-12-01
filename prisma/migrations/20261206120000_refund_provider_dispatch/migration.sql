BEGIN;

CREATE TABLE "RefundDispatch" (
  "id" TEXT PRIMARY KEY, "refundId" TEXT NOT NULL REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "idempotencyKey" TEXT NOT NULL, "providerAccountId" TEXT NOT NULL CHECK ("providerAccountId" ~ '^acct_'),
  "livemode" BOOLEAN NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "RefundDispatch_refundId_key" ON "RefundDispatch"("refundId");
CREATE UNIQUE INDEX "RefundDispatch_idempotencyKey_key" ON "RefundDispatch"("idempotencyKey");
CREATE INDEX "RefundDispatch_operatorId_idx" ON "RefundDispatch"("operatorId");
CREATE INDEX "RefundDispatch_createdAt_id_idx" ON "RefundDispatch"("createdAt","id");
CREATE TABLE "RefundReceipt" (
  "id" TEXT PRIMARY KEY, "dispatchId" TEXT NOT NULL REFERENCES "RefundDispatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "providerRefundId" TEXT NOT NULL CHECK ("providerRefundId" ~ '^re_'), "evidence" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "RefundReceipt_dispatchId_key" ON "RefundReceipt"("dispatchId");
CREATE UNIQUE INDEX "RefundReceipt_providerRefundId_key" ON "RefundReceipt"("providerRefundId");
CREATE INDEX "RefundReceipt_operatorId_idx" ON "RefundReceipt"("operatorId");
CREATE TABLE "RefundDispatchObservation" (
  "id" TEXT PRIMARY KEY, "dispatchId" TEXT NOT NULL REFERENCES "RefundDispatch"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL CHECK ("outcome" IN ('PROVIDER_OUTCOME_UNKNOWN','PROVIDER_IDENTITY_REVIEW','RECOVERY_WINDOW_EXPIRED')),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "RefundDispatchObservation_dispatchId_createdAt_idx" ON "RefundDispatchObservation"("dispatchId","createdAt");
CREATE INDEX "RefundDispatchObservation_operatorId_idx" ON "RefundDispatchObservation"("operatorId");

CREATE FUNCTION "guard_marketplace_refund_dispatch"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "Refund"; settlement "MarketplaceSettlement"; dispatch "RefundDispatch";
BEGIN
  IF TG_TABLE_NAME = 'RefundDispatch' THEN
    SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
  ELSE
    SELECT * INTO dispatch FROM "RefundDispatch" WHERE "id" = NEW."dispatchId";
    SELECT * INTO request FROM "Refund" WHERE "id" = dispatch."refundId";
  END IF;
  PERFORM "marketplace_finance_lock"(ARRAY[request."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = request."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO settlement FROM "MarketplaceSettlement" WHERE "orderId" = request."orderId";
  IF request."source" IS DISTINCT FROM 'STRIPE' OR settlement."source" IS DISTINCT FROM 'STRIPE' THEN
    RAISE EXCEPTION 'Provider refund dispatch requires original Stripe settlement';
  END IF;
  IF TG_TABLE_NAME = 'RefundDispatch' THEN
    IF NEW."idempotencyKey" IS DISTINCT FROM 'marketplace-refund:' || request."id"
      OR NEW."providerAccountId" IS DISTINCT FROM settlement."evidence"#>>'{proof,accountId}'
      OR to_jsonb(NEW."livemode") IS DISTINCT FROM settlement."evidence"#>'{proof,livemode}'
      OR NEW."createdAt" < clock_timestamp() - INTERVAL '1 minute' OR NEW."createdAt" > clock_timestamp() + INTERVAL '5 seconds'
      OR NOT COALESCE("marketplace_finance_payment_clean"(request."orderId"),false)
      OR EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = request."id") THEN
      RAISE EXCEPTION 'Refund dispatch requires clean original account and unresolved immutable reservation';
    END IF;
  ELSIF TG_TABLE_NAME = 'RefundReceipt' THEN
    IF NEW."evidence"->>'id' IS DISTINCT FROM NEW."providerRefundId"
      OR NEW."evidence"->'amount' IS DISTINCT FROM to_jsonb(request."amountPence")
      OR NEW."evidence"->>'currency' IS DISTINCT FROM 'gbp'
      OR NEW."evidence"->>'payment_intent' IS DISTINCT FROM request."providerRequest"->>'payment_intent'
      OR NEW."evidence"->'metadata' IS DISTINCT FROM request."providerRequest"->'metadata'
      OR EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = request."id" AND x."providerRefundId" IS DISTINCT FROM NEW."providerRefundId") THEN
      RAISE EXCEPTION 'Refund receipt must preserve exact observed provider identity';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DO $$ DECLARE table_name TEXT; BEGIN
  FOREACH table_name IN ARRAY ARRAY['RefundDispatch','RefundReceipt','RefundDispatchObservation'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund_dispatch"()', table_name || '_identity', table_name);
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"()', table_name || '_append_only', table_name);
  END LOOP;
END $$;

-- A known issued identity cannot be resolved as another dashboard refund.
CREATE FUNCTION "guard_marketplace_refund_receipt_resolution"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM "RefundReceipt" r JOIN "RefundDispatch" d ON d."id" = r."dispatchId"
    WHERE d."refundId" = NEW."refundId" AND r."providerRefundId" IS DISTINCT FROM NEW."providerRefundId") THEN
    RAISE EXCEPTION 'Refund resolution must match its issued provider identity';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "RefundResolution_receipt_identity" BEFORE INSERT ON "RefundResolution" FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_refund_receipt_resolution"();

COMMIT;
