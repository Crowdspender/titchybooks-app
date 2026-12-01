BEGIN;

-- Additive reservation protocol only; no produced/shipped/delivered evidence or activation.
CREATE TABLE "ProductionClaim" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "itemId" TEXT NOT NULL REFERENCES "FulfillmentItem"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL,
  "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "payloadDigest" TEXT NOT NULL,
  "requirementsDigest" TEXT NOT NULL,
  "quantity" INTEGER NOT NULL,
  "leaseSeconds" INTEGER NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductionClaim_terms" CHECK ("sequence" > 0 AND "quantity" > 0
    AND "leaseSeconds" BETWEEN 30 AND 900 AND "expiresAt" > "createdAt"
    AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
    AND "requirementsDigest" ~ '^[a-f0-9]{64}$' AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL)))
);
CREATE UNIQUE INDEX "ProductionClaim_itemId_sequence_key" ON "ProductionClaim"("itemId", "sequence");
CREATE UNIQUE INDEX "ProductionClaim_itemId_principalHash_requestKey_key" ON "ProductionClaim"("itemId", "principalHash", "requestKey");
CREATE INDEX "ProductionClaim_actorId_idx" ON "ProductionClaim"("actorId");

CREATE TABLE "ProductionLeaseEvent" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "claimId" TEXT NOT NULL REFERENCES "ProductionClaim"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "sequence" INTEGER NOT NULL,
  "kind" TEXT NOT NULL,
  "authority" TEXT NOT NULL,
  "actorId" TEXT REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "principalHash" TEXT NOT NULL,
  "requestKey" TEXT NOT NULL,
  "payloadDigest" TEXT NOT NULL,
  "leaseSeconds" INTEGER,
  "expiresAt" TIMESTAMPTZ(3),
  "reason" TEXT,
  "evidenceReference" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "ProductionLeaseEvent_terms" CHECK ("sequence" > 0
    AND "principalHash" ~ '^[a-f0-9]{64}$' AND "payloadDigest" ~ '^[a-f0-9]{64}$'
    AND "requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'
    AND (("authority" = 'ADMIN' AND "actorId" IS NOT NULL) OR ("authority" = 'INTEGRATION' AND "actorId" IS NULL))
    AND (("kind" = 'RENEW' AND "leaseSeconds" IS NOT NULL AND "leaseSeconds" BETWEEN 30 AND 900 AND "expiresAt" IS NOT NULL
      AND "expiresAt" > "createdAt" AND "reason" IS NULL AND "evidenceReference" IS NULL)
    OR ("kind" IN ('RELEASE_UNSTARTED', 'CLEAR_EXPIRED_UNSTARTED') AND "leaseSeconds" IS NULL AND "expiresAt" IS NULL
      AND "reason" IS NOT NULL AND length(btrim("reason")) BETWEEN 10 AND 1000
      AND "evidenceReference" IS NOT NULL AND length(btrim("evidenceReference")) BETWEEN 1 AND 500)))
);
CREATE UNIQUE INDEX "ProductionLeaseEvent_claimId_sequence_key" ON "ProductionLeaseEvent"("claimId", "sequence");
CREATE UNIQUE INDEX "ProductionLeaseEvent_claimId_principalHash_requestKey_key" ON "ProductionLeaseEvent"("claimId", "principalHash", "requestKey");
CREATE INDEX "ProductionLeaseEvent_actorId_idx" ON "ProductionLeaseEvent"("actorId");
CREATE UNIQUE INDEX "ProductionLeaseEvent_one_terminal" ON "ProductionLeaseEvent"("claimId") WHERE "kind" <> 'RENEW';

CREATE FUNCTION "marketplace_production_remaining"(item_id TEXT) RETURNS INTEGER LANGUAGE sql STABLE AS $$
  SELECT f."quantity" - (SELECT COALESCE(sum(a."canceledQuantity"), 0) FROM "RefundAllocation" a
    JOIN "RefundResolution" r ON r."refundId" = a."refundId" AND r."status" = 'SUCCEEDED'
    WHERE a."orderItemId" = f."orderItemId")::integer FROM "FulfillmentItem" f WHERE f."id" = item_id;
$$;
CREATE FUNCTION "marketplace_production_requirements_digest"(item_id TEXT) RETURNS TEXT LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(jsonb_build_object('manifest', f."manifest", 'shipping', j."shippingSnapshot",
    'remainingQuantity', "marketplace_production_remaining"(f."id"))::text, 'UTF8')), 'hex')
  FROM "FulfillmentItem" f JOIN "FulfillmentJob" j ON j."id" = f."jobId" WHERE f."id" = item_id;
$$;

