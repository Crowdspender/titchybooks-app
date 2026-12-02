BEGIN;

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
  RETURN NEW;
END;
$$;

COMMIT;
