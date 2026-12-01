BEGIN;

CREATE TYPE "PublicationApprovalKind" AS ENUM ('MANUAL', 'AI', 'IMPORTED_UNKNOWN');
CREATE TYPE "PublicationArtifactKind" AS ENUM ('PRINT', 'READING', 'COVER', 'PREVIEW');
ALTER TABLE "Submission" ADD COLUMN "rootSubmissionId" TEXT;
ALTER TABLE "Submission" ADD CONSTRAINT "Submission_rootSubmissionId_fkey" FOREIGN KEY ("rootSubmissionId") REFERENCES "Submission"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "Submission_rootSubmissionId_idx" ON "Submission"("rootSubmissionId");

CREATE TABLE "PublicationVersion" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "rootSubmissionId" TEXT NOT NULL,
  "sourceSubmissionId" TEXT NOT NULL,
  "sourceRevision" INTEGER NOT NULL CHECK ("sourceRevision" >= 0),
  "edition" INTEGER NOT NULL CHECK ("edition" > 0),
  "authorId" TEXT NOT NULL,
  "titleSnapshot" TEXT,
  "authorNameSnapshot" TEXT,
  "approvalKind" "PublicationApprovalKind" NOT NULL,
  "approvedAt" TIMESTAMPTZ(3),
  "approvedById" TEXT,
  "approvalEvidence" JSONB,
  "renderJobId" TEXT,
  "renderInput" JSONB,
  "sourceSnapshot" JSONB NOT NULL CHECK (jsonb_typeof("sourceSnapshot") = 'object'),
  "sourceManifest" JSONB,
  "printSourceKey" TEXT NOT NULL CHECK (length("printSourceKey") > 0),
  "readingSourceKey" TEXT,
  "sourceDigest" TEXT NOT NULL CHECK ("sourceDigest" ~ '^[0-9a-f]{64}$'),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationVersion_approval_provenance" CHECK (
    ("approvalKind" = 'IMPORTED_UNKNOWN' AND "approvedAt" IS NULL AND "approvedById" IS NULL AND "approvalEvidence" IS NULL) OR
    ("approvalKind" = 'MANUAL' AND "approvedAt" IS NOT NULL AND "approvedById" IS NOT NULL) OR
    ("approvalKind" = 'AI' AND "approvedAt" IS NOT NULL AND "approvedById" IS NULL AND "approvalEvidence" IS NOT NULL)
  ),
  CONSTRAINT "PublicationVersion_rootSubmissionId_fkey" FOREIGN KEY ("rootSubmissionId") REFERENCES "Submission"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PublicationVersion_sourceSubmissionId_fkey" FOREIGN KEY ("sourceSubmissionId") REFERENCES "Submission"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PublicationVersion_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PublicationVersion_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PublicationVersion_rootSubmissionId_edition_key" ON "PublicationVersion"("rootSubmissionId", "edition");
CREATE UNIQUE INDEX "PublicationVersion_sourceSubmissionId_sourceRevision_key" ON "PublicationVersion"("sourceSubmissionId", "sourceRevision");
CREATE INDEX "PublicationVersion_authorId_createdAt_idx" ON "PublicationVersion"("authorId", "createdAt");
CREATE INDEX "PublicationVersion_approvedById_idx" ON "PublicationVersion"("approvedById");
CREATE INDEX "PublicationVersion_renderJobId_idx" ON "PublicationVersion"("renderJobId");

