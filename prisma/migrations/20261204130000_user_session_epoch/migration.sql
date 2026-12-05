-- M04: user session epoch.
--
-- RELEASE ORDERING IS MANDATORY: apply this migration BEFORE deploying any
-- build that selects "sessionEpoch". `npm run build` is
-- `prisma generate && next build`; it does NOT run `prisma migrate deploy`, so
-- Vercel will not apply this for you. Code that reads the column against a
-- database that lacks it fails with P2022, which the session callback treats as
-- a lookup failure and degrades every session to USER — admins silently lose
-- privilege and every implicit User read in the app returns 500.
--
-- Additive and non-disruptive: existing rows take 0, and every JWT already
-- issued carries no epoch claim, which verifySessionEpoch reads as 0. Applying
-- this migration therefore revokes no live session. The first revocation moves a
-- row to 1 and invalidates every token issued before it.
--
-- Rollback is `ALTER TABLE "User" DROP COLUMN "sessionEpoch";`, which is only
-- safe while no build reads the column. There is no data to preserve.

ALTER TABLE "User" ADD COLUMN "sessionEpoch" INTEGER NOT NULL DEFAULT 0;
