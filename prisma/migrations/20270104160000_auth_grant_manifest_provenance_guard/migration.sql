-- Guard the governed capability grant.
--
-- 20270104090000 created "AuthGrant", the table src/lib/auth/capabilities.ts
-- reads to decide which actions a principal may perform. A grant is therefore
-- an authority input in exactly the same sense as the principal-to-account
-- binding that 20270104140000 had to guard.
--
-- 20270104100000 bound retention and append-only triggers to AuthGrant, so an
-- existing grant cannot be rewritten or deleted, and 20270104150000 refused
-- TRUNCATE. INSERT was left unconstrained:
--
--   * an application-role INSERT could mint a capability for any principal with
--     no bootstrap manifest at all, and activeCapabilities() would honour it;
--   * the only application writer supplies the activating manifest
--     (src/lib/auth/bootstrap.ts creates every grant inside
--     activateBootstrapManifest with manifestId: manifest.id), so nothing
--     legitimate depended on the missing constraint.
--
-- The plan requires that subsequent privilege grants require the same
-- governance as the initial ones. This forward migration states that at the
-- database boundary. It creates no authority, grants nothing, backfills nothing
-- and rewrites no history: it is a BEFORE INSERT trigger, so every retained row
-- is untouched.
--
-- The manifest is required to exist but not to be already marked activated,
-- because activateBootstrapManifest writes its grants and then stamps
-- "activatedAt" in the same transaction. Requiring the stamp here would refuse
-- the governed path itself.

BEGIN;

CREATE FUNCTION "auth_grant_provenance_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A grant that names no activating manifest is not a governed grant.
  IF NEW."manifestId" IS NULL THEN
    RAISE EXCEPTION 'A governed capability grant requires bootstrap manifest provenance';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AuthGrant_insert" BEFORE INSERT ON "AuthGrant"
  FOR EACH ROW EXECUTE FUNCTION "auth_grant_provenance_guard"();

COMMIT;
