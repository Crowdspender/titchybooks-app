BEGIN;

-- The marketplace is one sales channel per database. Quotes are not yet bound to
-- a payment account, so suspension fences admission by format. The incident's
-- account/mode identify the investigation, not a way around the admission fence.
CREATE SEQUENCE "CheckoutShutdownCutover_sequence" AS BIGINT;
CREATE TABLE "CheckoutShutdownIncident" (
  "id" TEXT PRIMARY KEY,
  "requestKey" TEXT NOT NULL UNIQUE CHECK ("requestKey" ~ '^[A-Za-z0-9_-]{1,160}$'),
  "operatorId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE RESTRICT,
  "reason" TEXT NOT NULL CHECK (length(btrim("reason")) BETWEEN 1 AND 500),
  "providerAccountId" TEXT NOT NULL CHECK ("providerAccountId" ~ '^acct_[A-Za-z0-9_]{1,120}$'),
  "livemode" BOOLEAN NOT NULL,
  "formats" "OrderItemFormat"[] NOT NULL CHECK ("formats" IN (
    ARRAY['DIGITAL']::"OrderItemFormat"[], ARRAY['PHYSICAL']::"OrderItemFormat"[], ARRAY['DIGITAL', 'PHYSICAL']::"OrderItemFormat"[])),
  "generation" BIGINT NOT NULL UNIQUE DEFAULT 0 CHECK ("generation" > 0),
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "CheckoutShutdownIncident_operatorId_idx" ON "CheckoutShutdownIncident"("operatorId");
CREATE TABLE "CheckoutShutdownFence" (
  "format" "OrderItemFormat" PRIMARY KEY,
  "incidentGeneration" BIGINT REFERENCES "CheckoutShutdownIncident"("generation") ON DELETE RESTRICT ON UPDATE RESTRICT
);
-- Update rows that already exist, so a FOR SHARE reader on an obsolete
-- RepeatableRead snapshot cannot miss an incident as a phantom insert.
INSERT INTO "CheckoutShutdownFence" ("format") VALUES ('DIGITAL'), ('PHYSICAL');

CREATE FUNCTION "guard_checkout_shutdown_fence"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN RAISE EXCEPTION 'Checkout shutdown fence rows are retained'; END IF;
  IF pg_trigger_depth() <> 2 OR NEW."format" IS DISTINCT FROM OLD."format"
    OR OLD."incidentGeneration" IS NOT NULL OR NEW."incidentGeneration" IS NULL THEN
    RAISE EXCEPTION 'Checkout shutdown fences are derived from a new suspension incident';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutShutdownFence_derived" BEFORE INSERT OR UPDATE OR DELETE ON "CheckoutShutdownFence"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_fence"();
CREATE TRIGGER "CheckoutShutdownFence_retained" BEFORE TRUNCATE ON "CheckoutShutdownFence"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownIncident_append_only" BEFORE UPDATE OR DELETE ON "CheckoutShutdownIncident"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();
CREATE TRIGGER "CheckoutShutdownIncident_retained" BEFORE TRUNCATE ON "CheckoutShutdownIncident"
  FOR EACH STATEMENT EXECUTE FUNCTION "marketplace_append_only"();

CREATE FUNCTION "require_checkout_shutdown_open"(formats TEXT[]) RETURNS void LANGUAGE plpgsql AS $$
DECLARE covered INTEGER := 0; fence "CheckoutShutdownFence";
BEGIN
  IF formats IS NULL OR cardinality(formats) NOT BETWEEN 1 AND 2 THEN
    RAISE EXCEPTION 'Checkout shutdown fence requires verified basket formats';
  END IF;
  FOR fence IN SELECT * FROM "CheckoutShutdownFence" WHERE "format"::text = ANY(formats) ORDER BY "format" FOR SHARE LOOP
    IF fence."incidentGeneration" IS NOT NULL THEN
      RAISE EXCEPTION 'Marketplace checkout is suspended for a selected format';
    END IF;
    covered := covered + 1;
  END LOOP;
  IF covered <> cardinality(formats) THEN RAISE EXCEPTION 'Checkout shutdown fence is missing'; END IF;
END;
$$;

CREATE FUNCTION "record_checkout_shutdown_cutover"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM 1 FROM "User" WHERE "id" = NEW."operatorId" AND "role" = 'ADMIN' FOR SHARE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Checkout shutdown requires an administrator'; END IF;
  PERFORM "require_checkout_shutdown_open"(NEW."formats"::text[]);
  NEW."generation" := nextval('"CheckoutShutdownCutover_sequence"');
  NEW."createdAt" := clock_timestamp();
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutShutdownIncident_cutover" BEFORE INSERT ON "CheckoutShutdownIncident"
  FOR EACH ROW EXECUTE FUNCTION "record_checkout_shutdown_cutover"();

CREATE FUNCTION "apply_checkout_shutdown_cutover"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE affected INTEGER;
BEGIN
  UPDATE "CheckoutShutdownFence" SET "incidentGeneration" = NEW."generation"
    WHERE "format" = ANY(NEW."formats") AND "incidentGeneration" IS NULL;
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> cardinality(NEW."formats") THEN RAISE EXCEPTION 'Checkout shutdown cutover failed'; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutShutdownIncident_apply" AFTER INSERT ON "CheckoutShutdownIncident"
  FOR EACH ROW EXECUTE FUNCTION "apply_checkout_shutdown_cutover"();

CREATE FUNCTION "require_checkout_shutdown_open_for_quote"(input JSONB) RETURNS void LANGUAGE plpgsql AS $$
DECLARE formats TEXT[];
BEGIN
  SELECT array_agg(DISTINCT line->>'format') INTO formats
    FROM jsonb_array_elements(input#>'{basket,lines}') AS lines(line);
  PERFORM "require_checkout_shutdown_open"(formats);
END;
$$;

CREATE FUNCTION "guard_checkout_shutdown_quote"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  PERFORM "require_checkout_shutdown_open_for_quote"(NEW."input");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "CheckoutQuote_00_checkout_shutdown" BEFORE INSERT ON "CheckoutQuote"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_quote"();

CREATE FUNCTION "guard_checkout_shutdown_acceptance"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE input JSONB;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT q."input" INTO STRICT input FROM "CheckoutQuote" q WHERE q."id" = NEW."checkoutQuoteId";
  PERFORM "require_checkout_shutdown_open_for_quote"(input);
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_00_checkout_shutdown" BEFORE INSERT ON "Order"
  FOR EACH ROW WHEN (NEW."origin" = 'MARKETPLACE') EXECUTE FUNCTION "guard_checkout_shutdown_acceptance"();

CREATE FUNCTION "require_checkout_shutdown_open_for_order"(order_id TEXT) RETURNS void LANGUAGE plpgsql AS $$
DECLARE origin "OrderOrigin"; formats TEXT[];
BEGIN
  SELECT o."origin" INTO STRICT origin FROM "Order" o WHERE o."id" = order_id;
  IF origin <> 'MARKETPLACE' THEN RETURN; END IF;
  SELECT array_agg(DISTINCT i."format"::text) INTO formats FROM "OrderItem" i WHERE i."orderId" = order_id;
  PERFORM "require_checkout_shutdown_open"(formats);
END;
$$;

CREATE FUNCTION "guard_checkout_shutdown_attempt"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- No advisory lock on an UPDATE that already owns the attempt row. Locking
  -- reads of the preseeded per-format rows serialize request start with cutover.
  IF TG_OP = 'UPDATE' THEN
    IF OLD."requestStartedAt" IS NOT DISTINCT FROM NEW."requestStartedAt"
      AND OLD."providerAccountId" IS NOT DISTINCT FROM NEW."providerAccountId" THEN RETURN NEW; END IF;
  END IF;
  PERFORM "require_checkout_shutdown_open_for_order"(NEW."orderId");
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttempt_shutdown" BEFORE INSERT OR UPDATE OF "requestStartedAt", "providerAccountId" ON "PaymentAttempt"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_attempt"();

CREATE FUNCTION "guard_checkout_shutdown_dispatch"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE order_id TEXT;
BEGIN
  PERFORM pg_advisory_xact_lock(741010, 1);
  SELECT a."orderId" INTO STRICT order_id FROM "PaymentAttempt" a WHERE a."id" = NEW."attemptId";
  PERFORM "require_checkout_shutdown_open_for_order"(order_id);
  RETURN NEW;
END;
$$;
CREATE TRIGGER "PaymentAttemptDispatch_00_checkout_shutdown" BEFORE INSERT ON "PaymentAttemptDispatch"
  FOR EACH ROW EXECUTE FUNCTION "guard_checkout_shutdown_dispatch"();
-- No guards on dispatch outcomes, reconciliation, cancellations, or settlement.

COMMIT;
