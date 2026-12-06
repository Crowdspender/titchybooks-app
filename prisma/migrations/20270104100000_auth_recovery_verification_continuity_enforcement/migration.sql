-- Enforcement for the additive authentication, recovery, verification and
-- scoped-continuity tables created by
-- 20270104090000_coordinated_auth_recovery_verification_continuity.
--
-- The Prisma-generated migration above creates structure only. Everything in
-- this file is a constraint the datamodel cannot express: bounded ceremony
-- windows, write-once and append-only retention, monotonic continuity
-- generations, the current-address email backstop, the verified-buyer
-- acceptance backstop, and the application/schema protocol handshake.
--
-- Nothing here verifies an existing user, grants a capability, enrolls a
-- factor, or invents dependency evidence for a historical quote. The
-- continuity state table starts empty, so a quote issued after this migration
-- cannot record evidence until an operator completes the normal governed
-- activation workflow, and every pre-existing quote fails closed at
-- acceptance.

-- ---------------------------------------------------------------------------
-- 1. Bounded ceremony windows and counters
-- ---------------------------------------------------------------------------

ALTER TABLE "WebAuthnCredential"
  ADD CONSTRAINT "WebAuthnCredential_counter_nonnegative" CHECK ("counter" >= 0),
  ADD CONSTRAINT "WebAuthnCredential_deviceType_known"
    CHECK ("deviceType" IN ('singleDevice', 'multiDevice'));

ALTER TABLE "WebAuthnChallenge"
  ADD CONSTRAINT "WebAuthnChallenge_window_bounded"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + INTERVAL '5 minutes');

-- The fifteen-minute elevation window is enforced by the database, not only by
-- the service that mints the row.
ALTER TABLE "AuthElevation"
  ADD CONSTRAINT "AuthElevation_window_bounded"
    CHECK ("expiresAt" > "issuedAt" AND "expiresAt" <= "issuedAt" + INTERVAL '15 minutes');

ALTER TABLE "AuthSession"
  ADD CONSTRAINT "AuthSession_privileged_lifetime_bounded"
    CHECK (NOT "privileged" OR "expiresAt" <= "authenticatedAt" + INTERVAL '12 hours');

ALTER TABLE "AuthRecoveryRequest"
  ADD CONSTRAINT "AuthRecoveryRequest_window_bounded"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + INTERVAL '24 hours');

ALTER TABLE "AuthRecoveryApproval"
  ADD CONSTRAINT "AuthRecoveryApproval_proof_window_bounded"
    CHECK ("proofExpiresAt" > "createdAt" AND "proofExpiresAt" <= "createdAt" + INTERVAL '5 minutes');

ALTER TABLE "EmailVerificationToken"
  ADD CONSTRAINT "EmailVerificationToken_window_bounded"
    CHECK ("expiresAt" > "createdAt" AND "expiresAt" <= "createdAt" + INTERVAL '30 minutes');

ALTER TABLE "PricingDependencyEvent"
  ADD CONSTRAINT "PricingDependencyEvent_generation_nonnegative" CHECK ("generation" >= 0),
  ADD CONSTRAINT "PricingDependencyEvent_key_known"
    CHECK ("dependencyKey" IN ('SHARED_ECONOMICS', 'DIGITAL_ECONOMICS', 'PHYSICAL_ECONOMICS',
                               'SHIPPING', 'SELECTOR', 'AUTHORITY')),
  ADD CONSTRAINT "PricingDependencyEvent_scope_known"
    CHECK ("scope" IN ('ALL', 'DIGITAL', 'PHYSICAL')),
  ADD CONSTRAINT "PricingDependencyEvent_action_known"
    CHECK ("action" IN ('ACTIVATED', 'WITHDRAWN', 'REENABLED', 'CONTENT_CHANGED', 'SELECTOR_CHANGED'));

ALTER TABLE "PricingDependencyState"
  ADD CONSTRAINT "PricingDependencyState_generation_nonnegative" CHECK ("generation" >= 0),
  ADD CONSTRAINT "PricingDependencyState_scope_known"
    CHECK ("scope" IN ('ALL', 'DIGITAL', 'PHYSICAL'));

ALTER TABLE "CheckoutQuoteDependency"
  ADD CONSTRAINT "CheckoutQuoteDependency_generation_nonnegative" CHECK ("generation" >= 0),
  ADD CONSTRAINT "CheckoutQuoteDependency_scope_known"
    CHECK ("scope" IN ('ALL', 'DIGITAL', 'PHYSICAL'));

