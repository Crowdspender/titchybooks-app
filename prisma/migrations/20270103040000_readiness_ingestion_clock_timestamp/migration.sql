BEGIN;

-- "ReadinessTechnicalReceipt"."ingestedAt" records when a receipt was actually
-- ingested. CURRENT_TIMESTAMP returns the transaction start time, so a receipt
-- written by a transaction that began before its challenge expired could still
-- look timely. Sample the real clock instead, matching the schema default.
ALTER TABLE "ReadinessTechnicalReceipt" ALTER COLUMN "ingestedAt" SET DEFAULT clock_timestamp();

-- current_role is a reserved SQL keyword. Name the local actor_role so the
-- administrator check never depends on the parser accepting a shadowed keyword.
CREATE OR REPLACE FUNCTION "readiness_human_record_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE actor TEXT; actor_role "UserRole";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  actor := coalesce(to_jsonb(NEW)->>'requestedById', to_jsonb(NEW)->>'actorId');
  SELECT "role" INTO actor_role FROM "User" WHERE "id" = actor FOR SHARE;
  IF actor_role IS DISTINCT FROM 'ADMIN'::"UserRole" THEN RAISE EXCEPTION 'Current readiness administrator required'; END IF;
  RETURN NEW;
END;
$$;

COMMIT;
