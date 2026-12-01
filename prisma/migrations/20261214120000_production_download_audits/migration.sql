BEGIN;

-- Additive exact-file observations only. No claims, quantities, financial postings, or activation.
CREATE TABLE "ProductionDownloadRequest" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "requestedJobId" TEXT NOT NULL,
  "requestedItemId" TEXT NOT NULL,
  "jobId" TEXT REFERENCES "FulfillmentJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "itemId" TEXT REFERENCES "FulfillmentItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "artifactId" TEXT REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "method" TEXT NOT NULL,
  "ipHash" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductionDownloadRequest_terms" CHECK (
    "method" IN ('GET', 'HEAD') AND "ipHash" ~ '^[a-f0-9]{64}$'
    AND "requestedJobId" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND "requestedItemId" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'INTEGRATION' AND "actorId" IS NULL) OR ("authority" = 'ADMIN' AND "actorId" IS NOT NULL))
    AND (("jobId" IS NULL AND "itemId" IS NULL AND "artifactId" IS NULL)
      OR ("jobId" IS NOT NULL AND "itemId" IS NOT NULL AND "artifactId" IS NOT NULL)))
);
CREATE INDEX "ProductionDownloadRequest_actorId_createdAt_idx" ON "ProductionDownloadRequest"("actorId", "createdAt");
CREATE INDEX "ProductionDownloadRequest_jobId_createdAt_idx" ON "ProductionDownloadRequest"("jobId", "createdAt");
CREATE INDEX "ProductionDownloadRequest_itemId_createdAt_idx" ON "ProductionDownloadRequest"("itemId", "createdAt");
CREATE INDEX "ProductionDownloadRequest_artifactId_idx" ON "ProductionDownloadRequest"("artifactId");

CREATE TABLE "ProductionDownloadEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "requestId" TEXT NOT NULL REFERENCES "ProductionDownloadRequest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "outcome" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductionDownloadEvent_outcome" CHECK ("outcome" IN
    ('DENIED', 'RATE_LIMITED', 'HEAD_VERIFIED', 'STREAM_STARTED', 'SOURCE_VERIFIED', 'FAILED', 'CANCELED'))
);
CREATE UNIQUE INDEX "ProductionDownloadEvent_requestId_outcome_key" ON "ProductionDownloadEvent"("requestId", "outcome");
-- SOURCE_VERIFIED observes server bytes/checksum, not a client save or printed/delivered copies.
CREATE UNIQUE INDEX "ProductionDownloadEvent_one_terminal" ON "ProductionDownloadEvent"("requestId") WHERE "outcome" <> 'STREAM_STARTED';
CREATE TRIGGER "ProductionDownloadRequest_append_only" BEFORE UPDATE OR DELETE ON "ProductionDownloadRequest"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ProductionDownloadEvent_append_only" BEFORE UPDATE OR DELETE ON "ProductionDownloadEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "marketplace_production_transfer_eligible"(item_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "FulfillmentItem" f JOIN "FulfillmentJob" j ON j."id" = f."jobId"
    WHERE f."id" = item_id AND "marketplace_finance_payment_clean"(j."orderId")
      AND NOT EXISTS (SELECT 1 FROM "Refund" q WHERE q."orderId" = j."orderId"
        AND NOT EXISTS (SELECT 1 FROM "RefundResolution" r WHERE r."refundId" = q."id"))
      AND NOT EXISTS (SELECT 1 FROM "DisputeLoss" l WHERE l."orderId" = j."orderId")
      AND NOT EXISTS (SELECT 1 FROM "PaymentEvent" e WHERE e."orderId" = j."orderId"
        AND e."source" = 'SIGNED_WEBHOOK' AND e."status" <> 'PROCESSED')
      AND NOT EXISTS (SELECT 1 FROM "OrderItem" i JOIN "PublicationSafetyState" s ON s."versionId" = i."versionId"
        WHERE i."orderId" = j."orderId" AND s."suspended")
      AND f."quantity" > (SELECT COALESCE(sum(a."canceledQuantity"),0) FROM "RefundAllocation" a
        JOIN "RefundResolution" r ON r."refundId" = a."refundId" AND r."status" = 'SUCCEEDED'
        WHERE a."orderItemId" = f."orderItemId"));
$$;

CREATE FUNCTION "guard_production_download_audit"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item_row "FulfillmentItem"; request_row "ProductionDownloadRequest";
BEGIN
  IF TG_TABLE_NAME = 'ProductionDownloadRequest' THEN
    IF NEW."itemId" IS NOT NULL THEN
      SELECT * INTO item_row FROM "FulfillmentItem" WHERE "id" = NEW."itemId";
      IF item_row."id" IS NULL OR NEW."requestedJobId" IS DISTINCT FROM item_row."jobId"
        OR NEW."jobId" IS DISTINCT FROM item_row."jobId" OR NEW."requestedItemId" IS DISTINCT FROM item_row."id"
        OR NEW."artifactId" IS DISTINCT FROM item_row."printArtifactId" THEN
        RAISE EXCEPTION 'Production audit must match the exact sold physical file';
      END IF;
      IF NEW."authority" = 'ADMIN' AND NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = NEW."actorId" AND "role" = 'ADMIN') THEN
        RAISE EXCEPTION 'Production audit requires a current administrator';
      END IF;
    END IF;
  ELSE
    -- Serialize phases without holding a transaction through storage I/O.
    SELECT * INTO request_row FROM "ProductionDownloadRequest" WHERE "id" = NEW."requestId" FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Production event requires a request'; END IF;
    IF NEW."outcome" IN ('HEAD_VERIFIED', 'STREAM_STARTED', 'SOURCE_VERIFIED') THEN
      IF request_row."itemId" IS NULL OR NOT "marketplace_production_transfer_eligible"(request_row."itemId")
        OR (request_row."authority" = 'ADMIN' AND NOT EXISTS (SELECT 1 FROM "User" WHERE "id" = request_row."actorId" AND "role" = 'ADMIN'))
        OR (NEW."outcome" = 'HEAD_VERIFIED' AND request_row."method" <> 'HEAD')
        OR (NEW."outcome" <> 'HEAD_VERIFIED' AND request_row."method" <> 'GET')
        OR (NEW."outcome" = 'SOURCE_VERIFIED' AND NOT EXISTS
          (SELECT 1 FROM "ProductionDownloadEvent" WHERE "requestId" = NEW."requestId" AND "outcome" = 'STREAM_STARTED')) THEN
        RAISE EXCEPTION 'Production observation requires fresh eligibility, authority, and a valid phase';
      END IF;
    END IF;
    IF NEW."outcome" = 'STREAM_STARTED' AND EXISTS
      (SELECT 1 FROM "ProductionDownloadEvent" WHERE "requestId" = NEW."requestId" AND "outcome" <> 'STREAM_STARTED') THEN
      RAISE EXCEPTION 'A terminal production request cannot start a stream';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductionDownloadRequest_identity" BEFORE INSERT ON "ProductionDownloadRequest"
  FOR EACH ROW EXECUTE FUNCTION "guard_production_download_audit"();
CREATE TRIGGER "ProductionDownloadEvent_phase" BEFORE INSERT ON "ProductionDownloadEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_production_download_audit"();

COMMIT;
