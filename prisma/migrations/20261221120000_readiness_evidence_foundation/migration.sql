BEGIN;

-- Additive evidence foundation only: no seeds, trusted keys, grants, or control enablement.
CREATE TYPE "ReadinessScope" AS ENUM ('DIGITAL_SALES', 'PHYSICAL_SALES', 'PRODUCTION');
CREATE TYPE "ReadinessPolicyKind" AS ENUM (
  'COMMERCE_CORE', 'CONTENT_RIGHTS', 'PRIVACY', 'SHARED_ECONOMICS',
  'DIGITAL_TERMS', 'DIGITAL_ECONOMICS', 'DIGITAL_FINANCE',
  'PHYSICAL_ECONOMICS', 'SHIPPING', 'PHYSICAL_DELIVERY', 'PHYSICAL_FINANCE', 'PRODUCTION_SERVICE',
  'RETENTION_MASTERS', 'RETENTION_DIGITAL_COPIES', 'RETENTION_EDITIONS',
  'RETENTION_PURCHASE_FINANCE', 'RETENTION_RIGHTS_CONSENT', 'RETENTION_PHYSICAL_FULFILLMENT'
);

-- Same restricted serialization as readiness-policy.ts. ASCII keys avoid UTF-16
-- versus UTF-8 sorting ambiguity; Unicode text values are preserved.
CREATE FUNCTION "readiness_canonical_json"(value JSONB, depth INTEGER DEFAULT 0)
RETURNS TEXT LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE result TEXT;
BEGIN
  IF depth > 16 THEN RAISE EXCEPTION 'Readiness JSON nesting limit exceeded'; END IF;
  CASE jsonb_typeof(value)
    WHEN 'object' THEN
      IF (SELECT count(*) FROM jsonb_object_keys(value)) > 1000 OR
         EXISTS (SELECT 1 FROM jsonb_object_keys(value) AS k WHERE k !~ '^[A-Za-z0-9_./:-]{1,200}$')
      THEN RAISE EXCEPTION 'Invalid readiness JSON keys'; END IF;
      SELECT '{' || coalesce(string_agg(to_jsonb(k)::text || ':' || "readiness_canonical_json"(v, depth + 1), ',' ORDER BY k COLLATE "C"), '') || '}'
        INTO result FROM jsonb_each(value) AS items(k, v);
    WHEN 'array' THEN
      IF jsonb_array_length(value) > 1000 THEN RAISE EXCEPTION 'Readiness array limit exceeded'; END IF;
      SELECT '[' || coalesce(string_agg("readiness_canonical_json"(v, depth + 1), ',' ORDER BY ordinal), '') || ']'
        INTO result FROM jsonb_array_elements(value) WITH ORDINALITY AS items(v, ordinal);
    WHEN 'number' THEN
      IF value::text !~ '^-?(0|[1-9][0-9]*)$' OR abs(value::text::numeric) > 9007199254740991
      THEN RAISE EXCEPTION 'Readiness requires safe integers'; END IF;
      result := value::text;
    ELSE result := value::text;
  END CASE;
  IF octet_length(result) > 65536 THEN RAISE EXCEPTION 'Readiness JSON size limit exceeded'; END IF;
  RETURN result;