-- Evidence schema version 2 is the contract this candidate implements. A NULL
-- version is a historical quote and fails closed at acceptance; any other value
-- is an unknown contract and is refused outright.
ALTER TABLE "CheckoutQuote"
  ADD CONSTRAINT "CheckoutQuote_evidenceSchemaVersion_known"
    CHECK ("evidenceSchemaVersion" IS NULL OR "evidenceSchemaVersion" = 2);

ALTER TABLE "SecurityAuditEvent"
  ADD CONSTRAINT "SecurityAuditEvent_digest_present" CHECK (length("digest") = 64),
  ADD CONSTRAINT "SecurityAuditEvent_action_present" CHECK (length("action") > 0),
  ADD CONSTRAINT "SecurityAuditEvent_correlation_present" CHECK (length("correlationId") > 0);

-- Verification is bound to the address revision, so it can never be recorded
-- for an address the account no longer holds.
ALTER TABLE "User"
  ADD CONSTRAINT "User_emailRevision_nonnegative" CHECK ("emailRevision" >= 0),
  ADD CONSTRAINT "User_authRecoveryEpoch_nonnegative" CHECK ("authRecoveryEpoch" >= 0),
  ADD CONSTRAINT "User_emailVerifiedRevision_matches"
    CHECK (("emailVerifiedAt" IS NULL AND "emailVerifiedRevision" IS NULL)
        OR ("emailVerifiedAt" IS NOT NULL AND "emailVerifiedRevision" = "emailRevision"));

-- ---------------------------------------------------------------------------
-- 2. One live authority per principal and capability, one outstanding challenge
-- ---------------------------------------------------------------------------

CREATE UNIQUE INDEX "AuthGrant_active_principal_capability"
  ON "AuthGrant" ("principalId", "capability") WHERE "revokedAt" IS NULL;

CREATE UNIQUE INDEX "WebAuthnChallenge_outstanding_session_purpose"
  ON "WebAuthnChallenge" ("sessionId", "purpose")
  WHERE "consumedAt" IS NULL AND "supersededAt" IS NULL AND "sessionId" IS NOT NULL;

-- Recovery initiation may be unauthenticated, so an unbound challenge is still
-- limited to one outstanding instance per account and purpose.
CREATE UNIQUE INDEX "WebAuthnChallenge_outstanding_unbound_purpose"
  ON "WebAuthnChallenge" ("userId", "purpose")
  WHERE "consumedAt" IS NULL AND "supersededAt" IS NULL AND "sessionId" IS NULL;

CREATE INDEX "AuthGrant_expiresAt" ON "AuthGrant" ("expiresAt") WHERE "revokedAt" IS NULL;

-- ---------------------------------------------------------------------------
-- 3. Retention and write-once guards
-- ---------------------------------------------------------------------------

CREATE FUNCTION "auth_retain_and_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  mutable TEXT[] := string_to_array(COALESCE(TG_ARGV[1], ''), ',');
  once    TEXT[] := string_to_array(COALESCE(TG_ARGV[2], ''), ',');
  col     TEXT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Rows of % are retained', TG_TABLE_NAME;
  END IF;
  -- Declared write-once columns may only move from NULL to a value.
  FOREACH col IN ARRAY once LOOP
    IF col = '' THEN CONTINUE; END IF;
    IF to_jsonb(OLD)->col IS NOT NULL AND to_jsonb(NEW)->col IS DISTINCT FROM to_jsonb(OLD)->col THEN
      RAISE EXCEPTION 'Column % on % is write-once', col, TG_TABLE_NAME;
    END IF;
  END LOOP;
  -- Every column that is neither freely mutable nor write-once is immutable.
  IF (to_jsonb(NEW) - mutable - once) IS DISTINCT FROM (to_jsonb(OLD) - mutable - once) THEN
    RAISE EXCEPTION 'An undeclared column changed on %', TG_TABLE_NAME;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION "auth_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Table % is append-only', TG_TABLE_NAME;
END;
$$;

