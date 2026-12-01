BEGIN;

CREATE TYPE "PricingProfileKind" AS ENUM ('STANDARD', 'AUTOMATIC', 'CODE');
CREATE TYPE "PricingProfileAction" AS ENUM ('DRAFT', 'PUBLISH', 'ACTIVATE', 'DEACTIVATE');

CREATE TABLE "PricingProfile" (
  "id" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "revision" INTEGER NOT NULL DEFAULT 1,
  "draft" JSONB NOT NULL, "activeVersionId" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PricingProfile_valid" CHECK (length(btrim("name")) BETWEEN 1 AND 100 AND "revision" > 0
    AND jsonb_typeof("draft") = 'object' AND octet_length("draft"::text) <= 262144)
);
CREATE UNIQUE INDEX "PricingProfile_activeVersionId_key" ON "PricingProfile"("activeVersionId");

CREATE TABLE "PricingProfileVersion" (
  "id" TEXT PRIMARY KEY,
  "profileId" TEXT NOT NULL REFERENCES "PricingProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "number" INTEGER NOT NULL, "sourceRevision" INTEGER NOT NULL, "name" TEXT NOT NULL,
  "configuration" JSONB NOT NULL, "configurationDigest" TEXT NOT NULL,
  "kind" "PricingProfileKind" NOT NULL, "code" TEXT, "startsAt" TIMESTAMPTZ(3), "endsAt" TIMESTAMPTZ(3),
  "approvedById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "evidenceReference" TEXT NOT NULL, "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PricingProfileVersion_valid" CHECK ("number" > 0 AND "sourceRevision" > 0
    AND length(btrim("name")) BETWEEN 1 AND 100 AND "configurationDigest" ~ '^[a-f0-9]{64}$'
    AND jsonb_typeof("configuration") = 'object' AND octet_length("configuration"::text) <= 262144
    AND ("configuration"->>'currency') IS NOT DISTINCT FROM 'GBP'
    AND ("configuration"->'version') IS NOT DISTINCT FROM '1'::jsonb
    AND length(btrim("evidenceReference")) BETWEEN 1 AND 2000
    AND (("kind" = 'CODE' AND "code" IS NOT NULL AND "code" ~ '^[A-Z0-9_-]{1,40}$') OR ("kind" <> 'CODE' AND "code" IS NULL))
    AND ("kind" <> 'STANDARD' OR ("startsAt" IS NULL AND "endsAt" IS NULL))
    AND ("kind" <> 'AUTOMATIC' OR ("startsAt" IS NOT NULL AND "endsAt" IS NOT NULL))
    AND ("startsAt" IS NULL OR "endsAt" IS NULL OR "startsAt" < "endsAt"))
);
CREATE UNIQUE INDEX "PricingProfileVersion_profileId_number_key" ON "PricingProfileVersion"("profileId", "number");
CREATE UNIQUE INDEX "PricingProfileVersion_profileId_sourceRevision_key" ON "PricingProfileVersion"("profileId", "sourceRevision");
CREATE INDEX "PricingProfileVersion_approvedById_idx" ON "PricingProfileVersion"("approvedById");
ALTER TABLE "PricingProfile" ADD CONSTRAINT "PricingProfile_activeVersionId_fkey" FOREIGN KEY ("activeVersionId")
  REFERENCES "PricingProfileVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "PricingProfileEvent" (
  "id" TEXT PRIMARY KEY,
  "profileId" TEXT NOT NULL REFERENCES "PricingProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "revision" INTEGER NOT NULL, "action" "PricingProfileAction" NOT NULL,
  "versionId" TEXT REFERENCES "PricingProfileVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL, "snapshot" JSONB NOT NULL, "activationEvidence" JSONB, "hardLimitOverrideReason" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PricingProfileEvent_valid" CHECK ("revision" > 0 AND length(btrim("reason")) BETWEEN 1 AND 2000
    AND jsonb_typeof("snapshot") = 'object'
    AND (("action" = 'DRAFT' AND "versionId" IS NULL) OR ("action" <> 'DRAFT' AND "versionId" IS NOT NULL))
    AND (("action" = 'ACTIVATE' AND "activationEvidence" IS NOT NULL AND jsonb_typeof("activationEvidence") = 'object')
      OR ("action" <> 'ACTIVATE' AND "activationEvidence" IS NULL AND "hardLimitOverrideReason" IS NULL))
    AND ("hardLimitOverrideReason" IS NULL OR length(btrim("hardLimitOverrideReason")) BETWEEN 1 AND 2000))
);
CREATE UNIQUE INDEX "PricingProfileEvent_profileId_revision_key" ON "PricingProfileEvent"("profileId", "revision");
CREATE INDEX "PricingProfileEvent_versionId_idx" ON "PricingProfileEvent"("versionId");
CREATE INDEX "PricingProfileEvent_actorId_createdAt_idx" ON "PricingProfileEvent"("actorId", "createdAt");

