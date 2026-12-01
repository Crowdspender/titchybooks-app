BEGIN;

-- Independent pricing qualification foundation only. Empty scoped state fails
-- closed. No backfill turns legacy approvals into scoped authority; existing
-- pricing profile pointers, checkout/order seals, policies and gates are untouched.
CREATE TABLE "PricingScopeEvent" (
  "id" TEXT PRIMARY KEY,
  "profileId" TEXT NOT NULL REFERENCES "PricingProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "format" TEXT NOT NULL CHECK ("format" IN ('DIGITAL', 'PHYSICAL')),
  "generation" INTEGER NOT NULL CHECK ("generation" > 0),
  "previousEventId" TEXT REFERENCES "PricingScopeEvent"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "versionId" TEXT NOT NULL REFERENCES "PricingProfileVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "action" "PricingProfileAction" NOT NULL CHECK ("action" IN ('ACTIVATE', 'DEACTIVATE')),
  "actorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  "activationEvidence" JSONB, "hardLimitOverrideReason" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK (("action" = 'ACTIVATE' AND jsonb_typeof("activationEvidence") = 'object' AND "activationEvidence" IS NOT NULL)
    OR ("action" = 'DEACTIVATE' AND "activationEvidence" IS NULL AND "hardLimitOverrideReason" IS NULL)),
  CHECK ("hardLimitOverrideReason" IS NULL OR length(btrim("hardLimitOverrideReason")) BETWEEN 1 AND 2000),
  UNIQUE ("profileId", "format", "generation"),
  UNIQUE ("id", "profileId", "format")
);
CREATE INDEX "PricingScopeEvent_previousEventId_idx" ON "PricingScopeEvent"("previousEventId");
CREATE INDEX "PricingScopeEvent_versionId_idx" ON "PricingScopeEvent"("versionId");
CREATE INDEX "PricingScopeEvent_actorId_createdAt_idx" ON "PricingScopeEvent"("actorId", "createdAt");
CREATE TABLE "PricingScopeState" (
  "profileId" TEXT NOT NULL REFERENCES "PricingProfile"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "format" TEXT NOT NULL CHECK ("format" IN ('DIGITAL', 'PHYSICAL')),
  "eventId" TEXT NOT NULL UNIQUE,
  PRIMARY KEY ("profileId", "format"),
  UNIQUE ("eventId", "profileId", "format"),
  FOREIGN KEY ("eventId", "profileId", "format") REFERENCES "PricingScopeEvent"("id", "profileId", "format") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "PricingScopeState_format_profileId_idx" ON "PricingScopeState"("format", "profileId");
CREATE TABLE "PricingScopeFence" (
  "format" TEXT PRIMARY KEY CHECK ("format" IN ('DIGITAL', 'PHYSICAL')),
  "revision" INTEGER NOT NULL CHECK ("revision" > 0)
);

CREATE FUNCTION "pricing_scope_event_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE version "PricingProfileVersion"; prior "PricingScopeEvent"; formats TEXT[]; actor_role "UserRole";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT "role" INTO actor_role FROM "User" WHERE "id" = NEW."actorId" FOR SHARE;
  IF actor_role IS DISTINCT FROM 'ADMIN'::"UserRole" THEN RAISE EXCEPTION 'Current scoped pricing administrator required'; END IF;
  SELECT * INTO STRICT version FROM "PricingProfileVersion" WHERE "id" = NEW."versionId" FOR KEY SHARE;
  IF version."profileId" IS DISTINCT FROM NEW."profileId" THEN RAISE EXCEPTION 'Scoped version belongs to another profile'; END IF;
  SELECT e.* INTO prior FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
    WHERE s."profileId" = NEW."profileId" AND s."format" = NEW."format" FOR SHARE OF s;
  IF NEW."generation" IS DISTINCT FROM coalesce(prior."generation", 0) + 1
    OR NEW."previousEventId" IS DISTINCT FROM prior."id" THEN
    RAISE EXCEPTION 'Scoped pricing requires the next generation and exact predecessor';
  END IF;
  -- Match JavaScript millisecond precision and prevent transaction-start or
  -- caller-supplied dates from backdating retained review evidence.
  NEW."createdAt" := date_trunc('milliseconds', clock_timestamp());
  IF NEW."action" = 'DEACTIVATE' THEN
    IF prior."action" IS DISTINCT FROM 'ACTIVATE' OR prior."versionId" IS DISTINCT FROM NEW."versionId" THEN
      RAISE EXCEPTION 'Deactivate the exact current scoped pricing version';
    END IF;
    RETURN NEW;
  END IF;
  formats := "marketplace_reviewed_pricing_formats"(NEW."activationEvidence", FALSE);
  IF NOT (NEW."format" = ANY(formats)) OR version."configurationDigest" IS DISTINCT FROM "marketplace_pricing_json_digest"(version."configuration")
    OR NEW."activationEvidence"->>'configurationDigest' IS DISTINCT FROM version."configurationDigest"
    OR NEW."activationEvidence"->>'versionId' IS DISTINCT FROM version."id"
    OR NEW."activationEvidence"->'engineVersion' IS DISTINCT FROM '1'::jsonb
    OR NEW."activationEvidence"->'pricingDependencies' IS DISTINCT FROM "marketplace_pricing_dependency_vector"(version."configuration", formats)
    OR (version."endsAt" IS NOT NULL AND version."endsAt" <= clock_timestamp()) THEN
    RAISE EXCEPTION 'Exact scoped pricing version and component evidence required';
  END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW."activationEvidence"->'scenarios') s
    WHERE s->>'hardBreached' = 'true') AND NEW."hardLimitOverrideReason" IS NULL THEN
    RAISE EXCEPTION 'Hard limits require a recorded scoped administrator override';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PricingScopeEvent_guard" BEFORE INSERT ON "PricingScopeEvent"
  FOR EACH ROW EXECUTE FUNCTION "pricing_scope_event_guard"();