CREATE TABLE "PublicationArtifact" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "versionId" TEXT NOT NULL,
  "kind" "PublicationArtifactKind" NOT NULL,
  "storageKey" TEXT NOT NULL CHECK (length("storageKey") > 0),
  "storageVersionId" TEXT,
  "sha256" TEXT NOT NULL CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  "byteLength" INTEGER NOT NULL CHECK ("byteLength" BETWEEN 1 AND 67108864),
  "contentType" TEXT NOT NULL,
  "pageCount" INTEGER,
  "widthPt" DOUBLE PRECISION,
  "heightPt" DOUBLE PRECISION,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationArtifact_geometry" CHECK (
    ("kind" IN ('PRINT', 'READING') AND "contentType" = 'application/pdf' AND "pageCount" IS NOT NULL AND "pageCount" > 0 AND
      "widthPt" IS NOT NULL AND "widthPt" > 0 AND "widthPt" < 10000 AND "heightPt" IS NOT NULL AND "heightPt" > 0 AND "heightPt" < 10000) OR
    ("kind" IN ('COVER', 'PREVIEW') AND "contentType" IN ('image/png', 'image/jpeg', 'image/webp'))
  ),
  CONSTRAINT "PublicationArtifact_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PublicationArtifact_storageKey_key" ON "PublicationArtifact"("storageKey");
CREATE UNIQUE INDEX "PublicationArtifact_versionId_kind_key" ON "PublicationArtifact"("versionId", "kind");