CREATE TABLE "PricingSimulationScenario" (
  "id" TEXT PRIMARY KEY,
  "profileId" TEXT NOT NULL REFERENCES "PricingProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "name" TEXT NOT NULL, "input" JSONB NOT NULL, "configuration" JSONB NOT NULL, "configurationDigest" TEXT NOT NULL,
  "createdById" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PricingSimulationScenario_valid" CHECK (length(btrim("name")) BETWEEN 1 AND 100
    AND jsonb_typeof("input") = 'object' AND jsonb_typeof("configuration") = 'object'
    AND octet_length("input"::text) <= 262144 AND octet_length("configuration"::text) <= 262144
    AND "configurationDigest" ~ '^[a-f0-9]{64}$')
);
CREATE INDEX "PricingSimulationScenario_profileId_createdAt_idx" ON "PricingSimulationScenario"("profileId", "createdAt");
CREATE INDEX "PricingSimulationScenario_createdById_idx" ON "PricingSimulationScenario"("createdById");

CREATE FUNCTION immutable_pricing_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Pricing versions, events, and saved scenarios are append-only';
END $$;
CREATE TRIGGER "PricingProfileVersion_immutable" BEFORE UPDATE OR DELETE ON "PricingProfileVersion" FOR EACH ROW EXECUTE FUNCTION immutable_pricing_evidence();
CREATE TRIGGER "PricingProfileEvent_immutable" BEFORE UPDATE OR DELETE ON "PricingProfileEvent" FOR EACH ROW EXECUTE FUNCTION immutable_pricing_evidence();
CREATE TRIGGER "PricingSimulationScenario_immutable" BEFORE UPDATE OR DELETE ON "PricingSimulationScenario" FOR EACH ROW EXECUTE FUNCTION immutable_pricing_evidence();

