BEGIN;

-- Membership can grow while order locks are acquired. Never acquire an added
-- order after an author lock; abort so the enlarged set is locked on retry.
CREATE FUNCTION "marketplace_author_finance_lock"(author_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE order_ids TEXT[];
BEGIN
  SELECT ARRAY(SELECT DISTINCT i."orderId" FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId" WHERE i."authorId" = author_id) INTO order_ids;
  PERFORM "marketplace_finance_lock"(order_ids, ARRAY[author_id]);
  IF EXISTS (SELECT 1 FROM "CommissionRelease" r JOIN "OrderItem" i ON i."id" = r."orderItemId"
    WHERE i."authorId" = author_id AND NOT (i."orderId" = ANY(order_ids))) THEN
    RAISE EXCEPTION 'Author release membership changed; retry with stable order locks';
  END IF;
END;
$$;
CREATE OR REPLACE FUNCTION "guard_marketplace_payout"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "marketplace_author_finance_lock"(NEW."authorId");
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  IF NEW."amountPence" > "marketplace_payable"(NEW."authorId") THEN RAISE EXCEPTION 'Payout exceeds clean net available commission balance'; END IF;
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
    OR EXISTS (SELECT 1 FROM "Order" WHERE "id" = item."orderId" AND ("paymentHold" OR "paymentState" NOT IN ('PAID','MANUAL_PAID')))
    OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = item."versionId" AND "suspended")
    OR EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = item."orderId" AND NOT EXISTS (SELECT 1 FROM "RefundResolution" x WHERE x."refundId" = q."id")) THEN
    RAISE EXCEPTION 'Payout allocation must reserve an unheld original-author available release';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION "guard_marketplace_finance_operator"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE payout "AuthorPayout";
BEGIN
  IF TG_TABLE_NAME <> 'CommissionPolicy' THEN
    SELECT * INTO payout FROM "AuthorPayout" WHERE "id" = NEW."payoutId";
    PERFORM "marketplace_author_finance_lock"(payout."authorId");
  END IF;
  PERFORM "marketplace_finance_admin"(NEW."operatorId");
  RETURN NEW;
END;
$$;

COMMIT;