CREATE TRIGGER "SecurityAuditEvent_append_only" BEFORE UPDATE OR DELETE ON "SecurityAuditEvent"
  FOR EACH ROW EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthGrantEvent_append_only" BEFORE UPDATE OR DELETE ON "AuthGrantEvent"
  FOR EACH ROW EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthElevation_retain" BEFORE UPDATE OR DELETE ON "AuthElevation"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'revokedAt,revokedReason');

CREATE TRIGGER "WebAuthnChallenge_retain" BEFORE UPDATE OR DELETE ON "WebAuthnChallenge"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'consumedAt,supersededAt');

CREATE TRIGGER "EmailVerificationToken_retain" BEFORE UPDATE OR DELETE ON "EmailVerificationToken"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'consumedAt,invalidatedAt');

CREATE TRIGGER "AuthRecoveryApproval_retain" BEFORE UPDATE OR DELETE ON "AuthRecoveryApproval"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'consumedAt');

CREATE TRIGGER "AuthSession_retain" BEFORE UPDATE OR DELETE ON "AuthSession"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'revokedAt,revokedReason');

CREATE TRIGGER "AuthGrant_retain" BEFORE UPDATE OR DELETE ON "AuthGrant"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'revokedAt,revokedReason');

CREATE TRIGGER "AuthBootstrapManifest_retain" BEFORE UPDATE OR DELETE ON "AuthBootstrapManifest"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('', 'approvedAt,activatedAt,supersededAt');

CREATE TRIGGER "AuthPrincipal_retain" BEFORE UPDATE OR DELETE ON "AuthPrincipal"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('displayName,updatedAt', '');

CREATE TRIGGER "SchemaProtocol_retain" BEFORE UPDATE OR DELETE ON "SchemaProtocol"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('version,updatedAt', '');

-- A credential's public key, RP binding and environment may never change. Only
-- the signature counter, last use, and the one-way revocation move.
CREATE TRIGGER "WebAuthnCredential_retain" BEFORE UPDATE OR DELETE ON "WebAuthnCredential"
  FOR EACH ROW EXECUTE FUNCTION "auth_retain_and_guard"('counter,lastUsedAt', 'revokedAt,revokedReason');

-- ---------------------------------------------------------------------------
-- 4. Recovery request state machine
-- ---------------------------------------------------------------------------

CREATE FUNCTION "auth_recovery_request_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  rank_old INT;
  rank_new INT;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Recovery requests are retained';
  END IF;

  IF NEW."id" IS DISTINCT FROM OLD."id"
     OR NEW."subjectUserId" IS DISTINCT FROM OLD."subjectUserId"
     OR NEW."operation" IS DISTINCT FROM OLD."operation"
     OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
     OR NEW."expiresAt" IS DISTINCT FROM OLD."expiresAt" THEN
    RAISE EXCEPTION 'Recovery request identity and window are immutable';
  END IF;

  IF NEW."revision" < OLD."revision" THEN
    RAISE EXCEPTION 'Recovery request revision is monotonic';
  END IF;

  -- Any change to the content the approvers reviewed invalidates every
  -- outstanding proof, so it must be a new revision.
  IF (to_jsonb(NEW) - ARRAY['status','revision','updatedAt','subjectProvedAt','executedAt','closedAt'])
     IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['status','revision','updatedAt','subjectProvedAt','executedAt','closedAt'])
     AND NEW."revision" <= OLD."revision" THEN
    RAISE EXCEPTION 'Changing recovery request content requires a new revision';
  END IF;

  IF OLD."status" IN ('REJECTED', 'CANCELLED', 'EXPIRED', 'CLOSED')
     AND NEW."status" IS DISTINCT FROM OLD."status" THEN
    RAISE EXCEPTION 'Terminal recovery status % cannot change', OLD."status";
  END IF;

  rank_old := CASE OLD."status"
    WHEN 'REQUESTED' THEN 1 WHEN 'SUBJECT_PROVED' THEN 2 WHEN 'AWAITING_APPROVALS' THEN 3
    WHEN 'READY' THEN 4 WHEN 'EXECUTED' THEN 5 WHEN 'REAUTH_REQUIRED' THEN 6
    WHEN 'CLOSED' THEN 7 ELSE 0 END;
  rank_new := CASE NEW."status"
    WHEN 'REQUESTED' THEN 1 WHEN 'SUBJECT_PROVED' THEN 2 WHEN 'AWAITING_APPROVALS' THEN 3
    WHEN 'READY' THEN 4 WHEN 'EXECUTED' THEN 5 WHEN 'REAUTH_REQUIRED' THEN 6
    WHEN 'CLOSED' THEN 7 ELSE 0 END;

  IF rank_old <> 0 AND rank_new <> 0 AND rank_new < rank_old THEN
    RAISE EXCEPTION 'Recovery status cannot move backwards';
  END IF;

  -- READY is not a durable authorization bypass: only a READY request executes.
  IF NEW."status" = 'EXECUTED' AND OLD."status" <> 'READY' THEN
    RAISE EXCEPTION 'Only a READY recovery request may execute';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "AuthRecoveryRequest_guard" BEFORE UPDATE OR DELETE ON "AuthRecoveryRequest"
  FOR EACH ROW EXECUTE FUNCTION "auth_recovery_request_guard"();

