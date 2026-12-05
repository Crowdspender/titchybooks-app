BEGIN;

-- M15 activation: remove the last database-level barrier to marketplace orders.
--
-- The barrier was installed by 20261122120000_marketplace_compatibility_foundation
-- with the note that a later migration would replace it "only after all readers,
-- issuance, settlement, and accounting are basket-compatible". Every replacement
-- invariant it was waiting for is already installed by
-- 20261130120000_marketplace_sealed_order_items:
--
--   Order_accepted_quote_complete   per-origin quote completeness
--   Order_origin_columns            per-origin column shape
--   Order_origin_immutable          origin cannot change after insert
--   Order_marketplace_header        acceptance must match a current buyer quote
--   OrderItem_quote_match           items must match the accepted quote exactly
--   Order_marketplace_seal          deferred seal: complete item total
--
-- This migration is therefore deliberately DROP-ONLY. It adds no column, no
-- index and no data change, so it cannot corrupt or rewrite an existing row, and
-- it is safe to apply ahead of a matching code push.
--
-- IT DOES NOT ENABLE SALES BY ITSELF. Two further gates remain closed after
-- this runs, and neither may be opened without the corresponding owner record:
--   1. MarketplaceControl.checkoutEnabled still defaults false.
--   2. MarketplaceControl_checkout_release_required still requires a recorded
--      releaseApprovedAt / releaseApprovedById / releaseReference before
--      checkout can be enabled.
-- Removing this constraint only stops the database from vetoing a marketplace
-- order; it does not authorise one.
--
-- ROLLBACK, and its one hard limit:
--   ALTER TABLE "Order" ADD CONSTRAINT "Order_marketplace_not_yet_enabled"
--     CHECK ("origin" = 'LEGACY_PRINT');
-- Re-adding this constraint FAILS BY DESIGN once any MARKETPLACE order exists,
-- because the check would be violated by retained rows. Rollback is therefore
-- only available before the first marketplace order is created. Do not force it
-- with NOT VALID or a filtered variant: a partially enforced barrier is worse
-- than an honest one, and the retained-order trigger forbids deleting the
-- offending rows to make room.

ALTER TABLE "Order" DROP CONSTRAINT "Order_marketplace_not_yet_enabled";

COMMIT;
