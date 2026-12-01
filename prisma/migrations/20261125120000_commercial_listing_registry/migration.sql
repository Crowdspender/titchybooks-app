BEGIN;

CREATE TYPE "MarketplaceListingStatus" AS ENUM ('DRAFT', 'PENDING_REVIEW', 'ACTIVE', 'REJECTED', 'WITHDRAWN', 'DISABLED');
CREATE TYPE "ListingReviewDecision" AS ENUM ('APPROVE', 'REJECT', 'DISABLE', 'RETURN_TO_DRAFT');
CREATE TYPE "PublicMediaKind" AS ENUM ('COVER', 'PREVIEW');

CREATE TABLE "Category" (
  "id" TEXT PRIMARY KEY, "slug" TEXT NOT NULL, "name" TEXT NOT NULL, "enabled" BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT "Category_slug_valid" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("slug") <= 100),
  CONSTRAINT "Category_name_valid" CHECK (length(btrim("name")) BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX "Category_slug_key" ON "Category"("slug");

CREATE TABLE "RightsPolicy" (
  "id" TEXT PRIMARY KEY, "version" TEXT NOT NULL, "text" TEXT NOT NULL, "textDigest" TEXT NOT NULL,
  "approvedById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "evidenceReference" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RightsPolicy_valid" CHECK (length(btrim("version")) BETWEEN 1 AND 100 AND length(btrim("text")) BETWEEN 1 AND 30000
    AND "textDigest" ~ '^[a-f0-9]{64}$' AND length(btrim("evidenceReference")) BETWEEN 1 AND 2000)
);
CREATE UNIQUE INDEX "RightsPolicy_version_key" ON "RightsPolicy"("version");
CREATE INDEX "RightsPolicy_approvedById_idx" ON "RightsPolicy"("approvedById");
CREATE INDEX "RightsPolicy_createdAt_idx" ON "RightsPolicy"("createdAt");

CREATE TABLE "PublicationPublicMedia" (
  "id" TEXT PRIMARY KEY,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "kind" "PublicMediaKind" NOT NULL, "storageKey" TEXT NOT NULL, "storageVersionId" TEXT,
  "sha256" TEXT NOT NULL, "byteLength" INTEGER NOT NULL, "contentType" TEXT NOT NULL,
  "width" INTEGER NOT NULL, "height" INTEGER NOT NULL,
  "createdById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "evidenceReference" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationPublicMedia_valid" CHECK ("sha256" ~ '^[a-f0-9]{64}$' AND "byteLength" BETWEEN 1 AND 2097152
    AND "contentType" = 'image/webp' AND "width" BETWEEN 1 AND 1200 AND "height" BETWEEN 1 AND 1600
    AND left("storageKey", length('publications/' || "versionId" || '/media-')) = 'publications/' || "versionId" || '/media-'
    AND right("storageKey", 64) = "sha256" AND length(btrim("evidenceReference")) BETWEEN 1 AND 2000)
);
CREATE UNIQUE INDEX "PublicationPublicMedia_storageKey_key" ON "PublicationPublicMedia"("storageKey");
CREATE INDEX "PublicationPublicMedia_versionId_idx" ON "PublicationPublicMedia"("versionId");
CREATE INDEX "PublicationPublicMedia_createdById_idx" ON "PublicationPublicMedia"("createdById");

CREATE TABLE "MarketplaceListing" (
  "id" TEXT PRIMARY KEY,
  "rootSubmissionId" TEXT NOT NULL REFERENCES "Submission"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "slug" TEXT NOT NULL, "revision" INTEGER NOT NULL DEFAULT 1,
  "status" "MarketplaceListingStatus" NOT NULL DEFAULT 'DRAFT', "title" TEXT NOT NULL, "description" TEXT NOT NULL,
  "categoryId" TEXT REFERENCES "Category"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "tags" TEXT[] NOT NULL, "physicalEnabled" BOOLEAN NOT NULL DEFAULT false, "digitalEnabled" BOOLEAN NOT NULL DEFAULT false,
  "coverMediaId" TEXT REFERENCES "PublicationPublicMedia"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "previewMediaId" TEXT REFERENCES "PublicationPublicMedia"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "MarketplaceListing_valid" CHECK ("revision" > 0 AND "slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND length("slug") <= 160
    AND length(btrim("title")) BETWEEN 1 AND 200 AND length("description") <= 5000 AND cardinality("tags") <= 10)
);
CREATE UNIQUE INDEX "MarketplaceListing_rootSubmissionId_key" ON "MarketplaceListing"("rootSubmissionId");
CREATE UNIQUE INDEX "MarketplaceListing_slug_key" ON "MarketplaceListing"("slug");
CREATE INDEX "MarketplaceListing_authorId_updatedAt_idx" ON "MarketplaceListing"("authorId", "updatedAt");
CREATE INDEX "MarketplaceListing_status_createdAt_id_idx" ON "MarketplaceListing"("status", "createdAt", "id");
CREATE INDEX "MarketplaceListing_categoryId_status_idx" ON "MarketplaceListing"("categoryId", "status");
CREATE INDEX "MarketplaceListing_versionId_idx" ON "MarketplaceListing"("versionId");
CREATE INDEX "MarketplaceListing_coverMediaId_idx" ON "MarketplaceListing"("coverMediaId");
CREATE INDEX "MarketplaceListing_previewMediaId_idx" ON "MarketplaceListing"("previewMediaId");

CREATE TABLE "RightsAcceptance" (
  "id" TEXT PRIMARY KEY,
  "listingId" TEXT NOT NULL REFERENCES "MarketplaceListing"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "listingRevision" INTEGER NOT NULL, "metadataDigest" TEXT NOT NULL,
  "policyId" TEXT NOT NULL REFERENCES "RightsPolicy"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "authorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "acceptedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "RightsAcceptance_valid" CHECK ("listingRevision" > 0 AND "metadataDigest" ~ '^[a-f0-9]{64}$')
);
CREATE UNIQUE INDEX "RightsAcceptance_listingId_listingRevision_key" ON "RightsAcceptance"("listingId", "listingRevision");
CREATE INDEX "RightsAcceptance_versionId_idx" ON "RightsAcceptance"("versionId");
CREATE INDEX "RightsAcceptance_policyId_idx" ON "RightsAcceptance"("policyId");
CREATE INDEX "RightsAcceptance_authorId_idx" ON "RightsAcceptance"("authorId");

CREATE TABLE "ListingReview" (
  "id" TEXT PRIMARY KEY,
  "listingId" TEXT NOT NULL REFERENCES "MarketplaceListing"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "listingRevision" INTEGER NOT NULL, "decision" "ListingReviewDecision" NOT NULL,
  "metadataSnapshot" JSONB NOT NULL, "metadataDigest" TEXT NOT NULL,
  "rightsAcceptanceId" TEXT REFERENCES "RightsAcceptance"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ListingReview_valid" CHECK ("listingRevision" > 0 AND "metadataDigest" ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof("metadataSnapshot") = 'object' AND length(btrim("reason")) BETWEEN 1 AND 2000)
);
CREATE UNIQUE INDEX "ListingReview_listingId_listingRevision_decision_key" ON "ListingReview"("listingId", "listingRevision", "decision");
CREATE INDEX "ListingReview_versionId_idx" ON "ListingReview"("versionId");
CREATE INDEX "ListingReview_rightsAcceptanceId_idx" ON "ListingReview"("rightsAcceptanceId");
CREATE INDEX "ListingReview_operatorId_createdAt_idx" ON "ListingReview"("operatorId", "createdAt");

CREATE TABLE "PublicationSafetyState" (
  "versionId" TEXT PRIMARY KEY REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "suspended" BOOLEAN NOT NULL DEFAULT false, "revision" INTEGER NOT NULL DEFAULT 0, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PublicationSafetyState_revision_valid" CHECK ("revision" >= 0)
);
CREATE TABLE "PublicationSafetyEvent" (
  "id" TEXT PRIMARY KEY,
  "versionId" TEXT NOT NULL REFERENCES "PublicationSafetyState"("versionId") ON DELETE RESTRICT ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL, "suspended" BOOLEAN NOT NULL,
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationSafetyEvent_valid" CHECK ("revision" > 0 AND length(btrim("reason")) BETWEEN 1 AND 2000)
);
CREATE UNIQUE INDEX "PublicationSafetyEvent_versionId_revision_key" ON "PublicationSafetyEvent"("versionId", "revision");
CREATE INDEX "PublicationSafetyEvent_operatorId_createdAt_idx" ON "PublicationSafetyEvent"("operatorId", "createdAt");

CREATE FUNCTION "listing_metadata"(row_value "MarketplaceListing") RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('rootSubmissionId', row_value."rootSubmissionId", 'authorId', row_value."authorId",
    'versionId', row_value."versionId", 'slug', row_value."slug", 'title', row_value."title", 'description', row_value."description",
    'categoryId', row_value."categoryId", 'tags', row_value."tags", 'physicalEnabled', row_value."physicalEnabled",
    'digitalEnabled', row_value."digitalEnabled", 'coverMediaId', row_value."coverMediaId", 'previewMediaId', row_value."previewMediaId");
$$;

CREATE FUNCTION "check_marketplace_listing"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Commercial listing history is retained'; END IF;
  IF TG_OP = 'INSERT' AND (NEW."status" <> 'DRAFT' OR NEW."revision" <> 1) THEN
    RAISE EXCEPTION 'Listings begin as private drafts';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF NEW."id" <> OLD."id" OR NEW."rootSubmissionId" <> OLD."rootSubmissionId" OR NEW."authorId" <> OLD."authorId"
      OR NEW."slug" <> OLD."slug" OR NEW."createdAt" <> OLD."createdAt" THEN RAISE EXCEPTION 'Listing identity is immutable'; END IF;
    IF NEW."revision" NOT IN (OLD."revision", OLD."revision" + 1) THEN RAISE EXCEPTION 'Invalid listing revision'; END IF;
    IF "listing_metadata"(NEW) IS DISTINCT FROM "listing_metadata"(OLD) OR NEW."revision" <> OLD."revision" THEN
      IF NEW."status" <> 'DRAFT' OR NEW."revision" <> OLD."revision" + 1 THEN RAISE EXCEPTION 'Changed metadata requires a new draft revision'; END IF;
    END IF;
    IF OLD."status" = 'DISABLED' AND NEW."status" <> 'DISABLED' AND NOT EXISTS (
      SELECT 1 FROM "ListingReview" WHERE "listingId" = OLD."id" AND "listingRevision" = OLD."revision" AND "decision" = 'RETURN_TO_DRAFT'
    ) THEN RAISE EXCEPTION 'Disabled listings require administrator release'; END IF;
    IF NEW."status" = 'ACTIVE' AND OLD."status" NOT IN ('PENDING_REVIEW', 'ACTIVE') THEN RAISE EXCEPTION 'Approval requires pending review'; END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "PublicationVersion" WHERE "id" = NEW."versionId" AND "rootSubmissionId" = NEW."rootSubmissionId"
      AND "authorId" = NEW."authorId") THEN RAISE EXCEPTION 'Listing edition must belong to its author and root'; END IF;
  IF NEW."coverMediaId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "PublicationPublicMedia" WHERE "id" = NEW."coverMediaId"
    AND "versionId" = NEW."versionId" AND "kind" = 'COVER') THEN RAISE EXCEPTION 'Invalid cover identity'; END IF;
  IF NEW."previewMediaId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "PublicationPublicMedia" WHERE "id" = NEW."previewMediaId"
    AND "versionId" = NEW."versionId" AND "kind" = 'PREVIEW') THEN RAISE EXCEPTION 'Invalid preview identity'; END IF;
  IF NEW."status" IN ('PENDING_REVIEW', 'ACTIVE') AND (NOT (NEW."physicalEnabled" OR NEW."digitalEnabled") OR NEW."coverMediaId" IS NULL
      OR NOT EXISTS (SELECT 1 FROM "PublicationQualification" WHERE "versionId" = NEW."versionId")
      OR EXISTS (SELECT 1 FROM "PublicationSafetyState" WHERE "versionId" = NEW."versionId" AND "suspended")
      OR NOT EXISTS (SELECT 1 FROM "Category" WHERE "id" = NEW."categoryId" AND "enabled")
      OR NOT EXISTS (SELECT 1 FROM "RightsAcceptance" WHERE "listingId" = NEW."id" AND "listingRevision" = NEW."revision"
        AND "versionId" = NEW."versionId" AND "authorId" = NEW."authorId")) THEN RAISE EXCEPTION 'Listing is not qualified or consented'; END IF;
  IF NEW."status" = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM "ListingReview" r JOIN "RightsAcceptance" a ON a."id" = r."rightsAcceptanceId"
    WHERE r."listingId" = NEW."id" AND r."listingRevision" = NEW."revision" AND r."versionId" = NEW."versionId" AND r."decision" = 'APPROVE'
      AND r."metadataSnapshot" = "listing_metadata"(NEW) AND a."metadataDigest" = r."metadataDigest") THEN
    RAISE EXCEPTION 'Active listing requires exact administrator review';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceListing_guard" BEFORE INSERT OR UPDATE OR DELETE ON "MarketplaceListing" FOR EACH ROW EXECUTE FUNCTION "check_marketplace_listing"();

