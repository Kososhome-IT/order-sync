ALTER TABLE "OrderResyncCursor"
    ADD COLUMN "scanStartedAt" TIMESTAMP(3),
    ADD COLUMN "nextPageUrl" TEXT,
    ADD COLUMN "scanMaxShopifyOrderId" TEXT,
    ADD COLUMN "failedRetryCursor" INTEGER,
    ADD COLUMN "failedRetryDone" BOOLEAN NOT NULL DEFAULT false;
