BEGIN;

-- Stage sealed basket records without opening commerce: the existing
-- Order_marketplace_not_yet_enabled barrier deliberately remains installed.
CREATE TYPE "OrderItemFormat" AS ENUM ('PHYSICAL', 'DIGITAL');
ALTER TABLE "Order"
  ALTER COLUMN "submissionId" DROP NOT NULL,
  ALTER COLUMN "quantity" DROP NOT NULL,
  ALTER COLUMN "zone" DROP NOT NULL,
  ALTER COLUMN "weightGrams" DROP NOT NULL,
  ALTER COLUMN "shippingBand" DROP NOT NULL,
  ALTER COLUMN "vaultFeeHuf" DROP NOT NULL,
  ALTER COLUMN "unitPriceHuf" DROP NOT NULL,
  ALTER COLUMN "printCostHuf" DROP NOT NULL,
  ALTER COLUMN "handlingCostHuf" DROP NOT NULL,
  ALTER COLUMN "shippingCostHuf" DROP NOT NULL,
  ALTER COLUMN "discountHuf" DROP NOT NULL,
  ALTER COLUMN "totalHuf" DROP NOT NULL,
  ALTER COLUMN "pricingConfigVersion" DROP NOT NULL,
  ALTER COLUMN "recipientName" DROP NOT NULL,
  ALTER COLUMN "line1" DROP NOT NULL,
  ALTER COLUMN "city" DROP NOT NULL,
  ALTER COLUMN "postalCode" DROP NOT NULL,
  ALTER COLUMN "countryCode" DROP NOT NULL,
  ADD COLUMN "checkoutQuoteId" TEXT REFERENCES "CheckoutQuote"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  ADD COLUMN "itemsSealedAt" TIMESTAMPTZ(3),
  ADD COLUMN "billingCountry" TEXT,
  ADD COLUMN "shippingSnapshot" JSONB,
  ADD COLUMN "licenseSnapshot" JSONB;
CREATE UNIQUE INDEX "Order_checkoutQuoteId_key" ON "Order"("checkoutQuoteId");

-- Preserve the exact legacy contract, including unknown pre-acceptance facts.
ALTER TABLE "Order" DROP CONSTRAINT "Order_accepted_quote_complete";
ALTER TABLE "Order" ADD CONSTRAINT "Order_accepted_quote_complete" CHECK (
  ("origin" = 'LEGACY_PRINT' AND (
    ("requestKey" IS NULL AND "requestDigest" IS NULL AND "fxRate" IS NULL AND "quoteAcceptedAt" IS NULL) OR
    ("requestKey" IS NOT NULL AND "requestDigest" IS NOT NULL AND "quoteSnapshot" IS NOT NULL
      AND "expectedMinorAmount" IS NOT NULL AND "fxRate" IS NOT NULL AND "quoteAcceptedAt" IS NOT NULL))) OR
  ("origin" = 'MARKETPLACE' AND "checkoutQuoteId" IS NOT NULL AND "requestKey" IS NOT NULL
    AND length("requestKey") BETWEEN 16 AND 128 AND "requestDigest" IS NOT NULL AND "requestDigest" ~ '^[a-f0-9]{64}$'
    AND "quoteSnapshot" IS NOT NULL AND "expectedMinorAmount" IS NOT NULL AND "quoteAcceptedAt" IS NOT NULL
    AND "fxRate" IS NULL AND "currency" = 'GBP')
);
ALTER TABLE "Order" ADD CONSTRAINT "Order_origin_columns" CHECK (
  ("origin" = 'LEGACY_PRINT' AND "submissionId" IS NOT NULL AND "quantity" IS NOT NULL AND "zone" IS NOT NULL
    AND "weightGrams" IS NOT NULL AND "shippingBand" IS NOT NULL AND "vaultFeeHuf" IS NOT NULL
    AND "unitPriceHuf" IS NOT NULL AND "printCostHuf" IS NOT NULL AND "handlingCostHuf" IS NOT NULL
    AND "shippingCostHuf" IS NOT NULL AND "discountHuf" IS NOT NULL AND "totalHuf" IS NOT NULL
    AND "pricingConfigVersion" IS NOT NULL AND "recipientName" IS NOT NULL AND "line1" IS NOT NULL
    AND "city" IS NOT NULL AND "postalCode" IS NOT NULL AND "countryCode" IS NOT NULL
    AND "checkoutQuoteId" IS NULL AND "itemsSealedAt" IS NULL AND "billingCountry" IS NULL
    AND "shippingSnapshot" IS NULL AND "licenseSnapshot" IS NULL) OR
  ("origin" = 'MARKETPLACE' AND "submissionId" IS NULL AND "quantity" IS NULL AND "zone" IS NULL
    AND "weightGrams" IS NULL AND "shippingBand" IS NULL AND "vaultFeeHuf" IS NULL AND NOT "vaultAddOn"
    AND "unitPriceHuf" IS NULL AND "printCostHuf" IS NULL AND "handlingCostHuf" IS NULL
    AND "shippingCostHuf" IS NULL AND "discountHuf" IS NULL AND "totalHuf" IS NULL AND "pricingConfigVersion" IS NULL
    AND "recipientName" IS NULL AND "line1" IS NULL AND "line2" IS NULL AND "city" IS NULL
    AND "postalCode" IS NULL AND "countryCode" IS NULL AND "phone" IS NULL
    AND "billingCountry" IS NOT NULL AND "billingCountry" = 'GB'
    AND "licenseSnapshot" IS NOT NULL AND jsonb_typeof("licenseSnapshot") = 'object')
);

