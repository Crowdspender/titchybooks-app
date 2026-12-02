BEGIN;

-- Bind consent to the exact locked draft at the database boundary. The
-- application already computes this digest; direct writers must not be able to
-- record acceptance for metadata the author did not see.
CREATE OR REPLACE FUNCTION "check_listing_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE listing "MarketplaceListing"%ROWTYPE;
BEGIN
  SELECT * INTO listing FROM "MarketplaceListing" WHERE "id" = NEW."listingId" FOR UPDATE;
  IF listing."versionId" IS DISTINCT FROM NEW."versionId" OR listing."revision" IS DISTINCT FROM NEW."listingRevision" THEN
    RAISE EXCEPTION 'Evidence must match current listing revision'; END IF;
  IF TG_TABLE_NAME = 'RightsAcceptance' THEN
    IF listing."authorId" <> NEW."authorId" OR listing."status" <> 'DRAFT' THEN RAISE EXCEPTION 'Only the author may consent to the draft'; END IF;
    IF NEW."metadataDigest" <> encode(sha256(convert_to("listing_metadata"(listing)::text,'UTF8')),'hex') THEN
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
