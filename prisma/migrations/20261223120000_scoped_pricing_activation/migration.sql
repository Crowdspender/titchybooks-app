BEGIN;

-- Additive qualification only. Existing quote/order seals and marketplace build
-- barriers remain intact. No activation, policy grant, or historical rewrite.
CREATE FUNCTION "marketplace_reviewed_pricing_formats"(evidence JSONB, allow_legacy BOOLEAN)
RETURNS TEXT[] LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE formats TEXT[]; scenario JSONB;
BEGIN
  IF evidence IS NULL OR jsonb_typeof(evidence) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'Reviewed pricing evidence is missing';
  END IF;
  IF NOT (evidence ? 'formats') THEN
    -- Before this additive migration activation always exercised both formats.
    -- Retain that historical meaning; new activation events must be explicit.
    IF allow_legacy IS TRUE THEN RETURN ARRAY['DIGITAL', 'PHYSICAL']; END IF;
    RAISE EXCEPTION 'Explicit reviewed pricing formats are required';
  END IF;
  IF jsonb_typeof(evidence->'formats') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid reviewed pricing formats';
  END IF;
  SELECT array_agg(value ORDER BY value) INTO formats FROM jsonb_array_elements_text(evidence->'formats');
  IF cardinality(formats) IS NULL OR cardinality(formats) NOT BETWEEN 1 AND 2
    OR EXISTS (SELECT 1 FROM unnest(formats) f WHERE f IS NULL OR f NOT IN ('DIGITAL', 'PHYSICAL'))
    OR (SELECT count(DISTINCT f) FROM unnest(formats) f) <> cardinality(formats)
    OR evidence->'formats' IS DISTINCT FROM to_jsonb(formats) THEN
    RAISE EXCEPTION 'Invalid reviewed pricing formats';
  END IF;
  IF jsonb_typeof(evidence->'scenarios') IS DISTINCT FROM 'array'
    OR jsonb_array_length(evidence->'scenarios') NOT BETWEEN 1 AND 4000 THEN
    RAISE EXCEPTION 'Reviewed pricing scenarios are required';
  END IF;
  FOR scenario IN SELECT value FROM jsonb_array_elements(evidence->'scenarios') LOOP
    IF jsonb_typeof(scenario) IS DISTINCT FROM 'object' OR scenario->>'format' IS NULL
      OR NOT (scenario->>'format' = ANY(formats)) THEN
      RAISE EXCEPTION 'Pricing scenario is outside the reviewed formats';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM unnest(formats) f WHERE NOT EXISTS
    (SELECT 1 FROM jsonb_array_elements(evidence->'scenarios') s WHERE s->>'format' = f)) THEN
    RAISE EXCEPTION 'Every reviewed format requires scenario evidence';
  END IF;
  IF formats = ARRAY['DIGITAL'] AND evidence->'destinations' IS DISTINCT FROM '[]'::jsonb THEN
    RAISE EXCEPTION 'Digital-only pricing does not approve shipping destinations';
  END IF;
  RETURN formats;
END;
$$;

CREATE FUNCTION "guard_marketplace_pricing_format_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."action" = 'ACTIVATE' THEN
    PERFORM pg_advisory_xact_lock(741010, 1);
    PERFORM "marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE);
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PricingProfileEvent_00_format_evidence" BEFORE INSERT ON "PricingProfileEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_pricing_format_evidence"();

CREATE FUNCTION "require_marketplace_pricing_formats"(version_id TEXT, input JSONB)
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE activation "PricingProfileEvent"; formats TEXT[]; line JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT e.* INTO activation FROM "PricingProfileVersion" v
    JOIN "PricingProfile" p ON p."id" = v."profileId" AND p."activeVersionId" = v."id"
    JOIN "PricingProfileEvent" e ON e."profileId" = p."id" AND e."action" = 'ACTIVATE'
    WHERE v."id" = version_id ORDER BY e."revision" DESC LIMIT 1;
  IF NOT FOUND OR activation."versionId" IS DISTINCT FROM version_id THEN
    RAISE EXCEPTION 'Current pricing activation evidence is required';
  END IF;
  formats := "marketplace_reviewed_pricing_formats"(activation."activationEvidence", TRUE);
  IF jsonb_typeof(input#>'{basket,lines}') IS DISTINCT FROM 'array'
    OR jsonb_array_length(input#>'{basket,lines}') NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'Pricing qualification requires basket lines';
  END IF;
  FOR line IN SELECT value FROM jsonb_array_elements(input#>'{basket,lines}') LOOP
    IF line->>'format' IS NULL OR NOT (line->>'format' = ANY(formats)) THEN
      RAISE EXCEPTION 'Selected format lacks reviewed pricing activation';
    END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION "guard_marketplace_quote_pricing_formats"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "require_marketplace_pricing_formats"(NEW."profileVersionId", NEW."input");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutQuote_00_pricing_formats" BEFORE INSERT ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_quote_pricing_formats"();

CREATE FUNCTION "guard_marketplace_order_pricing_formats"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quote "CheckoutQuote";
BEGIN
  IF NEW."origin" <> 'MARKETPLACE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT * INTO STRICT quote FROM "CheckoutQuote" WHERE "id" = NEW."checkoutQuoteId";
  PERFORM "require_marketplace_pricing_formats"(quote."profileVersionId", quote."input");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_00_pricing_formats" BEFORE INSERT ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_order_pricing_formats"();

COMMIT;
