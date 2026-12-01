BEGIN;

-- Additive delivery observations only: no backfill or commerce activation.
CREATE TABLE "PurchasedDownloadRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestedEntitlementId" TEXT NOT NULL,
  "entitlementId" TEXT REFERENCES "DownloadEntitlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "artifactId" TEXT REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "kind" "PublicationArtifactKind" NOT NULL,
  "method" TEXT NOT NULL,
  "ipHash" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PurchasedDownloadRequest_terms" CHECK (
    "method" IN ('GET', 'HEAD') AND "kind" IN ('PRINT', 'READING')
    AND length("requestedEntitlementId") BETWEEN 1 AND 128
    AND "ipHash" ~ '^[a-f0-9]{64}$'
    AND ("artifactId" IS NULL OR "entitlementId" IS NOT NULL))
);
CREATE INDEX "PurchasedDownloadRequest_actorId_createdAt_idx" ON "PurchasedDownloadRequest"("actorId", "createdAt");
CREATE INDEX "PurchasedDownloadRequest_entitlementId_createdAt_idx" ON "PurchasedDownloadRequest"("entitlementId", "createdAt");
CREATE INDEX "PurchasedDownloadRequest_artifactId_idx" ON "PurchasedDownloadRequest"("artifactId");

CREATE TABLE "PurchasedDownloadEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "requestId" TEXT NOT NULL REFERENCES "PurchasedDownloadRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PurchasedDownloadEvent_outcome" CHECK ("outcome" IN
    ('DENIED', 'RATE_LIMITED', 'HEAD_VERIFIED', 'STREAM_STARTED', 'SOURCE_VERIFIED', 'FAILED', 'CANCELED'))
);
CREATE UNIQUE INDEX "PurchasedDownloadEvent_requestId_outcome_key" ON "PurchasedDownloadEvent"("requestId", "outcome");
-- A missing terminal observation is unknown, never implied success. SOURCE_VERIFIED
-- observes the server's bytes/checksum only, not browser delivery or a saved file.
CREATE UNIQUE INDEX "PurchasedDownloadEvent_one_terminal" ON "PurchasedDownloadEvent"("requestId")
  WHERE "outcome" <> 'STREAM_STARTED';
CREATE TRIGGER "PurchasedDownloadRequest_append_only" BEFORE UPDATE OR DELETE ON "PurchasedDownloadRequest"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "PurchasedDownloadEvent_append_only" BEFORE UPDATE OR DELETE ON "PurchasedDownloadEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "guard_purchased_download_audit"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE grant_row "DownloadEntitlement"; request_row "PurchasedDownloadRequest"; expected_artifact TEXT;
BEGIN
  IF TG_TABLE_NAME = 'PurchasedDownloadRequest' THEN
    IF NEW."entitlementId" IS NOT NULL THEN
      SELECT * INTO grant_row FROM "DownloadEntitlement" WHERE "id" = NEW."entitlementId";
      expected_artifact := CASE WHEN NEW."kind" = 'PRINT' THEN grant_row."printArtifactId" ELSE grant_row."readingArtifactId" END;
      IF grant_row."id" IS NULL OR NEW."requestedEntitlementId" IS DISTINCT FROM grant_row."id"
        OR NEW."actorId" IS DISTINCT FROM grant_row."buyerId"
        OR NEW."artifactId" IS DISTINCT FROM expected_artifact THEN
        RAISE EXCEPTION 'Download audit must match purchaser and exact entitled file';
      END IF;
    END IF;
  ELSE
    -- Serializes start/terminal observations; never locks through storage I/O.
    SELECT * INTO request_row FROM "PurchasedDownloadRequest" WHERE "id" = NEW."requestId" FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Download event requires a request'; END IF;
    IF NEW."outcome" IN ('HEAD_VERIFIED', 'STREAM_STARTED', 'SOURCE_VERIFIED') THEN
      IF request_row."entitlementId" IS NULL OR request_row."artifactId" IS NULL
        OR (NEW."outcome" = 'HEAD_VERIFIED' AND request_row."method" <> 'HEAD')
        OR (NEW."outcome" <> 'HEAD_VERIFIED' AND request_row."method" <> 'GET')
        OR (NEW."outcome" = 'SOURCE_VERIFIED' AND NOT EXISTS
          (SELECT 1 FROM "PurchasedDownloadEvent" WHERE "requestId" = NEW."requestId" AND "outcome" = 'STREAM_STARTED')) THEN
        RAISE EXCEPTION 'Download observation requires exact authorized request and valid phase';
      END IF;
    END IF;
    IF NEW."outcome" = 'STREAM_STARTED' AND EXISTS
      (SELECT 1 FROM "PurchasedDownloadEvent" WHERE "requestId" = NEW."requestId" AND "outcome" <> 'STREAM_STARTED') THEN
      RAISE EXCEPTION 'A terminal request cannot start a stream';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PurchasedDownloadRequest_identity" BEFORE INSERT ON "PurchasedDownloadRequest"
  FOR EACH ROW EXECUTE FUNCTION "guard_purchased_download_audit"();
CREATE TRIGGER "PurchasedDownloadEvent_phase" BEFORE INSERT ON "PurchasedDownloadEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_purchased_download_audit"();

COMMIT;
