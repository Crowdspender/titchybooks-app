-- Durable commerce notification outbox (M10).
--
-- A commerce transition and the intent to notify its customer must commit
-- together. Without that, a mail transport failure either rolls back paid state
-- or silently loses a committed notification. This table is the durable intent;
-- delivery is a separate, retryable step owned by
-- src/lib/marketplace/notifications.ts.
--
-- Nothing here grants customer-facing authority. No approved copy exists yet, so
-- intents are recorded as AWAITING_APPROVAL and are never sent. The recipient
-- address is deliberately absent: it is resolved from the user row at send time,
-- so this table stores no personal contact data and no rendered body.

-- CreateEnum
CREATE TYPE "CommerceNotificationStatus" AS ENUM ('QUEUED', 'SENT', 'AWAITING_APPROVAL', 'DEAD_LETTER');

-- CreateTable
CREATE TABLE "CommerceNotification" (
    "id" TEXT NOT NULL,
    "dedupeKey" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "orderId" TEXT,
    "recipientUserId" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "status" "CommerceNotificationStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimedUntil" TIMESTAMP(3),
    "lastFailure" TEXT,
    "providerMessageId" TEXT,
    "sentAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CommerceNotification_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CommerceNotification_dedupeKey_key" ON "CommerceNotification"("dedupeKey");

-- CreateIndex
CREATE INDEX "CommerceNotification_status_nextAttemptAt_idx" ON "CommerceNotification"("status", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "CommerceNotification_orderId_idx" ON "CommerceNotification"("orderId");

-- CreateIndex
CREATE INDEX "CommerceNotification_recipientUserId_idx" ON "CommerceNotification"("recipientUserId");

-- AddForeignKey
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CommerceNotification" ADD CONSTRAINT "CommerceNotification_recipientUserId_fkey" FOREIGN KEY ("recipientUserId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