CREATE FUNCTION "check_listing_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE listing "MarketplaceListing"%ROWTYPE;
BEGIN
  SELECT * INTO listing FROM "MarketplaceListing" WHERE "id" = NEW."listingId" FOR UPDATE;
  IF listing."versionId" IS DISTINCT FROM NEW."versionId" OR listing."revision" IS DISTINCT FROM NEW."listingRevision" THEN
    RAISE EXCEPTION 'Evidence must match current listing revision'; END IF;
  IF TG_TABLE_NAME = 'RightsAcceptance' THEN
    IF listing."authorId" <> NEW."authorId" OR listing."status" <> 'DRAFT' THEN RAISE EXCEPTION 'Only the author may consent to the draft'; END IF;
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
CREATE TRIGGER "RightsAcceptance_guard" BEFORE INSERT ON "RightsAcceptance" FOR EACH ROW EXECUTE FUNCTION "check_listing_evidence"();
CREATE TRIGGER "ListingReview_guard" BEFORE INSERT ON "ListingReview" FOR EACH ROW EXECUTE FUNCTION "check_listing_evidence"();

CREATE FUNCTION "check_commercial_admin_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE operator_id TEXT;
BEGIN
  operator_id := CASE TG_TABLE_NAME WHEN 'RightsPolicy' THEN to_jsonb(NEW)->>'approvedById'
    WHEN 'PublicationPublicMedia' THEN to_jsonb(NEW)->>'createdById' ELSE to_jsonb(NEW)->>'operatorId' END;
  PERFORM 1 FROM "User" WHERE "id" = operator_id AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current administrator required'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "RightsPolicy_admin" BEFORE INSERT ON "RightsPolicy" FOR EACH ROW EXECUTE FUNCTION "check_commercial_admin_evidence"();
