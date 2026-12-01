BEGIN;

-- Additive evidence backstop only. No active-state transition, grants, seeds,
-- historical evidence rewrite, or replacement of existing quote/order seals.
-- Published configurations must still pass the application's complete schema
-- and arithmetic qualification; these functions do not certify either.

-- Pricing configurations have a larger bound than readiness receipts. Use the
-- same sorted-key JSON encoding for normalized, safe-integer pricing JSON, not
-- JSONB::text (which includes spaces and orders object keys differently).
CREATE FUNCTION "marketplace_pricing_canonical_json"(value JSONB, depth INTEGER DEFAULT 0)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result TEXT;
BEGIN
  IF depth > 16 THEN RAISE EXCEPTION 'Pricing JSON nesting limit exceeded'; END IF;
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      IF (SELECT count(*) FROM jsonb_object_keys(value)) > 1000 OR
        EXISTS (SELECT 1 FROM jsonb_object_keys(value) AS k WHERE k !~ '^[A-Za-z0-9_./:-]{1,200}$')
      THEN RAISE EXCEPTION 'Invalid pricing JSON keys'; END IF;
      SELECT '{' || coalesce(string_agg(to_jsonb(k)::text || ':' || "marketplace_pricing_canonical_json"(v, depth + 1), ',' ORDER BY k COLLATE "C"), '') || '}'
        INTO result FROM jsonb_each(value) AS items(k, v);
    WHEN 'array' THEN
      IF jsonb_array_length(value) > 1000 THEN RAISE EXCEPTION 'Pricing array limit exceeded'; END IF;
      SELECT '[' || coalesce(string_agg("marketplace_pricing_canonical_json"(v, depth + 1), ',' ORDER BY ordinal), '') || ']'
        INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS items(v, ordinal);
    WHEN 'number' THEN
      IF value::text !~ '^-?(0|[1-9][0-9]*)$' OR abs(value::text::numeric) > 9007199254740991
      THEN RAISE EXCEPTION 'Pricing requires safe integers'; END IF;
      result := value::text;
    ELSE result := value::text;
  END CASE;
  IF octet_length(result) > 262144 THEN RAISE EXCEPTION 'Pricing JSON size limit exceeded'; END IF;
  RETURN result;
END;
$$;
CREATE FUNCTION "marketplace_pricing_json_digest"(value JSONB)
RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to("marketplace_pricing_canonical_json"(value), 'UTF8')), 'hex');
$$;