-- Same order/content lock ordering as refunds and payouts, then the selected item.
-- READ COMMITTED ensures reads following a contended lock see the winner's committed history.
CREATE FUNCTION "marketplace_production_lock"(item_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'Production reservations require READ COMMITTED';
  END IF;
  SELECT j."orderId" INTO order_id FROM "FulfillmentItem" f JOIN "FulfillmentJob" j ON j."id" = f."jobId" WHERE f."id" = item_id;
  IF order_id IS NULL THEN RAISE EXCEPTION 'Production reservation item not found'; END IF;
  PERFORM "marketplace_finance_lock"(ARRAY[order_id], ARRAY[]::text[]);
  PERFORM "id" FROM "FulfillmentItem" WHERE "id" = item_id FOR UPDATE;
END;
$$;
CREATE FUNCTION "marketplace_production_authority"(authority TEXT, actor_id TEXT, principal_hash TEXT) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF authority = 'ADMIN' THEN
    PERFORM "marketplace_finance_admin"(actor_id);
    IF principal_hash IS DISTINCT FROM encode(sha256(convert_to('ADMIN:' || actor_id, 'UTF8')), 'hex') THEN
      RAISE EXCEPTION 'Production administrator principal does not match';
    END IF;
  ELSIF authority IS DISTINCT FROM 'INTEGRATION' OR actor_id IS NOT NULL THEN
    RAISE EXCEPTION 'Invalid production reservation authority';
  END IF;
  -- Integration credential validation/rotation remains an application boundary, never a stored secret.
END;
$$;

CREATE FUNCTION "guard_production_claim"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE previous "ProductionClaim"; stamp TIMESTAMPTZ(3);
BEGIN
  PERFORM "marketplace_production_lock"(NEW."itemId");
  PERFORM "marketplace_production_authority"(NEW."authority", NEW."actorId", NEW."principalHash");
  SELECT * INTO previous FROM "ProductionClaim" WHERE "itemId" = NEW."itemId" ORDER BY "sequence" DESC LIMIT 1;
  IF NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence", 0) + 1 THEN
    RAISE EXCEPTION 'Production claim sequence is stale';
  END IF;
  IF previous."id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "ProductionLeaseEvent"
    WHERE "claimId" = previous."id" AND "kind" <> 'RENEW') THEN
    RAISE EXCEPTION 'Existing production reservation requires explicit unstarted clearance, even after expiry';
  END IF;
  IF NOT "marketplace_production_transfer_eligible"(NEW."itemId")
    OR NEW."quantity" IS DISTINCT FROM "marketplace_production_remaining"(NEW."itemId")
    OR NEW."requirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(NEW."itemId") THEN
    RAISE EXCEPTION 'Production claim requires fresh eligible exact remaining requirements';
  END IF;
  stamp := clock_timestamp();
  NEW."createdAt" := stamp;
  NEW."expiresAt" := stamp + make_interval(secs => NEW."leaseSeconds");
  RETURN NEW;
END;
$$;
CREATE FUNCTION "guard_production_lease_event"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE claim "ProductionClaim"; previous "ProductionLeaseEvent"; latest_claim INTEGER; expiry TIMESTAMPTZ(3); stamp TIMESTAMPTZ(3);
BEGIN
  SELECT * INTO claim FROM "ProductionClaim" WHERE "id" = NEW."claimId";
  IF claim."id" IS NULL THEN RAISE EXCEPTION 'Production lease requires a claim'; END IF;
  PERFORM "marketplace_production_lock"(claim."itemId");
  PERFORM "marketplace_production_authority"(NEW."authority", NEW."actorId", NEW."principalHash");
  SELECT max("sequence") INTO latest_claim FROM "ProductionClaim" WHERE "itemId" = claim."itemId";
  SELECT * INTO previous FROM "ProductionLeaseEvent" WHERE "claimId" = claim."id" ORDER BY "sequence" DESC LIMIT 1;
  expiry := COALESCE(previous."expiresAt", claim."expiresAt");
  stamp := clock_timestamp();
  IF claim."sequence" IS DISTINCT FROM latest_claim OR NEW."sequence" IS DISTINCT FROM COALESCE(previous."sequence", 0) + 1
    OR (previous."id" IS NOT NULL AND previous."kind" <> 'RENEW') THEN
    RAISE EXCEPTION 'Production lease sequence is stale or terminal';
  END IF;
  IF NEW."kind" = 'CLEAR_EXPIRED_UNSTARTED' THEN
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
  IF NEW."kind" = 'RENEW' THEN
    IF NOT "marketplace_production_transfer_eligible"(claim."itemId")
      OR claim."quantity" IS DISTINCT FROM "marketplace_production_remaining"(claim."itemId")
      OR claim."requirementsDigest" IS DISTINCT FROM "marketplace_production_requirements_digest"(claim."itemId") THEN
      RAISE EXCEPTION 'Production renewal requires fresh eligible exact remaining requirements';
    END IF;
    NEW."expiresAt" := stamp + make_interval(secs => NEW."leaseSeconds");
    IF NEW."expiresAt" <= expiry THEN RAISE EXCEPTION 'Production renewal must extend the lease'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ProductionClaim_guard" BEFORE INSERT ON "ProductionClaim" FOR EACH ROW EXECUTE FUNCTION "guard_production_claim"();
CREATE TRIGGER "ProductionLeaseEvent_guard" BEFORE INSERT ON "ProductionLeaseEvent" FOR EACH ROW EXECUTE FUNCTION "guard_production_lease_event"();
CREATE TRIGGER "ProductionClaim_append_only" BEFORE UPDATE OR DELETE ON "ProductionClaim" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ProductionLeaseEvent_append_only" BEFORE UPDATE OR DELETE ON "ProductionLeaseEvent" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;