CREATE TRIGGER "PricingScopeEvent_append_only" BEFORE UPDATE OR DELETE ON "PricingScopeEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "pricing_scope_derived_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE event "PricingScopeEvent";
BEGIN
  IF pg_trigger_depth() < 2 OR TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Scoped pricing derived state cannot be written directly'; END IF;
  IF TG_TABLE_NAME = 'PricingScopeFence' THEN
    IF (TG_OP = 'INSERT' AND NEW."revision" <> 1) OR (TG_OP = 'UPDATE' AND
      (NEW."format" IS DISTINCT FROM OLD."format" OR NEW."revision" IS DISTINCT FROM OLD."revision" + 1)) THEN
      RAISE EXCEPTION 'Scoped pricing fence must advance without reassignment or reset';
    END IF;
  ELSE
    SELECT * INTO STRICT event FROM "PricingScopeEvent" WHERE "id" = NEW."eventId";
    IF event."profileId" IS DISTINCT FROM NEW."profileId" OR event."format" IS DISTINCT FROM NEW."format"
      OR (TG_OP = 'INSERT' AND event."generation" <> 1)
      OR (TG_OP = 'UPDATE' AND (NEW."profileId" IS DISTINCT FROM OLD."profileId" OR NEW."format" IS DISTINCT FROM OLD."format"
        OR event."previousEventId" IS DISTINCT FROM OLD."eventId")) THEN
      RAISE EXCEPTION 'Scoped pricing state must follow its retained event chain';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PricingScopeState_derived_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PricingScopeState"
  FOR EACH ROW EXECUTE FUNCTION "pricing_scope_derived_guard"();
CREATE TRIGGER "PricingScopeFence_derived_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PricingScopeFence"
  FOR EACH ROW EXECUTE FUNCTION "pricing_scope_derived_guard"();

CREATE FUNCTION "pricing_scope_event_derive"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- UPDATE first: BEFORE INSERT runs even for an ON CONFLICT update and would
  -- correctly reject a noninitial generation before reaching that update.
  UPDATE "PricingScopeState" SET "eventId" = NEW."id" WHERE "profileId" = NEW."profileId" AND "format" = NEW."format";
  IF NOT FOUND THEN
    INSERT INTO "PricingScopeState" ("profileId", "format", "eventId") VALUES (NEW."profileId", NEW."format", NEW."id");
  END IF;
  INSERT INTO "PricingScopeFence" ("format", "revision") VALUES (NEW."format", 1)
    ON CONFLICT ("format") DO UPDATE SET "revision" = "PricingScopeFence"."revision" + 1;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PricingScopeEvent_derive" AFTER INSERT ON "PricingScopeEvent"
  FOR EACH ROW EXECUTE FUNCTION "pricing_scope_event_derive"();

-- Scope-specific Standard/code/schedule constraints. A fallback is needed only
-- when that format has active profiles. Coordinated mixed selection is enforced
-- by readers; these rows do not authorize blending divergent composites.
CREATE FUNCTION "pricing_scope_selection_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE active_count INTEGER; standard_count INTEGER;
BEGIN
  SELECT count(*), count(*) FILTER (WHERE v."kind" = 'STANDARD') INTO active_count, standard_count
    FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
    JOIN "PricingProfileVersion" v ON v."id" = e."versionId" WHERE s."format" = NEW."format" AND e."action" = 'ACTIVATE';
  IF active_count > 1000 OR (active_count > 0 AND standard_count <> 1) THEN
    RAISE EXCEPTION 'Scoped pricing requires one Standard fallback within the profile limit';
  END IF;
  IF EXISTS (SELECT 1 FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
      WHERE s."format" = NEW."format" AND e."action" = 'ACTIVATE' AND v."kind" = 'CODE'
      GROUP BY v."code" HAVING count(*) > 1) OR EXISTS (
    SELECT 1 FROM "PricingScopeState" s JOIN "PricingScopeEvent" e ON e."id" = s."eventId"
      JOIN "PricingProfileVersion" v ON v."id" = e."versionId"
      JOIN "PricingScopeState" other ON other."format" = s."format" AND other."profileId" > s."profileId"
      JOIN "PricingScopeEvent" oe ON oe."id" = other."eventId" JOIN "PricingProfileVersion" ov ON ov."id" = oe."versionId"
      WHERE s."format" = NEW."format" AND e."action" = 'ACTIVATE' AND oe."action" = 'ACTIVATE'
        AND v."kind" = 'AUTOMATIC' AND ov."kind" = 'AUTOMATIC' AND v."startsAt" < ov."endsAt" AND ov."startsAt" < v."endsAt") THEN
    RAISE EXCEPTION 'Scoped pricing schedules and codes must be nonoverlapping';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER "PricingScopeEvent_selection" AFTER INSERT ON "PricingScopeEvent"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "pricing_scope_selection_guard"();

COMMIT;
