BEGIN;

-- Descriptor writes and qualification must update the same row. Under
-- Repeatable Read, a writer whose snapshot predates the seal then receives a
-- serialization failure instead of deleting descriptors from a sealed edition.
ALTER TABLE "PublicationVersion" ADD COLUMN "descriptorRevision" INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION "check_publication_version"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND (
    to_jsonb(NEW) - 'descriptorRevision' IS DISTINCT FROM to_jsonb(OLD) - 'descriptorRevision'
  ) THEN RAISE EXCEPTION 'Publication versions are immutable'; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM pg_advisory_xact_lock(741001, 1);
    IF NOT EXISTS (SELECT 1 FROM "Submission" s JOIN "Submission" r ON r."id" = NEW."rootSubmissionId"
      WHERE s."id" = NEW."sourceSubmissionId" AND s."revision" = NEW."sourceRevision" AND s."status" = 'APPROVED'
        AND NOT s."isTemplate" AND NOT r."isTemplate" AND r."rootSubmissionId" IS NULL
        AND s."userId" = NEW."authorId" AND r."userId" = NEW."authorId"
        AND COALESCE(s."rootSubmissionId", s."id") = r."id"
        AND s."pdfS3Key" = NEW."printSourceKey" AND s."readingPdfS3Key" IS NOT DISTINCT FROM NEW."readingSourceKey") THEN
      RAISE EXCEPTION 'Publication identity must match the approved source revision and author';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "protect_publication_descriptor"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target TEXT;
BEGIN
  target := CASE WHEN TG_OP = 'DELETE' THEN OLD."versionId" ELSE NEW."versionId" END;
  UPDATE "PublicationVersion" SET "descriptorRevision" = "descriptorRevision" + 1 WHERE "id" = target;
  IF NOT FOUND THEN RAISE EXCEPTION 'Publication descriptor requires a registered version'; END IF;
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'Publication descriptors are immutable'; END IF;
  IF EXISTS (SELECT 1 FROM "PublicationQualification" WHERE "versionId" = target) THEN
    RAISE EXCEPTION 'Qualified publication descriptors are sealed';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "check_publication_qualification"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE publication "PublicationVersion"%ROWTYPE;
BEGIN
  UPDATE "PublicationVersion" SET "descriptorRevision" = "descriptorRevision" + 1 WHERE "id" = NEW."versionId";
  IF NOT FOUND THEN RAISE EXCEPTION 'Qualification requires a registered version'; END IF;
  SELECT * INTO publication FROM "PublicationVersion" WHERE "id" = NEW."versionId" FOR UPDATE;
  IF publication."sourceDigest" IS DISTINCT FROM NEW."sourceDigest" OR
    publication."sourceSnapshot"->'sourcesComplete' IS DISTINCT FROM 'true'::jsonb OR
    jsonb_typeof(publication."sourceSnapshot"->'sources') IS DISTINCT FROM 'array' OR
    NOT EXISTS (SELECT 1 FROM "PublicationArtifact" WHERE "versionId" = NEW."versionId" AND "kind" = 'PRINT') OR
    ((publication."readingSourceKey" IS NOT NULL) IS DISTINCT FROM
      EXISTS (SELECT 1 FROM "PublicationArtifact" WHERE "versionId" = NEW."versionId" AND "kind" = 'READING')) OR
    (SELECT count(*) FROM "PublicationSourceReference" WHERE "versionId" = NEW."versionId") <> jsonb_array_length(publication."sourceSnapshot"->'sources') OR
    EXISTS (SELECT 1 FROM jsonb_array_elements(publication."sourceSnapshot"->'sources') s WHERE NOT EXISTS (
      SELECT 1 FROM "PublicationSourceReference" r WHERE r."versionId" = NEW."versionId" AND r."sourceKey" = s->>'sourceKey'
        AND r."assetId" IS NOT DISTINCT FROM s->>'assetId' AND r."contentType" = s->>'contentType'
    )) THEN RAISE EXCEPTION 'Qualification requires the complete exact retained publication'; END IF;
  RETURN NEW;
END;
$$;

COMMIT;