CREATE TABLE "OrderItem" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "orderId" TEXT NOT NULL REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "listingId" TEXT NOT NULL REFERENCES "MarketplaceListing"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "printArtifactId" TEXT NOT NULL REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "readingArtifactId" TEXT REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "format" "OrderItemFormat" NOT NULL,
  "quantity" INTEGER NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'GBP',
  "grossPence" INTEGER NOT NULL,
  "netPence" INTEGER NOT NULL,
  "taxPence" INTEGER NOT NULL,
  "eligibleNetPence" INTEGER NOT NULL,
  "commissionPence" INTEGER NOT NULL,
  "pricingSnapshot" JSONB NOT NULL,
  "productSnapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "OrderItem_amounts" CHECK ("currency" = 'GBP' AND "grossPence" BETWEEN 0 AND 99999999
    AND "netPence" BETWEEN 0 AND 99999999 AND "taxPence" BETWEEN 0 AND 99999999
    AND "eligibleNetPence" BETWEEN 0 AND "netPence" AND "commissionPence" BETWEEN 0 AND 99999999
    AND "grossPence"::bigint = "netPence"::bigint + "taxPence"::bigint),
  CONSTRAINT "OrderItem_quantity" CHECK ("quantity" BETWEEN 1 AND 10000 AND ("format" <> 'DIGITAL' OR "quantity" = 1)),
  CONSTRAINT "OrderItem_snapshots" CHECK (jsonb_typeof("pricingSnapshot") = 'object' AND jsonb_typeof("productSnapshot") = 'object')
);
CREATE UNIQUE INDEX "OrderItem_orderId_versionId_format_key" ON "OrderItem"("orderId", "versionId", "format");
CREATE INDEX "OrderItem_versionId_idx" ON "OrderItem"("versionId");
CREATE INDEX "OrderItem_listingId_idx" ON "OrderItem"("listingId");
CREATE INDEX "OrderItem_authorId_createdAt_idx" ON "OrderItem"("authorId", "createdAt");
CREATE INDEX "OrderItem_printArtifactId_idx" ON "OrderItem"("printArtifactId");
CREATE INDEX "OrderItem_readingArtifactId_idx" ON "OrderItem"("readingArtifactId");
CREATE TRIGGER "OrderItem_append_only" BEFORE UPDATE OR DELETE ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "guard_marketplace_order_header"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  quote "CheckoutQuote";
  product JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."origin" = 'MARKETPLACE' THEN RAISE EXCEPTION 'Marketplace orders are retained'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."checkoutQuoteId", NEW."billingCountry", NEW."shippingSnapshot", NEW."licenseSnapshot") IS DISTINCT FROM
       ROW(OLD."checkoutQuoteId", OLD."billingCountry", OLD."shippingSnapshot", OLD."licenseSnapshot")
      OR (OLD."itemsSealedAt" IS NOT NULL AND NEW."itemsSealedAt" IS DISTINCT FROM OLD."itemsSealedAt") THEN
      RAISE EXCEPTION 'Marketplace accepted header is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."origin" <> 'MARKETPLACE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM pg_advisory_xact_lock(741001, 1);
  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = NEW."checkoutQuoteId" FOR UPDATE;
  IF NOT FOUND OR quote."buyerId" <> NEW."userId" OR quote."chargePence" IS DISTINCT FROM NEW."expectedMinorAmount"
    OR quote."snapshot" IS DISTINCT FROM NEW."quoteSnapshot" OR NEW."itemsSealedAt" IS NOT NULL
    OR NEW."quoteAcceptedAt" IS NULL OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' < quote."evaluatedAt"
    OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' >= quote."expiresAt" OR clock_timestamp() >= quote."expiresAt"
    OR quote."controlRevision" <> COALESCE((SELECT "revision" FROM "MarketplaceControl" WHERE "id" = 'marketplace'), 0)
    OR NOT EXISTS (SELECT 1 FROM "PricingProfile" WHERE "activeVersionId" = quote."profileVersionId")
    OR NEW."billingCountry" IS DISTINCT FROM quote."input"->>'billingCountry'
    OR quote."snapshot"->'license' IS NULL OR NEW."licenseSnapshot" IS DISTINCT FROM quote."snapshot"->'license'
    OR NEW."shippingSnapshot" IS DISTINCT FROM NULLIF(quote."input"->'shippingAddress', 'null'::jsonb) THEN
    RAISE EXCEPTION 'Marketplace acceptance must match a current buyer quote';
  END IF;
  FOR product IN SELECT value FROM jsonb_array_elements(quote."snapshot"->'products') LOOP
    IF NOT EXISTS (SELECT 1 FROM "MarketplaceListing" l JOIN "Category" c ON c."id" = l."categoryId"
      JOIN "ListingReview" r ON r."id" = product->>'reviewId'
      WHERE l."id" = product->>'listingId' AND l."versionId" = product->>'versionId'
        AND l."revision" = (product->>'listingRevision')::integer AND l."status" = 'ACTIVE' AND c."enabled"
        AND r."metadataSnapshot" = "listing_metadata"(l)
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(quote."snapshot"#>'{calculation,lines}') line
          WHERE line->>'versionId' = l."versionId" AND NOT CASE WHEN line->>'format' = 'PHYSICAL' THEN l."physicalEnabled" ELSE l."digitalEnabled" END)
        AND NOT EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = l."versionId" AND s."suspended")) THEN
      RAISE EXCEPTION 'Marketplace acceptance publication changed';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_marketplace_header" BEFORE INSERT OR UPDATE OR DELETE ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_order_header"();