-- ---------------------------------------------------------------------------
-- 5. At most ten active credentials per account
-- ---------------------------------------------------------------------------

CREATE FUNCTION "webauthn_credential_active_limit"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  active_count INT;
BEGIN
  IF NEW."status" <> 'ACTIVE' THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD."status" = 'ACTIVE' THEN RETURN NEW; END IF;
  -- Serialize concurrent activations for one account so the cap cannot be
  -- exceeded by two simultaneous enrollments.
  PERFORM pg_advisory_xact_lock(741020, hashtext(NEW."userId"));
  SELECT count(*) INTO active_count FROM "WebAuthnCredential"
   WHERE "userId" = NEW."userId" AND "status" = 'ACTIVE';
  IF active_count >= 10 THEN
    RAISE EXCEPTION 'At most ten active credentials per account';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "WebAuthnCredential_active_limit" BEFORE INSERT OR UPDATE ON "WebAuthnCredential"
  FOR EACH ROW EXECUTE FUNCTION "webauthn_credential_active_limit"();

-- ---------------------------------------------------------------------------
-- 6. Current-address email verification backstop
-- ---------------------------------------------------------------------------

-- This trigger covers every writer, including registration, seeding and any
-- future editing service. An address change always advances the revision and
-- clears verification, so A -> B -> A cannot restore a previous verification.
CREATE FUNCTION "guard_user_email_revision"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."emailVerifiedAt" IS NOT NULL AND NEW."emailVerifiedRevision" IS DISTINCT FROM NEW."emailRevision" THEN
      RAISE EXCEPTION 'Email verification must match the current address revision';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW."email" IS DISTINCT FROM OLD."email" THEN
    NEW."emailRevision" := OLD."emailRevision" + 1;
    NEW."emailVerifiedAt" := NULL;
    NEW."emailVerifiedRevision" := NULL;
  ELSIF NEW."emailRevision" < OLD."emailRevision" THEN
    RAISE EXCEPTION 'Email revision is monotonic';
  END IF;

  IF NEW."emailVerifiedAt" IS NOT NULL AND NEW."emailVerifiedRevision" IS DISTINCT FROM NEW."emailRevision" THEN
    RAISE EXCEPTION 'Email verification must match the current address revision';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "User_email_revision" BEFORE INSERT OR UPDATE ON "User"
  FOR EACH ROW EXECUTE FUNCTION "guard_user_email_revision"();

-- ---------------------------------------------------------------------------
-- 7. Scoped continuity: immutable chain, monotonic state
-- ---------------------------------------------------------------------------

CREATE FUNCTION "pricing_dependency_event_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prev "PricingDependencyEvent";
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Pricing dependency events are append-only';
  END IF;

  IF NEW."previousEventId" IS NULL THEN
    IF NEW."generation" <> 0 THEN
      RAISE EXCEPTION 'The first dependency event for a key must be generation 0';
    END IF;
  ELSE
    SELECT * INTO prev FROM "PricingDependencyEvent" WHERE "id" = NEW."previousEventId";
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Dependency event chain references a missing predecessor';
    END IF;
    IF prev."dependencyKey" <> NEW."dependencyKey" OR prev."scope" <> NEW."scope" THEN
      RAISE EXCEPTION 'Dependency event chain cannot cross keys or scopes';
    END IF;
    IF NEW."generation" <> prev."generation" + 1 THEN
      RAISE EXCEPTION 'Dependency event generation must advance by exactly one';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "PricingDependencyEvent_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PricingDependencyEvent"
  FOR EACH ROW EXECUTE FUNCTION "pricing_dependency_event_guard"();