END;
$$;
CREATE FUNCTION "readiness_json_digest"(value JSONB) RETURNS TEXT LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT encode(sha256(convert_to("readiness_canonical_json"(value), 'UTF8')), 'hex');
$$;
CREATE FUNCTION "readiness_required_policy_kinds"(scope "ReadinessScope")
RETURNS TEXT[] LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT CASE scope
    WHEN 'DIGITAL_SALES' THEN ARRAY['COMMERCE_CORE','CONTENT_RIGHTS','PRIVACY','SHARED_ECONOMICS',
      'RETENTION_MASTERS','RETENTION_EDITIONS','RETENTION_PURCHASE_FINANCE','RETENTION_RIGHTS_CONSENT',
      'DIGITAL_TERMS','DIGITAL_ECONOMICS','DIGITAL_FINANCE','RETENTION_DIGITAL_COPIES']
    WHEN 'PHYSICAL_SALES' THEN ARRAY['COMMERCE_CORE','CONTENT_RIGHTS','PRIVACY','SHARED_ECONOMICS',
      'RETENTION_MASTERS','RETENTION_EDITIONS','RETENTION_PURCHASE_FINANCE','RETENTION_RIGHTS_CONSENT',
      'PHYSICAL_ECONOMICS','SHIPPING','PHYSICAL_DELIVERY','PHYSICAL_FINANCE','PRODUCTION_SERVICE','RETENTION_PHYSICAL_FULFILLMENT']
    WHEN 'PRODUCTION' THEN ARRAY['CONTENT_RIGHTS','PRIVACY','PRODUCTION_SERVICE','PHYSICAL_DELIVERY',
      'RETENTION_MASTERS','RETENTION_EDITIONS','RETENTION_RIGHTS_CONSENT','RETENTION_PHYSICAL_FULFILLMENT']
  END;
$$;

CREATE TABLE "ReadinessPolicyVersion" (
  "id" TEXT PRIMARY KEY, "environmentId" TEXT NOT NULL, "kind" "ReadinessPolicyKind" NOT NULL,
  "version" INTEGER NOT NULL CHECK ("version" > 0), "content" JSONB NOT NULL,
  "contentDigest" TEXT NOT NULL CHECK ("contentDigest" ~ '^[a-f0-9]{64}$'),
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (length("environmentId") BETWEEN 1 AND 200),
  CHECK (jsonb_typeof("content") = 'object'),
  CHECK ("contentDigest" = "readiness_json_digest"(jsonb_build_object(
    'domain', 'titchybooks:readiness-policy-content:v1', 'environmentId', "environmentId", 'kind', "kind", 'content', "content")))
);
CREATE UNIQUE INDEX "ReadinessPolicyVersion_environmentId_kind_version_key" ON "ReadinessPolicyVersion"("environmentId", "kind", "version");
CREATE UNIQUE INDEX "ReadinessPolicyVersion_id_kind_contentDigest_key" ON "ReadinessPolicyVersion"("id", "kind", "contentDigest");
CREATE INDEX "ReadinessPolicyVersion_actorId_createdAt_idx" ON "ReadinessPolicyVersion"("actorId", "createdAt");

