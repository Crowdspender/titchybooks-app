BEGIN;

-- Additive declaration qualification only. All global pricing, control, quote,
-- order/item seals and the disabled-marketplace barrier remain installed.
-- No historical rewrite, backfill, provider access, or gate activation.
CREATE FUNCTION "marketplace_validate_scoped_pricing_declaration"(
  version_id TEXT, input JSONB, declaration JSONB, quoted_at TIMESTAMPTZ
) RETURNS TEXT[] LANGUAGE plpgsql AS $$
DECLARE
  version "PricingProfileVersion"; event "PricingScopeEvent";
  formats TEXT[]; reviewed TEXT[]; descriptor JSONB; keys TEXT[]; ordinal INTEGER := 0;
BEGIN
  IF quoted_at IS NULL OR NOT isfinite(quoted_at) OR jsonb_typeof(declaration) IS DISTINCT FROM 'object'
    OR jsonb_typeof(input#>'{basket,lines}') IS DISTINCT FROM 'array'
    OR jsonb_array_length(input#>'{basket,lines}') NOT BETWEEN 1 AND 1000 THEN
    RAISE EXCEPTION 'A scoped pricing declaration requires explicit quote inputs';
  END IF;
  SELECT array_agg(k ORDER BY k COLLATE "C") INTO keys FROM jsonb_object_keys(declaration) k;
  IF keys IS DISTINCT FROM ARRAY['configurationDigest', 'domain', 'engineVersion', 'formats', 'pricingDependencies', 'profileVersionId', 'selections']
    OR declaration->>'domain' IS DISTINCT FROM 'titchybooks:scoped-pricing-declaration:v1'
    OR declaration->'engineVersion' IS DISTINCT FROM '1'::jsonb THEN
    RAISE EXCEPTION 'Exact versioned scoped pricing declaration required';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(input#>'{basket,lines}') line
    WHERE jsonb_typeof(line->'format') IS DISTINCT FROM 'string' OR line->>'format' NOT IN ('DIGITAL', 'PHYSICAL')) THEN
    RAISE EXCEPTION 'Scoped declaration basket formats are invalid';
  END IF;
  SELECT array_agg(DISTINCT (line->>'format') COLLATE "C" ORDER BY (line->>'format') COLLATE "C")
    INTO formats FROM jsonb_array_elements(input#>'{basket,lines}') line;
  IF declaration->'formats' IS DISTINCT FROM to_jsonb(formats)
    OR jsonb_typeof(declaration->'selections') IS DISTINCT FROM 'array'
    OR jsonb_array_length(declaration->'selections') <> cardinality(formats) THEN
    RAISE EXCEPTION 'Scoped pricing declaration must cover the exact basket formats';
  END IF;
  SELECT * INTO STRICT version FROM "PricingProfileVersion" WHERE "id" = version_id;
  IF declaration->'profileVersionId' IS DISTINCT FROM to_jsonb(version_id)
    OR declaration->'configurationDigest' IS DISTINCT FROM to_jsonb(version."configurationDigest")
    OR version."configurationDigest" IS DISTINCT FROM "marketplace_pricing_json_digest"(version."configuration")
    OR declaration->'pricingDependencies' IS DISTINCT FROM "marketplace_pricing_dependency_vector"(version."configuration", formats) THEN
    RAISE EXCEPTION 'Scoped pricing declaration composite or dependencies mismatch';
  END IF;
  FOR descriptor IN SELECT value FROM jsonb_array_elements(declaration->'selections') LOOP
    ordinal := ordinal + 1;
    IF jsonb_typeof(descriptor) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'Invalid scoped pricing descriptor'; END IF;
    SELECT array_agg(k ORDER BY k COLLATE "C") INTO keys FROM jsonb_object_keys(descriptor) k;
    IF keys IS DISTINCT FROM ARRAY['eventId', 'format', 'generation', 'profileId', 'versionId']
      OR descriptor->'format' IS DISTINCT FROM to_jsonb(formats[ordinal])
      OR jsonb_typeof(descriptor->'generation') IS DISTINCT FROM 'number'
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['eventId', 'profileId', 'versionId']) k
        WHERE jsonb_typeof(descriptor->k) IS DISTINCT FROM 'string'
          OR length(descriptor->>k) NOT BETWEEN 1 AND 160 OR descriptor->>k !~ '^[A-Za-z0-9_-]+$') THEN
      RAISE EXCEPTION 'Exact ordered scoped pricing descriptor required';
    END IF;
    -- JSONB numeric equality with the retained positive INTEGER enforces the
    -- exact generation, including its bounds, without parsing textual numbers.
    SELECT * INTO event FROM "PricingScopeEvent" WHERE "id" = descriptor->>'eventId';
    IF NOT FOUND OR event."action" <> 'ACTIVATE' OR NOT isfinite(event."createdAt") OR event."createdAt" > quoted_at
      OR event."format" IS DISTINCT FROM formats[ordinal]
      OR event."profileId" IS DISTINCT FROM version."profileId" OR event."versionId" IS DISTINCT FROM version_id
      OR descriptor->'versionId' IS DISTINCT FROM to_jsonb(event."versionId")
      OR descriptor->'profileId' IS DISTINCT FROM to_jsonb(event."profileId")
      OR descriptor->'generation' IS DISTINCT FROM to_jsonb(event."generation") THEN
      RAISE EXCEPTION 'Scoped pricing declaration must name exact retained review events';
    END IF;
    reviewed := "marketplace_reviewed_pricing_formats"(event."activationEvidence", FALSE);
    IF NOT (formats[ordinal] = ANY(reviewed)) OR (cardinality(formats) = 2 AND reviewed IS DISTINCT FROM formats)
      OR event."activationEvidence"->'engineVersion' IS DISTINCT FROM '1'::jsonb
      OR event."activationEvidence"->'versionId' IS DISTINCT FROM to_jsonb(version_id)
      OR event."activationEvidence"->'configurationDigest' IS DISTINCT FROM to_jsonb(version."configurationDigest")
      OR event."activationEvidence"->'pricingDependencies' IS DISTINCT FROM "marketplace_pricing_dependency_vector"(version."configuration", reviewed) THEN
      RAISE EXCEPTION 'Coordinated scoped pricing review and component evidence required';
    END IF;
  END LOOP;
  RETURN formats;
END;
$$;

CREATE FUNCTION "marketplace_require_current_scoped_declaration"(
  version_id TEXT, input JSONB, declaration JSONB, quoted_at TIMESTAMPTZ
) RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  formats TEXT[]; descriptor JSONB; checked_at TIMESTAMPTZ; fence_count INTEGER;
  active_count INTEGER; standard_count INTEGER; automatic_count INTEGER; code_count INTEGER; selected_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  formats := "marketplace_validate_scoped_pricing_declaration"(version_id, input, declaration, quoted_at);
  PERFORM "format" FROM "PricingScopeFence" WHERE "format" = ANY(formats) ORDER BY "format" COLLATE "C" FOR SHARE;
  GET DIAGNOSTICS fence_count = ROW_COUNT;
  IF fence_count <> cardinality(formats) THEN RAISE EXCEPTION 'Scoped pricing declaration fences are missing'; END IF;
  PERFORM s."profileId" FROM "PricingScopeState" s WHERE s."format" = ANY(formats)
    ORDER BY s."profileId" COLLATE "C", s."format" COLLATE "C" FOR SHARE OF s;
  -- RepeatableRead row-lock serialization errors propagate; advisory waits alone
  -- cannot certify a restored or obsolete snapshot. Clock is sampled after waits.
  checked_at := clock_timestamp();
  FOR descriptor IN SELECT value FROM jsonb_array_elements(declaration->'selections') LOOP
    IF NOT EXISTS (SELECT 1 FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      WHERE s."profileId" = descriptor->>'profileId' AND s."format" = descriptor->>'format'
        AND s."eventId" = descriptor->>'eventId' AND e."action" = 'ACTIVATE'
        AND to_jsonb(e."generation") = descriptor->'generation' AND e."versionId" = version_id) THEN
      RAISE EXCEPTION 'Scoped pricing declaration generation changed';
    END IF;
    SELECT count(*), count(*) FILTER (WHERE v."kind" = 'STANDARD'),
      count(*) FILTER (WHERE v."kind" = 'AUTOMATIC' AND v."startsAt" <= checked_at AND checked_at < v."endsAt"),
      count(*) FILTER (WHERE v."kind" = 'CODE' AND v."code" = input->>'code'
        AND (v."startsAt" IS NULL OR v."startsAt" <= checked_at) AND (v."endsAt" IS NULL OR checked_at < v."endsAt"))
      INTO active_count, standard_count, automatic_count, code_count
      FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
      WHERE s."format" = descriptor->>'format' AND e."action" = 'ACTIVATE';
    IF active_count > 1000 OR standard_count <> 1 OR automatic_count > 1 OR code_count > 1 THEN
      RAISE EXCEPTION 'Scoped pricing declaration selection is inconsistent';
    END IF;
    SELECT v."id" INTO selected_id FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
      WHERE s."format" = descriptor->>'format' AND e."action" = 'ACTIVATE'
        AND (v."startsAt" IS NULL OR v."startsAt" <= checked_at) AND (v."endsAt" IS NULL OR checked_at < v."endsAt")
        AND ((input->>'code' IS NOT NULL AND v."kind" = 'CODE' AND v."code" = input->>'code')
          OR (input->>'code' IS NULL AND v."kind" IN ('STANDARD', 'AUTOMATIC')))
      ORDER BY CASE WHEN v."kind" = 'AUTOMATIC' THEN 0 ELSE 1 END, v."id" COLLATE "C" LIMIT 1;
    IF selected_id IS DISTINCT FROM version_id THEN RAISE EXCEPTION 'Scoped pricing declaration selected composite changed'; END IF;
  END LOOP;
END;
$$;

CREATE FUNCTION "guard_quote_scoped_pricing_declaration"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."snapshot" ? 'pricingDeclaration' THEN
    PERFORM "marketplace_require_current_scoped_declaration"(NEW."profileVersionId", NEW."input", NEW."snapshot"->'pricingDeclaration', NEW."evaluatedAt");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutQuote_00_scoped_declaration" BEFORE INSERT ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "guard_quote_scoped_pricing_declaration"();

CREATE FUNCTION "guard_order_scoped_pricing_declaration"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE quote "CheckoutQuote";
BEGIN
  IF NEW."origin" <> 'MARKETPLACE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT * INTO STRICT quote FROM "CheckoutQuote" WHERE "id" = NEW."checkoutQuoteId";
  IF quote."snapshot" ? 'pricingDeclaration' THEN
    PERFORM "marketplace_require_current_scoped_declaration"(quote."profileVersionId", quote."input", quote."snapshot"->'pricingDeclaration', quote."evaluatedAt");
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_00_scoped_declaration" BEFORE INSERT ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "guard_order_scoped_pricing_declaration"();

COMMIT;
