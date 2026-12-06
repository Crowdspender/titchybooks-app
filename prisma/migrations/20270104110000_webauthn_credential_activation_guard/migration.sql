-- Forward replacement for the credential retention guard installed by
-- 20270104100000_auth_recovery_verification_continuity_enforcement.
--
-- The original guard reused the generic auth_retain_and_guard() with an empty
-- mutable list, which made "status", "activatedAt" and "manifestId" immutable.
-- That made the governed PENDING -> ACTIVE transition impossible, and with it
-- both bootstrap activation and lost-factor replacement. Applied migrations are
-- never rewritten, so the trigger is replaced here by a dedicated guard that
-- keeps every protection the original provided and opens only the one-way
-- activation path.
--
-- Preserved from the original:
--   * rows are retained; DELETE is refused
--   * credential identity, key material, RP binding, environment, user handle,
--     attestation and enrolment provenance are immutable
--   * "revokedAt" and "revokedReason" are write-once
--   * "counter" and "lastUsedAt" remain the only freely mutable columns
--
-- Opened here, and only here:
--   * "status" may move PENDING -> ACTIVE exactly once, and never to REVOKED
--     (revocation is expressed by "revokedAt", never by a status change)
--   * "activatedAt" and "manifestId" are write-once, and an activation must
--     stamp "activatedAt"
--   * a revoked credential may not change at all afterwards

CREATE FUNCTION "webauthn_credential_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Rows of WebAuthnCredential are retained';
  END IF;

  -- Identity, key material and provenance are immutable.
  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."userId" IS DISTINCT FROM OLD."userId"
     OR NEW."credentialId" IS DISTINCT FROM OLD."credentialId"
     OR NEW."publicKey" IS DISTINCT FROM OLD."publicKey"
     OR NEW."deviceType" IS DISTINCT FROM OLD."deviceType"
     OR NEW."backedUp" IS DISTINCT FROM OLD."backedUp"
     OR NEW."transports" IS DISTINCT FROM OLD."transports"
     OR NEW."rpId" IS DISTINCT FROM OLD."rpId"
     OR NEW."environment" IS DISTINCT FROM OLD."environment"
     OR NEW."userHandle" IS DISTINCT FROM OLD."userHandle"
     OR NEW."aaguid" IS DISTINCT FROM OLD."aaguid"
     OR NEW."attestationFormat" IS DISTINCT FROM OLD."attestationFormat"
     OR NEW."enrolledAt" IS DISTINCT FROM OLD."enrolledAt" THEN
    RAISE EXCEPTION 'Credential identity, key material and provenance are immutable';
  END IF;

  -- Write-once columns may only move from NULL to a value.
  IF OLD."revokedAt" IS NOT NULL AND NEW."revokedAt" IS DISTINCT FROM OLD."revokedAt" THEN
    RAISE EXCEPTION 'Column revokedAt on WebAuthnCredential is write-once';
  END IF;
  IF OLD."revokedReason" IS NOT NULL AND NEW."revokedReason" IS DISTINCT FROM OLD."revokedReason" THEN
    RAISE EXCEPTION 'Column revokedReason on WebAuthnCredential is write-once';
  END IF;
  IF OLD."activatedAt" IS NOT NULL AND NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt" THEN
    RAISE EXCEPTION 'Column activatedAt on WebAuthnCredential is write-once';
  END IF;
  IF OLD."manifestId" IS NOT NULL AND NEW."manifestId" IS DISTINCT FROM OLD."manifestId" THEN
    RAISE EXCEPTION 'Column manifestId on WebAuthnCredential is write-once';
  END IF;

  -- A revocation always records why.
  IF NEW."revokedAt" IS NOT NULL
     AND (NEW."revokedReason" IS NULL OR length(btrim(NEW."revokedReason")) = 0) THEN
    RAISE EXCEPTION 'Revoking a credential must record a reason';
  END IF;

  -- A revoked credential is inert: it can neither be activated nor advanced.
  IF OLD."revokedAt" IS NOT NULL THEN
    IF NEW."status" IS DISTINCT FROM OLD."status"
       OR NEW."counter" IS DISTINCT FROM OLD."counter"
       OR NEW."lastUsedAt" IS DISTINCT FROM OLD."lastUsedAt"
       OR NEW."activatedAt" IS DISTINCT FROM OLD."activatedAt"
       OR NEW."manifestId" IS DISTINCT FROM OLD."manifestId" THEN
      RAISE EXCEPTION 'A revoked credential cannot change';
    END IF;
    RETURN NEW;
  END IF;

  -- Status is forward-only and activation-only.
  IF NEW."status" IS DISTINCT FROM OLD."status" THEN
    IF NOT (OLD."status" = 'PENDING' AND NEW."status" = 'ACTIVE') THEN
      RAISE EXCEPTION 'Credential status may only move PENDING -> ACTIVE';
    END IF;
    IF NEW."activatedAt" IS NULL THEN
      RAISE EXCEPTION 'Activating a credential must stamp activatedAt';
    END IF;
    IF NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'A credential cannot be activated and revoked in one write';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "WebAuthnCredential_retain" ON "WebAuthnCredential";

CREATE TRIGGER "WebAuthnCredential_retain" BEFORE UPDATE OR DELETE ON "WebAuthnCredential"
  FOR EACH ROW EXECUTE FUNCTION "webauthn_credential_guard"();
