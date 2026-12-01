BEGIN;

-- Branch on the relation before referencing fields that exist only on event rows.
-- Request and event triggers intentionally share one exact-authorization guard.
CREATE OR REPLACE FUNCTION "guard_reprint_download_binding"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  request "ProductionDownloadRequest";
  approval_row "ReprintAuthorization";
  verified_observation BOOLEAN := false;
BEGIN
  IF TG_TABLE_NAME = 'ProductionDownloadRequest' THEN
    request := NEW;
  ELSIF TG_TABLE_NAME = 'ProductionDownloadEvent' THEN
    SELECT * INTO request FROM "ProductionDownloadRequest" WHERE "id" = NEW."requestId";
    verified_observation := NEW."outcome" IN ('HEAD_VERIFIED','STREAM_STARTED','SOURCE_VERIFIED');
  ELSE
    RAISE EXCEPTION 'Unsupported replacement download audit relation';
  END IF;

  IF request."requestedReprintId" IS NOT NULL THEN
    IF request."itemId" IS NOT NULL AND request."reprintAuthorizationId" IS NULL THEN
      RAISE EXCEPTION 'Replacement artifact audit requires its authorization binding';
    END IF;
    IF request."reprintAuthorizationId" IS NOT NULL THEN
      SELECT * INTO approval_row FROM "ReprintAuthorization" WHERE "id" = request."reprintAuthorizationId";
      IF approval_row."id" IS NULL
        OR request."requestedReprintId" IS DISTINCT FROM approval_row."id"
        OR approval_row."itemId" IS DISTINCT FROM request."itemId"
        OR approval_row."printArtifactId" IS DISTINCT FROM request."artifactId" THEN
        RAISE EXCEPTION 'Replacement artifact audit must match the exact approved original artifact';
      END IF;
      IF verified_observation AND NOT "marketplace_reprint_transfer_eligible"(approval_row."id") THEN
        RAISE EXCEPTION 'Replacement artifact observation requires fresh eligibility for the approved authorization';
      END IF;
    ELSIF verified_observation THEN
      RAISE EXCEPTION 'Replacement artifact observation requires an approved authorization';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMIT;
