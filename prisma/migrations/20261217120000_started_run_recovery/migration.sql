BEGIN;

-- Audited lease restoration only. Original claims, quantities and principals are immutable.
ALTER TABLE "ProductionLeaseEvent" ADD COLUMN "reviewedExecutionEventId" TEXT
  REFERENCES "ProductionExecutionEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ProductionLeaseEvent_reviewedExecutionEventId_idx" ON "ProductionLeaseEvent"("reviewedExecutionEventId");
ALTER TABLE "ProductionLeaseEvent" DROP CONSTRAINT "ProductionLeaseEvent_terms";
ALTER TABLE "ProductionLeaseEvent" ADD CONSTRAINT "ProductionLeaseEvent_terms" CHECK (
  "sequence" > 0 AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
  AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
  AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL))
  AND (("kind" = 'RENEW' AND "leaseSeconds" IS NOT NULL AND "leaseSeconds" BETWEEN 30 AND 900
    AND "expiresAt" IS NOT NULL AND "expiresAt" > "createdAt" AND "reason" IS NULL AND "evidenceReference" IS NULL
    AND "reviewedExecutionEventId" IS NULL)
  OR ("kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED') AND "leaseSeconds" IS NULL AND "expiresAt" IS NULL
    AND "reason" IS NOT NULL AND length(btrim("reason")) BETWEEN 10 AND 1000
    AND "evidenceReference" IS NOT NULL AND length(btrim("evidenceReference")) BETWEEN 1 AND 500
    AND "reviewedExecutionEventId" IS NULL)
  OR ("kind" = 'RECOVER_STARTED' AND "authority" = 'ADMIN' AND "leaseSeconds" IS NOT NULL AND "leaseSeconds" BETWEEN 30 AND 900
    AND "expiresAt" IS NOT NULL AND "expiresAt" > "createdAt"
    AND "reason" IS NOT NULL AND length(btrim("reason")) BETWEEN 10 AND 1000
    AND "evidenceReference" IS NOT NULL AND length(btrim("evidenceReference")) BETWEEN 1 AND 500
    AND "reviewedExecutionEventId" IS NOT NULL)));
DROP INDEX "ProductionLeaseEvent_one_terminal";
CREATE UNIQUE INDEX "ProductionLeaseEvent_one_terminal" ON "ProductionLeaseEvent"("claimId")
  WHERE "kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED');

CREATE OR REPLACE FUNCTION "guard_production_started_reservation"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item_id TEXT;
BEGIN
  IF TG_TABLE_NAME = 'ProductionClaim' THEN item_id := NEW."itemId";
  ELSE
    IF NEW."kind" IN ('RENEW','RECOVER_STARTED') THEN RETURN NEW; END IF;
    SELECT "itemId" INTO item_id FROM "ProductionClaim" WHERE "id" = NEW."claimId";
  END IF;
  PERFORM "marketplace_production_lock"(item_id);
  IF EXISTS (SELECT 1 FROM "ProductionExecutionEvent" e JOIN "ProductionClaim" c ON c."id" = e."claimId"
    WHERE c."itemId" = item_id AND e."kind" = 'START') THEN
    RAISE EXCEPTION 'Started production cannot be cleared as unstarted or reassigned';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_production_lease_event"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ProductionClaim"; previous "ProductionLeaseEvent"; execution "ProductionExecutionEvent";
  expiry TIMESTAMPTZ(3); stamp TIMESTAMPTZ(3);