CREATE FUNCTION "pricing_dependency_state_guard"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  event "PricingDependencyEvent";
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Pricing dependency state rows are retained';
  END IF;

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

CREATE TRIGGER "PricingDependencyState_guard" BEFORE INSERT OR UPDATE OR DELETE ON "PricingDependencyState"
  FOR EACH ROW EXECUTE FUNCTION "pricing_dependency_state_guard"();

-- ---------------------------------------------------------------------------
-- 8. Application/schema protocol handshake
-- ---------------------------------------------------------------------------

-- New code and schema must never independently serve mismatched writes. The
-- application declares its protocol inside the transaction that performs a
-- protected write; an application that predates this contract declares nothing
-- and is refused by the database.
INSERT INTO "SchemaProtocol" ("id", "version", "updatedAt")
VALUES ('commerce', 2, CURRENT_TIMESTAMP) ON CONFLICT ("id") DO NOTHING;

CREATE FUNCTION "marketplace_require_declared_protocol"() RETURNS VOID
LANGUAGE plpgsql AS $$
DECLARE
  required INTEGER;
  declared TEXT;
BEGIN
  SELECT "version" INTO required FROM "SchemaProtocol" WHERE "id" = 'commerce';
  IF required IS NULL THEN
    RAISE EXCEPTION 'Commerce schema protocol row is missing';
  END IF;
  declared := current_setting('app.commerce_protocol', true);
  IF declared IS NULL OR declared = '' THEN
    RAISE EXCEPTION 'Protected write did not declare an application commerce protocol';
  END IF;
  IF declared::integer <> required THEN
    RAISE EXCEPTION 'Application commerce protocol % does not match schema protocol %', declared, required;
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 9. Applicable dependency keys and evidence validation
-- ---------------------------------------------------------------------------

-- Applicability is server-owned. An administrator label never determines which
-- dependencies a basket depends on: it is derived from the basket's own lines.
-- A shipping-only change therefore cannot invalidate a digital-only quote, and
-- an unrelated capability cannot invalidate anything.
CREATE FUNCTION "marketplace_applicable_dependency_keys"(input JSONB)
RETURNS TABLE("dependencyKey" TEXT, "scope" TEXT)
LANGUAGE plpgsql STABLE AS $$
DECLARE
  has_digital  BOOLEAN;
  has_physical BOOLEAN;
