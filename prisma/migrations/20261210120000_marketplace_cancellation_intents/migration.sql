BEGIN;

-- Additive, fail-closed cancellation boundary. No provider calls, sales enablement,
-- repricing, paid-status cancellation, or changes to fulfilled obligations.
CREATE TABLE "MarketplaceCancellation" (
  "id" TEXT PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestKey" TEXT NOT NULL CHECK (length("requestKey") BETWEEN 16 AND 128),
  "payloadDigest" TEXT NOT NULL CHECK ("payloadDigest" ~ '^[a-f0-9]{64}$'),
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 10 AND 1000),
  "kind" TEXT NOT NULL CHECK ("kind" IN ('UNPAID_CLOSED','PAID_REFUND_REQUESTED')),
  "priorStatus" "OrderStatus" NOT NULL,
  "refundId" TEXT REFERENCES "Refund"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceCancellation_shape" CHECK (
    ("kind" = 'UNPAID_CLOSED' AND "refundId" IS NULL AND "priorStatus" = 'PENDING_PAYMENT') OR
    ("kind" = 'PAID_REFUND_REQUESTED' AND "refundId" IS NOT NULL AND "priorStatus" IN ('PAID','IN_PRODUCTION','SHIPPED','DELIVERED')))
);
CREATE UNIQUE INDEX "MarketplaceCancellation_orderId_requestKey_key" ON "MarketplaceCancellation"("orderId","requestKey");
CREATE UNIQUE INDEX "MarketplaceCancellation_refundId_key" ON "MarketplaceCancellation"("refundId");
CREATE UNIQUE INDEX "MarketplaceCancellation_unpaid_order_key" ON "MarketplaceCancellation"("orderId") WHERE "kind" = 'UNPAID_CLOSED';
CREATE INDEX "MarketplaceCancellation_operatorId_idx" ON "MarketplaceCancellation"("operatorId");
CREATE INDEX "MarketplaceCancellation_orderId_createdAt_id_idx" ON "MarketplaceCancellation"("orderId","createdAt","id");
CREATE TRIGGER "MarketplaceCancellation_append_only" BEFORE UPDATE OR DELETE ON "MarketplaceCancellation"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

-- Caller must hold the order lock before evaluating this predicate. A failed or
-- expired status alone does not prove that a provider request never started.
CREATE FUNCTION "marketplace_unpaid_cancellation_safe"(order_id TEXT) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "Order" o WHERE o."id" = order_id AND o."origin" = 'MARKETPLACE'
    AND o."itemsSealedAt" IS NOT NULL AND o."status" = 'PENDING_PAYMENT' AND o."paidAt" IS NULL
    AND o."manualSettlement" IS NULL AND o."stripeSessionId" IS NULL AND NOT o."paymentHold"
    AND o."paymentState" IN ('UNPAID','FAILED')
    AND NOT EXISTS (SELECT 1 FROM "MarketplaceSettlement" WHERE "orderId" = order_id)
    AND NOT EXISTS (SELECT 1 FROM "PaymentEvent" WHERE "orderId" = order_id)
    AND NOT EXISTS (SELECT 1 FROM "PaymentAttempt" a WHERE a."orderId" = order_id AND
      (a."status" <> 'PREPARED' OR a."requestStartedAt" IS NOT NULL OR a."providerAccountId" IS NOT NULL
       OR a."sessionId" IS NOT NULL OR a."paymentIntentId" IS NOT NULL OR a."providerSnapshot" IS NOT NULL)))
$$;