BEGIN
  SELECT * INTO claim FROM "ProductionClaim" WHERE "id" = NEW."claimId";
  IF claim."id" IS NULL THEN RAISE EXCEPTION 'Production lease requires a claim'; END IF;
  PERFORM "marketplace_production_lock"(claim."itemId");
  PERFORM "marketplace_production_authority"(NEW."authority", NEW."actorId", NEW."principalHash");
  SELECT * INTO previous FROM "ProductionLeaseEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  SELECT * INTO execution FROM "ProductionExecutionEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  expiry := COALESCE(previous."expiresAt", claim."expiresAt");
  stamp := clock_timestamp();
  IF claim."sequence" IS DISTINCT FROM (SELECT max("sequence") FROM "ProductionClaim" WHERE "itemId" = claim."itemId")
    OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence",0) + 1
    OR (previous."id" IS NOT NULL AND previous."kind" NOT IN ('RENEW','RECOVER_STARTED')) THEN
    RAISE EXCEPTION 'Production lease sequence is stale or terminal';
  END IF;
  IF NEW."kind" = 'RECOVER_STARTED' THEN
    IF NEW."authority" IS DISTINCT FROM 'ADMIN' OR expiry > stamp OR execution."id" IS NULL
      OR NEW."reviewedExecutionEventId" IS DISTINCT FROM execution."id"
      OR execution."deliveredQuantity" = claim."quantity" THEN
      RAISE EXCEPTION 'Recovery requires administrator review of the latest expired started nonterminal execution';
    END IF;
    IF claim."authority" = 'ADMIN' THEN PERFORM "marketplace_production_authority"(claim."authority",claim."actorId",claim."principalHash"); END IF;
    -- Current integration-secret identity remains an application boundary, never a database secret.
  ELSIF NEW."kind" = 'CLEAR_EXPIRED_UNSTARTED' THEN
    IF NEW."authority" <> 'ADMIN' OR expiry > stamp THEN
      RAISE EXCEPTION 'Expired production clearance requires an administrator and an expired lease';
    END IF;
  ELSE
    IF NEW."authority" IS DISTINCT FROM claim."authority" OR NEW."actorId" IS DISTINCT FROM claim."actorId"
      OR NEW."principalHash" IS DISTINCT FROM claim."principalHash" OR expiry <= stamp THEN
      RAISE EXCEPTION 'Production lease requires its live original principal';
    END IF;
  END IF;
  NEW."createdAt" := stamp;
  IF NEW."kind" IN ('RENEW','RECOVER_STARTED') THEN
    IF NOT "marketplace_production_transfer_eligible"(claim."itemId")
      OR claim."quantity" IS DISTINCT FROM "marketplace_production_remaining"(claim."itemId")
      OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(claim."itemId") THEN
      RAISE EXCEPTION 'Production renewal/recovery requires fresh eligible exact unchanged requirements';
    END IF;
    IF execution."id" IS NOT NULL AND execution."deliveredQuantity" = claim."quantity" THEN
      RAISE EXCEPTION 'Delivered production evidence is terminal';
    END IF;
    NEW."expiresAt" := stamp + make_interval(secs => NEW."leaseSeconds");
    IF NEW."expiresAt" <= expiry THEN RAISE EXCEPTION 'Production renewal must extend the lease'; END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_production_execution"() RETURNS trigger LANGUAGE plpgsql AS $$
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
    OR NEW."leaseEventSequence" IS DISTINCT FROM COALESCE(lease."sequence",0)
    OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence",0) + 1
    OR (lease."id" IS NOT NULL AND lease."kind" NOT IN ('RENEW','RECOVER_STARTED')) THEN
    RAISE EXCEPTION 'Production execution lease/event fence is stale or terminal';
  END IF;
  IF NEW."authority" IS DISTINCT FROM claim."authority" OR NEW."actorId" IS DISTINCT FROM claim."actorId"
    OR NEW."principalHash" IS DISTINCT FROM claim."principalHash" OR COALESCE(lease."expiresAt",claim."expiresAt") <= stamp THEN
    RAISE EXCEPTION 'Production execution requires its live original principal';
  END IF;
  IF NOT "marketplace_production_transfer_eligible"(claim."itemId")
    OR claim."quantity" IS DISTINCT FROM "marketplace_production_remaining"(claim."itemId")
    OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(claim."itemId") THEN
    RAISE EXCEPTION 'Production execution requires fresh eligible unchanged exact requirements';
  END IF;
  IF previous."id" IS NULL THEN
    IF NEW."kind" <> 'START' OR NEW."producedQuantity" <> 0 OR NEW."shippedQuantity" <> 0 OR NEW."deliveredQuantity" <> 0
      OR EXISTS (SELECT 1 FROM "ProductionExecutionEvent" e JOIN "ProductionClaim" c ON c."id" = e."claimId" WHERE c."itemId" = claim."itemId") THEN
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

COMMIT;