CREATE TABLE "ReadinessPolicyManifest" (
  "id" TEXT PRIMARY KEY, "environmentId" TEXT NOT NULL, "recoveryEpoch" TEXT NOT NULL,
  "scope" "ReadinessScope" NOT NULL, "targetDigest" TEXT NOT NULL CHECK ("targetDigest" ~ '^[a-f0-9]{64}$'),
  "releaseDigest" TEXT NOT NULL CHECK ("releaseDigest" ~ '^[a-f0-9]{64}$'),
  "dependencyDigest" TEXT NOT NULL CHECK ("dependencyDigest" ~ '^[a-f0-9]{64}$'),
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (length("environmentId") BETWEEN 1 AND 200 AND length("recoveryEpoch") BETWEEN 1 AND 200)
);
CREATE UNIQUE INDEX "ReadinessManifest_identity_key" ON "ReadinessPolicyManifest"("environmentId", "recoveryEpoch", "scope", "targetDigest", "releaseDigest", "dependencyDigest");
CREATE INDEX "ReadinessPolicyManifest_actorId_createdAt_idx" ON "ReadinessPolicyManifest"("actorId", "createdAt");
CREATE INDEX "ReadinessPolicyManifest_scope_createdAt_idx" ON "ReadinessPolicyManifest"("scope", "createdAt");
CREATE TABLE "ReadinessPolicyDependency" (
  "manifestId" TEXT NOT NULL REFERENCES "ReadinessPolicyManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "kind" "ReadinessPolicyKind" NOT NULL, "policyId" TEXT NOT NULL, "contentDigest" TEXT NOT NULL,
  PRIMARY KEY ("manifestId", "kind"),
  FOREIGN KEY ("policyId", "kind", "contentDigest") REFERENCES "ReadinessPolicyVersion"("id", "kind", "contentDigest") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "ReadinessPolicyDependency_policyId_kind_contentDigest_idx" ON "ReadinessPolicyDependency"("policyId", "kind", "contentDigest");

CREATE TABLE "ReadinessVerificationChallenge" (
  "id" TEXT PRIMARY KEY, "manifestId" TEXT NOT NULL REFERENCES "ReadinessPolicyManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "runId" TEXT NOT NULL, "nonce" TEXT NOT NULL CHECK ("nonce" ~ '^[A-Za-z0-9_-]{43}$'),
  "generation" INTEGER NOT NULL CHECK ("generation" > 0), "registryRevision" INTEGER NOT NULL CHECK ("registryRevision" > 0),
  "verifierIdentity" TEXT NOT NULL CHECK (length("verifierIdentity") BETWEEN 1 AND 200), "binding" JSONB NOT NULL,
  "requestedById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "issuedAt" TIMESTAMPTZ(3) NOT NULL, "expiresAt" TIMESTAMPTZ(3) NOT NULL CHECK ("expiresAt" > "issuedAt")
);
CREATE UNIQUE INDEX "ReadinessVerificationChallenge_runId_key" ON "ReadinessVerificationChallenge"("runId");
CREATE UNIQUE INDEX "ReadinessVerificationChallenge_nonce_key" ON "ReadinessVerificationChallenge"("nonce");
CREATE INDEX "ReadinessVerificationChallenge_manifestId_issuedAt_idx" ON "ReadinessVerificationChallenge"("manifestId", "issuedAt");
CREATE INDEX "ReadinessVerificationChallenge_requestedById_issuedAt_idx" ON "ReadinessVerificationChallenge"("requestedById", "issuedAt");
CREATE TABLE "ReadinessTechnicalReceipt" (
  "id" TEXT PRIMARY KEY, "challengeId" TEXT NOT NULL REFERENCES "ReadinessVerificationChallenge"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "manifestId" TEXT NOT NULL REFERENCES "ReadinessPolicyManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "generation" INTEGER NOT NULL CHECK ("generation" > 0), "keyId" TEXT NOT NULL,
  "verifierIdentity" TEXT NOT NULL, "envelope" JSONB NOT NULL,
  "receiptDigest" TEXT NOT NULL CHECK ("receiptDigest" = "readiness_json_digest"("envelope")),
  "issuedAt" TIMESTAMPTZ(3) NOT NULL, "expiresAt" TIMESTAMPTZ(3) NOT NULL CHECK ("expiresAt" > "issuedAt"),
  "ingestedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ReadinessTechnicalReceipt_challengeId_key" ON "ReadinessTechnicalReceipt"("challengeId");
CREATE UNIQUE INDEX "ReadinessTechnicalReceipt_receiptDigest_key" ON "ReadinessTechnicalReceipt"("receiptDigest");
CREATE UNIQUE INDEX "ReadinessTechnicalReceipt_id_manifestId_generation_key" ON "ReadinessTechnicalReceipt"("id", "manifestId", "generation");
CREATE INDEX "ReadinessTechnicalReceipt_manifestId_ingestedAt_idx" ON "ReadinessTechnicalReceipt"("manifestId", "ingestedAt");
CREATE INDEX "ReadinessTechnicalReceipt_keyId_ingestedAt_idx" ON "ReadinessTechnicalReceipt"("keyId", "ingestedAt");
CREATE TABLE "ReadinessCommercialApproval" (
  "id" TEXT PRIMARY KEY, "manifestId" TEXT NOT NULL REFERENCES "ReadinessPolicyManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "approvedAt" TIMESTAMPTZ(3) NOT NULL, "expiresAt" TIMESTAMPTZ(3) NOT NULL CHECK ("expiresAt" > "approvedAt")
);
CREATE UNIQUE INDEX "ReadinessCommercialApproval_id_manifestId_key" ON "ReadinessCommercialApproval"("id", "manifestId");
CREATE INDEX "ReadinessCommercialApproval_manifestId_approvedAt_idx" ON "ReadinessCommercialApproval"("manifestId", "approvedAt");
CREATE INDEX "ReadinessCommercialApproval_actorId_approvedAt_idx" ON "ReadinessCommercialApproval"("actorId", "approvedAt");
CREATE TABLE "ReadinessLaunchApproval" (
  "id" TEXT PRIMARY KEY, "manifestId" TEXT NOT NULL REFERENCES "ReadinessPolicyManifest"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "generation" INTEGER NOT NULL CHECK ("generation" > 0), "commercialApprovalId" TEXT NOT NULL, "receiptId" TEXT NOT NULL,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "approvedAt" TIMESTAMPTZ(3) NOT NULL, "expiresAt" TIMESTAMPTZ(3) NOT NULL CHECK ("expiresAt" > "approvedAt"),
  FOREIGN KEY ("commercialApprovalId", "manifestId") REFERENCES "ReadinessCommercialApproval"("id", "manifestId") ON DELETE RESTRICT ON UPDATE CASCADE,
  FOREIGN KEY ("receiptId", "manifestId", "generation") REFERENCES "ReadinessTechnicalReceipt"("id", "manifestId", "generation") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ReadinessLaunchApproval_manifestId_generation_key" ON "ReadinessLaunchApproval"("manifestId", "generation");
CREATE INDEX "ReadinessLaunchApproval_commercialApprovalId_manifestId_idx" ON "ReadinessLaunchApproval"("commercialApprovalId", "manifestId");
CREATE INDEX "ReadinessLaunchApproval_receiptId_manifestId_generation_idx" ON "ReadinessLaunchApproval"("receiptId", "manifestId", "generation");
CREATE INDEX "ReadinessLaunchApproval_actorId_approvedAt_idx" ON "ReadinessLaunchApproval"("actorId", "approvedAt");
CREATE TABLE "ReadinessRevocation" (
  "id" TEXT PRIMARY KEY, "launchApprovalId" TEXT NOT NULL REFERENCES "ReadinessLaunchApproval"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ReadinessRevocation_launchApprovalId_key" ON "ReadinessRevocation"("launchApprovalId");
CREATE INDEX "ReadinessRevocation_actorId_createdAt_idx" ON "ReadinessRevocation"("actorId", "createdAt");

CREATE FUNCTION "readiness_human_record_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; current_role "UserRole";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  actor := coalesce(to_jsonb(NEW)->>'requestedById', to_jsonb(NEW)->>'actorId');
  SELECT "role" INTO current_role FROM "User" WHERE "id" = actor FOR SHARE;
  IF current_role IS DISTINCT FROM 'ADMIN'::"UserRole" THEN RAISE EXCEPTION 'Current readiness administrator required'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessPolicyVersion_actor_guard" BEFORE INSERT ON "ReadinessPolicyVersion" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();
CREATE TRIGGER "ReadinessPolicyManifest_actor_guard" BEFORE INSERT ON "ReadinessPolicyManifest" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();
CREATE TRIGGER "ReadinessVerificationChallenge_actor_guard" BEFORE INSERT ON "ReadinessVerificationChallenge" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();
CREATE TRIGGER "ReadinessCommercialApproval_actor_guard" BEFORE INSERT ON "ReadinessCommercialApproval" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();
CREATE TRIGGER "ReadinessLaunchApproval_actor_guard" BEFORE INSERT ON "ReadinessLaunchApproval" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();
CREATE TRIGGER "ReadinessRevocation_actor_guard" BEFORE INSERT ON "ReadinessRevocation" FOR EACH ROW EXECUTE FUNCTION "readiness_human_record_guard"();

CREATE FUNCTION "readiness_manifest_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manifest_id TEXT; manifest "ReadinessPolicyManifest"%ROWTYPE; required TEXT[]; refs JSONB; actual TEXT[];
BEGIN
  manifest_id := CASE WHEN TG_TABLE_NAME = 'ReadinessPolicyManifest' THEN to_jsonb(NEW)->>'id' ELSE to_jsonb(NEW)->>'manifestId' END;
  SELECT * INTO STRICT manifest FROM "ReadinessPolicyManifest" WHERE "id" = manifest_id;
  required := "readiness_required_policy_kinds"(manifest."scope");
  SELECT array_agg(d."kind"::text ORDER BY d."kind"::text COLLATE "C"), jsonb_agg(jsonb_build_object(
    'kind', d."kind", 'policyId', d."policyId", 'contentDigest', d."contentDigest") ORDER BY d."kind"::text COLLATE "C")
    INTO actual, refs FROM "ReadinessPolicyDependency" d WHERE d."manifestId" = manifest_id;
  IF actual IS NULL OR NOT (actual @> required AND required @> actual) OR cardinality(actual) <> cardinality(required) OR
     EXISTS (SELECT 1 FROM "ReadinessPolicyDependency" d JOIN "ReadinessPolicyVersion" p ON p."id" = d."policyId"
       WHERE d."manifestId" = manifest_id AND p."environmentId" <> manifest."environmentId") OR
     manifest."dependencyDigest" <> "readiness_json_digest"(jsonb_build_object(
       'domain', 'titchybooks:readiness-policy-manifest:v1', 'scope', manifest."scope", 'references', refs))
  THEN RAISE EXCEPTION 'Readiness manifest dependencies are incomplete or inconsistent'; END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "ReadinessPolicyManifest_complete" AFTER INSERT ON "ReadinessPolicyManifest" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "readiness_manifest_complete"();
CREATE CONSTRAINT TRIGGER "ReadinessPolicyDependency_complete" AFTER INSERT ON "ReadinessPolicyDependency" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "readiness_manifest_complete"();

CREATE FUNCTION "readiness_challenge_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE manifest "ReadinessPolicyManifest"%ROWTYPE; expected JSONB;
BEGIN
  SELECT * INTO STRICT manifest FROM "ReadinessPolicyManifest" WHERE "id" = NEW."manifestId" FOR KEY SHARE;
  expected := jsonb_build_object('id', NEW."id", 'runId', NEW."runId", 'nonce', NEW."nonce",
    'environmentId', manifest."environmentId", 'recoveryEpoch', manifest."recoveryEpoch", 'scope', manifest."scope",
    'targetDigest', manifest."targetDigest", 'releaseDigest', manifest."releaseDigest", 'dependencyDigest', manifest."dependencyDigest",
    'generation', NEW."generation", 'registryRevision', NEW."registryRevision", 'verifierIdentity', NEW."verifierIdentity",
    'issuedAt', to_char(NEW."issuedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'expiresAt', to_char(NEW."expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
  IF NEW."binding" IS DISTINCT FROM expected THEN RAISE EXCEPTION 'Readiness challenge binding mismatch'; END IF;
  PERFORM "readiness_canonical_json"(NEW."binding");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessVerificationChallenge_binding_guard" BEFORE INSERT ON "ReadinessVerificationChallenge" FOR EACH ROW EXECUTE FUNCTION "readiness_challenge_guard"();

-- Structural backstops do not replace application ECDSA/workload verification.
-- The database contains no signing authority and no technical override switch.
CREATE FUNCTION "readiness_receipt_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE challenge "ReadinessVerificationChallenge"%ROWTYPE; body JSONB; field TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT * INTO STRICT challenge FROM "ReadinessVerificationChallenge" WHERE "id" = NEW."challengeId" FOR KEY SHARE;
  body := NEW."envelope"->'body';
  IF jsonb_typeof(body) IS DISTINCT FROM 'object' OR coalesce(NEW."envelope"->>'signature', '') !~ '^[A-Za-z0-9_-]{86}$' OR
     NEW."manifestId" <> challenge."manifestId" OR NEW."generation" <> challenge."generation" OR
     body->>'domain' IS DISTINCT FROM 'titchybooks:readiness-technical-receipt:v1' OR
     body->>'schema' IS DISTINCT FROM '1' OR body->>'algorithm' IS DISTINCT FROM 'ES256-P1363' OR
     body->>'serialization' IS DISTINCT FROM 'titchybooks-canonical-json-v1' OR
     body->>'reportId' IS DISTINCT FROM NEW."id" OR body->>'challengeId' IS DISTINCT FROM NEW."challengeId" OR
     body->>'keyId' IS DISTINCT FROM NEW."keyId" OR body->>'verifierIdentity' IS DISTINCT FROM NEW."verifierIdentity" OR
     NEW."issuedAt" < challenge."issuedAt" OR NEW."issuedAt" >= challenge."expiresAt" OR
     NEW."ingestedAt" < NEW."issuedAt" OR NEW."ingestedAt" >= challenge."expiresAt" OR
     body->>'issuedAt' IS DISTINCT FROM to_char(NEW."issuedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') OR
     body->>'expiresAt' IS DISTINCT FROM to_char(NEW."expiresAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
  THEN RAISE EXCEPTION 'Readiness receipt identity mismatch'; END IF;
  FOREACH field IN ARRAY ARRAY['runId','nonce','environmentId','recoveryEpoch','scope','generation','registryRevision',
    'targetDigest','releaseDigest','dependencyDigest','verifierIdentity'] LOOP
    IF body->field IS DISTINCT FROM challenge."binding"->field THEN RAISE EXCEPTION 'Readiness receipt binding mismatch'; END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessTechnicalReceipt_binding_guard" BEFORE INSERT ON "ReadinessTechnicalReceipt" FOR EACH ROW EXECUTE FUNCTION "readiness_receipt_guard"();
CREATE FUNCTION "readiness_launch_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE commercial "ReadinessCommercialApproval"%ROWTYPE; receipt "ReadinessTechnicalReceipt"%ROWTYPE;
BEGIN
  SELECT * INTO STRICT commercial FROM "ReadinessCommercialApproval" WHERE "id" = NEW."commercialApprovalId" FOR KEY SHARE;
  SELECT * INTO STRICT receipt FROM "ReadinessTechnicalReceipt" WHERE "id" = NEW."receiptId" FOR KEY SHARE;
  IF NEW."approvedAt" < commercial."approvedAt" OR NEW."approvedAt" < receipt."issuedAt" OR
     NEW."expiresAt" > commercial."expiresAt" OR NEW."expiresAt" > receipt."expiresAt" OR
     NEW."approvedAt" >= commercial."expiresAt" OR NEW."approvedAt" >= receipt."expiresAt"
  THEN RAISE EXCEPTION 'Readiness launch exceeds approval or evidence validity'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessLaunchApproval_validity_guard" BEFORE INSERT ON "ReadinessLaunchApproval" FOR EACH ROW EXECUTE FUNCTION "readiness_launch_guard"();

CREATE TRIGGER "ReadinessPolicyVersion_append_only" BEFORE UPDATE OR DELETE ON "ReadinessPolicyVersion" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessPolicyManifest_append_only" BEFORE UPDATE OR DELETE ON "ReadinessPolicyManifest" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessPolicyDependency_append_only" BEFORE UPDATE OR DELETE ON "ReadinessPolicyDependency" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessVerificationChallenge_append_only" BEFORE UPDATE OR DELETE ON "ReadinessVerificationChallenge" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessTechnicalReceipt_append_only" BEFORE UPDATE OR DELETE ON "ReadinessTechnicalReceipt" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessCommercialApproval_append_only" BEFORE UPDATE OR DELETE ON "ReadinessCommercialApproval" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessLaunchApproval_append_only" BEFORE UPDATE OR DELETE ON "ReadinessLaunchApproval" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "ReadinessRevocation_append_only" BEFORE UPDATE OR DELETE ON "ReadinessRevocation" FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;
