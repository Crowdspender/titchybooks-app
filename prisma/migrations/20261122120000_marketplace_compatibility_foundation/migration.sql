BEGIN;

CREATE TYPE "OrderOrigin" AS ENUM ('LEGACY_PRINT', 'MARKETPLACE');
ALTER TABLE "Order" ADD COLUMN "origin" "OrderOrigin" NOT NULL DEFAULT 'LEGACY_PRINT';
CREATE INDEX "Order_origin_userId_createdAt_idx" ON "Order"("origin", "userId", "createdAt");

-- Stage the discriminator before allowing nullable legacy columns or basket rows.
-- A subsequent migration replaces this barrier with sealed-item invariants only
-- after all readers, issuance, settlement, and accounting are basket-compatible.
ALTER TABLE "Order" ADD CONSTRAINT "Order_marketplace_not_yet_enabled"
  CHECK ("origin" = 'LEGACY_PRINT');

CREATE FUNCTION "protect_order_origin"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."origin" IS DISTINCT FROM OLD."origin" THEN
    RAISE EXCEPTION 'Order origin is immutable';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER "Order_origin_immutable" BEFORE UPDATE ON "Order"
  FOR EACH ROW EXECUTE FUNCTION "protect_order_origin"();

CREATE TABLE "MarketplaceControl" (
  "id" TEXT NOT NULL DEFAULT 'marketplace',
  "revision" INTEGER NOT NULL DEFAULT 1,
  "catalogEnabled" BOOLEAN NOT NULL DEFAULT false,
  "listingsEnabled" BOOLEAN NOT NULL DEFAULT false,
  "checkoutEnabled" BOOLEAN NOT NULL DEFAULT false,
  "productionEnabled" BOOLEAN NOT NULL DEFAULT false,
  "releaseApprovedAt" TIMESTAMPTZ(3),
  "releaseApprovedById" TEXT,
  "releaseReference" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "MarketplaceControl_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MarketplaceControl_singleton" CHECK ("id" = 'marketplace'),
  CONSTRAINT "MarketplaceControl_revision_positive" CHECK ("revision" > 0),
  CONSTRAINT "MarketplaceControl_release_complete" CHECK (
    ("releaseApprovedAt" IS NULL AND "releaseApprovedById" IS NULL AND "releaseReference" IS NULL)
    OR ("releaseApprovedAt" IS NOT NULL AND "releaseApprovedById" IS NOT NULL
        AND "releaseReference" IS NOT NULL AND length(btrim("releaseReference")) BETWEEN 1 AND 2000)
  ),
  CONSTRAINT "MarketplaceControl_checkout_release_required" CHECK (
    NOT "checkoutEnabled" OR "releaseApprovedAt" IS NOT NULL
  ),
  CONSTRAINT "MarketplaceControl_releaseApprovedById_fkey" FOREIGN KEY ("releaseApprovedById")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE INDEX "MarketplaceControl_releaseApprovedById_idx" ON "MarketplaceControl"("releaseApprovedById");

CREATE TABLE "MarketplaceControlEvent" (
  "id" TEXT NOT NULL,
  "controlId" TEXT NOT NULL,
  "revision" INTEGER NOT NULL,
  "actorId" TEXT NOT NULL,
  "reason" TEXT NOT NULL,
  "snapshot" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "MarketplaceControlEvent_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "MarketplaceControlEvent_revision_positive" CHECK ("revision" > 0),
  CONSTRAINT "MarketplaceControlEvent_reason_required" CHECK (length(btrim("reason")) BETWEEN 1 AND 2000),
  CONSTRAINT "MarketplaceControlEvent_snapshot_object" CHECK (jsonb_typeof("snapshot") = 'object'),
  CONSTRAINT "MarketplaceControlEvent_controlId_fkey" FOREIGN KEY ("controlId")
    REFERENCES "MarketplaceControl"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT "MarketplaceControlEvent_actorId_fkey" FOREIGN KEY ("actorId")
    REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "MarketplaceControlEvent_controlId_revision_key" ON "MarketplaceControlEvent"("controlId", "revision");
CREATE INDEX "MarketplaceControlEvent_actorId_createdAt_idx" ON "MarketplaceControlEvent"("actorId", "createdAt");

CREATE FUNCTION "marketplace_append_only"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% records are append-only', TG_TABLE_NAME;
END;
$$;
CREATE TRIGGER "MarketplaceControlEvent_append_only" BEFORE UPDATE OR DELETE ON "MarketplaceControlEvent"
  FOR EACH ROW EXECUTE FUNCTION "marketplace_append_only"();

COMMIT;
