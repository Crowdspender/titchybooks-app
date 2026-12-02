BEGIN;

-- The sealed accepted-header guard compared the retained quote, country and
-- snapshots but not the buyer, so an update could reassign a sealed marketplace
-- order from one buyer to another. Compare "userId" too.
CREATE OR REPLACE FUNCTION "guard_marketplace_order_header"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  quote "CheckoutQuote";
  product JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."origin" = 'MARKETPLACE' THEN RAISE EXCEPTION 'Marketplace orders are retained'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."userId", NEW."checkoutQuoteId", NEW."billingCountry", NEW."shippingSnapshot", NEW."licenseSnapshot") IS DISTINCT FROM
       ROW(OLD."userId", OLD."checkoutQuoteId", OLD."billingCountry", OLD."shippingSnapshot", OLD."licenseSnapshot")
      OR (OLD."itemsSealedAt" IS NOT NULL AND NEW."itemsSealedAt" IS DISTINCT FROM OLD."itemsSealedAt") THEN
      RAISE EXCEPTION 'Marketplace accepted header is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."origin" <> 'MARKETPLACE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM pg_advisory_xact_lock(741001, 1);
  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = NEW."checkoutQuoteId" FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Marketplace acceptance must match a current buyer quote'; END IF;
  PERFORM "marketplace_require_scoped_quote_basis"(quote."profileVersionId", quote."input", quote."snapshot", quote."evaluatedAt");
  IF quote."buyerId" <> NEW."userId" OR quote."chargePence" IS DISTINCT FROM NEW."expectedMinorAmount"
    OR quote."snapshot" IS DISTINCT FROM NEW."quoteSnapshot" OR NEW."itemsSealedAt" IS NOT NULL
    OR NEW."quoteAcceptedAt" IS NULL OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' < quote."evaluatedAt"
    OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' >= quote."expiresAt" OR clock_timestamp() >= quote."expiresAt"
    OR quote."controlRevision" <> COALESCE((SELECT "revision" FROM "MarketplaceControl" WHERE "id" = 'marketplace'), 0)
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

COMMIT;
