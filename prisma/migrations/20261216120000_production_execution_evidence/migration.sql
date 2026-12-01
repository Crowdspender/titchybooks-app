BEGIN;

-- Original-run evidence only. No machine dispatch, financial release, reprint or activation.
CREATE TABLE "ProductionExecutionEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "claimId" TEXT NOT NULL REFERENCES "ProductionClaim"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL,
  "leaseEventSequence" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "payloadDigest" TEXT NOT NULL,
  "producedQuantity" INTEGER NOT NULL,
  "shippedQuantity" INTEGER NOT NULL,
  "deliveredQuantity" INTEGER NOT NULL,
  "evidenceReference" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductionExecutionEvent_terms" CHECK (
    "sequence" > 0 AND "leaseEventSequence" >= 0 AND "kind" IN ('START', 'PRODUCED', 'SHIPPED', 'DELIVERED')
    AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
    AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$' AND length(btrim("evidenceReference")) BETWEEN 1 AND 500
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL))
    AND 0 <= "deliveredQuantity" AND "deliveredQuantity" <= "shippedQuantity"
    AND "shippedQuantity" <= "producedQuantity" AND "producedQuantity" <= 10000)
);
CREATE UNIQUE INDEX "ProductionExecutionEvent_claimId_sequence_key" ON "ProductionExecutionEvent"("claimId", "sequence");
CREATE UNIQUE INDEX "ProductionExecutionEvent_claimId_principalHash_requestKey_key" ON "ProductionExecutionEvent"("claimId", "principalHash", "requestKey");
CREATE UNIQUE INDEX "ProductionExecutionEvent_one_start" ON "ProductionExecutionEvent"("claimId") WHERE "kind" = 'START';
CREATE INDEX "ProductionExecutionEvent_actorId_idx" ON "ProductionExecutionEvent"("actorId");
CREATE TRIGGER "ProductionExecutionEvent_append_only" BEFORE UPDATE OR DELETE ON "ProductionExecutionEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

-- Use the same contended item lock before testing history, including direct writers.
CREATE FUNCTION "guard_production_started_reservation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item_id TEXT;
BEGIN
  IF TG_TABLE_NAME = 'ProductionClaim' THEN item_id := NEW."itemId";
  ELSE
    IF NEW."kind" = 'RENEW' THEN RETURN NEW; END IF;
    SELECT "itemId" INTO item_id FROM "ProductionClaim" WHERE "id" = NEW."claimId";
  END IF;
  PERFORM "marketplace_production_lock"(item_id);
  IF EXISTS (SELECT 1 FROM "ProductionExecutionEvent" e JOIN "ProductionClaim" c ON c."id" = e."claimId"
    WHERE c."itemId" = item_id AND e."kind" = 'START') THEN
    RAISE EXCEPTION 'Started production cannot be cleared as unstarted or reassigned; explicit recovery/reprint is not implemented';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductionClaim_execution_fence" BEFORE INSERT ON "ProductionClaim"
  FOR EACH ROW EXECUTE FUNCTION "guard_production_started_reservation"();
CREATE TRIGGER "ProductionLeaseEvent_execution_fence" BEFORE INSERT ON "ProductionLeaseEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_production_started_reservation"();

CREATE FUNCTION "guard_production_execution"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ProductionClaim"; lease "ProductionLeaseEvent"; previous "ProductionExecutionEvent"; stamp TIMESTAMPTZ(3);
BEGIN
  SELECT * INTO claim FROM "ProductionClaim" WHERE "id" = NEW."claimId";
  IF claim."id" IS NULL THEN RAISE EXCEPTION 'Production execution requires an original claim'; END IF;
  PERFORM "marketplace_production_lock"(claim."itemId");
  PERFORM "marketplace_production_authority"(NEW."authority", NEW."actorId", NEW."principalHash");
  SELECT * INTO lease FROM "ProductionLeaseEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  SELECT * INTO previous FROM "ProductionExecutionEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  stamp := clock_timestamp();
  IF claim."sequence" IS DISTINCT FROM (SELECT max("sequence") FROM "ProductionClaim" WHERE "itemId" = claim."itemId")
    OR NEW."leaseEventSequence" IS DISTINCT FROM COALESCE(lease."sequence", 0)
    OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence", 0) + 1
    OR (lease."id" IS NOT NULL AND lease."kind" <> 'RENEW') THEN
    RAISE EXCEPTION 'Production execution lease/event fence is stale or terminal';
  END IF;
  IF NEW."authority" IS DISTINCT FROM claim."authority" OR NEW."actorId" IS DISTINCT FROM claim."actorId"
    OR NEW."principalHash" IS DISTINCT FROM claim."principalHash" OR COALESCE(lease."expiresAt", claim."expiresAt") <= stamp THEN
    RAISE EXCEPTION 'Production execution requires its live original principal';
  END IF;
  IF NOT "marketplace_production_transfer_eligible"(claim."itemId")
    OR claim."quantity" IS DISTINCT FROM "marketplace_production_remaining"(claim."itemId")
    OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(claim."itemId") THEN
    RAISE EXCEPTION 'Production execution requires fresh eligible unchanged exact requirements';
  END IF;
  IF previous."id" IS NULL THEN
    IF NEW."kind" <> 'START' OR NEW."producedQuantity" <> 0 OR NEW."shippedQuantity" <> 0 OR NEW."deliveredQuantity" <> 0
      OR EXISTS (SELECT 1 FROM "ProductionExecutionEvent" e JOIN "ProductionClaim" c ON c."id" = e."claimId"
        WHERE c."itemId" = claim."itemId") THEN
      RAISE EXCEPTION 'Production execution requires one zero-quantity original START';
    END IF;
  ELSE
    IF previous."deliveredQuantity" = claim."quantity" THEN RAISE EXCEPTION 'Delivered production evidence is terminal'; END IF;
    IF NOT ((NEW."kind" = 'PRODUCED' AND NEW."producedQuantity" > previous."producedQuantity"
        AND NEW."shippedQuantity" = previous."shippedQuantity" AND NEW."deliveredQuantity" = previous."deliveredQuantity")
      OR (NEW."kind" = 'SHIPPED' AND NEW."shippedQuantity" > previous."shippedQuantity"
        AND NEW."producedQuantity" = previous."producedQuantity" AND NEW."deliveredQuantity" = previous."deliveredQuantity")
      OR (NEW."kind" = 'DELIVERED' AND NEW."deliveredQuantity" > previous."deliveredQuantity"
        AND NEW."producedQuantity" = previous."producedQuantity" AND NEW."shippedQuantity" = previous."shippedQuantity"))
      OR NEW."producedQuantity" > claim."quantity" OR NEW."shippedQuantity" > NEW."producedQuantity"
      OR NEW."deliveredQuantity" > NEW."shippedQuantity" THEN
      RAISE EXCEPTION 'Production cumulative quantities must advance exactly one phase within the original reserved quantity';
    END IF;
  END IF;
  NEW."createdAt" := stamp;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductionExecutionEvent_guard" BEFORE INSERT ON "ProductionExecutionEvent"
  FOR EACH ROW EXECUTE FUNCTION "guard_production_execution"();

COMMIT;
