BEGIN;

-- Additive preview registry only. The MARKETPLACE order barrier and every
-- legacy quote, currency, FX, Vault, and settlement constraint remain intact.
CREATE TABLE "CheckoutQuote" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "buyerId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "profileVersionId" TEXT NOT NULL REFERENCES "PricingProfileVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "controlRevision" INTEGER NOT NULL,
  "input" JSONB NOT NULL,
  "inputDigest" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "snapshotDigest" TEXT NOT NULL,
  "currency" TEXT NOT NULL DEFAULT 'GBP',
  "chargePence" INTEGER NOT NULL,
  "evaluatedAt" TIMESTAMPTZ(3) NOT NULL,
  "expiresAt" TIMESTAMPTZ(3) NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "CheckoutQuote_currency" CHECK ("currency" = 'GBP'),
  CONSTRAINT "CheckoutQuote_amount" CHECK ("chargePence" BETWEEN 1 AND 99999999),
  CONSTRAINT "CheckoutQuote_revision" CHECK ("controlRevision" >= 0),
  CONSTRAINT "CheckoutQuote_digests" CHECK ("inputDigest" ~ '^[a-f0-9]{64}$' AND "snapshotDigest" ~ '^[a-f0-9]{64}$'),
  CONSTRAINT "CheckoutQuote_expiry" CHECK ("expiresAt" > "evaluatedAt" AND "expiresAt" <= "evaluatedAt" + interval '10 minutes'),
  CONSTRAINT "CheckoutQuote_objects" CHECK (jsonb_typeof("input") = 'object' AND jsonb_typeof("snapshot") = 'object'
    AND octet_length("input"::text) <= 524288 AND octet_length("snapshot"::text) <= 4194304)
);
CREATE INDEX "CheckoutQuote_buyerId_createdAt_idx" ON "CheckoutQuote"("buyerId", "createdAt");
CREATE INDEX "CheckoutQuote_profileVersionId_idx" ON "CheckoutQuote"("profileVersionId");
CREATE INDEX "CheckoutQuote_expiresAt_idx" ON "CheckoutQuote"("expiresAt");
CREATE TRIGGER "CheckoutQuote_append_only" BEFORE UPDATE OR DELETE ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "check_marketplace_checkout_quote"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  config_version "PricingProfileVersion";
  product JSONB;
  item JSONB;
  artifact JSONB;
  calculation JSONB := NEW."snapshot"->'calculation';
  items JSONB := calculation->'lines';
  products JSONB := NEW."snapshot"->'products';
  inputs JSONB := NEW."input"#>'{basket,lines}';
  total BIGINT := 0;
  tax_total BIGINT := 0;
  copies BIGINT := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  -- Match the asset/listing mutation fence; do not infer storage readiness here.
  PERFORM pg_advisory_xact_lock(741001, 1);
  SELECT v.* INTO config_version FROM "PricingProfileVersion" v JOIN "PricingProfile" p ON p."activeVersionId" = v."id"
    WHERE v."id" = NEW."profileVersionId";
  IF NOT FOUND OR (config_version."startsAt" IS NOT NULL AND config_version."startsAt" > NEW."evaluatedAt")
    OR (config_version."endsAt" IS NOT NULL AND (config_version."endsAt" <= NEW."evaluatedAt" OR NEW."expiresAt" > config_version."endsAt")) THEN
    RAISE EXCEPTION 'A quote requires a current pricing version and an unexpired preview';
  END IF;
  IF NEW."controlRevision" <> COALESCE((SELECT "revision" FROM "MarketplaceControl" WHERE "id" = 'marketplace'), 0) THEN
    RAISE EXCEPTION 'Quote control revision changed';
  END IF;
  IF NEW."snapshot"->>'version' IS DISTINCT FROM '1' OR NEW."input"#>>'{basket,version}' IS DISTINCT FROM '1'
    OR NEW."input"->>'billingCountry' IS DISTINCT FROM 'GB'
    OR calculation->>'currency' IS DISTINCT FROM 'GBP' OR calculation->>'version' IS DISTINCT FROM '1'
    OR calculation->>'profileVersionId' IS DISTINCT FROM NEW."profileVersionId"
    OR (calculation->>'evaluatedAt')::timestamptz IS DISTINCT FROM NEW."evaluatedAt"
    OR calculation->>'chargeValid' IS DISTINCT FROM 'true' OR calculation->'hardBreaches' IS DISTINCT FROM '[]'::jsonb
    OR jsonb_typeof(items) IS DISTINCT FROM 'array' OR jsonb_typeof(products) IS DISTINCT FROM 'array'
    OR jsonb_typeof(inputs) IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Invalid marketplace quote snapshot';
  END IF;
  IF jsonb_array_length(items) NOT BETWEEN 1 AND 1000 OR jsonb_array_length(inputs) <> jsonb_array_length(items)
    OR jsonb_array_length(products) NOT BETWEEN 1 AND 1000
    OR (SELECT count(DISTINCT p->>'versionId') FROM jsonb_array_elements(products) p) <> jsonb_array_length(products)
    OR (SELECT count(DISTINCT p->>'listingId') FROM jsonb_array_elements(products) p) <> jsonb_array_length(products)
    OR (SELECT count(DISTINCT p->>'rootId') FROM jsonb_array_elements(products) p) <> jsonb_array_length(products)
    OR (SELECT count(DISTINCT (l->>'versionId', l->>'format')) FROM jsonb_array_elements(items) l) <> jsonb_array_length(items) THEN
    RAISE EXCEPTION 'Quote lines must have unique publication editions and formats';
  END IF;
  FOR product IN SELECT value FROM jsonb_array_elements(products) LOOP
    IF NOT EXISTS (SELECT 1 FROM "MarketplaceListing" l JOIN "PublicationVersion" v ON v."id" = l."versionId"
      JOIN "Category" c ON c."id" = l."categoryId" JOIN "PublicationQualification" q ON q."versionId" = v."id"
      JOIN "ListingReview" r ON r."listingId" = l."id" AND r."listingRevision" = l."revision"
      WHERE l."id" = product->>'listingId' AND l."status" = 'ACTIVE' AND c."enabled"
        AND l."revision" = (product->>'listingRevision')::integer AND l."title" = product->>'title'
        AND v."id" = product->>'versionId' AND v."rootSubmissionId" = product->>'rootId'
        AND v."authorId" = product->>'authorId' AND v."authorNameSnapshot" IS NOT DISTINCT FROM product->>'authorName'
        AND v."edition" = (product->>'edition')::integer AND q."printProfile" = product->>'printProfile'
        AND r."id" = product->>'reviewId' AND r."decision" = 'APPROVE' AND r."versionId" = v."id"
        AND r."metadataDigest" = product->>'metadataDigest' AND r."metadataSnapshot" = "listing_metadata"(l)
        AND NOT EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = v."id" AND s."suspended")) THEN
      RAISE EXCEPTION 'Quote publication must match an available reviewed edition';
    END IF;
    IF jsonb_typeof(product->'artifacts') IS DISTINCT FROM 'array' THEN RAISE EXCEPTION 'Quote artifacts are required'; END IF;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(product->'artifacts') a WHERE a->>'kind' = 'PRINT')
      OR jsonb_array_length(product->'artifacts') <> (SELECT count(*) FROM "PublicationArtifact" WHERE "versionId" = product->>'versionId' AND "kind" IN ('PRINT', 'READING'))
      OR (SELECT count(DISTINCT a->>'id') FROM jsonb_array_elements(product->'artifacts') a) <> jsonb_array_length(product->'artifacts') THEN
      RAISE EXCEPTION 'Quote must include the exact retained PDF descriptors';
    END IF;
    FOR artifact IN SELECT value FROM jsonb_array_elements(product->'artifacts') LOOP
      IF NOT EXISTS (SELECT 1 FROM "PublicationArtifact" a WHERE a."id" = artifact->>'id' AND a."versionId" = product->>'versionId'
        AND a."kind"::text = artifact->>'kind' AND a."kind" IN ('PRINT', 'READING') AND a."sha256" = artifact->>'sha256'
        AND a."byteLength" = (artifact->>'byteLength')::integer AND a."pageCount" IS NOT DISTINCT FROM (artifact->>'pageCount')::integer
        AND a."widthPt" IS NOT DISTINCT FROM (artifact->>'widthPt')::double precision AND a."heightPt" IS NOT DISTINCT FROM (artifact->>'heightPt')::double precision) THEN
        RAISE EXCEPTION 'Quote artifact identity mismatch';
      END IF;
    END LOOP;
    IF NOT EXISTS (SELECT 1 FROM jsonb_array_elements(items) l WHERE l->>'versionId' = product->>'versionId') THEN
      RAISE EXCEPTION 'Unused quote publication';
    END IF;
  END LOOP;
  FOR item IN SELECT value FROM jsonb_array_elements(items) LOOP
    SELECT p INTO product FROM jsonb_array_elements(products) p WHERE p->>'versionId' = item->>'versionId';
    IF product IS NULL OR item->>'authorId' IS DISTINCT FROM product->>'authorId' OR item->>'rootId' IS DISTINCT FROM product->>'rootId'
      OR item->>'format' IS NULL OR item->>'format' NOT IN ('PHYSICAL', 'DIGITAL')
      OR NOT EXISTS (SELECT 1 FROM jsonb_array_elements(inputs) i WHERE i->>'listingId' = product->>'listingId'
        AND i->>'versionId' = item->>'versionId' AND i->>'format' = item->>'format' AND i->'quantity' = item->'quantity')
      OR NOT EXISTS (SELECT 1 FROM "MarketplaceListing" l WHERE l."id" = product->>'listingId'
        AND CASE WHEN item->>'format' = 'PHYSICAL' THEN l."physicalEnabled" ELSE l."digitalEnabled" END) THEN
      RAISE EXCEPTION 'Quote line identity or format mismatch';
    END IF;
    IF COALESCE(item->>'quantity', '') !~ '^[1-9][0-9]*$' OR (item->>'quantity')::bigint > 10000
      OR (item->>'format' = 'DIGITAL' AND item->>'quantity' <> '1')
      OR EXISTS (SELECT 1 FROM unnest(ARRAY['grossPence', 'netPence', 'taxPence', 'commissionPence', 'eligibleNetPence']) k
        WHERE COALESCE(item->>k, '') !~ '^(0|[1-9][0-9]*)$' OR (item->>k)::bigint > 99999999)
      OR (item->>'netPence')::bigint + (item->>'taxPence')::bigint <> (item->>'grossPence')::bigint THEN
      RAISE EXCEPTION 'Invalid quote line amounts';
    END IF;
    IF (item->>'authorId' = NEW."buyerId" AND (item->>'commissionEligibility' IS DISTINCT FROM 'SELF_PURCHASE'
        OR item->>'commissionPence' <> '0' OR item->>'eligibleNetPence' <> '0'))
      OR (item->>'authorId' <> NEW."buyerId" AND (item->>'commissionEligibility' IS DISTINCT FROM 'ELIGIBLE'
        OR item->'eligibleNetPence' IS DISTINCT FROM item->'netPence')) THEN
      RAISE EXCEPTION 'Quote commission eligibility must use the actual buyer';
    END IF;
    total := total + (item->>'grossPence')::bigint;
    tax_total := tax_total + (item->>'taxPence')::bigint;
    IF item->>'format' = 'PHYSICAL' THEN copies := copies + (item->>'quantity')::bigint; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM unnest(ARRAY['grossPence', 'netPence', 'taxPence']) k
      WHERE COALESCE(calculation->'shipping'->>k, '') !~ '^(0|[1-9][0-9]*)$' OR (calculation->'shipping'->>k)::bigint > 99999999)
    OR (calculation#>>'{shipping,netPence}')::bigint + (calculation#>>'{shipping,taxPence}')::bigint <> (calculation#>>'{shipping,grossPence}')::bigint
    OR total + (calculation#>>'{shipping,grossPence}')::bigint <> NEW."chargePence"
    OR (calculation->>'chargePence')::bigint IS DISTINCT FROM NEW."chargePence"::bigint
    OR tax_total + (calculation#>>'{shipping,taxPence}')::bigint IS DISTINCT FROM (calculation->>'taxPence')::bigint
    OR NEW."chargePence"::bigint - (calculation->>'taxPence')::bigint IS DISTINCT FROM (calculation->>'netRevenuePence')::bigint THEN
    RAISE EXCEPTION 'Quote header and line totals must agree';
  END IF;
  IF (copies = 0 AND (NEW."input"->'shippingAddress' IS DISTINCT FROM 'null'::jsonb OR calculation#>>'{shipping,grossPence}' <> '0'))
    OR (copies > 0 AND (NEW."input"#>>'{shippingAddress,country}' IS DISTINCT FROM 'GB'
      OR COALESCE(NEW."input"#>>'{shippingAddress,name}', '') = '' OR COALESCE(NEW."input"#>>'{shippingAddress,line1}', '') = ''
      OR COALESCE(NEW."input"#>>'{shippingAddress,city}', '') = '' OR COALESCE(NEW."input"#>>'{shippingAddress,postcode}', '') = '')) THEN
    RAISE EXCEPTION 'Quote address must match its physical formats';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutQuote_consistency" BEFORE INSERT ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "check_marketplace_checkout_quote"();

COMMIT;
