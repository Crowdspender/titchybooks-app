BEGIN;

-- Retained original delivery proof; historical digital releases remain unchanged.
ALTER TABLE "CommissionRelease" ADD COLUMN "physicalDeliveryEventId" TEXT;
ALTER TABLE "CommissionRelease" ADD CONSTRAINT "CommissionRelease_physicalDeliveryEventId_fkey"
  FOREIGN KEY ("physicalDeliveryEventId") REFERENCES "ProductionExecutionEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "CommissionRelease_physicalDeliveryEventId_idx" ON "CommissionRelease"("physicalDeliveryEventId");

-- Finance-affecting production/replacement writers take order/content/author locks before item locks.
CREATE OR REPLACE FUNCTION "marketplace_production_lock"(item_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Production reservations require READ COMMITTED';
  END IF;
  SELECT j."orderId" INTO order_id FROM "FulfillmentItem" f JOIN "FulfillmentJob" j ON j."id" = f."jobId" WHERE f."id" = item_id;
  IF order_id IS NULL THEN RAISE EXCEPTION 'Production reservation item not found'; END IF;
  PERFORM "marketplace_finance_lock"(ARRAY[order_id], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = order_id));
  PERFORM "id" FROM "FulfillmentItem" WHERE "id" = item_id FOR UPDATE;
END;
$$;

-- Policy is supplied explicitly. NULL policy never infers or activates a hold duration.
-- Only complete delivered runs reset the anchor; explicit unstarted closures do not.
CREATE FUNCTION "marketplace_physical_release_status"(order_item_id TEXT, policy_id TEXT)
RETURNS TABLE ("originalDeliveryEventId" TEXT, "completedAt" TIMESTAMPTZ, "holdUntil" TIMESTAMPTZ,
  "unresolvedReprints" BIGINT, "remainingQuantity" INTEGER, "remainingCommissionPence" BIGINT, eligible BOOLEAN)
LANGUAGE sql STABLE AS $$
  WITH proof AS (
    SELECT i.*, f."id" AS fulfillment_id, p."physicalHoldDays", o."userId" AS buyer_id,
      "marketplace_original_delivery_event"(f."id") AS event_id,
      "marketplace_production_remaining"(f."id") AS remaining,
      i."commissionPence"::bigint + COALESCE((SELECT sum(e."amountPence") FROM "CommissionEntry" e
        WHERE e."orderItemId" = i."id" AND e."kind" = 'REVERSAL'),0)::bigint AS net,
      (SELECT count(*) FROM "ReprintAuthorization" a WHERE a."itemId" = f."id" AND NOT "marketplace_reprint_resolved"(a."id")) AS open_cases,
      (SELECT max("marketplace_reprint_completed_at"(a."id")) FROM "ReprintAuthorization" a WHERE a."itemId" = f."id") AS replacement_completion
    FROM "OrderItem" i JOIN "Order" o ON o."id" = i."orderId"
      LEFT JOIN "FulfillmentItem" f ON f."orderItemId" = i."id"
      LEFT JOIN "CommissionPolicy" p ON p."id" = policy_id WHERE i."id" = order_item_id AND i."format" = 'PHYSICAL'
  ), anchored AS (
    SELECT proof.*, CASE WHEN e."id" IS NOT NULL THEN GREATEST(e."createdAt", replacement_completion) END AS anchor
    FROM proof LEFT JOIN "ProductionExecutionEvent" e ON e."id" = proof.event_id
  ) SELECT event_id, anchor, anchor + "physicalHoldDays" * INTERVAL '1 day', open_cases, remaining, net,
      COALESCE(event_id IS NOT NULL AND anchor IS NOT NULL AND "physicalHoldDays" IS NOT NULL
        AND anchor + "physicalHoldDays" * INTERVAL '1 day' <= clock_timestamp()
        AND open_cases = 0 AND remaining > 0 AND net > 0 AND buyer_id <> "authorId"
        AND "marketplace_production_transfer_eligible"(fulfillment_id), false)
    FROM anchored;
$$;