CREATE FUNCTION "guard_marketplace_cancellation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE header "Order"; request "Refund";
BEGIN
  PERFORM "marketplace_finance_lock"(ARRAY[NEW."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = NEW."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId";
  IF header."origin" IS DISTINCT FROM 'MARKETPLACE' OR NEW."priorStatus" IS DISTINCT FROM header."status" THEN
    RAISE EXCEPTION 'Cancellation requires unchanged marketplace order history';
  END IF;
  IF NEW."kind" = 'UNPAID_CLOSED' THEN
    IF NOT COALESCE("marketplace_unpaid_cancellation_safe"(NEW."orderId"),false) THEN
      RAISE EXCEPTION 'Unpaid cancellation requires provider issuance that never started; reconcile started or ambiguous attempts separately';
    END IF;
  ELSE
    SELECT * INTO request FROM "Refund" WHERE "id" = NEW."refundId";
    IF request."orderId" IS DISTINCT FROM NEW."orderId" OR request."operatorId" IS DISTINCT FROM NEW."operatorId"
      OR request."requestKey" IS DISTINCT FROM NEW."requestKey" OR request."reason" IS DISTINCT FROM NEW."reason"
      OR NOT EXISTS (SELECT 1 FROM "MarketplaceSettlement" WHERE "orderId" = NEW."orderId")
      OR NOT COALESCE("marketplace_finance_payment_clean"(NEW."orderId"),false)
      OR request."providerRequest" ? 'externalRefundId'
      OR EXISTS (SELECT 1 FROM "RefundDispatch" WHERE "refundId" = NEW."refundId")
      OR EXISTS (SELECT 1 FROM "RefundResolution" WHERE "refundId" = NEW."refundId")
      OR NOT EXISTS (SELECT 1 FROM "RefundAllocation" WHERE "refundId" = NEW."refundId" AND "canceledQuantity" > 0) THEN
      RAISE EXCEPTION 'Paid cancellation requires its own unresolved itemized cancellation refund reservation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceCancellation_identity" BEFORE INSERT ON "MarketplaceCancellation"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_cancellation"();

CREATE FUNCTION "protect_marketplace_cancelled_order"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD."origin" = 'MARKETPLACE' THEN
    IF EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = OLD."id" AND "kind" = 'UNPAID_CLOSED') THEN
      IF NEW."status" <> 'CANCELLED' OR NEW."paidAt" IS NOT NULL OR NEW."manualSettlement" IS NOT NULL OR NEW."stripeSessionId" IS NOT NULL THEN
        RAISE EXCEPTION 'Closed unpaid marketplace issuance cannot be revived or settled';
      END IF;
    ELSIF NEW."status" = 'CANCELLED' AND NEW."status" IS DISTINCT FROM OLD."status" THEN
      RAISE EXCEPTION 'Marketplace cancellation requires a separate retained intent, not a paid or shipping status edit';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_marketplace_cancellation" BEFORE UPDATE ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "protect_marketplace_cancelled_order"();

-- Serialize with cancellation even for direct writers. Retain all marketplace
-- attempts so deleting a started request cannot manufacture an unpaid closure.
CREATE FUNCTION "protect_marketplace_cancelled_attempt"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT; header "Order";
BEGIN
  IF TG_OP = 'DELETE' THEN order_id := OLD."orderId"; ELSE order_id := NEW."orderId"; END IF;
  SELECT * INTO header FROM "Order" WHERE "id" = order_id FOR UPDATE;
  IF header."origin" = 'MARKETPLACE' THEN
    IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Marketplace payment attempts must be retained'; END IF;
    IF header."status" = 'CANCELLED' OR EXISTS (SELECT 1 FROM "MarketplaceCancellation" WHERE "orderId" = order_id AND "kind" = 'UNPAID_CLOSED') THEN
      RAISE EXCEPTION 'Closed unpaid marketplace issuance cannot create or change a payment attempt';
    END IF;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttempt_marketplace_cancellation" BEFORE INSERT OR UPDATE OR DELETE ON "PaymentAttempt"
  FOR EACH ROW EXECUTE FUNCTION "protect_marketplace_cancelled_attempt"();

-- A durable unpaid intent and the closed order must commit together.
CREATE FUNCTION "require_marketplace_cancellation_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."kind" = 'UNPAID_CLOSED' AND NOT EXISTS (SELECT 1 FROM "Order" WHERE "id" = NEW."orderId" AND "status" = 'CANCELLED') THEN
    RAISE EXCEPTION 'Unpaid cancellation intent and closed issuance must commit atomically';
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "MarketplaceCancellation_complete" AFTER INSERT ON "MarketplaceCancellation"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_cancellation_complete"();

COMMIT;
