BEGIN;

-- History-aware acceptance continuity.
--
-- 20261226120000_scoped_pricing_declarations and 20270103050000_scoped_declaration_dual_timepoint
-- installed a strict check that a quote's recorded declaration must still name the
-- composite that today's selection would produce. That equality is correct when a
-- quote is *issued* — it is what makes the recorded basis current — but at
-- *acceptance* it invalidates every quote it touches whenever any composite is
-- replaced, including a digital quote whose own economics never moved.
--
-- This migration adds the acceptance replacement and repoints the order seal at it.
-- The strict checks are not edited in place and no digest comparison is merely
-- removed:
--
--   * Quote insertion keeps marketplace_require_scoped_quote_basis unchanged.
--   * Order sealing now uses marketplace_require_accepted_quote_continuity, which
--     reconstructs historical provenance at the quote's own timepoint, recomputes
--     the current applicable selection after the locks, and then requires the
--     recorded dependency evidence to still match live continuity authority.
--
-- Staleness is therefore decided by monotonic per-key, per-scope generations and
-- semantic content digests (PricingDependencyEvent / PricingDependencyState), not
-- by composite identity, unrelated activation generations or the global revision.
-- Nothing here backfills evidence for a historical quote: marketplace_require_quote_dependency_evidence
-- still fails closed for any quote that predates recorded evidence.

CREATE FUNCTION "marketplace_require_accepted_quote_continuity"(quote "CheckoutQuote")
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  formats TEXT[];
  descriptor JSONB;
  checked_at TIMESTAMPTZ;
  fence_count INTEGER;
  active_count INTEGER;
  standard_count INTEGER;
  automatic_count INTEGER;
  code_count INTEGER;
  eligible_count INTEGER;
BEGIN
  IF quote."snapshot"->'version' IS DISTINCT FROM '2'::jsonb
     OR jsonb_typeof(quote."snapshot"->'license') IS DISTINCT FROM 'object'
     OR jsonb_typeof(quote."snapshot"->'pricingDeclaration') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'A version 2 scoped pricing quote snapshot, license and declaration are required';
  END IF;

  PERFORM pg_advisory_xact_lock(741010, 1);

  -- Historical provenance, reconstructed from the retained immutable review events
  -- at the quote's own timepoint. This is never today's state evaluated with an old
  -- timestamp: every named event must exist, must be an ACTIVATE, must have been
  -- created no later than the quote's evaluatedAt, and must match the recorded
  -- composite, generation, review evidence and component dependency vector.
  formats := "marketplace_validate_scoped_pricing_declaration"(
    quote."profileVersionId", quote."input", quote."snapshot"->'pricingDeclaration', quote."evaluatedAt");

  -- Current applicable selection, recomputed after the locks. The scope must still
  -- be fenced and internally consistent for this basket, and the basket's own code
  -- must still resolve to exactly one eligible winner — but that winner is no longer
  -- required to be the composite the quote recorded.
  PERFORM "format" FROM "PricingScopeFence" WHERE "format" = ANY(formats)
    ORDER BY "format" COLLATE "C" FOR SHARE;
  GET DIAGNOSTICS fence_count = ROW_COUNT;
  IF fence_count <> cardinality(formats) THEN
    RAISE EXCEPTION 'Scoped pricing is no longer configured for this basket';
  END IF;

  PERFORM s."profileId" FROM "PricingScopeState" s WHERE s."format" = ANY(formats)
    ORDER BY s."profileId" COLLATE "C", s."format" COLLATE "C" FOR SHARE OF s;

  -- Clock is sampled after the waits so a schedule boundary cannot be missed.
  checked_at := clock_timestamp();

  FOR descriptor IN SELECT value FROM jsonb_array_elements(quote."snapshot"->'pricingDeclaration'->'selections') LOOP
    SELECT count(*),
           count(*) FILTER (WHERE v."kind" = 'STANDARD'),
           count(*) FILTER (WHERE v."kind" = 'AUTOMATIC' AND v."startsAt" <= checked_at AND checked_at < v."endsAt"),
           count(*) FILTER (WHERE v."kind" = 'CODE' AND v."code" = quote."input"->>'code'
             AND (v."startsAt" IS NULL OR v."startsAt" <= checked_at) AND (v."endsAt" IS NULL OR checked_at < v."endsAt")),
           count(*) FILTER (WHERE (v."startsAt" IS NULL OR v."startsAt" <= checked_at)
             AND (v."endsAt" IS NULL OR checked_at < v."endsAt")
             AND ((quote."input"->>'code' IS NOT NULL AND v."kind" = 'CODE' AND v."code" = quote."input"->>'code')
               OR (quote."input"->>'code' IS NULL AND v."kind" IN ('STANDARD', 'AUTOMATIC'))))
      INTO active_count, standard_count, automatic_count, code_count, eligible_count
      FROM "PricingScopeState" s
      JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
     WHERE s."format" = descriptor->>'format' AND e."action" = 'ACTIVATE';

    IF active_count > 1000 OR standard_count <> 1 OR automatic_count > 1 OR code_count > 1 OR eligible_count <> 1 THEN
      RAISE EXCEPTION 'Scoped pricing selection is inconsistent for acceptance';
    END IF;
  END LOOP;

  -- Applicable semantic dependency keys, monotonic generations, scoped
  -- revocation/authority generations and live authority. Missing, inapplicable or
  -- stale evidence fails closed and is never repaired.
  PERFORM "marketplace_require_quote_dependency_evidence"(quote);
END;
$$;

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

  -- Historical provenance plus history-aware continuity, evaluated after the quote
  -- lock is held. This replaces the strict current-selection equality that the
  -- scoped-declaration migrations installed for the order seal.
  PERFORM "marketplace_require_accepted_quote_continuity"(quote);

  -- The actual buyer identified by the immutable order user must hold a
  -- currently verified address. Administrator verification is irrelevant.
  IF NOT EXISTS (
    SELECT 1 FROM "User" u
     WHERE u."id" = NEW."userId"
       AND u."emailVerifiedAt" IS NOT NULL
       AND u."emailVerifiedRevision" = u."emailRevision") THEN
    RAISE EXCEPTION 'Marketplace acceptance requires a currently verified buyer email';
  END IF;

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
