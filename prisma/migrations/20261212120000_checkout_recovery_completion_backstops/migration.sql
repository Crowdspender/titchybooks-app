BEGIN;

-- A returned unknown invocation is not evidence that all sessions are known.
-- Keep the already-applied recovery migration and historical records unchanged.
ALTER TABLE "PaymentAttemptDispatchResult" DROP CONSTRAINT "PaymentAttemptDispatchResult_shape";
ALTER TABLE "PaymentAttemptDispatchResult" ADD CONSTRAINT "PaymentAttemptDispatchResult_shape" CHECK (
  ("outcome" = 'OBSERVED' AND "sessionId" IS NOT NULL AND length("sessionId") BETWEEN 1 AND 200) OR
  ("outcome" = 'UNKNOWN' AND "sessionId" IS NULL));
CREATE UNIQUE INDEX "PaymentAttemptDispatch_one_initial" ON "PaymentAttemptDispatch"("attemptId") WHERE "initialRequest";

ALTER FUNCTION "marketplace_checkout_closure_safe"(TEXT,JSONB) RENAME TO "marketplace_checkout_closure_safe_terminal";
CREATE FUNCTION "marketplace_checkout_closure_safe"(request_id TEXT, evidence JSONB) RETURNS BOOLEAN LANGUAGE sql STABLE AS $$
  SELECT COALESCE("marketplace_checkout_closure_safe_terminal"(request_id,evidence),false)
    AND NOT EXISTS (
      SELECT 1 FROM "CheckoutCancellationRequest" q JOIN "PaymentAttempt" a ON a."orderId" = q."orderId"
      JOIN "PaymentAttemptDispatch" d ON d."attemptId" = a."id"
      LEFT JOIN "PaymentAttemptDispatchResult" r ON r."dispatchId" = d."id"
      WHERE q."id" = request_id AND r."outcome" IS DISTINCT FROM 'OBSERVED')
    AND NOT EXISTS (
      SELECT 1 FROM "Refund" r JOIN "CheckoutCancellationRequest" q ON q."orderId" = r."orderId"
      WHERE q."id" = request_id)
$$;

CREATE FUNCTION "require_marketplace_dispatch_complete"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE attempt "PaymentAttempt";
BEGIN
  SELECT * INTO attempt FROM "PaymentAttempt" WHERE "id" = NEW."attemptId";
  IF attempt."requestStartedAt" IS NULL OR attempt."providerAccountId" IS DISTINCT FROM NEW."providerAccountId"
    OR attempt."livemode" IS DISTINCT FROM NEW."livemode"
    OR "marketplace_checkout_request_digest"(attempt."providerRequest") IS DISTINCT FROM NEW."requestDigest" THEN
    RAISE EXCEPTION 'Marketplace dispatch and frozen request start must commit atomically';
  END IF;
  RETURN NEW;
END;
$$;
CREATE CONSTRAINT TRIGGER "PaymentAttemptDispatch_complete" AFTER INSERT ON "PaymentAttemptDispatch"
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION "require_marketplace_dispatch_complete"();

CREATE FUNCTION "guard_checkout_recovery_bounded_cancellation"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM "id" FROM "Order" WHERE "id" = NEW."orderId" FOR UPDATE;
  IF EXISTS (SELECT 1 FROM "CheckoutCancellationRequest" WHERE "orderId" = NEW."orderId") THEN
    RAISE EXCEPTION 'Recover the retained checkout cancellation instead of closing bounded issuance';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "MarketplaceCancellation_recovery_fence" BEFORE INSERT ON "MarketplaceCancellation"
  FOR EACH ROW WHEN (NEW."kind" = 'UNPAID_CLOSED') EXECUTE FUNCTION "guard_checkout_recovery_bounded_cancellation"();

COMMIT;
