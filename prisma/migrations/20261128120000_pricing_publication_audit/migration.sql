BEGIN;

CREATE FUNCTION require_pricing_publication_audit() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "PricingProfileEvent" e WHERE e."profileId" = NEW."profileId"
    AND e."revision" = NEW."sourceRevision" + 1 AND e."versionId" = NEW."id"
    AND e."action" = 'PUBLISH' AND e."actorId" = NEW."approvedById") THEN
    RAISE EXCEPTION 'Pricing version requires its retained publication event';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER "PricingProfileVersion_audit" AFTER INSERT ON "PricingProfileVersion"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION require_pricing_publication_audit();

CREATE FUNCTION guard_pricing_scenario_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE p "PricingProfile";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT * INTO p FROM "PricingProfile" WHERE "id" = NEW."profileId";
  IF NEW."configuration" IS DISTINCT FROM p."draft"->'configuration' THEN
    RAISE EXCEPTION 'Saved pricing scenario must retain the exact current draft';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "PricingSimulationScenario_snapshot" BEFORE INSERT ON "PricingSimulationScenario"
  FOR EACH ROW EXECUTE FUNCTION guard_pricing_scenario_snapshot();

COMMIT;
