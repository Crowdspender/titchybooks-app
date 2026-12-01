BEGIN;

-- Separate no-charge replacement evidence. No sale, entitlement, original count or commission is posted.
CREATE TABLE "ReprintAuthorization" (
  "id" TEXT PRIMARY KEY, "itemId" TEXT NOT NULL REFERENCES "FulfillmentItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL,
  "versionId" TEXT NOT NULL REFERENCES "PublicationVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "printArtifactId" TEXT NOT NULL REFERENCES "PublicationArtifact"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "originalDeliveryEventId" TEXT NOT NULL REFERENCES "ProductionExecutionEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "shippingSnapshot" JSONB NOT NULL, "incidentReference" TEXT NOT NULL, "incidentKind" TEXT NOT NULL,
  "reviewedRequirementsDigest" TEXT NOT NULL, "quantity" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL,
  "reason" TEXT NOT NULL, "evidenceReference" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReprintAuthorization_terms" CHECK ("sequence" > 0 AND "quantity" BETWEEN 1 AND 10000
    AND "incidentKind" IN ('DAMAGED','DEFECTIVE') AND length(btrim("incidentReference")) BETWEEN 1 AND 160
    AND "incidentReference" = btrim("incidentReference")
    AND "reviewedRequirementsDigest" ~ '^[a-f0-9]{64}$' AND "principalHash" ~ '^[a-f0-9]{64}$'
    AND "payloadDigest" ~ '^[a-f0-9]{64}$' AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND length(btrim("reason")) BETWEEN 10 AND 1000 AND length(btrim("evidenceReference")) BETWEEN 1 AND 500)
);
CREATE UNIQUE INDEX "ReprintAuthorization_itemId_sequence_key" ON "ReprintAuthorization"("itemId","sequence");
CREATE UNIQUE INDEX "ReprintAuthorization_itemId_incidentReference_key" ON "ReprintAuthorization"("itemId","incidentReference");
CREATE UNIQUE INDEX "ReprintAuthorization_itemId_principalHash_requestKey_key" ON "ReprintAuthorization"("itemId","principalHash","requestKey");
CREATE INDEX "ReprintAuthorization_actorId_idx" ON "ReprintAuthorization"("actorId");
CREATE INDEX "ReprintAuthorization_versionId_idx" ON "ReprintAuthorization"("versionId");
CREATE INDEX "ReprintAuthorization_printArtifactId_idx" ON "ReprintAuthorization"("printArtifactId");
CREATE INDEX "ReprintAuthorization_originalDeliveryEventId_idx" ON "ReprintAuthorization"("originalDeliveryEventId");

CREATE TABLE "ReprintClaim" (
  "id" TEXT PRIMARY KEY, "authorizationId" TEXT NOT NULL REFERENCES "ReprintAuthorization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL, "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL, "requirementsDigest" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL, "leaseSeconds" INTEGER NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReprintClaim_terms" CHECK ("sequence" > 0 AND "quantity" BETWEEN 1 AND 10000
    AND "leaseSeconds" BETWEEN 30 AND 900 AND "expiresAt" > "createdAt"
    AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
    AND "requirementsDigest" ~ '^[a-f0-9]{64}$' AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL)))
);
CREATE UNIQUE INDEX "ReprintClaim_authorizationId_sequence_key" ON "ReprintClaim"("authorizationId","sequence");
CREATE UNIQUE INDEX "ReprintClaim_authorizationId_principalHash_requestKey_key" ON "ReprintClaim"("authorizationId","principalHash","requestKey");
CREATE INDEX "ReprintClaim_actorId_idx" ON "ReprintClaim"("actorId");

