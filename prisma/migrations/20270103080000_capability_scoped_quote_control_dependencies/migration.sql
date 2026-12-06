BEGIN;

-- Capability-scoped quote invalidation. Acceptance previously sealed every quote
-- against the global "MarketplaceControl"."revision", so an unrelated capability
-- change (for example a production-only toggle) forced a fresh review of an
-- otherwise unchanged digital quote. Replace that blanket seal with the exact
-- control authority a basket depends on: checkout authority always, the checkout
-- release approval always, and production authority only when the basket
-- contains a PHYSICAL line. Catalog and listings flags never gate a sale.
--
-- The retained "controlRevision" column stays issuance provenance and is still
-- validated against the current revision on quote INSERT. It is no longer an
-- acceptance seal. No historical row is rewritten, no gate is activated, and the
-- disabled-marketplace barrier remains installed.
--
-- Quotes issued before the application recorded those dependencies cannot be
-- compared and therefore fail closed at acceptance, exactly as the application
-- now does. Buyers must request a fresh quote; nothing is backfilled.

CREATE FUNCTION "marketplace_applicable_control_dependencies"(input JSONB)
RETURNS JSONB LANGUAGE plpgsql STABLE AS $$
DECLARE
  control "MarketplaceControl";
  requires_production BOOLEAN;
BEGIN
  IF jsonb_typeof(input#>'{basket,lines}') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Quote control dependencies require explicit basket lines';
  END IF;
  SELECT * INTO control FROM "MarketplaceControl" WHERE "id" = 'marketplace';
  requires_production := EXISTS (
    SELECT 1 FROM jsonb_array_elements(input#>'{basket,lines}') line WHERE line->>'format' = 'PHYSICAL');
  RETURN jsonb_build_object(
    'checkoutEnabled', COALESCE(control."checkoutEnabled", false),
    'productionEnabled',
      CASE WHEN requires_production THEN to_jsonb(COALESCE(control."productionEnabled", false)) ELSE 'null'::jsonb END,
    'releaseApprovedAt', to_jsonb(control."releaseApprovedAt"),
    'releaseApprovedById', to_jsonb(control."releaseApprovedById"),
    'releaseReference', to_jsonb(control."releaseReference"));
END;
$$;

-- A recorded dependency object is comparable only after its timestamp is
-- normalized to the representation the current column produces. Anything absent,
-- extra, or malformed normalizes to NULL and therefore fails closed.
CREATE FUNCTION "marketplace_normalized_control_dependencies"(snapshot JSONB)
RETURNS JSONB LANGUAGE plpgsql STABLE AS $$
DECLARE
  recorded JSONB := snapshot->'controlDependencies';
  approved TEXT;
BEGIN
  IF jsonb_typeof(recorded) IS DISTINCT FROM 'object' THEN RETURN NULL; END IF;
  IF (SELECT array_agg(k ORDER BY k COLLATE "C") FROM jsonb_object_keys(recorded) k) IS DISTINCT FROM
     ARRAY['checkoutEnabled', 'productionEnabled', 'releaseApprovedAt', 'releaseApprovedById', 'releaseReference'] THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(recorded->'checkoutEnabled') IS DISTINCT FROM 'boolean'
    OR jsonb_typeof(recorded->'productionEnabled') NOT IN ('boolean', 'null')
    OR jsonb_typeof(recorded->'releaseApprovedById') NOT IN ('string', 'null')
    OR jsonb_typeof(recorded->'releaseReference') NOT IN ('string', 'null') THEN
    RETURN NULL;
  END IF;
  IF jsonb_typeof(recorded->'releaseApprovedAt') = 'null' THEN RETURN recorded; END IF;
  IF jsonb_typeof(recorded->'releaseApprovedAt') IS DISTINCT FROM 'string' THEN RETURN NULL; END IF;
  approved := recorded->>'releaseApprovedAt';
  IF approved !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,6})?(Z|[+-][0-9]{2}:[0-9]{2})$' THEN
    RETURN NULL;
  END IF;
  RETURN jsonb_set(recorded, '{releaseApprovedAt}', to_jsonb(approved::timestamptz));
END;
$$;

-- Recording the applicable authority is only meaningful if it is authentic at the
-- moment it is recorded. Named to fire after "CheckoutQuote_consistency" so every
-- existing structural rejection keeps its own diagnostic.
CREATE FUNCTION "guard_quote_control_dependencies"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF "marketplace_normalized_control_dependencies"(NEW."snapshot")
     IS DISTINCT FROM "marketplace_applicable_control_dependencies"(NEW."input") THEN
    RAISE EXCEPTION 'Quote control dependencies must match the applicable current controls';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutQuote_control_dependencies" BEFORE INSERT ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "guard_quote_control_dependencies"();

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
    OR "marketplace_normalized_control_dependencies"(quote."snapshot")
       IS DISTINCT FROM "marketplace_applicable_control_dependencies"(quote."input")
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