CREATE TRIGGER "PublicationPublicMedia_admin" BEFORE INSERT ON "PublicationPublicMedia" FOR EACH ROW EXECUTE FUNCTION "check_commercial_admin_evidence"();
CREATE TRIGGER "PublicationSafetyEvent_admin" BEFORE INSERT ON "PublicationSafetyEvent" FOR EACH ROW EXECUTE FUNCTION "check_commercial_admin_evidence"();
CREATE TRIGGER "RightsPolicy_immutable" BEFORE UPDATE OR DELETE ON "RightsPolicy" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "RightsAcceptance_immutable" BEFORE UPDATE OR DELETE ON "RightsAcceptance" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ListingReview_immutable" BEFORE UPDATE OR DELETE ON "ListingReview" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "PublicationPublicMedia_immutable" BEFORE UPDATE OR DELETE ON "PublicationPublicMedia" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "PublicationSafetyEvent_immutable" BEFORE UPDATE OR DELETE ON "PublicationSafetyEvent" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "check_publication_safety"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Publication safety history is retained'; END IF;
  IF TG_OP = 'INSERT' AND (NEW."suspended" OR NEW."revision" <> 0) THEN RAISE EXCEPTION 'Safety state must begin without a hold'; END IF;
  IF TG_OP = 'UPDATE' AND (NEW."versionId" <> OLD."versionId" OR NEW."revision" <> OLD."revision" + 1) THEN
    RAISE EXCEPTION 'Safety changes require a new revision'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PublicationSafetyState_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PublicationSafetyState" FOR EACH ROW EXECUTE FUNCTION "check_publication_safety"();
CREATE FUNCTION "require_publication_safety_event"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."revision" > 0 AND NOT EXISTS (SELECT 1 FROM "PublicationSafetyEvent" WHERE "versionId" = NEW."versionId"
    AND "revision" = NEW."revision" AND "suspended" = NEW."suspended") THEN RAISE EXCEPTION 'Safety changes require retained audit evidence'; END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "PublicationSafetyState_audit" AFTER INSERT OR UPDATE ON "PublicationSafetyState"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_publication_safety_event"();

COMMIT;