CREATE TABLE "ReprintExecutionEvent" (
  "id" TEXT PRIMARY KEY, "claimId" TEXT NOT NULL REFERENCES "ReprintClaim"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL, "leaseEventSequence" INTEGER NOT NULL, "kind" TEXT NOT NULL, "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL,
  "producedQuantity" INTEGER NOT NULL, "shippedQuantity" INTEGER NOT NULL, "deliveredQuantity" INTEGER NOT NULL,
  "evidenceReference" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReprintExecutionEvent_terms" CHECK ("sequence" > 0 AND "leaseEventSequence" >= 0
    AND "kind" IN ('START','PRODUCED','SHIPPED','DELIVERED') AND "principalHash" ~ '^[a-f0-9]{64}$'
    AND "payloadDigest" ~ '^[a-f0-9]{64}$' AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL))
    AND 0 <= "deliveredQuantity" AND "deliveredQuantity" <= "shippedQuantity" AND "shippedQuantity" <= "producedQuantity"
    AND "producedQuantity" <= 10000 AND length(btrim("evidenceReference")) BETWEEN 1 AND 500)
);
CREATE UNIQUE INDEX "ReprintExecutionEvent_claimId_sequence_key" ON "ReprintExecutionEvent"("claimId","sequence");
CREATE UNIQUE INDEX "ReprintExecutionEvent_claimId_principalHash_requestKey_key" ON "ReprintExecutionEvent"("claimId","principalHash","requestKey");
CREATE UNIQUE INDEX "ReprintExecutionEvent_one_start" ON "ReprintExecutionEvent"("claimId") WHERE "kind" = 'START';
CREATE INDEX "ReprintExecutionEvent_actorId_idx" ON "ReprintExecutionEvent"("actorId");

CREATE TABLE "ReprintLeaseEvent" (
  "id" TEXT PRIMARY KEY, "claimId" TEXT NOT NULL REFERENCES "ReprintClaim"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL, "kind" TEXT NOT NULL, "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL,
  "leaseSeconds" INTEGER, "expiresAt" TIMESTAMPTZ(3), "reason" TEXT, "evidenceReference" TEXT,
  "reviewedExecutionEventId" TEXT REFERENCES "ReprintExecutionEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReprintLeaseEvent_terms" CHECK ("sequence" > 0 AND "principalHash" ~ '^[a-f0-9]{64}$'
    AND "payloadDigest" ~ '^[a-f0-9]{64}$' AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL))
    AND (("kind" = 'RENEW' AND "leaseSeconds" IS NOT NULL AND "leaseSeconds" BETWEEN 30 AND 900
      AND "expiresAt" IS NOT NULL AND "expiresAt" > "createdAt" AND "reason" IS NULL AND "evidenceReference" IS NULL
      AND "reviewedExecutionEventId" IS NULL)
    OR ("kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED') AND "leaseSeconds" IS NULL AND "expiresAt" IS NULL
      AND "reason" IS NOT NULL AND length(btrim("reason")) BETWEEN 10 AND 1000
      AND "evidenceReference" IS NOT NULL AND length(btrim("evidenceReference")) BETWEEN 1 AND 500 AND "reviewedExecutionEventId" IS NULL)
    OR ("kind" = 'RECOVER_STARTED' AND "authority" = 'ADMIN' AND "leaseSeconds" IS NOT NULL AND "leaseSeconds" BETWEEN 30 AND 900
      AND "expiresAt" IS NOT NULL AND "expiresAt" > "createdAt" AND "reason" IS NOT NULL AND length(btrim("reason")) BETWEEN 10 AND 1000
      AND "evidenceReference" IS NOT NULL AND length(btrim("evidenceReference")) BETWEEN 1 AND 500 AND "reviewedExecutionEventId" IS NOT NULL)))
);
CREATE UNIQUE INDEX "ReprintLeaseEvent_claimId_sequence_key" ON "ReprintLeaseEvent"("claimId","sequence");
CREATE UNIQUE INDEX "ReprintLeaseEvent_claimId_principalHash_requestKey_key" ON "ReprintLeaseEvent"("claimId","principalHash","requestKey");
CREATE UNIQUE INDEX "ReprintLeaseEvent_one_terminal" ON "ReprintLeaseEvent"("claimId") WHERE "kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED');
CREATE INDEX "ReprintLeaseEvent_actorId_idx" ON "ReprintLeaseEvent"("actorId");
CREATE INDEX "ReprintLeaseEvent_reviewedExecutionEventId_idx" ON "ReprintLeaseEvent"("reviewedExecutionEventId");

