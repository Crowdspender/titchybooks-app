BEGIN;

-- Derived concurrency state only, never an authority, policy, grant, or enable flag.
-- Locking a row changed after a RepeatableRead snapshot raises serialization failure.
-- This closes the stale-snapshot window that an advisory-lock wait cannot close.
CREATE TABLE "ReadinessAdmissionFence" (
  "environmentId" TEXT NOT NULL CHECK (length("environmentId") BETWEEN 1 AND 200),
  "scope" "ReadinessScope" NOT NULL,
  "revision" BIGINT NOT NULL DEFAULT 0 CHECK ("revision" >= 0),
  PRIMARY KEY ("environmentId", "scope")
);

-- Existing manifests establish only the rows to lock, not permission to operate.
INSERT INTO "ReadinessAdmissionFence" ("environmentId", "scope")
  SELECT DISTINCT "environmentId", "scope" FROM "ReadinessPolicyManifest";

CREATE FUNCTION "readiness_manifest_admission_fence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  INSERT INTO "ReadinessAdmissionFence" ("environmentId", "scope")
    VALUES (NEW."environmentId", NEW."scope") ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessPolicyManifest_admission_fence" AFTER INSERT ON "ReadinessPolicyManifest"
  FOR EACH ROW EXECUTE FUNCTION "readiness_manifest_admission_fence"();

CREATE FUNCTION "readiness_revocation_admission_fence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE environment_id TEXT; affected_scope "ReadinessScope";
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT m."environmentId", m."scope" INTO STRICT environment_id, affected_scope
    FROM "ReadinessLaunchApproval" l JOIN "ReadinessPolicyManifest" m ON m."id" = l."manifestId"
    WHERE l."id" = NEW."launchApprovalId";
  UPDATE "ReadinessAdmissionFence" SET "revision" = "revision" + 1
    WHERE "environmentId" = environment_id AND "scope" = affected_scope;
  IF NOT FOUND THEN RAISE EXCEPTION 'Readiness admission fence is missing'; END IF;
  RETURN NEW;
END;
$$;
-- Sort before the actor guard so direct inserts acquire configuration first.
CREATE TRIGGER "ReadinessRevocation_00_admission_fence" BEFORE INSERT ON "ReadinessRevocation"
  FOR EACH ROW EXECUTE FUNCTION "readiness_revocation_admission_fence"();

CREATE FUNCTION "readiness_admission_fence_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF pg_trigger_depth() < 2 OR TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Readiness admission fences are derived, not administrator inputs';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW."revision" <> 0 THEN RAISE EXCEPTION 'Invalid readiness admission fence'; END IF;
  ELSIF NEW."environmentId" IS DISTINCT FROM OLD."environmentId" OR NEW."scope" IS DISTINCT FROM OLD."scope"
    OR NEW."revision" IS DISTINCT FROM OLD."revision" + 1 THEN
    RAISE EXCEPTION 'Readiness admission fences cannot be reset or reassigned';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "ReadinessAdmissionFence_derived_guard" BEFORE INSERT OR UPDATE OR DELETE ON "ReadinessAdmissionFence"
  FOR EACH ROW EXECUTE FUNCTION "readiness_admission_fence_guard"();

COMMIT;
