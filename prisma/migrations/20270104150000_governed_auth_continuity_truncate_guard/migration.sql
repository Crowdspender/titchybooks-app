-- Refuse TRUNCATE on every governed authentication and continuity table.
--
-- 20270104100000 bound row-level retention and append-only triggers to the
-- authentication and continuity tables, and the marketplace migrations bound a
-- separate statement-level TRUNCATE trigger wherever they required retention.
-- The authentication set never received that second half, so TRUNCATE remained
-- the one statement that could empty a retained history without firing any of
-- the row-level guards: audit events, grant events, recovery approvals,
-- elevation records, session identities, credential provenance, verification
-- tokens and the pricing dependency chain could all be removed in one statement
-- while every row-level refusal stayed green.
--
-- Plan requirement: "Application-role audit updates/deletes are forbidden", with
-- immutable provenance and irreversible revocation. A bulk delete is a delete.
--
-- This forward migration only adds statement-level refusals. It creates no
-- authority, changes no row, backfills nothing and relaxes no existing guard.
-- No application, fixture, restore or migration path truncates these tables.

BEGIN;

CREATE TRIGGER "AuthBootstrapManifest_retained" BEFORE TRUNCATE ON "AuthBootstrapManifest"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthElevation_retained" BEFORE TRUNCATE ON "AuthElevation"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthGrant_retained" BEFORE TRUNCATE ON "AuthGrant"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthGrantEvent_retained" BEFORE TRUNCATE ON "AuthGrantEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthPrincipal_retained" BEFORE TRUNCATE ON "AuthPrincipal"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthRecoveryApproval_retained" BEFORE TRUNCATE ON "AuthRecoveryApproval"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthRecoveryRequest_retained" BEFORE TRUNCATE ON "AuthRecoveryRequest"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "AuthSession_retained" BEFORE TRUNCATE ON "AuthSession"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "CheckoutQuoteDependency_retained" BEFORE TRUNCATE ON "CheckoutQuoteDependency"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "EmailVerificationToken_retained" BEFORE TRUNCATE ON "EmailVerificationToken"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "PricingDependencyEvent_retained" BEFORE TRUNCATE ON "PricingDependencyEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "PricingDependencyState_retained" BEFORE TRUNCATE ON "PricingDependencyState"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "SchemaProtocol_retained" BEFORE TRUNCATE ON "SchemaProtocol"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "SecurityAuditEvent_retained" BEFORE TRUNCATE ON "SecurityAuditEvent"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "WebAuthnChallenge_retained" BEFORE TRUNCATE ON "WebAuthnChallenge"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

CREATE TRIGGER "WebAuthnCredential_retained" BEFORE TRUNCATE ON "WebAuthnCredential"
  FOR EACH STATEMENT EXECUTE FUNCTION "auth_append_only"();

COMMIT;