CREATE TABLE "ReprintClosure" (
  "id" TEXT PRIMARY KEY, "authorizationId" TEXT NOT NULL REFERENCES "ReprintAuthorization"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL, "requestKey" TEXT NOT NULL, "payloadDigest" TEXT NOT NULL,
  "claimSequence" INTEGER NOT NULL, "leaseEventSequence" INTEGER NOT NULL, "executionSequence" INTEGER NOT NULL,
  "reason" TEXT NOT NULL, "evidenceReference" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ReprintClosure_terms" CHECK ("claimSequence" >= 0 AND "leaseEventSequence" >= 0 AND "executionSequence" = 0
    AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
    AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$' AND length(btrim("reason")) BETWEEN 10 AND 1000
    AND length(btrim("evidenceReference")) BETWEEN 1 AND 500)
);
CREATE UNIQUE INDEX "ReprintClosure_authorizationId_key" ON "ReprintClosure"("authorizationId");
CREATE INDEX "ReprintClosure_actorId_idx" ON "ReprintClosure"("actorId");

-- Full completion of one unchanged original run, never header status or sums of overlapping evidence.
CREATE FUNCTION "marketplace_original_delivery_event"(item_id TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT e."id" FROM "ProductionExecutionEvent" e JOIN "ProductionClaim" c ON c."id" = e."claimId"
    WHERE c."itemId" = item_id AND e."kind" = 'DELIVERED' AND e."deliveredQuantity" = c."quantity"
      AND e."shippedQuantity" = c."quantity" AND e."producedQuantity" = c."quantity"
      AND c."quantity" >= "marketplace_production_remaining"(item_id) AND "marketplace_production_remaining"(item_id) > 0
      AND c."sequence" = (SELECT max("sequence") FROM "ProductionClaim" WHERE "itemId" = item_id)
    ORDER BY e."sequence" DESC LIMIT 1;
$$;
CREATE FUNCTION "marketplace_reprint_completed_at"(authorization_id TEXT) RETURNS TIMESTAMPTZ LANGUAGE sql STABLE AS $$
  SELECT max(e."createdAt") FROM "ReprintAuthorization" a JOIN "ReprintClaim" c ON c."authorizationId" = a."id"
    JOIN "ReprintExecutionEvent" e ON e."claimId" = c."id"
    WHERE a."id" = authorization_id AND e."kind" = 'DELIVERED' AND e."deliveredQuantity" = a."quantity"
      AND c."quantity" = a."quantity" AND e."shippedQuantity" = a."quantity" AND e."producedQuantity" = a."quantity";
$$;
CREATE FUNCTION "marketplace_reprint_resolved"(authorization_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "ReprintClosure" WHERE "authorizationId" = authorization_id)
    OR "marketplace_reprint_completed_at"(authorization_id) IS NOT NULL;
$$;
CREATE FUNCTION "marketplace_reprint_requirements_digest"(authorization_id TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_object('authorizationId',a."id",'versionId',a."versionId",'artifactId',a."printArtifactId",
    'shipping',a."shippingSnapshot",'quantity',a."quantity",'originalDeliveryEventId',a."originalDeliveryEventId",
    'reviewedRequirementsDigest',a."reviewedRequirementsDigest")::text,'UTF8')),'hex') FROM "ReprintAuthorization" a WHERE a."id" = authorization_id;
$$;
CREATE FUNCTION "marketplace_reprint_transfer_eligible"(authorization_id TEXT) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM "ReprintAuthorization" a JOIN "FulfillmentItem" f ON f."id" = a."itemId"
    JOIN "FulfillmentJob" j ON j."id" = f."jobId"
    WHERE a."id" = authorization_id AND NOT "marketplace_reprint_resolved"(a."id")
      AND "marketplace_production_transfer_eligible"(f."id") AND a."quantity" <= "marketplace_production_remaining"(f."id")
      AND a."reviewedRequirementsDigest" = "marketplace_production_requirements_digest"(f."id")
      AND a."originalDeliveryEventId" = "marketplace_original_delivery_event"(f."id")
      AND a."versionId" = f."versionId" AND a."printArtifactId" = f."printArtifactId" AND a."shippingSnapshot" = j."shippingSnapshot");