CREATE FUNCTION guard_pricing_profile() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v "PricingProfileVersion"; conflict_count INTEGER;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Pricing profiles are retained'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."revision" <> 1 OR NEW."activeVersionId" IS NOT NULL THEN RAISE EXCEPTION 'New pricing profiles must be inactive drafts'; END IF;
    RETURN NEW;
  END IF;
  IF NEW."id" <> OLD."id" OR NEW."createdAt" <> OLD."createdAt" OR NEW."revision" <> OLD."revision" + 1 THEN
    RAISE EXCEPTION 'Pricing edits require the next revision';
  END IF;
  IF NEW."activeVersionId" IS DISTINCT FROM OLD."activeVersionId" THEN
    IF NEW."draft" <> OLD."draft" OR NEW."name" <> OLD."name" THEN RAISE EXCEPTION 'Activation cannot edit a pricing draft'; END IF;
    IF NEW."activeVersionId" IS NOT NULL THEN
      SELECT * INTO v FROM "PricingProfileVersion" WHERE "id" = NEW."activeVersionId";
      IF v."profileId" IS DISTINCT FROM NEW."id" THEN RAISE EXCEPTION 'Active version must belong to this pricing profile'; END IF;
      SELECT count(*) INTO conflict_count FROM "PricingProfile" p JOIN "PricingProfileVersion" other ON other."id" = p."activeVersionId"
      WHERE p."id" <> NEW."id" AND (
        (v."kind" = 'STANDARD' AND other."kind" = 'STANDARD') OR
        (v."kind" = 'CODE' AND other."kind" = 'CODE' AND v."code" = other."code") OR
        (v."kind" = 'AUTOMATIC' AND other."kind" = 'AUTOMATIC' AND v."startsAt" < other."endsAt" AND other."startsAt" < v."endsAt")
      );
      IF conflict_count <> 0 THEN RAISE EXCEPTION 'Conflicting Standard, code, or automatic pricing schedule'; END IF;
    END IF;
    -- No promotion may survive without a complete Standard fallback. Empty
    -- selection is allowed for deliberate shutdown, and fails closed in readers.
    IF EXISTS (SELECT 1 FROM "PricingProfile" p WHERE p."id" <> NEW."id" AND p."activeVersionId" IS NOT NULL)
       OR NEW."activeVersionId" IS NOT NULL THEN
      IF NOT (NEW."activeVersionId" IS NOT NULL AND v."kind" = 'STANDARD') AND NOT EXISTS (
        SELECT 1 FROM "PricingProfile" p JOIN "PricingProfileVersion" other ON other."id" = p."activeVersionId"
        WHERE p."id" <> NEW."id" AND other."kind" = 'STANDARD'
      ) THEN RAISE EXCEPTION 'Active pricing requires a Standard fallback'; END IF;
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PricingProfile_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PricingProfile" FOR EACH ROW EXECUTE FUNCTION guard_pricing_profile();

CREATE FUNCTION guard_pricing_version() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p "PricingProfile";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "id" FROM "User" WHERE "id" = NEW."approvedById" AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current pricing administrator required'; END IF;
  SELECT * INTO p FROM "PricingProfile" WHERE "id" = NEW."profileId";
  IF NEW."sourceRevision" IS DISTINCT FROM p."revision" OR NEW."name" IS DISTINCT FROM p."name"
    OR NEW."configuration" IS DISTINCT FROM p."draft"->'configuration'
    OR NEW."kind"::text IS DISTINCT FROM p."draft"->>'kind'
    OR NEW."code" IS DISTINCT FROM p."draft"->>'code'
    OR NEW."startsAt" IS DISTINCT FROM (p."draft"->>'startsAt')::timestamptz
    OR NEW."endsAt" IS DISTINCT FROM (p."draft"->>'endsAt')::timestamptz THEN
    RAISE EXCEPTION 'Publish the exact current pricing draft';
  END IF;
  IF NEW."number" <> COALESCE((SELECT max("number") FROM "PricingProfileVersion" WHERE "profileId" = NEW."profileId"), 0) + 1 THEN
    RAISE EXCEPTION 'Pricing version numbers must be sequential';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PricingProfileVersion_guard" BEFORE INSERT ON "PricingProfileVersion" FOR EACH ROW EXECUTE FUNCTION guard_pricing_version();