CREATE FUNCTION "guard_marketplace_order_item"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  header "Order";
  quote "CheckoutQuote";
  line JSONB;
  product JSONB;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."orderId" FOR UPDATE;
  IF NOT FOUND OR header."origin" <> 'MARKETPLACE' OR header."itemsSealedAt" IS NOT NULL THEN
    RAISE EXCEPTION 'Items require an unsealed marketplace order';
  END IF;
  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = header."checkoutQuoteId";
  SELECT value INTO line FROM jsonb_array_elements(quote."snapshot"#>'{calculation,lines}')
    WHERE value->>'versionId' = NEW."versionId" AND value->>'format' = NEW."format"::text;
  SELECT value INTO product FROM jsonb_array_elements(quote."snapshot"->'products') WHERE value->>'versionId' = NEW."versionId";
  IF line IS NULL OR product IS NULL OR NEW."pricingSnapshot" IS DISTINCT FROM line OR NEW."productSnapshot" IS DISTINCT FROM product
    OR NEW."listingId" IS DISTINCT FROM product->>'listingId' OR NEW."authorId" IS DISTINCT FROM product->>'authorId'
    OR NEW."quantity" IS DISTINCT FROM (line->>'quantity')::integer
    OR NEW."grossPence" IS DISTINCT FROM (line->>'grossPence')::integer OR NEW."netPence" IS DISTINCT FROM (line->>'netPence')::integer
    OR NEW."taxPence" IS DISTINCT FROM (line->>'taxPence')::integer OR NEW."eligibleNetPence" IS DISTINCT FROM (line->>'eligibleNetPence')::integer
    OR NEW."commissionPence" IS DISTINCT FROM (line->>'commissionPence')::integer
    OR NEW."printArtifactId" IS DISTINCT FROM (SELECT a->>'id' FROM jsonb_array_elements(product->'artifacts') a WHERE a->>'kind' = 'PRINT')
    OR NEW."readingArtifactId" IS DISTINCT FROM (CASE WHEN NEW."format" = 'DIGITAL' THEN
      (SELECT a->>'id' FROM jsonb_array_elements(product->'artifacts') a WHERE a->>'kind' = 'READING') ELSE NULL END) THEN
    RAISE EXCEPTION 'Order item must exactly match its accepted quote';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "OrderItem_quote_match" BEFORE INSERT ON "OrderItem"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_order_item"();

CREATE FUNCTION "require_marketplace_order_seal"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  header "Order";
  quote "CheckoutQuote";
  item_count BIGINT;
  item_total BIGINT;
  item_tax BIGINT;
BEGIN
  SELECT * INTO header FROM "Order" WHERE "id" = NEW."id";
  IF NOT FOUND OR header."origin" <> 'MARKETPLACE' THEN RETURN NULL; END IF;
  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = header."checkoutQuoteId";
  SELECT count(*), COALESCE(sum("grossPence"), 0), COALESCE(sum("taxPence"), 0)
    INTO item_count, item_total, item_tax FROM "OrderItem" WHERE "orderId" = header."id";
  IF header."itemsSealedAt" IS NULL OR header."itemsSealedAt" < header."quoteAcceptedAt" AT TIME ZONE 'UTC'
    OR item_count <> jsonb_array_length(quote."snapshot"#>'{calculation,lines}')
    OR item_total + (quote."snapshot"#>>'{calculation,shipping,grossPence}')::bigint <> header."expectedMinorAmount"
    OR item_tax + (quote."snapshot"#>>'{calculation,shipping,taxPence}')::bigint <> (quote."snapshot"#>>'{calculation,taxPence}')::bigint THEN
    RAISE EXCEPTION 'Marketplace order requires a complete sealed item total';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "Order_marketplace_seal" AFTER INSERT OR UPDATE ON "Order"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_order_seal"();

COMMIT;