$$;
CREATE FUNCTION "marketplace_reprint_lock"(authorization_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE item_id TEXT;
BEGIN
  SELECT "itemId" INTO item_id FROM "ReprintAuthorization" WHERE "id" = authorization_id;
  IF item_id IS NULL THEN RAISE EXCEPTION 'Replacement authorization not found'; END IF;
  PERFORM "marketplace_production_lock"(item_id);
  PERFORM "id" FROM "ReprintAuthorization" WHERE "id" = authorization_id FOR UPDATE;
END;
$$;
CREATE FUNCTION "guard_reprint_authorization"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE item "FulfillmentItem"; shipping JSONB;
BEGIN
  PERFORM "marketplace_production_lock"(NEW."itemId");
  PERFORM "marketplace_production_authority"('ADMIN',NEW."actorId",NEW."principalHash");
  SELECT * INTO item FROM "FulfillmentItem" WHERE "id" = NEW."itemId";
  SELECT "shippingSnapshot" INTO shipping FROM "FulfillmentJob" WHERE "id" = item."jobId";
  IF NEW."sequence" IS DISTINCT FROM COALESCE((SELECT max("sequence") FROM "ReprintAuthorization" WHERE "itemId" = item."id"),0) + 1 THEN
    RAISE EXCEPTION 'Replacement authorization sequence is stale';
  END IF;
  IF EXISTS (SELECT 1 FROM "ReprintAuthorization" WHERE "itemId" = item."id" AND NOT "marketplace_reprint_resolved"("id")) THEN
    RAISE EXCEPTION 'An unresolved replacement case already exists';
  END IF;
  IF NOT "marketplace_production_transfer_eligible"(item."id")
    OR NEW."originalDeliveryEventId" IS DISTINCT FROM "marketplace_original_delivery_event"(item."id")
    OR NEW."originalDeliveryEventId" IS NULL OR NEW."versionId" IS DISTINCT FROM item."versionId"
    OR NEW."printArtifactId" IS DISTINCT FROM item."printArtifactId" OR NEW."shippingSnapshot" IS DISTINCT FROM shipping
    OR NEW."reviewedRequirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(item."id")
    OR NEW."quantity" > "marketplace_production_remaining"(item."id") THEN
    RAISE EXCEPTION 'Replacement approval requires clean complete original delivery and exact sold requirements';
  END IF;
  NEW."createdAt" := clock_timestamp(); RETURN NEW;
END;
$$;
CREATE FUNCTION "guard_reprint_claim"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous "ReprintClaim"; approval_row "ReprintAuthorization"; stamp TIMESTAMPTZ(3);
BEGIN
  PERFORM "marketplace_reprint_lock"(NEW."authorizationId");
  PERFORM "marketplace_production_authority"(NEW."authority",NEW."actorId",NEW."principalHash");
  SELECT * INTO approval_row FROM "ReprintAuthorization" WHERE "id" = NEW."authorizationId";
  SELECT * INTO previous FROM "ReprintClaim" WHERE "authorizationId" = approval_row."id" ORDER BY "sequence" DESC LIMIT 1;
  IF NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence",0) + 1 THEN RAISE EXCEPTION 'Replacement claim sequence is stale'; END IF;
  IF EXISTS (SELECT 1 FROM "ReprintExecutionEvent" e JOIN "ReprintClaim" c ON c."id" = e."claimId" WHERE c."authorizationId" = approval_row."id") THEN
    RAISE EXCEPTION 'Started replacement cannot be reassigned or restarted';
  END IF;
  IF previous."id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ReprintLeaseEvent" WHERE "claimId" = previous."id" AND "kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED')) THEN
    RAISE EXCEPTION 'Replacement requires explicit unstarted clearance even after expiry';
  END IF;
  IF NOT "marketplace_reprint_transfer_eligible"(approval_row."id") OR NEW."quantity" IS DISTINCT FROM approval_row."quantity"
    OR NEW."requirementsDigest" IS DISTINCT FROM "marketplace_reprint_requirements_digest"(approval_row."id") THEN
    RAISE EXCEPTION 'Replacement claim requires fresh eligible exact approved requirements';
  END IF;
  stamp := clock_timestamp(); NEW."createdAt" := stamp; NEW."expiresAt" := stamp + make_interval(secs => NEW."leaseSeconds"); RETURN NEW;
END;
$$;
CREATE FUNCTION "guard_reprint_lease"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ReprintClaim"; previous "ReprintLeaseEvent"; execution "ReprintExecutionEvent"; expiry TIMESTAMPTZ(3); stamp TIMESTAMPTZ(3);
BEGIN
  SELECT * INTO claim FROM "ReprintClaim" WHERE "id" = NEW."claimId";
  IF claim."id" IS NULL THEN RAISE EXCEPTION 'Replacement lease requires a claim'; END IF;
  PERFORM "marketplace_reprint_lock"(claim."authorizationId");
  PERFORM "marketplace_production_authority"(NEW."authority",NEW."actorId",NEW."principalHash");
  SELECT * INTO previous FROM "ReprintLeaseEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  SELECT * INTO execution FROM "ReprintExecutionEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  stamp := clock_timestamp(); expiry := COALESCE(previous."expiresAt",claim."expiresAt");
  IF "marketplace_reprint_resolved"(claim."authorizationId")
    OR claim."sequence" IS DISTINCT FROM (SELECT max("sequence") FROM "ReprintClaim" WHERE "authorizationId" = claim."authorizationId")
    OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence",0) + 1
    OR (previous."id" IS NOT NULL AND previous."kind" NOT IN ('RENEW','RECOVER_STARTED')) THEN
    RAISE EXCEPTION 'Replacement lease sequence is stale or terminal';
  END IF;
  IF NEW."kind" = 'RECOVER_STARTED' THEN
    IF NEW."authority" IS DISTINCT FROM 'ADMIN' OR expiry > stamp OR execution."id" IS NULL
      OR NEW."reviewedExecutionEventId" IS DISTINCT FROM execution."id" THEN
      RAISE EXCEPTION 'Replacement recovery requires administrator review of the latest expired started execution';
    END IF;
    IF claim."authority" = 'ADMIN' THEN PERFORM "marketplace_production_authority"(claim."authority",claim."actorId",claim."principalHash"); END IF;
  ELSE
    IF NEW."kind" IN ('RELEASE_UNSTARTED','CLEAR_EXPIRED_UNSTARTED') AND execution."id" IS NOT NULL THEN
      RAISE EXCEPTION 'Started replacement cannot be cleared as unstarted';
    END IF;
    IF NEW."kind" = 'CLEAR_EXPIRED_UNSTARTED' THEN
      IF NEW."authority" IS DISTINCT FROM 'ADMIN' OR expiry > stamp THEN RAISE EXCEPTION 'Replacement clearance requires administrator and expiry'; END IF;
    ELSIF NEW."authority" IS DISTINCT FROM claim."authority" OR NEW."actorId" IS DISTINCT FROM claim."actorId"
      OR NEW."principalHash" IS DISTINCT FROM claim."principalHash" OR expiry <= stamp THEN
      RAISE EXCEPTION 'Replacement lease requires its live original principal';
    END IF;
  END IF;
  NEW."createdAt" := stamp;
  IF NEW."kind" IN ('RENEW','RECOVER_STARTED') THEN
    IF NOT "marketplace_reprint_transfer_eligible"(claim."authorizationId")
      OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_reprint_requirements_digest"(claim."authorizationId") THEN
      RAISE EXCEPTION 'Replacement lease requires fresh eligible unchanged requirements';
    END IF;
    NEW."expiresAt" := stamp + make_interval(secs => NEW."leaseSeconds");
    IF NEW."expiresAt" <= expiry THEN RAISE EXCEPTION 'Replacement renewal must extend the lease'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE FUNCTION "guard_reprint_execution"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ReprintClaim"; lease "ReprintLeaseEvent"; previous "ReprintExecutionEvent"; stamp TIMESTAMPTZ(3);
BEGIN
  SELECT * INTO claim FROM "ReprintClaim" WHERE "id" = NEW."claimId";
  IF claim."id" IS NULL THEN RAISE EXCEPTION 'Replacement execution requires a claim'; END IF;
  PERFORM "marketplace_reprint_lock"(claim."authorizationId");
  PERFORM "marketplace_production_authority"(NEW."authority",NEW."actorId",NEW."principalHash");
  SELECT * INTO lease FROM "ReprintLeaseEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  SELECT * INTO previous FROM "ReprintExecutionEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  stamp := clock_timestamp();
  IF claim."sequence" IS DISTINCT FROM (SELECT max("sequence") FROM "ReprintClaim" WHERE "authorizationId" = claim."authorizationId")
    OR NEW."leaseEventSequence" IS DISTINCT FROM COALESCE(lease."sequence",0) OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence",0) + 1
    OR (lease."id" IS NOT NULL AND lease."kind" NOT IN ('RENEW','RECOVER_STARTED')) THEN
    RAISE EXCEPTION 'Replacement execution lease/event fence is stale or terminal';
  END IF;
  IF NEW."authority" IS DISTINCT FROM claim."authority" OR NEW."actorId" IS DISTINCT FROM claim."actorId"
    OR NEW."principalHash" IS DISTINCT FROM claim."principalHash" OR COALESCE(lease."expiresAt",claim."expiresAt") <= stamp THEN
    RAISE EXCEPTION 'Replacement execution requires its live original principal';
  END IF;
  IF NOT "marketplace_reprint_transfer_eligible"(claim."authorizationId")
    OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_reprint_requirements_digest"(claim."authorizationId") THEN
    RAISE EXCEPTION 'Replacement execution requires fresh eligible unchanged requirements';
  END IF;
  IF previous."id" IS NULL THEN
    IF NEW."kind" <> 'START' OR NEW."producedQuantity" <> 0 OR NEW."shippedQuantity" <> 0 OR NEW."deliveredQuantity" <> 0
      OR EXISTS (SELECT 1 FROM "ReprintExecutionEvent" e JOIN "ReprintClaim" c ON c."id" = e."claimId" WHERE c."authorizationId" = claim."authorizationId") THEN
      RAISE EXCEPTION 'Replacement requires one zero-count START for its approved case';
    END IF;
  ELSE
    IF previous."deliveredQuantity" = claim."quantity" THEN RAISE EXCEPTION 'Replacement delivery is terminal'; END IF;
    IF NOT ((NEW."kind" = 'PRODUCED' AND NEW."producedQuantity" > previous."producedQuantity"
        AND NEW."shippedQuantity" = previous."shippedQuantity" AND NEW."deliveredQuantity" = previous."deliveredQuantity")
      OR (NEW."kind" = 'SHIPPED' AND NEW."shippedQuantity" > previous."shippedQuantity"
        AND NEW."producedQuantity" = previous."producedQuantity" AND NEW."deliveredQuantity" = previous."deliveredQuantity")
      OR (NEW."kind" = 'DELIVERED' AND NEW."deliveredQuantity" > previous."deliveredQuantity"
        AND NEW."producedQuantity" = previous."producedQuantity" AND NEW."shippedQuantity" = previous."shippedQuantity"))
      OR NEW."producedQuantity" > claim."quantity" THEN
      RAISE EXCEPTION 'Replacement cumulative quantities must advance exactly one phase within approved quantity';
    END IF;
  END IF;
  NEW."createdAt" := stamp; RETURN NEW;
END;
$$;
CREATE FUNCTION "guard_reprint_closure"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ReprintClaim"; lease_sequence INTEGER;
BEGIN
  PERFORM "marketplace_reprint_lock"(NEW."authorizationId");
  PERFORM "marketplace_production_authority"('ADMIN',NEW."actorId",NEW."principalHash");
  SELECT * INTO claim FROM "ReprintClaim" WHERE "authorizationId" = NEW."authorizationId" ORDER BY "sequence" DESC LIMIT 1;
  SELECT COALESCE(max("sequence"),0) INTO lease_sequence FROM "ReprintLeaseEvent" WHERE "claimId" = claim."id";
  IF NEW."claimSequence" IS DISTINCT FROM COALESCE(claim."sequence",0) OR NEW."leaseEventSequence" IS DISTINCT FROM lease_sequence
    OR EXISTS (SELECT 1 FROM "ReprintExecutionEvent" e JOIN "ReprintClaim" c ON c."id" = e."claimId" WHERE c."authorizationId" = NEW."authorizationId") THEN
    RAISE EXCEPTION 'Replacement closure requires fresh fences and reconciled unstarted evidence';
  END IF;
  NEW."createdAt" := clock_timestamp(); RETURN NEW;
END;
$$;
CREATE TRIGGER "ReprintAuthorization_guard" BEFORE INSERT ON "ReprintAuthorization" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_authorization"();
CREATE TRIGGER "ReprintClaim_guard" BEFORE INSERT ON "ReprintClaim" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_claim"();
CREATE TRIGGER "ReprintLeaseEvent_guard" BEFORE INSERT ON "ReprintLeaseEvent" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_lease"();
CREATE TRIGGER "ReprintExecutionEvent_guard" BEFORE INSERT ON "ReprintExecutionEvent" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_execution"();
CREATE TRIGGER "ReprintClosure_guard" BEFORE INSERT ON "ReprintClosure" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_closure"();
CREATE TRIGGER "ReprintAuthorization_append_only" BEFORE UPDATE OR DELETE ON "ReprintAuthorization" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReprintClaim_append_only" BEFORE UPDATE OR DELETE ON "ReprintClaim" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReprintLeaseEvent_append_only" BEFORE UPDATE OR DELETE ON "ReprintLeaseEvent" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReprintExecutionEvent_append_only" BEFORE UPDATE OR DELETE ON "ReprintExecutionEvent" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReprintClosure_append_only" BEFORE UPDATE OR DELETE ON "ReprintClosure" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

-- Preserve original audit contracts; replacement requests add an explicit authorization binding.
ALTER TABLE "ProductionDownloadRequest" ADD COLUMN "requestedReprintId" TEXT;
ALTER TABLE "ProductionDownloadRequest" ADD COLUMN "reprintAuthorizationId" TEXT REFERENCES "ReprintAuthorization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "ProductionDownloadRequest_reprintAuthorizationId_createdAt_idx" ON "ProductionDownloadRequest"("reprintAuthorizationId","createdAt");
ALTER TABLE "ProductionDownloadRequest" ADD CONSTRAINT "ProductionDownloadRequest_reprint_binding" CHECK (
  ("requestedReprintId" IS NULL AND "reprintAuthorizationId" IS NULL)
  OR ("requestedReprintId" IS NOT NULL AND ("reprintAuthorizationId" IS NULL OR "reprintAuthorizationId" = "requestedReprintId")));
CREATE FUNCTION "guard_reprint_download_binding"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE request "ProductionDownloadRequest"; approval_row "ReprintAuthorization";
BEGIN
  IF TG_TABLE_NAME = 'ProductionDownloadRequest' THEN request := NEW;
  ELSE SELECT * INTO request FROM "ProductionDownloadRequest" WHERE "id" = NEW."requestId"; END IF;
  IF request."requestedReprintId" IS NOT NULL THEN
    IF TG_TABLE_NAME = 'ProductionDownloadRequest' AND request."itemId" IS NOT NULL AND request."reprintAuthorizationId" IS NULL THEN
      RAISE EXCEPTION 'Replacement artifact audit requires its authorization binding';
    END IF;
    IF request."reprintAuthorizationId" IS NOT NULL THEN
      SELECT * INTO approval_row FROM "ReprintAuthorization" WHERE "id" = request."reprintAuthorizationId";
      IF approval_row."itemId" IS DISTINCT FROM request."itemId" OR approval_row."printArtifactId" IS DISTINCT FROM request."artifactId" THEN
        RAISE EXCEPTION 'Replacement artifact audit must match the approved original artifact';
      END IF;
      IF TG_TABLE_NAME = 'ProductionDownloadEvent' AND NEW."outcome" IN ('HEAD_VERIFIED','STREAM_STARTED','SOURCE_VERIFIED')
        AND NOT "marketplace_reprint_transfer_eligible"(approval_row."id") THEN
        RAISE EXCEPTION 'Replacement artifact observation requires fresh approved eligibility';
      END IF;
    ELSIF TG_TABLE_NAME = 'ProductionDownloadEvent' AND NEW."outcome" IN ('HEAD_VERIFIED','STREAM_STARTED','SOURCE_VERIFIED') THEN
      RAISE EXCEPTION 'Replacement artifact observation requires an approved authorization';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductionDownloadRequest_reprint_guard" BEFORE INSERT ON "ProductionDownloadRequest" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_download_binding"();
CREATE TRIGGER "ProductionDownloadEvent_reprint_guard" BEFORE INSERT ON "ProductionDownloadEvent" FOR EACH ROW EXECUTE FUNCTION "guard_reprint_download_binding"();

COMMIT;