CREATE FUNCTION "marketplace_pricing_component_fingerprints"(configuration JSONB)
RETURNS JSONB LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE contents JSONB; digital_overrides JSONB; physical_overrides JSONB; fingerprints JSONB;
BEGIN
  IF jsonb_typeof(configuration) IS DISTINCT FROM 'object'
    OR jsonb_typeof(configuration->'overrides') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Complete normalized pricing configuration is required';
  END IF;
  PERFORM "marketplace_pricing_canonical_json"(configuration);
  SELECT coalesce(jsonb_agg(jsonb_build_object('rootId', entry->'rootId', 'digital', entry->'digital')
      ORDER BY entry->>'rootId' COLLATE "C") FILTER (WHERE entry ? 'digital'), '[]'::jsonb),
    coalesce(jsonb_agg(jsonb_build_object('rootId', entry->'rootId', 'physical', entry->'physical')
      ORDER BY entry->>'rootId' COLLATE "C") FILTER (WHERE entry ? 'physical'), '[]'::jsonb)
    INTO digital_overrides, physical_overrides FROM jsonb_array_elements(configuration->'overrides') AS overrides(entry);
  contents := jsonb_build_object(
    'SHARED_ECONOMICS', jsonb_build_object('version', configuration->'version', 'currency', configuration->'currency',
      'maximumBasketLines', 1000, 'minimumChargePence', configuration->'minimumChargePence', 'processing', configuration->'processing',
      'perOrderPence', configuration#>'{variable,perOrderPence}', 'perTitlePence', configuration#>'{variable,perTitlePence}',
      'profitability', configuration->'profitability'),
    'DIGITAL_ECONOMICS', jsonb_build_object('digital', configuration->'digital',
      'perDigitalLicensePence', configuration#>'{variable,perDigitalLicensePence}', 'overrides', digital_overrides),
    'PHYSICAL_ECONOMICS', jsonb_build_object('physical', configuration->'physical', 'maximumPhysicalCopies', configuration->'maxPhysicalCopies',
      'perCopyPence', configuration#>'{variable,perCopyPence}', 'basketDiscount', configuration->'basketDiscount', 'overrides', physical_overrides),
    'SHIPPING', jsonb_build_object('shipping', configuration->'shipping'));
  SELECT jsonb_object_agg(kind, "marketplace_pricing_json_digest"(jsonb_build_object(
    'domain', 'titchybooks:pricing-policy-component:v1', 'engineVersion', 1, 'kind', kind, 'content', content)))
    INTO fingerprints FROM jsonb_each(contents) AS components(kind, content);
  RETURN fingerprints;
END;
$$;

CREATE FUNCTION "marketplace_pricing_dependency_vector"(configuration JSONB, formats TEXT[])
RETURNS JSONB LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE normalized TEXT[]; kinds TEXT[]; fingerprints JSONB; refs JSONB;
BEGIN
  SELECT array_agg(DISTINCT f COLLATE "C" ORDER BY f COLLATE "C") INTO normalized FROM unnest(formats) AS input(f);
  IF cardinality(formats) NOT BETWEEN 1 AND 2 OR formats IS DISTINCT FROM normalized
    OR EXISTS (SELECT 1 FROM unnest(formats) f WHERE f IS NULL OR f NOT IN ('DIGITAL', 'PHYSICAL')) THEN
    RAISE EXCEPTION 'Explicit sorted unique pricing formats are required';
  END IF;
  kinds := CASE formats
    WHEN ARRAY['DIGITAL'] THEN ARRAY['DIGITAL_ECONOMICS', 'SHARED_ECONOMICS']
    WHEN ARRAY['PHYSICAL'] THEN ARRAY['PHYSICAL_ECONOMICS', 'SHARED_ECONOMICS', 'SHIPPING']
    ELSE ARRAY['DIGITAL_ECONOMICS', 'PHYSICAL_ECONOMICS', 'SHARED_ECONOMICS', 'SHIPPING']
  END;
  fingerprints := "marketplace_pricing_component_fingerprints"(configuration);
  SELECT jsonb_agg(jsonb_build_object('kind', kind, 'componentDigest', fingerprints->>kind) ORDER BY kind COLLATE "C")
    INTO refs FROM unnest(kinds) AS components(kind);
  RETURN jsonb_build_object('domain', 'titchybooks:pricing-dependencies:v1', 'engineVersion', 1, 'formats', to_jsonb(formats), 'references', refs);
END;
$$;

-- New events cannot supply component hashes computed from another version,
-- change applicability, or omit dependencies. Legacy append-only events remain
-- untouched; they still have the stricter whole-version checkout/order seals.
CREATE FUNCTION "guard_marketplace_pricing_component_evidence"()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE version "PricingProfileVersion"; formats TEXT[]; expected JSONB;
BEGIN
  IF NEW."action" <> 'ACTIVATE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT * INTO STRICT version FROM "PricingProfileVersion" WHERE "id" = NEW."versionId" FOR KEY SHARE;
  formats := "marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE);
  IF version."configurationDigest" IS DISTINCT FROM "marketplace_pricing_json_digest"(version."configuration")
    OR NEW."activationEvidence"->>'configurationDigest' IS DISTINCT FROM version."configurationDigest"
    OR NEW."activationEvidence"->>'versionId' IS DISTINCT FROM version."id" THEN
    RAISE EXCEPTION 'Pricing version integrity check failed';
  END IF;
  expected := "marketplace_pricing_dependency_vector"(version."configuration", formats);
  IF NEW."activationEvidence"->'pricingDependencies' IS DISTINCT FROM expected THEN
    RAISE EXCEPTION 'Pricing component evidence does not match the reviewed version and formats';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PricingProfileEvent_00_component_evidence" BEFORE INSERT ON "PricingProfileEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_marketplace_pricing_component_evidence"();

COMMIT;
