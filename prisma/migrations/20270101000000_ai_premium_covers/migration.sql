-- AlterTable
ALTER TABLE "User" ADD COLUMN "aiCoverPremium" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "AiBookJob" ADD COLUMN "coverFrontPrompt" TEXT,
ADD COLUMN "coverBackPrompt" TEXT;