-- One shared eligibility predicate for payable balances, selection and direct allocation.
-- Physical eligibility always uses the release's immutable original policy/proof.
CREATE FUNCTION "marketplace_release_payable_eligible"(release_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId"
    WHERE r."id" = release_id AND "marketplace_finance_payment_clean"(i."orderId")
      AND NOT EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = i."versionId" AND s."suspended")
      AND NOT EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = i."orderId"
        AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id"))
      AND NOT EXISTS (SELECT 1 FROM "PaymentEvent" e WHERE e."orderId" = i."orderId" AND e."source" = 'SIGNED_WEBHOOK' AND e."status" <> 'PROCESSED')
      AND (i."format" = 'DIGITAL' AND r."physicalDeliveryEventId" IS NULL OR i."format" = 'PHYSICAL'
        AND EXISTS (SELECT 1 FROM "marketplace_physical_release_status"(i."id",r."policyId") s
          WHERE s.eligible AND s."originalDeliveryEventId" = r."physicalDeliveryEventId")));
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_commission_release"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "OrderItem"; header "Order"; policy "CommissionPolicy"; reversed BIGINT; physical RECORD;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'Commission release requires READ COMMITTED'; END IF;
  SELECT * INTO item FROM "OrderItem" WHERE "id" = NEW."orderItemId";
  PERFORM "marketplace_finance_lock"(ARRAY[item."orderId"], ARRAY(SELECT DISTINCT "authorId" FROM "OrderItem" WHERE "orderId" = item."orderId"));
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  SELECT * INTO header FROM "Order" WHERE "id" = item."orderId";
  SELECT * INTO policy FROM "CommissionPolicy" WHERE "id" = NEW."policyId";
  SELECT -COALESCE(sum("amountPence"),0) INTO reversed FROM "CommissionEntry" WHERE "orderItemId" = item."id" AND "kind" = 'REVERSAL';
  IF item."id" IS NULL OR policy."id" IS NULL OR header."userId" = item."authorId"
    OR NOT COALESCE("marketplace_finance_payment_clean"(item."orderId"),false)
    OR NEW."reversedPence" IS DISTINCT FROM reversed OR NEW."amountPence" IS DISTINCT FROM item."commissionPence"::bigint - reversed
    OR NEW."amountPence" <= 0
    OR EXISTS (SELECT 1 FROM "Refund" r WHERE r."orderId" = header."id" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = r."id"))
    OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = item."versionId" AND "suspended") THEN
    RAISE EXCEPTION 'Commission release requires clean original net commission and selected policy';
  END IF;
  IF item."format" = 'PHYSICAL' THEN
    PERFORM "marketplace_production_lock"((SELECT "id" FROM "FulfillmentItem" WHERE "orderItemId" = item."id"));
    SELECT * INTO physical FROM "marketplace_physical_release_status"(item."id",policy."id");
    IF NOT COALESCE(physical.eligible,false) OR NEW."physicalDeliveryEventId" IS NULL
      OR NEW."physicalDeliveryEventId" IS DISTINCT FROM physical."originalDeliveryEventId" THEN
      RAISE EXCEPTION 'Physical commission requires complete original delivery, resolved replacements and explicit elapsed hold';
    END IF;
  ELSIF item."format" = 'DIGITAL' THEN
    IF NEW."physicalDeliveryEventId" IS NOT NULL OR header."paidAt" + policy."digitalHoldDays" * INTERVAL '1 day' > clock_timestamp()
      OR NOT EXISTS (SELECT 1 FROM "DownloadEntitlement" WHERE "orderItemId" = item."id")
      OR EXISTS (SELECT 1 FROM "RefundAllocation" a JOIN "RefundResolution" x ON x."refundId" = a."refundId" AND x."status" = 'SUCCEEDED'
        WHERE a."orderItemId" = item."id" AND a."canceledQuantity" > 0) THEN
      RAISE EXCEPTION 'Digital commission requires active entitlement and explicit elapsed hold without physical proof';
    END IF;
  ELSE RAISE EXCEPTION 'Unknown commission format'; END IF;
  NEW."createdAt" := clock_timestamp(); RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "marketplace_payable"(author_id TEXT) RETURNS BIGINT LANGUAGE sql STABLE AS $$
  WITH balances AS (
    SELECT r."id", r."amountPence" + r."reversedPence" +
      COALESCE((SELECT sum(e."amountPence") FROM "CommissionEntry" e WHERE e."orderItemId" = r."orderItemId" AND e."kind" = 'REVERSAL'),0) -
      COALESCE((SELECT sum(a."amountPence") FROM "PayoutAllocation" a LEFT JOIN "PayoutResolution" x ON x."payoutId" = a."payoutId"
        WHERE a."releaseId" = r."id" AND (x."id" IS NULL OR x."status" = 'PAID')),0) AS balance
    FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE i."authorId" = author_id
  ) SELECT COALESCE(sum(CASE WHEN b.balance < 0 THEN b.balance
    WHEN NOT "marketplace_release_payable_eligible"(b."id") THEN 0 ELSE b.balance END),0)::bigint FROM balances b;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_payout_allocation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payout "AuthorPayout"; release "CommissionRelease"; item "OrderItem"; available BIGINT;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'Payout allocation requires READ COMMITTED'; END IF;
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
    OR NOT "marketplace_release_payable_eligible"(release."id") THEN
    RAISE EXCEPTION 'Payout allocation must reserve an unheld original-author available release';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION "guard_marketplace_payout"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN RAISE EXCEPTION 'Payout reservation requires READ COMMITTED'; END IF;
  PERFORM "marketplace_author_finance_lock"(NEW."authorId");
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  IF NEW."amountPence" > "marketplace_payable"(NEW."authorId") THEN RAISE EXCEPTION 'Payout exceeds clean net available commission balance'; END IF;
  RETURN NEW;
END;
$$;

COMMIT;
