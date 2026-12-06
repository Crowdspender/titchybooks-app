-- Guard the governed principal-to-account binding.
--
-- 20270104090000 created "AuthPrincipalAccount", the table that decides which
-- account belongs to which governed human identity. It is the only source of a
-- principal: src/lib/auth/capabilities.ts returns null for an unbound account,
-- so this row is what makes any capability reachable at all.
--
-- 20270104100000 bound retention or append-only triggers to every other
-- authentication table it created (AuthPrincipal, AuthSession, AuthGrant,
-- AuthGrantEvent, AuthElevation, AuthBootstrapManifest, AuthRecoveryRequest,
-- AuthRecoveryApproval, WebAuthnCredential, WebAuthnChallenge,
-- EmailVerificationToken, SecurityAuditEvent, SchemaProtocol) and left this one
-- unguarded. That made the binding the single authority input in the candidate
-- that the database itself did not constrain:
--
--   * an UPDATE could move an account to a different governed identity, or
--     rewrite the manifest that authorised the binding;
--   * a DELETE could erase the record that an account was ever bound;
--   * an INSERT could bind an account with no bootstrap manifest at all, which
--     is precisely the ungoverned grant the bootstrap ceremony exists to
--     prevent.
--
-- The application already treats the row as insert-only and always supplies the
-- activating manifest (src/lib/auth/bootstrap.ts binds with manifest.id and
-- never updates or deletes a binding), so this forward migration only states at
-- the database boundary what the governed ceremony already does. It creates no
-- authority, binds no account, backfills nothing and rewrites no history.

BEGIN;

CREATE FUNCTION "auth_principal_account_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A binding that names no activating manifest is not a governed binding.
  IF NEW."manifestId" IS NULL THEN
    RAISE EXCEPTION 'A governed principal binding requires bootstrap manifest provenance';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "AuthPrincipalAccount_insert" BEFORE INSERT ON "AuthPrincipalAccount"
  FOR EACH ROW EXECUTE FUNCTION "auth_principal_account_guard"();

-- Identity, provenance and bound-at time are immutable; the row is retained.
CREATE TRIGGER "AuthPrincipalAccount_append_only" BEFORE UPDATE OR DELETE ON "AuthPrincipalAccount"
  FOR EACH ROW EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthPrincipalAccount_retained" BEFORE TRUNCATE ON "AuthPrincipalAccount"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

COMMIT;
