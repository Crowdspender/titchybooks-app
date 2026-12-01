BEGIN;

ALTER TABLE "PublicationArtifact" ADD CONSTRAINT "PublicationArtifact_retained_namespace" CHECK (
  "storageKey" LIKE 'publications/' || "versionId" || '/%' AND right("storageKey", 64) = "sha256"
);
ALTER TABLE "PublicationSourceReference" ADD CONSTRAINT "PublicationSourceReference_retained_namespace" CHECK (
  "storageKey" LIKE 'publications/' || "versionId" || '/%' AND right("storageKey", 64) = "sha256"
);
ALTER TABLE "PublicationArtifact" ADD CONSTRAINT "PublicationArtifact_page_count" CHECK (
  ("kind" = 'PRINT' AND "pageCount" = 1) OR ("kind" = 'READING' AND "pageCount" = 8) OR "kind" IN ('COVER', 'PREVIEW')
);

CREATE OR REPLACE FUNCTION "check_publication_qualification"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE publication "PublicationVersion"%ROWTYPE;
BEGIN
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

CREATE OR REPLACE FUNCTION "check_publication_root"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(741001, 1);
  IF TG_OP = 'UPDATE' AND (NEW."rootSubmissionId" IS DISTINCT FROM OLD."rootSubmissionId" OR
      ((NEW."userId" IS DISTINCT FROM OLD."userId" OR NEW."isTemplate" IS DISTINCT FROM OLD."isTemplate") AND EXISTS (
        SELECT 1 FROM "PublicationVersion" WHERE "rootSubmissionId" = OLD."id" OR "sourceSubmissionId" = OLD."id"))) THEN
    RAISE EXCEPTION 'Publication root and registered author identity are immutable';
  END IF;
  IF NEW."rootSubmissionId" IS NOT NULL AND (NEW."rootSubmissionId" = NEW."id" OR NEW."isTemplate" OR NOT EXISTS (
    SELECT 1 FROM "Submission" WHERE "id" = NEW."rootSubmissionId" AND "userId" = NEW."userId" AND "rootSubmissionId" IS NULL AND NOT "isTemplate"
  )) THEN RAISE EXCEPTION 'Revised editions require an independent root owned by the same author'; END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER "Submission_publication_root" ON "Submission";
CREATE TRIGGER "Submission_publication_root" BEFORE INSERT OR UPDATE OF "rootSubmissionId", "userId", "isTemplate" ON "Submission" FOR EACH ROW EXECUTE FUNCTION "check_publication_root"();

COMMIT;
