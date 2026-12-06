-- Repair the scoped continuity state guard.
--
-- 20270104100000 created "pricing_dependency_state_guard" as a BEFORE INSERT OR
-- UPDATE OR DELETE trigger that compared NEW against OLD unconditionally. In a
-- row-level INSERT trigger OLD is NULL, so
-- `NEW."dependencyKey" IS DISTINCT FROM OLD."dependencyKey"` is always true and
-- every first activation raised 'Pricing dependency state identity is immutable'.
--
-- The consequence was total rather than cosmetic: no governed activation could
-- establish continuity authority, so no quote could record dependency evidence,
-- so every quote acceptance failed closed and no marketplace sale could ever be
-- admitted.
--
-- This forward migration corrects only the trigger function. It creates no
-- authority, invents no dependency evidence and backfills nothing: a pair that
-- has never been established is still created only by a governed activation, and
-- every existing row keeps its recorded history and generation.

CREATE OR REPLACE FUNCTION "pricing_dependency_state_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  event "PricingDependencyEvent";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Pricing dependency state rows are retained';
  END IF;

  -- An INSERT has no predecessor, so identity immutability and generation
  -- monotonicity have nothing to compare against. Only the event linkage below
  -- applies to it.
  IF TG_OP = 'UPDATE' THEN
    IF NEW."dependencyKey" IS DISTINCT FROM OLD."dependencyKey" OR NEW."scope" IS DISTINCT FROM OLD."scope" THEN
      RAISE EXCEPTION 'Pricing dependency state identity is immutable';
    END IF;

    -- Monotonic: a revoke -> re-enable history advances the generation, so an
    -- A -> B -> A sequence still invalidates a quote that recorded the old one.
    IF NEW."generation" < OLD."generation" THEN
      RAISE EXCEPTION 'Pricing dependency generation is monotonic';
    END IF;

    IF NEW."generation" = OLD."generation" AND NEW."eventId" IS DISTINCT FROM OLD."eventId" THEN
      RAISE EXCEPTION 'A new dependency generation requires a new event';
    END IF;
  END IF;

  -- Both operations must still be backed by the event that records the change.
  SELECT * INTO event FROM "PricingDependencyEvent" WHERE "id" = NEW."eventId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pricing dependency state references a missing event';
  END IF;
  IF event."dependencyKey" <> NEW."dependencyKey"
     OR event."scope" <> NEW."scope"
     OR event."generation" <> NEW."generation" THEN
    RAISE EXCEPTION 'Pricing dependency state must match its event';
  END IF;

  RETURN NEW;
END;
$$;
