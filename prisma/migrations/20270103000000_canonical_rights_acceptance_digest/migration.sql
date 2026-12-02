BEGIN;

-- Match the application's JSON.stringify-based canonical representation rather
-- than jsonb::text (whose object order and whitespace are not contractual).
CREATE FUNCTION "marketplace_canonical_json"(value JSONB) RETURNS TEXT LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result TEXT;
BEGIN
  IF jsonb_typeof(value) = 'array' THEN
    SELECT '[' || coalesce(string_agg("marketplace_canonical_json"(element), ',' ORDER BY ordinal), '') || ']'
      INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS items(element, ordinal);
  ELSIF jsonb_typeof(value) = 'object' THEN
    SELECT '{' || coalesce(string_agg(to_json(entries.key)::text || ':' || "marketplace_canonical_json"(entries.value), ',' ORDER BY entries.key), '') || '}'
      INTO result FROM jsonb_each(value) AS entries(key, value);
  ELSE result := value::text;
  END IF;
  RETURN result;
END;
$$;

CREATE OR REPLACE FUNCTION "check_listing_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE listing "MarketplaceListing"%ROWTYPE;
BEGIN
  SELECT * INTO listing FROM "MarketplaceListing" WHERE "id" = NEW."listingId" FOR UPDATE;
  IF listing."versionId" IS DISTINCT FROM NEW."versionId" OR listing."revision" IS DISTINCT FROM NEW."listingRevision" THEN
    RAISE EXCEPTION 'Evidence must match current listing revision'; END IF;
  IF TG_TABLE_NAME = 'RightsAcceptance' THEN
    IF listing."authorId" <> NEW."authorId" OR listing."status" <> 'DRAFT' THEN RAISE EXCEPTION 'Only the author may consent to the draft'; END IF;
    IF NEW."metadataDigest" <> encode(sha256(convert_to("marketplace_canonical_json"("listing_metadata"(listing)),'UTF8')),'hex') THEN
      RAISE EXCEPTION 'Rights acceptance must match the exact draft metadata'; END IF;
  ELSE
    PERFORM 1 FROM "User" WHERE "id" = NEW."operatorId" AND "role" = 'ADMIN' FOR SHARE;
    IF NOT FOUND OR NEW."metadataSnapshot" <> "listing_metadata"(listing) THEN RAISE EXCEPTION 'Current administrator and exact metadata required'; END IF;
    IF NEW."decision" IN ('APPROVE', 'REJECT') AND listing."status" <> 'PENDING_REVIEW' THEN RAISE EXCEPTION 'Listing is not pending review'; END IF;
    IF NEW."decision" = 'APPROVE' AND NOT EXISTS (SELECT 1 FROM "RightsAcceptance" WHERE "id" = NEW."rightsAcceptanceId"
      AND "listingId" = listing."id" AND "listingRevision" = listing."revision" AND "metadataDigest" = NEW."metadataDigest") THEN
      RAISE EXCEPTION 'Review requires exact rights acceptance'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