CREATE TABLE "PublicationSourceReference" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "versionId" TEXT NOT NULL,
  "assetId" TEXT,
  "sourceKey" TEXT NOT NULL CHECK (length("sourceKey") > 0),
  "storageKey" TEXT NOT NULL CHECK (length("storageKey") > 0),
  "storageVersionId" TEXT,
  "sha256" TEXT NOT NULL CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
  "byteLength" INTEGER NOT NULL CHECK ("byteLength" BETWEEN 1 AND 20971520),
  "contentType" TEXT NOT NULL CHECK (length("contentType") > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationSourceReference_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PublicationSourceReference_assetId_fkey" FOREIGN KEY ("assetId") REFERENCES "Asset"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "PublicationSourceReference_storageKey_key" ON "PublicationSourceReference"("storageKey");
CREATE UNIQUE INDEX "PublicationSourceReference_versionId_sourceKey_key" ON "PublicationSourceReference"("versionId", "sourceKey");
CREATE INDEX "PublicationSourceReference_assetId_idx" ON "PublicationSourceReference"("assetId");
CREATE INDEX "PublicationSourceReference_sourceKey_idx" ON "PublicationSourceReference"("sourceKey");

CREATE TABLE "PublicationQualification" (
  "versionId" TEXT NOT NULL PRIMARY KEY,
  "sourceDigest" TEXT NOT NULL CHECK ("sourceDigest" ~ '^[0-9a-f]{64}$'),
  "printProfile" TEXT NOT NULL CHECK (length(btrim("printProfile")) BETWEEN 1 AND 200),
  "renderer" TEXT CHECK ("renderer" IN ('raster', 'vector')),
  "qualifiedById" TEXT NOT NULL,
  "evidenceReference" TEXT NOT NULL CHECK (length(btrim("evidenceReference")) BETWEEN 1 AND 2000),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PublicationQualification_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "PublicationQualification_qualifiedById_fkey" FOREIGN KEY ("qualifiedById") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PublicationQualification_qualifiedById_idx" ON "PublicationQualification"("qualifiedById");

CREATE FUNCTION "check_publication_root"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(741001, 1);
  IF TG_OP = 'UPDATE' AND (NEW."rootSubmissionId" IS DISTINCT FROM OLD."rootSubmissionId" OR
      (NEW."userId" IS DISTINCT FROM OLD."userId" AND EXISTS (
        SELECT 1 FROM "PublicationVersion" WHERE "rootSubmissionId" = OLD."id" OR "sourceSubmissionId" = OLD."id"))) THEN
    RAISE EXCEPTION 'Publication root and registered author identity are immutable';
  END IF;
  IF NEW."rootSubmissionId" IS NOT NULL AND (NEW."rootSubmissionId" = NEW."id" OR NEW."isTemplate" OR NOT EXISTS (
    SELECT 1 FROM "Submission" WHERE "id" = NEW."rootSubmissionId" AND "userId" = NEW."userId" AND "rootSubmissionId" IS NULL AND NOT "isTemplate"
  )) THEN RAISE EXCEPTION 'Revised editions require an independent root owned by the same author'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Submission_publication_root" BEFORE INSERT OR UPDATE OF "rootSubmissionId", "userId" ON "Submission" FOR EACH ROW EXECUTE FUNCTION "check_publication_root"();

CREATE FUNCTION "check_publication_version"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'Publication versions are immutable'; END IF;
  PERFORM pg_advisory_xact_lock(741001, 1);
  IF NOT EXISTS (SELECT 1 FROM "Submission" s JOIN "Submission" r ON r."id" = NEW."rootSubmissionId"
    WHERE s."id" = NEW."sourceSubmissionId" AND s."revision" = NEW."sourceRevision" AND s."status" = 'APPROVED'
      AND NOT s."isTemplate" AND NOT r."isTemplate" AND r."rootSubmissionId" IS NULL
      AND s."userId" = NEW."authorId" AND r."userId" = NEW."authorId"
      AND COALESCE(s."rootSubmissionId", s."id") = r."id"
      AND s."pdfS3Key" = NEW."printSourceKey" AND s."readingPdfS3Key" IS NOT DISTINCT FROM NEW."readingSourceKey") THEN
    RAISE EXCEPTION 'Publication identity must match the approved source revision and author';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PublicationVersion_identity" BEFORE INSERT OR UPDATE ON "PublicationVersion" FOR EACH ROW EXECUTE FUNCTION "check_publication_version"();

CREATE FUNCTION "protect_publication_descriptor"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target TEXT;
BEGIN
  target := CASE WHEN TG_OP = 'DELETE' THEN OLD."versionId" ELSE NEW."versionId" END;
  PERFORM 1 FROM "PublicationVersion" WHERE "id" = target FOR UPDATE;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'Publication descriptors are immutable'; END IF;
  IF EXISTS (SELECT 1 FROM "PublicationQualification" WHERE "versionId" = target) THEN
    RAISE EXCEPTION 'Qualified publication descriptors are sealed';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PublicationArtifact_sealed" BEFORE INSERT OR UPDATE OR DELETE ON "PublicationArtifact" FOR EACH ROW EXECUTE FUNCTION "protect_publication_descriptor"();
CREATE TRIGGER "PublicationSourceReference_sealed" BEFORE INSERT OR UPDATE OR DELETE ON "PublicationSourceReference" FOR EACH ROW EXECUTE FUNCTION "protect_publication_descriptor"();

CREATE FUNCTION "check_publication_qualification"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE publication "PublicationVersion"%ROWTYPE;
BEGIN
  SELECT * INTO publication FROM "PublicationVersion" WHERE "id" = NEW."versionId" FOR UPDATE;
  IF publication."sourceDigest" IS DISTINCT FROM NEW."sourceDigest" OR
    jsonb_typeof(publication."sourceSnapshot"->'sources') IS DISTINCT FROM 'array' OR
    NOT EXISTS (SELECT 1 FROM "PublicationArtifact" WHERE "versionId" = NEW."versionId" AND "kind" = 'PRINT') OR
    (publication."readingSourceKey" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "PublicationArtifact" WHERE "versionId" = NEW."versionId" AND "kind" = 'READING')) OR
    (SELECT count(*) FROM "PublicationSourceReference" WHERE "versionId" = NEW."versionId") <> jsonb_array_length(publication."sourceSnapshot"->'sources') OR
    EXISTS (SELECT 1 FROM jsonb_array_elements(publication."sourceSnapshot"->'sources') s WHERE NOT EXISTS (
      SELECT 1 FROM "PublicationSourceReference" r WHERE r."versionId" = NEW."versionId" AND r."sourceKey" = s->>'sourceKey'
        AND r."assetId" IS NOT DISTINCT FROM s->>'assetId'
    )) THEN RAISE EXCEPTION 'Qualification requires the complete exact retained publication'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PublicationQualification_complete" BEFORE INSERT ON "PublicationQualification" FOR EACH ROW EXECUTE FUNCTION "check_publication_qualification"();
CREATE TRIGGER "PublicationQualification_immutable" BEFORE UPDATE OR DELETE ON "PublicationQualification" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;