BEGIN
  IF jsonb_typeof(input#>'{basket,lines}') IS DISTINCT FROM 'array' THEN
    RAISE EXCEPTION 'Quote dependency evidence requires explicit basket lines';
  END IF;

  SELECT
    EXISTS (SELECT 1 FROM jsonb_array_elements(input#>'{basket,lines}') line WHERE line->>'format' = 'DIGITAL'),
    EXISTS (SELECT 1 FROM jsonb_array_elements(input#>'{basket,lines}') line WHERE line->>'format' = 'PHYSICAL')
  INTO has_digital, has_physical;

  RETURN QUERY SELECT 'SHARED_ECONOMICS'::TEXT, 'ALL'::TEXT;
  RETURN QUERY SELECT 'SELECTOR'::TEXT, 'ALL'::TEXT;
  RETURN QUERY SELECT 'AUTHORITY'::TEXT, 'ALL'::TEXT;

  IF has_digital THEN
    RETURN QUERY SELECT 'DIGITAL_ECONOMICS'::TEXT, 'DIGITAL'::TEXT;
    RETURN QUERY SELECT 'AUTHORITY'::TEXT, 'DIGITAL'::TEXT;
  END IF;

  IF has_physical THEN
    RETURN QUERY SELECT 'PHYSICAL_ECONOMICS'::TEXT, 'PHYSICAL'::TEXT;
    RETURN QUERY SELECT 'SHIPPING'::TEXT, 'PHYSICAL'::TEXT;
    RETURN QUERY SELECT 'AUTHORITY'::TEXT, 'PHYSICAL'::TEXT;
  END IF;
END;
$$;

CREATE FUNCTION "guard_quote_dependency_evidence"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  quote "CheckoutQuote";
  current_generation INT;
  current_active     BOOLEAN;
  current_digest     TEXT;
BEGIN
  PERFORM "marketplace_require_declared_protocol"();

  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = NEW."quoteId";
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Quote dependency evidence requires an existing quote';
  END IF;

  IF quote."evidenceSchemaVersion" IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Quote dependency evidence requires evidence schema version 2';
  END IF;

  -- An accepted quote's evidence is frozen with its terms.
  IF EXISTS (SELECT 1 FROM "Order" o WHERE o."checkoutQuoteId" = quote."id") THEN
    RAISE EXCEPTION 'Accepted quote dependency evidence is immutable';
  END IF;

  SELECT s."generation", s."active", e."contentDigest"
    INTO current_generation, current_active, current_digest
    FROM "PricingDependencyState" s
    JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
   WHERE s."dependencyKey" = NEW."dependencyKey" AND s."scope" = NEW."scope";

  IF current_generation IS NULL OR NOT current_active THEN
    RAISE EXCEPTION 'No active continuity authority for %/%', NEW."dependencyKey", NEW."scope";
  END IF;

  IF current_generation IS DISTINCT FROM NEW."generation"
     OR current_digest IS DISTINCT FROM NEW."contentDigest" THEN
    RAISE EXCEPTION 'Recorded dependency evidence must match current continuity state';
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER "CheckoutQuoteDependency_guard" BEFORE INSERT OR UPDATE OR DELETE ON "CheckoutQuoteDependency"
  FOR EACH ROW EXECUTE FUNCTION "guard_quote_dependency_evidence"();

-- Acceptance validation. Missing or inapplicable evidence fails closed; a
-- recorded generation or digest that no longer matches current continuity
-- authority fails closed. Neither condition is ever repaired by backfill.
CREATE FUNCTION "marketplace_require_quote_dependency_evidence"(quote "CheckoutQuote")
RETURNS VOID LANGUAGE plpgsql AS $$
DECLARE
  gap RECORD;
BEGIN
  IF quote."evidenceSchemaVersion" IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'Quote predates recorded dependency evidence; a fresh quote is required';
  END IF;

  FOR gap IN
    SELECT k."dependencyKey", k."scope"
      FROM "marketplace_applicable_dependency_keys"(quote."input") k
     WHERE NOT EXISTS (
       SELECT 1 FROM "CheckoutQuoteDependency" d
        WHERE d."quoteId" = quote."id"
          AND d."dependencyKey" = k."dependencyKey"
          AND d."scope" = k."scope")
  LOOP
    RAISE EXCEPTION 'Quote is missing dependency evidence for %/%', gap."dependencyKey", gap."scope";
  END LOOP;

  FOR gap IN
    SELECT d."dependencyKey", d."scope"
      FROM "CheckoutQuoteDependency" d
     WHERE d."quoteId" = quote."id"
       AND NOT EXISTS (
         SELECT 1 FROM "marketplace_applicable_dependency_keys"(quote."input") k
          WHERE k."dependencyKey" = d."dependencyKey" AND k."scope" = d."scope")
  LOOP
    RAISE EXCEPTION 'Quote records inapplicable dependency evidence for %/%', gap."dependencyKey", gap."scope";
  END LOOP;

  IF EXISTS (
    SELECT 1
      FROM "CheckoutQuoteDependency" d
      LEFT JOIN "PricingDependencyState" s
        ON s."dependencyKey" = d."dependencyKey" AND s."scope" = d."scope"
      LEFT JOIN "PricingDependencyEvent" e ON e."id" = s."eventId"
     WHERE d."quoteId" = quote."id"
       AND (s."dependencyKey" IS NULL
            OR NOT s."active"
            OR s."generation" IS DISTINCT FROM d."generation"
            OR e."contentDigest" IS DISTINCT FROM d."contentDigest"))
  THEN
    RAISE EXCEPTION 'Quote dependency evidence no longer matches current continuity authority';
  END IF;
END;
$$;

-- ---------------------------------------------------------------------------
-- 10. Coordinated replacements of the quote and order seals
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION "guard_quote_control_dependencies"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- A quote issued under this candidate must declare the evidence contract it
  -- was issued under. Historical quotes keep NULL and fail closed at
  -- acceptance instead.
  IF NEW."evidenceSchemaVersion" IS DISTINCT FROM 2 THEN
    RAISE EXCEPTION 'New quotes must declare evidence schema version 2';
  END IF;

  IF "marketplace_normalized_control_dependencies"(NEW."snapshot")
     IS DISTINCT FROM "marketplace_applicable_control_dependencies"(NEW."input") THEN
    RAISE EXCEPTION 'Quote control dependencies must match the applicable current controls';
  END IF;

  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION "guard_marketplace_order_header"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  quote "CheckoutQuote";
  product JSONB;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."origin" = 'MARKETPLACE' THEN RAISE EXCEPTION 'Marketplace orders are retained'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF ROW(NEW."userId", NEW."checkoutQuoteId", NEW."billingCountry", NEW."shippingSnapshot", NEW."licenseSnapshot") IS DISTINCT FROM
       ROW(OLD."userId", OLD."checkoutQuoteId", OLD."billingCountry", OLD."shippingSnapshot", OLD."licenseSnapshot")
      OR (OLD."itemsSealedAt" IS NOT NULL AND NEW."itemsSealedAt" IS DISTINCT FROM OLD."itemsSealedAt") THEN
      RAISE EXCEPTION 'Marketplace accepted header is immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW."origin" <> 'MARKETPLACE' THEN RETURN NEW; END IF;
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM pg_advisory_xact_lock(741001, 1);
  SELECT * INTO quote FROM "CheckoutQuote" WHERE "id" = NEW."checkoutQuoteId" FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Marketplace acceptance must match a current buyer quote'; END IF;
  PERFORM "marketplace_require_scoped_quote_basis"(quote."profileVersionId", quote."input", quote."snapshot", quote."evaluatedAt");

  -- History-aware continuity, evaluated after the quote lock is held.
  PERFORM "marketplace_require_quote_dependency_evidence"(quote);

  -- The actual buyer identified by the immutable order user must hold a
  -- currently verified address. Administrator verification is irrelevant.
  IF NOT EXISTS (
    SELECT 1 FROM "User" u
     WHERE u."id" = NEW."userId"
       AND u."emailVerifiedAt" IS NOT NULL
       AND u."emailVerifiedRevision" = u."emailRevision") THEN
    RAISE EXCEPTION 'Marketplace acceptance requires a currently verified buyer email';
  END IF;

  IF quote."buyerId" <> NEW."userId" OR quote."chargePence" IS DISTINCT FROM NEW."expectedMinorAmount"
    OR quote."snapshot" IS DISTINCT FROM NEW."quoteSnapshot" OR NEW."itemsSealedAt" IS NOT NULL
    OR NEW."quoteAcceptedAt" IS NULL OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' < quote."evaluatedAt"
    OR NEW."quoteAcceptedAt" AT TIME ZONE 'UTC' >= quote."expiresAt" OR clock_timestamp() >= quote."expiresAt"
    OR "marketplace_normalized_control_dependencies"(quote."snapshot")
       IS DISTINCT FROM "marketplace_applicable_control_dependencies"(quote."input")
    OR NEW."billingCountry" IS DISTINCT FROM quote."input"->>'billingCountry'
    OR quote."snapshot"->'license' IS NULL OR NEW."licenseSnapshot" IS DISTINCT FROM quote."snapshot"->'license'
    OR NEW."shippingSnapshot" IS DISTINCT FROM NULLIF(quote."input"->'shippingAddress', 'null'::jsonb) THEN
    RAISE EXCEPTION 'Marketplace acceptance must match a current buyer quote';
  END IF;
  FOR product IN SELECT value FROM jsonb_array_elements(quote."snapshot"->'products') LOOP
    IF NOT EXISTS (SELECT 1 FROM "MarketplaceListing" l JOIN "Category" c ON c."id" = l."categoryId"
      JOIN "ListingReview" r ON r."id" = product->>'reviewId'
      WHERE l."id" = product->>'listingId' AND l."versionId" = product->>'versionId'
        AND l."revision" = (product->>'listingRevision')::integer AND l."status" = 'ACTIVE' AND c."enabled"
        AND r."metadataSnapshot" = "listing_metadata"(l)
        AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(quote."snapshot"#>'{calculation,lines}') line
          WHERE line->>'versionId' = l."versionId" AND NOT CASE WHEN line->>'format' = 'PHYSICAL' THEN l."physicalEnabled" ELSE l."digitalEnabled" END)
        AND NOT EXISTS (SELECT 1 FROM "PublicationSafetyState" s WHERE s."versionId" = l."versionId" AND s."suspended")) THEN
      RAISE EXCEPTION 'Marketplace acceptance publication changed';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