CREATE FUNCTION guard_pricing_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p "PricingProfile"; v "PricingProfileVersion";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "id" FROM "User" WHERE "id" = NEW."actorId" AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current pricing administrator required'; END IF;
  SELECT * INTO p FROM "PricingProfile" WHERE "id" = NEW."profileId";
  IF NEW."revision" IS DISTINCT FROM p."revision" OR NEW."snapshot" IS DISTINCT FROM
    jsonb_build_object('name', p."name", 'draft', p."draft", 'activeVersionId', p."activeVersionId") THEN
    RAISE EXCEPTION 'Pricing event must match the current profile revision';
  END IF;
  IF NEW."versionId" IS NOT NULL THEN
    SELECT * INTO v FROM "PricingProfileVersion" WHERE "id" = NEW."versionId";
    IF v."profileId" IS DISTINCT FROM p."id" THEN RAISE EXCEPTION 'Pricing event version belongs to another profile'; END IF;
  END IF;
  IF NEW."action" = 'PUBLISH' AND (v."sourceRevision" IS DISTINCT FROM p."revision" - 1 OR v."approvedById" IS DISTINCT FROM NEW."actorId") THEN
    RAISE EXCEPTION 'Publish event must identify this draft approval';
  END IF;
  IF NEW."action" = 'ACTIVATE' THEN
    IF p."activeVersionId" IS DISTINCT FROM v."id"
      OR NEW."activationEvidence"->>'versionId' IS DISTINCT FROM v."id"
      OR NEW."activationEvidence"->>'configurationDigest' IS DISTINCT FROM v."configurationDigest"
      OR NEW."activationEvidence"->>'engineVersion' IS DISTINCT FROM '1'
      OR jsonb_typeof(NEW."activationEvidence"->'scenarios') IS DISTINCT FROM 'array'
      OR jsonb_array_length(NEW."activationEvidence"->'scenarios') = 0 THEN
      RAISE EXCEPTION 'Exact-version activation evidence required';
    END IF;
    IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW."activationEvidence"->'scenarios') s
      WHERE s->>'hardBreached' = 'true') AND NEW."hardLimitOverrideReason" IS NULL THEN
      RAISE EXCEPTION 'Hard limits require a recorded administrator override';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PricingProfileEvent_guard" BEFORE INSERT ON "PricingProfileEvent" FOR EACH ROW EXECUTE FUNCTION guard_pricing_event();

CREATE FUNCTION require_pricing_audit() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE e "PricingProfileEvent";
BEGIN
  SELECT * INTO e FROM "PricingProfileEvent" WHERE "profileId" = NEW."id" AND "revision" = NEW."revision";
  IF NOT FOUND OR e."snapshot" IS DISTINCT FROM jsonb_build_object('name', NEW."name", 'draft', NEW."draft", 'activeVersionId', NEW."activeVersionId") THEN
    RAISE EXCEPTION 'Pricing changes require exact retained audit evidence';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF e."action" <> 'DRAFT' THEN RAISE EXCEPTION 'Initial pricing event must be a draft'; END IF;
  ELSIF NEW."activeVersionId" IS DISTINCT FROM OLD."activeVersionId" THEN
    IF (NEW."activeVersionId" IS NULL AND (e."action" <> 'DEACTIVATE' OR e."versionId" IS DISTINCT FROM OLD."activeVersionId"))
      OR (NEW."activeVersionId" IS NOT NULL AND (e."action" <> 'ACTIVATE' OR e."versionId" IS DISTINCT FROM NEW."activeVersionId")) THEN
      RAISE EXCEPTION 'Pricing activation transition requires matching evidence';
    END IF;
  ELSIF e."action" NOT IN ('DRAFT', 'PUBLISH') OR (e."action" = 'PUBLISH' AND (NEW."draft" <> OLD."draft" OR NEW."name" <> OLD."name")) THEN
    RAISE EXCEPTION 'Pricing draft transition requires matching evidence';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "PricingProfile_audit" AFTER INSERT OR UPDATE ON "PricingProfile" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_pricing_audit();

CREATE FUNCTION guard_pricing_scenario() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "id" FROM "User" WHERE "id" = NEW."createdById" AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Current pricing administrator required'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PricingSimulationScenario_guard" BEFORE INSERT ON "PricingSimulationScenario" FOR EACH ROW EXECUTE FUNCTION guard_pricing_scenario();

-- No pricing rows, sample commercial values, approvals, or release controls are seeded.
COMMIT;
