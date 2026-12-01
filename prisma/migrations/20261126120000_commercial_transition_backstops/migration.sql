BEGIN;

-- A retired revision cannot reuse its old acceptance or approval by moving
-- directly back to pending review. Existing identity guards remain in force.
CREATE FUNCTION "check_commercial_transition"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."status" = 'DRAFT' AND OLD."status" <> 'DRAFT' AND NEW."revision" <> OLD."revision" + 1 THEN
    RAISE EXCEPTION 'Returning to a listing requires a new draft revision';
  END IF;
  IF NEW."status" = 'PENDING_REVIEW' AND OLD."status" NOT IN ('DRAFT', 'PENDING_REVIEW') THEN
    RAISE EXCEPTION 'Review requires a new draft with fresh consent';
  END IF;
  IF OLD."status" = 'DISABLED' AND NEW."status" NOT IN ('DISABLED', 'DRAFT') THEN
    RAISE EXCEPTION 'Administrator release must create a new draft';
  END IF;
  IF NEW."status" IN ('REJECTED', 'DISABLED') AND NEW."status" IS DISTINCT FROM OLD."status" AND NOT EXISTS (
    SELECT 1 FROM "ListingReview" r WHERE r."listingId" = NEW."id" AND r."listingRevision" = NEW."revision"
      AND r."versionId" = NEW."versionId" AND r."metadataSnapshot" = "listing_metadata"(NEW)
      AND r."decision" = CASE WHEN NEW."status" = 'REJECTED' THEN 'REJECT'::"ListingReviewDecision" ELSE 'DISABLE'::"ListingReviewDecision" END
  ) THEN RAISE EXCEPTION 'Administrative listing status requires a recorded review'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceListing_transition" BEFORE UPDATE ON "MarketplaceListing"
  FOR EACH ROW EXECUTE FUNCTION "check_commercial_transition"();

CREATE FUNCTION "check_listing_release_review"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."decision" = 'RETURN_TO_DRAFT' AND NOT EXISTS (
    SELECT 1 FROM "MarketplaceListing" WHERE "id" = NEW."listingId" AND "status" = 'DISABLED'
      AND "revision" = NEW."listingRevision"
  ) THEN RAISE EXCEPTION 'Release evidence requires a currently disabled listing'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ListingReview_release" BEFORE INSERT ON "ListingReview"
  FOR EACH ROW EXECUTE FUNCTION "check_listing_release_review"();

-- Evidence must describe the state already changed in this same transaction;
-- future audit rows cannot be planted to authorize later unaudited transitions.
CREATE FUNCTION "check_publication_safety_event"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM "PublicationSafetyState" WHERE "versionId" = NEW."versionId"
    AND "revision" = NEW."revision" AND "suspended" = NEW."suspended" FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Audit evidence must match the current safety state'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PublicationSafetyEvent_state" BEFORE INSERT ON "PublicationSafetyEvent"
  FOR EACH ROW EXECUTE FUNCTION "check_publication_safety_event"();

COMMIT;
